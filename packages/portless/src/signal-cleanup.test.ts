import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../dist/cli.js");

/** Long enough that a second signal always lands inside the slowed route write. */
const SLOW_ROUTES_WRITE_MS = 1000;

type ExitResult = { code: number | null; signal: NodeJS.Signals | null };

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(10);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** Slow every routes.json open so a signal sent during cleanup lands mid-write. */
function writeSlowRoutesPreload(stateDir: string): string {
  const preload = path.join(stateDir, "slow-routes-write.cjs");
  fs.writeFileSync(
    preload,
    [
      'const fs = require("node:fs");',
      "const openSync = fs.openSync;",
      "fs.openSync = (file, flags, mode) => {",
      '  if (String(file).includes("routes.json") && flags !== "r") {',
      `    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${SLOW_ROUTES_WRITE_MS});`,
      "  }",
      "  return openSync(file, flags, mode);",
      "};",
      'require("node:module").syncBuiltinESMExports();',
      "",
    ].join("\n")
  );
  return preload;
}

describe.skipIf(process.platform === "win32")(
  "portless run signal cleanup",
  { timeout: 60_000 },
  () => {
    let stateDir: string;
    let proxyPort: number;

    const env = (): NodeJS.ProcessEnv => {
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PORTLESS_STATE_DIR: stateDir,
        PORTLESS_PORT: String(proxyPort),
        PORTLESS_HTTPS: "0",
        PORTLESS_SYNC_HOSTS: "0",
        PORTLESS_TLD: "localhost",
        PORTLESS_LAN: "0",
        PORTLESS_PREFIX: "",
        NO_COLOR: "1",
      };
      // Vitest runs under pnpm; strip parent-only vars so the CLI child does not look like pnpm dlx / npx.
      delete childEnv.PNPM_SCRIPT_SRC_DIR;
      if (childEnv.npm_command === "exec") {
        delete childEnv.npm_command;
      }
      return childEnv;
    };

    const run = (args: string[]) =>
      spawnSync(process.execPath, [CLI_PATH, ...args], {
        encoding: "utf-8",
        timeout: 20_000,
        env: env(),
      });

    const routesPath = () => path.join(stateDir, "routes.json");
    const lockPath = () => path.join(stateDir, "routes.lock");
    const routes = () =>
      fs.existsSync(routesPath()) ? fs.readFileSync(routesPath(), "utf-8") : "<missing>";

    beforeAll(() => {
      if (!fs.existsSync(CLI_PATH)) {
        throw new Error(
          `Built CLI not found at ${CLI_PATH}. Run 'pnpm build' before running tests.`
        );
      }
    });

    beforeEach(async () => {
      stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-signal-cleanup-"));
      proxyPort = await freePort();
    });

    afterEach(() => {
      run(["proxy", "stop"]);
      fs.rmSync(stateDir, { recursive: true, force: true });
    });

    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      it(`removes the route when a second ${signal} arrives during cleanup`, async () => {
        const started = run(["proxy", "start", "--no-tls", "-p", String(proxyPort)]);
        expect(started.status, started.stdout + started.stderr).toBe(0);

        const preload = writeSlowRoutesPreload(stateDir);
        const wrapper: ChildProcess = spawn(
          process.execPath,
          ["--require", preload, CLI_PATH, "demo", "node", "-e", "setTimeout(() => {}, 600000)"],
          { env: env(), stdio: "ignore" }
        );
        let wrapperExited = false;
        const exited = new Promise<ExitResult>((resolve) => {
          wrapper.on("exit", (code, exitSignal) => {
            wrapperExited = true;
            resolve({ code, signal: exitSignal });
          });
        });

        let appPgid: number | undefined;
        try {
          await waitFor(
            () =>
              routes().includes("demo") &&
              routes().includes("childPgid") &&
              !fs.existsSync(lockPath()),
            "route registration"
          );
          const registered = JSON.parse(routes()) as Array<{ childPgid?: number }>;
          appPgid = registered.find((route) => route.childPgid)?.childPgid;
          expect(appPgid, routes()).toBeTypeOf("number");

          // Let the run command settle so the next routes.json write is the removal.
          await delay(1500);

          wrapper.kill(signal);
          await waitFor(() => fs.existsSync(lockPath()), "cleanup to take the route lock");
          await delay(100);
          // Supervisors and process groups commonly repeat the signal here,
          // which used to reach Node's default disposition and kill the CLI
          // midway through removing the route.
          wrapper.kill(signal);

          const result = await exited;
          expect(result.signal).toBeNull();
          expect(result.code).toBe(signal === "SIGINT" ? 130 : 143);
          expect(fs.existsSync(lockPath())).toBe(false);
          expect(JSON.parse(routes())).toEqual([]);
        } finally {
          if (!wrapperExited) wrapper.kill("SIGKILL");
          if (appPgid !== undefined) {
            try {
              process.kill(-appPgid, "SIGKILL");
            } catch {
              // The app already exited with the route.
            }
          }
        }
      });
    }
  }
);
