import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { canBindProxyPort, findPidsOnPort, getProcessStartTime } from "./cli-utils.js";
import { getProxyBindTargets } from "./proxy-mode.js";
import {
  HOSTS_SYNC_AUTH_CHALLENGE_HEADER,
  HOSTS_SYNC_AUTH_PROOF_HEADER,
  generateHostsSyncToken,
  writeHostsSyncToken,
} from "./hosts-sync-auth.js";
import { COMMAND_NAMES } from "./commands.js";
import { ensureCerts } from "./certs.js";
import {
  LAZY_CAPABILITY_HEADER,
  LAZY_CAPABILITY_PATH,
  LAZY_START_PATH,
  LAZY_TOKEN_HEADER,
} from "./lazy.js";
import { DEFAULT_HTTP_REDIRECT_PORT, ProxyState } from "./proxy-state.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../dist/cli.js");
const TEST_CA_PEM = `-----BEGIN CERTIFICATE-----
MIIDFzCCAf+gAwIBAgIUEVh0YNawusstUaCfwLYo2qUO7D8wDQYJKoZIhvcNAQEL
BQAwGzEZMBcGA1UEAwwQcG9ydGxlc3MtdGVzdC1jYTAeFw0yNjA1MjAyMTIzNDBa
Fw0zNjA1MTcyMTIzNDBaMBsxGTAXBgNVBAMMEHBvcnRsZXNzLXRlc3QtY2EwggEi
MA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQDXVX2d5DSfOOdipeP+k27Omgxd
UV0C35Yx5wKAQiHVBOWNsLPQVoJzyCASMkroul5idmoSr+9IWDh/oizEqN5iRzzA
MYGAAaNOXVZHN6Y12p0dFaP77+unD2eOgt4cIqZ2VA7K+j8O1hrLbhQ1Ogiw7Xh0
WjtgNoge9rv9OIr+2eoQmkJCkY66oa1Pe+lTjjhUcXBCK0j4u/3cTxAzjzLaOnzC
KDnZU2lZT/1v3Fo8YwB/18eVsoxupMRTsXcai2VnazZMcUwQR5HSa9jJ97Jj5H35
dRvWFlRU5mqO+0COQUvg0naMvaIGXJG4xBljNAcWbQbW2/bMpfK9Z2c3H8M1AgMB
AAGjUzBRMB0GA1UdDgQWBBT86mpMdHyIkUBVn+C5r6MGyjFfFjAfBgNVHSMEGDAW
gBT86mpMdHyIkUBVn+C5r6MGyjFfFjAPBgNVHRMBAf8EBTADAQH/MA0GCSqGSIb3
DQEBCwUAA4IBAQCM0eVaH2I4PUYB3R8GEpfOzM0nqRkcKz5r3eeGfbYabtdKyurQ
lTFT75LiGsMmIuTGlDjP7iKxbeY7cYn5gTUttPVQGwYVOY1qKkLHGst4GaBK/w5Y
9Ag42CGCYhk172EMJ0H5zGqYvU7itOXU5QERDOxAfHWXIBN4Al/fkRUoCWZZIkAM
2AqvSowxptbcbnlRn8/l+RgKMrG+88Pj8J1ei3PtiUBx2haYSxPkoBcMOLH52Cdx
KnZk8J8eqG+Nc2L778YxXPRDS4egacbNc3FoEIAN/zBk+RWc22V5bVODCM69I4Qa
VeuruL5f30jD8PbGa2A91T5e1oaoL5ap6bdl
-----END CERTIFICATE-----
`;

/** Run the CLI with the given args and optional env/cwd overrides. */
function run(args: string[], options?: { env?: Record<string, string | undefined>; cwd?: string }) {
  const env: Record<string, string | undefined> = { ...process.env };
  if (options?.cwd === undefined) env.PORTLESS_PREFIX = "";
  else delete env.PORTLESS_PREFIX;
  Object.assign(env, options?.env);
  env.NO_COLOR = "1";
  // Vitest runs under pnpm; strip parent-only vars so the CLI child does not look like pnpm dlx / npx.
  delete env.PNPM_SCRIPT_SRC_DIR;
  if (env.npm_command === "exec") {
    delete env.npm_command;
  }
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf-8",
    timeout: 10_000,
    env,
    cwd: options?.cwd,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

type HostsFileMockOptions = {
  content: string;
  readMode?: "ok" | "initial-error" | "verification-error";
  writeMode?: "ok" | "error" | "privileged";
  uid?: number;
  sudoStatus?: number;
  stateDir: string;
  failPrivilegedCleanup?: boolean;
  failCAOnly?: boolean;
  failCAAlways?: boolean;
  sudoRunsCommand?: boolean;
  extraEnv?: Record<string, string | undefined>;
};

type HostsFileMockCapture = {
  content: string;
  writes: string[];
  sudo: { command: string; args: string[] } | null;
  sudoCalls: Array<{ command: string; args: string[] }>;
};

/**
 * Run the built CLI with a preload that intercepts hosts-file I/O and, when
 * requested, the allowlisted cleanup writes that need elevation. This exercises
 * the process boundary without reading, writing, or elevating against the real
 * system files.
 */
function runWithHostsFileMock(args: string[], options: HostsFileMockOptions) {
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-hosts-cli-shim-"));
  const preloadPath = path.join(shimDir, "hosts-preload.cjs");
  const capturePath = path.join(shimDir, "hosts-capture.json");
  try {
    fs.writeFileSync(
      preloadPath,
      [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const childProcess = require("node:child_process");',
        'const { syncBuiltinESMExports } = require("node:module");',
        "const originalReadFileSync = fs.readFileSync;",
        "const originalWriteFileSync = fs.writeFileSync;",
        "const originalRenameSync = fs.renameSync;",
        "const originalChmodSync = fs.chmodSync;",
        "const originalRealpathSync = fs.realpathSync;",
        "const originalUnlinkSync = fs.unlinkSync;",
        "const originalRmSync = fs.rmSync;",
        "const originalExistsSync = fs.existsSync;",
        "const originalSpawnSync = childProcess.spawnSync;",
        "const originalExecFileSync = childProcess.execFileSync;",
        'const hostsPath = process.platform === "win32"',
        '  ? path.join(process.env.SystemRoot || "C:\\\\Windows", "System32", "drivers", "etc", "hosts")',
        '  : "/etc/hosts";',
        'let content = process.env.PORTLESS_TEST_HOSTS_CONTENT || "";',
        "const tempHosts = new Map();",
        'const isHostsTemp = (file) => path.dirname(String(file)) === path.dirname(hostsPath) && path.basename(String(file)).startsWith(".portless-hosts.");',
        "let reads = 0;",
        "const capture = { writes: [], sudo: null, sudoCalls: [] };",
        "const elevated = () => Boolean(process.env.PORTLESS_INTERNAL_CLEAN_STEPS);",
        'const failUntilElevated = process.env.PORTLESS_TEST_FAIL_PRIVILEGED === "1";',
        'const failCAOnly = process.env.PORTLESS_TEST_FAIL_CA_ONLY === "1";',
        "const stateDirs = (() => {",
        "  const raw = process.env.PORTLESS_INTERNAL_CLEAN_DIRS;",
        "  if (raw) {",
        "    try {",
        "      return JSON.parse(raw).map((entry) => path.resolve(String(entry)));",
        "    } catch {",
        "      return [];",
        "    }",
        "  }",
        "  return process.env.PORTLESS_STATE_DIR ? [path.resolve(process.env.PORTLESS_STATE_DIR)] : [];",
        "})();",
        "const isStatePath = (file) => {",
        "  let resolved = path.resolve(String(file));",
        "  const fdMatch = /^(\\/proc\\/self\\/fd\\/\\d+)(\\/.*)?$/.exec(resolved);",
        "  if (fdMatch) {",
        "    try {",
        '      resolved = path.resolve(fs.readlinkSync(fdMatch[1]) + (fdMatch[2] || ""));',
        "    } catch {",
        "      void 0;",
        "    }",
        "  }",
        "  return stateDirs.some((dir) => resolved === dir || resolved.startsWith(dir + path.sep));",
        "};",
        "const denied = (message) => {",
        "  const error = new Error(message);",
        '  error.code = "EACCES";',
        "  return error;",
        "};",
        "fs.unlinkSync = function (file, ...rest) {",
        "  if (failUntilElevated && !elevated() && isStatePath(file) && originalExistsSync.call(this, file)) {",
        '    throw denied("state file removal denied");',
        "  }",
        "  return originalUnlinkSync.call(this, file, ...rest);",
        "};",
        "fs.rmSync = function (file, ...rest) {",
        "  if (isHostsTemp(file)) { tempHosts.delete(String(file)); return; }",
        "  if (failUntilElevated && !elevated() && isStatePath(file) && originalExistsSync.call(this, file)) {",
        '    throw denied("state file removal denied");',
        "  }",
        "  return originalRmSync.call(this, file, ...rest);",
        "};",
        "childProcess.execFileSync = function (command, ...rest) {",
        "  const update = /^update-ca-(certificates|trust)$/.test(String(command));",
        "  if ((failUntilElevated || failCAOnly) && update) {",
        '    if (!elevated() || process.env.PORTLESS_TEST_FAIL_CA_ALWAYS === "1") {',
        '      throw denied("CA update denied");',
        "    }",
        '    return "";',
        "  }",
        "  return originalExecFileSync.call(this, command, ...rest);",
        "};",
        "fs.readFileSync = function (file, ...rest) {",
        "  if (String(file) !== hostsPath) return originalReadFileSync.call(this, file, ...rest);",
        "  reads += 1;",
        '  if (process.env.PORTLESS_TEST_HOSTS_READ_MODE === "initial-error" ||',
        '      (process.env.PORTLESS_TEST_HOSTS_READ_MODE === "verification-error" && reads > 1)) {',
        '    const error = new Error("hosts read failed");',
        '    error.code = "EACCES";',
        "    throw error;",
        "  }",
        "  return content;",
        "};",
        "fs.writeFileSync = function (file, data, ...rest) {",
        "  if (!isHostsTemp(file) && String(file) !== hostsPath) return originalWriteFileSync.call(this, file, data, ...rest);",
        "  capture.writes.push(String(data));",
        '  if (process.env.PORTLESS_TEST_HOSTS_WRITE_MODE === "error" ||',
        '      (process.env.PORTLESS_TEST_HOSTS_WRITE_MODE === "privileged" && !elevated())) {',
        '    throw denied("hosts write failed");',
        "  }",
        "  if (String(file) === hostsPath) content = String(data);",
        "  else tempHosts.set(String(file), String(data));",
        "};",
        "fs.chmodSync = function (file, ...rest) {",
        "  if (isHostsTemp(file)) return;",
        "  return originalChmodSync.call(this, file, ...rest);",
        "};",
        "fs.realpathSync = function (file, ...rest) {",
        "  if (String(file) === hostsPath) return hostsPath;",
        "  return originalRealpathSync.call(this, file, ...rest);",
        "};",
        "fs.renameSync = function (oldPath, newPath, ...rest) {",
        "  if (isHostsTemp(oldPath) && String(newPath) === hostsPath) {",
        "    content = tempHosts.get(String(oldPath));",
        "    tempHosts.delete(String(oldPath));",
        "    return;",
        "  }",
        "  return originalRenameSync.call(this, oldPath, newPath, ...rest);",
        "};",
        "if (process.env.PORTLESS_TEST_HOSTS_UID !== undefined) {",
        "  const mockUid = Number(process.env.PORTLESS_TEST_HOSTS_UID);",
        '  const realUid = typeof process.getuid === "function" ? process.getuid() : -1;',
        "  process.getuid = () => mockUid;",
        "  const originalLstatSync = fs.lstatSync;",
        "  const originalStatSync = fs.statSync;",
        "  const originalFstatSync = fs.fstatSync;",
        "  const remapUid = (stat) => {",
        "    if (stat && stat.uid === realUid) {",
        "      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: mockUid });",
        "    }",
        "    return stat;",
        "  };",
        "  fs.lstatSync = function (file, ...rest) {",
        "    return remapUid(originalLstatSync.call(this, file, ...rest));",
        "  };",
        "  fs.statSync = function (file, ...rest) {",
        "    return remapUid(originalStatSync.call(this, file, ...rest));",
        "  };",
        "  fs.fstatSync = function (fd, ...rest) {",
        "    return remapUid(originalFstatSync.call(this, fd, ...rest));",
        "  };",
        "}",
        "childProcess.spawnSync = function (command, commandArgs, spawnOptions) {",
        '  if (command !== "sudo") return originalSpawnSync.call(this, command, commandArgs, spawnOptions);',
        "  capture.sudo = { command, args: commandArgs };",
        "  capture.sudoCalls.push(capture.sudo);",
        '  if (process.env.PORTLESS_TEST_SUDO_RUNS === "1") {',
        "    return originalSpawnSync.call(this, commandArgs[0], commandArgs.slice(1), spawnOptions);",
        "  }",
        '  return { status: Number(process.env.PORTLESS_TEST_HOSTS_SUDO_STATUS || "1") };',
        "};",
        "syncBuiltinESMExports();",
        'process.on("exit", () => {',
        "  originalWriteFileSync(process.env.PORTLESS_TEST_HOSTS_CAPTURE, JSON.stringify({ content, ...capture }));",
        "});",
      ].join("\n") + "\n"
    );

    const result = run(args, {
      env: {
        PORTLESS_STATE_DIR: options.stateDir,
        PORTLESS_TEST_HOSTS_CAPTURE: capturePath,
        PORTLESS_TEST_HOSTS_CONTENT: options.content,
        PORTLESS_TEST_HOSTS_READ_MODE: options.readMode ?? "ok",
        PORTLESS_TEST_HOSTS_WRITE_MODE: options.writeMode ?? "ok",
        PORTLESS_TEST_HOSTS_UID: String(options.uid ?? 0),
        PORTLESS_TEST_HOSTS_SUDO_STATUS: String(options.sudoStatus ?? 1),
        PORTLESS_TEST_FAIL_PRIVILEGED: options.failPrivilegedCleanup ? "1" : "0",
        PORTLESS_TEST_FAIL_CA_ONLY: options.failCAOnly ? "1" : "0",
        PORTLESS_TEST_FAIL_CA_ALWAYS: options.failCAAlways ? "1" : "0",
        PORTLESS_TEST_SUDO_RUNS: options.sudoRunsCommand ? "1" : "0",
        ...options.extraEnv,
        NODE_OPTIONS: `--require=${preloadPath}`,
      },
    });
    const capture = JSON.parse(fs.readFileSync(capturePath, "utf-8")) as HostsFileMockCapture;
    return { ...result, capture };
  } finally {
    fs.rmSync(shimDir, { recursive: true, force: true });
  }
}

function writeExpoShim(dir: string): void {
  const captureScriptPath = path.join(dir, "capture-expo.js");
  fs.writeFileSync(
    captureScriptPath,
    [
      'const fs = require("node:fs");',
      "const capturePath = process.env.PORTLESS_TEST_CAPTURE_FILE;",
      "const payload = {",
      "  args: process.argv.slice(2),",
      "  env: {",
      "    PORT: process.env.PORT,",
      "    HOST: process.env.HOST,",
      "    PORTLESS_LAN: process.env.PORTLESS_LAN,",
      "    PORTLESS_LAN_IP: process.env.PORTLESS_LAN_IP,",
      "    PORTLESS_URL: process.env.PORTLESS_URL,",
      "  },",
      "};",
      "fs.writeFileSync(capturePath, JSON.stringify(payload));",
    ].join("\n") + "\n"
  );

  if (process.platform === "win32") {
    fs.writeFileSync(
      path.join(dir, "expo.cmd"),
      `@echo off\r\n"${process.execPath}" "${captureScriptPath}" %*\r\n`
    );
    return;
  }

  const shimPath = path.join(dir, "expo");
  fs.writeFileSync(shimPath, `#!/bin/sh\n"${process.execPath}" "${captureScriptPath}" "$@"\n`);
  fs.chmodSync(shimPath, 0o755);
}

/** Write a cross-platform tailscale shim that records its arguments. */
function writeTailscaleShim(dir: string): void {
  if (process.platform === "win32") {
    fs.writeFileSync(
      path.join(dir, "tailscale.cmd"),
      '@echo off\r\n>>"%PORTLESS_TEST_TAILSCALE_LOG%" echo %*\r\n'
    );
    return;
  }
  fs.writeFileSync(
    path.join(dir, "tailscale"),
    '#!/bin/sh\nprintf "%s\\n" "$*" >> "$PORTLESS_TEST_TAILSCALE_LOG"\n',
    { mode: 0o755 }
  );
}

function captureBypassedExpo(args: string[]): {
  status: number | null;
  args: string[];
  env: Record<string, string>;
} {
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-bypass-args-shim-"));
  const capturePath = path.join(shimDir, "capture.json");
  try {
    writeExpoShim(shimDir);
    const { status } = run(args, {
      env: {
        PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ""}`,
        PORTLESS: "0",
        PORTLESS_TEST_CAPTURE_FILE: capturePath,
      },
    });
    const capture = JSON.parse(fs.readFileSync(capturePath, "utf-8")) as {
      args: string[];
      env: Record<string, string>;
    };
    return { status, ...capture };
  } finally {
    fs.rmSync(shimDir, { recursive: true, force: true });
  }
}

async function getFreePort(): Promise<number> {
  const server = http.createServer();
  try {
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr !== "string") {
          resolve(addr.port);
        }
      });
    });
    return port;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** SIGKILL a process group, ignoring one that has already exited. */
function killGroup(pgid: number): void {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    return;
  }
}

/** Whether a process still exists. */
function isAlivePid(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A PATH whose lsof fails, so socket owner lookups find nothing. */
function failingLsofPath(dir: string): string {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "lsof"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  return `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
}

/** Whether the git CLI is available for linked worktree fixtures. */
function hasGit(): boolean {
  return spawnSync("git", ["--version"], { stdio: "ignore" }).status === 0;
}

/** Run git in `cwd` with a fixed identity, throwing when it fails. */
function runGit(cwd: string, args: string[]): void {
  const result = spawnSync(
    "git",
    [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Portless Test",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf-8" }
  );
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
}

/** Lowest port of `count` non-ephemeral ports that are all free right now. */
async function freeConsecutiveRange(count: number): Promise<[number, number]> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const min = 25000 + Math.floor(Math.random() * 4000);
    const servers: net.Server[] = [];
    let bound = true;
    try {
      for (let offset = 0; offset < count; offset++) {
        const server = net.createServer();
        const ok = await new Promise<boolean>((resolve) => {
          server.once("error", () => resolve(false));
          server.listen(min + offset, "127.0.0.1", () => resolve(true));
        });
        if (!ok) {
          bound = false;
          server.close();
          break;
        }
        servers.push(server);
      }
    } finally {
      await Promise.all(
        servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve())))
      );
    }
    if (bound) return [min, min + count - 1];
  }
  throw new Error(`Could not find ${count} consecutive free ports`);
}

async function startMockProxy(
  dir: string,
  options: {
    acknowledgeHostsSync?: boolean;
    port?: number;
    sigtermDelayMs?: number;
    pidFileOnSigterm?: string;
    portlessHeader?: boolean;
    capabilities?: string;
    lazy?: boolean;
  } = {}
): Promise<{ port: number; child: ReturnType<typeof spawn> }> {
  const port = options.port ?? (await getFreePort());
  const scriptPath = path.join(dir, `mock-proxy-${port}.cjs`);
  const token =
    options.acknowledgeHostsSync !== false && options.portlessHeader !== false
      ? generateHostsSyncToken()
      : null;
  if (token) writeHostsSyncToken(dir, token);
  fs.writeFileSync(
    scriptPath,
    [
      'const http = require("node:http");',
      token ? 'const crypto = require("node:crypto");' : "",
      "const server = http.createServer((req, res) => {",
      options.portlessHeader === false ? "" : '  res.setHeader("X-Portless", "1");',
      options.capabilities === undefined
        ? ""
        : `  res.setHeader("X-Portless-Capabilities", ${JSON.stringify(options.capabilities)});`,
      token
        ? `  const challenge = req.headers[${JSON.stringify(HOSTS_SYNC_AUTH_CHALLENGE_HEADER)}];
  if (typeof challenge === "string") {
    res.setHeader(${JSON.stringify(HOSTS_SYNC_AUTH_PROOF_HEADER)}, crypto.createHmac("sha256", ${JSON.stringify(token)}).update(challenge).digest("hex"));
  }`
        : "",
      token
        ? '  if (req.method === "POST" && req.url === "/.portless/hosts-sync") { res.writeHead(204); res.end(); return; }'
        : "",
      options.lazy === true
        ? `  if (req.method === "POST" && req.url === ${JSON.stringify(LAZY_CAPABILITY_PATH)}) { res.writeHead(204, { ${JSON.stringify(LAZY_CAPABILITY_HEADER)}: "2" }); res.end(); return; }`
        : "",
      '  res.end("ok");',
      "});",
      `server.listen(${port}, "127.0.0.1");`,
      options.pidFileOnSigterm
        ? `process.on("SIGTERM", () => { require("node:fs").writeFileSync(${JSON.stringify(options.pidFileOnSigterm)}, "999999"); server.close(() => process.exit(0)); });`
        : options.sigtermDelayMs
          ? `process.on("SIGTERM", () => setTimeout(() => server.close(() => process.exit(0)), ${options.sigtermDelayMs}));`
          : 'process.on("SIGTERM", () => server.close(() => process.exit(0)));',
    ]
      .filter(Boolean)
      .join("\n") + "\n"
  );
  const child = spawn(process.execPath, [scriptPath], { stdio: "ignore" });
  await waitForHttpHeader(port, "X-Portless", options.portlessHeader === false ? undefined : "1");
  return { port, child };
}

async function waitForHttpHeader(
  port: number,
  headerName: string,
  expectedValue: string | undefined,
  hostname = "127.0.0.1"
): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const matched = await new Promise<boolean>((resolve) => {
      const req = http.request(
        {
          hostname,
          port,
          method: "HEAD",
          timeout: 200,
        },
        (res) => {
          res.resume();
          resolve(
            expectedValue === undefined || res.headers[headerName.toLowerCase()] === expectedValue
          );
        }
      );
      req.on("error", () => resolve(false));
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
      req.end();
    });
    if (matched) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${headerName} on ${hostname}:${port}`);
}

async function stopChild(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(resolve, 1000);
    child.once("exit", () => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

/** Route entry fields a lazy test inspects in routes.json. */
type LazyRouteRecord = {
  hostname: string;
  port: number;
  pid?: number;
  lazy?: { controlPort?: number; token?: string };
};

function readRouteRecords(dir: string): LazyRouteRecord[] {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "routes.json"), "utf-8")) as LazyRouteRecord[];
  } catch {
    return [];
  }
}

/** Wait until the route for `hostname` satisfies `check`. */
async function waitForRouteRecord(
  dir: string,
  hostname: string,
  check: (route: LazyRouteRecord) => boolean,
  label: string
): Promise<LazyRouteRecord> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const route = readRouteRecords(dir).find((entry) => entry.hostname === hostname);
    if (route && check(route)) return route;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** Read routes.json until a lazy route for `hostname` appears. */
function waitForLazyRoute(
  dir: string,
  hostname: string
): Promise<{ port: number; lazy: { controlPort: number; token: string } }> {
  return waitForRouteRecord(
    dir,
    hostname,
    (route) => route.lazy?.controlPort !== undefined,
    `a lazy route for ${hostname}`
  ).then((route) => ({
    port: route.port,
    lazy: { controlPort: route.lazy!.controlPort!, token: route.lazy!.token! },
  }));
}

/** Spawn the CLI with a state directory and the mock proxy settings. */
function spawnLazyCli(
  dir: string,
  args: string[],
  extraEnv: Record<string, string | undefined> = {}
): ReturnType<typeof spawn> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...extraEnv,
    NO_COLOR: "1",
    PORTLESS_STATE_DIR: dir,
    PORTLESS_HTTPS: "0",
    PORTLESS_PREFIX: "",
    PORTLESS: undefined,
    PORTLESS_QUIET: undefined,
  };
  // Vitest runs under pnpm; keep the CLI from looking like pnpm dlx.
  delete env.PNPM_SCRIPT_SRC_DIR;
  if (env.npm_command === "exec") delete env.npm_command;
  return spawn(process.execPath, [CLI_PATH, ...args], { cwd: dir, env });
}

/**
 * Write a preload that delays `net.connect` to the port named in the file at
 * PORTLESS_TEST_SLOW_CONNECT_FILE by 500ms, so a test can land a signal while
 * the run probes its app port.
 */
function writeDelayConnectShim(dir: string): string {
  const shimPath = path.join(dir, "delay-connect.cjs");
  fs.writeFileSync(
    shimPath,
    [
      'const fs = require("node:fs");',
      'const net = require("node:net");',
      "const connect = net.connect.bind(net);",
      "function delayPort() {",
      "  try {",
      '    return Number(fs.readFileSync(process.env.PORTLESS_TEST_SLOW_CONNECT_FILE, "utf8"));',
      "  } catch {",
      "    return NaN;",
      "  }",
      "}",
      "net.connect = function (options, ...rest) {",
      '  if (options && typeof options === "object" && options.port === delayPort()) {',
      "    const socket = new net.Socket();",
      "    setTimeout(() => {",
      "      if (!socket.destroyed) socket.connect(options);",
      "    }, 500);",
      "    return socket;",
      "  }",
      "  return connect(options, ...rest);",
      "};",
    ].join("\n")
  );
  return shimPath;
}

/** Post the start trigger the proxy sends before forwarding to a lazy route. */
function postLazyStart(lazy: { controlPort: number; token: string }): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: lazy.controlPort,
        path: LAZY_START_PATH,
        method: "POST",
        agent: false,
        headers: { [LAZY_TOKEN_HEADER]: lazy.token },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      }
    );
    req.on("error", reject);
    req.end();
  });
}

async function waitForFile(file: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Wait until the collected stderr chunks contain `text`. */
async function waitForText(chunks: string[], text: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!chunks.join("").includes(text)) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${text}\nCLI stderr:\n${chunks.join("")}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * Run `portless compose up -d` against a mock proxy and a docker stub that
 * answers `config` with `model`, `ps` with one running routed container, and
 * `up` with `upStdout`. Nothing else runs: no real docker, no real proxy.
 */
async function runComposeUpDetached(fixture: {
  model: Record<string, unknown>;
  upStdout: string;
  upExit?: number;
}): Promise<{ status: number | null; stdout: string; stderr: string; proxyPort: number }> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-compose-streams-"));
  const proxy = await startMockProxy(tmpDir);
  try {
    fs.writeFileSync(path.join(tmpDir, "proxy.port"), proxy.port.toString());
    const bin = path.join(tmpDir, "bin");
    fs.mkdirSync(bin);
    const containers = JSON.stringify({
      Project: "myapp",
      Service: "web",
      State: "running",
      Publishers: [{ TargetPort: 3000, PublishedPort: 14501, Protocol: "tcp" }],
    });
    fs.writeFileSync(
      path.join(bin, "docker"),
      [
        "#!/bin/sh",
        'case "$*" in',
        `  *" config "*) printf '%s' '${JSON.stringify(fixture.model)}' ;;`,
        `  *" ps "*) printf '%s\\n' '${containers}' ;;`,
        `  *" up "*) printf '%s' '${fixture.upStdout}'; exit ${fixture.upExit ?? 0} ;;`,
        "esac",
        "exit 0",
        "",
      ].join("\n"),
      { mode: 0o755 }
    );
    const { status, stdout, stderr } = run(["compose", "up", "-d"], {
      env: {
        PORTLESS_STATE_DIR: tmpDir,
        PATH: `${bin}:${process.env.PATH}`,
        PORTLESS: undefined,
      },
    });
    return { status, stdout, stderr, proxyPort: proxy.port };
  } finally {
    await stopChild(proxy.child);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// A command that exits 0 waits up to EXIT_TIMEOUT_MS for a detached daemon.
describe("CLI", { timeout: 15_000 }, () => {
  beforeAll(() => {
    if (!fs.existsSync(CLI_PATH)) {
      throw new Error(`Built CLI not found at ${CLI_PATH}. Run 'pnpm build' before running tests.`);
    }
  });

  describe("--help", () => {
    it("prints help and exits 0 with --help", () => {
      const { status, stdout } = run(["--help"]);
      expect(status).toBe(0);
      expect(stdout).toContain("portless");
      expect(stdout).toContain("Usage:");
      expect(stdout).toContain("Examples:");
      expect(stdout).toContain("proxy start");
      expect(stdout).toContain("service install");
      expect(stdout).toContain("portless run");
      expect(stdout).toContain("portless get");
      expect(stdout).toContain("portless env");
      expect(stdout).toContain("portless doctor");
      expect(stdout).not.toContain("--prefix <label>");
      expect(stdout).toContain("Run options: portless run --help");
      const [zeroArgOptions, commandOptions] = stdout
        .slice(stdout.indexOf("Options:"), stdout.indexOf("Environment variables:"))
        .split("Options for run and <name> <command>:");
      expect(zeroArgOptions).toContain("--script <name>");
      for (const flag of ["--name <name>", "--force", "--app-port <number>", "--lazy"]) {
        expect(zeroArgOptions).not.toContain(flag);
        expect(commandOptions).toContain(flag);
      }
      const runHelp = run(["run", "--help"]).stdout;
      expect(runHelp).toContain("--prefix <label>");
      expect(runHelp).toContain("--lazy");
      expect(runHelp).toContain("portless run --lazy");
      expect(runHelp).toContain("--port-var");
      expect(runHelp).toContain("--host-var");
      expect(stdout).not.toContain("--port");
      expect(stdout).not.toContain("--foreground");
      expect(stdout).toContain("Proxy options: portless proxy --help");
      expect(stdout).toContain("PORTLESS_APP_PORT");
      expect(stdout).toContain("PORTLESS_PORT_VAR");
      expect(stdout).toContain("PORTLESS_HOST_VAR");
      expect(stdout).toContain("PORTLESS_LAN");
      expect(stdout).toContain("PORTLESS_PREFIX");
      expect(stdout).toContain("--ngrok");
      expect(stdout).toContain("--cloudflare");
      expect(stdout).toContain("--localtunnel");
      expect(stdout).toContain("portless clean");
    });

    it("keeps proxy startup options in proxy help", () => {
      const { status, stdout } = run(["proxy", "--help"]);
      expect(status).toBe(0);
      for (const flag of [
        "--port",
        "--https",
        "--no-tls",
        "--cert",
        "--key",
        "--foreground",
        "--tld",
        "--wildcard",
        "--unprivileged",
        "--skip-trust",
      ]) {
        expect(stdout).toContain(flag);
      }
    });

    it("prints help and exits 0 with -h", () => {
      const { status, stdout } = run(["-h"]);
      expect(status).toBe(0);
      expect(stdout).toContain("Usage:");
    });

    it("prints help and exits 0 with no args when no dev script exists", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-cli-help-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ name: "test-app" }));
        const { status, stdout } = run([], { cwd: tmpDir });
        expect(status).toBe(0);
        expect(stdout).toContain("Usage:");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("command help", () => {
    it.each([
      [["trust", "--help"], "trust"],
      [["trust", "-h"], "trust"],
      [["list", "--help"], "list"],
      [["proxy", "start", "--help"], "proxy"],
      [["prune", "--force", "--help"], "prune"],
      [["hosts", "sync", "--help"], "hosts"],
      [["service", "install", "--help"], "service"],
      [["alias", "--help", "--bogus"], "alias"],
      [["alias", "--remove", "--help"], "alias"],
    ])("prints help for %j without running the command", (args, command) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-command-help-"));
      try {
        const bin = path.join(tmpDir, "bin");
        const home = path.join(tmpDir, "home");
        const state = path.join(tmpDir, "state");
        fs.mkdirSync(bin);
        fs.mkdirSync(home);
        fs.mkdirSync(state);
        const routes = JSON.stringify([{ hostname: "stale.localhost", port: 4999, pid: 999999 }]);
        fs.writeFileSync(path.join(state, "routes.json"), routes);
        const { status, stdout } = run(args, {
          cwd: tmpDir,
          env: { PATH: bin, HOME: home, PORTLESS_STATE_DIR: state, PORTLESS: undefined },
        });
        expect(status).toBe(0);
        expect(stdout.trimStart()).toMatch(new RegExp(`^portless ${command} - `));
        expect(fs.readdirSync(state)).toEqual(["routes.json"]);
        expect(fs.readFileSync(path.join(state, "routes.json"), "utf-8")).toBe(routes);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it.each(
      COMMAND_NAMES.filter((name) => name !== "run" && name !== "compose").flatMap((name) => [
        [[name, "--", "--help"], name],
        [[name, "--", "-h"], name],
        [[name, "--bogus", "--help"], name],
      ])
    )("prints help for %j, a command that wraps nothing", (args, command) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-command-help-"));
      try {
        const bin = path.join(tmpDir, "bin");
        const home = path.join(tmpDir, "home");
        const state = path.join(tmpDir, "state");
        fs.mkdirSync(bin);
        fs.mkdirSync(home);
        fs.mkdirSync(state);
        const { status, stdout, stderr } = run(args as string[], {
          cwd: tmpDir,
          env: { PATH: bin, HOME: home, PORTLESS_STATE_DIR: state, PORTLESS: undefined },
        });
        expect(status).toBe(0);
        expect(stderr).toBe("");
        expect(stdout).toContain(`portless ${command}`);
        expect(fs.readdirSync(state)).toEqual([]);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it.skipIf(process.platform === "win32")(
      "passes --help after a compose subcommand to Docker Compose",
      () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-compose-help-"));
        try {
          const docker = path.join(tmpDir, "docker");
          fs.writeFileSync(docker, '#!/bin/sh\necho "docker $*"\n', { mode: 0o755 });
          const { status, stdout } = run(["compose", "up", "--help"], {
            env: { PATH: tmpDir, PORTLESS: undefined },
          });
          expect(status).toBe(0);
          expect(stdout).toContain("docker compose up --help");
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    );
  });

  describe("color per stream", () => {
    const runWithTerminal = (terminal: "stdout" | "stderr", args: string[]) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-color-"));
      try {
        const preload = path.join(tmpDir, "terminal.cjs");
        fs.writeFileSync(preload, `process.${terminal}.isTTY = true;\n`);
        const env: Record<string, string | undefined> = {
          ...process.env,
          HOME: tmpDir,
          USERPROFILE: tmpDir,
          PORTLESS_STATE_DIR: tmpDir,
        };
        for (const name of ["NO_COLOR", "FORCE_COLOR", "PORTLESS", "PNPM_SCRIPT_SRC_DIR"]) {
          delete env[name];
        }
        if (env.npm_command === "exec") delete env.npm_command;
        return spawnSync(process.execPath, ["--require", preload, CLI_PATH, ...args], {
          encoding: "utf-8",
          timeout: 10_000,
          env,
          cwd: tmpDir,
        });
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    it("keeps color codes out of a redirected stderr when stdout is a terminal", () => {
      const error = runWithTerminal("stdout", ["list", "--bogus"]);
      expect(error.status).toBe(2);
      expect(error.stderr).toContain("Unknown flag");
      expect(error.stderr).not.toContain("\x1b[");
      expect(runWithTerminal("stdout", ["--help"]).stdout).toContain("\x1b[1m");
    });

    it("keeps color codes out of a redirected stdout when stderr is a terminal", () => {
      const help = runWithTerminal("stderr", ["--help"]);
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("portless");
      expect(help.stdout).not.toContain("\x1b[");
      expect(runWithTerminal("stderr", ["list", "--bogus"]).stderr).toContain("\x1b[31m");
    });
  });

  describe("--version", () => {
    it("prints version and exits 0 with --version", () => {
      const { status, stdout } = run(["--version"]);
      expect(status).toBe(0);
      // Version should be a semver-like string
      expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    });

    it("prints version and exits 0 with -v", () => {
      const { status, stdout } = run(["-v"]);
      expect(status).toBe(0);
      expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    });
  });

  describe("list", () => {
    it("prints JSON for empty and registered routes and rejects unknown arguments", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-list-json-"));
      try {
        const options = { cwd: tmpDir, env: { PORTLESS_STATE_DIR: tmpDir, PORTLESS_HTTPS: "0" } };
        const empty = run(["list", "--json"], options);
        expect(empty.status).toBe(0);
        expect(JSON.parse(empty.stdout)).toEqual({ routes: [] });
        const route = { hostname: "db.localhost", port: 5432, pid: 0, registeredAt: 123 };
        fs.writeFileSync(path.join(tmpDir, "routes.json"), JSON.stringify([route]));
        const json = run(["list", "--json"], options);
        const human = run(["list"], options);
        expect(json.status).toBe(0);
        const listed = JSON.parse(json.stdout).routes;
        expect(listed).toEqual([
          { ...route, url: expect.stringMatching(/^http:\/\/db\.localhost/) },
        ]);
        expect(human.stdout).toContain(listed[0].url);
        expect(human.stdout).toContain("localhost:5432");
        const invalid = run(["list", "--bogus"], options);
        expect(invalid.status).toBe(2);
        expect(invalid.stderr).toContain('Error: Unknown flag "--bogus" for portless list.');
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("includes bindHost in list text and JSON output when set", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-list-bindhost-"));
      try {
        const options = { cwd: tmpDir, env: { PORTLESS_STATE_DIR: tmpDir, PORTLESS_HTTPS: "0" } };
        fs.writeFileSync(
          path.join(tmpDir, "routes.json"),
          JSON.stringify([
            {
              hostname: "a.localhost",
              port: 4100,
              bindHost: "127.0.0.2",
              pid: 0,
              registeredAt: 123,
            },
            {
              hostname: "b.localhost",
              port: 4100,
              bindHost: "127.0.0.3",
              pid: 0,
              registeredAt: 123,
            },
            {
              hostname: "c.localhost",
              port: 4100,
              bindHost: "::1",
              pid: 0,
              registeredAt: 123,
            },
          ])
        );
        const json = run(["list", "--json"], options);
        const human = run(["list"], options);
        expect(json.status).toBe(0);
        expect(human.status).toBe(0);
        const routes = JSON.parse(json.stdout).routes;
        expect(
          routes.map((r: { hostname: string; bindHost?: string }) => [r.hostname, r.bindHost])
        ).toEqual([
          ["a.localhost", "127.0.0.2"],
          ["b.localhost", "127.0.0.3"],
          ["c.localhost", "::1"],
        ]);
        expect(human.stdout).toContain("127.0.0.2:4100");
        expect(human.stdout).toContain("127.0.0.3:4100");
        expect(human.stdout).toContain("[::1]:4100");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("includes Tailscale service and NetBird URLs in JSON", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-list-shares-"));
      try {
        fs.writeFileSync(
          path.join(tmpDir, "routes.json"),
          JSON.stringify([
            {
              hostname: "app.localhost",
              port: 4001,
              pid: 0,
              registeredAt: 123,
              tailscaleShare: { kind: "service", serviceId: "svc:api", serviceName: "api" },
              netbirdUrl: "https://app.netbird.example",
            },
          ])
        );
        const result = run(["list", "--json"], {
          env: { PORTLESS_STATE_DIR: tmpDir, PORTLESS_HTTPS: "0" },
        });
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout).routes).toEqual([
          expect.objectContaining({
            hostname: "app.localhost",
            tailscaleService: "api",
            netbirdUrl: "https://app.netbird.example",
          }),
        ]);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("exits 1 with empty stdout when routes.json is corrupt", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-list-corrupt-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "routes.json"), "{");
        const options = {
          cwd: tmpDir,
          env: { PORTLESS_STATE_DIR: tmpDir, PORTLESS_HTTPS: "0" },
        };
        const json = run(["list", "--json"], options);
        expect(json.status).toBe(1);
        expect(json.stdout).toBe("");
        expect(json.stderr).toContain("Corrupted routes file (invalid JSON)");
        const human = run(["list"], options);
        expect(human.status).toBe(1);
        expect(human.stdout).toBe("");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("includes upstream settings from real aliases in JSON", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-list-json-upstream-"));
      const options = {
        cwd: tmpDir,
        env: {
          PORTLESS_STATE_DIR: tmpDir,
          PORTLESS_HTTPS: "0",
          PORTLESS_SYNC_HOSTS: "0",
          PORTLESS_TLD: "localhost",
        },
      };
      try {
        expect(
          run(["alias", "tls", "7443", "--upstream", "https", "--tld", "localhost"], options).status
        ).toBe(0);
        expect(
          run(
            ["alias", "plain", "8080", "--upstream", "http://api.internal", "--tld", "localhost"],
            options
          ).status
        ).toBe(0);
        expect(
          run(
            [
              "alias",
              "authority",
              "9443",
              "--upstream",
              "https://api.internal:8443",
              "--tld",
              "localhost",
            ],
            options
          ).status
        ).toBe(0);
        expect(run(["alias", "direct", "5432", "--tld", "localhost"], options).status).toBe(0);

        const result = run(["list", "--json"], options);
        expect(result.status).toBe(0);
        const listed = JSON.parse(result.stdout) as {
          routes: Array<{ hostname: string; upstream?: { tls?: boolean; host?: string } }>;
        };
        const route = (hostname: string) =>
          listed.routes.find((entry) => entry.hostname === hostname)!;
        expect(route("tls.localhost").upstream).toEqual({ tls: true });
        expect(route("plain.localhost").upstream).toEqual({
          tls: false,
          host: "api.internal",
        });
        expect(route("authority.localhost").upstream).toEqual({
          tls: true,
          host: "api.internal:8443",
        });
        expect(route("direct.localhost")).not.toHaveProperty("upstream");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("shows no active routes message when none registered", () => {
      // Note: the CLI discovers the state dir dynamically. We just verify
      // it doesn't crash and returns 0.
      const { status } = run(["list"]);
      expect(status).toBe(0);
    });

    it("appends uptime after the pid and leaves aliases and legacy routes unchanged", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-list-uptime-"));
      const proxyPort = await getFreePort();
      try {
        fs.writeFileSync(
          path.join(tmpDir, "routes.json"),
          JSON.stringify([
            {
              hostname: "app.localhost",
              port: 4001,
              pid: process.pid,
              registeredAt: Date.now() - 3 * 60 * 60 * 1000,
            },
            { hostname: "docker.localhost", port: 4002, pid: 0 },
            {
              hostname: "tls.localhost",
              port: 4004,
              pid: 0,
              upstream: { tls: true, host: "api.internal:8443" },
            },
            {
              hostname: "plain.localhost",
              port: 4005,
              pid: 0,
              upstream: { tls: false, host: "api.internal" },
            },
            { hostname: "tls-default.localhost", port: 4006, pid: 0, upstream: { tls: true } },
            { hostname: "legacy.localhost", port: 4003, pid: process.pid },
          ])
        );

        const { status, stdout } = run(["list"], {
          env: {
            PORTLESS_STATE_DIR: tmpDir,
            PORTLESS_PORT: proxyPort.toString(),
            PORTLESS_HTTPS: "0",
          },
        });

        expect(status).toBe(0);
        const lines = stdout.split("\n");
        const row = (host: string) => lines.find((l) => l.includes(host))!.trimStart();
        expect(row("app.localhost")).toMatch(/ {2}\(pid \d+\) up 3h$/);
        expect(row("docker.localhost")).toMatch(/ {2}\(alias\)$/);
        expect(row("tls.localhost")).toContain("https://localhost:4004");
        expect(row("plain.localhost")).toContain("http://localhost:4005");
        expect(row("tls-default.localhost")).toContain("https://localhost:4006");
        expect(lines.some((line) => line.trim() === "Host: api.internal:8443")).toBe(true);
        expect(lines.some((line) => line.trim() === "Host: api.internal")).toBe(true);
        expect(row("legacy.localhost")).toMatch(/ {2}\(pid \d+\)$/);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("reports route origin and a missing recorded directory", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-list-origin-"));
      const liveDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-list-live-"));
      const goneDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-list-gone-"));
      const options = { cwd: tmpDir, env: { PORTLESS_STATE_DIR: tmpDir, PORTLESS_HTTPS: "0" } };
      try {
        fs.writeFileSync(
          path.join(tmpDir, "routes.json"),
          JSON.stringify([
            {
              hostname: "live.localhost",
              port: 4001,
              pid: process.pid,
              cwd: liveDir,
              worktreeRoot: liveDir,
              branch: "team-a/live",
            },
            {
              hostname: "gone.localhost",
              port: 4002,
              pid: process.pid,
              cwd: goneDir,
              worktreeRoot: goneDir,
              branch: "team-a/gone",
            },
          ])
        );
        fs.rmSync(goneDir, { recursive: true, force: true });

        const json = run(["list", "--json"], options);
        expect(json.status, json.stderr).toBe(0);
        const listed = JSON.parse(json.stdout).routes as Array<Record<string, unknown>>;
        const live = listed.find((route) => route.hostname === "live.localhost")!;
        expect(live).toEqual(
          expect.objectContaining({ cwd: liveDir, worktreeRoot: liveDir, branch: "team-a/live" })
        );
        expect(live).not.toHaveProperty("state");
        const gone = listed.find((route) => route.hostname === "gone.localhost")!;
        expect(gone).toEqual(
          expect.objectContaining({
            cwd: goneDir,
            worktreeRoot: goneDir,
            branch: "team-a/gone",
            state: "live-missing-dir",
          })
        );

        const human = run(["list"], options);
        expect(human.status, human.stderr).toBe(0);
        expect(human.stdout).toContain(`Directory no longer exists: ${goneDir}`);
        expect(human.stdout).not.toContain(`Directory no longer exists: ${liveDir}`);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        fs.rmSync(liveDir, { recursive: true, force: true });
        fs.rmSync(goneDir, { recursive: true, force: true });
      }
    });
  });

  describe("prune", () => {
    it("stops only verified Windows tunnel executables", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-prune-win-tunnels-"));
      const preload = path.join(tmpDir, "windows.cjs");
      const capture = path.join(tmpDir, "capture.json");
      try {
        fs.writeFileSync(
          preload,
          [
            'const fs = require("node:fs");',
            'const cp = require("node:child_process");',
            'const { syncBuiltinESMExports } = require("node:module");',
            'Object.defineProperty(process, "platform", { value: "win32" });',
            'const names = { 71001: "NGROK.EXE\\r\\n", 71002: "Cloudflared.exe\\r\\n", 71003: "other.exe\\r\\n" };',
            "const calls = { queries: [], signals: [] };",
            "cp.execFileSync = (command, args, options) => {",
            '  if (command !== "powershell.exe") throw new Error("unexpected lookup: " + command);',
            "  calls.queries.push({ command, args, options });",
            "  const pid = args.at(-1).match(/ProcessId = (\\d+)/)?.[1];",
            '  if (!(pid in names)) throw new Error("process unavailable");',
            "  return names[pid];",
            "};",
            "process.kill = (pid, signal) => {",
            '  if (signal === "SIGTERM" && pid >= 71001 && pid <= 71004) {',
            "    calls.signals.push(pid); return true;",
            "  }",
            '  throw Object.assign(new Error("not found"), { code: "ESRCH" });',
            "};",
            "syncBuiltinESMExports();",
            `process.on("exit", () => fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify(calls)));`,
          ].join("\n")
        );
        fs.writeFileSync(
          path.join(tmpDir, "routes.json"),
          JSON.stringify([
            {
              hostname: "verified.localhost",
              port: await getFreePort(),
              pid: 999999,
              ngrokPid: 71001,
              cloudflarePid: 71002,
            },
            {
              hostname: "unverified.localhost",
              port: await getFreePort(),
              pid: 999999,
              ngrokPid: 71003,
              cloudflarePid: 71004,
            },
          ])
        );
        const result = run(["prune"], {
          env: { PORTLESS_STATE_DIR: tmpDir, NODE_OPTIONS: `--require=${preload}` },
        });
        expect(result.status, result.stderr).toBe(0);
        const calls = JSON.parse(fs.readFileSync(capture, "utf-8"));
        expect(calls.signals).toEqual([71001, 71002]);
        expect(calls.queries).toHaveLength(4);
        expect(calls.queries[0]).toMatchObject({
          command: "powershell.exe",
          args: [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            expect.stringContaining("ProcessId = 71001"),
          ],
          options: { windowsHide: true, timeout: expect.any(Number) },
        });
        expect(result.stdout).toContain("verified.localhost - stopped ngrok tunnel");
        expect(result.stdout).toContain("verified.localhost - stopped Cloudflare tunnel");
        expect(result.stdout).not.toContain("unverified.localhost - stopped");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it.skipIf(process.platform === "win32")(
      "keeps a surviving orphan for prune --force",
      async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-prune-retry-"));
        const child = spawn(
          "sh",
          [
            "-c",
            '"$1" -e "$2"',
            "sh",
            process.execPath,
            'process.on("SIGTERM",()=>{});require("net").createServer().listen(0,"127.0.0.1",function(){console.log(this.address().port)})',
          ],
          {
            detached: true,
            stdio: ["ignore", "pipe", "ignore"],
          }
        );
        const tunnels: ReturnType<typeof spawn>[] = [];
        const tailscaleLog = path.join(tmpDir, "tailscale.log");
        writeTailscaleShim(tmpDir);
        const env = {
          PORTLESS_STATE_DIR: tmpDir,
          PORTLESS_TEST_TAILSCALE_LOG: tailscaleLog,
          PATH: `${tmpDir}${path.delimiter}${process.env.PATH}`,
        };
        try {
          for (const binary of ["ngrok", "cloudflared"]) {
            const binaryPath = path.join(tmpDir, binary);
            fs.copyFileSync(process.execPath, binaryPath);
            const tunnel = spawn(
              binaryPath,
              [
                "-e",
                `process.title=${JSON.stringify(binary)};setInterval(()=>{},1000);console.log("ready")`,
              ],
              {
                stdio: ["ignore", "pipe", "ignore"],
              }
            );
            tunnels.push(tunnel);
            await new Promise<void>((resolve, reject) => {
              tunnel.once("error", reject);
              tunnel.stdout!.once("data", () => resolve());
            });
          }
          const port = await new Promise<number>((resolve, reject) => {
            child.once("error", reject);
            child.stdout.once("data", (data) => resolve(Number(data.toString().trim())));
          });
          const childPgid = child.pid!;
          const childStartTime = getProcessStartTime(childPgid);
          expect(childStartTime).toBeTruthy();
          const routesPath = path.join(tmpDir, "routes.json");
          fs.writeFileSync(
            routesPath,
            JSON.stringify([
              {
                hostname: "retry.localhost",
                port,
                pid: 999999,
                childPgid,
                childStartTime,
                tailscaleHttpsPort: 8443,
                ngrokPid: tunnels[0]!.pid,
                cloudflarePid: tunnels[1]!.pid,
              },
            ])
          );
          const readRaw = () =>
            JSON.parse(fs.readFileSync(routesPath, "utf-8")) as Array<Record<string, unknown>>;
          const first = run(["prune"], { env });
          expect(first.status).toBe(0);
          expect(first.stdout).toContain("did not exit");
          expect(first.stdout).toContain("portless prune --force");
          expect(readRaw()).toEqual([
            expect.objectContaining({
              hostname: "retry.localhost",
              port,
              childPgid,
              orphanPid: findPidsOnPort(port)[0],
              orphanStartTime: expect.any(String),
            }),
          ]);
          expect(fs.existsSync(tailscaleLog)).toBe(false);
          for (const tunnel of tunnels) expect(() => process.kill(tunnel.pid!, 0)).not.toThrow();
          expect(first.stdout).not.toContain("stopped");
          const other = run(["alias", "unrelated.localhost", String(await getFreePort())], { env });
          expect(other.status, other.stderr).toBe(0);
          expect(readRaw().filter((route) => route.pid === 999999)).toHaveLength(1);
          const second = run(["prune", "--force"], { env });
          expect(second.status).toBe(0);
          expect(readRaw().filter((route) => route.pid === 999999)).toEqual([]);
          expect(findPidsOnPort(port)).toEqual([]);
          expect(fs.readFileSync(tailscaleLog, "utf-8")).toContain("serve --yes --https=8443 off");
          expect(second.stdout).toContain("stopped ngrok tunnel");
          expect(second.stdout).toContain("stopped Cloudflare tunnel");
          expect(readRaw()).toEqual([
            expect.objectContaining({ hostname: "unrelated.localhost", pid: 0 }),
          ]);
          for (const tunnel of tunnels) {
            if (tunnel.exitCode === null && tunnel.signalCode === null) {
              await new Promise<void>((resolve) => tunnel.once("exit", () => resolve()));
            }
            expect(() => process.kill(tunnel.pid!, 0)).toThrow();
          }
        } finally {
          for (const tunnel of tunnels) tunnel.kill("SIGKILL");
          try {
            process.kill(-child.pid!, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
      15_000
    );

    it.skipIf(process.platform === "win32")(
      "records a route whose group leader exited, then stops it on retry",
      async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-prune-leader-gone-"));
        const routesPath = path.join(tmpDir, "routes.json");
        const tailscaleLog = path.join(tmpDir, "tailscale.log");
        writeTailscaleShim(tmpDir);
        const readRaw = () =>
          JSON.parse(fs.readFileSync(routesPath, "utf-8")) as Array<Record<string, unknown>>;
        const deadRecords = () => readRaw().filter((route) => route.pid === 999999);
        const helperScript = `require("net").createServer().listen(Number(process.argv[1]),"127.0.0.1",()=>{setInterval(()=>{},1000)})`;
        const port = await getFreePort();
        const leader = spawn(
          "sh",
          ["-c", '"$1" -e "$2" "$3" &', "sh", process.execPath, helperScript, String(port)],
          { detached: true, stdio: "ignore" }
        );
        const leaderPid = leader.pid!;
        const leaderStartTime = getProcessStartTime(leaderPid);
        const env = {
          PORTLESS_STATE_DIR: tmpDir,
          PORTLESS_TEST_TAILSCALE_LOG: tailscaleLog,
          PATH: `${tmpDir}${path.delimiter}${process.env.PATH}`,
        };
        try {
          await new Promise<void>((resolve) => leader.once("exit", () => resolve()));
          let holderPid: number | undefined;
          for (let i = 0; i < 100 && holderPid === undefined; i++) {
            holderPid = findPidsOnPort(port)[0];
            if (holderPid === undefined) await new Promise((r) => setTimeout(r, 50));
          }
          expect(holderPid).toBeDefined();
          expect(leaderStartTime).toBeTruthy();
          fs.writeFileSync(
            routesPath,
            JSON.stringify([
              {
                hostname: "leader-gone.localhost",
                port,
                pid: 999999,
                childPgid: leaderPid,
                childStartTime: leaderStartTime,
                tailscaleHttpsPort: 8443,
                registeredAt: Date.now() - 60_000,
              },
            ])
          );

          const first = run(["prune"], { env });
          expect(first.status, first.stderr).toBe(0);
          expect(first.stdout).toContain("outlived its leader");
          expect(first.stdout).toContain(`process ${holderPid} recorded`);
          expect(first.stdout).toContain("skipped 1 route");
          expect(first.stdout).not.toContain("tailscale");
          expect(deadRecords()).toEqual([
            expect.objectContaining({
              hostname: "leader-gone.localhost",
              port,
              childPgid: leaderPid,
              orphanPid: holderPid,
              orphanStartTime: expect.any(String),
            }),
          ]);
          expect(findPidsOnPort(port)).toEqual([holderPid]);
          expect(fs.existsSync(tailscaleLog)).toBe(false);

          expect(
            run(["alias", "add-other.localhost", String(await getFreePort())], { env }).status
          ).toBe(0);
          expect(
            run(["alias", "leader-gone.localhost", String(await getFreePort())], { env }).status
          ).toBe(0);
          expect(deadRecords()).toHaveLength(1);

          const retried = run(["prune", "--force"], { env });
          expect(retried.status, retried.stderr).toBe(0);
          expect(retried.stdout).toContain("killed process group");
          expect(retried.stdout).toContain("route removed");
          expect(deadRecords()).toEqual([]);
          for (let i = 0; i < 100 && findPidsOnPort(port).length > 0; i++) {
            await new Promise((r) => setTimeout(r, 50));
          }
          expect(findPidsOnPort(port)).toEqual([]);
          expect(fs.readFileSync(tailscaleLog, "utf-8")).toContain("serve --yes --https=8443 off");
          expect(readRaw()).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ hostname: "leader-gone.localhost", pid: 0 }),
            ])
          );
        } finally {
          try {
            process.kill(-leaderPid, "SIGKILL");
          } catch {
            // already gone
          }
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
      20_000
    );

    it.skipIf(process.platform === "win32")(
      "keeps a group that ignores SIGTERM after it releases the port",
      async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-prune-port-closed-"));
        const routesPath = path.join(tmpDir, "routes.json");
        const tailscaleLog = path.join(tmpDir, "tailscale.log");
        writeTailscaleShim(tmpDir);
        const env = {
          PORTLESS_STATE_DIR: tmpDir,
          PORTLESS_TEST_TAILSCALE_LOG: tailscaleLog,
          PATH: `${tmpDir}${path.delimiter}${process.env.PATH}`,
        };
        const leader = spawn(
          process.execPath,
          [
            "-e",
            'const server = require("net").createServer().listen(0, "127.0.0.1", function () {' +
              "console.log(this.address().port); });" +
              'process.on("SIGTERM", () => server.close());' +
              "setInterval(() => {}, 1000);",
          ],
          { detached: true, stdio: ["ignore", "pipe", "ignore"] }
        );
        const childPgid = leader.pid!;
        const childStartTime = getProcessStartTime(childPgid);
        const readRaw = () =>
          JSON.parse(fs.readFileSync(routesPath, "utf-8")) as Array<Record<string, unknown>>;
        try {
          const port = await new Promise<number>((resolve, reject) => {
            leader.once("error", reject);
            leader.stdout!.once("data", (data) => resolve(Number(data.toString().trim())));
          });
          expect(childStartTime).toBeTruthy();
          const registeredAt = Date.now() - 60_000;
          fs.writeFileSync(
            routesPath,
            JSON.stringify([
              {
                hostname: "stuck.localhost",
                port,
                pid: 999999,
                childPgid,
                childStartTime,
                tailscaleHttpsPort: 8443,
                registeredAt,
              },
              {
                hostname: "stuck-alt.localhost",
                port,
                pid: 999999,
                childPgid,
                childStartTime,
                registeredAt,
              },
            ])
          );

          const first = run(["prune"], { env });
          expect(first.status, first.stderr).toBe(0);
          expect(first.stdout).toContain("did not exit");
          expect(first.stdout).not.toContain("killed process group");
          expect(first.stdout).toContain(
            "Pruned 0 stale routes, killed 0 orphaned processes, skipped 2 routes"
          );
          for (let i = 0; i < 100 && findPidsOnPort(port).length > 0; i++) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          expect(findPidsOnPort(port)).toEqual([]);
          expect(() => process.kill(childPgid, 0)).not.toThrow();
          expect(readRaw()).toHaveLength(2);
          expect(fs.existsSync(tailscaleLog)).toBe(false);

          const forced = run(["prune", "--force"], { env });
          expect(forced.status, forced.stderr).toBe(0);
          expect(forced.stdout).toContain(`killed process group ${childPgid} (SIGKILL)`);
          expect(forced.stdout).toContain("Pruned 2 stale routes, killed 1 orphaned process");
          expect(readRaw()).toEqual([]);
          expect(fs.readFileSync(tailscaleLog, "utf-8")).toContain("serve --yes --https=8443 off");
        } finally {
          killGroup(childPgid);
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
      20_000
    );

    it.skipIf(process.platform === "win32")(
      "records the member that outlived its leader after the port closed, then stops it",
      async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-prune-member-kept-"));
        const routesPath = path.join(tmpDir, "routes.json");
        const readRaw = () =>
          JSON.parse(fs.readFileSync(routesPath, "utf-8")) as Array<Record<string, unknown>>;
        const leader = spawn(
          "sh",
          [
            "-c",
            '"$1" -e "$2" & wait',
            "sh",
            process.execPath,
            'const server = require("net").createServer().listen(0, "127.0.0.1", function () {' +
              "console.log(this.address().port); });" +
              'process.on("SIGTERM", () => server.close());' +
              "setInterval(() => {}, 1000);",
          ],
          { detached: true, stdio: ["ignore", "pipe", "ignore"] }
        );
        const childPgid = leader.pid!;
        const childStartTime = getProcessStartTime(childPgid);
        try {
          const port = await new Promise<number>((resolve, reject) => {
            leader.once("error", reject);
            leader.stdout!.once("data", (data) => resolve(Number(data.toString().trim())));
          });
          expect(childStartTime).toBeTruthy();
          const memberPid = findPidsOnPort(port)[0];
          expect(memberPid).toBeDefined();
          fs.writeFileSync(
            routesPath,
            JSON.stringify([
              {
                hostname: "member-stuck.localhost",
                port,
                pid: 999999,
                childPgid,
                childStartTime,
                registeredAt: Date.now() - 60_000,
              },
            ])
          );

          const first = run(["prune"], { env: { PORTLESS_STATE_DIR: tmpDir } });
          expect(first.status, first.stderr).toBe(0);
          expect(first.stdout).toContain("did not exit");
          expect(first.stdout).not.toContain("killed process group");
          for (let i = 0; i < 100 && findPidsOnPort(port).length > 0; i++) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          expect(findPidsOnPort(port)).toEqual([]);
          expect(readRaw()).toEqual([
            expect.objectContaining({
              hostname: "member-stuck.localhost",
              childPgid,
              orphanPid: memberPid,
              orphanStartTime: expect.any(String),
            }),
          ]);
          expect(() => process.kill(memberPid!, 0)).not.toThrow();

          const forced = run(["prune", "--force"], { env: { PORTLESS_STATE_DIR: tmpDir } });
          expect(forced.status, forced.stderr).toBe(0);
          expect(forced.stdout).toContain(`killed process group ${childPgid} (SIGKILL)`);
          expect(readRaw()).toEqual([]);
          for (let i = 0; i < 100 && isAlivePid(memberPid!); i++) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          expect(isAlivePid(memberPid!)).toBe(false);
        } finally {
          killGroup(childPgid);
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
      20_000
    );

    it.skipIf(process.platform === "win32")(
      "keeps a group it cannot verify and never kills it",
      async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-prune-unverified-"));
        const routesPath = path.join(tmpDir, "routes.json");
        const pidFile = path.join(tmpDir, "member.pid");
        const leader = spawn(
          "sh",
          [
            "-c",
            '"$1" -e "$2" & echo $! > "$3"',
            "sh",
            process.execPath,
            "setInterval(() => {}, 1000)",
            pidFile,
          ],
          { detached: true, stdio: "ignore" }
        );
        const childPgid = leader.pid!;
        try {
          await new Promise<void>((resolve) => leader.once("exit", () => resolve()));
          const memberPid = Number(fs.readFileSync(pidFile, "utf-8"));
          fs.writeFileSync(
            routesPath,
            JSON.stringify([
              {
                hostname: "unverifiable.localhost",
                port: await getFreePort(),
                pid: 999999,
                childPgid,
                childStartTime: "Thu Jan  1 00:00:00 1970",
                registeredAt: Date.now() - 60_000,
              },
            ])
          );

          for (const args of [["prune"], ["prune", "--force"]]) {
            const result = run(args, { env: { PORTLESS_STATE_DIR: tmpDir } });
            expect(result.status, result.stderr).toBe(0);
            expect(result.stdout).toContain(`process group ${childPgid} could not be verified`);
            expect(result.stdout).toContain("killed 0 orphaned processes");
            expect(isAlivePid(memberPid)).toBe(true);
            expect(
              JSON.parse(fs.readFileSync(routesPath, "utf-8")) as Array<Record<string, unknown>>
            ).toEqual([expect.objectContaining({ hostname: "unverifiable.localhost", childPgid })]);
          }
        } finally {
          killGroup(childPgid);
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
      20_000
    );

    it.skipIf(process.platform === "win32")(
      "never records a holder of a group whose leader identity still mismatches",
      async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-prune-recycled-"));
        const routesPath = path.join(tmpDir, "routes.json");
        const leader = spawn(
          process.execPath,
          [
            "-e",
            'require("net").createServer().listen(0, "127.0.0.1", function () {' +
              "console.log(this.address().port); });" +
              "setInterval(() => {}, 1000);",
          ],
          { detached: true, stdio: ["ignore", "pipe", "ignore"] }
        );
        const childPgid = leader.pid!;
        try {
          const port = await new Promise<number>((resolve, reject) => {
            leader.once("error", reject);
            leader.stdout!.once("data", (data) => resolve(Number(data.toString().trim())));
          });
          fs.writeFileSync(
            routesPath,
            JSON.stringify([
              {
                hostname: "recycled.localhost",
                port,
                pid: 999999,
                childPgid,
                childStartTime: "Thu Jan  1 00:00:00 1970",
                registeredAt: Date.now() - 60_000,
              },
            ])
          );

          for (const args of [["prune"], ["prune", "--force"]]) {
            const result = run(args, { env: { PORTLESS_STATE_DIR: tmpDir } });
            expect(result.status, result.stderr).toBe(0);
            expect(result.stdout).toContain(`process group ${childPgid} could not be verified`);
            expect(result.stdout).toContain("killed 0 orphaned processes");
            expect(result.stdout).not.toContain("outlived its leader");
            const routes = JSON.parse(fs.readFileSync(routesPath, "utf-8")) as Array<
              Record<string, unknown>
            >;
            expect(routes).toHaveLength(1);
            expect(routes[0]).toMatchObject({
              hostname: "recycled.localhost",
              childPgid,
              childStartTime: "Thu Jan  1 00:00:00 1970",
            });
            expect(routes[0]).not.toHaveProperty("orphanPid");
            expect(isAlivePid(childPgid)).toBe(true);
            expect(findPidsOnPort(port)).toEqual([childPgid]);
          }
        } finally {
          killGroup(childPgid);
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
      20_000
    );

    it("leaves a tailscale serve alone while a live route owns its port", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-prune-tailscale-"));
      const routesPath = path.join(tmpDir, "routes.json");
      const tailscaleLog = path.join(tmpDir, "tailscale.log");
      writeTailscaleShim(tmpDir);
      const env = {
        PORTLESS_STATE_DIR: tmpDir,
        PORTLESS_TEST_TAILSCALE_LOG: tailscaleLog,
        PATH: `${tmpDir}${path.delimiter}${process.env.PATH}`,
      };
      const staleOnPort = async (httpsPort: number, liveHttpsPort?: number) => {
        fs.writeFileSync(
          routesPath,
          JSON.stringify([
            {
              hostname: "dead.localhost",
              port: await getFreePort(),
              pid: 999999,
              tailscaleHttpsPort: httpsPort,
              registeredAt: Date.now() - 60_000,
            },
            {
              hostname: "live.localhost",
              port: await getFreePort(),
              pid: 0,
              ...(liveHttpsPort === undefined ? {} : { tailscaleHttpsPort: liveHttpsPort }),
              registeredAt: Date.now(),
            },
          ])
        );
        const result = run(["prune"], { env });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("route removed");
        return fs.existsSync(tailscaleLog) ? fs.readFileSync(tailscaleLog, "utf-8") : "";
      };
      try {
        expect(await staleOnPort(8443, 8443)).toBe("");
        fs.rmSync(tailscaleLog, { force: true });
        expect(await staleOnPort(8443)).toContain("serve --yes --https=8443 off");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it.skipIf(process.platform === "win32")(
      "keeps a stale Tailscale share when removal fails and retries it",
      async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-prune-share-retry-"));
        const routesPath = path.join(tmpDir, "routes.json");
        const binary = path.join(tmpDir, "tailscale");
        const log = path.join(tmpDir, "tailscale.log");
        const env = {
          PORTLESS_STATE_DIR: tmpDir,
          PORTLESS_TEST_TAILSCALE_LOG: log,
          PATH: `${tmpDir}${path.delimiter}${process.env.PATH ?? ""}`,
        };
        try {
          const route = {
            hostname: "stale.localhost",
            port: await getFreePort(),
            pid: 999999,
            registeredAt: Date.now() - 60_000,
            tailscaleShare: { kind: "https", port: 8443 },
          };
          fs.writeFileSync(routesPath, JSON.stringify([route]));
          fs.writeFileSync(binary, '#!/bin/sh\necho "permission denied" >&2\nexit 1\n', {
            mode: 0o755,
          });
          const failed = run(["prune"], { env });
          expect(failed.status, failed.stderr).toBe(0);
          expect(failed.stderr).toContain(
            "could not remove tailscale serve on port 8443; route kept"
          );
          expect(JSON.parse(fs.readFileSync(routesPath, "utf-8"))).toEqual([route]);
          writeTailscaleShim(tmpDir);
          const retried = run(["prune"], { env });
          expect(retried.status, retried.stderr).toBe(0);
          expect(retried.stdout).toContain("removed tailscale serve on port 8443");
          expect(fs.readFileSync(log, "utf-8")).toContain("serve --yes --https=8443 off");
          expect(JSON.parse(fs.readFileSync(routesPath, "utf-8"))).toEqual([]);
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    );

    it("does not unshare a stale service while a live route owns the same key", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-prune-service-"));
      const routesPath = path.join(tmpDir, "routes.json");
      const log = path.join(tmpDir, "tailscale.log");
      try {
        writeTailscaleShim(tmpDir);
        const share = { kind: "service", serviceId: "svc:api", serviceName: "api" };
        const live = {
          hostname: "live.localhost",
          port: await getFreePort(),
          pid: 0,
          registeredAt: Date.now(),
          tailscaleShare: share,
        };
        fs.writeFileSync(
          routesPath,
          JSON.stringify([
            {
              hostname: "stale.localhost",
              port: await getFreePort(),
              pid: 999999,
              registeredAt: Date.now() - 60_000,
              tailscaleShare: share,
            },
            live,
          ])
        );
        const result = run(["prune"], {
          env: {
            PORTLESS_STATE_DIR: tmpDir,
            PORTLESS_TEST_TAILSCALE_LOG: log,
            PATH: `${tmpDir}${path.delimiter}${process.env.PATH ?? ""}`,
          },
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("stale.localhost");
        expect(result.stdout).toContain("route removed");
        expect(fs.existsSync(log)).toBe(false);
        expect(JSON.parse(fs.readFileSync(routesPath, "utf-8"))).toEqual([live]);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("removes a stale route without killing an unrelated process on its port", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-prune-safe-"));
      const listener = net.createServer();
      try {
        await new Promise<void>((resolve, reject) => {
          listener.once("error", reject);
          listener.listen(0, "127.0.0.1", resolve);
        });
        const address = listener.address();
        if (!address || typeof address === "string")
          throw new Error("Listener address unavailable");
        const route = {
          hostname: "stale.localhost",
          port: address.port,
          pid: 999999,
          childPgid: 999999,
          childStartTime: "leader-start",
          registeredAt: Date.now() - 60_000,
        };
        const routesPath = path.join(tmpDir, "routes.json");
        fs.writeFileSync(routesPath, JSON.stringify([route]));

        const first = run(["prune"], { env: { PORTLESS_STATE_DIR: tmpDir } });
        expect(first.status).toBe(0);
        expect(first.stdout).toContain("still holds the port and was not killed");
        expect(first.stdout).not.toContain("recorded");
        expect(listener.listening).toBe(true);
        expect(JSON.parse(fs.readFileSync(routesPath, "utf-8"))).toEqual([]);
      } finally {
        if (listener.listening)
          await new Promise<void>((resolve) => listener.close(() => resolve()));
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it.skipIf(process.platform === "win32")(
      "drops a stale recovery record once its orphaned group and tunnel are gone",
      async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-start-recovery-"));
        const routesPath = path.join(tmpDir, "routes.json");
        const binaryPath = path.join(tmpDir, "ngrok");
        fs.copyFileSync(process.execPath, binaryPath);
        const tunnel = spawn(
          binaryPath,
          ["-e", 'process.title="ngrok";setInterval(() => {}, 1000)'],
          { stdio: "ignore" }
        );
        const env = {
          PORTLESS_STATE_DIR: tmpDir,
          PORTLESS_PORT: String(await getFreePort()),
          PORTLESS_HTTPS: "0",
        };
        try {
          fs.writeFileSync(
            routesPath,
            JSON.stringify([
              {
                hostname: "stale.localhost",
                port: await getFreePort(),
                pid: 999999,
                childPgid: 999999,
                childStartTime: "leader-start",
                ngrokPid: tunnel.pid,
                registeredAt: Date.now() - 60_000,
              },
            ])
          );

          const result = run(["myapp", "node", "-e", "process.exit(0)"], { env });

          expect(result.status, result.stderr).toBe(0);
          expect(result.stderr).toContain("Stopped orphaned ngrok tunnel");
          expect(JSON.parse(fs.readFileSync(routesPath, "utf-8"))).toEqual([]);
          await new Promise<void>((resolve) => {
            if (tunnel.exitCode !== null || tunnel.signalCode !== null) resolve();
            else tunnel.once("exit", () => resolve());
          });
          expect(isAlivePid(tunnel.pid!)).toBe(false);
        } finally {
          tunnel.kill("SIGKILL");
          run(["proxy", "stop"], { env });
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
      20_000
    );
  });

  describe("corrupt routes file recovery", () => {
    it("quarantines the file and starts the proxy", async () => {
      const state = fs.mkdtempSync(path.join(os.tmpdir(), "portless-corrupt-proxy-"));
      const port = await getFreePort();
      const env = { PORTLESS_STATE_DIR: state, PORTLESS_HTTPS: "0", PORTLESS_PORT: String(port) };
      try {
        fs.writeFileSync(path.join(state, "routes.json"), "{");
        const start = run(["proxy", "start", "--no-tls", "-p", String(port)], { env });
        expect(start.status, start.stdout + start.stderr).toBe(0);
        expect(start.stderr).toContain("Moved corrupted routes file");
        expect(fs.readdirSync(state).some((file) => file.startsWith("routes.json.corrupt-"))).toBe(
          true
        );
        const listed = run(["list", "--json"], { env });
        expect(listed.status).toBe(0);
        expect(JSON.parse(listed.stdout)).toEqual({ routes: [] });
      } finally {
        run(["proxy", "stop", "--port", String(port)], { env });
        fs.rmSync(state, { recursive: true, force: true });
      }
    });

    it("runs a named app when the file is corrupt", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-corrupt-app-"));
      const state = fs.mkdtempSync(path.join(os.tmpdir(), "portless-corrupt-app-state-"));
      const port = await getFreePort();
      const env: Record<string, string | undefined> = {
        ...process.env,
        PORTLESS_STATE_DIR: state,
        PORTLESS_HTTPS: "0",
        PORTLESS_PORT: String(port),
        NO_COLOR: "1",
      };
      for (const key of Object.keys(env)) {
        if (key.startsWith("npm_") || key.startsWith("PNPM_")) delete env[key];
      }
      fs.writeFileSync(
        path.join(root, "server.cjs"),
        'const http=require("node:http");http.createServer((q,r)=>r.end("ok")).listen(Number(process.env.PORT),process.env.HOST||"127.0.0.1");\n'
      );
      fs.writeFileSync(path.join(state, "routes.json"), "{");
      const child = spawn(process.execPath, [CLI_PATH, "myapp", "node", "server.cjs"], {
        cwd: root,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout?.on("data", (chunk) => (output += chunk.toString()));
      child.stderr?.on("data", (chunk) => (output += chunk.toString()));
      try {
        let routes: Array<{ hostname: string }> = [];
        for (let i = 0; i < 60; i++) {
          const listed = run(["list", "--json"], { env });
          if (listed.status === 0) routes = JSON.parse(listed.stdout).routes;
          if (routes.length > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        expect(routes, output).toHaveLength(1);
        expect(routes[0]!.hostname).toContain("myapp");
        expect(output).toContain("Moved corrupted routes file");
      } finally {
        await stopChild(child);
        run(["proxy", "stop", "--port", String(port)], { env });
        for (const dir of [root, state]) {
          try {
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
          } catch {
            // Windows can keep the directory busy briefly after the child exits.
          }
        }
      }
    }, 30_000);
  });

  describe("doctor", () => {
    it("prints help with --help", () => {
      const { status, stdout } = run(["doctor", "--help"]);
      expect(status).toBe(0);
      expect(stdout).toContain("portless doctor");
      expect(stdout).toContain("state");
      expect(stdout).toContain("does not start");
      expect(stdout).toContain("Exit codes:");
      expect(stdout).toMatch(/2\s+Invalid arguments/);
    });

    it("reports a stopped proxy as a warning and exits 0", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-doctor-stopped-"));
      const proxyPort = await getFreePort();
      try {
        const { status, stdout } = run(["doctor"], {
          env: {
            PORTLESS_STATE_DIR: tmpDir,
            PORTLESS_PORT: proxyPort.toString(),
            PORTLESS_HTTPS: "0",
          },
        });

        expect(status).toBe(0);
        expect(stdout).toContain("portless doctor");
        expect(stdout).toContain(`Proxy is not running on port ${proxyPort}`);
        expect(stdout).toContain("Summary: 0 failures");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("prints the report as JSON with --json and exits 0 when nothing fails", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-doctor-json-"));
      const proxyPort = await getFreePort();
      try {
        const { status, stdout, stderr } = run(["doctor", "--json"], {
          env: {
            PORTLESS_STATE_DIR: tmpDir,
            PORTLESS_PORT: proxyPort.toString(),
            PORTLESS_HTTPS: "0",
          },
        });

        expect(status).toBe(0);
        const report = JSON.parse(stdout);
        expect(stdout.trim()).toBe(JSON.stringify(report));
        expect(Object.keys(report).sort()).toEqual([
          "findings",
          "mode",
          "nodeVersion",
          "platform",
          "proxyTarget",
          "stateDir",
          "summary",
          "version",
        ]);
        expect(report.version).toMatch(/^\d+\.\d+\.\d+/);
        expect(report.nodeVersion).toBe(process.versions.node);
        expect(report.platform).toBe(`${process.platform} ${process.arch}`);
        expect(fs.realpathSync(report.stateDir)).toBe(fs.realpathSync(tmpDir));
        expect(report.proxyTarget).toBe(`http://127.0.0.1:${proxyPort}`);
        expect(report.mode).toBe("HTTP, .localhost");
        expect(report.findings.length).toBeGreaterThan(0);
        for (const finding of report.findings) {
          expect(["ok", "warn", "fail", "info"]).toContain(finding.status);
          expect(typeof finding.message).toBe("string");
          if (finding.hint !== undefined) expect(typeof finding.hint).toBe("string");
        }
        expect(report.summary).toEqual({
          failures: report.findings.filter((f: { status: string }) => f.status === "fail").length,
          warnings: report.findings.filter((f: { status: string }) => f.status === "warn").length,
        });
        expect(report.summary.failures).toBe(0);
        expect(stderr).not.toContain('"findings"');
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("keeps stdout to JSON and exits 1 when a check fails with --json", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-doctor-json-fail-"));
      const server = http.createServer((_req, res) => {
        res.end("not portless");
      });

      try {
        const proxyPort = await new Promise<number>((resolve) => {
          server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            if (addr && typeof addr !== "string") {
              resolve(addr.port);
            }
          });
        });

        const { status, stdout } = run(["doctor", "--json"], {
          env: {
            PORTLESS_STATE_DIR: tmpDir,
            PORTLESS_PORT: proxyPort.toString(),
            PORTLESS_HTTPS: "0",
          },
        });

        expect(status).toBe(1);
        const report = JSON.parse(stdout);
        expect(stdout.trim()).toBe(JSON.stringify(report));
        const failures = report.findings.filter((f: { status: string }) => f.status === "fail");
        expect(report.summary).toEqual({
          failures: failures.length,
          warnings: report.findings.filter((f: { status: string }) => f.status === "warn").length,
        });
        expect(failures.length).toBeGreaterThan(0);
        expect(
          failures.some((f: { message: string }) =>
            f.message.includes(`Port ${proxyPort} is in use, but it is not a portless proxy`)
          )
        ).toBe(true);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("flushes a large failed JSON report when stdout is paused", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-doctor-json-pipe-"));
      const server = http.createServer((_req, res) => {
        res.end("not portless");
      });

      try {
        const proxyPort = await new Promise<number>((resolve) => {
          server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            if (addr && typeof addr !== "string") {
              resolve(addr.port);
            }
          });
        });
        fs.writeFileSync(path.join(tmpDir, "proxy.lan"), "192.0.2.1\n");
        fs.writeFileSync(
          path.join(tmpDir, "routes.json"),
          JSON.stringify(
            Array.from({ length: 3000 }, (_, index) => ({
              hostname: `route-${index}.localhost`,
              port: 70000,
              pid: 0,
            }))
          )
        );

        const env: Record<string, string | undefined> = { ...process.env };
        delete env.PNPM_SCRIPT_SRC_DIR;
        if (env.npm_command === "exec") delete env.npm_command;
        Object.assign(env, {
          NO_COLOR: "1",
          PORTLESS_STATE_DIR: tmpDir,
          PORTLESS_PORT: proxyPort.toString(),
          PORTLESS_HTTPS: "0",
        });

        const child = spawn(process.execPath, [CLI_PATH, "doctor", "--json"], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        let paused = false;
        child.stdout.setEncoding("utf-8");
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
          if (paused) return;
          paused = true;
          child.stdout.pause();
          setTimeout(() => child.stdout.resume(), 300);
        });
        child.stderr.setEncoding("utf-8");
        child.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });
        const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve, reject) => {
            child.on("error", reject);
            child.on("close", (code, signal) => resolve({ code, signal }));
          }
        );

        const result = await exit;

        expect(result).toEqual({ code: 1, signal: null });
        expect(stderr).not.toContain('"findings"');
        expect(Buffer.byteLength(stdout)).toBeGreaterThan(256 * 1024);
        const report = JSON.parse(stdout);
        expect(stdout.trim()).toBe(JSON.stringify(report));
        expect(report.findings.length).toBeGreaterThanOrEqual(3000);
        expect(report.summary.failures).toBeGreaterThan(0);
        expect(
          report.findings.some((finding: { message: string }) =>
            finding.message.includes(`Port ${proxyPort} is in use, but it is not a portless proxy`)
          )
        ).toBe(true);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("exits 2 with empty stdout for an unknown flag with --json", () => {
      const { status, stdout, stderr } = run(["doctor", "--json", "--bogus"]);
      expect(status).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toContain('Error: Unknown flag "--bogus" for portless doctor.');
    });

    it("does not fail for a missing nested state directory with a writable ancestor", async () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "portless-doctor-nested-"));
      const proxyPort = await getFreePort();
      const stateDir = path.join(tmpRoot, "missing", "state");
      try {
        const { status, stdout } = run(["doctor"], {
          env: {
            PORTLESS_STATE_DIR: stateDir,
            PORTLESS_PORT: proxyPort.toString(),
            PORTLESS_HTTPS: "0",
          },
        });

        expect(status).toBe(0);
        expect(stdout).toContain(`State directory has not been created yet: ${stateDir}`);
        expect(stdout).toContain("Summary: 0 failures");
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it("does not require OpenSSL when persisted proxy state is HTTP", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-doctor-http-"));
      const proxyPort = await getFreePort();
      try {
        fs.writeFileSync(path.join(tmpDir, "proxy.port"), proxyPort.toString());

        const { status, stdout } = run(["doctor"], {
          env: {
            PORTLESS_STATE_DIR: tmpDir,
            PATH: tmpDir,
          },
        });

        expect(status).toBe(0);
        expect(stdout).toContain("HTTPS is disabled for the current proxy state.");
        expect(stdout).not.toContain("OpenSSL is not available");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("does not require generated CA checks when proxy state uses a custom certificate", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-doctor-custom-cert-"));
      const proxyPort = await getFreePort();
      try {
        fs.writeFileSync(path.join(tmpDir, "proxy.port"), proxyPort.toString());
        fs.writeFileSync(path.join(tmpDir, "proxy.tls"), "1");
        fs.writeFileSync(path.join(tmpDir, "proxy.custom-cert"), "1");

        const { status, stdout } = run(["doctor"], {
          env: {
            PORTLESS_STATE_DIR: tmpDir,
            PATH: tmpDir,
          },
        });

        expect(status).toBe(0);
        expect(stdout).toContain("Proxy is configured with a custom TLS certificate.");
        expect(stdout).toContain("Generated local CA is not required for custom TLS certificates.");
        expect(stdout).not.toContain("OpenSSL is not available");
        expect(stdout).not.toContain("Generated CA file is missing");
        expect(stdout).not.toContain("Local CA has not been generated");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("exits 1 when the proxy port is occupied by a non-portless process", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-doctor-conflict-"));
      const server = http.createServer((_req, res) => {
        res.end("not portless");
      });

      try {
        const proxyPort = await new Promise<number>((resolve) => {
          server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            if (addr && typeof addr !== "string") {
              resolve(addr.port);
            }
          });
        });

        const { status, stdout } = run(["doctor"], {
          env: {
            PORTLESS_STATE_DIR: tmpDir,
            PORTLESS_PORT: proxyPort.toString(),
            PORTLESS_HTTPS: "0",
          },
        });

        expect(status).toBe(1);
        expect(stdout).toContain(`Port ${proxyPort} is in use, but it is not a portless proxy`);
        expect(stdout).toContain("Summary: 1 failure");
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("fails doctor when routes.json is corrupted", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-doctor-routes-"));
      const proxyPort = await getFreePort();
      try {
        fs.writeFileSync(path.join(tmpDir, "routes.json"), "{");

        const { status, stdout } = run(["doctor"], {
          env: {
            PORTLESS_STATE_DIR: tmpDir,
            PORTLESS_PORT: proxyPort.toString(),
            PORTLESS_HTTPS: "0",
          },
        });

        expect(status).toBe(1);
        expect(stdout).toContain("Could not read routes");
        expect(stdout).toContain("Corrupted routes file (invalid JSON)");
        expect(stdout).toContain("Summary: 1 failure");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("warns when a route has an invalid port instead of crashing", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-doctor-bad-port-"));
      const proxyPort = await getFreePort();
      try {
        fs.writeFileSync(
          path.join(tmpDir, "routes.json"),
          JSON.stringify([{ hostname: "bad.localhost", port: 99999, pid: 0 }])
        );

        const { status, stdout, stderr } = run(["doctor"], {
          env: {
            PORTLESS_STATE_DIR: tmpDir,
            PORTLESS_PORT: proxyPort.toString(),
            PORTLESS_HTTPS: "0",
          },
        });

        expect(status).toBe(0);
        expect(stdout).toContain("Route bad.localhost has invalid port 99999.");
        expect(stdout).toContain("Summary: 0 failures");
        expect(stderr).not.toContain("Port should be");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("does not report an alive stale PID file as healthy", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-doctor-pid-"));
      const proxyPort = await getFreePort();
      try {
        fs.writeFileSync(path.join(tmpDir, "proxy.port"), proxyPort.toString());
        fs.writeFileSync(path.join(tmpDir, "proxy.pid"), process.pid.toString());

        const { status, stdout } = run(["doctor"], {
          env: {
            PORTLESS_STATE_DIR: tmpDir,
            PORTLESS_HTTPS: "0",
          },
        });

        expect(status).toBe(0);
        expect(stdout).toContain(
          `Proxy PID file points to PID ${process.pid}, but no portless proxy is responding on port ${proxyPort}.`
        );
        expect(stdout).not.toContain("Proxy PID file points to a running process");
        expect(stdout).not.toContain("Proxy PID file points to the responding proxy process");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("reports a responding proxy and registered route", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-doctor-healthy-"));
      const appServer = http.createServer((_req, res) => {
        res.end("app");
      });
      let proxyChild: ReturnType<typeof spawn> | undefined;

      try {
        const proxyPort = await getFreePort();
        const proxyScriptPath = path.join(tmpDir, "proxy-server.cjs");
        fs.writeFileSync(
          proxyScriptPath,
          [
            'const http = require("node:http");',
            "const server = http.createServer((_req, res) => {",
            '  res.setHeader("X-Portless", "1");',
            '  res.end("ok");',
            "});",
            `server.listen(${proxyPort}, "127.0.0.1");`,
            'process.on("SIGTERM", () => server.close(() => process.exit(0)));',
          ].join("\n") + "\n"
        );
        proxyChild = spawn(process.execPath, [proxyScriptPath], {
          stdio: "ignore",
        });
        await waitForHttpHeader(proxyPort, "X-Portless", "1");

        const appPort = await new Promise<number>((resolve) => {
          appServer.listen(0, "127.0.0.1", () => {
            const addr = appServer.address();
            if (addr && typeof addr !== "string") {
              resolve(addr.port);
            }
          });
        });

        fs.writeFileSync(path.join(tmpDir, "proxy.port"), proxyPort.toString());
        fs.writeFileSync(
          path.join(tmpDir, "routes.json"),
          JSON.stringify([{ hostname: "myapp.localhost", port: appPort, pid: 0 }])
        );

        const { status, stdout } = run(["doctor"], {
          env: {
            PORTLESS_STATE_DIR: tmpDir,
            PORTLESS_HTTPS: "0",
          },
        });

        expect(status).toBe(0);
        expect(stdout).toContain(`Proxy is responding on port ${proxyPort}`);
        expect(stdout).toContain("Routes: 1 active route");
        expect(stdout).toContain("Summary: 0 failures");
      } finally {
        if (proxyChild) await stopChild(proxyChild);
        await new Promise<void>((resolve) => appServer.close(() => resolve()));
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("finds a backend that listens only on the route's bind address", async (ctx) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-doctor-bind-"));
      const backend = http.createServer((_req, res) => res.end("ok"));
      const bound = await new Promise<boolean>((resolve) => {
        backend.once("error", () => resolve(false));
        backend.listen(0, "127.0.0.2", () => resolve(true));
      });
      // macOS runs without the 127.0.0.0/8 aliases configured until added.
      if (!bound) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        ctx.skip();
      }
      const backendPort = (backend.address() as net.AddressInfo).port;
      // Pin the proxy port. With HTTPS off the default is 80, and a Windows
      // runner holds that port with System, so doctor reports a failure that
      // has nothing to do with the route this test covers.
      const proxyPort = await getFreePort();
      try {
        fs.writeFileSync(
          path.join(tmpDir, "routes.json"),
          JSON.stringify([
            {
              hostname: "api.localhost",
              port: backendPort,
              pid: process.pid,
              bindHost: "127.0.0.2",
            },
          ])
        );

        const { status, stdout } = run(["doctor"], {
          env: {
            PORTLESS_STATE_DIR: tmpDir,
            PORTLESS_PORT: proxyPort.toString(),
            PORTLESS_HTTPS: "0",
          },
        });

        expect(status).toBe(0);
        expect(stdout).toContain("Routes: 1 active route");
        expect(stdout).toContain("Summary: 0 failures");
        expect(stdout).not.toContain("but nothing is listening there");
      } finally {
        await new Promise<void>((resolve) => backend.close(() => resolve()));
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("does not bypass doctor when PORTLESS=0 is set", () => {
      const { status, stderr } = run(["doctor", "typo"], {
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(2);
      expect(stderr).toContain("Unexpected argument");
      expect(stderr).not.toContain("ENOENT");
    });
  });

  describe("proxy", () => {
    it("shows proxy usage hint for bare 'proxy' command", () => {
      const { status, stdout } = run(["proxy"]);
      expect(status).toBe(0);
      expect(stdout).toContain("proxy start");
      expect(stdout).toContain("proxy stop");
      expect(stdout).toContain("--foreground");
    });

    it("exits 2 for unknown proxy subcommand", () => {
      const { status, stderr } = run(["proxy", "unknown"]);
      expect(status).toBe(2);
      expect(stderr).toContain('Unknown proxy subcommand "unknown"');
    });

    it("rejects an unknown or conflicting start flag before starting the proxy", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-proxy-args-"));
      const testPort = await getFreePort();
      try {
        for (const [flags, message] of [
          [["--forground"], "Unknown flag"],
          [["--cloudflare"], 'Unknown flag "--cloudflare" for portless proxy start.'],
          [["--no-tls", "--https"], "--https and --no-tls cannot be used together."],
          [["--https", "--no-tls"], "--https and --no-tls cannot be used together."],
          [["--ip", "10.1.1.1", "--ip", "10.2.2.2"], "--ip can only be given once."],
        ]) {
          const { status, stderr } = run(["proxy", "start", ...flags], {
            env: {
              PORTLESS_STATE_DIR: tmpDir,
              PORTLESS_PORT: String(testPort),
              PORTLESS_HTTPS: "0",
            },
          });
          expect(status).toBe(2);
          expect(stderr).toContain(message);
          expect(stderr).not.toContain("--lan-ip-auto");
          expect(fs.existsSync(path.join(tmpDir, "proxy.pid"))).toBe(false);
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("rejects an invalid --tld value as a usage error", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-proxy-tld-"));
      try {
        const { status, stderr } = run(["proxy", "start", "--tld", "_bad"], {
          env: { PORTLESS_STATE_DIR: tmpDir, PORTLESS_HTTPS: "0" },
        });
        expect(status).toBe(2);
        expect(stderr).toContain("Invalid TLD");
        expect(stderr).toContain("portless proxy start --help");
        expect(fs.existsSync(path.join(tmpDir, "proxy.pid"))).toBe(false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("compose", () => {
    it.skipIf(process.platform === "win32")(
      "keeps container output on stdout and compose diagnostics on stderr",
      async () => {
        const routed = {
          name: "myapp",
          services: { web: { ports: [{ target: 3000, published: "3000" }] } },
        };
        const containerOut = "web-1  | ready on http://0.0.0.0:3000\nweb-1  | GET / 200 4ms\n";
        const result = await runComposeUpDetached({ model: routed, upStdout: containerOut });

        expect(result.status).toBe(0);
        expect(result.stdout).toBe(containerOut);
        expect(result.stderr).toContain("portless compose myapp");
        expect(result.stderr).toContain(
          `-> http://web.myapp.localhost:${result.proxyPort}  (web:3000)`
        );
      }
    );

    it.skipIf(process.platform === "win32")(
      "sends the no-route notice and kept ports to stderr",
      async () => {
        const databaseOnly = {
          name: "myapp",
          services: { db: { ports: [{ target: 5432, published: "5432" }] } },
        };
        const containerOut = "db-1  | database system is ready\n";
        const result = await runComposeUpDetached({ model: databaseOnly, upStdout: containerOut });

        expect(result.status).toBe(0);
        expect(result.stdout).toBe(containerOut);
        expect(result.stderr).toContain("db:5432 keeps host port 5432 (not HTTP)");
        expect(result.stderr).toContain("No published HTTP ports found. Nothing to route.");
      }
    );

    it.skipIf(process.platform === "win32")(
      "keeps docker's exit code and stdout when a detached up fails",
      async () => {
        const routed = {
          name: "myapp",
          services: { web: { ports: [{ target: 3000, published: "3000" }] } },
        };
        const containerOut = "web-1  | image pull failed\n";
        const result = await runComposeUpDetached({
          model: routed,
          upStdout: containerOut,
          upExit: 3,
        });

        expect(result.status).toBe(3);
        expect(result.stdout).toBe(containerOut);
        expect(result.stderr).toContain("portless compose myapp");
        expect(result.stderr).not.toContain("-> http");
      }
    );

    it("prints help and exits 0 with no arguments", () => {
      const { status, stdout } = run(["compose"]);
      expect(status).toBe(0);
      expect(stdout).toContain("portless compose");
    });

    it("treats an unknown global flag without a subcommand as a usage error", () => {
      const { status, stderr } = run(["compose", "--bad"]);
      expect(status).toBe(2);
      expect(stderr).toContain('Unknown flag "--bad" for portless compose.');
    });

    it("prints compose help when --help is given with a bad flag", () => {
      for (const args of [
        ["compose", "--help", "--bad"],
        ["compose", "--bad", "--help"],
        ["compose", "--help=true"],
      ]) {
        const { status, stdout } = run(args);
        expect(status).toBe(0);
        expect(stdout).toContain("portless compose");
      }
    });

    it.skipIf(process.platform === "win32")(
      "rejects a bad global flag before a subcommand, even with child help, without running docker",
      () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-compose-globals-"));
        const log = path.join(tmpDir, "docker.log");
        try {
          const docker = path.join(tmpDir, "docker");
          fs.writeFileSync(docker, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$STUB_LOG"\nexit 1\n', {
            mode: 0o755,
          });
          for (const extra of [[], ["--help"], ["-h"]] as const) {
            for (const subcommand of ["up", "down", "ps", "config"]) {
              const { status, stdout, stderr } = run(["compose", "--bad", subcommand, ...extra], {
                env: { PATH: `${tmpDir}:${process.env.PATH}`, STUB_LOG: log, PORTLESS: undefined },
              });
              expect(status).toBe(2);
              expect(stdout).toBe("");
              expect(stderr).toContain('Unknown flag "--bad" for portless compose.');
              expect(stderr).toContain("See: portless compose --help");
            }
          }
          expect(fs.existsSync(log)).toBe(false);
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    );

    it.skipIf(process.platform === "win32")(
      "keeps docker's exit code and arguments for the commands portless passes through",
      () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-compose-passthrough-"));
        const log = path.join(tmpDir, "docker.log");
        try {
          const docker = path.join(tmpDir, "docker");
          fs.writeFileSync(
            docker,
            '#!/bin/sh\nprintf "%s\\n" "$*" >> "$STUB_LOG"\necho "docker $*"\nexit 7\n',
            { mode: 0o755 }
          );
          const env = { PATH: `${tmpDir}:${process.env.PATH}`, STUB_LOG: log, PORTLESS: undefined };
          for (const [args, expected] of [
            [["compose", "ps", "--bad"], "compose ps --bad"],
            [["compose", "--", "logs", "-n", "5"], "compose logs -n 5"],
            [["compose", "-f", "compose.dev.yml", "config"], "compose -f compose.dev.yml config"],
            [["compose", "-fcompose.dev.yml", "config"], "compose -fcompose.dev.yml config"],
            [["compose", "-f=compose.dev.yml", "ps"], "compose -f=compose.dev.yml ps"],
            [["compose", "-pdemo", "config"], "compose -pdemo config"],
            [["compose", "-p=demo", "ps"], "compose -p=demo ps"],
            [["compose", "--workdir", "/app", "logs"], "compose --workdir /app logs"],
            [["compose", "--dry-run=true", "config"], "compose --dry-run=true config"],
            [["compose", "--help=false", "ps"], "compose --help=false ps"],
            [
              ["compose", "-fcompose.dev.yml", "up", "--help"],
              "compose -fcompose.dev.yml up --help",
            ],
            [
              ["compose", "-fcompose.dev.yml", "--", "logs", "-n", "5"],
              "compose -fcompose.dev.yml logs -n 5",
            ],
          ] as const) {
            fs.rmSync(log, { force: true });
            const { status, stdout } = run([...args], { env });
            expect(status).toBe(7);
            expect(stdout).toContain(`docker ${expected}`);
            expect(fs.readFileSync(log, "utf-8").trim()).toBe(expected);
          }
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    );

    it.skipIf(process.platform === "win32")(
      "leaves --ip= and --script= after a compose subcommand for docker",
      () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-compose-run-flags-"));
        const log = path.join(tmpDir, "docker.log");
        try {
          const docker = path.join(tmpDir, "docker");
          fs.writeFileSync(
            docker,
            '#!/bin/sh\nprintf "%s\\n" "$*" >> "$STUB_LOG"\necho "docker $*"\nexit 7\n',
            { mode: 0o755 }
          );
          const env = { PATH: `${tmpDir}:${process.env.PATH}`, STUB_LOG: log, PORTLESS: undefined };
          for (const [args, expected] of [
            [
              ["compose", "run", "web", "node", "s.js", "--script=x"],
              "compose run web node s.js --script=x",
            ],
            [
              ["compose", "run", "web", "node", "s.js", "--ip=127.0.0.1"],
              "compose run web node s.js --ip=127.0.0.1",
            ],
          ] as const) {
            fs.rmSync(log, { force: true });
            const { status, stdout } = run([...args], { env });
            expect(status).toBe(7);
            expect(stdout).toContain(`docker ${expected}`);
            expect(fs.readFileSync(log, "utf-8").trim()).toBe(expected);
          }
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    );

    it.skipIf(process.platform === "win32")(
      "keeps the wrapper's -- off the docker down command",
      () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-compose-down-sep-"));
        const log = path.join(tmpDir, "docker.log");
        try {
          const docker = path.join(tmpDir, "docker");
          fs.writeFileSync(docker, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$STUB_LOG"\nexit 0\n', {
            mode: 0o755,
          });
          const { status } = run(["compose", "-f", "compose.yml", "--", "down"], {
            env: {
              PATH: `${tmpDir}:${process.env.PATH}`,
              STUB_LOG: log,
              PORTLESS: undefined,
              PORTLESS_STATE_DIR: path.join(tmpDir, "state"),
            },
          });
          expect(status).toBe(0);
          const calls = fs.readFileSync(log, "utf-8").trim().split("\n");
          expect(calls).toContain("compose -f compose.yml down");
          expect(calls.some((call) => call.includes("-- down"))).toBe(false);
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    );

    it.skipIf(process.platform === "win32")("passes raw argv through when PORTLESS=0", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-compose-bypass-"));
      const log = path.join(tmpDir, "docker.log");
      try {
        const docker = path.join(tmpDir, "docker");
        fs.writeFileSync(
          docker,
          '#!/bin/sh\nprintf "%s\\n" "$*" >> "$STUB_LOG"\necho "docker $*"\nexit 9\n',
          { mode: 0o755 }
        );
        const { status, stdout } = run(["compose", "--bad", "-fcompose.yml", "up"], {
          env: { PATH: `${tmpDir}:${process.env.PATH}`, STUB_LOG: log, PORTLESS: "0" },
        });
        expect(status).toBe(9);
        expect(stdout).toContain("docker compose --bad -fcompose.yml up");
        expect(fs.readFileSync(log, "utf-8").trim()).toBe("compose --bad -fcompose.yml up");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it.skipIf(process.platform === "win32")(
      "keeps the wrapper's -- off the docker command when PORTLESS=0",
      () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-compose-bypass-sep-"));
        const log = path.join(tmpDir, "docker.log");
        try {
          const docker = path.join(tmpDir, "docker");
          fs.writeFileSync(
            docker,
            '#!/bin/sh\nprintf "%s\\n" "$*" >> "$STUB_LOG"\necho "docker $*"\nexit 9\n',
            { mode: 0o755 }
          );
          const { status, stdout } = run(["compose", "--", "version"], {
            env: { PATH: `${tmpDir}:${process.env.PATH}`, STUB_LOG: log, PORTLESS: "0" },
          });
          expect(status).toBe(9);
          expect(stdout).toContain("docker compose version");
          expect(fs.readFileSync(log, "utf-8").trim()).toBe("compose version");
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    );
  });

  describe("prune", () => {
    it("rejects an unknown flag without changing routes.json", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-prune-args-"));
      const routesPath = path.join(tmpDir, "routes.json");
      const routes = JSON.stringify([{ hostname: "example.localhost", port: 3000, pid: 0 }]);
      fs.writeFileSync(routesPath, routes);
      try {
        const { status, stderr } = run(["prune", "--forc"], {
          env: { PORTLESS_STATE_DIR: tmpDir },
        });
        expect(status).toBe(2);
        expect(stderr).toContain("Did you mean --force?");
        expect(fs.readFileSync(routesPath, "utf-8")).toBe(routes);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("reports and keeps a live route whose recorded directory is gone", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-prune-missing-dir-"));
      const goneDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-prune-gone-"));
      const routesPath = path.join(tmpDir, "routes.json");
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      const pid = child.pid!;
      const routes = JSON.stringify([
        {
          hostname: "leftover.localhost",
          port: await getFreePort(),
          pid,
          cwd: goneDir,
          branch: "team-a/gone",
        },
      ]);
      fs.writeFileSync(routesPath, routes);
      fs.rmSync(goneDir, { recursive: true, force: true });
      try {
        const result = run(["prune"], {
          env: { PORTLESS_STATE_DIR: tmpDir, PORTLESS_SYNC_HOSTS: "0" },
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain(
          `directory ${goneDir} no longer exists, but PID ${pid} is still running; route kept`
        );
        expect(result.stdout).toContain(
          "No stale routes. 1 running route has a missing directory and was kept."
        );
        expect(result.stdout).not.toContain("killed process group");
        expect(isAlivePid(pid)).toBe(true);
        expect(fs.readFileSync(routesPath, "utf-8")).toBe(routes);
      } finally {
        child.kill("SIGKILL");
        await new Promise<void>((resolve) => {
          if (child.exitCode !== null) return resolve();
          child.once("exit", () => resolve());
        });
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("service", () => {
    it("prints service help", () => {
      const { status, stdout } = run(["service", "--help"]);
      expect(status).toBe(0);
      expect(stdout).toContain("portless service");
      expect(stdout).toContain("service install");
      expect(stdout).toContain("service uninstall");
      expect(stdout).toContain("service status");
    });

    it("still dispatches service help when PORTLESS=0", () => {
      const { status, stdout } = run(["service", "--help"], {
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(0);
      expect(stdout).toContain("portless service");
      expect(stdout).toContain("service install");
    });
  });

  describe("error: no command provided", () => {
    it("exits 2 when only a name is given without a command", () => {
      const { status, stderr } = run(["myapp"]);
      expect(status).toBe(2);
      expect(stderr).toContain("No command provided");
    });

    it("suggests a command when the name is misspelled", () => {
      const { status, stderr } = run(["lsit"]);
      expect(status).toBe(2);
      expect(stderr).toContain("No command provided");
      expect(stderr).toContain("portless list");
    });

    it.each([
      ["a help flag", ["lsit", "--help"]],
      ["an unknown flag", ["lsit", "--json"]],
      ["a leading flag", ["--force", "lsit", "--help"]],
      ["a leading sharing flag", ["--ngrok", "lsit", "--help"]],
      ["a leading app port", ["--app-port", "3000", "lsit", "--help"]],
    ])("suggests the command for a misspelled name followed by %s", (_case, args) => {
      const { status, stderr } = run(args);
      expect(status).toBe(2);
      expect(stderr).toContain('"lsit" is not a portless command. Did you mean:');
      expect(stderr).toContain("portless list");
      expect(stderr).not.toContain("Unknown flag");
    });

    it("keeps a misspelled name as the app name when a command follows", () => {
      expect(run(["lis@t"]).stderr).toContain("portless list");

      const { status, stderr } = run(["lis@t", "echo", "test"]);
      expect(status).toBe(1);
      expect(stderr).toContain("Invalid hostname");
      expect(stderr).not.toContain("is not a portless command");
    });

    it("does not suggest a command when --name sets the app name", () => {
      const { status, stderr } = run(["--name", "lsit"]);
      expect(status).toBe(2);
      expect(stderr).toContain("No command provided");
      expect(stderr).not.toContain("Did you mean");
    });
  });

  describe("PORTLESS=0 bypass", () => {
    it("runs reserved commands instead of spawning them", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-bypass-get-"));
      try {
        const { status, stdout } = run(["get", "backend"], {
          env: { PORTLESS: "0", PORTLESS_STATE_DIR: tmpDir },
        });
        expect(status).toBe(0);
        expect(stdout).toContain("backend.localhost");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("runs command directly when PORTLESS=0 is set", () => {
      const { status, stdout } = run(["myapp", "echo", "hello"], {
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(0);
      expect(stdout.trim()).toBe("hello");
    });

    it("runs command directly when PORTLESS=skip is set", () => {
      const { status, stdout } = run(["myapp", "echo", "bypassed"], {
        env: { PORTLESS: "skip" },
      });
      expect(status).toBe(0);
      expect(stdout.trim()).toBe("bypassed");
    });

    it("does not bypass proxy commands when PORTLESS=0 is set", async () => {
      // 'proxy stop' should still be handled as a proxy command, not bypassed
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-bypass-proxy-"));
      const proxyPort = await getFreePort();
      const { stderr } = run(["proxy", "stop"], {
        env: {
          PORTLESS: "0",
          PORTLESS_PORT: proxyPort.toString(),
          PORTLESS_STATE_DIR: tmpDir,
        },
      });
      fs.rmSync(tmpDir, { recursive: true, force: true });
      // Should not try to run "stop" as a shell command
      expect(stderr).not.toContain("ENOENT");
    });

    it("passes through exit code from bypassed command", () => {
      const { status } = run(["myapp", "node", "-e", "process.exit(42)"], {
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(42);
    });
  });

  describe("PORTLESS=0 bypass with run subcommand", () => {
    it("runs command directly in run mode", () => {
      const { status, stdout } = run(["run", "echo", "hello"], {
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(0);
      expect(stdout.trim()).toBe("hello");
    });

    it("strips --force but passes child --force through", () => {
      const { status, stdout } = run(["run", "--force", "echo", "--force", "kept"], {
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(0);
      expect(stdout.trim()).toBe("--force kept");
    });

    it("passes -- separator through to child command", () => {
      const { status, stdout } = run(["run", "--", "echo", "hello"], {
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(0);
      expect(stdout.trim()).toBe("hello");
    });
  });

  describe("--force positioning", () => {
    it("accepts --force before name (PORTLESS=0)", () => {
      const { status, stdout } = run(["--force", "myapp", "echo", "ok"], {
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(0);
      expect(stdout.trim()).toBe("ok");
    });

    it("accepts --force after name (PORTLESS=0)", () => {
      const { status, stdout } = run(["myapp", "--force", "echo", "ok"], {
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(0);
      expect(stdout.trim()).toBe("ok");
    });

    it("does not strip child command --force (PORTLESS=0)", () => {
      const { status, stdout } = run(["myapp", "echo", "--force", "kept"], {
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(0);
      expect(stdout.trim()).toBe("--force kept");
    });
  });

  describe("unknown flag detection", () => {
    it("rejects unknown flags before command", () => {
      const { status, stderr } = run(["--forec", "myapp", "echo", "test"]);
      expect(status).toBe(2);
      expect(stderr).toContain("Unknown flag");
    });
  });

  describe("flag values", () => {
    it("accepts --flag=value for run and named mode", () => {
      const runMode = run(["run", "--name=myapp", "echo", "ok"], { env: { PORTLESS: "0" } });
      expect(runMode.status).toBe(0);
      expect(runMode.stdout.trim()).toBe("ok");

      const namedMode = run(["myapp", "--app-port=3000", "echo", "ok"], {
        env: { PORTLESS: "0" },
      });
      expect(namedMode.status).toBe(0);
      expect(namedMode.stdout.trim()).toBe("ok");
    });

    it("rejects a value on a boolean flag before running the child", () => {
      for (const [mode, flag] of [
        ["run", "--force"],
        ["myapp", "--force"],
        ["run", "--lan"],
        ["myapp", "--lan"],
      ]) {
        const { status, stdout, stderr } = run([mode, `${flag}=1`, "echo", "ran"], {
          env: { PORTLESS: "0" },
        });
        expect(status).toBe(2);
        expect(stderr).toContain(`${flag} does not take a value.`);
        expect(stdout).not.toContain("ran");
      }
    });

    it("passes child flags after the command untouched", () => {
      const { status, stdout } = run(
        [
          "run",
          "node",
          "-e",
          "console.log(process.argv.slice(1).join(','))",
          "--",
          "--port",
          "3000",
          "--force",
        ],
        { env: { PORTLESS: "0" } }
      );
      expect(status).toBe(0);
      expect(stdout.trim()).toBe("--port,3000,--force");
    });
  });

  describe("flag order", () => {
    it("prints run help before a later bad flag", () => {
      for (const args of [
        ["run", "--help", "--bogus"],
        ["run", "--help", "--force=false"],
        ["run", "-h", "--app-port", "abc"],
      ]) {
        const { status, stdout, stderr } = run(args);
        expect(status).toBe(0);
        expect(stdout).toContain("portless run");
        expect(stderr).toBe("");
      }
    });

    it("rejects a bad flag before a later --help", () => {
      const unknown = run(["run", "--bogus", "--help"]);
      expect(unknown.status).toBe(2);
      expect(unknown.stderr).toContain("Unknown flag");

      const badValue = run(["run", "--app-port", "abc", "--help"]);
      expect(badValue.status).toBe(2);
      expect(badValue.stderr).toContain("Invalid app port");

      const booleanValue = run(["run", "--force=false", "--help"]);
      expect(booleanValue.status).toBe(2);
      expect(booleanValue.stderr).toContain("--force does not take a value.");
    });

    it("checks every --app-port, not only the first", () => {
      for (const args of [
        ["run", "--app-port=3000", "--app-port=abc", "echo", "ran"],
        ["myapp", "--app-port", "abc", "--app-port", "3000", "echo", "ran"],
        ["--app-port=3000", "myapp", "--app-port=abc", "echo", "ran"],
      ]) {
        const { status, stdout, stderr } = run(args, { env: { PORTLESS: "0" } });
        expect(status).toBe(2);
        expect(stderr).toContain("Invalid app port");
        expect(stdout).not.toContain("ran");
      }
    });

    it("accepts repeated flags and runs the child", () => {
      const { status, stdout } = run(
        ["run", "--force", "--force", "--name=a", "--name=b", "echo", "ok"],
        { env: { PORTLESS: "0" } }
      );
      expect(status).toBe(0);
      expect(stdout.trim()).toBe("ok");
    });
  });

  describe("invalid hostname", () => {
    it("exits 1 for hostname with invalid characters", () => {
      // The proxy won't be running, but parseHostname should fail first
      // Note: this will try to runApp which checks proxy first in non-TTY mode
      const { status, stderr } = run(["my@app", "echo", "test"]);
      expect(status).toBe(1);
      expect(stderr).toContain("Invalid hostname");
    });
  });

  describe("run subcommand dispatch", () => {
    it("exits 2 with 'No command provided' when no args follow run and no dev script", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-cli-run-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ name: "test-app" }));
        const { status, stderr } = run(["run"], { cwd: tmpDir });
        expect(status).toBe(2);
        expect(stderr).toContain("No command provided");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("does not dispatch 'list' as the global list command", () => {
      // With PORTLESS=0, "run list" should try to exec "list" as a child
      // process (which will ENOENT), not show routes.
      const { stdout } = run(["run", "list"], {
        env: { PORTLESS: "0" },
      });
      // If it mistakenly ran the global "list" handler, status would be 0
      // and stdout would contain route output. Instead it should try to
      // spawn "list" which doesn't exist.
      expect(stdout).not.toContain("Active routes");
      expect(stdout).not.toContain("No active routes");
    });

    it("does not print version for run --version", () => {
      // parseRunArgs rejects unknown flags
      const { status, stderr } = run(["run", "--version"]);
      expect(status).toBe(2);
      expect(stderr).toContain("Unknown flag");
    });

    it("prints run-specific help for run --help", () => {
      const { status, stdout } = run(["run", "--help"]);
      expect(status).toBe(0);
      expect(stdout).toContain("portless run");
      expect(stdout).toContain("--force");
      expect(stdout).toContain("--app-port");
    });

    it("prints run-specific help for run -h", () => {
      const { status, stdout } = run(["run", "-h"]);
      expect(status).toBe(0);
      expect(stdout).toContain("portless run");
    });

    it.each([
      ["before run", ["--lan", "run"]],
      ["in run options", ["run", "--lan"]],
    ])("accepts global --lan %s", (_label, prefix) => {
      const { status, stdout } = run(
        [...prefix, "node", "-e", "process.stdout.write(process.env.PORTLESS_LAN)"],
        { env: { PORTLESS: "0" } }
      );
      expect(status).toBe(0);
      expect(stdout).toBe("1");
    });

    it("does not consume global-looking flags after the run command starts", () => {
      const { status, args, env } = captureBypassedExpo([
        "run",
        "--lan",
        "expo",
        "start",
        "--lan",
        "--ngrok",
        "--cloudflare",
      ]);
      expect(status).toBe(0);
      expect(args).toEqual(["start", "--lan", "--ngrok", "--cloudflare"]);
      expect(env.PORTLESS_LAN).toBe("1");
    });

    it("does not consume global-looking flags after a named command starts", () => {
      const { status, args, env } = captureBypassedExpo([
        "myapp",
        "--lan",
        "expo",
        "start",
        "--lan",
        "--ip",
        "0.0.0.0",
      ]);
      expect(status).toBe(0);
      expect(args).toEqual(["start", "--lan", "--ip", "0.0.0.0"]);
      expect(env.PORTLESS_LAN).toBe("1");
    });

    it("accepts global --lan after leading named-mode options", () => {
      const { status, stdout } = run(
        [
          "--app-port",
          "4567",
          "myapp",
          "--lan",
          "node",
          "-e",
          "process.stdout.write(process.env.PORTLESS_LAN)",
        ],
        { env: { PORTLESS: "0" } }
      );
      expect(status).toBe(0);
      expect(stdout).toBe("1");
    });

    it("does not consume global-looking flags after an explicit --name command starts", () => {
      const { status, args, env } = captureBypassedExpo([
        "--name",
        "myapp",
        "--lan",
        "expo",
        "start",
        "--lan",
        "--funnel",
      ]);
      expect(status).toBe(0);
      expect(args).toEqual(["start", "--lan", "--funnel"]);
      expect(env.PORTLESS_LAN).toBe("1");
    });
  });

  describe("named mode help", () => {
    it.each(["--help", "-h"])(
      "prints run help for named mode %s without running anything",
      (flag) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-named-help-"));
        try {
          const bin = path.join(tmpDir, "bin");
          const home = path.join(tmpDir, "home");
          const state = path.join(tmpDir, "state");
          fs.mkdirSync(bin);
          fs.mkdirSync(home);
          fs.mkdirSync(state);
          const { status, stdout, stderr } = run(["myapp", flag], {
            cwd: tmpDir,
            env: { PATH: bin, HOME: home, PORTLESS_STATE_DIR: state, PORTLESS: undefined },
          });
          expect(status).toBe(0);
          expect(stdout).toBe(run(["run", "--help"], { env: { PORTLESS: undefined } }).stdout);
          expect(stderr).toBe("");
          expect(fs.readdirSync(state)).toEqual([]);
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    );

    it.each(["--help", "-h"])("passes %s after the named command to the child", (flag) => {
      const { status, args } = captureBypassedExpo(["myapp", "expo", "start", flag]);
      expect(status).toBe(0);
      expect(args).toEqual(["start", flag]);
    });
  });

  describe("--app-port flag", () => {
    it("passes --app-port through in bypass mode (PORTLESS=0)", () => {
      const { status, stdout } = run(["run", "--app-port", "4567", "echo", "ok"], {
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(0);
      expect(stdout.trim()).toBe("ok");
    });

    it("rejects invalid --app-port value", () => {
      const { status, stderr } = run(["run", "--app-port", "abc", "echo", "ok"], {
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(2);
      expect(stderr).toContain("Invalid app port");
    });

    it("rejects --app-port without a value", () => {
      const { status, stderr } = run(["run", "--app-port"], {
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(2);
      expect(stderr).toContain("--app-port requires");
    });

    it("accepts --app-port in named mode (PORTLESS=0)", () => {
      const { status, stdout } = run(["myapp", "--app-port", "3000", "echo", "ok"], {
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(0);
      expect(stdout.trim()).toBe("ok");
    });
  });

  describe("--app-host flag", () => {
    it("rejects a non-loopback address", () => {
      const { status, stderr } = run(["run", "--app-host", "0.0.0.0", "echo", "ok"], {
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(2);
      expect(stderr).toContain("Invalid app host");
    });

    it("rejects --app-host without a value", () => {
      const { status, stderr } = run(["run", "--app-host"], { env: { PORTLESS: "0" } });
      expect(status).toBe(2);
      expect(stderr).toContain("--app-host requires");
    });

    it("refuses to share an app that binds another loopback address", () => {
      const state = fs.mkdtempSync(path.join(os.tmpdir(), "portless-app-host-share-"));
      try {
        const { status, stderr } = run(
          ["run", "--app-host", "127.0.0.2", "--tailscale", "echo", "ok"],
          {
            env: {
              PORTLESS_STATE_DIR: state,
              PORTLESS_HTTPS: "0",
              PORTLESS_PORT: "1",
            },
          }
        );
        expect(status).toBe(1);
        expect(stderr).toContain("--app-host cannot be combined with");
        expect(stderr).not.toContain("Running:");
      } finally {
        fs.rmSync(state, { recursive: true, force: true });
      }
    });

    it("refuses a proxy started by an older portless and asks for a restart", async () => {
      const state = fs.mkdtempSync(path.join(os.tmpdir(), "portless-app-host-old-proxy-"));
      let proxyChild: ReturnType<typeof spawn> | undefined;
      try {
        const proxy = await startMockProxy(state);
        proxyChild = proxy.child;
        // Let the state directory own the mock proxy, as the real one would.
        fs.writeFileSync(path.join(state, "proxy.port"), String(proxy.port));
        const env = {
          PORTLESS_STATE_DIR: state,
          PORTLESS_HTTPS: "0",
          PORTLESS_PORT: String(proxy.port),
        };

        const refused = run(["run", "--app-host", "127.0.0.2", "echo", "ok"], { env });
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain("predates routes on another loopback address");
        expect(refused.stderr).toContain("portless proxy stop && portless proxy start");
        expect(refused.stderr).not.toContain("Running:");

        // The default address needs no capability, so it stays allowed.
        const allowed = run(["run", "--app-host", "127.0.0.1", "echo", "ok"], { env });
        expect(allowed.stderr).not.toContain("predates routes");
      } finally {
        if (proxyChild) await stopChild(proxyChild);
        fs.rmSync(state, { recursive: true, force: true });
      }
    });

    it("routes an app bound to 127.0.0.2 by setting HOST and dialing it (issue #376)", async (ctx) => {
      const canBind = await new Promise<boolean>((resolve) => {
        const probe = http.createServer();
        probe.once("error", () => resolve(false));
        probe.listen(0, "127.0.0.2", () => probe.close(() => resolve(true)));
      });
      // macOS runs without the 127.0.0.0/8 aliases configured until added.
      if (!canBind) ctx.skip();

      const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-app-host-root-"));
      const state = fs.mkdtempSync(path.join(os.tmpdir(), "portless-app-host-state-"));
      const proxyPort = await getFreePort();
      const env: Record<string, string | undefined> = {
        ...process.env,
        PORTLESS_STATE_DIR: state,
        PORTLESS_HTTPS: "0",
        PORTLESS_PORT: String(proxyPort),
        NO_COLOR: "1",
      };
      for (const key of Object.keys(env)) {
        if (key.startsWith("npm_") || key.startsWith("PNPM_")) delete env[key];
      }
      fs.writeFileSync(
        path.join(root, "server.cjs"),
        'const http=require("node:http");const host=process.env.HOST;http.createServer((q,r)=>r.end("host="+host)).listen(Number(process.env.PORT),host);\n'
      );
      const child = spawn(
        process.execPath,
        [CLI_PATH, "extra", "--app-host", "127.0.0.2", "node", "server.cjs"],
        { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] }
      );
      let output = "";
      child.stdout?.on("data", (chunk) => (output += chunk.toString()));
      child.stderr?.on("data", (chunk) => (output += chunk.toString()));
      try {
        let body = "";
        for (let attempt = 0; attempt < 80; attempt++) {
          const response = await new Promise<{ status: number; body: string } | null>((resolve) => {
            const req = http.request(
              {
                hostname: "127.0.0.1",
                port: proxyPort,
                path: "/",
                method: "GET",
                timeout: 1_000,
                headers: { host: "extra.localhost", accept: "text/plain" },
              },
              (res) => {
                let text = "";
                res.on("data", (chunk) => (text += chunk));
                res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
              }
            );
            req.on("error", () => resolve(null));
            req.on("timeout", () => {
              req.destroy();
              resolve(null);
            });
            req.end();
          });
          if (response?.status === 200) {
            body = response.body;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        expect(body, output).toBe("host=127.0.0.2");
        const saved = JSON.parse(fs.readFileSync(path.join(state, "routes.json"), "utf-8"));
        expect(saved[0].bindHost).toBe("127.0.0.2");
      } finally {
        await stopChild(child);
        run(["proxy", "stop", "--port", String(proxyPort)], { env });
        for (const dir of [root, state]) {
          try {
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
          } catch {
            // Windows can keep the directory busy briefly after the child exits.
          }
        }
      }
    }, 30_000);
  });

  describe("alias subcommand", () => {
    it("prints help with --help", () => {
      const { status, stdout } = run(["alias", "--help"]);
      expect(status).toBe(0);
      expect(stdout).toContain("portless alias");
      expect(stdout).toContain("--remove");
      expect(stdout).toContain("--upstream");
      expect(stdout).toContain("HTTP/1.1");
    });

    it("prints help with -h", () => {
      const { status, stdout } = run(["alias", "-h"]);
      expect(status).toBe(0);
      expect(stdout).toContain("portless alias");
    });

    it("exits 2 with usage when no args given", () => {
      const { status, stderr } = run(["alias"]);
      expect(status).toBe(2);
      expect(stderr).toContain("Missing alias name");
    });

    it("exits 2 with usage when only name is given", () => {
      const { status, stderr } = run(["alias", "mydb"]);
      expect(status).toBe(2);
      expect(stderr).toContain("Missing port");
    });

    it("exits 2 for invalid port", () => {
      const { status, stderr } = run(["alias", "mydb", "notaport"]);
      expect(status).toBe(2);
      expect(stderr).toContain("Invalid port");
    });

    it.each([
      ["missing value", ["--upstream"], "--upstream requires a value"],
      ["flag used as value", ["--upstream", "--help"], "--upstream requires a value"],
      ["bare hostname", ["--upstream", "api.internal"], "Invalid --upstream value"],
      ["path", ["--upstream", "https://api.internal/path"], "Invalid --upstream value"],
      ["query", ["--upstream", "https://api.internal?key=value"], "Invalid --upstream value"],
      ["fragment", ["--upstream", "https://api.internal#fragment"], "Invalid --upstream value"],
      ["credentials", ["--upstream", "https://user@api.internal"], "Invalid --upstream value"],
      ["invalid port", ["--upstream", "http://api.internal:65536"], "Invalid --upstream value"],
      [
        "duplicate option",
        ["--upstream", "https", "--upstream", "http://api.internal"],
        "may be specified only once",
      ],
    ] as const)("rejects upstream %s before discovering state", (_case, args, message) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-alias-upstream-"));
      const stateDir = path.join(tmpDir, "state");
      try {
        const result = run(["alias", "api", "8080", ...args], {
          env: { PORTLESS_STATE_DIR: stateDir },
        });
        expect(result.status).toBe(2);
        expect(result.stderr).toContain(message);
        expect(fs.existsSync(stateDir)).toBe(false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("accepts --upstream=value like any other value flag", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-alias-upstream-eq-"));
      try {
        const { status } = run(
          ["alias", "api", "8080", "--upstream=http://api.internal", "--tld", "localhost"],
          { env: { PORTLESS_STATE_DIR: tmpDir, PORTLESS_SYNC_HOSTS: "0" } }
        );
        expect(status).toBe(0);
        const routes = JSON.parse(fs.readFileSync(path.join(tmpDir, "routes.json"), "utf-8")) as {
          hostname: string;
          upstream?: { tls?: boolean; host?: string };
        }[];
        expect(routes.find((route) => route.hostname === "api.localhost")?.upstream).toEqual({
          tls: false,
          host: "api.internal",
        });
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("exits 2 without registering a route for a port with trailing text", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-alias-port-"));
      try {
        const { status, stderr } = run(["alias", "mydb", "192.168.1.1:8123"], {
          env: { PORTLESS_STATE_DIR: tmpDir },
        });
        expect(status).toBe(2);
        expect(stderr).toContain('Invalid port "192.168.1.1:8123"');
        expect(fs.existsSync(path.join(tmpDir, "routes.json"))).toBe(false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("exits 2 for invalid proxy stop arguments", () => {
      const { status, stderr } = run(["proxy", "stop", "-p", "8123abc"]);
      expect(status).toBe(2);
      expect(stderr).toContain("Invalid port number: 8123abc");

      for (const args of [["-p"], ["--port"], ["--port", ""], ["extra"]]) {
        const invalid = run(["proxy", "stop", ...args]);
        expect(invalid.status).toBe(2);
        expect(invalid.stderr).toContain("Error:");
        expect(invalid.stderr).not.toContain("Proxy is not running");
      }
    });

    it("exits 2 when --remove has no name", () => {
      const { status, stderr } = run(["alias", "--remove"]);
      expect(status).toBe(2);
      expect(stderr).toContain("--remove requires a value");
    });

    it("rejects a repeated --remove", () => {
      const { status, stderr } = run(["alias", "--remove", "a", "--remove", "b"]);
      expect(status).toBe(2);
      expect(stderr).toContain("--remove may be specified only once.");
    });

    it("prints help without registering a route when --help follows the arguments", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-alias-help-"));
      try {
        const { status, stdout } = run(["alias", "mydb", "5432", "--help"], {
          env: { PORTLESS_STATE_DIR: tmpDir },
        });
        expect(status).toBe(0);
        expect(stdout).toContain("portless alias");
        expect(fs.existsSync(path.join(tmpDir, "routes.json"))).toBe(false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("exits 2 on unknown flags without registering a route", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-alias-flag-"));
      try {
        const cases: Array<[string, string]> = [
          ["--frce", 'Unknown flag "--frce"'],
          ["--remove", "--remove requires a value"],
          ["--cloudflare", 'Unknown flag "--cloudflare" for portless alias.'],
        ];
        for (const [flag, message] of cases) {
          const { status, stderr } = run(["alias", "mydb", "5432", flag], {
            env: { PORTLESS_STATE_DIR: tmpDir },
          });
          expect(status).toBe(2);
          expect(stderr).toContain(message);
        }
        expect(fs.existsSync(path.join(tmpDir, "routes.json"))).toBe(false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("registers and removes only the selected configured TLDs", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-alias-tld-"));
      const routesPath = path.join(tmpDir, "routes.json");
      const env = { PORTLESS_STATE_DIR: tmpDir, PORTLESS_SYNC_HOSTS: "0" };
      const routes = () =>
        JSON.parse(fs.readFileSync(routesPath, "utf-8")) as Array<{
          hostname: string;
          upstream?: { tls?: boolean; host?: string };
        }>;
      const hostnames = () => routes().map((route) => route.hostname);
      try {
        fs.writeFileSync(path.join(tmpDir, "proxy.tlds"), "localhost\ntest\ndev\n");
        const add = run(
          [
            "alias",
            "mydb",
            "5432",
            "--upstream",
            "https://api.internal:8443",
            "--tld",
            "localhost,test",
            "--tld",
            "test",
          ],
          { env }
        );
        expect(add.status).toBe(0);
        expect(hostnames().sort()).toEqual(["mydb.localhost", "mydb.test"]);
        expect(routes().find((route) => route.hostname === "mydb.localhost")?.upstream).toEqual({
          tls: true,
          host: "api.internal:8443",
        });
        const tlsOnly = run(
          ["alias", "mytls", "7443", "--upstream", "https", "--tld", "localhost"],
          { env }
        );
        const plain = run(
          ["alias", "myplain", "8080", "--upstream", "http://api.internal", "--tld", "localhost"],
          { env }
        );
        expect(tlsOnly.status).toBe(0);
        expect(plain.status).toBe(0);
        expect(routes().find((route) => route.hostname === "mytls.localhost")?.upstream).toEqual({
          tls: true,
        });
        expect(routes().find((route) => route.hostname === "myplain.localhost")?.upstream).toEqual({
          tls: false,
          host: "api.internal",
        });
        const remove = run(["alias", "--remove", "mydb", "--tld", "test"], { env });
        expect(remove.status).toBe(0);
        expect(hostnames().sort()).toEqual([
          "mydb.localhost",
          "myplain.localhost",
          "mytls.localhost",
        ]);

        const invalidTlds: Array<[string[], number, string]> = [
          [["--tld", "test", "--tld", " "], 2, "--tld requires a TLD value"],
          [["--tld", "unknown"], 1, 'TLD "unknown" is not configured (localhost, test, dev).'],
          [["--tld"], 2, "--tld requires a value"],
        ];
        for (const [args, status, message] of invalidTlds) {
          const invalid = run(["alias", "mydb", "5432", ...args], { env });
          expect(invalid.status).toBe(status);
          expect(invalid.stderr).toContain(message);
          expect(hostnames().sort()).toEqual([
            "mydb.localhost",
            "myplain.localhost",
            "mytls.localhost",
          ]);
        }

        const forceRemove = run(["alias", "--remove", "mydb", "--force"], { env });
        expect(forceRemove.status).toBe(2);
        expect(forceRemove.stderr).toContain("--force cannot be used with --remove");
        expect(hostnames().sort()).toEqual([
          "mydb.localhost",
          "myplain.localhost",
          "mytls.localhost",
        ]);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("keeps live app routes when removing an alias across current and former TLDs", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-alias-remove-live-"));
      const routesPath = path.join(tmpDir, "routes.json");
      const env = { PORTLESS_STATE_DIR: tmpDir, PORTLESS_SYNC_HOSTS: "0" };
      const routes = () =>
        JSON.parse(fs.readFileSync(routesPath, "utf-8")) as Array<{
          hostname: string;
          pid: number;
        }>;
      try {
        fs.writeFileSync(path.join(tmpDir, "proxy.tlds"), "localhost\ntest\n");
        fs.writeFileSync(
          routesPath,
          JSON.stringify([
            { hostname: "mydb.localhost", port: 4101, pid: process.pid },
            { hostname: "mydb.test", port: 4102, pid: 0 },
            { hostname: "mydb.old", port: 4103, pid: 0 },
            { hostname: "mydb.v2.old", port: 4104, pid: 0 },
          ])
        );

        const removed = run(["alias", "--remove", "mydb"], { env });
        expect(removed.status).toBe(0);
        expect(removed.stdout).toContain("Removed alias: mydb.test, mydb.old");
        expect(routes()).toEqual([
          { hostname: "mydb.localhost", port: 4101, pid: process.pid },
          { hostname: "mydb.v2.old", port: 4104, pid: 0 },
        ]);

        const repeated = run(["alias", "--remove", "mydb"], { env });
        expect(repeated.status).toBe(1);
        expect(repeated.stderr).toContain("No alias found");

        const liveTld = run(["alias", "--remove", "mydb", "--tld", "localhost"], { env });
        expect(liveTld.status).toBe(1);
        expect(liveTld.stderr).toContain('No alias found for "mydb".');
        expect(routes()).toEqual([
          { hostname: "mydb.localhost", port: 4101, pid: process.pid },
          { hostname: "mydb.v2.old", port: 4104, pid: 0 },
        ]);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("skips probing the proxy port when the state directory records no proxy", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-alias-no-proxy-"));
      let requests = 0;
      const server = http.createServer((_req, res) => {
        requests += 1;
        res.end("foreign");
      });
      try {
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address() as net.AddressInfo;
        const env: Record<string, string | undefined> = {
          ...process.env,
          NO_COLOR: "1",
          PORTLESS_STATE_DIR: tmpDir,
          PORTLESS_HTTPS: "0",
          PORTLESS_PORT: String(address.port),
        };
        delete env.PNPM_SCRIPT_SRC_DIR;
        if (env.npm_command === "exec") delete env.npm_command;
        const status = await new Promise<number | null>((resolve, reject) => {
          const child = spawn(process.execPath, [CLI_PATH, "alias", "mydb", "5432"], {
            env,
            stdio: "ignore",
          });
          child.on("error", reject);
          child.on("close", (code) => resolve(code));
        });
        expect(status).toBe(0);
        expect(requests).toBe(0);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("hosts subcommand", () => {
    it("prints help with --help", () => {
      const { status, stdout } = run(["hosts", "--help"]);
      expect(status).toBe(0);
      expect(stdout).toContain("portless hosts");
      expect(stdout).toContain("sync");
      expect(stdout).toContain("clean");
    });

    it("prints help with -h", () => {
      const { status, stdout } = run(["hosts", "-h"]);
      expect(status).toBe(0);
      expect(stdout).toContain("portless hosts");
    });

    it("shows usage for bare 'hosts' without subcommand", () => {
      const { status, stdout } = run(["hosts"]);
      expect(status).toBe(0);
      expect(stdout).toContain("sync");
      expect(stdout).toContain("clean");
    });

    it("rejects unknown hosts subcommand", () => {
      const { status, stderr } = run(["hosts", "typo"]);
      expect(status).toBe(2);
      expect(stderr).toContain("Unknown hosts subcommand");
    });

    describe("sync safety", () => {
      let tmpDir: string;

      beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-hosts-cli-test-"));
        fs.writeFileSync(path.join(tmpDir, "routes.json"), "[]");
      });

      afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });

      const staleHosts = [
        "127.0.0.1 localhost",
        "",
        "# portless-start",
        "127.0.0.1 stale.test",
        "# portless-end",
        "",
        "192.0.2.10 custom.test",
        "",
      ].join("\n");

      it("removes stale entries for an empty routes file without changing unrelated entries", () => {
        const { status, stdout, capture } = runWithHostsFileMock(["hosts", "sync"], {
          content: staleHosts,
          stateDir: tmpDir,
        });

        expect(status).toBe(0);
        expect(stdout).toContain("No stale portless entries remain");
        expect(capture.writes).toHaveLength(1);
        expect(capture.content).toContain("127.0.0.1 localhost");
        expect(capture.content).toContain("192.0.2.10 custom.test");
        expect(capture.content).not.toContain("portless-start");
        expect(capture.content).not.toContain("stale.test");
      });

      it.skipIf(process.platform === "win32")(
        "refuses to publish hostnames from a state directory other users can write to",
        () => {
          fs.writeFileSync(
            path.join(tmpDir, "routes.json"),
            JSON.stringify([{ hostname: "planted.test", port: 1, pid: 0 }])
          );
          fs.chmodSync(tmpDir, 0o777);
          try {
            const { status, stderr, capture } = runWithHostsFileMock(["hosts", "sync"], {
              content: staleHosts,
              stateDir: tmpDir,
            });

            expect(status).toBe(1);
            expect(stderr).toContain(`Cannot sync hosts from routes recorded in ${tmpDir}`);
            expect(capture.writes).toHaveLength(0);
            expect(capture.sudoCalls).toEqual([]);
          } finally {
            fs.chmodSync(tmpDir, 0o755);
          }
        }
      );

      it("succeeds without writing when an empty routes file meets a readable empty hosts file", () => {
        const { status, stdout, capture } = runWithHostsFileMock(["hosts", "sync"], {
          content: "",
          stateDir: tmpDir,
        });

        expect(status).toBe(0);
        expect(stdout).toContain("No stale portless entries remain");
        expect(capture.writes).toEqual([]);
      });

      it("uses the normal failure path without writing after an initial hosts read error", () => {
        const { status, stderr, capture } = runWithHostsFileMock(["hosts", "sync"], {
          content: staleHosts,
          readMode: "initial-error",
          stateDir: tmpDir,
          uid: 0,
        });

        expect(status).toBe(1);
        expect(stderr).toContain("Failed to update");
        expect(capture.writes).toEqual([]);
        expect(capture.sudo).toBeNull();
      });

      it("uses the normal failure path when post-write verification cannot read", () => {
        const { status, stderr, capture } = runWithHostsFileMock(["hosts", "sync"], {
          content: staleHosts,
          readMode: "verification-error",
          stateDir: tmpDir,
          uid: 0,
        });

        expect(status).toBe(1);
        expect(stderr).toContain("Failed to update");
        expect(capture.writes).toHaveLength(1);
      });

      it.skipIf(process.platform === "win32")(
        "retries a failed initial read through the existing sudo path",
        () => {
          const { status, stdout, capture } = runWithHostsFileMock(["hosts", "sync"], {
            content: staleHosts,
            readMode: "initial-error",
            stateDir: tmpDir,
            uid: 1000,
            sudoStatus: 0,
          });

          expect(status).toBe(0);
          expect(stdout).toContain("Requesting sudo");
          expect(capture.writes).toEqual([]);
          expect(capture.sudo).toMatchObject({
            command: "sudo",
            args: expect.arrayContaining(["hosts", "sync"]),
          });
        }
      );

      it.each(["sync", "clean"])(
        "rejects malformed blocks during hosts %s without sudo",
        (action) => {
          const content = "127.0.0.1 localhost\n# portless-start\n127.0.0.1 stale.test\n";
          const { status, stderr, capture } = runWithHostsFileMock(["hosts", action], {
            content,
            stateDir: tmpDir,
            uid: 1000,
            sudoStatus: 0,
          });

          expect(status).toBe(1);
          expect(stderr).toContain("Malformed portless block");
          expect(capture.content).toBe(content);
          expect(capture.writes).toEqual([]);
          expect(capture.sudoCalls).toEqual([]);
        }
      );

      it("uses the normal failure path for a cleanup read error", () => {
        const { status, stderr, capture } = runWithHostsFileMock(["hosts", "clean"], {
          content: staleHosts,
          readMode: "initial-error",
          stateDir: tmpDir,
          uid: 0,
        });

        expect(status).toBe(1);
        expect(stderr).toContain("Failed to update");
        expect(capture.writes).toEqual([]);
      });
    });
  });

  describe("clean subcommand", () => {
    let tmpDir: string;
    let stateDir: string;
    let home: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-"));
      stateDir = path.join(tmpDir, "state");
      home = path.join(tmpDir, "home");
      fs.mkdirSync(stateDir);
      fs.mkdirSync(home);
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it.skipIf(process.platform === "win32")(
      "clean --yes removes a leftover routes.lock directory",
      async ({ skip }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-lock-"));
        const stateDir = path.join(tmpDir, "state");
        const home = path.join(tmpDir, "home");
        const bin = path.join(tmpDir, "bin");
        try {
          let hostsWritable = true;
          try {
            fs.accessSync("/etc/hosts", fs.constants.W_OK);
          } catch {
            hostsWritable = false;
          }
          if (
            fs.existsSync("/tmp/portless") ||
            hostsWritable ||
            fs.readFileSync("/etc/hosts", "utf-8").includes("# portless-start")
          )
            skip();
          fs.mkdirSync(path.join(stateDir, "routes.lock"), { recursive: true });
          fs.mkdirSync(home);
          fs.mkdirSync(bin);
          fs.symlinkSync(process.execPath, path.join(bin, "node"));
          fs.writeFileSync(path.join(stateDir, "routes.json"), "not json");
          const result = run(["clean", "--yes"], {
            env: {
              HOME: home,
              PORTLESS_STATE_DIR: stateDir,
              PATH: bin,
              PORTLESS_PORT: String(await getFreePort()),
              PORTLESS_HTTPS: "0",
              NODE_OPTIONS: undefined,
            },
          });
          expect(result.status).toBe(1);
          expect(result.stderr).toContain("Could not read routes for tunnel cleanup");
          expect(fs.existsSync(path.join(stateDir, "routes.lock"))).toBe(false);
          expect(fs.existsSync(path.join(stateDir, "routes.json"))).toBe(false);
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    );

    it("reports a malformed hosts block without retrying hosts through sudo", async () => {
      const content = "127.0.0.1 localhost\n# portless-start\n";
      const result = runWithHostsFileMock(["clean", "--yes"], {
        content,
        stateDir,
        uid: 1000,
        sudoStatus: 0,
        extraEnv: {
          HOME: home,
          PORTLESS_PORT: String(await getFreePort()),
          PORTLESS_HTTPS: "0",
        },
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Malformed portless block");
      expect(result.capture.content).toBe(content);
      expect(result.capture.writes).toEqual([]);
      for (const call of result.capture.sudoCalls) {
        expect(
          call.args.some(
            (arg) =>
              arg.startsWith("PORTLESS_INTERNAL_CLEAN_STEPS=") &&
              arg.split("=")[1]?.split(",").includes("hosts")
          )
        ).toBe(false);
      }
    });

    it.skipIf(process.platform === "win32")(
      "reports a failure when a tailscale share cannot be removed",
      async () => {
        const bin = path.join(tmpDir, "bin");
        fs.mkdirSync(bin);
        fs.writeFileSync(
          path.join(bin, "tailscale"),
          '#!/bin/sh\necho "permission denied" >&2\nexit 1\n',
          { mode: 0o755 }
        );
        fs.writeFileSync(
          path.join(stateDir, "routes.json"),
          JSON.stringify([
            { hostname: "app.localhost", port: 4001, pid: 0, tailscaleHttpsPort: 8443 },
          ])
        );
        const result = runWithHostsFileMock(["clean", "--yes"], {
          content: "",
          stateDir,
          uid: 1000,
          sudoStatus: 0,
          extraEnv: {
            HOME: home,
            PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
            PORTLESS_PORT: String(await getFreePort()),
            PORTLESS_HTTPS: "0",
          },
        });

        expect(result.status, result.stderr).toBe(1);
        expect(result.stderr).toContain("Failed to remove tailscale serve on port 8443");
        expect(result.stderr).toContain("Clean finished with 1 problem(s).");
      }
    );

    it.skipIf(process.platform === "win32")(
      "waits for the proxy listener to close before reporting success",
      async () => {
        const proxy = await startMockProxy(stateDir, { sigtermDelayMs: 300 });
        try {
          fs.writeFileSync(path.join(stateDir, "proxy.pid"), String(proxy.child.pid));
          fs.writeFileSync(path.join(stateDir, "proxy.port"), String(proxy.port));
          const result = runWithHostsFileMock(["clean", "--yes"], {
            content: "",
            stateDir,
            uid: 0,
            extraEnv: {
              HOME: home,
              PORTLESS_PORT: String(proxy.port),
              PORTLESS_HTTPS: "0",
            },
          });

          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout).toContain("Proxy stopped.");
          expect(result.stdout).not.toContain("still running");
        } finally {
          await stopChild(proxy.child);
        }
      }
    );

    it.runIf(process.platform === "linux")(
      "retries only the failed CA, state-file, and hosts steps through sudo",
      async () => {
        fs.writeFileSync(path.join(stateDir, "ca.pem"), "certificate");
        fs.writeFileSync(path.join(stateDir, "ca-key.pem"), "private key");
        fs.writeFileSync(path.join(stateDir, "ca.trust-refresh-pending"), "1");
        fs.writeFileSync(path.join(stateDir, "routes.json"), "[]");
        fs.writeFileSync(path.join(stateDir, "keep.txt"), "keep");
        const result = runWithHostsFileMock(["clean", "--yes"], {
          content: "# portless-start\n127.0.0.1 stale.localhost\n# portless-end\n",
          writeMode: "privileged",
          failPrivilegedCleanup: true,
          stateDir,
          uid: 1000,
          sudoStatus: 1,
          extraEnv: {
            HOME: home,
            PORTLESS_PORT: String(await getFreePort()),
            PORTLESS_HTTPS: "0",
          },
        });

        expect(result.status).toBe(1);
        expect(result.capture.sudoCalls).toHaveLength(1);
        const sudoArgs = result.capture.sudoCalls[0]!.args;
        expect(sudoArgs).toContain("PORTLESS_INTERNAL_CLEAN_STEPS=ca,files,hosts");
        expect(sudoArgs).toContain(`PORTLESS_INTERNAL_CLEAN_DIRS=${JSON.stringify([stateDir])}`);
        expect(sudoArgs).not.toContain("PORTLESS_INTERNAL_CLEAN_PRESERVE_PROXY=1");
        expect(sudoArgs.some((arg) => arg.startsWith("PORTLESS_STATE_DIR="))).toBe(false);
        expect(sudoArgs.slice(-2)).toEqual(["clean", "--yes"]);
        expect(sudoArgs.join(" ")).not.toContain("service");
        expect(sudoArgs.join(" ")).not.toContain("prune");
        expect(sudoArgs.join(" ")).not.toContain("--force");
      }
    );

    it.runIf(process.platform === "linux")(
      "runs the elevated allowlist without calling sudo again",
      async () => {
        fs.writeFileSync(path.join(stateDir, "ca.pem"), "certificate");
        fs.writeFileSync(path.join(stateDir, "ca-key.pem"), "private key");
        fs.writeFileSync(path.join(stateDir, "ca.trust-refresh-pending"), "1");
        fs.writeFileSync(path.join(stateDir, "routes.json"), "[]");
        fs.writeFileSync(path.join(stateDir, "keep.txt"), "keep");
        const result = runWithHostsFileMock(["clean", "--yes"], {
          content: "# portless-start\n127.0.0.1 stale.localhost\n# portless-end\n",
          writeMode: "privileged",
          failPrivilegedCleanup: true,
          stateDir,
          uid: 1000,
          extraEnv: {
            HOME: home,
            PORTLESS_PORT: String(await getFreePort()),
            PORTLESS_HTTPS: "0",
            PORTLESS_INTERNAL_CLEAN_STEPS: "ca,files,hosts",
            PORTLESS_INTERNAL_CLEAN_DIRS: JSON.stringify([stateDir]),
          },
        });

        expect(result.status, result.stderr).toBe(0);
        expect(result.capture.sudoCalls).toEqual([]);
        expect(fs.existsSync(path.join(stateDir, "routes.json"))).toBe(false);
        expect(fs.existsSync(path.join(stateDir, "ca.pem"))).toBe(false);
        expect(fs.existsSync(path.join(stateDir, "ca-key.pem"))).toBe(false);
        expect(fs.readFileSync(path.join(stateDir, "keep.txt"), "utf-8")).toBe("keep");
        expect(result.capture.content).not.toContain("portless-start");
      }
    );

    it.skipIf(process.platform === "win32")(
      "preserves pending CA identity in files-only elevated cleanup",
      () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-files-only-"));
        const stateDir = path.join(tmpDir, "state");
        fs.mkdirSync(stateDir);
        fs.writeFileSync(path.join(stateDir, "ca-key.pem"), "private key");
        fs.writeFileSync(path.join(stateDir, "ca.trust-refresh-pending"), "1");
        fs.writeFileSync(path.join(stateDir, "routes.json"), "[]");
        try {
          const result = runWithHostsFileMock(["clean", "--yes"], {
            content: "",
            stateDir,
            uid: 0,
            extraEnv: {
              HOME: tmpDir,
              PORTLESS_INTERNAL_CLEAN_STEPS: "files",
              PORTLESS_INTERNAL_CLEAN_DIRS: JSON.stringify([stateDir]),
            },
          });

          expect(result.status, result.stderr).toBe(0);
          expect(fs.existsSync(path.join(stateDir, "routes.json"))).toBe(false);
          expect(fs.readFileSync(path.join(stateDir, "ca-key.pem"), "utf-8")).toBe("private key");
          expect(fs.readFileSync(path.join(stateDir, "ca.trust-refresh-pending"), "utf-8")).toBe(
            "1"
          );
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    );

    it.skipIf(process.platform === "win32")(
      "requests CA and files retry when an approved state dir cannot be inspected",
      async (ctx) => {
        fs.writeFileSync(path.join(stateDir, "ca.pem"), "certificate");
        fs.writeFileSync(path.join(stateDir, "ca-key.pem"), "private key");
        fs.writeFileSync(path.join(stateDir, "ca.trust-refresh-pending"), "1");
        fs.writeFileSync(path.join(stateDir, "routes.json"), "[]");
        fs.chmodSync(stateDir, 0o000);
        try {
          let readable = true;
          try {
            fs.readdirSync(stateDir);
          } catch {
            readable = false;
          }
          if (readable) {
            fs.chmodSync(stateDir, 0o700);
            ctx.skip();
          }
          const result = runWithHostsFileMock(["clean", "--yes"], {
            content: "",
            stateDir,
            uid: 1000,
            sudoStatus: 1,
            extraEnv: {
              HOME: home,
              PORTLESS_PORT: String(await getFreePort()),
              PORTLESS_HTTPS: "0",
            },
          });

          expect(result.status).toBe(1);
          expect(result.capture.sudoCalls).toHaveLength(1);
          const sudoArgs = result.capture.sudoCalls[0]!.args;
          expect(sudoArgs).toContain("PORTLESS_INTERNAL_CLEAN_STEPS=ca,files");

          fs.chmodSync(stateDir, 0o700);
          expect(fs.readFileSync(path.join(stateDir, "ca.pem"), "utf-8")).toBe("certificate");
          expect(fs.readFileSync(path.join(stateDir, "ca-key.pem"), "utf-8")).toBe("private key");
          expect(fs.readFileSync(path.join(stateDir, "ca.trust-refresh-pending"), "utf-8")).toBe(
            "1"
          );
          expect(fs.readFileSync(path.join(stateDir, "routes.json"), "utf-8")).toBe("[]");
        } finally {
          fs.chmodSync(stateDir, 0o700);
        }
      }
    );

    it.runIf(process.platform === "linux")(
      "retries file cleanup when CA trust removal is the only failure",
      async () => {
        fs.writeFileSync(path.join(stateDir, "ca.pem"), "certificate");
        fs.writeFileSync(path.join(stateDir, "ca-key.pem"), "private key");
        fs.writeFileSync(path.join(stateDir, "ca.trust-refresh-pending"), "1");
        const result = runWithHostsFileMock(["clean", "--yes"], {
          content: "",
          failPrivilegedCleanup: true,
          stateDir,
          uid: 1000,
          sudoStatus: 1,
          extraEnv: {
            HOME: home,
            PORTLESS_PORT: String(await getFreePort()),
            PORTLESS_HTTPS: "0",
          },
        });

        expect(result.status).toBe(1);
        expect(result.capture.sudoCalls).toHaveLength(1);
        const sudoArgs = result.capture.sudoCalls[0]!.args;
        expect(sudoArgs).toContain("PORTLESS_INTERNAL_CLEAN_STEPS=ca,files");
      }
    );

    it.runIf(process.platform === "linux")(
      "keeps CA identity when a failed sudo refresh leaves the retry marker",
      async () => {
        fs.writeFileSync(path.join(stateDir, "ca.pem"), "certificate");
        fs.writeFileSync(path.join(stateDir, "ca-key.pem"), "private key");
        fs.writeFileSync(path.join(stateDir, "ca.trust-refresh-pending"), "1");
        const result = runWithHostsFileMock(["clean", "--yes"], {
          content: "",
          failCAOnly: true,
          stateDir,
          uid: 1000,
          sudoStatus: 1,
          extraEnv: {
            HOME: home,
            PORTLESS_PORT: String(await getFreePort()),
            PORTLESS_HTTPS: "0",
          },
        });

        expect(result.status).toBe(1);
        expect(result.capture.sudoCalls).toHaveLength(1);
        expect(result.stderr).toContain("Could not remove CA from trust store");
        expect(result.stderr).toContain("Retained CA identity files");
        expect(fs.readFileSync(path.join(stateDir, "ca.pem"), "utf-8")).toBe("certificate");
        expect(fs.readFileSync(path.join(stateDir, "ca-key.pem"), "utf-8")).toBe("private key");
        expect(fs.readFileSync(path.join(stateDir, "ca.trust-refresh-pending"), "utf-8")).toBe("1");
      }
    );

    it.runIf(process.platform === "linux")(
      "removes preserved CA identity after a successful elevated trust retry",
      async () => {
        fs.writeFileSync(path.join(stateDir, "ca.pem"), "certificate");
        fs.writeFileSync(path.join(stateDir, "ca-key.pem"), "private key");
        fs.writeFileSync(path.join(stateDir, "ca.trust-refresh-pending"), "1");
        const result = runWithHostsFileMock(["clean", "--yes"], {
          content: "",
          failPrivilegedCleanup: true,
          sudoRunsCommand: true,
          stateDir,
          uid: 1000,
          extraEnv: {
            HOME: home,
            PORTLESS_PORT: String(await getFreePort()),
            PORTLESS_HTTPS: "0",
          },
        });

        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.capture.sudoCalls).toHaveLength(1);
        expect(fs.existsSync(path.join(stateDir, "ca.pem"))).toBe(false);
        expect(fs.existsSync(path.join(stateDir, "ca-key.pem"))).toBe(false);
        expect(fs.existsSync(path.join(stateDir, "ca.trust-refresh-pending"))).toBe(false);
      }
    );

    it.skipIf(process.platform === "win32")(
      "requires confirmation before the internal cleanup allowlist runs",
      () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-env-confirm-"));
        const stateDir = path.join(tmpDir, "state");
        fs.mkdirSync(stateDir);
        fs.writeFileSync(path.join(stateDir, "routes.json"), "[]");
        try {
          const result = runWithHostsFileMock(["clean"], {
            content: "",
            stateDir,
            uid: 0,
            extraEnv: {
              PORTLESS_INTERNAL_CLEAN_STEPS: "files",
              PORTLESS_INTERNAL_CLEAN_DIRS: JSON.stringify([stateDir]),
            },
          });

          expect(result.status).toBe(2);
          expect(result.stderr).toContain("portless clean --yes");
          expect(fs.readFileSync(path.join(stateDir, "routes.json"), "utf-8")).toBe("[]");
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    );

    it.runIf(process.platform === "linux")(
      "keeps proxy identity when the proxy cannot be stopped",
      async () => {
        const proxy = await startMockProxy(stateDir, { sigtermDelayMs: 6000 });
        try {
          fs.writeFileSync(path.join(stateDir, "proxy.pid"), String(proxy.child.pid));
          fs.writeFileSync(path.join(stateDir, "proxy.port"), String(proxy.port));
          fs.writeFileSync(path.join(stateDir, "proxy.tls"), "1");
          fs.writeFileSync(path.join(stateDir, "proxy.custom-cert"), "1");
          fs.writeFileSync(path.join(stateDir, "proxy.tld"), "localhost");
          fs.writeFileSync(path.join(stateDir, "proxy.tlds"), "localhost\ntest\n");
          fs.writeFileSync(path.join(stateDir, "proxy.lan"), "192.0.2.10");
          fs.writeFileSync(path.join(stateDir, "routes.json"), "[]");
          const result = runWithHostsFileMock(["clean", "--yes"], {
            content: "",
            failPrivilegedCleanup: true,
            stateDir,
            uid: 1000,
            sudoStatus: 0,
            extraEnv: {
              HOME: home,
              PORTLESS_PORT: String(proxy.port),
              PORTLESS_HTTPS: "0",
            },
          });

          expect(result.status).toBe(1);
          expect(result.stderr).toContain("Proxy did not stop within");
          expect(fs.readFileSync(path.join(stateDir, "proxy.pid"), "utf-8")).toBe(
            String(proxy.child.pid)
          );
          expect(fs.readFileSync(path.join(stateDir, "proxy.port"), "utf-8")).toBe(
            String(proxy.port)
          );
          for (const marker of [
            "proxy.tls",
            "proxy.custom-cert",
            "proxy.tld",
            "proxy.tlds",
            "proxy.lan",
          ]) {
            expect(fs.existsSync(path.join(stateDir, marker))).toBe(true);
          }
          expect(result.capture.sudoCalls).toHaveLength(1);
          const sudoArgs = result.capture.sudoCalls[0]!.args;
          expect(sudoArgs).toContain("PORTLESS_INTERNAL_CLEAN_STEPS=files");
          expect(sudoArgs).toContain("PORTLESS_INTERNAL_CLEAN_PRESERVE_PROXY=1");
        } finally {
          if (proxy.child.exitCode === null) {
            proxy.child.kill("SIGKILL");
            await new Promise<void>((resolve) => proxy.child.once("exit", () => resolve()));
          }
        }
      },
      15_000
    );

    for (const identity of ["recorded", "legacy"] as const) {
      it.skipIf(process.platform === "win32")(
        `keeps state and CA trust when a live proxy does not answer the probe (${identity} identity)`,
        async () => {
          const proxy = await startMockProxy(stateDir, { portlessHeader: false });
          const pid = proxy.child.pid!;
          const startTimePath = path.join(stateDir, "proxy.start");
          try {
            fs.writeFileSync(path.join(stateDir, "proxy.pid"), String(pid));
            fs.writeFileSync(path.join(stateDir, "proxy.port"), String(proxy.port));
            if (identity === "recorded") {
              const startTime = getProcessStartTime(pid);
              expect(startTime).not.toBeNull();
              fs.writeFileSync(startTimePath, startTime!);
            }
            fs.writeFileSync(path.join(stateDir, "ca.pem"), "certificate");
            fs.writeFileSync(path.join(stateDir, "ca-key.pem"), "private key");
            fs.mkdirSync(path.join(stateDir, "host-certs"));
            fs.writeFileSync(path.join(stateDir, "host-certs", "app.pem"), "certificate");

            const result = runWithHostsFileMock(["clean", "--yes"], {
              content: "",
              stateDir,
              uid: 1000,
              sudoStatus: 1,
              extraEnv: {
                HOME: home,
                PORTLESS_PORT: String(proxy.port),
                PORTLESS_HTTPS: "0",
              },
            });

            expect(result.status, result.stdout + result.stderr).toBe(1);
            expect(result.stderr).toContain(
              `Proxy PID ${pid} is not responding on port ${proxy.port}`
            );
            expect(result.stderr).toContain("Kept the CA in the trust store");
            expect(result.stderr).not.toContain("kill -CONT");
            expect(result.capture.sudoCalls).toEqual([]);
            for (const file of ["proxy.pid", "proxy.port", "ca.pem", "ca-key.pem"]) {
              expect(fs.existsSync(path.join(stateDir, file))).toBe(true);
            }
            expect(fs.existsSync(startTimePath)).toBe(identity === "recorded");
            expect(fs.existsSync(path.join(stateDir, "host-certs", "app.pem"))).toBe(true);
            expect(isAlivePid(pid)).toBe(true);
          } finally {
            await stopChild(proxy.child);
          }
        },
        15_000
      );
    }

    for (const socketLookup of ["available", "unavailable"]) {
      it.skipIf(
        process.platform === "win32" ||
          (socketLookup === "unavailable" && process.platform === "linux")
      )(
        `keeps state and CA trust when a suspended proxy stops answering (${socketLookup} socket lookup)`,
        async () => {
          const proxy = await startMockProxy(stateDir);
          const pid = proxy.child.pid!;
          try {
            fs.writeFileSync(path.join(stateDir, "proxy.pid"), String(pid));
            fs.writeFileSync(path.join(stateDir, "proxy.port"), String(proxy.port));
            fs.writeFileSync(path.join(stateDir, "ca.pem"), "certificate");
            fs.writeFileSync(path.join(stateDir, "ca-key.pem"), "private key");
            fs.mkdirSync(path.join(stateDir, "host-certs"));
            fs.writeFileSync(path.join(stateDir, "host-certs", "app.pem"), "certificate");
            process.kill(pid, "SIGSTOP");

            const result = runWithHostsFileMock(["clean", "--yes"], {
              content: "",
              stateDir,
              uid: 1000,
              sudoStatus: 1,
              extraEnv: {
                HOME: home,
                PORTLESS_PORT: String(proxy.port),
                PORTLESS_HTTPS: "0",
                ...(socketLookup === "unavailable" ? { PATH: failingLsofPath(tmpDir) } : {}),
              },
            });

            expect(result.status).toBe(1);
            expect(result.stderr).toContain(
              socketLookup === "unavailable"
                ? `Could not verify that PID ${pid} is the proxy on port ${proxy.port}`
                : `Proxy PID ${pid} is not responding on port ${proxy.port}`
            );
            expect(result.stderr).toContain(`kill -CONT ${pid}`);
            expect(result.stderr).toContain("Kept the CA in the trust store");
            expect(result.capture.sudoCalls).toEqual([]);
            for (const file of ["proxy.pid", "proxy.port", "ca.pem", "ca-key.pem"]) {
              expect(fs.existsSync(path.join(stateDir, file))).toBe(true);
            }
            expect(fs.existsSync(path.join(stateDir, "host-certs", "app.pem"))).toBe(true);
            expect(isAlivePid(pid)).toBe(true);
          } finally {
            if (proxy.child.exitCode === null) {
              process.kill(pid, "SIGCONT");
              proxy.child.kill("SIGKILL");
              await new Promise<void>((resolve) => proxy.child.once("exit", () => resolve()));
            }
          }
        },
        15_000
      );
    }

    for (const planted of ["a state directory others can write to", "a mismatched start time"]) {
      it.skipIf(process.platform === "win32")(
        `never signals a recorded PID that is not the answering proxy (${planted})`,
        async () => {
          const proxy = await startMockProxy(stateDir);
          const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
            stdio: "ignore",
          });
          const pid = bystander.pid!;
          try {
            fs.writeFileSync(path.join(stateDir, "proxy.pid"), String(pid));
            fs.writeFileSync(path.join(stateDir, "proxy.port"), String(proxy.port));
            if (planted === "a mismatched start time") {
              fs.writeFileSync(path.join(stateDir, "proxy.start"), "not the start time");
            } else {
              fs.writeFileSync(path.join(stateDir, "proxy.start"), getProcessStartTime(pid)!);
              fs.chmodSync(stateDir, 0o777);
            }

            const result = runWithHostsFileMock(["clean", "--yes"], {
              content: "",
              stateDir,
              uid: 1000,
              sudoStatus: 1,
              extraEnv: {
                HOME: home,
                PORTLESS_PORT: String(proxy.port),
                PORTLESS_HTTPS: "0",
              },
            });

            expect(result.status, result.stdout + result.stderr).toBe(1);
            expect(result.stderr).toContain(
              planted === "a mismatched start time"
                ? `PID ${pid} in ${path.join(stateDir, "proxy.pid")} is not the proxy answering on port ${proxy.port}`
                : `Cannot stop the proxy recorded in ${stateDir}: other users can write to it`
            );
            expect(isAlivePid(pid)).toBe(true);
            expect(isAlivePid(proxy.child.pid!)).toBe(true);
            expect(fs.existsSync(path.join(stateDir, "proxy.pid"))).toBe(true);
          } finally {
            fs.chmodSync(stateDir, 0o755);
            bystander.kill("SIGKILL");
            await stopChild(proxy.child);
          }
        },
        15_000
      );
    }

    it.skipIf(process.platform === "win32")(
      "removes stale proxy state for a recycled PID without signaling it",
      async () => {
        const port = await getFreePort();
        const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
          stdio: "ignore",
        });
        const pid = unrelated.pid!;
        try {
          await new Promise((resolve) => setTimeout(resolve, 200));
          fs.writeFileSync(path.join(stateDir, "proxy.pid"), String(pid));
          fs.writeFileSync(path.join(stateDir, "proxy.port"), String(port));
          fs.writeFileSync(path.join(stateDir, "proxy.tls"), "1");
          fs.writeFileSync(path.join(stateDir, "proxy.lan"), "192.0.2.10");

          const result = runWithHostsFileMock(["clean", "--yes"], {
            content: "",
            stateDir,
            uid: 1000,
            sudoStatus: 1,
            extraEnv: {
              HOME: home,
              PORTLESS_PORT: String(port),
              PORTLESS_HTTPS: "0",
            },
          });

          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout).toContain(`PID ${pid} is not a proxy listening on port ${port}`);
          expect(result.stdout).toContain("Removed stale proxy state");
          expect(result.stderr).not.toContain("kill -CONT");
          expect(result.capture.sudoCalls).toEqual([]);
          for (const file of ["proxy.pid", "proxy.port"]) {
            expect(fs.existsSync(path.join(stateDir, file))).toBe(false);
          }
          expect(isAlivePid(pid)).toBe(true);
        } finally {
          unrelated.kill("SIGKILL");
        }
      },
      15_000
    );

    it.skipIf(process.platform === "win32")(
      "removes stale proxy state when the recorded start time belongs to another process",
      async () => {
        const port = await getFreePort();
        const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
          stdio: "ignore",
        });
        const pid = unrelated.pid!;
        try {
          await new Promise((resolve) => setTimeout(resolve, 200));
          expect(getProcessStartTime(pid)).not.toBe("Thu Jan  1 00:00:00 1970");
          fs.writeFileSync(path.join(stateDir, "proxy.pid"), String(pid));
          fs.writeFileSync(path.join(stateDir, "proxy.port"), String(port));
          fs.writeFileSync(path.join(stateDir, "proxy.start"), "Thu Jan  1 00:00:00 1970");

          const result = runWithHostsFileMock(["clean", "--yes"], {
            content: "",
            stateDir,
            uid: 1000,
            sudoStatus: 1,
            extraEnv: {
              HOME: home,
              PORTLESS_PORT: String(port),
              PORTLESS_HTTPS: "0",
            },
          });

          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout).toContain(`PID ${pid} is not a proxy listening on port ${port}`);
          expect(result.stdout).toContain("Removed stale proxy state");
          expect(result.stderr).not.toContain("kill -CONT");
          expect(result.capture.sudoCalls).toEqual([]);
          for (const file of ["proxy.pid", "proxy.port", "proxy.start"]) {
            expect(fs.existsSync(path.join(stateDir, file))).toBe(false);
          }
          expect(isAlivePid(pid)).toBe(true);
        } finally {
          unrelated.kill("SIGKILL");
        }
      },
      15_000
    );

    it.skipIf(process.platform === "win32")(
      "removes stale proxy state when another process owns the proxy port",
      async () => {
        const owner = await startMockProxy(stateDir, { portlessHeader: false });
        const ownerPid = owner.child.pid!;
        const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
          stdio: "ignore",
        });
        const pid = unrelated.pid!;
        try {
          fs.writeFileSync(path.join(stateDir, "proxy.pid"), String(pid));
          fs.writeFileSync(path.join(stateDir, "proxy.port"), String(owner.port));

          const result = runWithHostsFileMock(["clean", "--yes"], {
            content: "",
            stateDir,
            uid: 1000,
            sudoStatus: 1,
            extraEnv: {
              HOME: home,
              PORTLESS_PORT: String(owner.port),
              PORTLESS_HTTPS: "0",
            },
          });

          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout).toContain(
            `PID ${pid} is not a proxy listening on port ${owner.port}`
          );
          expect(result.stdout).toContain("Removed stale proxy state");
          expect(result.stderr).not.toContain("kill -CONT");
          expect(result.capture.sudoCalls).toEqual([]);
          for (const file of ["proxy.pid", "proxy.port"]) {
            expect(fs.existsSync(path.join(stateDir, file))).toBe(false);
          }
          expect(isAlivePid(pid)).toBe(true);
          expect(isAlivePid(ownerPid)).toBe(true);
        } finally {
          unrelated.kill("SIGKILL");
          await stopChild(owner.child);
        }
      },
      15_000
    );

    it.skipIf(process.platform === "win32")(
      "does not erase a proxy that restarted while stopping",
      async () => {
        const pidPath = path.join(stateDir, "proxy.pid");
        const proxy = await startMockProxy(stateDir, { pidFileOnSigterm: pidPath });
        try {
          fs.writeFileSync(pidPath, String(proxy.child.pid));
          fs.writeFileSync(path.join(stateDir, "proxy.port"), String(proxy.port));
          const result = runWithHostsFileMock(["clean", "--yes"], {
            content: "",
            stateDir,
            uid: 0,
            extraEnv: {
              HOME: home,
              PORTLESS_PORT: String(proxy.port),
              PORTLESS_HTTPS: "0",
            },
          });

          expect(result.status).toBe(1);
          expect(result.stderr).toContain("Proxy PID file changed to 999999");
          expect(fs.readFileSync(pidPath, "utf-8")).toBe("999999");
          expect(fs.existsSync(path.join(stateDir, "proxy.port"))).toBe(true);
        } finally {
          await stopChild(proxy.child);
        }
      }
    );

    it.skipIf(process.platform === "win32")(
      "refuses a symlinked approved directory in elevated cleanup",
      async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-elevated-link-"));
        const target = path.join(tmpDir, "target");
        const link = path.join(tmpDir, "state-link");
        const home = path.join(tmpDir, "home");
        fs.mkdirSync(target);
        fs.mkdirSync(home);
        fs.writeFileSync(path.join(target, "routes.json"), "[]");
        fs.symlinkSync(target, link, "dir");
        try {
          const result = runWithHostsFileMock(["clean", "--yes"], {
            content: "",
            failPrivilegedCleanup: true,
            stateDir: link,
            uid: 1000,
            extraEnv: {
              HOME: home,
              PORTLESS_INTERNAL_CLEAN_STEPS: "files",
              PORTLESS_INTERNAL_CLEAN_DIRS: JSON.stringify([link]),
            },
          });

          expect(result.status).toBe(1);
          expect(result.capture.sudoCalls).toEqual([]);
          expect(fs.readFileSync(path.join(target, "routes.json"), "utf-8")).toBe("[]");
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    );

    it.runIf(process.platform === "linux")(
      "preserves CA identity when elevated trust removal still fails",
      async () => {
        fs.writeFileSync(path.join(stateDir, "ca.pem"), "certificate");
        fs.writeFileSync(path.join(stateDir, "ca-key.pem"), "private key");
        fs.writeFileSync(path.join(stateDir, "ca.trust-refresh-pending"), "1");
        const result = runWithHostsFileMock(["clean", "--yes"], {
          content: "",
          failPrivilegedCleanup: true,
          failCAAlways: true,
          stateDir,
          uid: 1000,
          extraEnv: {
            HOME: home,
            PORTLESS_INTERNAL_CLEAN_STEPS: "ca,files",
            PORTLESS_INTERNAL_CLEAN_DIRS: JSON.stringify([stateDir]),
          },
        });

        expect(result.status).toBe(1);
        expect(fs.readFileSync(path.join(stateDir, "ca.pem"), "utf-8")).toBe("certificate");
        expect(fs.readFileSync(path.join(stateDir, "ca-key.pem"), "utf-8")).toBe("private key");
      }
    );

    it("refuses non-interactive cleanup without confirmation", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-confirm-"));
      try {
        const routes = path.join(tmpDir, "routes.json");
        fs.writeFileSync(routes, "[]");
        const { status, stderr } = run(["clean"], {
          env: { PORTLESS_STATE_DIR: tmpDir, HOME: tmpDir, USERPROFILE: tmpDir },
        });
        expect(status).toBe(2);
        expect(stderr).toContain("portless clean --yes");
        expect(fs.readFileSync(routes, "utf-8")).toBe("[]");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("prints help with --help", () => {
      const { status, stdout } = run(["clean", "--help"]);
      expect(status).toBe(0);
      expect(stdout).toContain("portless clean");
      expect(stdout).toContain("trust store");
      expect(stdout).toContain("retained so clean can safely retry");
    });

    it("prints help with -h", () => {
      const { status, stdout } = run(["clean", "-h"]);
      expect(status).toBe(0);
      expect(stdout).toContain("portless clean");
    });

    it("rejects unknown arguments", () => {
      const { status, stderr } = run(["clean", "typo"]);
      expect(status).toBe(2);
      expect(stderr).toContain("Unexpected argument");
    });

    it("does not bypass when PORTLESS=0 is set", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-bypass-clean-"));
      const { stderr } = run(["clean"], {
        env: {
          PORTLESS: "0",
          PORTLESS_STATE_DIR: tmpDir,
          HOME: tmpDir,
          USERPROFILE: tmpDir,
        },
      });
      fs.rmSync(tmpDir, { recursive: true, force: true });
      expect(stderr).not.toContain("ENOENT");
    });

    it("does not bypass clean with extra args when PORTLESS=0", () => {
      const { status, stderr } = run(["clean", "typo"], { env: { PORTLESS: "0" } });
      expect(status).toBe(2);
      expect(stderr).toContain("Unexpected argument");
    });
  });

  describe("trust subcommand", () => {
    it("documents device trust in help", () => {
      const { status, stdout } = run(["trust", "--help"]);
      expect(status).toBe(0);
      expect(stdout).toContain("portless trust --device");
      expect(stdout).toContain("never its key");
    });
  });

  describe("proxy subcommand", () => {
    it("documents wildcard behavior in LAN mode", () => {
      const { status, stdout } = run(["proxy", "--help"]);
      expect(status).toBe(0);
      expect(stdout).toContain("Allow unregistered subdomains to fall back to parent (local only)");
      expect(stdout).toContain("mDNS does not resolve wildcard subdomains");
      expect(stdout).toContain("local clients; other devices reach explicitly registered routes.");
    });

    it("prints help with --help", () => {
      const { status, stdout } = run(["proxy", "--help"]);
      expect(status).toBe(0);
      expect(stdout).toContain("portless proxy");
      expect(stdout).toContain("start");
      expect(stdout).toContain("stop");
    });

    it("prints help with -h", () => {
      const { status, stdout } = run(["proxy", "-h"]);
      expect(status).toBe(0);
      expect(stdout).toContain("portless proxy");
    });

    it("shows usage for bare 'proxy' without subcommand", () => {
      const { status, stdout } = run(["proxy"]);
      expect(status).toBe(0);
      expect(stdout).toContain("start");
      expect(stdout).toContain("stop");
    });

    it("prints help instead of stopping when stop is given --help", () => {
      const { status, stdout } = run(["proxy", "stop", "-p", "59999", "--help"]);
      expect(status).toBe(0);
      expect(stdout).toContain("portless proxy stop");
    });

    it("warns when a running proxy uses a different explicit config", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-cli-running-proxy-"));
      let proxyChild: ReturnType<typeof spawn> | undefined;

      try {
        const proxy = await startMockProxy(tmpDir);
        proxyChild = proxy.child;
        const proxyPort = proxy.port;

        fs.writeFileSync(path.join(tmpDir, "proxy.port"), proxyPort.toString());

        const { status, stderr } = run(["proxy", "start", "--lan"], {
          env: { PORTLESS_STATE_DIR: tmpDir },
        });

        expect(status).toBe(1);
        expect(stderr).toContain("Proxy is already running on port");
        expect(stderr).toContain("requested LAN mode");
        expect(stderr).toContain("portless proxy stop");
      } finally {
        if (proxyChild) await stopChild(proxyChild);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe.skipIf(process.platform === "win32")("privileged proxy startup", () => {
    /** Preload that makes the CLI see a non-root uid that still owns the state directory. */
    function writeNonRootPreload(dir: string): string {
      const preloadPath = path.join(dir, "non-root-preload.cjs");
      const uid = process.getuid?.() || 1000;
      fs.writeFileSync(
        preloadPath,
        `Object.defineProperty(process, "getuid", { value: () => ${uid}, configurable: true });\n`
      );
      return preloadPath;
    }

    // A sysctl such as ip_unprivileged_port_start=0 (the Docker default)
    // grants the bind, so portless correctly never reaches sudo.
    async function privilegedPortIsGranted(): Promise<boolean> {
      return canBindProxyPort(443, getProxyBindTargets("loopback"));
    }

    function cleanupRecordedProxy(stateDir: string): void {
      const pidPath = path.join(stateDir, "proxy.pid");
      if (!fs.existsSync(pidPath)) return;
      const pid = Number.parseInt(fs.readFileSync(pidPath, "utf-8"), 10);
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // The daemon may have already exited.
      }
    }

    it("exits nonzero without starting or persisting a fallback when sudo fails", async (ctx) => {
      if (await privilegedPortIsGranted()) ctx.skip();
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-sudo-failure-"));
      const stateDir = path.join(tmpDir, "state");
      const fakeBinDir = path.join(tmpDir, "bin");
      fs.mkdirSync(fakeBinDir);
      const fakeSudoPath = path.join(fakeBinDir, "sudo");
      fs.writeFileSync(fakeSudoPath, "#!/bin/sh\nexit 23\n");
      fs.chmodSync(fakeSudoPath, 0o755);
      const preloadPath = writeNonRootPreload(tmpDir);
      const certPath = path.join(tmpDir, "cert.pem");
      const keyPath = path.join(tmpDir, "key.pem");
      const env = {
        PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
        PORTLESS_STATE_DIR: stateDir,
        NODE_OPTIONS: `--require=${preloadPath}`,
      };
      const args = [
        "proxy",
        "start",
        "--cert",
        certPath,
        "--key",
        keyPath,
        "--tld",
        "test",
        "--wildcard",
      ];

      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const result = run(args, { env });
          const output = result.stdout + result.stderr;
          expect(result.status).toBe(1);
          expect(result.stderr).toContain(
            "Error: Port 443 requires elevated privileges, but sudo elevation failed"
          );
          expect(result.stderr).toContain(
            `sudo portless proxy start --cert ${certPath} --key ${keyPath} --tld test --wildcard`
          );
          expect(output).not.toContain("Falling back");
          expect(output).not.toContain("already running on port 1355");
          expect(new ProxyState(stateDir).read().port).toBeNull();
          expect(fs.existsSync(path.join(stateDir, "proxy.pid"))).toBe(false);
        }
      } finally {
        cleanupRecordedProxy(stateDir);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("uses the same fatal path when sudo cannot be spawned", async (ctx) => {
      if (await privilegedPortIsGranted()) ctx.skip();
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-missing-sudo-"));
      const stateDir = path.join(tmpDir, "state");
      const emptyBinDir = path.join(tmpDir, "bin");
      fs.mkdirSync(emptyBinDir);
      const preloadPath = writeNonRootPreload(tmpDir);

      try {
        const result = run(["proxy", "start"], {
          env: {
            PATH: emptyBinDir,
            PORTLESS_STATE_DIR: stateDir,
            NODE_OPTIONS: `--require=${preloadPath}`,
          },
        });
        const output = result.stdout + result.stderr;
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("sudo elevation failed");
        expect(result.stderr).toContain("spawnSync sudo ENOENT");
        expect(result.stderr).toContain("sudo portless proxy start --https");
        expect(output).not.toContain("Falling back");
        expect(new ProxyState(stateDir).read().port).toBeNull();
        expect(fs.existsSync(path.join(stateDir, "proxy.pid"))).toBe(false);
      } finally {
        cleanupRecordedProxy(stateDir);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe.skipIf(process.platform === "win32")("unprivileged proxy peers", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-cli-unpriv-peers-"));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function nonLoopbackIpv4(): string | null {
      for (const entries of Object.values(os.networkInterfaces())) {
        for (const entry of entries ?? []) {
          if (entry.family === "IPv4" && !entry.internal) return entry.address;
        }
      }
      return null;
    }

    /** Resolve the status line of a plain HTTP request, or "closed" when the socket ends first. */
    function requestStatus(host: string, port: number): Promise<string> {
      return new Promise((resolve) => {
        const socket = net.connect({ host, port });
        let data = "";
        socket.setTimeout(3000, () => socket.destroy());
        socket.on("connect", () =>
          socket.write("GET / HTTP/1.1\r\nHost: demo.localhost\r\nConnection: close\r\n\r\n")
        );
        socket.on("data", (chunk) => (data += chunk.toString()));
        socket.on("error", () => {});
        socket.on("close", () => resolve(data.split("\r\n")[0] || "closed"));
      });
    }

    /** Whether this machine can reach its own non-loopback address on a wildcard listener. */
    async function canReachSelf(address: string): Promise<boolean> {
      const server = http.createServer((_req, res) => res.end("ok"));
      await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
      const { port } = server.address() as net.AddressInfo;
      try {
        return (await requestStatus(address, port)).startsWith("HTTP/1.1 200");
      } finally {
        server.close();
      }
    }

    async function lanAddressOrSkip(ctx: { skip: () => void }): Promise<string> {
      const address = nonLoopbackIpv4();
      if (!address || !(await canReachSelf(address))) ctx.skip();
      return address!;
    }

    it("refuses non-loopback peers on the proxy listener", async (ctx) => {
      const lanAddress = await lanAddressOrSkip(ctx);
      const proxyPort = await getFreePort();
      const env = { PORTLESS_STATE_DIR: tmpDir };
      const portArgs = ["-p", proxyPort.toString()];

      try {
        const start = run(["proxy", "start", "--unprivileged", "--no-tls", ...portArgs], { env });
        expect(start.status).toBe(0);
        expect(await requestStatus("127.0.0.1", proxyPort)).toMatch(/^HTTP\/1\.1 \d{3}/);
        expect(await requestStatus(lanAddress, proxyPort)).toBe("closed");
      } finally {
        run(["proxy", "stop", ...portArgs], { env });
      }
    });

    it("refuses non-loopback peers on the HTTPS redirect listener", async (ctx) => {
      const lanAddress = await lanAddressOrSkip(ctx);
      // The redirect listener always takes port 80.
      const probe = net.createServer();
      const port80Free = await new Promise<boolean>((resolve) => {
        probe.once("error", () => resolve(false));
        probe.listen(80, "0.0.0.0", () => probe.close(() => resolve(true)));
      });
      if (!port80Free) ctx.skip();

      const proxyPort = await getFreePort();
      const env = { PORTLESS_STATE_DIR: tmpDir };
      const portArgs = ["-p", proxyPort.toString()];

      try {
        const start = run(["proxy", "start", "--unprivileged", "--https", ...portArgs], { env });
        expect(start.status).toBe(0);
        expect(await requestStatus("127.0.0.1", 80)).toMatch(/^HTTP\/1\.1 302/);
        expect(await requestStatus(lanAddress, 80)).toBe("closed");
      } finally {
        run(["proxy", "stop", ...portArgs], { env });
      }
    });
  });

  describe("persisted unprivileged marker", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-cli-unpriv-marker-"));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it.each([
      ["keeps unprivileged mode from the marker after a stop", undefined, true],
      ["PORTLESS_UNPRIVILEGED=0 overrides the marker", "0", false],
    ])("%s", async (_name, envValue, expected) => {
      const proxyPort = await getFreePort();
      const env = {
        PORTLESS_STATE_DIR: tmpDir,
        PORTLESS_PORT: proxyPort.toString(),
        PORTLESS_HTTPS: "0",
        PORTLESS_UNPRIVILEGED: envValue,
      };
      fs.writeFileSync(path.join(tmpDir, "proxy.unprivileged"), "1");

      try {
        const start = run(["proxy", "start"], { env });
        expect(start.status).toBe(0);
        expect(new ProxyState(tmpDir).read().unprivileged).toBe(expected);
      } finally {
        run(["proxy", "stop", "-p", proxyPort.toString()], { env });
      }
    });
  });

  describe("persisted proxy port", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-cli-port-marker-"));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("lets PORTLESS_PORT override the saved port after an unexpected exit", async () => {
      const savedPort = await getFreePort();
      const envPort = await getFreePort();
      fs.writeFileSync(path.join(tmpDir, "proxy.port"), savedPort.toString());
      const env = {
        PORTLESS_STATE_DIR: tmpDir,
        PORTLESS_PORT: envPort.toString(),
        PORTLESS_HTTPS: "0",
      };

      try {
        const { status, stderr } = run(["myapp", "node", "-e", "process.exit(0)"], { env });
        expect(status).toBe(0);
        expect(stderr).toContain(`http://myapp.localhost:${envPort}`);
      } finally {
        run(["proxy", "stop", "-p", envPort.toString()], { env });
      }
    });

    it("reuses the saved port after an unexpected exit without PORTLESS_PORT", async () => {
      const savedPort = await getFreePort();
      fs.writeFileSync(path.join(tmpDir, "proxy.port"), savedPort.toString());
      const env = {
        PORTLESS_STATE_DIR: tmpDir,
        PORTLESS_HTTPS: "0",
      };

      try {
        const { status, stderr } = run(["myapp", "node", "-e", "process.exit(0)"], { env });
        expect(status).toBe(0);
        expect(stderr).toContain(`http://myapp.localhost:${savedPort}`);
      } finally {
        run(["proxy", "stop", "-p", savedPort.toString()], { env });
      }
    });
  });

  describe("persisted LAN marker", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-cli-lan-marker-"));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it.skipIf(process.platform === "win32")(
      "reuses persisted LAN mode when starting the proxy again",
      async () => {
        const proxyPort = await getFreePort();
        const emptyPath = fs.mkdtempSync(path.join(os.tmpdir(), "portless-empty-path-"));

        fs.writeFileSync(path.join(tmpDir, "proxy.lan"), "192.168.1.42");

        try {
          const { status, stderr } = run(["proxy", "start"], {
            env: {
              PATH: emptyPath,
              PORTLESS_STATE_DIR: tmpDir,
              PORTLESS_PORT: proxyPort.toString(),
            },
          });

          expect(status).toBe(1);
          expect(stderr).toContain("LAN mode requires mDNS publishing");
        } finally {
          fs.rmSync(emptyPath, { recursive: true, force: true });
        }
      }
    );

    it("PORTLESS_LAN=0 overrides the LAN marker on a fresh start", async () => {
      const proxyPort = await getFreePort();
      const env = {
        PORTLESS_STATE_DIR: tmpDir,
        PORTLESS_PORT: proxyPort.toString(),
        PORTLESS_LAN: "0",
        PORTLESS_HTTPS: "0",
      };

      fs.writeFileSync(path.join(tmpDir, "proxy.lan"), "192.168.1.42");

      try {
        const { status, stdout, stderr } = run(["myapp", "node", "-e", "process.exit(0)"], { env });
        expect(status).toBe(0);
        expect(stderr).toContain(`http://myapp.localhost:${proxyPort}`);
        expect(stdout).not.toContain("Running:");
        expect(stdout).not.toContain(`http://myapp.localhost:${proxyPort}`);
        expect(new ProxyState(tmpDir).read().lanIp).toBeNull();
      } finally {
        run(["proxy", "stop"], { env });
      }
    });
  });

  describe("LAN mode", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-cli-lan-test-"));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it.each([[["--ip", "run", "echo", "ok"]], [["--ip=notanip", "myapp", "echo", "ok"]]])(
      "rejects %j, whose --ip value is not an IP address",
      (args) => {
        const { status, stdout, stderr } = run(args, { env: { PORTLESS: "0" }, cwd: tmpDir });
        expect(status).toBe(2);
        expect(stdout).toBe("");
        expect(stderr).toContain("--ip requires an IP address");
      }
    );

    it.skipIf(process.platform === "win32")("serves .local beside --tld in LAN mode", () => {
      // Use an empty PATH so the mDNS check fails early, causing the
      // process to exit without needing a running proxy server (spawnSync
      // blocks the parent event loop, preventing a fake server from responding).
      const emptyPath = fs.mkdtempSync(path.join(os.tmpdir(), "portless-empty-path-"));
      try {
        const { status, stdout } = run(
          ["proxy", "start", "--lan", "--tld", "test", "--ip", "192.168.1.42"],
          {
            env: {
              PATH: emptyPath,
              PORTLESS_STATE_DIR: tmpDir,
              PORTLESS_PORT: "19876",
            },
          }
        );
        expect(status).toBe(1);
        expect(stdout).toContain(
          "LAN mode announces .local names over mDNS. .test names resolve on this machine only."
        );
      } finally {
        fs.rmSync(emptyPath, { recursive: true, force: true });
      }
    });

    it.skipIf(process.platform === "win32")(
      "fails early when the mDNS publisher binary is missing",
      () => {
        const emptyPath = fs.mkdtempSync(path.join(os.tmpdir(), "portless-empty-path-"));
        try {
          const { status, stderr, stdout } = run(
            ["proxy", "start", "--foreground", "--lan", "--ip", "192.168.1.42"],
            {
              env: {
                PATH: emptyPath,
                PORTLESS_PORT: "19876",
                PORTLESS_STATE_DIR: tmpDir,
              },
            }
          );

          expect(status).toBe(1);
          expect(stderr).toContain("LAN mode requires mDNS publishing");
          expect(stderr).toContain(
            process.platform === "linux" ? "avahi-publish-address not found" : "dns-sd not found"
          );
          expect(stdout).not.toContain("LAN mode active");
        } finally {
          fs.rmSync(emptyPath, { recursive: true, force: true });
        }
      }
    );

    it("propagates the LAN marker into expo child commands", async () => {
      const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-expo-shim-"));
      const capturePath = path.join(shimDir, "capture.json");
      let proxyChild: ReturnType<typeof spawn> | undefined;

      try {
        const proxy = await startMockProxy(tmpDir);
        proxyChild = proxy.child;
        const proxyPort = proxy.port;

        fs.writeFileSync(path.join(tmpDir, "proxy.port"), proxyPort.toString());
        fs.writeFileSync(path.join(tmpDir, "proxy.tld"), "local");
        fs.writeFileSync(path.join(tmpDir, "proxy.lan"), "192.168.1.42");
        writeExpoShim(shimDir);

        const { status } = run(["run", "--name", "mobile", "--app-port", "4567", "expo", "start"], {
          env: {
            PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ""}`,
            PORTLESS_STATE_DIR: tmpDir,
            PORTLESS_TEST_CAPTURE_FILE: capturePath,
            PORTLESS_HTTPS: "0",
          },
        });

        expect(status).toBe(0);

        const capture = JSON.parse(fs.readFileSync(capturePath, "utf-8")) as {
          args: string[];
          env: Record<string, string>;
        };

        // In LAN mode, Expo gets no --host flag (Metro defaults to LAN)
        // and no HOST env var (avoids conflict with Metro's LAN networking)
        expect(capture.args).toEqual(["start", "--port", "4567"]);
        expect(capture.env).toMatchObject({
          PORT: "4567",
          PORTLESS_LAN: "1",
          PORTLESS_URL: `http://mobile.local:${proxyPort}`,
        });
        expect(capture.env.HOST).toBeUndefined();
      } finally {
        if (proxyChild) await stopChild(proxyChild);
        fs.rmSync(shimDir, { recursive: true, force: true });
      }
    });

    it("checks a custom local TLD when no LAN marker exists", async () => {
      const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-custom-local-shim-"));
      const capturePath = path.join(shimDir, "capture.json");
      const dnsPreloadPath = path.join(shimDir, "dns-preload.cjs");
      let proxyChild: ReturnType<typeof spawn> | undefined;

      try {
        const proxy = await startMockProxy(tmpDir);
        proxyChild = proxy.child;
        fs.writeFileSync(path.join(tmpDir, "proxy.port"), proxy.port.toString());
        fs.writeFileSync(path.join(tmpDir, "proxy.tld"), "local");
        writeExpoShim(shimDir);
        fs.writeFileSync(
          dnsPreloadPath,
          [
            'const dns = require("node:dns");',
            "dns.lookup = (_hostname, options, callback) => {",
            '  const done = typeof options === "function" ? options : callback;',
            '  const error = Object.assign(new Error("not found"), { code: "ENOTFOUND" });',
            "  queueMicrotask(() => done(error));",
            "};",
          ].join("\n")
        );

        const { status, stderr } = run(
          ["run", "--name", "portless-unresolvable-test", "--app-port", "4567", "expo", "start"],
          {
            env: {
              PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ""}`,
              PORTLESS_STATE_DIR: tmpDir,
              PORTLESS_TEST_CAPTURE_FILE: capturePath,
              PORTLESS_HTTPS: "0",
              NODE_OPTIONS: `--require=${dnsPreloadPath}`,
            },
          }
        );

        expect(status).toBe(0);
        expect(stderr).toContain("will not resolve");
      } finally {
        if (proxyChild) await stopChild(proxyChild);
        fs.rmSync(shimDir, { recursive: true, force: true });
      }
    });

    it("leaves Expo --lan in the child command without enabling portless LAN mode", async () => {
      const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-expo-child-lan-shim-"));
      const capturePath = path.join(shimDir, "capture.json");
      let proxyChild: ReturnType<typeof spawn> | undefined;

      try {
        const proxy = await startMockProxy(tmpDir);
        proxyChild = proxy.child;
        fs.writeFileSync(path.join(tmpDir, "proxy.port"), proxy.port.toString());
        writeExpoShim(shimDir);

        const { status } = run(
          ["run", "--name", "mobile", "--app-port", "4567", "expo", "start", "--lan"],
          {
            env: {
              PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ""}`,
              PORTLESS_STATE_DIR: tmpDir,
              PORTLESS_TEST_CAPTURE_FILE: capturePath,
              PORTLESS_HTTPS: "0",
            },
          }
        );

        expect(status).toBe(0);

        const capture = JSON.parse(fs.readFileSync(capturePath, "utf-8")) as {
          args: string[];
          env: Record<string, string>;
        };

        expect(capture.args).toEqual(["start", "--lan", "--port", "4567"]);
        expect(capture.env.PORTLESS_LAN).toBeUndefined();
      } finally {
        if (proxyChild) await stopChild(proxyChild);
        fs.rmSync(shimDir, { recursive: true, force: true });
      }
    });

    it("leaves --ip in the child command after the command boundary", async () => {
      const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-expo-child-ip-shim-"));
      const capturePath = path.join(shimDir, "capture.json");
      let proxyChild: ReturnType<typeof spawn> | undefined;

      try {
        const proxy = await startMockProxy(tmpDir);
        proxyChild = proxy.child;
        fs.writeFileSync(path.join(tmpDir, "proxy.port"), proxy.port.toString());
        writeExpoShim(shimDir);

        const { status } = run(
          ["run", "--name", "mobile", "--app-port", "4567", "expo", "start", "--ip", "0.0.0.0"],
          {
            env: {
              PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ""}`,
              PORTLESS_STATE_DIR: tmpDir,
              PORTLESS_TEST_CAPTURE_FILE: capturePath,
              PORTLESS_HTTPS: "0",
            },
          }
        );

        expect(status).toBe(0);

        const capture = JSON.parse(fs.readFileSync(capturePath, "utf-8")) as {
          args: string[];
          env: Record<string, string>;
        };

        expect(capture.args).toEqual([
          "start",
          "--ip",
          "0.0.0.0",
          "--port",
          "4567",
          "--host",
          "localhost",
        ]);
        expect(capture.env.PORTLESS_LAN).toBeUndefined();
        expect(capture.env.PORTLESS_LAN_IP).toBeUndefined();
      } finally {
        if (proxyChild) await stopChild(proxyChild);
        fs.rmSync(shimDir, { recursive: true, force: true });
      }
    });
  });

  describe("Rsbuild flag injection", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-cli-rsbuild-test-"));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function writeRsbuildShim(dir: string): void {
      const captureScriptPath = path.join(dir, "capture-rsbuild.js");
      fs.writeFileSync(
        captureScriptPath,
        [
          'const fs = require("node:fs");',
          "const capturePath = process.env.PORTLESS_TEST_CAPTURE_FILE;",
          "const payload = {",
          "  args: process.argv.slice(2),",
          "  env: {",
          "    PORT: process.env.PORT,",
          "    HOST: process.env.HOST,",
          "    PORTLESS_URL: process.env.PORTLESS_URL,",
          "  },",
          "};",
          "fs.writeFileSync(capturePath, JSON.stringify(payload));",
        ].join("\n") + "\n"
      );

      if (process.platform === "win32") {
        fs.writeFileSync(
          path.join(dir, "rsbuild.cmd"),
          `@echo off\r\n"${process.execPath}" "${captureScriptPath}" %*\r\n`
        );
        return;
      }

      const shimPath = path.join(dir, "rsbuild");
      fs.writeFileSync(shimPath, `#!/bin/sh\n"${process.execPath}" "${captureScriptPath}" "$@"\n`);
      fs.chmodSync(shimPath, 0o755);
    }

    it("injects --port and --host into rsbuild child commands", async () => {
      const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-rsbuild-shim-"));
      const capturePath = path.join(shimDir, "capture.json");
      let proxyChild: ReturnType<typeof spawn> | undefined;

      try {
        const proxy = await startMockProxy(tmpDir);
        proxyChild = proxy.child;
        const proxyPort = proxy.port;

        fs.writeFileSync(path.join(tmpDir, "proxy.port"), proxyPort.toString());

        writeRsbuildShim(shimDir);

        const { status } = run(["run", "--name", "myapp", "--app-port", "4567", "rsbuild", "dev"], {
          env: {
            PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ""}`,
            PORTLESS_STATE_DIR: tmpDir,
            PORTLESS_TEST_CAPTURE_FILE: capturePath,
            PORTLESS_HTTPS: "0",
          },
        });

        expect(status).toBe(0);

        const capture = JSON.parse(fs.readFileSync(capturePath, "utf-8")) as {
          args: string[];
          env: Record<string, string>;
        };

        expect(capture.args).toEqual(["dev", "--port", "4567", "--host", "127.0.0.1"]);
        expect(capture.env).toMatchObject({
          PORT: "4567",
          HOST: "127.0.0.1",
          PORTLESS_URL: `http://myapp.localhost:${proxyPort}`,
        });
      } finally {
        if (proxyChild) await stopChild(proxyChild);
        fs.rmSync(shimDir, { recursive: true, force: true });
      }
    });

    it("registers one app route per configured TLD", async () => {
      let proxyChild: ReturnType<typeof spawn> | undefined;

      try {
        const proxy = await startMockProxy(tmpDir);
        proxyChild = proxy.child;
        const proxyPort = proxy.port;

        fs.writeFileSync(path.join(tmpDir, "proxy.port"), proxyPort.toString());
        fs.writeFileSync(path.join(tmpDir, "proxy.tlds"), "localhost\ntest\n");

        const capturePath = path.join(tmpDir, "multi-tld-capture.json");
        const scriptPath = path.join(tmpDir, "capture-routes.js");
        fs.writeFileSync(
          scriptPath,
          [
            'const fs = require("node:fs");',
            `const routes = JSON.parse(fs.readFileSync(${JSON.stringify(
              path.join(tmpDir, "routes.json")
            )}, "utf-8"));`,
            `fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({`,
            "  PORTLESS_URL: process.env.PORTLESS_URL,",
            "  __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: process.env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS,",
            "  routes,",
            "}));",
          ].join("\n") + "\n"
        );

        const { status } = run(["run", "--name", "myapp", "node", scriptPath], {
          cwd: tmpDir,
          env: {
            PORTLESS_STATE_DIR: tmpDir,
            PORTLESS_HTTPS: "0",
          },
        });

        expect(status).toBe(0);
        const capture = JSON.parse(fs.readFileSync(capturePath, "utf-8")) as {
          PORTLESS_URL: string;
          __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: string;
          routes: Array<{ hostname: string; port: number }>;
        };

        expect(capture.PORTLESS_URL).toBe(`http://myapp.localhost:${proxyPort}`);
        expect(capture.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS).toBe(".localhost,.test");
        expect(capture.routes.map((route) => route.hostname).sort()).toEqual([
          "myapp.localhost",
          "myapp.test",
        ]);
        expect(new Set(capture.routes.map((route) => route.port)).size).toBe(1);
      } finally {
        if (proxyChild) await stopChild(proxyChild);
      }
    });
  });

  describe("NODE_EXTRA_CA_CERTS injection", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-cli-ca-test-"));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    async function runWithMockProxy(opts: {
      tls?: boolean;
      writeCaPem?: boolean;
      env?: Record<string, string | undefined>;
    }): Promise<{ status: number | null; capture: Record<string, unknown> }> {
      let proxyChild: ReturnType<typeof spawn> | undefined;

      try {
        const proxy = await startMockProxy(tmpDir);
        proxyChild = proxy.child;
        const proxyPort = proxy.port;

        fs.writeFileSync(path.join(tmpDir, "proxy.port"), proxyPort.toString());
        if (opts.tls !== false) {
          fs.writeFileSync(path.join(tmpDir, "proxy.tls"), "1");
        }
        if (opts.writeCaPem !== false) {
          fs.writeFileSync(path.join(tmpDir, "ca.pem"), TEST_CA_PEM);
        }

        const capturePath = path.join(tmpDir, "capture.json");
        const scriptPath = path.join(tmpDir, "capture-env.js");
        fs.writeFileSync(
          scriptPath,
          [
            'const fs = require("node:fs");',
            `fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({`,
            "  NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,",
            "}));",
          ].join("\n") + "\n"
        );

        const { status } = run(["run", "--name", "testapp", "node", scriptPath], {
          env: { PORTLESS_STATE_DIR: tmpDir, ...opts.env },
        });

        const capture = fs.existsSync(capturePath)
          ? JSON.parse(fs.readFileSync(capturePath, "utf-8"))
          : {};
        return { status, capture };
      } finally {
        if (proxyChild) await stopChild(proxyChild);
      }
    }

    it("sets NODE_EXTRA_CA_CERTS when TLS is active and ca.pem exists", async () => {
      const { status, capture } = await runWithMockProxy({
        env: { NODE_EXTRA_CA_CERTS: undefined },
      });
      expect(status).toBe(0);
      expect(capture.NODE_EXTRA_CA_CERTS).toBe(path.join(tmpDir, "ca.pem"));
    });

    it("does not set NODE_EXTRA_CA_CERTS when TLS is disabled", async () => {
      const { status, capture } = await runWithMockProxy({
        tls: false,
        env: { PORTLESS_HTTPS: "0", NODE_EXTRA_CA_CERTS: undefined },
      });
      expect(status).toBe(0);
      expect(capture.NODE_EXTRA_CA_CERTS).toBeUndefined();
    });

    it("does not set NODE_EXTRA_CA_CERTS when ca.pem is missing", async () => {
      const { status, capture } = await runWithMockProxy({
        writeCaPem: false,
        env: { NODE_EXTRA_CA_CERTS: undefined },
      });
      expect(status).toBe(0);
      expect(capture.NODE_EXTRA_CA_CERTS).toBeUndefined();
    });

    it("merges user-set NODE_EXTRA_CA_CERTS with portless ca.pem", async () => {
      const corpCaPath = path.join(tmpDir, "corp-ca.pem");
      const corpPem = "-----BEGIN CERTIFICATE-----\ncorporate-ca\n-----END CERTIFICATE-----\n";
      fs.writeFileSync(corpCaPath, corpPem);
      const { status, capture } = await runWithMockProxy({
        env: { NODE_EXTRA_CA_CERTS: corpCaPath },
      });
      expect(status).toBe(0);
      const bundle = capture.NODE_EXTRA_CA_CERTS as string;
      expect(path.dirname(bundle)).toBe(tmpDir);
      expect(path.basename(bundle)).toMatch(/^ca-bundle-.*\.pem$/);
      const content = fs.readFileSync(bundle, "utf-8");
      expect(content).toContain(corpPem.trim());
      expect(content).toContain(TEST_CA_PEM.trim());
      const second = await runWithMockProxy({ env: { NODE_EXTRA_CA_CERTS: bundle } });
      expect(second.status).toBe(0);
      expect(second.capture.NODE_EXTRA_CA_CERTS).toBe(bundle);
      expect(fs.readFileSync(bundle, "utf-8")).toBe(content);
    });

    it("falls back to portless ca.pem when user-set NODE_EXTRA_CA_CERTS is unreadable", async () => {
      const { status, capture } = await runWithMockProxy({
        env: { NODE_EXTRA_CA_CERTS: path.join(tmpDir, "missing-ca.pem") },
      });
      expect(status).toBe(0);
      expect(capture.NODE_EXTRA_CA_CERTS).toBe(path.join(tmpDir, "ca.pem"));
    });
  });

  describe("run output and multiple names", () => {
    let tmpDir: string;
    let proxy: Awaited<ReturnType<typeof startMockProxy>>;

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-run-features-"));
      proxy = await startMockProxy(tmpDir);
      fs.writeFileSync(path.join(tmpDir, "proxy.port"), String(proxy.port));
    });

    afterEach(async () => {
      await stopChild(proxy.child);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const env = () => ({
      PORTLESS_STATE_DIR: tmpDir,
      PORTLESS_HTTPS: "0",
      PORTLESS_PREFIX: "",
      PORTLESS: undefined,
      PORTLESS_QUIET: undefined,
    });

    it.each([
      { label: "default", args: ["run", "--name", "app"], quiet: false, quietEnv: undefined },
      {
        label: "run flag",
        args: ["run", "--name", "app", "--quiet"],
        quiet: true,
        quietEnv: undefined,
      },
      { label: "named flag", args: ["app", "--quiet"], quiet: true, quietEnv: undefined },
      { label: "leading flag", args: ["--quiet", "app"], quiet: true, quietEnv: undefined },
      { label: "environment", args: ["run", "--name", "app"], quiet: true, quietEnv: "1" },
    ])("controls startup output with $label", ({ args, quiet, quietEnv }) => {
      const scriptPath = path.join(tmpDir, "app-output.cjs");
      fs.writeFileSync(scriptPath, 'console.log("app output");\n');
      const result = run([...args, process.execPath, scriptPath], {
        cwd: tmpDir,
        env: { ...env(), PORTLESS_QUIET: quietEnv },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("app output");
      const lines = result.stderr.split("\n").map((line) => line.trim());
      expect(lines).toContain(`-> http://app.localhost:${proxy.port}`);
      if (quiet) expect(lines).not.toContain("portless");
      else expect(lines).toContain("portless");
      for (const text of ["Proxy is running", "Using port", "Running: PORT="]) {
        expect(lines.some((line) => line.includes(text))).toBe(!quiet);
      }
    });

    it("keeps recovery warnings and alias conflict errors in quiet mode", () => {
      const scriptPath = path.join(tmpDir, "app-output.cjs");
      fs.writeFileSync(scriptPath, 'console.log("app output");\n');
      fs.writeFileSync(path.join(tmpDir, "routes.json"), "{");
      const recovered = run(["run", "--quiet", "--name", "app", process.execPath, scriptPath], {
        cwd: tmpDir,
        env: env(),
      });
      expect(recovered.status, recovered.stderr).toBe(0);
      expect(recovered.stderr).toContain("Moved corrupted routes file");
      expect(recovered.stderr).toContain(`-> http://app.localhost:${proxy.port}`);
      expect(recovered.stdout).toContain("app output");

      fs.writeFileSync(
        path.join(tmpDir, "routes.json"),
        JSON.stringify([{ hostname: "app.localhost", port: 4321, pid: 0 }])
      );
      const conflict = run(["app", "--quiet", process.execPath, scriptPath], {
        cwd: tmpDir,
        env: env(),
      });
      expect(conflict.status).toBe(1);
      expect(conflict.stderr).toContain("static alias");
      expect(conflict.stdout).not.toContain("app output");
    });

    it("registers distinct repeated names on one port through the worktree template", () => {
      fs.writeFileSync(
        path.join(tmpDir, "portless.json"),
        JSON.stringify({
          worktree: { hostnameTemplate: "{worktree}-{name}" },
        })
      );
      const capturePath = path.join(tmpDir, "capture.json");
      const scriptPath = path.join(tmpDir, "capture.cjs");
      fs.writeFileSync(
        scriptPath,
        [
          'const fs = require("node:fs");',
          `const routes = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(tmpDir, "routes.json"))}, "utf8"));`,
          `fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ url: process.env.PORTLESS_URL, routes }));`,
        ].join("\n")
      );
      const result = run(
        [
          "run",
          "--name",
          "brand-a",
          "--name",
          "brand-b",
          "--name",
          "brand-a",
          process.execPath,
          scriptPath,
        ],
        {
          cwd: tmpDir,
          env: { ...env(), PORTLESS_PREFIX: "feature" },
        }
      );
      expect(result.status, result.stderr).toBe(0);
      const capture = JSON.parse(fs.readFileSync(capturePath, "utf8")) as {
        url: string;
        routes: Array<{ hostname: string; port: number }>;
      };
      expect(capture.url).toBe(`http://feature-brand-a.localhost:${proxy.port}`);
      expect(capture.routes.map((route) => route.hostname).sort()).toEqual([
        "feature-brand-a.localhost",
        "feature-brand-b.localhost",
      ]);
      expect(new Set(capture.routes.map((route) => route.port)).size).toBe(1);
      expect(result.stderr).toContain(`-> http://feature-brand-a.localhost:${proxy.port}`);
      expect(result.stderr).toContain(`also -> http://feature-brand-b.localhost:${proxy.port}`);
    });
  });

  describe("run --lazy", () => {
    let tmpDir: string;
    let proxy: Awaited<ReturnType<typeof startMockProxy>>;

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-run-lazy-"));
      proxy = await startMockProxy(tmpDir, { lazy: true });
      fs.writeFileSync(path.join(tmpDir, "proxy.port"), String(proxy.port));
    });

    afterEach(async () => {
      await stopChild(proxy.child);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("registers the route now and runs the command on the first start request", async () => {
      const marker = path.join(tmpDir, "started.txt");
      const scriptPath = path.join(tmpDir, "app.cjs");
      fs.writeFileSync(
        scriptPath,
        `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1");\n`
      );
      const child = spawnLazyCli(tmpDir, [
        "run",
        "--lazy",
        "--name",
        "pdf",
        process.execPath,
        scriptPath,
      ]);
      const stderr: string[] = [];
      child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));

      try {
        const route = await waitForLazyRoute(tmpDir, "pdf.localhost").catch((err: Error) => {
          throw new Error(`${err.message}\nCLI stderr:\n${stderr.join("")}`);
        });
        expect(route.port).toBeGreaterThan(0);
        expect(child.exitCode).toBeNull();
        expect(fs.existsSync(marker)).toBe(false);
        await waitForText(
          stderr,
          `Lazy: the command starts on the first request to http://pdf.localhost:${proxy.port}`
        );

        // The proxy posts here before forwarding, so this is the proxy's wake-up.
        await postLazyStart(route.lazy);
        await waitForFile(marker);
        const exited = await new Promise<number | null>((resolve) => {
          if (child.exitCode !== null) return resolve(child.exitCode);
          child.once("exit", (code) => resolve(code));
        });
        expect(exited).toBe(0);
      } finally {
        await stopChild(child);
      }
    });
    it.skipIf(process.platform === "win32")(
      "holds the reserved app port while idle and hands it to the command",
      async () => {
        const marker = path.join(tmpDir, "bound.txt");
        const scriptPath = path.join(tmpDir, "bind.cjs");
        fs.writeFileSync(
          scriptPath,
          [
            'const net = require("node:net");',
            "const server = net.createServer();",
            `server.on("error", (err) => { require("node:fs").writeFileSync(${JSON.stringify(marker)}, err.code); process.exit(1); });`,
            `server.listen(Number(process.env.PORT), "127.0.0.1", () => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "bound"));`,
          ].join("\n")
        );
        const child = spawnLazyCli(tmpDir, [
          "run",
          "--lazy",
          "--name",
          "held",
          process.execPath,
          scriptPath,
        ]);
        const stderr: string[] = [];
        child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
        try {
          const route = await waitForLazyRoute(tmpDir, "held.localhost");
          await waitForText(stderr, "Lazy: the command starts");

          // Another program cannot take the reserved port while the route waits.
          const otherListener = net.createServer();
          const bindError = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
            otherListener.once("error", (err: NodeJS.ErrnoException) => resolve(err));
            otherListener.listen(route.port, "127.0.0.1", () => resolve(null));
          });
          if (bindError === null) {
            await new Promise<void>((resolve) => otherListener.close(() => resolve()));
          }
          expect(bindError?.code).toBe("EADDRINUSE");

          await postLazyStart(route.lazy);
          await waitForFile(marker);
          expect(fs.readFileSync(marker, "utf8")).toBe("bound");
        } finally {
          await stopChild(child);
        }
      }
    );

    it.skipIf(process.platform === "win32")(
      "holds the reserved app port on the --app-host address",
      async (ctx) => {
        const canBind = await new Promise<boolean>((resolve) => {
          const probe = net.createServer();
          probe.once("error", () => resolve(false));
          probe.listen(0, "127.0.0.2", () => probe.close(() => resolve(true)));
        });
        // macOS runs without the 127.0.0.0/8 aliases until they are added.
        if (!canBind) ctx.skip();

        // A proxy started by this version advertises that it dials a route's
        // bind address, which an --app-host run requires.
        await stopChild(proxy.child);
        proxy = await startMockProxy(tmpDir, { lazy: true, capabilities: "route-bind-host" });
        fs.writeFileSync(path.join(tmpDir, "proxy.port"), String(proxy.port));

        const marker = path.join(tmpDir, "bound-app-host.txt");
        const scriptPath = path.join(tmpDir, "bind-app-host.cjs");
        fs.writeFileSync(
          scriptPath,
          [
            'const net = require("node:net");',
            "const server = net.createServer();",
            `server.on("error", (err) => { require("node:fs").writeFileSync(${JSON.stringify(marker)}, err.code); process.exit(1); });`,
            `server.listen(Number(process.env.PORT), "127.0.0.2", () => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "bound"));`,
          ].join("\n")
        );
        const child = spawnLazyCli(tmpDir, [
          "run",
          "--lazy",
          "--app-host",
          "127.0.0.2",
          "--name",
          "apphost",
          process.execPath,
          scriptPath,
        ]);
        const stderr: string[] = [];
        child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
        try {
          const route = await waitForLazyRoute(tmpDir, "apphost.localhost").catch((err: Error) => {
            throw new Error(`${err.message}\nCLI stderr:\n${stderr.join("")}`);
          });
          await waitForText(stderr, "Lazy: the command starts");

          // The hold goes on the app's own address, so the endpoint the proxy
          // dials cannot be taken before the command starts.
          const otherListener = net.createServer();
          const bindError = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
            otherListener.once("error", (err: NodeJS.ErrnoException) => resolve(err));
            otherListener.listen(route.port, "127.0.0.2", () => resolve(null));
          });
          if (bindError === null) {
            await new Promise<void>((resolve) => otherListener.close(() => resolve()));
          }
          expect(bindError?.code).toBe("EADDRINUSE");

          await postLazyStart(route.lazy);
          await waitForFile(marker);
          expect(fs.readFileSync(marker, "utf8")).toBe("bound");
        } finally {
          await stopChild(child);
        }
      }
    );

    it.skipIf(process.platform === "win32")(
      "removes the route when stopped before the first request",
      async () => {
        const scriptPath = path.join(tmpDir, "idle.cjs");
        fs.writeFileSync(scriptPath, "setInterval(() => {}, 1000);\n");
        const child = spawnLazyCli(tmpDir, [
          "run",
          "--lazy",
          "--name",
          "idle",
          process.execPath,
          scriptPath,
        ]);
        try {
          await waitForLazyRoute(tmpDir, "idle.localhost");
          child.kill("SIGTERM");
          const exited = await new Promise<number | null>((resolve) => {
            if (child.exitCode !== null) return resolve(child.exitCode);
            child.once("exit", (code) => resolve(code));
          });
          expect(exited).toBe(143);
          const routes = JSON.parse(
            fs.readFileSync(path.join(tmpDir, "routes.json"), "utf-8")
          ) as Array<{ hostname: string }>;
          expect(routes.some((route) => route.hostname === "idle.localhost")).toBe(false);
        } finally {
          await stopChild(child);
        }
      }
    );

    it.skipIf(process.platform === "win32")(
      "retires the wake endpoint while the app boots and clears the marker once it listens",
      async () => {
        const scriptPath = path.join(tmpDir, "slow.cjs");
        fs.writeFileSync(
          scriptPath,
          [
            'const http = require("node:http");',
            "setTimeout(() => {",
            '  http.createServer((_req, res) => res.end("ok")).listen(process.env.PORT, "127.0.0.1");',
            "}, 700);",
          ].join("\n")
        );
        const child = spawnLazyCli(tmpDir, [
          "run",
          "--lazy",
          "--name",
          "slow",
          process.execPath,
          scriptPath,
        ]);
        try {
          const route = await waitForLazyRoute(tmpDir, "slow.localhost");
          await postLazyStart(route.lazy);
          const booting = await waitForRouteRecord(
            tmpDir,
            "slow.localhost",
            (entry) => entry.lazy !== undefined && entry.lazy.controlPort === undefined,
            "the boot marker without a wake endpoint"
          );
          expect(booting.lazy).toEqual({});

          await waitForRouteRecord(
            tmpDir,
            "slow.localhost",
            (entry) => entry.lazy === undefined,
            "the boot marker to clear once the app listens"
          );
        } finally {
          await stopChild(child);
        }
      }
    );

    it.skipIf(process.platform === "win32")(
      "stops instead of forwarding when a process outside the command holds the port",
      async () => {
        const pidFile = path.join(tmpDir, "outside.pid");
        const commandPidFile = path.join(tmpDir, "command.pid");
        const scriptPath = path.join(tmpDir, "outside.cjs");
        // The command leaves its process group to bind the port, so the
        // listener is not the started command's.
        fs.writeFileSync(
          scriptPath,
          [
            'const { spawn } = require("node:child_process");',
            'const outside = spawn(process.execPath, ["-e", `require("node:net").createServer().listen(${process.env.PORT}, "127.0.0.1")`], { detached: true, stdio: "ignore" });',
            `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(outside.pid));`,
            `require("node:fs").writeFileSync(${JSON.stringify(commandPidFile)}, String(process.pid));`,
            "outside.unref();",
            "setInterval(() => {}, 1000);",
          ].join("\n")
        );
        const child = spawnLazyCli(tmpDir, [
          "run",
          "--lazy",
          "--name",
          "outside",
          process.execPath,
          scriptPath,
        ]);
        const stderr: string[] = [];
        child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
        try {
          const route = await waitForLazyRoute(tmpDir, "outside.localhost");
          await postLazyStart(route.lazy);
          await waitForText(stderr, `Port ${route.port} is held by another process`);
          const exited = await new Promise<number | null>((resolve) => {
            if (child.exitCode !== null) return resolve(child.exitCode);
            child.once("exit", (code) => resolve(code));
          });
          expect(exited).toBe(143);
          // The marker was never cleared, so the proxy never forwarded, and
          // the route is gone.
          expect(
            readRouteRecords(tmpDir).some((entry) => entry.hostname === "outside.localhost")
          ).toBe(false);
          // The run stopped the command itself through its normal shutdown.
          const commandPid = Number(fs.readFileSync(commandPidFile, "utf8"));
          expect(() => process.kill(commandPid, 0)).toThrow();
        } finally {
          await stopChild(child);
          if (fs.existsSync(pidFile)) {
            try {
              process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL");
            } catch {
              // Already gone.
            }
          }
        }
      }
    );

    it.skipIf(process.platform === "win32")(
      "never hands a booting route to a listener left behind when the command exits",
      async () => {
        const pidFile = path.join(tmpDir, "left.pid");
        const scriptPath = path.join(tmpDir, "left.cjs");
        // The command starts a listener outside its process group and exits
        // at once, before the run confirms anything on the port.
        fs.writeFileSync(
          scriptPath,
          [
            'const { spawn } = require("node:child_process");',
            'const outside = spawn(process.execPath, ["-e", `require("node:net").createServer().listen(${process.env.PORT}, "127.0.0.1")`], { detached: true, stdio: "ignore" });',
            `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(outside.pid));`,
            "outside.unref();",
          ].join("\n")
        );
        const child = spawnLazyCli(tmpDir, [
          "run",
          "--lazy",
          "--name",
          "left",
          process.execPath,
          scriptPath,
        ]);
        let handedOff = false;
        const watcher = setInterval(() => {
          const entry = readRouteRecords(tmpDir).find(
            (route) => route.hostname === "left.localhost"
          );
          if (entry && (entry.lazy === undefined || entry.pid !== child.pid)) handedOff = true;
        }, 10);
        try {
          const route = await waitForLazyRoute(tmpDir, "left.localhost");
          await postLazyStart(route.lazy);
          await new Promise<number | null>((resolve) => {
            if (child.exitCode !== null) return resolve(child.exitCode);
            child.once("exit", (code) => resolve(code));
          });
          clearInterval(watcher);
          expect(handedOff).toBe(false);
          expect(
            readRouteRecords(tmpDir).some((entry) => entry.hostname === "left.localhost")
          ).toBe(false);
        } finally {
          clearInterval(watcher);
          await stopChild(child);
          if (fs.existsSync(pidFile)) {
            try {
              process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL");
            } catch {
              // Already gone.
            }
          }
        }
      }
    );

    it.skipIf(process.platform === "win32")(
      "removes the route when interrupted while starting",
      async () => {
        const scriptPath = path.join(tmpDir, "boot.cjs");
        fs.writeFileSync(scriptPath, "setInterval(() => {}, 1000);\n");
        // Delay the app-port probe the run makes just before spawning, so the
        // signal lands deterministically in the window before the child owns
        // signal forwarding.
        const shimPath = writeDelayConnectShim(tmpDir);
        const delayFile = path.join(tmpDir, "slow-port.txt");
        const child = spawnLazyCli(
          tmpDir,
          ["run", "--lazy", "--name", "boot", process.execPath, scriptPath],
          {
            NODE_OPTIONS: `--require ${shimPath}`,
            PORTLESS_TEST_SLOW_CONNECT_FILE: delayFile,
          }
        );
        try {
          const route = await waitForLazyRoute(tmpDir, "boot.localhost");
          fs.writeFileSync(delayFile, String(route.port));
          await postLazyStart(route.lazy);
          // The start trigger answered, so the run is now inside the delayed
          // probe, before spawnCommand installs its signal forwarding.
          await new Promise((resolve) => setTimeout(resolve, 150));
          child.kill("SIGTERM");
          const exited = await new Promise<number | null>((resolve) => {
            if (child.exitCode !== null) return resolve(child.exitCode);
            child.once("exit", (code) => resolve(code));
          });
          expect(exited).toBe(143);
          expect(
            readRouteRecords(tmpDir).some((entry) => entry.hostname === "boot.localhost")
          ).toBe(false);
        } finally {
          await stopChild(child);
        }
      }
    );

    it.skipIf(process.platform === "win32")(
      "exits on a signal that arrives while an eager run probes its app port",
      async () => {
        const marker = path.join(tmpDir, "eager-started.txt");
        const scriptPath = path.join(tmpDir, "eager.cjs");
        fs.writeFileSync(
          scriptPath,
          `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1");\nsetInterval(() => {}, 1000);\n`
        );
        const appPort = await getFreePort();
        const delayFile = path.join(tmpDir, "slow-port.txt");
        fs.writeFileSync(delayFile, String(appPort));
        const child = spawnLazyCli(
          tmpDir,
          ["run", "--app-port", String(appPort), "--name", "eager", process.execPath, scriptPath],
          {
            NODE_OPTIONS: `--require ${writeDelayConnectShim(tmpDir)}`,
            PORTLESS_TEST_SLOW_CONNECT_FILE: delayFile,
          }
        );
        const stderr: string[] = [];
        child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
        try {
          // "Running:" prints just before the delayed probe of the app port.
          await waitForText(stderr, "Running:");
          await new Promise((resolve) => setTimeout(resolve, 100));
          child.kill("SIGTERM");
          const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
            (resolve) => {
              if (child.exitCode !== null || child.signalCode !== null) {
                return resolve({ code: child.exitCode, signal: child.signalCode });
              }
              child.once("exit", (code, signal) => resolve({ code, signal }));
            }
          );
          expect(exit.signal === "SIGTERM" || exit.code === 143).toBe(true);
          await new Promise((resolve) => setTimeout(resolve, 600));
          expect(fs.existsSync(marker)).toBe(false);
        } finally {
          await stopChild(child);
        }
      }
    );

    it("refuses a tunnel or share in lazy mode", () => {
      const scriptPath = path.join(tmpDir, "app.cjs");
      fs.writeFileSync(scriptPath, "process.exit(0);\n");
      const result = run(["run", "--lazy", "--funnel", process.execPath, scriptPath], {
        cwd: tmpDir,
        env: { PORTLESS_STATE_DIR: tmpDir, PORTLESS_HTTPS: "0" },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("--lazy cannot be combined");
    });
  });

  describe("run --lazy with an older proxy", () => {
    let tmpDir: string;
    let proxy: Awaited<ReturnType<typeof startMockProxy>>;

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-run-lazy-old-proxy-"));
      proxy = await startMockProxy(tmpDir);
      fs.writeFileSync(path.join(tmpDir, "proxy.port"), String(proxy.port));
    });

    afterEach(async () => {
      await stopChild(proxy.child);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("asks for a proxy restart instead of registering a route nothing wakes", () => {
      const scriptPath = path.join(tmpDir, "app.cjs");
      fs.writeFileSync(scriptPath, "process.exit(0);\n");
      const result = run(["run", "--lazy", "--name", "old", process.execPath, scriptPath], {
        cwd: tmpDir,
        env: { PORTLESS_STATE_DIR: tmpDir, PORTLESS_HTTPS: "0" },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("does not support lazy routes");
      expect(result.stderr).toContain("portless proxy stop");
      expect(readRouteRecords(tmpDir)).toEqual([]);
    });
  });

  describe("run route conflicts", () => {
    let tmpDir: string;
    let proxy: Awaited<ReturnType<typeof startMockProxy>>;

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-conflict-"));
      proxy = await startMockProxy(tmpDir);
      fs.writeFileSync(path.join(tmpDir, "proxy.port"), String(proxy.port));
    });

    afterEach(async () => {
      await stopChild(proxy.child);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("names the recorded directory and branch, and reports a missing one", () => {
      const scriptPath = path.join(tmpDir, "app.cjs");
      fs.writeFileSync(scriptPath, 'console.log("app ran");\n');
      const routesPath = path.join(tmpDir, "routes.json");
      const liveDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-conflict-live-"));
      const goneDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-conflict-gone-"));
      const options = {
        cwd: tmpDir,
        env: {
          PORTLESS_STATE_DIR: tmpDir,
          PORTLESS_HTTPS: "0",
          PORTLESS_SYNC_HOSTS: "0",
          PORTLESS_PREFIX: "",
        },
      };
      const route = (cwd: string) =>
        JSON.stringify([
          {
            hostname: "app.localhost",
            port: 4321,
            pid: process.pid,
            cwd,
            branch: "team-a/login",
          },
        ]);
      try {
        fs.writeFileSync(routesPath, route(liveDir));
        const live = run(["run", "--name", "app", process.execPath, scriptPath], options);
        expect(live.status).toBe(1);
        expect(live.stdout).not.toContain("app ran");
        expect(live.stderr).toContain(
          `"app.localhost" is already registered by a running process (PID ${process.pid}) from ${liveDir} (branch team-a/login). Use --force to override.`
        );

        fs.rmSync(goneDir, { recursive: true, force: true });
        fs.writeFileSync(routesPath, route(goneDir));
        const gone = run(["run", "--name", "app", process.execPath, scriptPath], options);
        expect(gone.status).toBe(1);
        expect(gone.stdout).not.toContain("app ran");
        expect(gone.stderr).toContain(
          `from ${goneDir} (branch team-a/login), which no longer exists. It is probably left over from a removed worktree. Use --force to stop it and take over the route, or stop PID ${process.pid} yourself.`
        );
      } finally {
        fs.rmSync(liveDir, { recursive: true, force: true });
        fs.rmSync(goneDir, { recursive: true, force: true });
      }
    });
  });

  describe("repeated --name validation", () => {
    it("rejects colliding hostnames before starting the proxy or app", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-name-collision-"));
      try {
        fs.writeFileSync(
          path.join(tmpDir, "portless.json"),
          JSON.stringify({
            worktree: { hostnameTemplate: "{worktree}-app" },
          })
        );
        const result = run(
          [
            "run",
            "--name",
            "brand-a",
            "--name",
            "brand-b",
            process.execPath,
            "-e",
            "console.log('unexpected')",
          ],
          {
            cwd: tmpDir,
            env: {
              PORTLESS_STATE_DIR: tmpDir,
              PORTLESS_PREFIX: "feature",
              PORTLESS_HTTPS: "0",
              PORTLESS: undefined,
            },
          }
        );
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('both resolve to "feature-app.localhost"');
        expect(result.stdout).not.toContain("unexpected");
        expect(fs.existsSync(path.join(tmpDir, "proxy.pid"))).toBe(false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("strips every name in bypass mode", () => {
      const result = run(["run", "--name", "brand-a", "--name", "brand-b", "echo", "ok"], {
        env: { PORTLESS: "0" },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe("ok");
    });

    it.each([{ tail: ["--name"] }, { tail: ["--name", "--quiet"] }])(
      "rejects a repeated name without a value: $tail",
      ({ tail }) => {
        const result = run(["run", "--name", "brand-a", ...tail]);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("--name requires");
      }
    );
  });

  describe("completion subcommand", () => {
    it("prints usage without a shell", () => {
      const result = run(["completion"]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("portless completion");
    });

    it.each(["bash", "zsh", "fish"])("generates a %s completion script", (shell) => {
      const result = run(["completion", shell]);
      expect(result.status).toBe(0);
      for (const command of ["run", "get", "mcp", "completion"]) {
        expect(result.stdout).toMatch(new RegExp(`\\b${command}\\b`));
      }
      for (const flag of ["quiet", "no-stdin", "json"]) {
        expect(result.stdout).toContain(shell === "fish" ? `-l ${flag}` : `--${flag}`);
      }
      expect(result.stdout).toContain(
        shell === "zsh" ? "#compdef portless" : `# ${shell} completion for portless`
      );
      const syntax = spawnSync(shell, ["-n"], { input: result.stdout, encoding: "utf8" });
      if (syntax.error && (syntax.error as NodeJS.ErrnoException).code === "ENOENT") return;
      expect(syntax.status, syntax.stderr).toBe(0);
    });

    it("rejects an unknown shell", () => {
      const result = run(["completion", "pwsh"]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('Unknown shell "pwsh"');
    });

    it("offers idle exit flags for proxy start but not service install", () => {
      const result = run(["completion", "bash"]);
      expect(result.status).toBe(0);
      const lines = result.stdout.split("\n");
      const flagsFor = (subcommand: string) => {
        const index = lines.findIndex((line) => line.trim() === `${subcommand})`);
        return index === -1 ? "" : (lines[index + 1] ?? "");
      };

      expect(flagsFor("start")).toContain("--idle-exit");
      expect(flagsFor("start")).toContain("--idle-exit-after");
      expect(flagsFor("install")).not.toContain("--idle-exit");
      expect(flagsFor("install")).not.toContain("--idle-exit-after");
    });
  });

  describe("--no-stdin", () => {
    it.each([false, true])(
      "delivers EOF with an open parent stdin in bypass mode %s",
      async (bypass) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-no-stdin-"));
        let proxy: Awaited<ReturnType<typeof startMockProxy>> | undefined;
        let child: ReturnType<typeof spawn> | undefined;
        try {
          if (!bypass) {
            proxy = await startMockProxy(tmpDir);
            fs.writeFileSync(path.join(tmpDir, "proxy.port"), String(proxy.port));
          }
          const eofScript = path.join(tmpDir, "stdin-eof.cjs");
          fs.writeFileSync(
            eofScript,
            'process.stdin.resume();\nprocess.stdin.on("end", () => console.log("EOF"));\n'
          );
          child = spawn(
            process.execPath,
            [CLI_PATH, "run", "--name", "app", "--no-stdin", process.execPath, eofScript],
            {
              cwd: tmpDir,
              env: {
                ...process.env,
                PORTLESS: bypass ? "0" : undefined,
                PORTLESS_STATE_DIR: tmpDir,
                PORTLESS_HTTPS: "0",
                PORTLESS_PREFIX: "",
                NO_COLOR: "1",
                PNPM_SCRIPT_SRC_DIR: undefined,
                npm_command:
                  process.env.npm_command === "exec" ? undefined : process.env.npm_command,
              },
              stdio: ["pipe", "pipe", "pipe"],
            }
          );
          let stdout = "";
          let stderr = "";
          child.stdout?.on("data", (chunk) => {
            stdout += chunk.toString();
          });
          child.stderr?.on("data", (chunk) => {
            stderr += chunk.toString();
          });
          const result = await new Promise<number | null>((resolve, reject) => {
            const timeout = setTimeout(() => {
              child?.kill("SIGKILL");
              reject(new Error("Timed out waiting for EOF"));
            }, 5000);
            child!.once("error", (error) => {
              clearTimeout(timeout);
              reject(error);
            });
            child!.once("close", (code) => {
              clearTimeout(timeout);
              resolve(code);
            });
          });
          expect(result, stderr).toBe(0);
          expect(stdout).toContain("EOF");
        } finally {
          if (child && child.exitCode === null && child.signalCode === null) await stopChild(child);
          if (proxy) await stopChild(proxy.child);
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    );
  });

  describe("get subcommand", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-cli-get-test-"));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const getEnv = () => ({ PORTLESS_STATE_DIR: tmpDir });

    it("prints help with --help", () => {
      const { status, stdout } = run(["get", "--help"]);
      expect(status).toBe(0);
      expect(stdout).toContain("portless get");
      expect(stdout).toContain("--no-worktree");
    });

    it("prints help with -h", () => {
      const { status, stdout } = run(["get", "-h"]);
      expect(status).toBe(0);
      expect(stdout).toContain("portless get");
    });

    it("exits 2 with usage when no name given", () => {
      const { status, stderr } = run(["get"]);
      expect(status).toBe(2);
      expect(stderr).toContain("Missing service name");
    });

    it("prints URL for a given service name", () => {
      const { status, stdout } = run(["get", "backend"], { cwd: tmpDir, env: getEnv() });
      expect(status).toBe(0);
      expect(stdout.trim()).toMatch(/^https?:\/\/backend\.localhost(:\d+)?$/);
    });

    it("prints get JSON using the same worktree-aware URL as plain get", () => {
      const options = { cwd: tmpDir, env: { ...getEnv(), PORTLESS_PREFIX: "feature" } };
      const plain = run(["get", "backend"], options);
      const json = run(["get", "backend", "--json"], options);
      expect(json.status).toBe(0);
      expect(JSON.parse(json.stdout)).toEqual({
        name: "backend",
        hostname: "feature.backend.localhost",
        url: plain.stdout.trim(),
      });
      const noWorktree = run(["get", "backend", "--json", "--no-worktree"], options);
      expect(JSON.parse(noWorktree.stdout).hostname).toBe("backend.localhost");
    });

    it("includes the port only for an active matching route", () => {
      const options = { cwd: tmpDir, env: { ...getEnv(), PORTLESS_PREFIX: "" } };
      const routePath = path.join(tmpDir, "routes.json");
      fs.writeFileSync(
        routePath,
        JSON.stringify([{ hostname: "backend.localhost", port: 4321, pid: process.pid }])
      );
      const active = run(["get", "backend", "--json"], options);
      expect(active.status, active.stderr).toBe(0);
      expect(JSON.parse(active.stdout)).toEqual({
        name: "backend",
        hostname: "backend.localhost",
        url: expect.stringMatching(/^https?:\/\/backend\.localhost(:\d+)?$/),
        port: 4321,
      });
      fs.writeFileSync(
        routePath,
        JSON.stringify([{ hostname: "backend.localhost", port: 4321, pid: 2147483647 }])
      );
      const stale = run(["get", "backend", "--json"], options);
      expect(stale.status, stale.stderr).toBe(0);
      expect(JSON.parse(stale.stdout)).not.toHaveProperty("port");

      fs.writeFileSync(routePath, "{");
      const corrupt = run(["get", "backend", "--json"], options);
      expect(corrupt.status, corrupt.stderr).toBe(0);
      expect(JSON.parse(corrupt.stdout)).toEqual({
        name: "backend",
        hostname: "backend.localhost",
        url: JSON.parse(stale.stdout).url,
      });
      expect(fs.readFileSync(routePath, "utf-8")).toBe("{");
    });

    it("reports a lazy route's start state without its control port", () => {
      const options = { cwd: tmpDir, env: { ...getEnv(), PORTLESS_PREFIX: "" } };
      const routePath = path.join(tmpDir, "routes.json");
      fs.writeFileSync(
        routePath,
        JSON.stringify([
          {
            hostname: "idle.localhost",
            port: 4321,
            pid: process.pid,
            lazy: { controlPort: 4999, token: "c".repeat(64) },
          },
          { hostname: "boot.localhost", port: 4322, pid: process.pid, lazy: {} },
          { hostname: "eager.localhost", port: 4323, pid: process.pid },
        ])
      );
      const idle = run(["get", "idle", "--json"], options);
      expect(idle.status, idle.stderr).toBe(0);
      expect(JSON.parse(idle.stdout)).toMatchObject({ port: 4321, lazy: "idle" });
      expect(idle.stdout).not.toContain("4999");
      expect(idle.stdout).not.toContain("c".repeat(64));
      expect(JSON.parse(run(["get", "boot", "--json"], options).stdout).lazy).toBe("starting");
      expect(JSON.parse(run(["get", "eager", "--json"], options).stdout)).not.toHaveProperty(
        "lazy"
      );

      const listed = run(["list", "--json"], options);
      expect(listed.status, listed.stderr).toBe(0);
      expect(listed.stdout).not.toContain("4999");
      expect(listed.stdout).not.toContain("c".repeat(64));
      const byHost = Object.fromEntries(
        (JSON.parse(listed.stdout).routes as Array<{ hostname: string; lazy?: string }>).map(
          (route) => [route.hostname, route.lazy]
        )
      );
      expect(byHost).toEqual({
        "idle.localhost": "idle",
        "boot.localhost": "starting",
        "eager.localhost": undefined,
      });
      const human = run(["list"], options).stdout;
      expect(human).toContain("Lazy: starts on the first request");
      expect(human).toContain("Lazy: starting");
    });

    it("prints URL for a dotted service name", () => {
      const { status, stdout } = run(["get", "api.backend"], { cwd: tmpDir, env: getEnv() });
      expect(status).toBe(0);
      expect(stdout.trim()).toMatch(/^https?:\/\/api\.backend\.localhost(:\d+)?$/);
    });

    it("rejects unknown flags", () => {
      const { status, stderr } = run(["get", "--typo", "backend"]);
      expect(status).toBe(2);
      expect(stderr).toContain("Unknown flag");
    });

    it("accepts --no-worktree flag", () => {
      const { status, stdout } = run(["get", "--no-worktree", "backend"], { env: getEnv() });
      expect(status).toBe(0);
      expect(stdout.trim()).toMatch(/^https?:\/\/backend\.localhost(:\d+)?$/);
    });

    it("composes a whole hostname template with the branch style", () => {
      const gitdir = path.join(tmpDir, "fake.git", "worktrees", "wt");
      fs.mkdirSync(gitdir, { recursive: true });
      fs.writeFileSync(path.join(gitdir, "HEAD"), "ref: refs/heads/team-a/login\n");
      fs.writeFileSync(path.join(tmpDir, ".git"), `gitdir: ${gitdir}\n`);
      fs.writeFileSync(
        path.join(tmpDir, "portless.json"),
        JSON.stringify({
          name: "myapp",
          worktree: { prefix: "branch", hostnameTemplate: "tenant.{worktree}-{name}" },
        })
      );

      const { status, stdout } = run(["get", "myapp"], { cwd: tmpDir, env: getEnv() });
      expect(status).toBe(0);
      expect(stdout.trim()).toMatch(/^https?:\/\/tenant\.team-a-login-myapp\.localhost(:\d+)?$/);
    });

    it("uses the template for a nonempty PORTLESS_PREFIX and skips it when empty", () => {
      const gitdir = path.join(tmpDir, "fake.git", "worktrees", "wt");
      fs.mkdirSync(gitdir, { recursive: true });
      fs.writeFileSync(path.join(gitdir, "HEAD"), "ref: refs/heads/team-a/login\n");
      fs.writeFileSync(path.join(tmpDir, ".git"), `gitdir: ${gitdir}\n`);
      fs.writeFileSync(
        path.join(tmpDir, "portless.json"),
        JSON.stringify({
          name: "myapp",
          worktree: { hostnameTemplate: "tenant.{worktree}-{name}" },
        })
      );

      const labelled = run(["get", "myapp"], {
        cwd: tmpDir,
        env: { ...getEnv(), PORTLESS_PREFIX: "hotfix" },
      });
      expect(labelled.stdout.trim()).toMatch(/^https?:\/\/tenant\.hotfix-myapp\.localhost(:\d+)?$/);

      const unlabelled = run(["get", "myapp"], {
        cwd: tmpDir,
        env: { ...getEnv(), PORTLESS_PREFIX: "" },
      });
      expect(unlabelled.stdout.trim()).toMatch(/^https?:\/\/myapp\.localhost(:\d+)?$/);
    });

    it("inherits workspace root worktree options in a package", () => {
      const root = path.join(tmpDir, "mono");
      const leaf = path.join(root, "packages", "web");
      fs.mkdirSync(leaf, { recursive: true });
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({ name: "mono", private: true, workspaces: ["packages/*"] })
      );
      fs.writeFileSync(
        path.join(root, "portless.json"),
        JSON.stringify({
          worktree: { prefix: "branch" },
          apps: {
            "packages/web": { worktree: { hostnameTemplate: "tenant.{worktree}-{name}" } },
          },
        })
      );
      fs.writeFileSync(path.join(leaf, "package.json"), JSON.stringify({ name: "web" }));

      const gitdir = path.join(root, "fake.git", "worktrees", "wt");
      fs.mkdirSync(gitdir, { recursive: true });
      fs.writeFileSync(path.join(gitdir, "HEAD"), "ref: refs/heads/team-a/login\n");
      fs.writeFileSync(path.join(root, ".git"), `gitdir: ${gitdir}\n`);

      const rootOnly = run(["get", "web"], { cwd: leaf, env: getEnv() });
      expect(rootOnly.status).toBe(0);
      expect(rootOnly.stdout.trim()).toMatch(
        /^https?:\/\/tenant\.team-a-login-web\.localhost(:\d+)?$/
      );

      fs.writeFileSync(
        path.join(leaf, "portless.json"),
        JSON.stringify({ worktree: { prefix: "last-segment" } })
      );
      const localOverride = run(["get", "web"], { cwd: leaf, env: getEnv() });
      expect(localOverride.status).toBe(0);
      expect(localOverride.stdout.trim()).toMatch(
        /^https?:\/\/tenant\.login-web\.localhost(:\d+)?$/
      );
    });

    it("exits 1 for invalid hostname", () => {
      const { status, stderr } = run(["get", "my@app"]);
      expect(status).toBe(1);
      expect(stderr).toContain("Invalid hostname");
    });

    it.each([
      {
        scenario: "workspace root config",
        file: "root",
        cwd: "leaf",
        flags: [] as string[],
        status: 1,
      },
      { scenario: "package config", file: "leaf", cwd: "leaf", flags: [], status: 1 },
      {
        scenario: "package config with --no-worktree",
        file: "leaf",
        cwd: "leaf",
        flags: ["--no-worktree"],
        status: 0,
      },
    ])("handles malformed $scenario", ({ file, cwd, flags, status }) => {
      const root = path.join(tmpDir, "mono");
      const leaf = path.join(root, "packages", "web");
      fs.mkdirSync(leaf, { recursive: true });
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({ name: "mono", private: true, workspaces: ["packages/*"] })
      );
      fs.writeFileSync(path.join(leaf, "package.json"), JSON.stringify({ name: "web" }));
      fs.writeFileSync(path.join(file === "root" ? root : leaf, "portless.json"), "{ invalid");

      const result = run(["get", ...flags, "web"], {
        cwd: cwd === "root" ? root : leaf,
        env: getEnv(),
      });
      expect(result.status).toBe(status);
      if (status === 0) {
        expect(result.stdout).toContain("web.localhost");
      } else {
        expect(result.stderr).toContain("Invalid JSON");
      }
    });

    it("requires an active route with --running", () => {
      const options = { cwd: tmpDir, env: { ...getEnv(), PORTLESS_PREFIX: "" } };
      const routePath = path.join(tmpDir, "routes.json");
      const originDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-get-origin-"));
      try {
        fs.writeFileSync(
          routePath,
          JSON.stringify([
            {
              hostname: "backend.localhost",
              port: 4321,
              pid: process.pid,
              cwd: originDir,
              worktreeRoot: originDir,
              branch: "team-a/login",
            },
          ])
        );

        const plain = run(["get", "backend", "--running"], options);
        expect(plain.status, plain.stderr).toBe(0);
        expect(plain.stdout.trim()).toMatch(/^https?:\/\/backend\.localhost(:\d+)?$/);

        const active = run(["get", "backend", "--running", "--json"], options);
        expect(active.status, active.stderr).toBe(0);
        expect(JSON.parse(active.stdout)).toEqual({
          name: "backend",
          hostname: "backend.localhost",
          url: plain.stdout.trim(),
          port: 4321,
          cwd: originDir,
          worktreeRoot: originDir,
          branch: "team-a/login",
        });

        fs.rmSync(originDir, { recursive: true, force: true });
        const gone = run(["get", "backend", "--running", "--json"], options);
        expect(gone.status, gone.stderr).toBe(0);
        expect(JSON.parse(gone.stdout)).toEqual({
          name: "backend",
          hostname: "backend.localhost",
          url: plain.stdout.trim(),
          port: 4321,
          cwd: originDir,
          worktreeRoot: originDir,
          branch: "team-a/login",
          state: "live-missing-dir",
        });
      } finally {
        fs.rmSync(originDir, { recursive: true, force: true });
      }
    });

    it("exits 1 with empty stdout when --running finds no active route", () => {
      const options = { cwd: tmpDir, env: { ...getEnv(), PORTLESS_PREFIX: "" } };
      const routePath = path.join(tmpDir, "routes.json");

      const missing = run(["get", "backend", "--running"], options);
      expect(missing.status).toBe(1);
      expect(missing.stdout).toBe("");
      expect(missing.stderr).toContain("No active route for backend.localhost");

      fs.writeFileSync(
        routePath,
        JSON.stringify([{ hostname: "backend.localhost", port: 4321, pid: 2147483647 }])
      );
      const dead = run(["get", "backend", "--running"], options);
      expect(dead.status).toBe(1);
      expect(dead.stdout).toBe("");
      expect(dead.stderr).toContain("No active route for backend.localhost");

      const composed = run(["get", "backend"], options);
      expect(composed.status, composed.stderr).toBe(0);
      expect(composed.stdout.trim()).toMatch(/^https?:\/\/backend\.localhost(:\d+)?$/);
    });

    it("exits 3 and names the routes file when --running cannot read routes.json", () => {
      const options = { cwd: tmpDir, env: { ...getEnv(), PORTLESS_PREFIX: "" } };
      const routePath = path.join(tmpDir, "routes.json");
      fs.writeFileSync(routePath, "not json");

      const corrupt = run(["get", "backend", "--running"], options);
      expect(corrupt.status).toBe(3);
      expect(corrupt.stdout).toBe("");
      expect(corrupt.stderr).toContain(routePath);
      expect(corrupt.stderr).not.toContain("No active route");
      expect(fs.readFileSync(routePath, "utf-8")).toBe("not json");

      const corruptJson = run(["get", "backend", "--running", "--json"], options);
      expect(corruptJson.status).toBe(3);
      expect(corruptJson.stdout).toBe("");

      fs.writeFileSync(routePath, "[]");
      fs.writeFileSync(path.join(tmpDir, "portless.json"), "{ invalid");
      const badConfig = run(["get", "backend", "--running"], options);
      expect(badConfig.status).toBe(3);
      expect(badConfig.stdout).toBe("");
      expect(badConfig.stderr).toContain("Invalid JSON");
      fs.rmSync(path.join(tmpDir, "portless.json"));

      if (process.platform !== "win32") {
        fs.chmodSync(tmpDir, 0o777);
        try {
          const untrusted = run(["get", "backend", "--running"], options);
          expect(untrusted.status).toBe(3);
          expect(untrusted.stdout).toBe("");
          expect(untrusted.stderr).toContain("Cannot use state directory");
          expect(untrusted.stderr).toContain(tmpDir);
        } finally {
          fs.chmodSync(tmpDir, 0o755);
        }
      }

      const missing = run(["get", "backend", "--running"], {
        cwd: tmpDir,
        env: { PORTLESS_STATE_DIR: path.join(tmpDir, "missing-state"), PORTLESS_PREFIX: "" },
      });
      expect(missing.status).toBe(1);
      expect(missing.stdout).toBe("");
      expect(missing.stderr).toContain("No active route for backend.localhost");
    });

    it.skipIf(!hasGit())(
      "keeps the linked worktree directory label across a branch switch and detached HEAD",
      () => {
        const repo = path.join(tmpDir, "main");
        const linked = path.join(tmpDir, "wt-lane");
        fs.mkdirSync(repo, { recursive: true });
        runGit(repo, ["init", "-b", "main"]);
        fs.writeFileSync(
          path.join(repo, "portless.json"),
          JSON.stringify({ worktree: { prefix: "directory" } })
        );
        runGit(repo, ["add", "portless.json"]);
        runGit(repo, ["commit", "-m", "init"]);
        runGit(repo, ["worktree", "add", "-b", "feature-a", linked]);

        const hostnameIn = (cwd: string) => {
          const result = run(["get", "app", "--json"], { cwd, env: getEnv() });
          expect(result.status, result.stderr).toBe(0);
          return (JSON.parse(result.stdout) as { hostname: string }).hostname;
        };

        expect(hostnameIn(linked)).toBe("wt-lane.app.localhost");
        runGit(linked, ["checkout", "-b", "feature-b"]);
        expect(hostnameIn(linked)).toBe("wt-lane.app.localhost");
        runGit(linked, ["checkout", "--detach"]);
        expect(hostnameIn(linked)).toBe("wt-lane.app.localhost");
        expect(hostnameIn(repo)).toBe("app.localhost");
      },
      30_000
    );
  });

  describe("--name flag", () => {
    it("treats reserved word as app name with PORTLESS=0", () => {
      const { status, stdout } = run(["--name", "run", "echo", "ok"], {
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(0);
      expect(stdout.trim()).toBe("ok");
    });

    it("passes --force through with --name (PORTLESS=0)", () => {
      const { status, stdout } = run(["--name", "alias", "--force", "echo", "ok"], {
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(0);
      expect(stdout.trim()).toBe("ok");
    });

    it("exits 2 when --name has no value", () => {
      const { status, stderr } = run(["--name"]);
      expect(status).toBe(2);
      expect(stderr).toContain("--name requires");
    });

    it("exits 2 when --name has name but no command", () => {
      const { status, stderr } = run(["--name", "myapp"]);
      expect(status).toBe(2);
      expect(stderr).toContain("No command provided");
    });
  });

  describe("run --name flag", () => {
    it("shows --name in run help", () => {
      const { status, stdout } = run(["run", "--help"]);
      expect(status).toBe(0);
      expect(stdout).toContain("--name");
    });

    it("strips --name and passes command through (PORTLESS=0)", () => {
      const { status, stdout } = run(["run", "--name", "custom", "echo", "ok"], {
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(0);
      expect(stdout.trim()).toBe("ok");
    });

    it("exits 2 when --name has no value", () => {
      const { status, stderr } = run(["run", "--name"]);
      expect(status).toBe(2);
      expect(stderr).toContain("--name requires");
    });

    it("exits 2 when --name value looks like a flag", () => {
      const { status, stderr } = run(["run", "--name", "--force", "echo", "ok"]);
      expect(status).toBe(2);
      expect(stderr).toContain("--name requires");
    });

    it("combines --name with --force (PORTLESS=0)", () => {
      const { status, stdout } = run(["run", "--name", "foo", "--force", "echo", "ok"], {
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(0);
      expect(stdout.trim()).toBe("ok");
    });

    it("does not consume --name after -- separator (PORTLESS=0)", () => {
      const { status, stdout } = run(["run", "--", "echo", "--name", "foo"], {
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(0);
      expect(stdout.trim()).toBe("--name foo");
    });
  });

  describe("proxy start/stop lifecycle", () => {
    let tmpDir: string;
    let testPort: number;

    const proxyEnv = () => ({
      PORTLESS_PORT: String(testPort),
      PORTLESS_HTTPS: "0",
      PORTLESS_STATE_DIR: tmpDir,
    });

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-lifecycle-"));
      testPort = await getFreePort();
    });

    afterEach(() => {
      // Ensure proxy is stopped even if a test fails
      run(["proxy", "stop"], { env: proxyEnv() });
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it.skipIf(process.platform === "win32")(
      "refuses to read a symlinked proxy PID when stopping",
      () => {
        const target = path.join(tmpDir, "private-data");
        fs.writeFileSync(target, "sensitive value");
        fs.symlinkSync(target, path.join(tmpDir, "proxy.pid"));
        const stop = run(["proxy", "stop"], { cwd: tmpDir, env: proxyEnv() });
        expect(stop.status).toBe(1);
        expect(stop.stderr).toContain("Refusing symlinked file");
        expect(stop.stderr).not.toContain("sensitive value");
        expect(fs.readFileSync(target, "utf-8")).toBe("sensitive value");
      }
    );

    it("starts the proxy and stops it cleanly", () => {
      const start = run(["proxy", "start"], { env: proxyEnv() });
      expect(start.status).toBe(0);
      expect(start.stdout).toContain(`proxy started on port ${testPort}`);

      const stop = run(["proxy", "stop"], { env: proxyEnv() });
      expect(stop.status).toBe(0);
      expect(stop.stdout).toContain("Proxy stopped");
    });

    it("binds loopback and remembers the mode with --unprivileged", async () => {
      const start = run(["proxy", "start", "--unprivileged"], { env: proxyEnv() });
      expect(start.status).toBe(0);
      await waitForHttpHeader(testPort, "X-Portless", "1");

      expect(new ProxyState(tmpDir).read().unprivileged).toBe(true);
      const log = fs.readFileSync(path.join(tmpDir, "proxy.log"), "utf-8");
      expect(log).toContain(`listening on 127.0.0.1:${testPort}`);
      expect(log).toContain("(unprivileged)");
      expect(log).not.toContain("loopback peers only");

      const json = JSON.parse(run(["proxy", "status", "--json"], { env: proxyEnv() }).stdout);
      expect(json.unprivileged).toBe(true);
      expect(json.bind).toBe("loopback");
      expect(run(["proxy", "status"], { env: proxyEnv() }).stdout).toContain("Bind: loopback");

      const stop = run(["proxy", "stop"], { env: proxyEnv() });
      expect(stop.status).toBe(0);
      // Like the TLS and LAN markers, the mode survives a stop so the next
      // auto-start reuses it.
      expect(new ProxyState(tmpDir).read().unprivileged).toBe(true);
    });

    it("preserves unprivileged HTTPS across restart and honors explicit HTTP", async () => {
      const env = { ...proxyEnv(), PORTLESS_HTTPS: undefined };
      const start = run(["proxy", "start", "--unprivileged", "--https"], { env });
      expect(start.status, start.stdout + start.stderr).toBe(0);
      await waitForHttpHeader(testPort, "X-Portless", "1");
      const stop = run(["proxy", "stop"], { env });
      expect(stop.status, stop.stdout + stop.stderr).toBe(0);
      expect(new ProxyState(tmpDir).read().tls).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, "proxy.start"))).toBe(false);

      const restart = run(["proxy", "start"], { env });
      expect(restart.status, restart.stdout + restart.stderr).toBe(0);
      await waitForHttpHeader(testPort, "X-Portless", "1");
      const header = await new Promise<string | string[] | undefined>((resolve, reject) => {
        const req = https.get(
          { hostname: "127.0.0.1", port: testPort, rejectUnauthorized: false, timeout: 2000 },
          (res) => {
            res.resume();
            resolve(res.headers["x-portless"]);
          }
        );
        req.on("error", reject);
        req.on("timeout", () => req.destroy(new Error("HTTPS request timed out")));
      });
      expect(header).toBe("1");
      expect(run(["proxy", "stop"], { env }).status).toBe(0);

      const plain = run(["proxy", "start", "--no-tls"], { env });
      expect(plain.status, plain.stdout + plain.stderr).toBe(0);
      await waitForHttpHeader(testPort, "X-Portless", "1");
      expect(new ProxyState(tmpDir).read().tls).toBe(false);
    }, 30_000);

    it("refuses a second proxy on another port in the same state directory", async () => {
      const start = run(["proxy", "start"], { env: proxyEnv() });
      expect(start.status, start.stdout + start.stderr).toBe(0);
      const pid = fs.readFileSync(path.join(tmpDir, "proxy.pid"), "utf-8");
      const otherPort = await getFreePort();
      const second = run(["proxy", "start", "-p", String(otherPort)], { env: proxyEnv() });
      expect(second.status).toBe(1);
      expect(second.stderr).toContain(`A proxy is already running on port ${testPort}`);
      expect(fs.readFileSync(path.join(tmpDir, "proxy.pid"), "utf-8")).toBe(pid);
      expect(new ProxyState(tmpDir).read().port).toBe(testPort);
    });

    it("uses HTTP for an explicit unprivileged restart after remembered HTTPS", async () => {
      const env = {
        ...proxyEnv(),
        PORTLESS_HTTPS: undefined,
        PORTLESS_UNPRIVILEGED: undefined,
      };
      const start = run(["proxy", "start", "--unprivileged", "--https"], { cwd: tmpDir, env });
      expect(start.status, start.stdout + start.stderr).toBe(0);
      await waitForHttpHeader(testPort, "X-Portless", "1");
      expect(run(["proxy", "stop"], { cwd: tmpDir, env }).status).toBe(0);

      const bare = run(["proxy", "start"], { cwd: tmpDir, env });
      expect(bare.status, bare.stdout + bare.stderr).toBe(0);
      await waitForHttpHeader(testPort, "X-Portless", "1");
      expect(new ProxyState(tmpDir).read().tls).toBe(true);
      expect(run(["proxy", "stop"], { cwd: tmpDir, env }).status).toBe(0);

      const explicit = run(["proxy", "start", "--unprivileged"], { cwd: tmpDir, env });
      expect(explicit.status, explicit.stdout + explicit.stderr).toBe(0);
      await waitForHttpHeader(testPort, "X-Portless", "1");
      expect(new ProxyState(tmpDir).read().tls).toBe(false);
      const acceptsHttps = await new Promise<boolean>((resolve) => {
        const req = https.get(
          { hostname: "127.0.0.1", port: testPort, rejectUnauthorized: false },
          (res) => {
            res.resume();
            resolve(true);
          }
        );
        req.on("error", () => resolve(false));
        req.setTimeout(2000, () => req.destroy());
      });
      expect(acceptsHttps).toBe(false);
    }, 30_000);

    it("uses HTTP for an explicit unprivileged auto-start with stale HTTPS state", () => {
      fs.writeFileSync(path.join(tmpDir, "proxy.tls"), "1");
      fs.writeFileSync(path.join(tmpDir, "proxy.unprivileged"), "1");
      fs.writeFileSync(path.join(tmpDir, "proxy.port"), String(testPort));
      const env = {
        ...proxyEnv(),
        PORTLESS_HTTPS: undefined,
        PORTLESS_UNPRIVILEGED: "1",
        PORTLESS_SYNC_HOSTS: "0",
      };
      const app = run(
        ["run", "--name", "myapp", process.execPath, "-e", "console.log('APP_STARTED')"],
        { cwd: tmpDir, env }
      );
      expect(app.status, app.stdout + app.stderr).toBe(0);
      expect(app.stdout).toContain("APP_STARTED");
      expect(new ProxyState(tmpDir).read().tls).toBe(false);
    });

    it.each([
      ["elevated", false],
      ["unprivileged", true],
    ])(
      "keeps saved plain HTTP on crash recovery with PORTLESS_UNPRIVILEGED=0 (%s)",
      (_label, hadUnprivileged) => {
        fs.writeFileSync(path.join(tmpDir, "proxy.port"), String(testPort));
        if (hadUnprivileged) {
          fs.writeFileSync(path.join(tmpDir, "proxy.unprivileged"), "1");
        }
        const env = {
          PORTLESS_STATE_DIR: tmpDir,
          PORTLESS_PORT: undefined,
          PORTLESS_HTTPS: undefined,
          PORTLESS_UNPRIVILEGED: "0",
          PORTLESS_SYNC_HOSTS: "0",
        };
        const app = run(
          ["run", "--name", "myapp", process.execPath, "-e", "console.log('APP_STARTED')"],
          { cwd: tmpDir, env }
        );
        expect(app.status, app.stdout + app.stderr).toBe(0);
        expect(app.stdout).toContain("APP_STARTED");
        expect(app.stderr).toContain(`http://myapp.localhost:${testPort}`);
        expect(new ProxyState(tmpDir).read()).toMatchObject({
          tls: false,
          unprivileged: false,
          port: testPort,
        });
      }
    );

    it.runIf(process.platform === "darwin")(
      "auto-starts an unprivileged HTTPS proxy without trusting its CA",
      async () => {
        const bin = path.join(tmpDir, "bin");
        const log = path.join(tmpDir, "trust-commands.log");
        fs.mkdirSync(bin);
        for (const command of ["security", "sudo"]) {
          fs.writeFileSync(
            path.join(bin, command),
            `#!/bin/sh\nprintf '${command} %s\\n' "$*" >> "$PORTLESS_TEST_TRUST_LOG"\nexit 1\n`,
            { mode: 0o755 }
          );
        }
        const env = {
          ...proxyEnv(),
          PORTLESS_HTTPS: undefined,
          PORTLESS_UNPRIVILEGED: undefined,
          PORTLESS_SYNC_HOSTS: "0",
          PORTLESS_TEST_TRUST_LOG: log,
          PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
        };
        const start = run(["proxy", "start", "--unprivileged", "--https"], { cwd: tmpDir, env });
        expect(start.status, start.stdout + start.stderr).toBe(0);
        expect(run(["proxy", "stop"], { cwd: tmpDir, env }).status).toBe(0);
        expect(fs.existsSync(path.join(tmpDir, "proxy.pid"))).toBe(false);
        expect(fs.readFileSync(log, "utf-8")).toContain("security verify-cert");
        expect(fs.existsSync(path.join(tmpDir, "ca.trusted"))).toBe(false);
        fs.writeFileSync(log, "");

        const app = run(
          ["run", "--name", "myapp", process.execPath, "-e", "console.log('APP_STARTED')"],
          {
            cwd: tmpDir,
            env,
          }
        );
        expect(app.status, app.stdout + app.stderr).toBe(0);
        expect(app.stderr).toContain("Starting proxy");
        expect(app.stdout).toContain("APP_STARTED");
        expect(new ProxyState(tmpDir).read()).toMatchObject({ unprivileged: true, tls: true });
        const commands = fs.readFileSync(log, "utf-8");
        expect(commands).not.toContain("security add-trusted-cert");
        expect(commands).not.toContain("sudo ");
        expect(fs.existsSync(path.join(tmpDir, "ca.trusted"))).toBe(false);
      },
      30_000
    );

    it("reads unprivileged mode from PORTLESS_UNPRIVILEGED", async () => {
      const start = run(["proxy", "start"], {
        env: { ...proxyEnv(), PORTLESS_UNPRIVILEGED: "1" },
      });
      expect(start.status).toBe(0);
      await waitForHttpHeader(testPort, "X-Portless", "1");
      expect(new ProxyState(tmpDir).read().unprivileged).toBe(true);
    });

    it("serves plain HTTP in unprivileged mode unless HTTPS is explicit", async () => {
      const start = run(["proxy", "start", "--unprivileged"], {
        env: { ...proxyEnv(), PORTLESS_HTTPS: undefined },
      });
      expect(start.status).toBe(0);
      await waitForHttpHeader(testPort, "X-Portless", "1");
      expect(new ProxyState(tmpDir).read().tls).toBe(false);
      expect(fs.readFileSync(path.join(tmpDir, "proxy.log"), "utf-8")).toContain(
        `HTTP proxy listening on 127.0.0.1:${testPort}`
      );
    });

    it("keeps HTTPS in unprivileged mode when asked, without touching the trust store", async () => {
      const start = run(["proxy", "start", "--unprivileged", "--https"], {
        env: { ...proxyEnv(), PORTLESS_HTTPS: undefined },
      });
      expect(start.status).toBe(0);
      await waitForHttpHeader(testPort, "X-Portless", "1");
      expect(new ProxyState(tmpDir).read().tls).toBe(true);
      expect(start.stdout + start.stderr).not.toContain("Adding CA to system trust store");
    }, 30_000);

    it.each(["daemon", "foreground"])(
      "serves HTTPS with --https even when PORTLESS_HTTPS=0 (%s)",
      async (mode) => {
        const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-home-"));
        let child: ReturnType<typeof spawn> | undefined;
        try {
          const env = {
            ...proxyEnv(),
            HOME: homeDir,
            USERPROFILE: homeDir,
          };
          const args = ["proxy", "start", "--https", "--skip-trust", "-p", String(testPort)];
          if (mode === "foreground") {
            child = spawn(process.execPath, [CLI_PATH, ...args, "--foreground"], {
              env: {
                ...process.env,
                ...env,
                NO_COLOR: "1",
                PNPM_SCRIPT_SRC_DIR: undefined,
                npm_command: undefined,
              },
              stdio: "ignore",
            });
          } else {
            const start = run(args, { env });
            expect(start.status, start.stdout + start.stderr).toBe(0);
          }
          await waitForHttpHeader(testPort, "X-Portless", "1");

          const header = await new Promise<string | string[] | undefined>((resolve, reject) => {
            const req = https.get(
              {
                hostname: "127.0.0.1",
                port: testPort,
                rejectUnauthorized: false,
                timeout: 2000,
              },
              (res) => {
                res.resume();
                resolve(res.headers["x-portless"]);
              }
            );
            req.on("error", reject);
            req.on("timeout", () => req.destroy(new Error("HTTPS request timed out")));
          });
          expect(header).toBe("1");
        } finally {
          if (child) await stopChild(child);
          run(["proxy", "stop"], { env: proxyEnv() });
          fs.rmSync(homeDir, { recursive: true, force: true });
        }
      },
      30_000
    );

    it("never writes the hosts file in unprivileged mode", async () => {
      const start = run(["proxy", "start", "--unprivileged"], { env: proxyEnv() });
      expect(start.status).toBe(0);
      await waitForHttpHeader(testPort, "X-Portless", "1");

      // A new route is what makes the daemon sync the hosts file. The alias
      // command waits for the daemon's answer to its sync request, and the
      // daemon logs any write failure before answering, so no wait is needed.
      const alias = run(["alias", "hostsless", "4567"], { env: proxyEnv() });
      expect(alias.status).toBe(0);

      const log = fs.readFileSync(path.join(tmpDir, "proxy.log"), "utf-8");
      expect(log).not.toContain("Could not write");
    });

    it("refuses PORTLESS_SYNC_HOSTS=1 together with --unprivileged", () => {
      const start = run(["proxy", "start", "--unprivileged"], {
        env: { ...proxyEnv(), PORTLESS_SYNC_HOSTS: "1" },
      });
      expect(start.status).toBe(1);
      expect(start.stderr).toContain("cannot be combined with unprivileged mode");
      expect(start.stderr).toContain("portless hosts sync");
    });

    it("says up front that a custom TLD needs hosts entries in unprivileged mode", async () => {
      const start = run(["proxy", "start", "--unprivileged", "--tld", "test"], {
        env: proxyEnv(),
      });
      expect(start.status).toBe(0);
      expect(start.stdout + start.stderr).toContain("Hosts sync is disabled");
      expect(start.stdout + start.stderr).toContain("portless hosts sync");
      await waitForHttpHeader(testPort, "X-Portless", "1");
    });

    it("keeps binding loopback only without the flag", async () => {
      const start = run(["proxy", "start"], { env: proxyEnv() });
      expect(start.status).toBe(0);
      await waitForHttpHeader(testPort, "X-Portless", "1");
      const log = fs.readFileSync(path.join(tmpDir, "proxy.log"), "utf-8");
      expect(log).toContain(`listening on 127.0.0.1:${testPort}`);
      expect(log).not.toContain("unprivileged");
      expect(new ProxyState(tmpDir).read().unprivileged).toBe(false);
    });

    it("accepts connections on IPv6 loopback when available", async (ctx) => {
      const ipv6Probe = http.createServer();
      const ipv6Available = await new Promise<boolean>((resolve, reject) => {
        ipv6Probe.once("error", (err: NodeJS.ErrnoException) => {
          if (err.code === "EAFNOSUPPORT" || err.code === "EADDRNOTAVAIL") {
            resolve(false);
          } else {
            reject(err);
          }
        });
        ipv6Probe.listen(0, "::1", () => resolve(true));
      });
      if (!ipv6Available) return ctx.skip();
      await new Promise<void>((resolve) => ipv6Probe.close(() => resolve()));

      const start = run(["proxy", "start"], { env: proxyEnv() });
      expect(start.status).toBe(0);
      await waitForHttpHeader(testPort, "X-Portless", "1", "::1");
    });

    it("reports not running when stopped twice", () => {
      const start = run(["proxy", "start"], { env: proxyEnv() });
      expect(start.status).toBe(0);

      const stop1 = run(["proxy", "stop"], { env: proxyEnv() });
      expect(stop1.status).toBe(0);

      const stop2 = run(["proxy", "stop"], { env: proxyEnv() });
      expect(stop2.stdout).toContain("not running");
    });

    it("detects an already-running proxy on start", () => {
      const start1 = run(["proxy", "start"], { env: proxyEnv() });
      expect(start1.status).toBe(0);

      const start2 = run(["proxy", "start"], { env: proxyEnv() });
      expect(start2.stdout).toContain("already running");
    });

    it("stops proxy using explicit -p flag instead of env var", () => {
      const start = run(["proxy", "start"], { env: proxyEnv() });
      expect(start.status).toBe(0);

      // Stop without PORTLESS_PORT, using -p instead
      const stop = run(["proxy", "stop", "-p", String(testPort)], {
        env: { PORTLESS_HTTPS: "0", PORTLESS_STATE_DIR: tmpDir },
      });
      expect(stop.status).toBe(0);
      expect(stop.stdout).toContain("Proxy stopped");
    });
  });

  describe("proxy idle exit", () => {
    let tmpDir: string;
    let testPort: number;
    const children: Array<ReturnType<typeof spawn>> = [];

    const baseEnv = (extra: Record<string, string | undefined> = {}) => {
      const env: Record<string, string | undefined> = {
        ...process.env,
        NO_COLOR: "1",
        PORTLESS_STATE_DIR: tmpDir,
        PORTLESS_HTTPS: "0",
        PORTLESS_SYNC_HOSTS: "0",
        PORTLESS_IDLE_EXIT: undefined,
        PORTLESS_IDLE_EXIT_AFTER: undefined,
        ...extra,
      };
      delete env.PORTLESS_PREFIX;
      delete env.PNPM_SCRIPT_SRC_DIR;
      if (env.npm_command === "exec") delete env.npm_command;
      return env;
    };

    const idleEnv = () =>
      baseEnv({
        PORTLESS_PORT: String(testPort),
        PORTLESS_IDLE_EXIT: "1",
        PORTLESS_IDLE_EXIT_AFTER: "1",
      });

    const spawnRun = (args: string[], env: Record<string, string | undefined>) => {
      const child = spawn(process.execPath, [CLI_PATH, ...args], {
        cwd: tmpDir,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.push(child);
      const output: string[] = [];
      child.stdout?.on("data", (chunk) => output.push(String(chunk)));
      child.stderr?.on("data", (chunk) => output.push(String(chunk)));
      return { child, output: () => output.join("") };
    };

    const runningAppCode = (pidPath: string) =>
      [
        `require("node:fs").writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));`,
        'process.on("SIGTERM", () => process.exit(0));',
        "setInterval(() => {}, 1000);",
      ].join(" ");

    const startApp = (name: string, env: Record<string, string | undefined>) => {
      const pidPath = path.join(tmpDir, `${name}.app-pid`);
      const spawned = spawnRun([name, process.execPath, "-e", runningAppCode(pidPath)], env);
      return { child: spawned.child, pidPath, output: spawned.output };
    };

    const readPid = async (pidPath: string): Promise<number> => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (fs.existsSync(pidPath)) return Number(fs.readFileSync(pidPath, "utf-8"));
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(`Timed out waiting for ${pidPath}`);
    };

    const proxyAnswers = (port: number): Promise<boolean> =>
      new Promise((resolve) => {
        const req = http.request(
          { hostname: "127.0.0.1", port, method: "HEAD", timeout: 200 },
          (res) => {
            res.resume();
            resolve(res.headers["x-portless"] === "1");
          }
        );
        req.on("error", () => resolve(false));
        req.on("timeout", () => {
          req.destroy();
          resolve(false);
        });
        req.end();
      });

    const waitForProxyStop = async (port: number): Promise<void> => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (!(await proxyAnswers(port))) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(`Proxy on port ${port} kept running`);
    };

    const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-idle-exit-"));
      testPort = await getFreePort();
    });

    afterEach(async () => {
      for (const child of children) await stopChild(child);
      children.length = 0;
      run(["proxy", "stop", "-p", String(testPort)], { env: baseEnv() });
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it.each(["SIGTERM", "SIGKILL"])(
      "stops the proxy and frees its port after the last app exits by %s",
      async (signal) => {
        const app = startApp(`terms${signal.toLowerCase()}`, idleEnv());
        const appPid = await readPid(app.pidPath);
        await waitForHttpHeader(testPort, "X-Portless", "1");
        process.kill(appPid, signal as NodeJS.Signals);

        await waitForProxyStop(testPort);

        expect(fs.existsSync(path.join(tmpDir, "proxy.pid"))).toBe(false);
        const free = net.createServer();
        await new Promise<void>((resolve) => free.listen(testPort, "127.0.0.1", resolve));
        await new Promise<void>((resolve) => free.close(() => resolve()));
      },
      20_000
    );

    it("stays up while a second app runs and stops after the last one exits", async () => {
      const first = startApp("firstapp", idleEnv());
      const firstPid = await readPid(first.pidPath);
      const second = startApp("secondapp", idleEnv());
      const secondPid = await readPid(second.pidPath);

      process.kill(firstPid, "SIGTERM");
      await delay(2000);
      expect(await proxyAnswers(testPort)).toBe(true);

      process.kill(secondPid, "SIGTERM");
      await waitForProxyStop(testPort);
    }, 30_000);

    it("keeps the proxy up for a static alias and stops after the alias is removed", async () => {
      const app = startApp("aliasapp", idleEnv());
      const appPid = await readPid(app.pidPath);
      const alias = run(["alias", "kept-alias", String(await getFreePort())], { env: baseEnv() });
      expect(alias.status, alias.stdout + alias.stderr).toBe(0);

      process.kill(appPid, "SIGTERM");
      await delay(2000);
      expect(await proxyAnswers(testPort)).toBe(true);

      const remove = run(["alias", "--remove", "kept-alias"], { env: baseEnv() });
      expect(remove.status, remove.stdout + remove.stderr).toBe(0);
      await waitForProxyStop(testPort);
      expect(fs.existsSync(path.join(tmpDir, "proxy.pid"))).toBe(false);
    }, 30_000);

    it("logs an unreadable routes file warning only once across idle countdowns", async () => {
      const app = startApp("corruptapp", idleEnv());
      const appPid = await readPid(app.pidPath);
      fs.writeFileSync(path.join(tmpDir, "routes.json"), "{corrupt");

      process.kill(appPid, "SIGTERM");
      await delay(3500);
      expect(await proxyAnswers(testPort)).toBe(true);
      const log = fs.readFileSync(path.join(tmpDir, "proxy.log"), "utf-8");
      expect(log.match(/Could not read routes for idle exit/g)?.length).toBe(1);

      fs.writeFileSync(path.join(tmpDir, "routes.json"), "[]");
      await waitForProxyStop(testPort);
    }, 30_000);

    it("remembers idle exit with the rest of the settings across the next auto-start", async () => {
      const started = run(
        [
          "proxy",
          "start",
          "-p",
          String(testPort),
          "--no-tls",
          "--tld",
          "test",
          "--idle-exit",
          "--idle-exit-after",
          "1",
        ],
        { env: baseEnv() }
      );
      expect(started.status, started.stdout + started.stderr).toBe(0);
      await waitForHttpHeader(testPort, "X-Portless", "1");

      const bareEnv = baseEnv({
        PORTLESS_PORT: undefined,
        PORTLESS_HTTPS: undefined,
        PORTLESS_TLD: undefined,
      });
      const first = startApp("rememberone", bareEnv);
      const firstPid = await readPid(first.pidPath);
      process.kill(firstPid, "SIGTERM");
      await waitForProxyStop(testPort);

      const state = new ProxyState(tmpDir);
      expect(state.read()).toMatchObject({
        port: null,
        idlePort: testPort,
        idleExit: 1,
        tlds: ["test"],
      });
      expect(state.readLifecycle()).toMatchObject({ state: "dormant", port: testPort });
      const doctor = run(["doctor", "--json"], { env: bareEnv });
      expect(doctor.status, doctor.stdout + doctor.stderr).toBe(0);
      expect(JSON.parse(doctor.stdout)).toMatchObject({
        proxyTarget: `http://127.0.0.1:${testPort}`,
        mode: "HTTP, .test",
      });

      const second = startApp("remembertwo", bareEnv);
      const secondPid = await readPid(second.pidPath);
      expect(second.output()).toContain("Starting proxy");
      expect(second.output()).toContain(`:${testPort}`);
      const log = fs.readFileSync(path.join(tmpDir, "proxy.log"), "utf-8");
      expect(log).toContain(`HTTP proxy listening on 127.0.0.1:${testPort}`);
      expect(log).toContain("(TLDs: .test)");

      process.kill(secondPid, "SIGTERM");
      await waitForProxyStop(testPort);
    }, 30_000);

    it("restores a custom cert after idle exit without creating or trusting a managed CA", async () => {
      const certDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-custom-cert-"));
      try {
        const { certPath, keyPath } = ensureCerts(certDir);
        const httpsEnv = baseEnv({
          PORTLESS_PORT: undefined,
          PORTLESS_HTTPS: undefined,
        });
        const started = run(
          [
            "proxy",
            "start",
            "-p",
            String(testPort),
            "--cert",
            certPath,
            "--key",
            keyPath,
            "--no-http-redirect",
            "--idle-exit",
            "--idle-exit-after",
            "1",
          ],
          { env: httpsEnv }
        );
        expect(started.status, started.stdout + started.stderr).toBe(0);
        expect(fs.existsSync(path.join(tmpDir, "ca.pem"))).toBe(false);

        const first = startApp("certone", httpsEnv);
        const firstPid = await readPid(first.pidPath);
        process.kill(firstPid, "SIGTERM");
        await waitForProxyStop(testPort);

        const second = startApp("certtwo", httpsEnv);
        const secondPid = await readPid(second.pidPath);
        expect(fs.existsSync(path.join(tmpDir, "ca.pem"))).toBe(false);
        expect(second.output()).not.toContain("Generated local CA certificate");
        expect(second.output()).not.toContain("To use the new CA");
        const status = JSON.parse(run(["proxy", "status", "--json"], { env: httpsEnv }).stdout);
        expect(status).toMatchObject({ running: true, port: testPort, tls: true, idleExit: 1 });

        process.kill(secondPid, "SIGTERM");
        await waitForProxyStop(testPort);
      } finally {
        fs.rmSync(certDir, { recursive: true, force: true });
      }
    }, 30_000);

    it("never stops a proxy another state directory started", async () => {
      const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "portless-idle-a-"));
      const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "portless-idle-b-"));
      try {
        const appA = startApp(
          "dirapp",
          baseEnv({
            PORTLESS_STATE_DIR: dirA,
            PORTLESS_PORT: String(testPort),
            PORTLESS_IDLE_EXIT: "1",
            PORTLESS_IDLE_EXIT_AFTER: "1",
          })
        );
        const appAPid = await readPid(appA.pidPath);
        await waitForHttpHeader(testPort, "X-Portless", "1");
        process.kill(appAPid, "SIGTERM");
        await waitForProxyStop(testPort);

        expect(new ProxyState(dirA).read()).toMatchObject({ port: null, idlePort: testPort });
        expect(new ProxyState(dirA).readLifecycle()).toMatchObject({
          state: "dormant",
          port: testPort,
        });

        const startB = run(["proxy", "start", "-p", String(testPort)], {
          env: baseEnv({ PORTLESS_STATE_DIR: dirB, PORTLESS_PORT: String(testPort) }),
        });
        expect(startB.status, startB.stdout + startB.stderr).toBe(0);
        await waitForHttpHeader(testPort, "X-Portless", "1");

        const statusEnv = baseEnv({ PORTLESS_STATE_DIR: dirA });
        const status = JSON.parse(run(["proxy", "status", "--json"], { env: statusEnv }).stdout);
        expect(status).toMatchObject({ running: false, occupantIsPortless: true });

        const stop = run(["proxy", "stop"], { env: statusEnv });
        expect(stop.status).toBe(0);
        expect(stop.stdout).toContain("Proxy is not running.");
        expect(await proxyAnswers(testPort)).toBe(true);
      } finally {
        run(["proxy", "stop", "-p", String(testPort)], {
          env: baseEnv({ PORTLESS_STATE_DIR: dirB }),
        });
        fs.rmSync(dirA, { recursive: true, force: true });
        fs.rmSync(dirB, { recursive: true, force: true });
      }
    }, 30_000);

    it("turns a remembered idle exit off with PORTLESS_IDLE_EXIT=0", async () => {
      fs.writeFileSync(path.join(tmpDir, "proxy.port"), String(testPort));
      fs.writeFileSync(path.join(tmpDir, "proxy.idle-exit"), "1");

      const app = startApp(
        "noidle",
        baseEnv({
          PORTLESS_PORT: undefined,
          PORTLESS_IDLE_EXIT: "0",
        })
      );
      const appPid = await readPid(app.pidPath);
      process.kill(appPid, "SIGTERM");

      await delay(2500);
      expect(await proxyAnswers(testPort)).toBe(true);
      expect(new ProxyState(tmpDir).read().idleExit).toBe(0);
    }, 20_000);

    it("ignores PORTLESS_IDLE_EXIT_AFTER when PORTLESS_IDLE_EXIT=0", async () => {
      const app = startApp(
        "idleoff",
        baseEnv({
          PORTLESS_PORT: String(testPort),
          PORTLESS_IDLE_EXIT: "0",
          PORTLESS_IDLE_EXIT_AFTER: "30",
        })
      );
      await readPid(app.pidPath);

      const status = JSON.parse(
        run(["proxy", "status", "--json"], {
          env: baseEnv({ PORTLESS_PORT: String(testPort) }),
        }).stdout
      );
      expect(status.running).toBe(true);
      expect(status.idleExit).toBeNull();
    }, 20_000);

    it("reports the idle exit setting in proxy status", () => {
      const env = baseEnv({ PORTLESS_PORT: String(testPort) });
      const idleStart = run(["proxy", "start", "--idle-exit", "--idle-exit-after", "1"], { env });
      expect(idleStart.status, idleStart.stdout + idleStart.stderr).toBe(0);

      const idleJson = JSON.parse(run(["proxy", "status", "--json"], { env }).stdout);
      expect(idleJson.idleExit).toBe(1);
      expect(run(["proxy", "status"], { env }).stdout).toContain("Idle exit: 1s");

      expect(run(["proxy", "stop", "-p", String(testPort)], { env }).status).toBe(0);

      const plainEnv = baseEnv({
        PORTLESS_PORT: String(testPort),
        PORTLESS_IDLE_EXIT: "0",
      });
      const plainStart = run(["proxy", "start"], { env: plainEnv });
      expect(plainStart.status, plainStart.stdout + plainStart.stderr).toBe(0);

      const plainJson = JSON.parse(run(["proxy", "status", "--json"], { env: plainEnv }).stdout);
      expect(plainJson.idleExit).toBeNull();
      expect(run(["proxy", "status"], { env: plainEnv }).stdout).toContain("Idle exit: off");
    }, 20_000);

    it("rejects idle exit timing without idle exit", () => {
      const result = run(["proxy", "start", "--idle-exit-after", "30"], { env: baseEnv() });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("only applies with idle exit on");
    });

    it.each([
      ["a word", "soon"],
      ["zero", "0"],
      ["a value above the safe timer range", "2147484"],
    ])("rejects %s as --idle-exit-after", (_label, value) => {
      const result = run(["proxy", "start", "--idle-exit", "--idle-exit-after", value], {
        env: baseEnv(),
      });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(`Invalid --idle-exit-after value "${value}"`);
    });

    it("says a running proxy keeps its idle exit setting until it restarts", () => {
      const env = baseEnv({ PORTLESS_PORT: String(testPort) });
      const start = run(["proxy", "start"], { env });
      expect(start.status, start.stdout + start.stderr).toBe(0);

      const again = run(["proxy", "start", "--idle-exit", "--idle-exit-after", "30"], { env });
      expect(again.status).toBe(1);
      expect(again.stderr).toContain("Proxy is already running");
      expect(again.stderr).toContain(
        "requested idle exit after 30s, but the running proxy has idle exit disabled"
      );
      expect(again.stderr).toContain(
        "portless proxy start --no-tls --idle-exit --idle-exit-after 30"
      );
    });

    it("includes PORTLESS_IDLE_EXIT=0 in restart advice when disabling idle exit on a running proxy", () => {
      const start = run(
        [
          "proxy",
          "start",
          "-p",
          String(testPort),
          "--no-tls",
          "--idle-exit",
          "--idle-exit-after",
          "30",
        ],
        { env: baseEnv() }
      );
      expect(start.status, start.stdout + start.stderr).toBe(0);

      const disable = run(["proxy", "start"], {
        env: baseEnv({ PORTLESS_IDLE_EXIT: "0" }),
      });
      expect(disable.status).toBe(1);
      expect(disable.stderr).toContain(
        "requested idle exit disabled, but the running proxy stops after 30s idle"
      );
      const expectedStart =
        process.platform === "win32"
          ? `$env:PORTLESS_IDLE_EXIT=0; portless proxy start --port ${testPort} --no-tls`
          : `PORTLESS_IDLE_EXIT=0 portless proxy start --port ${testPort} --no-tls`;
      expect(disable.stderr).toContain(expectedStart);

      const stopped = run(["proxy", "stop", "-p", String(testPort)], { env: baseEnv() });
      expect(stopped.status, stopped.stdout + stopped.stderr).toBe(0);
      const restarted = run(["proxy", "start", "--port", String(testPort), "--no-tls"], {
        env: baseEnv({ PORTLESS_IDLE_EXIT: "0" }),
      });
      expect(restarted.status, restarted.stdout + restarted.stderr).toBe(0);
      const status = JSON.parse(run(["proxy", "status", "--json"], { env: baseEnv() }).stdout);
      expect(status).toMatchObject({ running: true, port: testPort, idleExit: null });
    });

    it.each<[string, string[], Record<string, string>]>([
      ["--idle-exit", ["--idle-exit"], {}],
      ["--idle-exit-after", ["--idle-exit-after", "30"], {}],
      ["PORTLESS_IDLE_EXIT=1", [], { PORTLESS_IDLE_EXIT: "1" }],
      ["PORTLESS_IDLE_EXIT_AFTER=30", [], { PORTLESS_IDLE_EXIT_AFTER: "30" }],
    ])("refuses %s for a service install", (_label, flags, extra) => {
      const result = run(["service", "install", ...flags], { env: baseEnv(extra) });
      expect(result.status).not.toBe(0);
      expect(result.stdout + result.stderr).toMatch(/idle/i);
    });
  });

  describe("proxy status", () => {
    let tmpDir: string;
    let testPort: number;

    const statusEnv = () => ({
      PORTLESS_PORT: String(testPort),
      PORTLESS_HTTPS: "0",
      PORTLESS_STATE_DIR: tmpDir,
    });

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-status-"));
      testPort = await getFreePort();
    });

    afterEach(() => {
      run(["proxy", "stop"], { env: statusEnv() });
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("reports a stopped proxy as text and as one JSON line", () => {
      const { status, stdout } = run(["proxy", "status"], { env: statusEnv() });
      expect(status).toBe(0);
      expect(stdout).toContain("Running: no");
      expect(stdout).toContain(`Intended port: ${testPort}`);
      expect(stdout).toContain(`State directory: ${tmpDir}`);

      const jsonRun = run(["proxy", "status", "--json"], { env: statusEnv() });
      expect(jsonRun.status).toBe(0);
      expect(jsonRun.stdout.trim().split("\n")).toHaveLength(1);
      expect(JSON.parse(jsonRun.stdout)).toMatchObject({ running: false, port: testPort });
    });

    it("reports a running proxy", async () => {
      expect(run(["proxy", "start"], { env: statusEnv() }).status).toBe(0);
      await waitForHttpHeader(testPort, "X-Portless", "1");
      const { status, stdout } = run(["proxy", "status"], { env: statusEnv() });
      expect(status).toBe(0);
      expect(stdout).toContain("Running: yes");
      expect(stdout).toContain(`Port: ${testPort}`);
      expect(stdout).toContain("HTTPS: no");
      expect(stdout).toContain("Bind all interfaces: no");
      const json = JSON.parse(run(["proxy", "status", "--json"], { env: statusEnv() }).stdout);
      expect(json.running).toBe(true);
    });

    it("names the process holding the port when it is not a proxy", async () => {
      const foreign = http.createServer((_req, res) => res.end("not portless"));
      await new Promise<void>((resolve) => foreign.listen(testPort, "127.0.0.1", resolve));
      try {
        const { status, stdout } = run(["proxy", "status"], { env: statusEnv() });
        expect(status).toBe(0);
        expect(stdout).toContain("Running: no");
        expect(stdout).toContain("(not a portless proxy)");
        const json = JSON.parse(run(["proxy", "status", "--json"], { env: statusEnv() }).stdout);
        expect(json.occupantIsPortless).toBe(false);
      } finally {
        foreign.close();
      }
    });

    it("rejects an unknown flag with exit code 2", () => {
      const { status, stderr } = run(["proxy", "status", "--nope"], { env: statusEnv() });
      expect(status).toBe(2);
      expect(stderr).toContain("Unknown flag");
    });
  });

  describe("a port held by another state directory's proxy", () => {
    let tmpDir: string;
    let otherDir: string;
    let otherProxy: Awaited<ReturnType<typeof startMockProxy>>;
    let testPort: number;

    const otherEnv = () => ({
      PORTLESS_PORT: String(testPort),
      PORTLESS_HTTPS: "0",
      PORTLESS_STATE_DIR: tmpDir,
    });

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-other-state-"));
      otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-other-owner-"));
      otherProxy = await startMockProxy(otherDir);
      testPort = otherProxy.port;
    });

    afterEach(async () => {
      await stopChild(otherProxy.child);
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(otherDir, { recursive: true, force: true });
    });

    it("reports the occupant instead of a running proxy", () => {
      const json = JSON.parse(run(["proxy", "status", "--json"], { env: otherEnv() }).stdout);
      expect(json).toMatchObject({
        running: false,
        pid: null,
        tls: null,
        bind: null,
        occupantIsPortless: true,
      });

      const { stdout } = run(["proxy", "status"], { env: otherEnv() });
      expect(stdout).toContain("Running: no");
      expect(stdout).toContain("another portless proxy");
    });

    it("refuses proxy start without claiming the other proxy is this one", () => {
      const { status, stdout, stderr } = run(["proxy", "start", "-p", String(testPort)], {
        env: otherEnv(),
      });

      expect(status).toBe(1);
      expect(stderr).toContain("another portless proxy");
      expect(stderr).toContain("different state directory");
      expect(stdout + stderr).not.toContain("Proxy is already running");
    });

    it("refuses to run an app against the other state directory's proxy", () => {
      const { status, stderr } = run(["run", "--name", "otherapp", "echo", "hi"], {
        env: otherEnv(),
        cwd: tmpDir,
      });

      expect(status).toBe(1);
      expect(stderr).toContain("another portless proxy");
      expect(stderr).toContain("different state directory");
    });

    it("fails the doctor port check", () => {
      const { status, stdout } = run(["doctor", "--json"], { env: otherEnv() });

      expect(status).toBe(1);
      const report = JSON.parse(stdout);
      const failures = report.findings.filter((f: { status: string }) => f.status === "fail");
      expect(
        failures.some((finding: { message: string }) =>
          finding.message.includes("another portless proxy from a different state directory")
        )
      ).toBe(true);
    });
  });

  describe("proxy start bind and redirect options", () => {
    let tmpDir: string;
    let homeDir: string;
    let testPort: number;

    const proxyEnv = () => ({
      PORTLESS_PORT: String(testPort),
      PORTLESS_HTTPS: "0",
      PORTLESS_STATE_DIR: tmpDir,
    });
    const tlsEnv = () => ({
      ...proxyEnv(),
      PORTLESS_HTTPS: undefined,
      HOME: homeDir,
      USERPROFILE: homeDir,
    });

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-proxy-options-"));
      homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-home-"));
      testPort = await getFreePort();
    });

    afterEach(() => {
      run(["proxy", "stop"], { env: proxyEnv() });
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    it("listens on all interfaces with --bind-all and records the mode", async () => {
      const start = run(["proxy", "start", "--bind-all"], { env: proxyEnv() });
      expect(start.status, start.stdout + start.stderr).toBe(0);
      await waitForHttpHeader(testPort, "X-Portless", "1");
      const log = fs.readFileSync(path.join(tmpDir, "proxy.log"), "utf-8");
      expect(log).toContain(`listening on 0.0.0.0:${testPort}`);
      expect(log).toContain("(all interfaces)");
      expect(new ProxyState(tmpDir).read().bindAll).toBe(true);
      expect(start.stdout).toContain("Listening on all interfaces");
      const json = JSON.parse(run(["proxy", "status", "--json"], { env: proxyEnv() }).stdout);
      expect(json.bindAll).toBe(true);
      expect(run(["proxy", "status"], { env: proxyEnv() }).stdout).toContain("Bind: wildcard");
    });

    it.each([
      {
        name: "bind-all mode",
        runningFlags: [],
        nextFlags: ["--bind-all"],
        nextEnv: {},
        message: "requested bind-all mode",
      },
      {
        name: "loopback-only binding",
        runningFlags: ["--bind-all"],
        nextFlags: [],
        nextEnv: { PORTLESS_BIND_ALL: "0" },
        message: "requested loopback-only binding",
      },
    ])("rejects $name on a running proxy", ({ runningFlags, nextFlags, nextEnv, message }) => {
      const start = run(["proxy", "start", ...runningFlags], { env: proxyEnv() });
      expect(start.status, start.stdout + start.stderr).toBe(0);

      const { status, stderr } = run(["proxy", "start", ...nextFlags], {
        env: { ...proxyEnv(), ...nextEnv },
      });
      expect(status).toBe(1);
      expect(stderr).toContain(message);
    });

    it("rejects --no-http-redirect together with --redirect-port", () => {
      const { status, stderr } = run(
        ["proxy", "start", "--no-http-redirect", "--redirect-port", "8080"],
        { env: proxyEnv() }
      );
      expect(status).toBe(2);
      expect(stderr).toContain("cannot be used together");
    });

    it("reports a custom redirect port", async () => {
      const redirectPort = await getFreePort();
      const env = tlsEnv();
      try {
        const start = run(
          ["proxy", "start", "--https", "--skip-trust", "--redirect-port", String(redirectPort)],
          { env }
        );
        expect(start.status, start.stdout + start.stderr).toBe(0);
        await waitForHttpHeader(testPort, "X-Portless", "1");

        const json = JSON.parse(run(["proxy", "status", "--json"], { env }).stdout);
        expect(json.httpRedirectPort).toBe(redirectPort);
      } finally {
        run(["proxy", "stop"], { env: proxyEnv() });
      }
    }, 30_000);

    it("records HTTP redirect as disabled with --no-http-redirect", async () => {
      const env = tlsEnv();
      try {
        const start = run(["proxy", "start", "--https", "--skip-trust", "--no-http-redirect"], {
          env,
        });
        expect(start.status, start.stdout + start.stderr).toBe(0);
        await waitForHttpHeader(testPort, "X-Portless", "1");
        expect(new ProxyState(tmpDir).read().httpRedirectPort).toBeNull();
        const json = JSON.parse(run(["proxy", "status", "--json"], { env }).stdout);
        expect(json.httpRedirectPort).toBeNull();
      } finally {
        run(["proxy", "stop"], { env: proxyEnv() });
      }
    }, 30_000);

    it("records the redirect as disabled when every redirect listener fails", async () => {
      const redirectPort = await getFreePort();
      const occupied: http.Server[] = [];
      const occupy = (host: string): Promise<http.Server | null> =>
        new Promise<http.Server | null>((resolve) => {
          const server = http.createServer((_req, res) => res.end("occupied"));
          server.once("error", () => resolve(null));
          server.listen(redirectPort, host, () => resolve(server));
        });
      const ipv4 = await occupy("127.0.0.1");
      const ipv6 = await occupy("::1");
      if (ipv4) occupied.push(ipv4);
      if (ipv6) occupied.push(ipv6);
      const env = tlsEnv();
      try {
        const start = run(
          ["proxy", "start", "--https", "--skip-trust", "--redirect-port", String(redirectPort)],
          { env }
        );
        expect(start.status, start.stdout + start.stderr).toBe(0);
        await waitForHttpHeader(testPort, "X-Portless", "1");

        let reported: number | null | undefined;
        for (let attempt = 0; attempt < 40; attempt++) {
          reported = JSON.parse(
            run(["proxy", "status", "--json"], { env }).stdout
          ).httpRedirectPort;
          if (reported === null) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(reported).toBeNull();
      } finally {
        run(["proxy", "stop"], { env: proxyEnv() });
        for (const server of occupied) {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    }, 30_000);

    it("ignores an inherited redirect port when the flag asks for the default", async () => {
      const envRedirectPort = await getFreePort();
      const env = { ...tlsEnv(), PORTLESS_REDIRECT_PORT: String(envRedirectPort) };
      try {
        const start = run(
          [
            "proxy",
            "start",
            "--https",
            "--skip-trust",
            "--redirect-port",
            String(DEFAULT_HTTP_REDIRECT_PORT),
          ],
          { env }
        );
        expect(start.status, start.stdout + start.stderr).toBe(0);
        await waitForHttpHeader(testPort, "X-Portless", "1");

        const json = JSON.parse(run(["proxy", "status", "--json"], { env }).stdout);
        expect(json.httpRedirectPort).not.toBe(envRedirectPort);
        const log = fs.readFileSync(path.join(tmpDir, "proxy.log"), "utf-8");
        expect(log).not.toContain(`:${envRedirectPort}`);
      } finally {
        run(["proxy", "stop"], { env: proxyEnv() });
      }
    }, 30_000);

    it("prefers an explicit redirect port over the inherited one", async () => {
      const envRedirectPort = await getFreePort();
      const cliRedirectPort = await getFreePort();
      const env = { ...tlsEnv(), PORTLESS_REDIRECT_PORT: String(envRedirectPort) };
      try {
        const start = run(
          ["proxy", "start", "--https", "--skip-trust", "--redirect-port", String(cliRedirectPort)],
          { env }
        );
        expect(start.status, start.stdout + start.stderr).toBe(0);
        await waitForHttpHeader(testPort, "X-Portless", "1");

        const json = JSON.parse(run(["proxy", "status", "--json"], { env }).stdout);
        expect(json.httpRedirectPort).toBe(cliRedirectPort);
      } finally {
        run(["proxy", "stop"], { env: proxyEnv() });
      }
    }, 30_000);
  });

  describe("proxy crash recovery", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-proxy-recovery-"));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("starts a bare proxy on the crashed port that status reports", async () => {
      const savedPort = await getFreePort();
      const env = { PORTLESS_STATE_DIR: tmpDir, PORTLESS_HTTPS: "0" };
      fs.writeFileSync(path.join(tmpDir, "proxy.port"), String(savedPort));
      try {
        const before = JSON.parse(run(["proxy", "status", "--json"], { env }).stdout);
        expect(before).toMatchObject({ running: false, intendedPort: savedPort });

        const start = run(["proxy", "start"], { env });
        expect(start.status, start.stdout + start.stderr).toBe(0);
        await waitForHttpHeader(savedPort, "X-Portless", "1");

        const after = JSON.parse(run(["proxy", "status", "--json"], { env }).stdout);
        expect(after).toMatchObject({ running: true, port: savedPort, intendedPort: savedPort });
      } finally {
        run(["proxy", "stop", "-p", String(savedPort)], { env });
      }
    }, 30_000);
  });

  describe("app TLD selection", () => {
    let tmpDir: string;
    let testPort: number;

    const env = () => ({
      PORTLESS_PORT: String(testPort),
      PORTLESS_HTTPS: "0",
      PORTLESS_STATE_DIR: tmpDir,
    });

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-app-tld-"));
      testPort = await getFreePort();
    });

    afterEach(() => {
      run(["proxy", "stop"], { env: env() });
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 });
    });

    it("leads with the PORTLESS_TLD the proxy serves for get and env", () => {
      fs.writeFileSync(path.join(tmpDir, "proxy.port"), String(testPort));
      fs.writeFileSync(path.join(tmpDir, "proxy.tlds"), "com\nlocal\n");

      expect(run(["get", "demo"], { env: env() }).stdout.trim()).toBe(
        `http://demo.com:${testPort}`
      );
      expect(run(["get", "demo"], { env: { ...env(), PORTLESS_TLD: "local" } }).stdout.trim()).toBe(
        `http://demo.local:${testPort}`
      );
      expect(run(["env", "demo"], { env: { ...env(), PORTLESS_TLD: "local" } }).stdout).toContain(
        `PORTLESS_URL='http://demo.local:${testPort}'`
      );
    });

    it("runs an app under the served TLD that PORTLESS_TLD asks for", async () => {
      const start = run(["proxy", "start", "--tld", "com", "--tld", "local"], { env: env() });
      expect(start.status, start.stdout + start.stderr).toBe(0);
      await waitForHttpHeader(testPort, "X-Portless", "1");
      const result = run(["run", "echo", "ok"], {
        env: { ...env(), PORTLESS_TLD: "local" },
        cwd: tmpDir,
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout + result.stderr).toContain(`.local:${testPort}`);
      expect(result.stderr).not.toContain("but the running proxy uses");
    });

    it("exports PORTLESS_URL and peer URLs under the served PORTLESS_TLD in workspace multi-app mode", async () => {
      const wsDir = path.join(tmpDir, "workspace");
      fs.mkdirSync(wsDir);
      fs.writeFileSync(
        path.join(wsDir, "package.json"),
        JSON.stringify({ name: "ws-root", private: true, workspaces: ["packages/*"] })
      );
      const dumpEnvScript =
        'node -e "console.log(JSON.stringify({url:process.env.PORTLESS_URL,web:process.env.PORTLESS_URL_WEB_WS_ROOT,api:process.env.PORTLESS_URL_API_WS_ROOT}))"';
      for (const pkg of ["web", "api"]) {
        const pkgDir = path.join(wsDir, "packages", pkg);
        fs.mkdirSync(pkgDir, { recursive: true });
        fs.writeFileSync(
          path.join(pkgDir, "package.json"),
          JSON.stringify({ name: pkg, scripts: { dev: dumpEnvScript } })
        );
      }

      const start = run(["proxy", "start", "--tld", "com", "--tld", "local"], { env: env() });
      expect(start.status, start.stdout + start.stderr).toBe(0);
      await waitForHttpHeader(testPort, "X-Portless", "1");

      const result = run(["--no-worktree"], {
        cwd: wsDir,
        env: { ...env(), PORTLESS_TLD: "local" },
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(`"url":"http://web.ws-root.local:${testPort}"`);
      expect(result.stdout).toContain(`"api":"http://api.ws-root.local:${testPort}"`);
      expect(result.stdout).toContain(`"url":"http://api.ws-root.local:${testPort}"`);
      expect(result.stdout).toContain(`"web":"http://web.ws-root.local:${testPort}"`);
    });
  });

  describe("foreign port occupant (#436)", () => {
    let tmpDir: string;
    let testPort: number;
    let foreign: http.Server;

    const env = () => ({
      PORTLESS_PORT: String(testPort),
      PORTLESS_HTTPS: "0",
      PORTLESS_STATE_DIR: tmpDir,
    });

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-foreign-port-"));
      testPort = await getFreePort();
      foreign = http.createServer((_req, res) => res.end("not portless"));
      await new Promise<void>((resolve) => foreign.listen(testPort, "127.0.0.1", resolve));
    });

    afterEach(() => {
      foreign.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("fails proxy start at once instead of waiting for a daemon that cannot bind", () => {
      const startedAt = Date.now();
      const { status, stderr } = run(["proxy", "start"], { env: env() });
      expect(status).toBe(1);
      expect(Date.now() - startedAt).toBeLessThan(5000);
      expect(stderr).toContain(`Port ${testPort} is already in use by another process`);
      expect(stderr).toContain("not a portless proxy");
      expect(stderr).toContain("portless proxy start -p 1355");
      expect(stderr).not.toContain("Proxy is already running");
    });

    it("fails an app run at once instead of attaching to the foreign server", () => {
      const startedAt = Date.now();
      const { status, stderr } = run(["run", "echo", "ok"], { env: env(), cwd: tmpDir });
      expect(status).toBe(1);
      expect(Date.now() - startedAt).toBeLessThan(5000);
      expect(stderr).toContain("not a portless proxy");
      expect(stderr).not.toContain("Proxy is already running");
    });
  });

  describe("HTTPS proxy with broken security binary (#228)", () => {
    let fakeBinDir: string;
    let tmpDir: string;
    let testPort: number;

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-trust-timeout-"));
      testPort = await getFreePort();

      // Create a fake `security` binary that always fails, simulating the
      // macOS Keychain Services daemon being unresponsive. The real issue
      // (#228) is a slow/hanging securityd, but an instant failure exercises
      // the same error-handling code path without making the test wait minutes.
      fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-fake-bin-"));
      const fakeSecurityPath = path.join(fakeBinDir, "security");
      fs.writeFileSync(fakeSecurityPath, "#!/bin/sh\nexit 1\n");
      fs.chmodSync(fakeSecurityPath, 0o755);
    });

    afterEach(() => {
      run(["proxy", "stop", "-p", String(testPort)], {
        env: { PORTLESS_STATE_DIR: tmpDir },
      });
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(fakeBinDir, { recursive: true, force: true });
    });

    it.skipIf(process.platform !== "darwin")(
      "starts HTTPS proxy when security commands fail",
      () => {
        const env = {
          PORTLESS_PORT: String(testPort),
          PORTLESS_STATE_DIR: tmpDir,
          // Put fake security first in PATH; real openssl is still reachable
          PATH: `${fakeBinDir}:${process.env.PATH}`,
        };

        // HTTPS is on by default (no PORTLESS_HTTPS=0), so this exercises
        // cert generation, the failing trust check, and daemon startup.
        const start = spawnSync(process.execPath, [CLI_PATH, "proxy", "start"], {
          encoding: "utf-8",
          timeout: 30_000,
          env: { ...process.env, ...env, NO_COLOR: "1" },
        });

        // The proxy should start despite the broken security binary.
        // Before the fix, the daemon would re-run the failing trust flow,
        // potentially stalling long enough for waitForProxy to time out.
        // After the fix, the parent passes --skip-trust to the daemon.
        expect(start.status, start.stdout + start.stderr).toBe(0);
        expect(start.stdout).toContain(`proxy started on port ${testPort}`);

        // Parent should warn that trust failed
        const combined = start.stdout + start.stderr;
        expect(combined).toContain("Could not add CA to system trust store");

        // Daemon log should NOT contain trust attempts (--skip-trust was passed)
        const logPath = path.join(tmpDir, "proxy.log");
        if (fs.existsSync(logPath)) {
          const log = fs.readFileSync(logPath, "utf-8");
          expect(log).not.toContain("Adding CA to system trust store");
          expect(log).toContain("HTTPS/2 proxy listening");
        }
      }
    );
  });

  describe("portless.json config", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-cli-config-"));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("portless (no args) runs dev script without portless.json", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "test-app", scripts: { dev: "echo hello" } })
      );
      const { status, stdout } = run([], {
        cwd: tmpDir,
        env: { PORTLESS: "0" },
      });
      expect(status).toBe(0);
      expect(stdout).toContain("hello");
    });

    it("bare portless gives the app PORTLESS_APP_PORT over portless.json appPort", async () => {
      const proxyPort = await getFreePort();
      const configPort = await getFreePort();
      let envPort = await getFreePort();
      while (envPort === configPort || envPort === proxyPort) envPort = await getFreePort();
      const proxyEnv = {
        PORTLESS_STATE_DIR: tmpDir,
        PORTLESS_PORT: String(proxyPort),
        PORTLESS_HTTPS: "0",
      };
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "test-app",
          scripts: { dev: "node dev.cjs" },
        })
      );
      fs.writeFileSync(
        path.join(tmpDir, "dev.cjs"),
        [
          'const fs = require("node:fs");',
          'const http = require("node:http");',
          "const server = http.createServer();",
          'server.listen(Number(process.env.PORT), "127.0.0.1", () => {',
          '  fs.writeFileSync("port.json", JSON.stringify({',
          "    envPort: Number(process.env.PORT),",
          "    boundPort: server.address().port,",
          "  }));",
          "  server.close();",
          "});",
        ].join("\n") + "\n"
      );
      fs.writeFileSync(
        path.join(tmpDir, "portless.json"),
        JSON.stringify({ name: "test-app", appPort: configPort })
      );
      try {
        const start = run(["proxy", "start"], { env: proxyEnv });
        expect(start.status, start.stdout + start.stderr).toBe(0);

        const result = run([], {
          cwd: tmpDir,
          env: { ...proxyEnv, PORTLESS_APP_PORT: String(envPort) },
        });
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(JSON.parse(fs.readFileSync(path.join(tmpDir, "port.json"), "utf-8"))).toEqual({
          envPort,
          boundPort: envPort,
        });
      } finally {
        run(["proxy", "stop"], { env: proxyEnv });
      }
    }, 30_000);

    // Run the CLI against a fake package-manager binary (shim) that records
    // the args and env it was invoked with, so package-script flag forwarding
    // can be asserted without requiring bun/npm or a real dev server.
    async function captureScriptDelegation(options: {
      pm: string;
      script: string;
      cliArgs: string[];
      lan?: boolean;
      packageName?: string;
      prefixEnv?: string;
      worktree?: Record<string, unknown>;
      env?: Record<string, string>;
    }): Promise<{
      status: number | null;
      proxyPort: number;
      capture: { args: string[]; env: Record<string, string> };
    }> {
      const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-pm-shim-"));
      const capturePath = path.join(shimDir, "capture.json");
      let proxyChild: ReturnType<typeof spawn> | undefined;

      try {
        const proxy = await startMockProxy(tmpDir);
        proxyChild = proxy.child;
        fs.writeFileSync(path.join(tmpDir, "proxy.port"), proxy.port.toString());
        if (options.lan) {
          fs.writeFileSync(path.join(tmpDir, "proxy.lan"), "192.168.1.42");
        }
        fs.writeFileSync(
          path.join(tmpDir, "package.json"),
          JSON.stringify({
            name: options.packageName ?? "test-app",
            packageManager: `${options.pm}@1.0.0`,
            portless: {
              appPort: 4567,
              ...(options.worktree ? { worktree: options.worktree } : {}),
            },
            scripts: { dev: options.script },
          })
        );

        const captureScriptPath = path.join(shimDir, "capture-pm.js");
        fs.writeFileSync(
          captureScriptPath,
          [
            'const fs = require("node:fs");',
            "const capturePath = process.env.PORTLESS_TEST_CAPTURE_FILE;",
            "const payload = {",
            "  args: process.argv.slice(2),",
            "  env: {",
            "    PORT: process.env.PORT,",
            "    HOST: process.env.HOST,",
            "    PORTLESS_URL: process.env.PORTLESS_URL,",
            "    PORTLESS_LAN: process.env.PORTLESS_LAN,",
            "    PORTLESS_PREFIX: process.env.PORTLESS_PREFIX,",
            "  },",
            "};",
            "fs.writeFileSync(capturePath, JSON.stringify(payload));",
          ].join("\n") + "\n"
        );

        // Place the shim inside tmpDir/node_modules/.bin rather than relying
        // on PATH order alone: spawnCommand's augmentedPath collects
        // node_modules/.bin first, ahead of the PATH we pass in, so a shim
        // there always wins regardless of what else is installed on the
        // machine. This mirrors how npm/pnpm/yarn/bun themselves resolve
        // locally-installed binaries.
        const localBinDir = path.join(tmpDir, "node_modules", ".bin");
        fs.mkdirSync(localBinDir, { recursive: true });

        if (process.platform === "win32") {
          fs.writeFileSync(
            path.join(localBinDir, `${options.pm}.cmd`),
            `@echo off\r\n"${process.execPath}" "${captureScriptPath}" %*\r\n`
          );
        } else {
          const shimPath = path.join(localBinDir, options.pm);
          fs.writeFileSync(
            shimPath,
            `#!/bin/sh\n"${process.execPath}" "${captureScriptPath}" "$@"\n`
          );
          fs.chmodSync(shimPath, 0o755);
        }

        const { status, stdout, stderr } = run(options.cliArgs, {
          cwd: tmpDir,
          env: {
            // Deliberately do NOT inherit process.env.PATH on POSIX: the
            // shim's discovery must not depend on where a real `bun` happens
            // to sit in the ambient PATH. node_modules/.bin above is what
            // actually makes the shim win; this PATH only needs to resolve
            // /bin/sh itself and any other basic utilities the child needs.
            // Windows keeps the ambient PATH, because the shim is a `.cmd`
            // and running it needs cmd.exe from System32. The hermeticity
            // argument still holds there: node_modules/.bin is collected
            // before anything on PATH, so a real bun cannot shadow the shim.
            PATH: process.platform === "win32" ? process.env.PATH : "/usr/bin:/bin",
            PORTLESS_STATE_DIR: tmpDir,
            PORTLESS_TEST_CAPTURE_FILE: capturePath,
            PORTLESS_HTTPS: "0",
            ...(options.prefixEnv === undefined ? {} : { PORTLESS_PREFIX: options.prefixEnv }),
            ...options.env,
          },
        });

        if (!fs.existsSync(capturePath)) {
          // The shim not running is a resolution failure, and a bare ENOENT on
          // the capture file says nothing about why. Surface what the CLI
          // actually did, so one CI run diagnoses it instead of several.
          throw new Error(
            [
              `package-manager shim never ran (${options.pm})`,
              `platform: ${process.platform}`,
              `localBin: ${fs.readdirSync(localBinDir).join(", ") || "(empty)"}`,
              `exit: ${status}`,
              `stdout: ${stdout.trim() || "(empty)"}`,
              `stderr: ${stderr.trim() || "(empty)"}`,
            ].join("\n")
          );
        }
        const capture = JSON.parse(fs.readFileSync(capturePath, "utf-8")) as {
          args: string[];
          env: Record<string, string>;
        };
        return { status, proxyPort: proxy.port, capture };
      } finally {
        if (proxyChild) await stopChild(proxyChild);
        fs.rmSync(shimDir, { recursive: true, force: true });
      }
    }

    // Which framework runs drives two things: the flags appended to the child
    // command, and the environment exported to it. Expo in LAN mode needs HOST
    // omitted, or Metro's HMR websocket degrades. Both must see through the
    // package script, and the env binder used to read commandArgs[0] — `bun`.
    it("omits HOST for an expo package script in LAN mode", async () => {
      const { status, capture } = await captureScriptDelegation({
        pm: "bun",
        script: "expo start",
        cliArgs: [],
        lan: true,
      });

      expect(status).toBe(0);
      expect(capture.env.PORTLESS_LAN).toBe("1");
      expect(capture.env.HOST).toBeUndefined();
    });

    // The carve-out keys off the framework, not off whether anything was
    // injected: this script supplies its own port and ends in a comment, so
    // portless appends nothing and must still leave HOST unset.
    it("omits HOST for an expo script it declines to append to", async () => {
      const { status, capture } = await captureScriptDelegation({
        pm: "bun",
        script: "expo start --port 4567 # note",
        cliArgs: [],
        lan: true,
      });

      expect(status).toBe(0);
      expect(capture.args).toEqual(["run", "dev"]);
      expect(capture.env.HOST).toBeUndefined();
    });

    it("portless (no args) forwards Vite port flags through bun run dev", async () => {
      const { status, proxyPort, capture } = await captureScriptDelegation({
        pm: "bun",
        script: "vite dev --host 127.0.0.1",
        cliArgs: [],
      });

      expect(status).toBe(0);
      expect(capture.args).toEqual(["run", "dev", "--port", "4567", "--strictPort"]);
      expect(capture.env).toMatchObject({
        PORT: "4567",
        HOST: "127.0.0.1",
        PORTLESS_URL: `http://test-app.localhost:${proxyPort}`,
      });
    });

    // Note: the same forwarding for npm (including the `--` separator) is
    // covered by unit tests in cli-utils.test.ts — a fake `npm` binary cannot
    // shadow the real one here because spawnCommand prepends node's own bin
    // directory (which contains npm) to the child PATH.

    it("portless run <pm> run <script> forwards Vite port flags (explicit delegation)", async () => {
      const { status, capture } = await captureScriptDelegation({
        pm: "bun",
        script: "vite dev --host 127.0.0.1",
        cliArgs: ["run", "bun", "run", "dev"],
      });

      expect(status).toBe(0);
      expect(capture.args).toEqual(["run", "dev", "--port", "4567", "--strictPort"]);
    });

    it("does not forward flags when the script already sets --port", async () => {
      const { status, capture } = await captureScriptDelegation({
        pm: "bun",
        script: "vite dev --port 5000 --host 127.0.0.1",
        cliArgs: [],
      });

      expect(status).toBe(0);
      expect(capture.args).toEqual(["run", "dev"]);
    });

    it("does not forward flags for non-framework scripts", async () => {
      const { status, capture } = await captureScriptDelegation({
        pm: "bun",
        script: "node server.js",
        cliArgs: [],
      });

      expect(status).toBe(0);
      expect(capture.args).toEqual(["run", "dev"]);
    });

    it("omits HOST for a Bun native run", async () => {
      const { status, capture } = await captureScriptDelegation({
        pm: "bun",
        script: "next dev",
        cliArgs: ["run", "bun", "--bun", "next", "dev"],
      });

      expect(status).toBe(0);
      expect(capture.args).toEqual(["--bun", "next", "dev"]);
      expect(capture.env.HOST).toBeUndefined();
    });

    it("unsets an inherited HOST for a Bun native run", async () => {
      const { status, capture } = await captureScriptDelegation({
        pm: "bun",
        script: "next dev",
        cliArgs: ["run", "bun", "--bun", "next", "dev"],
        env: { HOST: "127.0.0.1" },
      });

      expect(status).toBe(0);
      expect(capture.env.HOST).toBeUndefined();
    });

    it("keeps HOST and injects Vite flags for bun vite dev", async () => {
      const { status, capture } = await captureScriptDelegation({
        pm: "bun",
        script: "vite dev",
        cliArgs: ["run", "bun", "vite", "dev"],
      });

      expect(status).toBe(0);
      expect(capture.args).toEqual([
        "vite",
        "dev",
        "--port",
        "4567",
        "--strictPort",
        "--host",
        "127.0.0.1",
      ]);
      expect(capture.env.HOST).toBe("127.0.0.1");
    });

    it("run --prefix beats PORTLESS_PREFIX and get agrees on the template", async () => {
      const { status, capture } = await captureScriptDelegation({
        pm: "bun",
        script: "node server.js",
        cliArgs: ["run", "--prefix", "flag", "--script", "dev"],
        prefixEnv: "shell",
        worktree: { hostnameTemplate: "tenant.{worktree}-{name}" },
      });

      expect(status).toBe(0);
      const launched = capture.env.PORTLESS_URL!;
      expect(launched).toContain("tenant.flag-test-app.localhost");
      expect(capture.env.PORTLESS_PREFIX).toBe("flag");

      const got = run(["get", "test-app"], {
        cwd: tmpDir,
        env: {
          PORTLESS_STATE_DIR: tmpDir,
          PORTLESS_HTTPS: "0",
          PORTLESS_PREFIX: capture.env.PORTLESS_PREFIX,
        },
      });
      expect(got.status).toBe(0);
      expect(got.stdout.trim()).toBe(launched);
    });

    it("flattens a long inferred package name once and matches get with a TLD", async () => {
      const packageName = "a".repeat(80);
      const label = `flag-${packageName}`;
      const hash = createHash("sha256").update(label).digest("hex").slice(0, 6);
      const { status, proxyPort, capture } = await captureScriptDelegation({
        pm: "bun",
        packageName,
        script: "node server.js",
        cliArgs: ["run", "--prefix", "flag", "--script", "dev"],
        worktree: { flat: true },
      });

      expect(status).toBe(0);
      expect(capture.env.PORTLESS_URL).toBe(
        `http://flag-${"a".repeat(51)}-${hash}.localhost:${proxyPort}`
      );
      for (const name of [packageName, `${packageName}.localhost`]) {
        const got = run(["get", name], {
          cwd: tmpDir,
          env: {
            PORTLESS_STATE_DIR: tmpDir,
            PORTLESS_HTTPS: "0",
            PORTLESS_PREFIX: capture.env.PORTLESS_PREFIX,
          },
        });
        expect(got.status).toBe(0);
        expect(got.stdout.trim()).toBe(capture.env.PORTLESS_URL);
      }
    });

    it("run --no-worktree opts out of both prefix overrides", async () => {
      const { status, proxyPort, capture } = await captureScriptDelegation({
        pm: "bun",
        script: "node server.js",
        cliArgs: ["run", "--no-worktree", "--prefix", "flag", "--script", "dev"],
        prefixEnv: "shell",
        worktree: { hostnameTemplate: "tenant.{worktree}-{name}" },
      });

      expect(status).toBe(0);
      expect(capture.env.PORTLESS_URL).toBe(`http://test-app.localhost:${proxyPort}`);
      expect(capture.env.PORT).toBe("4567");
      expect(capture.env.PORTLESS_PREFIX).toBe("shell");
    });

    it("bare --no-worktree suppresses the environment prefix", async () => {
      const { status, proxyPort, capture } = await captureScriptDelegation({
        pm: "bun",
        script: "node server.js",
        cliArgs: ["--no-worktree"],
        prefixEnv: "shell",
        worktree: { hostnameTemplate: "tenant.{worktree}-{name}" },
      });

      expect(status).toBe(0);
      expect(capture.env.PORTLESS_URL).toBe(`http://test-app.localhost:${proxyPort}`);
      expect(capture.env.PORT).toBe("4567");
    });

    it("keeps child --no-worktree and exports the run prefix", async () => {
      const { status, proxyPort, capture } = await captureScriptDelegation({
        pm: "bun",
        script: "node server.js",
        cliArgs: ["run", "--prefix", "flag", "bun", "run", "dev", "--no-worktree"],
      });

      expect(status).toBe(0);
      expect(capture.env.PORTLESS_URL).toBe(`http://flag.test-app.localhost:${proxyPort}`);
      expect(capture.env.PORTLESS_PREFIX).toBe("flag");
      expect(capture.args).toEqual(["run", "dev", "--no-worktree"]);
    });

    it("named uppercase long hostname matches get --no-worktree", async () => {
      const name = "A".repeat(80);
      const hash = createHash("sha256").update(name.toLowerCase()).digest("hex").slice(0, 6);
      const { status, proxyPort, capture } = await captureScriptDelegation({
        pm: "bun",
        script: "node server.js",
        cliArgs: ["--name", name, "bun", "run", "dev"],
        prefixEnv: "shell",
        worktree: { hostnameTemplate: "tenant.{worktree}-{name}" },
      });
      expect(status).toBe(0);
      expect(capture.env.PORTLESS_URL).toBe(
        `http://${"a".repeat(56)}-${hash}.localhost:${proxyPort}`
      );
      const got = run(["get", name, "--no-worktree"], {
        cwd: tmpDir,
        env: { PORTLESS_STATE_DIR: tmpDir, PORTLESS_HTTPS: "0", PORTLESS_PREFIX: "shell" },
      });
      expect(got.status).toBe(0);
      expect(got.stdout.trim()).toBe(capture.env.PORTLESS_URL);
    });

    it.each([
      { cliArgs: ["api.project", "bun", "run", "dev"] },
      { cliArgs: ["api.project", "--no-worktree", "bun", "run", "dev"] },
      { cliArgs: ["--no-worktree", "--name", "api.project", "bun", "run", "dev"] },
    ])("named mode remains literal for $cliArgs", async ({ cliArgs }) => {
      const { status, proxyPort, capture } = await captureScriptDelegation({
        pm: "bun",
        script: "node server.js",
        cliArgs,
        prefixEnv: "shell",
        worktree: { hostnameTemplate: "tenant.{worktree}-{name}" },
      });

      expect(status).toBe(0);
      expect(capture.env.PORTLESS_URL).toBe(`http://api.project.localhost:${proxyPort}`);
      expect(capture.env.PORT).toBe("4567");
      expect(capture.args).toEqual(["run", "dev"]);
    });

    it.skipIf(process.platform === "win32").each([
      { proxyA: true, error: "Duplicate hostname" },
      { proxyA: false, error: "2 apps exited with errors:" },
    ])("handles shared template names (proxyA=$proxyA)", async ({ proxyA, error }) => {
      const proxy = await startMockProxy(tmpDir);
      try {
        fs.writeFileSync(
          path.join(tmpDir, "package.json"),
          JSON.stringify({ name: "mono", private: true, workspaces: ["packages/*"] })
        );
        fs.writeFileSync(
          path.join(tmpDir, "portless.json"),
          JSON.stringify({ worktree: { hostnameTemplate: "tenant.{worktree}" } })
        );
        for (const name of ["a", "b"]) {
          const dir = path.join(tmpDir, "packages", name);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(
            path.join(dir, "package.json"),
            JSON.stringify({
              name,
              scripts: { dev: `node -e "process.exit(${name === "a" ? 7 : 3})"` },
              portless: { proxy: name !== "a" || proxyA },
            })
          );
        }
        fs.writeFileSync(path.join(tmpDir, "proxy.port"), proxy.port.toString());
        const { status, stderr } = run([], {
          cwd: tmpDir,
          env: { PORTLESS_STATE_DIR: tmpDir, PORTLESS_HTTPS: "0", PORTLESS_PREFIX: "review" },
        });
        expect(status).toBe(1);
        expect(stderr).toContain(error);
        if (proxyA) {
          expect(fs.existsSync(path.join(tmpDir, "routes.json"))).toBe(false);
        }
      } finally {
        await stopChild(proxy.child);
      }
    });

    it.skipIf(process.platform === "win32")(
      "rejects canonical hostname collisions before starting the proxy or apps",
      async () => {
        const stateDir = path.join(tmpDir, "state");
        const ranFile = path.join(stateDir, "app-ran.txt");
        const proxyPort = await getFreePort();
        fs.mkdirSync(stateDir);
        try {
          fs.writeFileSync(
            path.join(tmpDir, "package.json"),
            JSON.stringify({ name: "dup", private: true, workspaces: ["packages/*"] })
          );
          // "api" and "api.localhost" both canonicalize to api.localhost.
          fs.writeFileSync(
            path.join(tmpDir, "portless.json"),
            JSON.stringify({
              apps: {
                "packages/api": { name: "api", proxy: true },
                "packages/api.localhost": { name: "api.localhost", proxy: true },
              },
            })
          );
          for (const name of ["api", "api.localhost"]) {
            const dir = path.join(tmpDir, "packages", name);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(
              path.join(dir, "package.json"),
              JSON.stringify({
                name,
                scripts: {
                  dev: `node -e "require('node:fs').appendFileSync(process.env.RAN_FILE, 'ran')"`,
                },
              })
            );
          }

          const { status, stderr } = run([], {
            cwd: tmpDir,
            env: {
              PORTLESS_STATE_DIR: stateDir,
              PORTLESS_PORT: String(proxyPort),
              PORTLESS_HTTPS: "0",
              RAN_FILE: ranFile,
            },
          });

          expect(status).toBe(1);
          expect(stderr).toContain('Duplicate hostname "api.localhost"');
          expect(stderr).toContain('"api"');
          expect(stderr).toContain('"api.localhost"');
          expect(fs.existsSync(path.join(stateDir, "proxy.pid"))).toBe(false);
          expect(fs.existsSync(ranFile)).toBe(false);
        } finally {
          run(["proxy", "stop"], { env: { PORTLESS_STATE_DIR: stateDir, PORTLESS_HTTPS: "0" } });
        }
      },
      30_000
    );

    it("portless run (no command) with portless.json resolves dev script", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "test-app", scripts: { dev: "echo config-dev" } })
      );
      fs.writeFileSync(path.join(tmpDir, "portless.json"), JSON.stringify({ name: "myapp" }));
      const { stdout } = run(["run"], {
        cwd: tmpDir,
        env: { PORTLESS: "0" },
      });
      expect(stdout).toContain("config-dev");
    });

    it("portless run (no command) without portless.json resolves dev script", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "test-app", scripts: { dev: "echo hello" } })
      );
      const { stdout } = run(["run"], {
        cwd: tmpDir,
        env: { PORTLESS: "0" },
      });
      expect(stdout).toContain("hello");
    });

    it("portless run with explicit command ignores config script", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "test-app", scripts: { dev: "echo from-config" } })
      );
      fs.writeFileSync(
        path.join(tmpDir, "portless.json"),
        JSON.stringify({ name: "myapp", script: "dev" })
      );
      const { stdout } = run(["run", "echo", "from-cli"], {
        cwd: tmpDir,
        env: { PORTLESS: "0" },
      });
      expect(stdout).toContain("from-cli");
      expect(stdout).not.toContain("from-config");
    });

    it("portless run with portless.json script field uses that script", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "test-app",
          scripts: { dev: "echo from-dev", start: "echo from-start" },
        })
      );
      fs.writeFileSync(
        path.join(tmpDir, "portless.json"),
        JSON.stringify({ name: "myapp", script: "start" })
      );
      const { stdout } = run(["run"], {
        cwd: tmpDir,
        env: { PORTLESS: "0" },
      });
      expect(stdout).toContain("from-start");
    });

    it("--script flag overrides config script field", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "test-app",
          scripts: { dev: "echo from-dev", start: "echo from-start" },
        })
      );
      fs.writeFileSync(
        path.join(tmpDir, "portless.json"),
        JSON.stringify({ name: "myapp", script: "dev" })
      );
      const { stdout } = run(["--script", "start", "run"], {
        cwd: tmpDir,
        env: { PORTLESS: "0" },
      });
      expect(stdout).toContain("from-start");
    });

    it("--name overrides portless.json name", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "test-app", scripts: { dev: "echo hello" } })
      );
      fs.writeFileSync(path.join(tmpDir, "portless.json"), JSON.stringify({ name: "config-name" }));
      // With PORTLESS=0, the name doesn't matter (command runs directly)
      // but we can verify via the run subcommand help text or named mode.
      // Let's test it goes through without error.
      const { stdout } = run(["--name", "override-name", "echo", "works"], {
        cwd: tmpDir,
        env: { PORTLESS: "0" },
      });
      expect(stdout).toContain("works");
    });

    it("portless run with missing script errors clearly", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "test-app", scripts: {} })
      );
      fs.writeFileSync(
        path.join(tmpDir, "portless.json"),
        JSON.stringify({ name: "myapp", script: "nonexistent" })
      );
      const { status, stderr } = run(["run"], { cwd: tmpDir });
      expect(status).toBe(2);
      expect(stderr).toContain("No command provided");
    });

    it("portless.json validation rejects invalid appPort", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "test-app", scripts: { dev: "echo hello" } })
      );
      fs.writeFileSync(
        path.join(tmpDir, "portless.json"),
        JSON.stringify({ appPort: "not-a-number" })
      );
      const { status, stderr } = run(["run"], { cwd: tmpDir });
      expect(status).toBe(1);
      expect(stderr).toContain("appPort");
    });
  });

  describe("sharing flags", () => {
    it.each([
      { args: ["--tailscale-port", "8443"], key: "PORTLESS_TAILSCALE_PORT", value: "8443" },
      { args: ["--tailscale-service"], key: "PORTLESS_TAILSCALE_SERVICE", value: "1" },
      { args: ["--tailscale-service=api"], key: "PORTLESS_TAILSCALE_SERVICE", value: "svc:api" },
      {
        args: ["--ngrok-url", "app.ngrok.dev"],
        key: "PORTLESS_NGROK_CUSTOM_URL",
        value: "https://app.ngrok.dev",
      },
      { args: ["--netbird"], key: "PORTLESS_NETBIRD", value: "1" },
      { args: ["--netbird-password", "secret"], key: "PORTLESS_NETBIRD_PASSWORD", value: "secret" },
      { args: ["--netbird-pin", "1234"], key: "PORTLESS_NETBIRD_PIN", value: "1234" },
      { args: ["--netbird-groups", "dev,ops"], key: "PORTLESS_NETBIRD_GROUPS", value: "dev,ops" },
      { args: ["--localtunnel"], key: "PORTLESS_LOCALTUNNEL", value: "1" },
    ])("passes $args to the child in each flag position", ({ args, key, value }) => {
      const child = [process.execPath, "-e", `console.log(process.env.${key})`];
      for (const command of [
        [...args, "myapp", ...child],
        ["myapp", ...args, ...child],
        ["run", ...args, ...child],
      ]) {
        const result = run(command, { env: { PORTLESS: "0", [key]: undefined } });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.trim()).toBe(value);
      }
    });

    it.each([
      { args: ["--netbird-password", " "], message: "--netbird-password cannot be blank." },
      { args: ["--netbird-pin", " "], message: "--netbird-pin cannot be blank." },
      {
        args: ["--netbird-groups", ",,"],
        message: "--netbird-groups requires at least one group name.",
      },
      { args: ["--tailscale-service="], message: "--tailscale-service= requires a value." },
      {
        args: ["--tailscale-port", "65536"],
        message: "--tailscale-port requires a port number (1-65535).",
      },
      {
        args: ["--ngrok-url", "ftp://example.com"],
        message: 'Invalid ngrok URL "ftp://example.com".',
      },
    ])("rejects invalid $args in each flag position", ({ args, message }) => {
      for (const command of [
        [...args, "myapp", "echo", "hello"],
        ["myapp", ...args, "echo", "hello"],
        ["run", ...args, "echo", "hello"],
      ]) {
        const result = run(command, { env: { PORTLESS: "0" } });
        expect(result.status).toBe(2);
        expect(result.stderr).toContain(message);
      }
    });

    it.each([
      { key: "PORTLESS_NETBIRD_PASSWORD", value: " ", message: "cannot be blank." },
      { key: "PORTLESS_NETBIRD_PASSWORD", value: "", message: "cannot be blank." },
      { key: "PORTLESS_NETBIRD_PIN", value: " ", message: "cannot be blank." },
      { key: "PORTLESS_NETBIRD_PIN", value: "", message: "cannot be blank." },
      { key: "PORTLESS_NETBIRD_GROUPS", value: ",,", message: "requires at least one group name." },
      { key: "PORTLESS_NETBIRD_GROUPS", value: "", message: "requires at least one group name." },
    ])("rejects empty $key=$value before launching NetBird", ({ key, value, message }) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-netbird-invalid-"));
      try {
        const result = run(["myapp", "echo", "hello"], {
          env: {
            PORTLESS: undefined,
            PORTLESS_STATE_DIR: tmpDir,
            PORTLESS_NETBIRD: "1",
            [key]: value,
          },
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(`Error: ${key} ${message}`);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("encodes explicit --tailscale-service=false without falling back to Serve and rejects whitespace", () => {
      const ok = run(
        [
          "--tailscale-service=false",
          "myapp",
          process.execPath,
          "-e",
          "console.log(process.env.PORTLESS_TAILSCALE_SERVICE)",
        ],
        { env: { PORTLESS: "0" } }
      );
      expect(ok.status, ok.stderr).toBe(0);
      expect(ok.stdout.trim()).toBe("svc:false");

      const bad = run(["--tailscale-service=   ", "myapp", "echo", "hello"], {
        env: { PORTLESS: "0" },
      });
      expect(bad.status).toBe(2);
      expect(bad.stderr).toContain("Invalid Tailscale service name");
    });

    it.each([
      { PORTLESS_NETBIRD: "0", PORTLESS_NETBIRD_PIN: "1234" },
      { PORTLESS_NETBIRD: "0", PORTLESS_NETBIRD_PASSWORD: "" },
      { PORTLESS_NGROK: "0", PORTLESS_NGROK_CUSTOM_URL: "https://a.ngrok.dev" },
      { PORTLESS_TAILSCALE: "0", PORTLESS_TAILSCALE_PORT: "8443" },
      { PORTLESS_TAILSCALE: "false", PORTLESS_TAILSCALE_SERVICE: "myapp" },
    ])("does not enable sharing when explicitly disabled: %s", async (sharingEnv) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-share-disabled-"));
      const proxy = await startMockProxy(tmpDir);
      fs.writeFileSync(path.join(tmpDir, "proxy.port"), String(proxy.port));
      try {
        const result = run(["myapp", process.execPath, "-e", "console.log('ran')"], {
          env: {
            PORTLESS: undefined,
            PORTLESS_STATE_DIR: tmpDir,
            PORTLESS_PORT: String(proxy.port),
            PORTLESS_HTTPS: "0",
            PORTLESS_SYNC_HOSTS: "0",
            PORTLESS_FUNNEL: "0",
            PORTLESS_TAILSCALE: "0",
            PORTLESS_NGROK: "0",
            PORTLESS_NETBIRD: "0",
            PORTLESS_CLOUDFLARE: "0",
            PORTLESS_LOCALTUNNEL: "0",
            PATH: [tmpDir, process.env.PATH].filter(Boolean).join(path.delimiter),
            ...sharingEnv,
          },
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("ran");
      } finally {
        await stopChild(proxy.child);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it.skipIf(process.platform === "win32")(
      "starts NetBird and localtunnel together and hands their URLs to the child",
      async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-netbird-lt-"));
        const binDir = path.join(tmpDir, "bin");
        fs.mkdirSync(binDir);
        const capturePath = path.join(tmpDir, "child-env.json");
        const ltEnvPath = path.join(tmpDir, "lt-env.json");
        const routesPath = path.join(tmpDir, "routes.json");
        const proxy = await startMockProxy(tmpDir);
        let cli: ReturnType<typeof spawn> | undefined;
        try {
          fs.writeFileSync(path.join(tmpDir, "proxy.port"), proxy.port.toString());
          fs.writeFileSync(
            path.join(binDir, "netbird"),
            [
              "#!/usr/bin/env node",
              'if (process.argv.includes("status")) {',
              '  console.log(JSON.stringify({ daemonStatus: "Connected" }));',
              "  process.exit(0);",
              "}",
              'console.log("URL: https://stub-netbird.netbird.cloud/");',
              "setInterval(() => {}, 1000);",
              "",
            ].join("\n"),
            { mode: 0o755 }
          );
          fs.writeFileSync(
            path.join(binDir, "lt"),
            [
              "#!/usr/bin/env node",
              'if (process.argv.includes("--version")) { console.log("1.9.0"); process.exit(0); }',
              'const fs = require("node:fs");',
              `fs.writeFileSync(${JSON.stringify(ltEnvPath)}, JSON.stringify({ host: process.env.HOST, args: process.argv.slice(2) }));`,
              'console.log("your url is: https://stub-lt.loca.lt/");',
              "setInterval(() => {}, 1000);",
              "",
            ].join("\n"),
            { mode: 0o755 }
          );

          const cliEnv: NodeJS.ProcessEnv = {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
            HOST: "0.0.0.0",
            PORTLESS_STATE_DIR: tmpDir,
            PORTLESS_PORT: String(proxy.port),
            PORTLESS_HTTPS: "0",
            PORTLESS_SYNC_HOSTS: "0",
            PORTLESS_PREFIX: "",
            NO_COLOR: "1",
          };
          delete cliEnv.PORTLESS;
          delete cliEnv.PNPM_SCRIPT_SRC_DIR;
          if (cliEnv.npm_command === "exec") delete cliEnv.npm_command;
          let output = "";
          cli = spawn(
            process.execPath,
            [
              CLI_PATH,
              "myapp",
              "--netbird",
              "--localtunnel",
              process.execPath,
              "-e",
              `require("node:fs").writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ netbirdUrl: process.env.PORTLESS_NETBIRD_URL, localtunnelUrl: process.env.PORTLESS_LOCALTUNNEL_URL, netbirdFlag: process.env.PORTLESS_NETBIRD, localtunnelFlag: process.env.PORTLESS_LOCALTUNNEL, viteAllowedHosts: process.env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS }));require("node:http").createServer((req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ host: req.headers.host, forwardedHost: req.headers["x-forwarded-host"] })); }).listen(Number(process.env.PORT), "127.0.0.1");setInterval(() => {}, 1000);`,
            ],
            {
              cwd: tmpDir,
              env: cliEnv,
              stdio: ["ignore", "pipe", "pipe"],
            }
          );
          cli.stdout?.on("data", (chunk) => (output += chunk.toString()));
          cli.stderr?.on("data", (chunk) => (output += chunk.toString()));

          let captured: Record<string, string | undefined> = {};
          for (let i = 0; i < 40; i++) {
            try {
              captured = JSON.parse(fs.readFileSync(capturePath, "utf-8"));
            } catch {
              captured = {};
            }
            if (captured.netbirdUrl && captured.localtunnelUrl) break;
            await new Promise((resolve) => setTimeout(resolve, 250));
          }

          for (let i = 0; i < 40; i++) {
            if (
              output.includes("NetBird -> https://stub-netbird.netbird.cloud") &&
              output.includes("localtunnel -> https://stub-lt.loca.lt")
            ) {
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 100));
          }

          expect(output).toContain("NetBird -> https://stub-netbird.netbird.cloud");
          expect(output).toContain("localtunnel -> https://stub-lt.loca.lt");
          expect(captured.netbirdUrl, output).toBe("https://stub-netbird.netbird.cloud");
          expect(captured.localtunnelUrl, output).toBe("https://stub-lt.loca.lt");
          expect(captured.netbirdFlag).toBeUndefined();
          expect(captured.localtunnelFlag).toBeUndefined();
          expect(captured.viteAllowedHosts, output).toBe(".localhost");

          const ltEnv: { host?: string; args: string[] } = JSON.parse(
            fs.readFileSync(ltEnvPath, "utf-8")
          );
          expect(ltEnv.host, output).toBeUndefined();
          expect(ltEnv.args).toEqual(["--port", expect.any(String)]);

          const bridgePort = Number(ltEnv.args[1]);
          expect(Number.isInteger(bridgePort), output).toBe(true);
          const fetchThroughBridge = () =>
            new Promise<{ host?: string; forwardedHost?: string }>((resolve, reject) => {
              const req = http.request(
                {
                  hostname: "127.0.0.1",
                  port: bridgePort,
                  path: "/",
                  headers: { host: "stub-lt.loca.lt" },
                },
                (res) => {
                  let body = "";
                  res.setEncoding("utf-8");
                  res.on("data", (chunk: string) => (body += chunk));
                  res.on("end", () => {
                    try {
                      resolve(JSON.parse(body));
                    } catch {
                      reject(new Error(`Bridge returned ${res.statusCode}: ${body}`));
                    }
                  });
                }
              );
              req.on("error", reject);
              req.end();
            });
          let forwarded: { host?: string; forwardedHost?: string } | undefined;
          for (let i = 0; i < 40; i++) {
            try {
              forwarded = await fetchThroughBridge();
              break;
            } catch {
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
          }
          expect(forwarded, output).toEqual({
            host: "myapp.localhost",
            forwardedHost: "stub-lt.loca.lt",
          });

          let route: { tunnels?: Record<string, { url?: string; pid?: number }> } | undefined;
          for (let i = 0; i < 40; i++) {
            let routes: Array<{
              hostname: string;
              tunnels?: Record<string, { url?: string; pid?: number }>;
            }> = [];
            try {
              routes = JSON.parse(fs.readFileSync(routesPath, "utf-8"));
            } catch {
              routes = [];
            }
            route = routes.find((entry) => entry.hostname.startsWith("myapp"));
            if (route?.tunnels?.netbird && route.tunnels.localtunnel) break;
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
          expect(route?.tunnels).toEqual({
            netbird: { url: "https://stub-netbird.netbird.cloud", pid: expect.any(Number) },
            localtunnel: { url: "https://stub-lt.loca.lt", pid: expect.any(Number) },
          });
          expect(route).not.toHaveProperty("netbirdUrl");
        } finally {
          if (cli) await stopChild(cli);
          await stopChild(proxy.child);
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
      20_000
    );

    it.skipIf(process.platform === "win32")(
      "infers a Tailscale Service from a dotted app name",
      async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-dotted-service-"));
        const proxy = await startMockProxy(tmpDir);
        fs.writeFileSync(path.join(tmpDir, "proxy.port"), String(proxy.port));
        const log = path.join(tmpDir, "tailscale.log");
        try {
          const status = JSON.stringify({
            Self: { Capabilities: ["https"], Tags: ["tag:dev"] },
            CurrentTailnet: { MagicDNSEnabled: true, MagicDNSSuffix: "example.ts.net" },
          });
          fs.writeFileSync(
            path.join(tmpDir, "tailscale"),
            `#!/bin/sh\nprintf '%s\\n' "$*" >> "$PORTLESS_TEST_TAILSCALE_LOG"\nif [ "$1" = status ]; then printf '%s\\n' '${status}'; fi\n`,
            { mode: 0o755 }
          );
          const result = run(["--tailscale-service", "docs.myapp", process.execPath, "-e", ""], {
            env: {
              PORTLESS: undefined,
              PORTLESS_STATE_DIR: tmpDir,
              PORTLESS_PORT: String(proxy.port),
              PORTLESS_HTTPS: "0",
              PORTLESS_SYNC_HOSTS: "0",
              PORTLESS_TEST_TAILSCALE_LOG: log,
              PATH: `${tmpDir}${path.delimiter}${process.env.PATH ?? ""}`,
            },
          });
          expect(result.status, result.stderr).toBe(0);
          expect(fs.readFileSync(log, "utf-8")).toContain("--service=svc:docs-myapp");
        } finally {
          await stopChild(proxy.child);
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    );

    it.skipIf(process.platform === "win32")(
      "does not reuse parent PORTLESS_NGROK_URL or pinned URL on nested portless runs",
      async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-nested-ngrok-"));
        const proxy = await startMockProxy(tmpDir);
        fs.writeFileSync(path.join(tmpDir, "proxy.port"), String(proxy.port));
        const log = path.join(tmpDir, "ngrok.log");
        const childScript = path.join(tmpDir, "child.mjs");
        try {
          fs.writeFileSync(
            path.join(tmpDir, "ngrok"),
            [
              "#!/bin/sh",
              'if [ "$1" = version ]; then exit 0; fi',
              'printf "%s\\n" "$*" >> "$PORTLESS_TEST_NGROK_LOG"',
              'case "$*" in',
              '  *"--url=https://outer.ngrok.dev"*)',
              '    if [ -f "$PORTLESS_TEST_NGROK_LOCK" ]; then echo "ERROR: URL already in use" >&2; exit 1; fi',
              '    : > "$PORTLESS_TEST_NGROK_LOCK"',
              "    echo 't=1 lvl=info msg=\"started tunnel\" addr=http://127.0.0.1:4000 url=https://outer.ngrok.dev'",
              "    ;;",
              "  *)",
              "    echo 't=1 lvl=info msg=\"started tunnel\" addr=http://127.0.0.1:4001 url=https://nested-random.ngrok.app'",
              "    ;;",
              "esac",
              "exec sleep 30",
              "",
            ].join("\n"),
            { mode: 0o755 }
          );
          fs.writeFileSync(
            childScript,
            [
              'import { execFileSync } from "node:child_process";',
              'if (process.env.PORTLESS_NGROK_URL !== "https://outer.ngrok.dev") throw new Error("missing output URL");',
              'if (process.env.PORTLESS_NGROK !== undefined) throw new Error("leaked PORTLESS_NGROK");',
              'if (process.env.PORTLESS_NGROK_CUSTOM_URL !== undefined) throw new Error("leaked custom URL");',
              'const localOut = execFileSync(process.execPath, [process.env.PORTLESS_TEST_CLI, "inner-local", process.execPath, "-e", "console.log(process.env.PORTLESS_NGROK_URL ?? \'none\')"], { encoding: "utf-8" });',
              'const sharedOut = execFileSync(process.execPath, [process.env.PORTLESS_TEST_CLI, "inner-shared", "--ngrok", process.execPath, "-e", "console.log(process.env.PORTLESS_NGROK_URL)"], { encoding: "utf-8" });',
              'process.stdout.write(localOut.trim() + "|" + sharedOut.trim());',
              "",
            ].join("\n")
          );
          const result = run(
            ["outer", "--ngrok-url", "https://outer.ngrok.dev", process.execPath, childScript],
            {
              env: {
                PORTLESS: undefined,
                PORTLESS_STATE_DIR: tmpDir,
                PORTLESS_PORT: String(proxy.port),
                PORTLESS_HTTPS: "0",
                PORTLESS_SYNC_HOSTS: "0",
                PORTLESS_TEST_CLI: CLI_PATH,
                PORTLESS_TEST_NGROK_LOG: log,
                PORTLESS_TEST_NGROK_LOCK: path.join(tmpDir, "outer.lock"),
                PATH: `${tmpDir}${path.delimiter}${process.env.PATH ?? ""}`,
              },
            }
          );
          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout.trim()).toBe("none|https://nested-random.ngrok.app");
          const lines = fs.readFileSync(log, "utf-8").trim().split("\n");
          expect(lines).toHaveLength(2);
          expect(lines[0]).toContain("--url=https://outer.ngrok.dev");
          expect(lines[1]).not.toContain("--url=");
        } finally {
          await stopChild(proxy.child);
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    );

    it.each([
      {
        args: ["--funnel", "--tailscale-service"],
        message: "--funnel cannot be combined with --tailscale-service.",
      },
      {
        args: ["--tailscale-port", "8443", "--tailscale-service=api"],
        message: "--tailscale-port cannot be combined with --tailscale-service.",
      },
    ])("rejects incompatible sharing flags $args", ({ args, message }) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-share-conflict-"));
      try {
        const result = run([...args, "myapp", "echo", "hello"], {
          env: { PORTLESS: undefined, PORTLESS_STATE_DIR: tmpDir },
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(message);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("--tailscale flag", () => {
    let emptyPathDir: string;

    beforeEach(() => {
      emptyPathDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-no-ts-path-"));
    });

    afterEach(() => {
      fs.rmSync(emptyPathDir, { recursive: true, force: true });
    });

    it("shows --tailscale in help output", () => {
      const { status, stdout } = run(["--help"]);
      expect(status).toBe(0);
      expect(stdout).toContain("--tailscale");
      expect(stdout).toContain("--funnel");
    });

    it("fails with actionable message when tailscale is not installed", () => {
      const { status, stderr } = run(["--tailscale", "myapp", "echo", "hello"], {
        env: { PATH: emptyPathDir },
      });
      expect(status).toBe(1);
      expect(stderr).toContain("Tailscale");
    });

    it("fails with --funnel when tailscale is not installed", () => {
      const { status, stderr } = run(["--funnel", "myapp", "echo", "hello"], {
        env: { PATH: emptyPathDir },
      });
      expect(status).toBe(1);
      expect(stderr).toContain("Tailscale");
    });

    it("accepts PORTLESS_TAILSCALE=1 env var", () => {
      const { status, stderr } = run(["myapp", "echo", "hello"], {
        env: { PORTLESS_TAILSCALE: "1", PATH: emptyPathDir },
      });
      expect(status).toBe(1);
      expect(stderr).toContain("Tailscale");
    });

    it("accepts --tailscale after app name", () => {
      const { status, stderr } = run(["myapp", "--tailscale", "echo", "hello"], {
        env: { PATH: emptyPathDir },
      });
      expect(status).toBe(1);
      expect(stderr).toContain("Tailscale");
    });

    it("accepts --tailscale in run subcommand", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-cli-ts-run-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ name: "test-app" }));
        const { status, stderr } = run(["run", "--tailscale", "echo", "hello"], {
          cwd: tmpDir,
          env: { PATH: emptyPathDir },
        });
        expect(status).toBe(1);
        expect(stderr).toContain("Tailscale");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("--ngrok flag", () => {
    let emptyPathDir: string;

    beforeEach(() => {
      emptyPathDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-no-ngrok-path-"));
    });

    afterEach(() => {
      fs.rmSync(emptyPathDir, { recursive: true, force: true });
    });

    it("shows --ngrok in help output", () => {
      const { status, stdout } = run(["--help"]);
      expect(status).toBe(0);
      expect(stdout).toContain("--ngrok");
    });

    it("fails with actionable message when ngrok is not installed", () => {
      const { status, stderr } = run(["--ngrok", "myapp", "echo", "hello"], {
        env: { PATH: emptyPathDir },
      });
      expect(status).toBe(1);
      expect(stderr).toContain("ngrok CLI not found");
    });

    it("accepts PORTLESS_NGROK=1 env var", () => {
      const { status, stderr } = run(["myapp", "echo", "hello"], {
        env: { PORTLESS_NGROK: "1", PATH: emptyPathDir },
      });
      expect(status).toBe(1);
      expect(stderr).toContain("ngrok CLI not found");
    });

    it("accepts --ngrok after app name", () => {
      const { status, stderr } = run(["myapp", "--ngrok", "echo", "hello"], {
        env: { PATH: emptyPathDir },
      });
      expect(status).toBe(1);
      expect(stderr).toContain("ngrok CLI not found");
    });

    it("accepts --ngrok in run subcommand", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-cli-ngrok-run-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ name: "test-app" }));
        const { status, stderr } = run(["run", "--ngrok", "echo", "hello"], {
          cwd: tmpDir,
          env: { PATH: emptyPathDir },
        });
        expect(status).toBe(1);
        expect(stderr).toContain("ngrok CLI not found");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe.skipIf(process.platform === "win32")("tunnel status streams", () => {
    it.each([
      {
        name: "tailscale",
        appArgs: ["--tailscale", "myapp"],
        writeBinary: (dir: string) => {
          fs.writeFileSync(
            path.join(dir, "tailscale"),
            [
              "#!/bin/sh",
              'case "$1" in',
              "  version) echo 1.80.0 ;;",
              '  status) printf \'%s\\n\' \'{"Self":{"DNSName":"portless-test.tail1234.ts.net.","Capabilities":["https"]}}\' ;;',
              '  serve) if [ "$2" = status ]; then echo "{}"; fi ;;',
              "esac",
              "exit 0",
              "",
            ].join("\n"),
            { mode: 0o755 }
          );
        },
        tunnelLine: "Tailscale -> https://portless-test.tail1234.ts.net",
        statusLine: "accessible from your tailnet",
      },
      {
        name: "ngrok",
        appArgs: ["--ngrok", "myapp"],
        writeBinary: (dir: string) => {
          fs.writeFileSync(
            path.join(dir, "ngrok"),
            [
              "#!/bin/sh",
              'case "$1" in',
              "  version) echo 3.0.0 ;;",
              "  http)",
              '    echo "t=0 lvl=info msg=started-tunnel url=https://portless-test.ngrok-free.app"',
              "    while true; do sleep 1; done ;;",
              "esac",
              "exit 0",
              "",
            ].join("\n"),
            { mode: 0o755 }
          );
        },
        tunnelLine: "ngrok -> https://portless-test.ngrok-free.app",
        statusLine: "accessible from the public internet via ngrok",
      },
    ])(
      "reports the $name tunnel on stderr and leaves child stdout alone",
      async ({ appArgs, writeBinary, tunnelLine, statusLine }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-tunnel-streams-"));
        const binDir = path.join(tmpDir, "bin");
        fs.mkdirSync(binDir);
        const proxy = await startMockProxy(tmpDir);
        try {
          fs.writeFileSync(path.join(tmpDir, "proxy.port"), proxy.port.toString());
          writeBinary(binDir);
          const sentinel = "child-stdout-sentinel";
          const { status, stdout, stderr } = run(
            [...appArgs, process.execPath, "-e", `process.stdout.write("${sentinel}\\n")`],
            {
              env: {
                PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
                PORTLESS_STATE_DIR: tmpDir,
                PORTLESS_HTTPS: "0",
                PORTLESS: undefined,
              },
            }
          );
          expect(status).toBe(0);
          expect(stdout).toBe(`${sentinel}\n`);
          expect(stderr).toContain(tunnelLine);
          expect(stderr).toContain(statusLine);
        } finally {
          await stopChild(proxy.child);
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    );
  });

  describe("--cloudflare flag", () => {
    it("fails with actionable message when cloudflared is not installed", () => {
      const emptyPathDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-no-cloudflared-"));
      try {
        for (const [args, env] of [
          [["myapp", "--cloudflare", "echo", "hi"], {}],
          [["myapp", "echo", "hi"], { PORTLESS_CLOUDFLARE: "1" }],
          [["run", "--cloudflare", "echo", "hi"], {}],
        ] as const) {
          const result = run([...args], { env: { ...env, PATH: emptyPathDir } });
          expect(result.status).toBe(1);
          expect(result.stderr).toContain("cloudflared CLI not found");
        }
      } finally {
        fs.rmSync(emptyPathDir, { recursive: true, force: true });
      }
    });
  });

  describe("multi-app worktree routing (issue #269)", () => {
    it.each([{ noWorktree: false }, { noWorktree: true }])(
      "applies worktree naming to every app unless disabled (noWorktree=$noWorktree)",
      async ({ noWorktree }) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-multi-wt-"));
        const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-multi-state-"));
        const proxyPort = await getFreePort();
        const capFile = (name: string) => path.join(stateDir, `url-${name}.txt`);
        const readCap = (name: string) => {
          try {
            return fs.readFileSync(capFile(name), "utf-8");
          } catch {
            return "";
          }
        };
        let cli: ReturnType<typeof spawn> | undefined;

        try {
          fs.writeFileSync(
            path.join(root, "package.json"),
            JSON.stringify({
              name: "myrepo",
              private: true,
              packageManager: "npm@10.0.0",
              workspaces: ["packages/*"],
            })
          );

          // Root uses branch style; the leaf overrides it with last-segment.
          fs.writeFileSync(
            path.join(root, "portless.json"),
            JSON.stringify({ worktree: { prefix: "branch" } })
          );

          // Fake a git worktree on branch team-a/login via the filesystem
          // fallback (a .git file pointing at a gitdir whose HEAD is the branch).
          const gitdir = path.join(root, "fake-bare.git", "worktrees", "wt");
          fs.mkdirSync(gitdir, { recursive: true });
          fs.writeFileSync(path.join(gitdir, "HEAD"), "ref: refs/heads/team-a/login\n");
          fs.writeFileSync(path.join(root, ".git"), `gitdir: ${gitdir}\n`);

          // Each app's dev command records the URL portless assigned it via
          // PORTLESS_URL, then exits. Reading the captured URL (not routes.json)
          // is robust: a route is removed when its app exits, but the file stays.
          for (const name of ["web", "api"]) {
            const dir = path.join(root, "packages", name);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(
              path.join(dir, "capture.cjs"),
              `require("node:fs").writeFileSync(${JSON.stringify(capFile(name))}, process.env.PORTLESS_URL || "");\n`
            );
            fs.writeFileSync(
              path.join(dir, "package.json"),
              JSON.stringify({
                name,
                version: "0.0.0",
                scripts: { dev: "node capture.cjs" },
                portless: { proxy: true, worktree: { prefix: "branch" } },
              })
            );
          }
          fs.writeFileSync(
            path.join(root, "packages", "web", "portless.json"),
            JSON.stringify({ worktree: { prefix: "last-segment" } })
          );

          // Strip parent-only npm/pnpm vars so the spawned `npm run dev` is real
          // npm, not the vitest runner's pnpm (npm_execpath).
          const childEnv: Record<string, string | undefined> = { ...process.env };
          for (const key of Object.keys(childEnv)) {
            if (key.startsWith("npm_") || key.startsWith("PNPM_")) delete childEnv[key];
          }
          childEnv.PORTLESS_STATE_DIR = stateDir;
          childEnv.PORTLESS_PORT = proxyPort.toString();
          childEnv.PORTLESS_HTTPS = "0";
          childEnv.NO_COLOR = "1";
          if (noWorktree) childEnv.PORTLESS_PREFIX = "shell";
          else delete childEnv.PORTLESS_PREFIX;

          let output = "";
          cli = spawn(process.execPath, [CLI_PATH, ...(noWorktree ? ["--no-worktree"] : [])], {
            cwd: root,
            env: childEnv,
            stdio: ["ignore", "pipe", "pipe"],
          });
          cli.stdout?.on("data", (chunk) => (output += chunk.toString()));
          cli.stderr?.on("data", (chunk) => (output += chunk.toString()));

          // Poll generously: on slow CI, proxy boot plus two sequential
          // `npm run dev` spawns can take a while.
          for (let i = 0; i < 60; i++) {
            if (readCap("web") && readCap("api")) break;
            await new Promise((resolve) => setTimeout(resolve, 500));
          }

          const webUrl = readCap("web");
          const apiUrl = readCap("api");
          if (!webUrl || !apiUrl) {
            throw new Error(
              `capture incomplete (web=${JSON.stringify(webUrl)}, api=${JSON.stringify(apiUrl)}). CLI output:\n${output}`
            );
          }
          expect(webUrl).toBe(
            `http://${noWorktree ? "web.myrepo" : "login.web.myrepo"}.localhost:${proxyPort}`
          );
          expect(apiUrl).toBe(
            `http://${noWorktree ? "api.myrepo" : "team-a-login.api.myrepo"}.localhost:${proxyPort}`
          );

          const got = run(["get", "web.myrepo", ...(noWorktree ? ["--no-worktree"] : [])], {
            cwd: path.join(root, "packages", "web"),
            env: {
              PORTLESS_STATE_DIR: stateDir,
              PORTLESS_PORT: proxyPort.toString(),
              PORTLESS_HTTPS: "0",
              PORTLESS_PREFIX: noWorktree ? "shell" : undefined,
            },
          });
          expect(got.status).toBe(0);
          expect(got.stdout.trim()).toBe(webUrl);
        } finally {
          if (cli) await stopChild(cli);
          run(["proxy", "stop"], {
            env: { PORTLESS_STATE_DIR: stateDir, PORTLESS_HTTPS: "0" },
          });
          fs.rmSync(root, { recursive: true, force: true });
          fs.rmSync(stateDir, { recursive: true, force: true });
        }
      },
      60_000
    );
  });

  describe("multi-app app port precedence", () => {
    it.skipIf(process.platform === "win32")(
      "gives a multi-app package its portless.json appPort and lets PORTLESS_APP_PORT override it",
      async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-multi-port-"));
        const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-multi-port-state-"));
        const proxyPort = await getFreePort();
        const configPort = await getFreePort();
        let envPort = await getFreePort();
        while (envPort === configPort || envPort === proxyPort) envPort = await getFreePort();
        const capturePath = path.join(stateDir, "port.txt");
        let cli: ReturnType<typeof spawn> | undefined;

        try {
          fs.writeFileSync(
            path.join(root, "package.json"),
            JSON.stringify({
              name: "myrepo",
              private: true,
              packageManager: "npm@10.0.0",
              workspaces: ["packages/*"],
            })
          );
          const dir = path.join(root, "packages", "web");
          const binDir = path.join(dir, "node_modules", ".bin");
          fs.mkdirSync(binDir, { recursive: true });
          fs.writeFileSync(
            path.join(binDir, "vite"),
            `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(capturePath)}, [process.env.PORT, ...process.argv.slice(2)].join(" "));\n`,
            { mode: 0o755 }
          );
          fs.writeFileSync(
            path.join(dir, "package.json"),
            JSON.stringify({ name: "web", version: "0.0.0", scripts: { dev: "vite" } })
          );
          fs.writeFileSync(
            path.join(dir, "portless.json"),
            JSON.stringify({ appPort: configPort, proxy: true })
          );

          const childEnv: Record<string, string | undefined> = { ...process.env };
          for (const key of Object.keys(childEnv)) {
            if (key.startsWith("npm_") || key.startsWith("PNPM_")) delete childEnv[key];
          }
          childEnv.PORTLESS_STATE_DIR = stateDir;
          childEnv.PORTLESS_PORT = proxyPort.toString();
          childEnv.PORTLESS_HTTPS = "0";
          childEnv.PORTLESS_APP_PORT = envPort.toString();
          childEnv.NO_COLOR = "1";
          delete childEnv.PORTLESS_PREFIX;

          let output = "";
          cli = spawn(process.execPath, [CLI_PATH], {
            cwd: root,
            env: childEnv,
            stdio: ["ignore", "pipe", "pipe"],
          });
          cli.stdout?.on("data", (chunk) => (output += chunk.toString()));
          cli.stderr?.on("data", (chunk) => (output += chunk.toString()));

          let captured = "";
          for (let i = 0; i < 60; i++) {
            try {
              captured = fs.readFileSync(capturePath, "utf-8");
            } catch {
              captured = "";
            }
            if (captured) break;
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
          expect(captured, output).toBe(
            `${envPort} --port ${envPort} --strictPort --host 127.0.0.1`
          );

          await stopChild(cli);
          cli = undefined;
          fs.rmSync(capturePath, { force: true });
          delete childEnv.PORTLESS_APP_PORT;
          output = "";
          cli = spawn(process.execPath, [CLI_PATH], {
            cwd: root,
            env: childEnv,
            stdio: ["ignore", "pipe", "pipe"],
          });
          cli.stdout?.on("data", (chunk) => (output += chunk.toString()));
          cli.stderr?.on("data", (chunk) => (output += chunk.toString()));

          captured = "";
          for (let i = 0; i < 60; i++) {
            try {
              captured = fs.readFileSync(capturePath, "utf-8");
            } catch {
              captured = "";
            }
            if (captured) break;
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
          expect(captured, output).toBe(
            `${configPort} --port ${configPort} --strictPort --host 127.0.0.1`
          );
        } finally {
          if (cli) await stopChild(cli);
          run(["proxy", "stop"], { env: { PORTLESS_STATE_DIR: stateDir, PORTLESS_HTTPS: "0" } });
          fs.rmSync(root, { recursive: true, force: true });
          fs.rmSync(stateDir, { recursive: true, force: true });
        }
      },
      60_000
    );
    it("refuses PORTLESS_APP_PORT when several apps would start", () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-multi-port-ambiguous-"));
      const stateDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "portless-multi-port-ambiguous-state-")
      );
      try {
        fs.writeFileSync(
          path.join(root, "package.json"),
          JSON.stringify({
            name: "myrepo",
            private: true,
            packageManager: "npm@10.0.0",
            workspaces: ["packages/*"],
          })
        );
        for (const name of ["web", "api"]) {
          const dir = path.join(root, "packages", name);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(
            path.join(dir, "package.json"),
            JSON.stringify({ name, version: "0.0.0", scripts: { dev: "node noop.cjs" } })
          );
          fs.writeFileSync(path.join(dir, "portless.json"), JSON.stringify({ proxy: true }));
          fs.writeFileSync(path.join(dir, "noop.cjs"), "setTimeout(() => {}, 5000);\n");
        }

        const childEnv: Record<string, string | undefined> = { ...process.env };
        for (const key of Object.keys(childEnv)) {
          if (key.startsWith("npm_") || key.startsWith("PNPM_")) delete childEnv[key];
        }
        childEnv.PORTLESS_STATE_DIR = stateDir;
        childEnv.PORTLESS_HTTPS = "0";
        childEnv.PORTLESS_APP_PORT = "45678";
        childEnv.NO_COLOR = "1";
        delete childEnv.PORTLESS_PREFIX;

        const result = spawnSync(process.execPath, [CLI_PATH], {
          encoding: "utf-8",
          timeout: 15_000,
          cwd: root,
          env: childEnv,
        });

        expect(result.status).toBe(2);
        expect(result.stderr).toContain("PORTLESS_APP_PORT sets one port");
        expect(result.stderr).toContain("2 apps");
        expect(result.stderr).not.toContain("Proxy is running");
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    });
  });

  describe("app port strategy and range", () => {
    let stateDir: string;
    let proxy: Awaited<ReturnType<typeof startMockProxy>>;

    beforeEach(async () => {
      stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-app-port-"));
      proxy = await startMockProxy(stateDir);
      fs.writeFileSync(path.join(stateDir, "proxy.port"), String(proxy.port));
    });

    afterEach(async () => {
      await stopChild(proxy.child);
      fs.rmSync(stateDir, { recursive: true, force: true });
    });

    const appEnv = (extra: Record<string, string | undefined> = {}) => {
      const env: Record<string, string | undefined> = { ...process.env };
      for (const key of Object.keys(env)) {
        if (key.startsWith("npm_") || key.startsWith("PNPM_")) delete env[key];
      }
      env.PORTLESS_STATE_DIR = stateDir;
      env.PORTLESS_HTTPS = "0";
      env.PORTLESS_SYNC_HOSTS = "0";
      env.PORTLESS_PREFIX = "";
      env.PORTLESS = undefined;
      env.PORTLESS_QUIET = undefined;
      env.NO_COLOR = "1";
      return { ...env, ...extra };
    };

    it("assigns the bottom sequential port and the next port to a concurrent app", async () => {
      const [min, max] = await freeConsecutiveRange(2);
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-sequential-"));
      const firstDir = path.join(root, "first");
      const secondDir = path.join(root, "second");
      const holdScript = path.join(root, "hold.cjs");
      const onceScript = path.join(root, "once.cjs");
      const config = { appPortStrategy: "sequential", appPortRange: [min, max] };
      fs.mkdirSync(firstDir);
      fs.mkdirSync(secondDir);
      fs.writeFileSync(path.join(firstDir, "portless.json"), JSON.stringify(config));
      fs.writeFileSync(path.join(secondDir, "portless.json"), JSON.stringify(config));
      fs.writeFileSync(holdScript, "setInterval(() => {}, 1000);\n");
      fs.writeFileSync(onceScript, "console.log(process.env.PORT);\n");
      let first: ReturnType<typeof spawn> | undefined;
      try {
        first = spawn(
          process.execPath,
          [CLI_PATH, "run", "--name", "first", process.execPath, holdScript],
          { cwd: firstDir, env: appEnv(), stdio: ["ignore", "pipe", "pipe"] }
        );
        let firstStderr = "";
        first.stderr?.on("data", (chunk) => (firstStderr += chunk.toString()));
        for (let i = 0; i < 60 && !firstStderr.includes("Using port"); i++) {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        expect(firstStderr).toContain(`Using port ${min} (sequential in ${min}-${max})`);

        const second = run(["run", "--name", "second", process.execPath, onceScript], {
          cwd: secondDir,
          env: appEnv(),
        });
        expect(second.status, second.stderr).toBe(0);
        expect(second.stderr).toContain(`Using port ${min + 1} (sequential in ${min}-${max})`);
        expect(second.stdout.trim()).toBe(String(min + 1));
      } finally {
        if (first) await stopChild(first);
        fs.rmSync(root, { recursive: true, force: true });
      }
    }, 30_000);

    it("keeps a stable port across restarts and lets a fixed port win", async () => {
      const [min, max] = await freeConsecutiveRange(6);
      const fixedPort = await getFreePort();
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-stable-"));
      const scriptPath = path.join(dir, "port.cjs");
      fs.writeFileSync(scriptPath, "console.log(process.env.PORT);\n");
      fs.writeFileSync(
        path.join(dir, "portless.json"),
        JSON.stringify({ appPortStrategy: "sequential", appPortRange: [max, max] })
      );
      const strategyEnv = {
        PORTLESS_APP_PORT_STRATEGY: "stable",
        PORTLESS_APP_PORT_RANGE: `${min}-${max}`,
      };
      const banner = (stderr: string) => stderr.match(/Using port (\d+) \(([^)]+)\)/);
      try {
        const first = run(["run", "--name", "steady", process.execPath, scriptPath], {
          cwd: dir,
          env: appEnv(strategyEnv),
        });
        expect(first.status, first.stderr).toBe(0);
        expect(banner(first.stderr)?.[2]).toBe(`stable in ${min}-${max}`);
        const port = Number(banner(first.stderr)?.[1]);
        expect(port).toBeGreaterThanOrEqual(min);
        expect(port).toBeLessThanOrEqual(max);
        expect(first.stdout.trim()).toBe(String(port));

        const second = run(["run", "--name", "steady", process.execPath, scriptPath], {
          cwd: dir,
          env: appEnv(strategyEnv),
        });
        expect(second.status, second.stderr).toBe(0);
        expect(banner(second.stderr)?.[1]).toBe(String(port));

        const fixed = run(["run", "--name", "steady", process.execPath, scriptPath], {
          cwd: dir,
          env: appEnv({ ...strategyEnv, PORTLESS_APP_PORT: String(fixedPort) }),
        });
        expect(fixed.status, fixed.stderr).toBe(0);
        expect(fixed.stderr).toContain(`Using port ${fixedPort} (fixed)`);
        expect(fixed.stdout.trim()).toBe(String(fixedPort));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);

    it.skipIf(process.platform === "win32")(
      "stops the app it already started when a later app finds no free port",
      async () => {
        const [min, max] = await freeConsecutiveRange(1);
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-multi-rollback-"));
        const serverScript = [
          'const http = require("node:http");',
          'http.createServer((req, res) => res.end("ok")).listen(Number(process.env.PORT), "127.0.0.1");',
        ].join("\n");
        const portIsFree = (port: number) =>
          new Promise<boolean>((resolve) => {
            const server = net.createServer();
            server.once("error", () => resolve(false));
            server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
          });
        try {
          fs.writeFileSync(
            path.join(root, "package.json"),
            JSON.stringify({
              name: "rollback-workspace",
              private: true,
              packageManager: "npm@10.0.0",
              workspaces: ["packages/*"],
            })
          );
          fs.writeFileSync(
            path.join(root, "portless.json"),
            JSON.stringify({
              turbo: false,
              appPortStrategy: "sequential",
              appPortRange: [min, max],
            })
          );
          for (const name of ["api", "web"]) {
            const dir = path.join(root, "packages", name);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(
              path.join(dir, "package.json"),
              JSON.stringify({
                name,
                version: "0.0.0",
                scripts: { dev: "node server.cjs" },
                portless: { proxy: true },
              })
            );
            fs.writeFileSync(path.join(dir, "server.cjs"), `${serverScript}\n`);
          }

          const result = spawnSync(process.execPath, [CLI_PATH], {
            encoding: "utf-8",
            timeout: 20_000,
            cwd: root,
            env: appEnv(),
          });

          expect(result.status, result.stderr).toBe(1);
          expect(result.stderr).toContain(`No free port found in range ${min}-${max}`);
          const routes = JSON.parse(
            fs.readFileSync(path.join(stateDir, "routes.json"), "utf-8")
          ) as unknown[];
          expect(routes).toEqual([]);
          await expect(portIsFree(min)).resolves.toBe(true);
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      },
      30_000
    );

    it.skipIf(process.platform === "win32")(
      "kills a grandchild server that ignores SIGTERM when its wrapper exits during rollback",
      async () => {
        const [min, max] = await freeConsecutiveRange(1);
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-multi-grandchild-"));
        const binDir = path.join(root, "bin");
        const grandchildPidFile = path.join(root, "grandchild.pid");
        fs.mkdirSync(binDir, { recursive: true });
        const portIsFree = (port: number) =>
          new Promise<boolean>((resolve) => {
            const server = net.createServer();
            server.once("error", () => resolve(false));
            server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
          });
        const isAlive = (pid: number): boolean => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        };
        try {
          fs.writeFileSync(
            path.join(binDir, "npm"),
            [
              "#!/bin/sh",
              "trap '' TERM",
              `(sleep 0.1; exec "${process.execPath}" server.cjs >/dev/null 2>&1) &`,
              `while [ ! -s ${JSON.stringify(grandchildPidFile)} ]; do sleep 0.01; done`,
              "exit 0",
            ].join("\n") + "\n",
            { mode: 0o755 }
          );
          fs.writeFileSync(
            path.join(root, "package.json"),
            JSON.stringify({
              name: "grandchild-workspace",
              private: true,
              packageManager: "npm@10.0.0",
              workspaces: ["packages/*"],
            })
          );
          fs.writeFileSync(
            path.join(root, "portless.json"),
            JSON.stringify({
              turbo: false,
              appPortStrategy: "sequential",
              appPortRange: [min, max],
            })
          );
          const stubbornServer = [
            'const fs = require("node:fs");',
            'const http = require("node:http");',
            'process.on("SIGTERM", () => {});',
            "http",
            '  .createServer((req, res) => res.end("ok"))',
            '  .listen(Number(process.env.PORT), "127.0.0.1", () => {',
            `    fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid));`,
            "  });",
          ].join("\n");
          for (const name of ["api", "web"]) {
            const dir = path.join(root, "packages", name);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(
              path.join(dir, "package.json"),
              JSON.stringify({
                name,
                version: "0.0.0",
                scripts: { dev: "node server.cjs" },
                portless: { proxy: true },
              })
            );
            fs.writeFileSync(path.join(dir, "server.cjs"), `${stubbornServer}\n`);
          }

          const env = appEnv({ PATH: `${binDir}:${process.env.PATH ?? ""}` });
          const result = spawnSync(process.execPath, [CLI_PATH], {
            encoding: "utf-8",
            timeout: 20_000,
            cwd: root,
            env,
          });

          expect(result.status, result.stderr).toBe(1);
          expect(result.stderr).toContain(`No free port found in range ${min}-${max}`);
          const routes = JSON.parse(
            fs.readFileSync(path.join(stateDir, "routes.json"), "utf-8")
          ) as unknown[];
          expect(routes).toEqual([]);
          expect(fs.existsSync(grandchildPidFile)).toBe(true);
          const grandchildPid = Number(fs.readFileSync(grandchildPidFile, "utf-8").trim());
          expect(isAlive(grandchildPid)).toBe(false);
          await expect(portIsFree(min)).resolves.toBe(true);
        } finally {
          if (fs.existsSync(grandchildPidFile)) {
            const pid = Number(fs.readFileSync(grandchildPidFile, "utf-8").trim());
            if (pid > 1 && isAlive(pid)) {
              try {
                process.kill(pid, "SIGKILL");
              } catch {
                void 0;
              }
            }
          }
          fs.rmSync(root, { recursive: true, force: true });
        }
      },
      30_000
    );

    it("rejects a config that sets both appPort and appPortStrategy", () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-app-port-invalid-"));
      try {
        fs.writeFileSync(
          path.join(dir, "portless.json"),
          JSON.stringify({ appPort: 4321, appPortStrategy: "stable" })
        );
        const result = run(["get", "app"], { cwd: dir, env: appEnv() });
        expect(result.status).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain(
          '"appPort" fixes the port, so "appPortStrategy" has nothing to decide'
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("multi-app script selection", () => {
    it("lets --script override a per-app script and keeps the app script otherwise", async () => {
      const proxyPort = await getFreePort();
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-multi-script-"));
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-multi-script-state-"));
      const marks = path.join(root, "marks.txt");
      const readMarks = () => fs.readFileSync(marks, "utf-8").split("\n").filter(Boolean).sort();

      try {
        fs.writeFileSync(
          path.join(root, "package.json"),
          JSON.stringify({
            name: "myrepo",
            private: true,
            packageManager: "npm@10.0.0",
            workspaces: ["packages/*"],
          })
        );
        // Both apps pin "start": web in the root apps map, api in its own
        // portless config. Neither may beat an explicit --script.
        fs.writeFileSync(
          path.join(root, "portless.json"),
          JSON.stringify({ apps: { "packages/web": { script: "start", proxy: false } } })
        );
        for (const name of ["web", "api"]) {
          const dir = path.join(root, "packages", name);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(
            path.join(dir, "mark.cjs"),
            `require("node:fs").appendFileSync(process.env.MARK_FILE, "${name}:" + process.argv[2] + "\\n");\n`
          );
          fs.writeFileSync(
            path.join(dir, "package.json"),
            JSON.stringify({
              name,
              version: "0.0.0",
              scripts: { dev: "node mark.cjs dev", start: "node mark.cjs start" },
              portless: { proxy: false, ...(name === "api" ? { script: "start" } : {}) },
            })
          );
        }

        // Strip parent-only npm/pnpm vars so the spawned `npm run <script>` is
        // real npm, not the vitest runner's pnpm (npm_execpath).
        const childEnv: Record<string, string | undefined> = { ...process.env };
        for (const key of Object.keys(childEnv)) {
          if (key.startsWith("npm_") || key.startsWith("PNPM_")) delete childEnv[key];
        }
        childEnv.PORTLESS_STATE_DIR = stateDir;
        childEnv.PORTLESS_PORT = proxyPort.toString();
        childEnv.PORTLESS_HTTPS = "0";
        childEnv.NO_COLOR = "1";
        childEnv.MARK_FILE = marks;
        delete childEnv.PORTLESS_PREFIX;

        const runWorkspace = (args: string[]) => {
          fs.writeFileSync(marks, "");
          const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
            encoding: "utf-8",
            timeout: 45_000,
            cwd: root,
            env: childEnv,
          });
          return {
            status: result.status,
            marks: readMarks(),
            output: `${result.stdout}${result.stderr}`,
          };
        };

        const flagged = runWorkspace(["--script", "dev"]);
        expect(flagged.marks, flagged.output).toEqual(["api:dev", "web:dev"]);
        expect(flagged.status, flagged.output).toBe(0);

        const bare = runWorkspace([]);
        expect(bare.marks, bare.output).toEqual(["api:start", "web:start"]);
        expect(bare.status, bare.output).toBe(0);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    }, 60_000);
  });

  describe("multi-app package manager spawning", { timeout: 30_000 }, () => {
    it.each([
      { mode: "direct", pnpm: "local" },
      { mode: "direct", pnpm: "missing" },
      { mode: "Turbo", pnpm: "local" },
      { mode: "Turbo", pnpm: "missing" },
    ])("settles in $mode mode with pnpm $pnpm", async ({ mode, pnpm }) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-multi-pnpm-"));
      const stateDir = path.join(root, "state");
      let proxyChild: ReturnType<typeof spawn> | undefined;

      try {
        fs.mkdirSync(stateDir);
        const proxy = await startMockProxy(stateDir);
        proxyChild = proxy.child;
        fs.writeFileSync(path.join(stateDir, "proxy.port"), String(proxy.port));

        const nodeOnlyPath = path.join(root, "bin");
        const windows = process.platform === "win32";
        const nodePath = path.join(nodeOnlyPath, windows ? "node.exe" : "node");
        fs.mkdirSync(nodeOnlyPath);
        fs.copyFileSync(process.execPath, nodePath);
        fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
        fs.writeFileSync(
          path.join(root, "package.json"),
          JSON.stringify({ name: "myrepo", private: true, packageManager: "pnpm@11.1.3" })
        );
        if (mode === "Turbo") {
          fs.writeFileSync(path.join(root, "turbo.json"), JSON.stringify({ tasks: { dev: {} } }));
        }
        const packageDirs = ["web", "api"].map((name) => {
          const dir = path.join(root, "packages", name);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(
            path.join(dir, "package.json"),
            JSON.stringify({
              name,
              scripts: { dev: "node dev.cjs" },
              portless: { proxy: name === "web" },
            })
          );
          return dir;
        });
        const shimPath = path.join(root, "record-pnpm.cjs");
        if (pnpm === "local") {
          const binDir = path.join(root, "node_modules", ".bin");
          fs.mkdirSync(binDir, { recursive: true });
          fs.writeFileSync(
            shimPath,
            `require("node:fs").writeFileSync("pnpm-run.json", JSON.stringify(process.argv.slice(2)));\n`
          );
          fs.writeFileSync(
            path.join(binDir, windows ? "pnpm.cmd" : "pnpm"),
            windows
              ? '@echo off\r\nnode "%PORTLESS_TEST_PNPM_SHIM%" %*\r\n'
              : '#!/bin/sh\nexec node "$PORTLESS_TEST_PNPM_SHIM" "$@"\n',
            { mode: 0o755 }
          );
        }

        const env = { ...process.env };
        for (const key of Object.keys(env)) {
          if (/^(?:PATH$|PORTLESS(?:_|$)|npm_|pnpm_)/i.test(key)) delete env[key];
        }
        const minimalPath = windows
          ? [nodeOnlyPath, path.join(process.env.SystemRoot || "C:\\Windows", "System32")].join(
              path.delimiter
            )
          : nodeOnlyPath;
        Object.assign(env, {
          PATH: minimalPath,
          PORTLESS_STATE_DIR: stateDir,
          PORTLESS_PORT: String(proxy.port),
          PORTLESS_HTTPS: "0",
          PORTLESS_TEST_PNPM_SHIM: shimPath,
          NO_COLOR: "1",
        });
        const result = spawnSync(nodePath, [CLI_PATH], {
          cwd: root,
          env,
          encoding: "utf-8",
          timeout: 20_000,
        });
        const output = `${result.stdout}${result.stderr}`;
        expect(result.error, output).toBeUndefined();
        expect(output).not.toContain("Unhandled 'error' event");
        if (pnpm === "local") {
          expect(result.status, output).toBe(0);
          const invocationDirs = mode === "Turbo" ? [root] : packageDirs;
          const expectedArgs = mode === "Turbo" ? ["exec", "turbo", "run", "dev"] : ["run", "dev"];
          for (const dir of invocationDirs) {
            const invocation = fs.readFileSync(path.join(dir, "pnpm-run.json"), "utf-8");
            expect(JSON.parse(invocation), output).toEqual(expectedArgs);
          }
        } else {
          expect(result.status, output).not.toBeNull();
          expect(result.status, output).not.toBe(0);
          expect(result.stderr).toContain("pnpm");
          if (mode === "direct") expect(result.stderr).toContain("2 apps exited with errors");
        }
        const routes = fs.readFileSync(path.join(stateDir, "routes.json"), "utf-8");
        expect(JSON.parse(routes), output).toEqual([]);
      } finally {
        if (proxyChild) await stopChild(proxyChild);
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
      }
    });
  });

  describe("zero-argument argument forwarding", () => {
    const args = ["--help", "--script", "start", "--prefix", "pr-1", "--marker", "one"];

    const writeApp = (dir: string, name: string, proxy = true, packageManager = "npm@10.0.0") => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({
          name,
          version: "0.0.0",
          packageManager,
          scripts: { dev: "node mark.cjs" },
          ...(proxy ? {} : { portless: { proxy: false } }),
        })
      );
      fs.writeFileSync(
        path.join(dir, "mark.cjs"),
        [
          'const fs = require("node:fs");',
          'const pkg = require("./package.json");',
          "fs.appendFileSync(process.env.MARK_FILE, `${pkg.name}:${JSON.stringify(process.argv.slice(2))}\\n`);",
        ].join("\n") + "\n"
      );
    };

    const childEnv = (markFile: string, extra: Record<string, string | undefined>) => {
      const env: Record<string, string | undefined> = { ...process.env };
      for (const key of Object.keys(env)) {
        if (key.startsWith("npm_") || key.startsWith("PNPM_")) delete env[key];
      }
      const repoBin = path.resolve(__dirname, "../../../node_modules/.bin");
      env.PATH = [repoBin, env.PATH].filter(Boolean).join(path.delimiter);
      delete env.PORTLESS;
      return { ...env, NO_COLOR: "1", MARK_FILE: markFile, ...extra };
    };

    const readMarks = (markFile: string): [string, string[]][] => {
      if (!fs.existsSync(markFile)) return [];
      return fs
        .readFileSync(markFile, "utf-8")
        .split("\n")
        .filter(Boolean)
        .map((line): [string, string[]] => {
          const separator = line.indexOf(":");
          return [line.slice(0, separator), JSON.parse(line.slice(separator + 1))];
        })
        .sort(([a], [b]) => a.localeCompare(b));
    };

    const spawnCli = (cwd: string, env: Record<string, string | undefined>, cliArgs: string[]) => {
      const result = spawnSync(process.execPath, [CLI_PATH, ...cliArgs], {
        encoding: "utf-8",
        timeout: 45_000,
        cwd,
        env,
      });
      return { status: result.status, output: `${result.stdout}${result.stderr}` };
    };

    const linkLocalTurbo = (root: string) => {
      const turboDir = path.resolve(__dirname, "../../../node_modules/turbo");
      const pkg = JSON.parse(fs.readFileSync(path.join(turboDir, "package.json"), "utf8"));
      const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin.turbo;
      fs.mkdirSync(path.join(root, "node_modules", ".bin"), { recursive: true });
      fs.symlinkSync(path.join(turboDir, bin), path.join(root, "node_modules", ".bin", "turbo"));
      fs.symlinkSync(turboDir, path.join(root, "node_modules", "turbo"), "dir");
    };

    it.skipIf(process.platform === "win32")(
      "links Turbo's real bin instead of the package-manager shim",
      () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-turbo-bin-"));
        try {
          linkLocalTurbo(root);
          const turboDir = path.resolve(__dirname, "../../../node_modules/turbo");
          const pkg = JSON.parse(fs.readFileSync(path.join(turboDir, "package.json"), "utf8"));
          const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin.turbo;
          const link = path.join(root, "node_modules", ".bin", "turbo");
          expect(fs.readlinkSync(link)).toBe(path.join(turboDir, bin));
          const result = spawnSync(process.execPath, [link, "--version"], { encoding: "utf-8" });
          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout.trim()).toBe(pkg.version);
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }
    );

    it.skipIf(process.platform === "win32")(
      "passes arguments after -- to the single app script through the npm separator",
      async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-args-"));
        const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-args-state-"));
        const markFile = path.join(root, "marks.txt");
        const proxyPort = await getFreePort();
        const env = childEnv(markFile, {
          PORTLESS_STATE_DIR: stateDir,
          PORTLESS_PORT: String(proxyPort),
          PORTLESS_HTTPS: "0",
        });

        try {
          writeApp(root, "args-app");
          const result = spawnCli(root, env, ["--", ...args]);
          expect(result.status, result.output).toBe(0);
          expect(readMarks(markFile), result.output).toEqual([["args-app", args]]);
        } finally {
          run(["proxy", "stop", "-p", String(proxyPort)], { env });
          fs.rmSync(root, { recursive: true, force: true });
          fs.rmSync(stateDir, { recursive: true, force: true });
        }
      },
      60_000
    );

    it.skipIf(process.platform === "win32")(
      "passes arguments after -- to the single app script with PORTLESS=0 through npm and pnpm",
      () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-args-skip-"));
        const markFile = path.join(root, "marks.txt");

        try {
          writeApp(root, "args-app");
          const npmResult = spawnCli(root, childEnv(markFile, { PORTLESS: "0" }), ["--", ...args]);
          expect(npmResult.status, npmResult.output).toBe(0);
          expect(readMarks(markFile), npmResult.output).toEqual([["args-app", args]]);

          fs.rmSync(markFile, { force: true });
          writeApp(root, "args-app", true, "pnpm@11.1.3");
          const pnpmResult = spawnCli(root, childEnv(markFile, { PORTLESS: "0" }), ["--", ...args]);
          expect(pnpmResult.status, pnpmResult.output).toBe(0);
          expect(readMarks(markFile), pnpmResult.output).toEqual([["args-app", args]]);
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      },
      30_000
    );

    it.skipIf(process.platform === "win32")(
      "passes arguments after -- to every workspace app",
      () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-args-ws-"));
        const markFile = path.join(root, "marks.txt");

        try {
          fs.writeFileSync(
            path.join(root, "package.json"),
            JSON.stringify({
              name: "args-workspace",
              private: true,
              packageManager: "npm@10.0.0",
              workspaces: ["packages/*"],
            })
          );
          writeApp(path.join(root, "packages", "web"), "web", false);
          writeApp(path.join(root, "packages", "api"), "api", false);
          const result = spawnCli(root, childEnv(markFile, {}), ["--", ...args]);
          expect(result.status, result.output).toBe(0);
          expect(readMarks(markFile), result.output).toEqual([
            ["api", args],
            ["web", args],
          ]);
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      },
      30_000
    );

    it.skipIf(process.platform === "win32")(
      "expands placeholders for every workspace app in direct spawn mode",
      async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-args-placeholders-"));
        const stateDir = fs.mkdtempSync(
          path.join(os.tmpdir(), "portless-args-placeholders-state-")
        );
        const markFile = path.join(root, "marks.txt");
        let proxyChild: ReturnType<typeof spawn> | undefined;

        try {
          const proxy = await startMockProxy(stateDir);
          proxyChild = proxy.child;
          fs.writeFileSync(path.join(stateDir, "proxy.port"), String(proxy.port));
          fs.writeFileSync(
            path.join(root, "package.json"),
            JSON.stringify({
              name: "args-placeholders",
              private: true,
              packageManager: "npm@10.0.0",
              workspaces: ["packages/*"],
            })
          );
          fs.writeFileSync(path.join(root, "portless.json"), JSON.stringify({ turbo: false }));
          for (const name of ["web", "api"]) {
            const dir = path.join(root, "packages", name);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(
              path.join(dir, "package.json"),
              JSON.stringify({
                name,
                version: "0.0.0",
                scripts: { dev: "node capture.cjs" },
                portless: { proxy: true },
              })
            );
            fs.writeFileSync(
              path.join(dir, "capture.cjs"),
              [
                'const fs = require("node:fs");',
                'fs.writeFileSync("capture.json", JSON.stringify({',
                "  args: process.argv.slice(2),",
                "  env: { PORT: process.env.PORT, HOST: process.env.HOST, PORTLESS_URL: process.env.PORTLESS_URL },",
                "}));",
              ].join("\n") + "\n"
            );
          }

          const result = spawnCli(
            root,
            childEnv(markFile, {
              PORTLESS_STATE_DIR: stateDir,
              PORTLESS_HTTPS: "0",
            }),
            ["--", "--port", "{PORT}", "--host", "{HOST}", "--url", "{PORTLESS_URL}"]
          );
          expect(result.status, result.output).toBe(0);

          const ports = new Set<string | undefined>();
          for (const name of ["web", "api"]) {
            const capture = JSON.parse(
              fs.readFileSync(path.join(root, "packages", name, "capture.json"), "utf-8")
            ) as { args: string[]; env: Record<string, string | undefined> };
            expect(capture.args).toEqual([
              "--port",
              capture.env.PORT,
              "--host",
              "127.0.0.1",
              "--url",
              capture.env.PORTLESS_URL,
            ]);
            expect(capture.env.PORTLESS_URL).toBe(
              `http://${name}.args-placeholders.localhost:${proxy.port}`
            );
            ports.add(capture.env.PORT);
          }
          expect(ports.size).toBe(2);
        } finally {
          if (proxyChild) await stopChild(proxyChild);
          fs.rmSync(root, { recursive: true, force: true });
          fs.rmSync(stateDir, { recursive: true, force: true });
        }
      },
      45_000
    );

    it.skipIf(process.platform === "win32")(
      "passes arguments through a root Turbo script",
      () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-args-turbo-"));
        const markFile = path.join(root, "marks.txt");

        try {
          fs.writeFileSync(
            path.join(root, "package.json"),
            JSON.stringify({
              name: "args-turbo",
              private: true,
              packageManager: "npm@10.0.0",
              workspaces: ["packages/*"],
              scripts: { dev: "turbo dev" },
            })
          );
          fs.writeFileSync(
            path.join(root, "turbo.json"),
            JSON.stringify({ tasks: { dev: { cache: false, env: ["MARK_FILE"] } } })
          );
          writeApp(path.join(root, "packages", "web"), "web", false);
          writeApp(path.join(root, "packages", "api"), "api", false);
          const result = spawnCli(root, childEnv(markFile, {}), ["--", ...args]);
          expect(result.status, result.output).toBe(0);
          expect(readMarks(markFile), result.output).toEqual([
            ["api", args],
            ["web", args],
          ]);
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      },
      45_000
    );

    it.skipIf(process.platform === "win32")(
      "passes arguments through a root Turbo script when PORTLESS=0 skips portless",
      () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-args-turbo-skip-"));
        const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-args-turbo-skip-bin-"));
        const log = path.join(root, "turbo.log");

        try {
          fs.writeFileSync(
            path.join(root, "package.json"),
            JSON.stringify({
              name: "args-turbo-skip",
              private: true,
              packageManager: "npm@10.0.0",
              scripts: { dev: "turbo dev" },
            })
          );
          fs.writeFileSync(
            path.join(binDir, "turbo"),
            '#!/bin/sh\nprintf "%s\\n" "$*" >> "$STUB_LOG"\nexit 0\n',
            { mode: 0o755 }
          );

          const env = childEnv(log, {
            PORTLESS: "0",
            STUB_LOG: log,
            PATH: [binDir, process.env.PATH].filter(Boolean).join(path.delimiter),
          });
          const result = spawnCli(root, env, ["--", "--marker", "one"]);
          expect(result.status, result.output).toBe(0);
          expect(fs.readFileSync(log, "utf-8").trim()).toBe("dev -- --marker one");
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
          fs.rmSync(binDir, { recursive: true, force: true });
        }
      },
      30_000
    );

    it.skipIf(process.platform === "win32")(
      "passes arguments through wrapped Turbo root scripts",
      () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-args-turbo-wrap-"));
        const markFile = path.join(root, "marks.txt");

        const writeRoot = (
          packageManager: string,
          dev: string,
          extraScripts: Record<string, string> = {}
        ) => {
          const pnpm = packageManager.startsWith("pnpm");
          fs.writeFileSync(
            path.join(root, "package.json"),
            JSON.stringify({
              name: "args-turbo-wrap",
              private: true,
              packageManager,
              ...(pnpm ? {} : { workspaces: ["packages/*"] }),
              scripts: { dev, ...extraScripts },
            })
          );
          const workspaceFile = path.join(root, "pnpm-workspace.yaml");
          if (pnpm) {
            fs.writeFileSync(
              workspaceFile,
              "packages:\n  - packages/*\nverifyDepsBeforeRun: false\n"
            );
          } else {
            fs.rmSync(workspaceFile, { force: true });
          }
        };

        try {
          fs.writeFileSync(
            path.join(root, "turbo.json"),
            JSON.stringify({ tasks: { dev: { cache: false, env: ["MARK_FILE"] } } })
          );
          writeApp(path.join(root, "packages", "web"), "web", false);
          writeApp(path.join(root, "packages", "api"), "api", false);
          linkLocalTurbo(root);

          const cases: {
            packageManager: string;
            dev: string;
            scripts?: Record<string, string>;
            fixed?: string[];
          }[] = [
            { packageManager: "npm@10.0.0", dev: "npx turbo dev" },
            { packageManager: "npm@10.0.0", dev: "npm exec turbo dev" },
            { packageManager: "npm@10.0.0", dev: "npm exec turbo dev --" },
            { packageManager: "npm@10.0.0", dev: "turbo dev --" },
            {
              packageManager: "npm@10.0.0",
              dev: "npm run turbo-dev",
              scripts: { "turbo-dev": "turbo dev" },
            },
            {
              packageManager: "npm@10.0.0",
              dev: "npm run turbo-dev --",
              scripts: { "turbo-dev": "turbo dev" },
            },
            {
              packageManager: "npm@10.0.0",
              dev: "npm run turbo-dev",
              scripts: { "turbo-dev": "turbo dev -- --fixed" },
              fixed: ["--fixed"],
            },
            {
              packageManager: "npm@10.0.0",
              dev: "npm run turbo-dev --",
              scripts: { "turbo-dev": "turbo dev -- --fixed" },
              fixed: ["--fixed"],
            },
            {
              packageManager: "npm@10.0.0",
              dev: "FOO=1 npm run turbo-dev",
              scripts: { "turbo-dev": "turbo dev" },
            },
            {
              packageManager: "npm@10.0.0",
              dev: "FOO=1 npm run turbo-dev --",
              scripts: { "turbo-dev": "turbo dev" },
            },
            {
              packageManager: "npm@10.0.0",
              dev: "env FOO=1 npm run turbo-dev",
              scripts: { "turbo-dev": "turbo dev" },
            },
            { packageManager: "pnpm@11.1.3", dev: "pnpm exec turbo dev" },
            {
              packageManager: "pnpm@11.1.3",
              dev: "pnpm run turbo-dev",
              scripts: { "turbo-dev": "turbo dev" },
            },
            {
              packageManager: "pnpm@11.1.3",
              dev: "FOO=1 pnpm run turbo-dev",
              scripts: { "turbo-dev": "turbo dev" },
            },
            {
              packageManager: "pnpm@11.1.3",
              dev: "pnpm run turbo-dev --",
              scripts: { "turbo-dev": "turbo dev" },
            },
            {
              packageManager: "pnpm@11.1.3",
              dev: "pnpm run turbo-dev",
              scripts: { "turbo-dev": "turbo dev -- --fixed" },
              fixed: ["--fixed"],
            },
          ];

          for (const { packageManager, dev, scripts = {}, fixed = [] } of cases) {
            writeRoot(packageManager, dev, scripts);
            fs.rmSync(markFile, { force: true });
            const result = spawnCli(root, childEnv(markFile, {}), ["--", ...args]);
            expect(result.status, `${dev}: ${result.output}`).toBe(0);
            expect(readMarks(markFile), `${dev}: ${result.output}`).toEqual([
              ["api", [...fixed, ...args]],
              ["web", [...fixed, ...args]],
            ]);
          }
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      },
      90_000
    );

    it.skipIf(process.platform === "win32")(
      "keeps the root script's environment when forwarding through a nested script",
      () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-args-turbo-env-"));
        const markFile = path.join(root, "marks.txt");
        const forwarded = ["--marker", "one"];

        try {
          fs.writeFileSync(
            path.join(root, "package.json"),
            JSON.stringify({
              name: "args-turbo-env",
              private: true,
              packageManager: "npm@10.0.0",
              workspaces: ["packages/*"],
              scripts: { dev: "CUSTOM_ENV=root-value npm run turbo-dev", "turbo-dev": "turbo dev" },
            })
          );
          fs.writeFileSync(
            path.join(root, "turbo.json"),
            JSON.stringify({
              tasks: { dev: { cache: false, env: ["MARK_FILE", "CUSTOM_ENV"] } },
            })
          );
          for (const name of ["web", "api"]) {
            const dir = path.join(root, "packages", name);
            writeApp(dir, name, false);
            fs.writeFileSync(
              path.join(dir, "mark.cjs"),
              [
                'const fs = require("node:fs");',
                'const pkg = require("./package.json");',
                "fs.appendFileSync(process.env.MARK_FILE, `${pkg.name} env=${process.env.CUSTOM_ENV} args=${JSON.stringify(process.argv.slice(2))}\\n`);",
              ].join("\n") + "\n"
            );
          }
          linkLocalTurbo(root);

          const result = spawnCli(root, childEnv(markFile, {}), ["--", ...forwarded]);
          expect(result.status, result.output).toBe(0);
          expect(fs.readFileSync(markFile, "utf-8").trim().split("\n").sort()).toEqual([
            `api env=root-value args=${JSON.stringify(forwarded)}`,
            `web env=root-value args=${JSON.stringify(forwarded)}`,
          ]);
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      },
      45_000
    );

    it.skipIf(process.platform === "win32")(
      "passes arguments through direct Turbo when the root has no script",
      () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-args-turbo-direct-"));
        const markFile = path.join(root, "marks.txt");

        try {
          fs.writeFileSync(
            path.join(root, "package.json"),
            JSON.stringify({
              name: "args-turbo-direct",
              private: true,
              packageManager: "npm@10.0.0",
              workspaces: ["packages/*"],
            })
          );
          fs.writeFileSync(
            path.join(root, "turbo.json"),
            JSON.stringify({ tasks: { dev: { cache: false, env: ["MARK_FILE"] } } })
          );
          writeApp(path.join(root, "packages", "web"), "web", false);
          writeApp(path.join(root, "packages", "api"), "api", false);
          linkLocalTurbo(root);

          const result = spawnCli(root, childEnv(markFile, {}), ["--", ...args]);
          expect(result.status, result.output).toBe(0);
          expect(readMarks(markFile), result.output).toEqual([
            ["api", args],
            ["web", args],
          ]);
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      },
      45_000
    );

    it.skipIf(process.platform === "win32")(
      "runs turbo run dev directly when the root dev script re-enters portless",
      () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-args-turbo-portless-"));
        const markFile = path.join(root, "marks.txt");

        try {
          fs.writeFileSync(
            path.join(root, "package.json"),
            JSON.stringify({
              name: "args-turbo-portless",
              private: true,
              packageManager: "npm@10.0.0",
              workspaces: ["packages/*"],
              scripts: { dev: "portless" },
            })
          );
          fs.writeFileSync(
            path.join(root, "turbo.json"),
            JSON.stringify({ tasks: { dev: { cache: false, env: ["MARK_FILE"] } } })
          );
          writeApp(path.join(root, "packages", "web"), "web", false);
          writeApp(path.join(root, "packages", "api"), "api", false);
          linkLocalTurbo(root);

          const result = spawnCli(root, childEnv(markFile, {}), ["--", ...args]);
          expect(result.status, result.output).toBe(0);
          expect(result.output).not.toContain("already registered");
          expect(readMarks(markFile), result.output).toEqual([
            ["api", args],
            ["web", args],
          ]);
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      },
      45_000
    );

    it.skipIf(process.platform === "win32")(
      "rejects unsafe root scripts before forwarding arguments",
      () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-args-unsafe-"));
        const markFile = path.join(root, "marks.txt");
        const forwarded = ["--marker", "one"];

        const writeDev = (dev: string) => {
          fs.writeFileSync(
            path.join(root, "package.json"),
            JSON.stringify({
              name: "args-unsafe",
              private: true,
              packageManager: "npm@10.0.0",
              workspaces: ["packages/*"],
              scripts: { dev },
            })
          );
        };

        try {
          fs.writeFileSync(
            path.join(root, "turbo.json"),
            JSON.stringify({ tasks: { dev: { cache: false, env: ["MARK_FILE"] } } })
          );
          writeApp(path.join(root, "packages", "web"), "web", false);
          writeApp(path.join(root, "packages", "api"), "api", false);

          for (const [dev, recovery] of [
            [
              "turbo dev && node mark-root.cjs",
              'Change the root "dev" script to a single command, such as "turbo dev"',
            ],
            [
              "turbo dev # note",
              'Change the root "dev" script to a single command, such as "turbo dev"',
            ],
            ["node mark-root.cjs && node mark-root.cjs", "portless run <command> --marker one"],
          ]) {
            writeDev(dev);
            fs.rmSync(markFile, { force: true });
            const result = spawnCli(root, childEnv(markFile, {}), ["--", ...forwarded]);
            expect(result.status, `${dev}: ${result.output}`).toBe(2);
            expect(result.output, dev).toContain(
              'Cannot forward arguments through the "dev" root script. It has shell operators or a comment.'
            );
            expect(result.output, dev).toContain(recovery);
            expect(readMarks(markFile), result.output).toEqual([]);
          }
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      },
      30_000
    );

    it.skipIf(process.platform === "win32")(
      "rejects forwarded args through a compound script outside Turbo",
      () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-args-compound-"));
        const markFile = path.join(root, "marks.txt");
        const forwarded = ["--marker", "one"];
        try {
          fs.writeFileSync(
            path.join(root, "package.json"),
            JSON.stringify({
              name: "args-compound",
              scripts: { dev: "node a.cjs && node b.cjs" },
            })
          );
          fs.writeFileSync(
            path.join(root, "a.cjs"),
            `require("node:fs").appendFileSync(${JSON.stringify(markFile)}, "a\\n");\n`
          );
          fs.writeFileSync(
            path.join(root, "b.cjs"),
            `require("node:fs").appendFileSync(${JSON.stringify(markFile)}, "b:" + JSON.stringify(process.argv.slice(2)) + "\\n");\n`
          );

          for (const extra of [{ PORTLESS: "0" }, {}]) {
            fs.rmSync(markFile, { force: true });
            const result = spawnCli(root, childEnv(markFile, extra), ["--", ...forwarded]);
            expect(result.status, result.output).toBe(2);
            expect(result.output).toContain(
              'Cannot forward arguments through the "dev" script. It has shell operators or a comment.'
            );
            expect(readMarks(markFile), result.output).toEqual([]);
          }
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }
    );

    it.skipIf(process.platform === "win32")(
      "rejects forwarded args through a compound package script in a non-Turbo workspace",
      () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-args-compound-ws-"));
        const markFile = path.join(root, "marks.txt");
        const forwarded = ["--marker", "one"];
        try {
          fs.writeFileSync(
            path.join(root, "package.json"),
            JSON.stringify({
              name: "args-compound-ws",
              private: true,
              packageManager: "npm@10.0.0",
              workspaces: ["packages/*"],
            })
          );
          const dir = path.join(root, "packages", "web");
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(
            path.join(dir, "package.json"),
            JSON.stringify({
              name: "web",
              version: "0.0.0",
              scripts: { dev: "node a.cjs && node b.cjs" },
            })
          );
          fs.writeFileSync(
            path.join(dir, "a.cjs"),
            `require("node:fs").appendFileSync(${JSON.stringify(markFile)}, "a\\n");\n`
          );
          fs.writeFileSync(
            path.join(dir, "b.cjs"),
            `require("node:fs").appendFileSync(${JSON.stringify(markFile)}, "b:" + JSON.stringify(process.argv.slice(2)) + "\\n");\n`
          );

          const result = spawnCli(root, childEnv(markFile, {}), ["--", ...forwarded]);
          expect(result.status, result.output).toBe(2);
          expect(result.output).toContain(
            'Cannot forward arguments through the "dev" script. It has shell operators or a comment.'
          );
          expect(readMarks(markFile), result.output).toEqual([]);
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }
    );

    it.skipIf(process.platform === "win32")(
      "forwards args through a dev script that delegates via npm run and ignores compound leaf scripts in Turbo mode",
      () => {
        const single = fs.mkdtempSync(path.join(os.tmpdir(), "portless-args-delegated-"));
        const turboWs = fs.mkdtempSync(path.join(os.tmpdir(), "portless-args-turbo-leaf-"));
        const singleMarks = path.join(single, "marks.txt");
        const turboMarks = path.join(turboWs, "marks.txt");

        try {
          writeApp(single, "delegated-app");
          const singlePkg = JSON.parse(fs.readFileSync(path.join(single, "package.json"), "utf8"));
          singlePkg.scripts = { dev: "npm run start", start: singlePkg.scripts.dev };
          fs.writeFileSync(path.join(single, "package.json"), JSON.stringify(singlePkg));

          const singleResult = spawnCli(single, childEnv(singleMarks, { PORTLESS: "0" }), [
            "--",
            ...args,
          ]);
          expect(singleResult.status, singleResult.output).toBe(0);
          expect(readMarks(singleMarks), singleResult.output).toEqual([["delegated-app", args]]);

          fs.writeFileSync(
            path.join(turboWs, "package.json"),
            JSON.stringify({
              name: "args-turbo-leaf",
              private: true,
              packageManager: "npm@10.0.0",
              workspaces: ["packages/*"],
              scripts: { dev: "turbo run dev --filter=web" },
            })
          );
          fs.writeFileSync(
            path.join(turboWs, "turbo.json"),
            JSON.stringify({ tasks: { dev: { cache: false, env: ["MARK_FILE"] } } })
          );
          writeApp(path.join(turboWs, "packages", "web"), "web", false);
          const unusedDir = path.join(turboWs, "packages", "unused");
          fs.mkdirSync(unusedDir, { recursive: true });
          fs.writeFileSync(
            path.join(unusedDir, "package.json"),
            JSON.stringify({
              name: "unused",
              version: "0.0.0",
              scripts: { dev: "node a.cjs && node b.cjs" },
              portless: { proxy: false },
            })
          );
          linkLocalTurbo(turboWs);

          const turboResult = spawnCli(turboWs, childEnv(turboMarks, {}), ["--", ...args]);
          expect(turboResult.status, turboResult.output).toBe(0);
          expect(readMarks(turboMarks), turboResult.output).toEqual([["web", args]]);
        } finally {
          fs.rmSync(single, { recursive: true, force: true });
          fs.rmSync(turboWs, { recursive: true, force: true });
        }
      },
      45_000
    );

    it.skipIf(process.platform === "win32")(
      "passes arguments to a root script that does not run Turbo",
      () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-args-root-script-"));
        const markFile = path.join(root, "marks.txt");

        const writeRoot = (packageManager: string) => {
          fs.writeFileSync(
            path.join(root, "package.json"),
            JSON.stringify({
              name: "args-root-script",
              private: true,
              packageManager,
              workspaces: ["packages/*"],
              scripts: { dev: "node mark-root.cjs" },
            })
          );
          fs.writeFileSync(
            path.join(root, "mark-root.cjs"),
            [
              'const fs = require("node:fs");',
              "fs.appendFileSync(process.env.MARK_FILE, `root:${JSON.stringify(process.argv.slice(2))}\\n`);",
            ].join("\n") + "\n"
          );
        };

        try {
          writeRoot("npm@10.0.0");
          fs.writeFileSync(
            path.join(root, "turbo.json"),
            JSON.stringify({ tasks: { dev: { cache: false } } })
          );
          writeApp(path.join(root, "packages", "web"), "web", false);
          writeApp(path.join(root, "packages", "api"), "api", false);

          const npmResult = spawnCli(root, childEnv(markFile, {}), ["--", ...args]);
          expect(npmResult.status, npmResult.output).toBe(0);
          expect(readMarks(markFile), npmResult.output).toEqual([["root", args]]);

          fs.rmSync(markFile, { force: true });
          writeRoot("pnpm@11.1.3");
          const pnpmResult = spawnCli(root, childEnv(markFile, {}), ["--", ...args]);
          expect(pnpmResult.status, pnpmResult.output).toBe(0);
          expect(readMarks(markFile), pnpmResult.output).toEqual([["root", args]]);
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      },
      45_000
    );
  });

  describe("Tailscale Vite allowed hosts", () => {
    it.skipIf(process.platform === "win32").each(["PORTLESS_TAILSCALE", "PORTLESS_FUNNEL"])(
      "injects the shared hostname for %s",
      async (shareVar) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-tailscale-env-"));
        let proxyChild: ReturnType<typeof spawn> | undefined;
        try {
          const proxy = await startMockProxy(tmpDir);
          proxyChild = proxy.child;
          fs.writeFileSync(path.join(tmpDir, "proxy.port"), String(proxy.port));
          fs.writeFileSync(
            path.join(tmpDir, "tailscale"),
            [
              "#!/bin/sh",
              'case "$*" in',
              '  "status --json") echo \'{"Self":{"DNSName":"devbox.example.ts.net.","Capabilities":["https","funnel"]}}\' ;;',
              '  "serve status --json") echo \'{"Web":{"devbox.example.ts.net:443":{}}}\' ;;',
              "esac",
              "exit 0",
              "",
            ].join("\n"),
            { mode: 0o755 }
          );
          const capturePath = path.join(tmpDir, "capture.json");
          const scriptPath = path.join(tmpDir, "cap.cjs");
          fs.writeFileSync(
            scriptPath,
            `require("node:fs").writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(process.env));\n`
          );
          const result = run(["run", "--name", "myapp", "node", scriptPath], {
            env: {
              PATH: `${tmpDir}${path.delimiter}${process.env.PATH ?? ""}`,
              PORTLESS_STATE_DIR: tmpDir,
              PORTLESS_HTTPS: "0",
              PORTLESS: undefined,
              PORTLESS_TAILSCALE: undefined,
              PORTLESS_FUNNEL: undefined,
              [shareVar]: "1",
            },
          });
          expect(result.status, result.stderr).toBe(0);
          const capture = JSON.parse(fs.readFileSync(capturePath, "utf-8"));
          expect(capture.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS).toBe("devbox.example.ts.net");
          expect(capture.PORTLESS_TAILSCALE_URL).toBe("https://devbox.example.ts.net:8443");
        } finally {
          if (proxyChild) await stopChild(proxyChild);
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    );
  });

  async function runWorkspaceCapture(
    turbo: boolean,
    extraEnv: Record<string, string> = {},
    options: { task?: boolean; strict?: boolean; selfManaged?: boolean } = {}
  ) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "portless-peer-env-"));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir);
    let proxyChild: ReturnType<typeof spawn> | undefined;
    let cli: ReturnType<typeof spawn> | undefined;
    try {
      const proxy = await startMockProxy(stateDir);
      proxyChild = proxy.child;
      fs.writeFileSync(path.join(stateDir, "proxy.port"), String(proxy.port));
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({
          name: "myrepo",
          private: true,
          packageManager: "npm@10.0.0",
          workspaces: ["packages/*"],
          ...(turbo ? { scripts: { dev: "turbo run dev" } } : {}),
        })
      );
      fs.writeFileSync(
        path.join(root, "portless.json"),
        JSON.stringify({ worktree: { prefix: "branch" } })
      );
      const gitdir = path.join(root, "fake.git", "worktrees", "wt");
      fs.mkdirSync(gitdir, { recursive: true });
      fs.writeFileSync(path.join(gitdir, "HEAD"), "ref: refs/heads/feature-x\n");
      fs.writeFileSync(path.join(root, ".git"), `gitdir: ${gitdir}\n`);
      const names = [
        "web",
        "api",
        ...(options.task ? ["task"] : []),
        ...(options.selfManaged ? ["managed"] : []),
      ];
      for (const name of names) {
        const dir = path.join(root, "packages", name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
          path.join(dir, "package.json"),
          JSON.stringify({
            name,
            version: "0.0.0",
            scripts: { dev: name === "managed" ? "portless managed node cap.cjs" : "node cap.cjs" },
            portless: { proxy: name !== "task" },
          })
        );
        fs.writeFileSync(
          path.join(dir, "cap.cjs"),
          `require("node:fs").writeFileSync(${JSON.stringify(path.join(stateDir, `${name}.json`))}, JSON.stringify(process.env));\n`
        );
        if (name === "managed") {
          const bin = path.join(dir, "node_modules", ".bin");
          fs.mkdirSync(bin, { recursive: true });
          fs.writeFileSync(
            path.join(bin, "portless"),
            `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} cap.cjs\n`,
            { mode: 0o755 }
          );
        }
      }
      if (turbo) {
        fs.writeFileSync(
          path.join(root, "turbo.json"),
          JSON.stringify({ tasks: { dev: { cache: false } } })
        );
        const bin = path.join(root, "node_modules", ".bin");
        fs.mkdirSync(bin, { recursive: true });
        const turboScript = options.strict
          ? [
              `#!${process.execPath}`,
              'const fs = require("node:fs");',
              'const { spawnSync } = require("node:child_process");',
              "const env = { ...process.env };",
              'const before = Object.keys(env).filter((key) => key.startsWith("PORTLESS_URL_"));',
              "for (const key of before) delete env[key];",
              `fs.writeFileSync(${JSON.stringify(path.join(stateDir, "strict.json"))}, JSON.stringify({ before, after: Object.keys(env).filter((key) => key.startsWith("PORTLESS_URL_")) }));`,
              `for (const dir of ${JSON.stringify(names.map((name) => path.join(root, "packages", name)))}) {`,
              '  const child = spawnSync(process.execPath, ["cap.cjs"], { cwd: dir, env, stdio: "inherit" });',
              "  if (child.error || child.status !== 0) process.exit(child.status || 1);",
              "}",
              "",
            ].join("\n")
          : `#!/bin/sh\n(cd ${JSON.stringify(path.join(root, "packages", "web"))} && ${JSON.stringify(process.execPath)} cap.cjs) || exit $?\n(cd ${JSON.stringify(path.join(root, "packages", "api"))} && ${JSON.stringify(process.execPath)} cap.cjs)\n`;
        fs.writeFileSync(path.join(bin, "turbo"), turboScript, { mode: 0o755 });
      }
      const env: Record<string, string | undefined> = { ...process.env };
      for (const key of Object.keys(env)) {
        if (key.startsWith("npm_") || key.startsWith("PNPM_") || key.startsWith("PORTLESS_URL_")) {
          delete env[key];
        }
      }
      Object.assign(env, {
        PORTLESS_STATE_DIR: stateDir,
        PORTLESS_HTTPS: "0",
        PORTLESS_PREFIX: undefined,
        PORTLESS: undefined,
        PORTLESS_URL: undefined,
        PORTLESS_APP_PORT: undefined,
        NO_COLOR: "1",
        ...extraEnv,
      });
      let output = "";
      cli = spawn(process.execPath, [CLI_PATH], {
        cwd: root,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      cli.stdout?.on("data", (chunk) => (output += chunk.toString()));
      cli.stderr?.on("data", (chunk) => (output += chunk.toString()));
      const status = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`workspace CLI timed out: ${output}`)),
          20_000
        );
        cli!.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        cli!.once("exit", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      expect(status, output).toBe(0);
      const captures = names.map(
        (name) =>
          JSON.parse(fs.readFileSync(path.join(stateDir, `${name}.json`), "utf-8")) as Record<
            string,
            string
          >
      );
      const strictEnv = options.strict
        ? (JSON.parse(fs.readFileSync(path.join(stateDir, "strict.json"), "utf-8")) as {
            before: string[];
            after: string[];
          })
        : undefined;
      return { captures, proxyPort: proxy.port, strictEnv };
    } finally {
      if (cli) await stopChild(cli);
      if (proxyChild) await stopChild(proxyChild);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  describe("custom --port-var and --host-var", () => {
    it("injects custom names without overwriting PORT or HOST", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-custom-env-"));
      let proxyChild: ReturnType<typeof spawn> | undefined;
      try {
        const proxy = await startMockProxy(tmpDir);
        proxyChild = proxy.child;
        fs.writeFileSync(path.join(tmpDir, "proxy.port"), String(proxy.port));
        const capturePath = path.join(tmpDir, "capture.json");
        const scriptPath = path.join(tmpDir, "cap.cjs");
        fs.writeFileSync(
          scriptPath,
          `require("node:fs").writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(process.env));\n`
        );
        const env = {
          PORTLESS_STATE_DIR: tmpDir,
          PORTLESS_HTTPS: "0",
          PORTLESS: undefined,
          PORT: undefined,
          HOST: undefined,
          PORTLESS_PORT_VAR: undefined,
          PORTLESS_HOST_VAR: undefined,
        };
        const result = run(
          [
            "run",
            "--name",
            "customapp",
            "--port-var",
            "APP_PORT",
            "--host-var",
            "APP_HOST",
            "node",
            scriptPath,
          ],
          { cwd: tmpDir, env }
        );
        expect(result.status, result.stderr).toBe(0);
        const capture = JSON.parse(fs.readFileSync(capturePath, "utf-8"));
        expect(Number(capture.APP_PORT)).toBeGreaterThan(0);
        expect(Number(capture.APP_PORT)).toBeLessThanOrEqual(65535);
        expect(capture.APP_HOST).toBe("127.0.0.1");
        expect(capture.PORT).toBeUndefined();
        expect(capture.HOST).toBeUndefined();
        const running = result.stderr.split("\n").find((line) => line.includes("Running:"));
        expect(running).toContain("APP_PORT=");
        expect(running).toContain("APP_HOST=127.0.0.1");

        fs.rmSync(capturePath);
        const override = run(
          ["run", "--name", "customapp", "--port-var", "APP_PORT", "node", scriptPath],
          { cwd: tmpDir, env: { ...env, PORTLESS_PORT_VAR: "bad-name" } }
        );
        expect(override.status, override.stderr).toBe(0);
        const overrideCapture = JSON.parse(fs.readFileSync(capturePath, "utf-8"));
        expect(Number(overrideCapture.APP_PORT)).toBeGreaterThan(0);
        expect(Number(overrideCapture.APP_PORT)).toBeLessThanOrEqual(65535);

        fs.writeFileSync(
          path.join(tmpDir, "portless.json"),
          JSON.stringify({ hostVar: "APP_HOST" })
        );
        const configured = run(
          ["run", "--name", "customapp", "--port-var", "HOST", "node", scriptPath],
          { cwd: tmpDir, env }
        );
        expect(configured.status, configured.stderr).toBe(0);
        const configuredCapture = JSON.parse(fs.readFileSync(capturePath, "utf-8"));
        expect(Number(configuredCapture.HOST)).toBeGreaterThan(0);
        expect(Number(configuredCapture.HOST)).toBeLessThanOrEqual(65535);
        expect(configuredCapture.APP_HOST).toBe("127.0.0.1");
      } finally {
        if (proxyChild) await stopChild(proxyChild);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("prints run help despite an invalid environment variable name", () => {
      const result = run(["run", "--help"], { env: { PORTLESS_PORT_VAR: "bad-name" } });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Usage:");
      expect(result.stdout).toContain("--port-var");
    });

    it("rejects the reserved PORTLESS_URL as a port variable", () => {
      const result = run(
        ["run", "--name", "myapp", "--port-var", "PORTLESS_URL", "node", "-e", ""],
        {
          env: { PORTLESS_PORT_VAR: undefined, PORTLESS_HOST_VAR: undefined },
        }
      );
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toContain("PORTLESS_URL");
    });

    it("rejects invalid or conflicting environment variable names", () => {
      const cases = [
        { args: ["--port-var", "1BAD"], env: {}, message: "1BAD" },
        { args: [], env: { PORTLESS_HOST_VAR: "BAD-NAME" }, message: "BAD-NAME" },
        { args: ["--port-var", "SAME", "--host-var", "SAME"], env: {}, message: "SAME" },
      ];
      for (const test of cases) {
        const result = run(["run", "--name", "myapp", ...test.args, "node", "-e", ""], {
          env: { PORTLESS_PORT_VAR: undefined, PORTLESS_HOST_VAR: undefined, ...test.env },
        });
        expect(result.status, result.stderr).toBe(2);
        expect(result.stderr).toContain(test.message);
        expect(result.stderr).toMatch(/environment variable/i);
      }
    });

    it.skipIf(process.platform === "win32")(
      "injects custom names into every workspace app",
      async () => {
        const { captures } = await runWorkspaceCapture(false, {
          PORTLESS_PORT_VAR: "SVC_PORT",
          PORTLESS_HOST_VAR: "SVC_HOST",
        });
        for (const capture of captures) {
          expect(Number(capture.SVC_PORT)).toBeGreaterThan(0);
          expect(Number(capture.SVC_PORT)).toBeLessThanOrEqual(65535);
          expect(capture.SVC_HOST).toBe("127.0.0.1");
        }
      },
      30_000
    );
  });

  describe("multi-app peer URLs", () => {
    it.skipIf(process.platform === "win32").each([false, true])(
      "injects both worktree-aware peer URLs in Turbo mode %s",
      async (turbo) => {
        const { captures, proxyPort } = await runWorkspaceCapture(turbo);
        for (const capture of captures) {
          expect(capture.PORTLESS_URL_WEB_MYREPO).toBe(
            `http://feature-x.web.myrepo.localhost:${proxyPort}`
          );
          expect(capture.PORTLESS_URL_API_MYREPO).toBe(
            `http://feature-x.api.myrepo.localhost:${proxyPort}`
          );
        }
      },
      30_000
    );

    it.skipIf(process.platform === "win32")(
      "provides peer URLs to Turbo task apps after strict environment filtering",
      async () => {
        const { captures, proxyPort, strictEnv } = await runWorkspaceCapture(
          true,
          {},
          {
            task: true,
            strict: true,
          }
        );
        expect(strictEnv?.before).toEqual(
          expect.arrayContaining(["PORTLESS_URL_WEB_MYREPO", "PORTLESS_URL_API_MYREPO"])
        );
        expect(strictEnv?.after).toEqual([]);
        const task = captures[2]!;
        expect(task.PORTLESS_URL_WEB_MYREPO).toBe(
          `http://feature-x.web.myrepo.localhost:${proxyPort}`
        );
        expect(task.PORTLESS_URL_API_MYREPO).toBe(
          `http://feature-x.api.myrepo.localhost:${proxyPort}`
        );
      },
      30_000
    );

    it.skipIf(process.platform === "win32")(
      "excludes self-managed portless scripts from peer URLs",
      async () => {
        const { captures, proxyPort } = await runWorkspaceCapture(false, {}, { selfManaged: true });
        for (const capture of captures.slice(0, 2)) {
          expect(capture.PORTLESS_URL_MANAGED_MYREPO).toBeUndefined();
          expect(capture.PORTLESS_URL_WEB_MYREPO).toBe(
            `http://feature-x.web.myrepo.localhost:${proxyPort}`
          );
          expect(capture.PORTLESS_URL_API_MYREPO).toBe(
            `http://feature-x.api.myrepo.localhost:${proxyPort}`
          );
        }
        expect(captures[2]!.PORTLESS_URL_MANAGED_MYREPO).toBeUndefined();
        expect(captures[2]!.PORTLESS_URL).toBeUndefined();
        expect(captures[2]!.PORTLESS_URL_WEB_MYREPO).toBe(
          `http://feature-x.web.myrepo.localhost:${proxyPort}`
        );
        expect(captures[2]!.PORTLESS_URL_API_MYREPO).toBe(
          `http://feature-x.api.myrepo.localhost:${proxyPort}`
        );
      },
      30_000
    );
  });

  describe("env subcommand", () => {
    it("prints help", () => {
      const result = run(["env", "--help"]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Usage:");
      expect(result.stdout).toContain("portless env");
    });

    it("exports the TLS CA and merges a corporate CA", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-env-ca-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "proxy.tls"), "1");
        fs.writeFileSync(path.join(tmpDir, "ca.pem"), TEST_CA_PEM);
        const env = {
          PORTLESS_STATE_DIR: tmpDir,
          PORTLESS_HTTPS: "1",
          NODE_EXTRA_CA_CERTS: undefined,
        };
        const plain = run(["env"], { cwd: tmpDir, env });
        expect(plain.status, plain.stderr).toBe(0);
        expect(plain.stdout).toContain(
          `export NODE_EXTRA_CA_CERTS='${path.join(tmpDir, "ca.pem")}'`
        );
        const corpCaPath = path.join(tmpDir, "corp-ca.pem");
        const corpPem = "-----BEGIN CERTIFICATE-----\ncorporate-ca\n-----END CERTIFICATE-----\n";
        fs.writeFileSync(corpCaPath, corpPem);
        const merged = run(["env"], {
          cwd: tmpDir,
          env: { ...env, NODE_EXTRA_CA_CERTS: corpCaPath },
        });
        expect(merged.status, merged.stderr).toBe(0);
        const bundle = merged.stdout.match(/export NODE_EXTRA_CA_CERTS='([^']+)'/)?.[1];
        expect(bundle).toBeDefined();
        expect(path.dirname(bundle!)).toBe(tmpDir);
        expect(path.basename(bundle!)).toMatch(/^ca-bundle-.*\.pem$/);
        const content = fs.readFileSync(bundle!, "utf-8");
        expect(content).toContain(corpPem.trim());
        expect(content).toContain(TEST_CA_PEM.trim());
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("prints JSON for an app and honors --no-worktree", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-env-json-"));
      try {
        fs.writeFileSync(path.join(tmpDir, "proxy.tls"), "1");
        fs.writeFileSync(path.join(tmpDir, "ca.pem"), TEST_CA_PEM);
        const env = {
          PORTLESS_STATE_DIR: tmpDir,
          PORTLESS_HTTPS: "1",
          PORTLESS_PREFIX: "feature-x",
          NODE_EXTRA_CA_CERTS: undefined,
        };
        const prefixed = run(["env", "myapp", "--json"], { cwd: tmpDir, env });
        expect(prefixed.status, prefixed.stderr).toBe(0);
        const capture = JSON.parse(prefixed.stdout);
        expect(capture.PORTLESS_URL).toMatch(/^https:\/\/feature-x\.myapp\.localhost(?::\d+)?$/);
        expect(capture.NODE_EXTRA_CA_CERTS).toBe(path.join(tmpDir, "ca.pem"));
        const unprefixed = run(["env", "myapp", "--json", "--no-worktree"], { cwd: tmpDir, env });
        expect(unprefixed.status, unprefixed.stderr).toBe(0);
        expect(JSON.parse(unprefixed.stdout).PORTLESS_URL).toMatch(
          /^https:\/\/myapp\.localhost(?::\d+)?$/
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("maps multiple names when the first positional is a mapping", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-env-map-"));
      try {
        const result = run(["env", "API_URL=api", "WEB_URL=web", "--json"], {
          cwd: tmpDir,
          env: { PORTLESS_STATE_DIR: tmpDir, PORTLESS_HTTPS: "0", PORTLESS_PREFIX: "" },
        });
        expect(result.status, result.stderr).toBe(0);
        const capture = JSON.parse(result.stdout);
        expect(capture.API_URL).toMatch(/^http:\/\/api\.localhost(?::\d+)?$/);
        expect(capture.WEB_URL).toMatch(/^http:\/\/web\.localhost(?::\d+)?$/);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it.each([["1BAD=api"], ["web", "api"]])("rejects invalid arguments %j", (...args) => {
      const result = run(["env", ...args]);
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/invalid|usage|name/i);
    });
  });
});
