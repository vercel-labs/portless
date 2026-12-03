import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import {
  deleteEnvVar,
  guardWindowsOrphans,
  killWindowsTree,
  resolveWindowsSpawn,
} from "./cli-utils.js";
import { createLoopbackConnection } from "./utils.js";

const START_TIMEOUT_MS = 30_000;
const COMMAND_TIMEOUT_MS = 10_000;
const OUTPUT_BUFFER_LIMIT = 16_384;

export interface TunnelChildProcess {
  pid?: number;
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "error", listener: (err: Error) => void): this;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

export type TunnelSpawner = (
  args: string[],
  extraEnv?: Record<string, string | undefined>
) => TunnelChildProcess;

export interface TunnelCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type TunnelCommandRunner = (args: string[]) => TunnelCommandResult;

export interface StartedTunnel {
  url: string;
  pid?: number;
  child: TunnelChildProcess;
}

/** Process tunnel backends, each with a `--<id>` flag and a `PORTLESS_<ID>` env var. */
export const PROCESS_TUNNEL_IDS = ["ngrok", "cloudflare", "netbird", "localtunnel"] as const;

export type ProcessTunnelId = (typeof PROCESS_TUNNEL_IDS)[number];

/** Public URL and process id recorded for one tunnel on a route. */
export interface RouteTunnelRecord {
  url?: string;
  pid?: number;
}

export type RouteTunnels = Partial<Record<ProcessTunnelId, RouteTunnelRecord>>;

/** What every tunnel run needs, whatever the backend. */
export interface TunnelRunContext {
  hostHeader?: string;
  appName?: string;
  stateDir?: string;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  spawner?: TunnelSpawner;
  timeoutMs?: number;
}

/** Backend settings a run may add to the shared context. */
export interface TunnelStartOptions extends TunnelRunContext {
  url?: string;
  configPath?: string;
  password?: string;
  pin?: string;
  groups?: string[];
}

/** A backend-specific flag, the env var that mirrors it, and how to parse either value. */
export interface ProcessTunnelExtraFlag {
  readonly flag: string;
  readonly arg: string;
  readonly env: string;
  readonly help: string;
  readonly rejectBlankEnv?: boolean;
  readonly parse: (raw: string, source: string) => string;
}

export interface ProcessTunnelSpec {
  readonly id: ProcessTunnelId;
  readonly label: string;
  readonly binary: string;
  readonly flag: `--${ProcessTunnelId}`;
  readonly env: string;
  readonly urlEnv: string;
  readonly via: string;
  readonly install: string;
  readonly help: string;
  readonly runHelp?: string;
  readonly extraFlags?: readonly ProcessTunnelExtraFlag[];
  readonly rewriteHostViaBridge?: boolean;
  readonly versionArgs: readonly string[];
  readonly validateReady?: (result: TunnelCommandResult) => void;
  readonly prepare?: (options: TunnelStartOptions) => void;
  readonly buildArgs: (localPort: number, options: TunnelStartOptions) => string[];
  readonly buildEnv?: (
    options: TunnelStartOptions
  ) => Record<string, string | undefined> | undefined;
  readonly extractUrl: (output: string) => string | null;
  readonly formatOutputError: (output: string) => Error;
  readonly notFound: string;
  readonly timeout: string;
  readonly formatHint?: (message: string) => string[] | null;
  readonly resolveEnvOptions?: (env: NodeJS.ProcessEnv) => Partial<TunnelStartOptions> | undefined;
}

type ProcessTunnelDefinition = Omit<ProcessTunnelSpec, "flag" | "env" | "urlEnv">;

/** Fill in the flag and env var names every process tunnel derives from its id. */
function defineProcessTunnel(definition: ProcessTunnelDefinition): ProcessTunnelSpec {
  const prefix = `PORTLESS_${definition.id.toUpperCase()}`;
  const flag: `--${ProcessTunnelId}` = `--${definition.id}`;
  return {
    ...definition,
    flag,
    env: prefix,
    urlEnv: `${prefix}_URL`,
  };
}

function defaultSpawner(
  binary: string,
  args: string[],
  extraEnv?: Record<string, string | undefined>
): TunnelChildProcess {
  const spawnedAt = Date.now();
  let mergedEnv: NodeJS.ProcessEnv | undefined;
  if (extraEnv && Object.keys(extraEnv).length > 0) {
    mergedEnv = { ...process.env };
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value === undefined) {
        deleteEnvVar(mergedEnv, key);
      } else {
        mergedEnv[key] = value;
      }
    }
  }
  const launch = resolveWindowsSpawn(binary, args, mergedEnv ?? process.env);
  const child = spawn(launch.command, launch.args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    ...(mergedEnv ? { env: mergedEnv } : {}),
  });
  guardWindowsOrphans(child, spawnedAt);
  if (process.platform === "win32") {
    const nativeKill = child.kill.bind(child);
    child.kill = ((signal?: NodeJS.Signals | number) => {
      if (child.exitCode !== null || child.signalCode !== null) return false;
      if (child.pid) {
        killWindowsTree(child.pid);
        return true;
      }
      return nativeKill(signal);
    }) as typeof child.kill;
  }
  return child as TunnelChildProcess;
}

function defaultRunner(binary: string, args: string[]): TunnelCommandResult {
  const launch = resolveWindowsSpawn(binary, args);
  const result = spawnSync(launch.command, launch.args, {
    encoding: "utf-8",
    killSignal: "SIGKILL",
    timeout: COMMAND_TIMEOUT_MS,
    windowsHide: true,
    ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error ? { error: result.error } : {}),
  };
}

function normalizeSpace(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function formatSpawnError(spec: ProcessTunnelSpec, error: Error): Error {
  const errno = error as NodeJS.ErrnoException;
  if (errno.code === "ENOENT") {
    return new Error(spec.notFound);
  }
  return new Error(`Failed to start ${spec.binary}: ${error.message}`);
}

export function ensureTunnelAvailable(
  spec: ProcessTunnelSpec,
  runner: TunnelCommandRunner = (args) => defaultRunner(spec.binary, args)
): void {
  const result = runner([...spec.versionArgs]);
  if (result.error) {
    throw formatSpawnError(spec, result.error);
  }
  if (result.status !== 0) {
    const details = normalizeSpace(result.stderr || result.stdout);
    throw new Error(
      `Failed to check ${spec.binary} version: ${details || `unknown ${spec.binary} error`}`
    );
  }
  spec.validateReady?.(result);
}

/** A loopback listener that forwards to the app with a rewritten Host header. */
export interface HostRewriteBridge {
  readonly port: number;
  allowIncomingHost(hostname: string): void;
  close(): void;
}

const BRIDGE_HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "upgrade",
] as const;

const BRIDGE_PROTECTED_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-port",
  "x-forwarded-proto",
]);

function stripBridgeHopByHop(headers: http.OutgoingHttpHeaders): void {
  const connection = headers.connection;
  const listed: string[] = [];
  if (Array.isArray(connection)) {
    listed.push(...connection);
  } else if (typeof connection === "string") {
    listed.push(...connection.split(","));
  }
  for (const name of BRIDGE_HOP_BY_HOP_HEADERS) delete headers[name];
  for (const entry of listed) {
    const name = entry.trim().toLowerCase();
    if (!name || BRIDGE_PROTECTED_HEADERS.has(name)) continue;
    delete headers[name];
  }
}

function buildBridgeHeaders(
  req: http.IncomingMessage,
  hostHeader: string,
  isUpgrade: boolean
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = { ...req.headers };
  for (const key of Object.keys(headers)) {
    if (key.startsWith(":")) delete headers[key];
  }
  if (isUpgrade) {
    delete headers.trailer;
  } else {
    stripBridgeHopByHop(headers);
  }
  const incomingHost = typeof req.headers.host === "string" ? req.headers.host : "";
  headers.host = hostHeader;
  const forwardedHost = headers["x-forwarded-host"];
  if (!(typeof forwardedHost === "string" && forwardedHost.length > 0) && incomingHost) {
    headers["x-forwarded-host"] = incomingHost;
  }
  const forwardedProto = headers["x-forwarded-proto"];
  if (!(typeof forwardedProto === "string" && forwardedProto.length > 0)) {
    headers["x-forwarded-proto"] = "https";
  }
  const forwardedFor = headers["x-forwarded-for"];
  const remoteAddress = req.socket.remoteAddress || "127.0.0.1";
  headers["x-forwarded-for"] =
    typeof forwardedFor === "string" && forwardedFor.length > 0
      ? `${forwardedFor}, ${remoteAddress}`
      : remoteAddress;
  return headers;
}

function extractBridgeIncomingHost(rawHost: string | undefined): string | null {
  if (!rawHost) return null;
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || /[\s/@\\?#]/.test(trimmed)) return null;
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end <= 1) return null;
    const rest = trimmed.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return null;
    return trimmed.slice(0, end + 1);
  }
  const colon = trimmed.indexOf(":");
  if (colon !== -1) {
    if (trimmed.indexOf(":", colon + 1) !== -1) return null;
    const portText = trimmed.slice(colon + 1);
    if (!/^\d{1,5}$/.test(portText)) return null;
    const port = Number(portText);
    if (port < 1 || port > 65535) return null;
    return trimmed.slice(0, colon) || null;
  }
  return trimmed;
}

function isLoopbackRemote(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function isAllowedBridgeRequest(
  req: http.IncomingMessage,
  allowedHosts: ReadonlySet<string>
): boolean {
  if (!isLoopbackRemote(req.socket.remoteAddress)) return false;
  const host = extractBridgeIncomingHost(req.headers.host);
  if (!host) return false;
  return allowedHosts.has(host) || host === "127.0.0.1" || host === "[::1]" || host === "localhost";
}

/**
 * Start a loopback HTTP bridge that rewrites the Host header before forwarding to `targetPort`.
 * Rejects unrecognized Host headers on HTTP and WebSocket upgrades to block DNS rebinding.
 */
export async function startHostRewriteBridge(
  targetPort: number,
  hostHeader: string,
  initialAllowedHosts: readonly string[] = []
): Promise<HostRewriteBridge> {
  const server = http.createServer();
  const allowedHosts = new Set<string>();
  const allowHost = (hostname: string) => {
    const normalized = extractBridgeIncomingHost(hostname);
    if (normalized) allowedHosts.add(normalized);
  };
  allowHost(hostHeader);
  for (const host of initialAllowedHosts) allowHost(host);

  server.on("request", (req, res) => {
    if (!isAllowedBridgeRequest(req, allowedHosts)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden\n");
      return;
    }
    let cancelDial: (() => void) | undefined;
    let finished = false;
    const proxyReq = http.request({
      createConnection: (_options, callback) => {
        cancelDial = createLoopbackConnection(targetPort, (error, socket) => {
          callback(error, socket!);
        });
        return undefined;
      },
      method: req.method,
      path: req.url,
      headers: buildBridgeHeaders(req, hostHeader, false),
    });

    const finish = () => {
      if (finished) return;
      finished = true;
      cancelDial?.();
      cancelDial = undefined;
      res.removeListener("close", finish);
      req.removeListener("error", finish);
      req.unpipe();
      req.resume();
      if (!proxyReq.destroyed) proxyReq.destroy();
    };

    proxyReq.on("response", (proxyRes) => {
      const resHeaders: http.OutgoingHttpHeaders = { ...proxyRes.headers };
      stripBridgeHopByHop(resHeaders);
      res.writeHead(proxyRes.statusCode || 502, resHeaders);
      proxyRes.on("end", () => {
        if (!req.complete) finish();
      });
      proxyRes.on("error", (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end();
        } else {
          res.destroy(err);
        }
      });
      proxyRes.pipe(res);
    });

    proxyReq.on("error", () => {
      if (finished || res.destroyed) {
        finish();
        return;
      }
      finish();
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("Bad Gateway\n");
      } else if (!res.writableFinished && !res.destroyed) {
        res.destroy();
      }
    });

    res.on("close", finish);
    req.on("error", finish);
    req.pipe(proxyReq);
  });

  server.on("upgrade", (req, socket, head) => {
    if (!isAllowedBridgeRequest(req, allowedHosts)) {
      if (socket.writable) {
        socket.end(
          "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nForbidden\n"
        );
      } else {
        socket.destroy();
      }
      return;
    }
    let cancelDial: (() => void) | undefined;
    const proxyReq = http.request({
      createConnection: (_options, callback) => {
        cancelDial = createLoopbackConnection(targetPort, (error, socket) => {
          callback(error, socket!);
        });
        return undefined;
      },
      method: req.method,
      path: req.url,
      headers: buildBridgeHeaders(req, hostHeader, true),
    });

    const abortUpstream = () => {
      cancelDial?.();
      proxyReq.destroy();
    };
    socket.once("close", abortUpstream);
    socket.on("error", abortUpstream);

    let handshakeRelayed = false;

    proxyReq.on("upgrade", (proxyRes, proxySocket, proxyHead) => {
      handshakeRelayed = true;
      let response = "HTTP/1.1 101 Switching Protocols\r\n";
      for (let i = 0; i < proxyRes.rawHeaders.length; i += 2) {
        response += `${proxyRes.rawHeaders[i]}: ${proxyRes.rawHeaders[i + 1]}\r\n`;
      }
      response += "\r\n";
      socket.write(response);
      if (proxyHead.length > 0) socket.write(proxyHead);
      if (head.length > 0) proxySocket.write(head);
      proxySocket.pipe(socket);
      socket.pipe(proxySocket);
      const cleanup = () => {
        proxySocket.destroy();
        socket.destroy();
      };
      proxySocket.on("error", cleanup);
      socket.on("error", cleanup);
      proxySocket.on("close", cleanup);
      socket.on("close", cleanup);
      proxySocket.on("end", cleanup);
      socket.on("end", cleanup);
    });

    proxyReq.on("response", (proxyRes) => {
      handshakeRelayed = true;
      if (socket.destroyed) return;
      let response = `HTTP/1.1 ${proxyRes.statusCode ?? 502} ${proxyRes.statusMessage ?? ""}\r\n`;
      for (let i = 0; i < proxyRes.rawHeaders.length; i += 2) {
        response += `${proxyRes.rawHeaders[i]}: ${proxyRes.rawHeaders[i + 1]}\r\n`;
      }
      response += "\r\n";
      socket.write(response);
      proxyRes.pipe(socket);
      proxyRes.on("end", () => socket.destroy());
      proxyRes.on("error", () => socket.destroy());
    });

    proxyReq.on("error", () => {
      if (socket.destroyed) return;
      if (!handshakeRelayed && socket.writable) {
        socket.end(
          "HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nBad Gateway\n"
        );
      } else {
        socket.destroy();
      }
    });

    proxyReq.end();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener("listening", onListening);
      server.close();
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Failed to start the host rewrite bridge.");
  }
  let closed = false;
  return {
    port: address.port,
    allowIncomingHost: allowHost,
    close: () => {
      if (closed) return;
      closed = true;
      server.close();
      server.closeAllConnections();
    },
  };
}

const tunnelBridges = new WeakMap<TunnelChildProcess, () => void>();

export async function startTunnel(
  spec: ProcessTunnelSpec,
  localPort: number,
  options: TunnelStartOptions = {}
): Promise<StartedTunnel> {
  const spawner =
    options.spawner ?? ((args, extraEnv) => defaultSpawner(spec.binary, args, extraEnv));
  const timeoutMs = options.timeoutMs ?? START_TIMEOUT_MS;
  spec.prepare?.(options);
  let bridge: HostRewriteBridge | undefined;
  let effectivePort = localPort;
  if (spec.rewriteHostViaBridge && options.hostHeader) {
    bridge = await startHostRewriteBridge(localPort, options.hostHeader);
    effectivePort = bridge.port;
  }
  const args = spec.buildArgs(effectivePort, options);
  const env = spec.buildEnv?.(options);

  let child: TunnelChildProcess;
  try {
    child = spawner(args, env);
  } catch (err: unknown) {
    bridge?.close();
    const error = err instanceof Error ? err : new Error(String(err));
    throw formatSpawnError(spec, error);
  }
  if (bridge) {
    tunnelBridges.set(child, () => bridge?.close());
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let started = false;
    let output = "";
    let completedOutput = "";

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const scanLine = (line: string) => {
      if (settled) return;
      completedOutput += line;
      if (completedOutput.length > OUTPUT_BUFFER_LIMIT) {
        completedOutput = completedOutput.slice(-OUTPUT_BUFFER_LIMIT);
      }
      const url = spec.extractUrl(completedOutput);
      if (url) {
        try {
          const shareHost = new URL(url).hostname;
          if (shareHost) bridge?.allowIncomingHost(shareHost);
        } catch {
          void 0;
        }
        settle(() => {
          started = true;
          resolve({ url, pid: child.pid, child });
        });
      }
    };

    const consume = (stream: { pending: string }, chunk: Buffer | string) => {
      if (settled) return;
      const text = chunk.toString();
      output += text;
      if (output.length > OUTPUT_BUFFER_LIMIT) {
        output = output.slice(-OUTPUT_BUFFER_LIMIT);
      }
      stream.pending += text;
      if (stream.pending.length > OUTPUT_BUFFER_LIMIT) {
        stream.pending = stream.pending.slice(-OUTPUT_BUFFER_LIMIT);
      }
      for (;;) {
        const newline = stream.pending.indexOf("\n");
        if (newline === -1) break;
        const line = stream.pending.slice(0, newline + 1);
        stream.pending = stream.pending.slice(newline + 1);
        scanLine(line);
        if (settled) return;
      }
    };

    const flushPending = (stream: { pending: string }) => {
      if (settled || !stream.pending) return;
      const tail = stream.pending;
      stream.pending = "";
      scanLine(tail);
    };

    const timer = setTimeout(() => {
      bridge?.close();
      settle(() => reject(new Error(spec.timeout)));
      stopTunnelProcess(child);
    }, timeoutMs);

    const stdoutStream = { pending: "" };
    const stderrStream = { pending: "" };
    child.stdout?.on("data", (chunk: Buffer | string) => consume(stdoutStream, chunk));
    child.stdout?.on("end", () => flushPending(stdoutStream));
    child.stderr?.on("data", (chunk: Buffer | string) => consume(stderrStream, chunk));
    child.stderr?.on("end", () => flushPending(stderrStream));
    child.on("error", (err) => {
      bridge?.close();
      settle(() => reject(formatSpawnError(spec, err)));
    });
    child.on("exit", (code, signal) => {
      if (settled) {
        if (started) {
          bridge?.close();
          options.onExit?.(code, signal);
        }
        return;
      }
      settle(() => {
        bridge?.close();
        const suffix = signal ? ` (signal ${signal})` : code !== null ? ` (exit ${code})` : "";
        const error = spec.formatOutputError(output);
        reject(new Error(`${error.message}${suffix}`));
      });
    });
  });
}

export function stopTunnelProcess(child: TunnelChildProcess | undefined): void {
  if (!child) return;
  tunnelBridges.get(child)?.();
  tunnelBridges.delete(child);
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
}

/** Stop a recorded tunnel pid, killing its whole tree on Windows when the pid is a cmd.exe shim. */
export function stopTunnelPid(pid: number | undefined, options?: { tree?: boolean }): void {
  if (!pid) return;
  if (options?.tree && process.platform === "win32") {
    killWindowsTree(pid);
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
}

function parseNonEmptyCredential(raw: string, source: string): string {
  const value = raw.trim();
  if (!value) throw new Error(`${source} cannot be blank.`);
  return value;
}

function parseNetbirdGroups(raw: string, source: string): string[] {
  const groups = raw
    .split(",")
    .map((group) => group.trim())
    .filter(Boolean);
  if (groups.length === 0) throw new Error(`${source} requires at least one group name.`);
  return groups;
}

function normalizeNgrokUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("ngrok URL cannot be empty.");
  const value = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const invalid = () =>
    new Error(
      `Invalid ngrok URL "${raw}". Use an http:// or https:// URL (for example, https://my-app.ngrok.dev).`
    );
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw invalid();
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.hostname) {
    throw invalid();
  }
  return parsed.toString().replace(/\/$/, "");
}

function buildNgrokArgs(localPort: number, hostHeader = "rewrite", url?: string): string[] {
  return [
    "http",
    "--log=stdout",
    "--log-format=logfmt",
    `--host-header=${hostHeader}`,
    ...(url ? [`--url=${normalizeNgrokUrl(url)}`] : []),
    `http://127.0.0.1:${localPort}`,
  ];
}

function extractNgrokUrl(output: string): string | null {
  const urlMatches = output.matchAll(/https?:\/\/[^\s"'<>]+/g);
  for (const match of urlMatches) {
    const matchIndex = match.index ?? 0;
    const before = output.slice(Math.max(0, matchIndex - 80), matchIndex).toLowerCase();
    const trimmedBefore = before.trimEnd();
    if (/(?:addr\s*[:=]\s*["']?|->)$/.test(trimmedBefore)) continue;
    const looksLikeTunnel =
      before.includes("forwarding") ||
      before.includes("url=") ||
      before.includes('"url"') ||
      before.includes("started tunnel");
    if (!looksLikeTunnel) continue;

    const candidate = match[0].replace(/[),.]+$/g, "");
    try {
      const parsed = new URL(candidate);
      if (
        parsed.hostname === "ngrok.com" ||
        parsed.hostname.endsWith(".ngrok.com") ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "::1" ||
        parsed.hostname === "[::1]"
      ) {
        continue;
      }
      return parsed.toString().replace(/\/$/, "");
    } catch {
      continue;
    }
  }
  return null;
}

function buildCloudflareArgs(port: number, host = "", config = ""): string[] {
  const flags = ["--no-autoupdate", "--grace-period", "1s", "--config", config];
  return ["tunnel", ...flags, "--url", `http://127.0.0.1:${port}`, "--http-host-header", host];
}

function extractCloudflareUrl(output: string): string | null {
  const url = output.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/)?.[0];
  return url && /Registered tunnel connection|Connection \S+ registered/.test(output) ? url : null;
}

function resolveCloudflareConfigPath(options: TunnelStartOptions): string {
  return (
    options.configPath ?? (options.stateDir ? path.join(options.stateDir, "cloudflared.yml") : "")
  );
}

function buildNetbirdArgs(localPort: number, options: TunnelStartOptions = {}): string[] {
  const args = ["expose", "--protocol", "http"];
  if (options.appName) {
    const prefix = options.appName
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32);
    if (prefix) args.push("--with-name-prefix", prefix);
  }
  if (options.groups?.length) {
    const cleaned = options.groups.map((group) => group.trim()).filter(Boolean);
    if (cleaned.length) args.push("--with-user-groups", cleaned.join(","));
  }
  args.push(String(localPort));
  return args;
}

/** Build NetBird env vars so access secrets stay out of child process argv. */
function buildNetbirdEnv(options: TunnelStartOptions = {}): Record<string, string> {
  const env: Record<string, string> = {};
  if (options.password) env.NB_WITH_PASSWORD = options.password;
  if (options.pin) env.NB_WITH_PIN = options.pin;
  return env;
}

function extractNetbirdUrl(output: string): string | null {
  const match = output.match(/^\s*URL:\s*(https?:\/\/\S+)/im);
  if (!match) return null;
  try {
    return new URL(match[1]).toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

/** Parse a public http(s) URL, rejecting loopback hosts. */
function parsePublicHttpUrl(raw: string): string | null {
  const candidate = raw.replace(/[),.]+$/g, "");
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (!parsed.hostname) return null;
  if (["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname)) return null;
  return parsed.toString().replace(/\/$/, "");
}

function extractLocaltunnelUrl(output: string): string | null {
  const match = output.match(/your url is:\s*(https?:\/\/[^\s"'<>]+)/i);
  return match ? parsePublicHttpUrl(match[1]) : null;
}

const ngrokUrlFlag: ProcessTunnelExtraFlag = {
  flag: "--ngrok-url",
  arg: "<url>",
  env: "PORTLESS_NGROK_CUSTOM_URL",
  help: "Use a custom ngrok URL",
  parse: (raw) => normalizeNgrokUrl(raw),
};

const ngrok = defineProcessTunnel({
  id: "ngrok",
  label: "ngrok",
  binary: "ngrok",
  via: "ngrok",
  install: "https://ngrok.com/download",
  help: "Share the app publicly via ngrok",
  extraFlags: [ngrokUrlFlag],
  versionArgs: ["version"],
  buildArgs: (localPort, options) => buildNgrokArgs(localPort, options.hostHeader, options.url),
  extractUrl: extractNgrokUrl,
  formatOutputError: (output) => {
    if (output.includes("ERR_NGROK_4018")) {
      return new Error(
        "ngrok could not start because authentication is not configured. Run `ngrok config add-authtoken <token>`, then run portless again."
      );
    }
    const errorLines = output.match(/^ERROR:.*/gm)?.map((line) => line.slice("ERROR:".length));
    const details = normalizeSpace(errorLines?.join(" ") ?? output);
    return new Error(
      `Failed to start ngrok tunnel: ${details || "ngrok exited before printing a public URL"}`
    );
  },
  notFound:
    "ngrok CLI not found. Install ngrok (https://ngrok.com/download) and ensure `ngrok` is on PATH.",
  timeout:
    "Timed out waiting for ngrok to print a public URL. Check that ngrok is authenticated and can connect.",
  formatHint: (message) =>
    message.includes("authentication is not configured")
      ? ["Configure ngrok authentication:", "  ngrok config add-authtoken <token>"]
      : null,
  resolveEnvOptions: (env) => {
    const url = readExtraFlagEnv(ngrokUrlFlag, env);
    return url === undefined ? undefined : { url };
  },
});

const cloudflare = defineProcessTunnel({
  id: "cloudflare",
  label: "Cloudflare",
  binary: "cloudflared",
  via: "Cloudflare Tunnel",
  install: "https://developers.cloudflare.com/tunnel/downloads/",
  help: "Share the app publicly via a Cloudflare quick tunnel",
  runHelp: "Share the app publicly via a Cloudflare quick tunnel (requires cloudflared)",
  versionArgs: ["--version"],
  prepare: (options) => {
    const configPath = resolveCloudflareConfigPath(options);
    if (configPath) writeFileSync(configPath, "{}");
  },
  buildArgs: (localPort, options) =>
    buildCloudflareArgs(localPort, options.hostHeader, resolveCloudflareConfigPath(options)),
  extractUrl: extractCloudflareUrl,
  formatOutputError: (output) => {
    const errors = output.match(/.* ERR .*/g) ?? [];
    const details = errors.map(normalizeSpace).join(" ") || "cloudflared exited before connecting";
    return new Error(`Failed to start Cloudflare tunnel: ${details}`);
  },
  notFound:
    "cloudflared CLI not found. Install cloudflared (https://developers.cloudflare.com/tunnel/downloads/) and ensure `cloudflared` is on PATH.",
  timeout:
    "Timed out waiting for cloudflared to connect. Check that outbound UDP port 7844 is open, or set TUNNEL_TRANSPORT_PROTOCOL=http2 and try again.",
});

const netbirdPasswordFlag: ProcessTunnelExtraFlag = {
  flag: "--netbird-password",
  arg: "<pw>",
  env: "PORTLESS_NETBIRD_PASSWORD",
  help: "Protect the NetBird share with a password",
  rejectBlankEnv: true,
  parse: parseNonEmptyCredential,
};

const netbirdPinFlag: ProcessTunnelExtraFlag = {
  flag: "--netbird-pin",
  arg: "<code>",
  env: "PORTLESS_NETBIRD_PIN",
  help: "Protect the NetBird share with a PIN",
  rejectBlankEnv: true,
  parse: parseNonEmptyCredential,
};

const netbirdGroupsFlag: ProcessTunnelExtraFlag = {
  flag: "--netbird-groups",
  arg: "<csv>",
  env: "PORTLESS_NETBIRD_GROUPS",
  help: "Restrict the NetBird share to user groups",
  rejectBlankEnv: true,
  parse: (raw, source) => parseNetbirdGroups(raw, source).join(","),
};

const netbird = defineProcessTunnel({
  id: "netbird",
  label: "NetBird",
  binary: "netbird",
  via: "NetBird",
  install: "https://netbird.io/download",
  help: "Share the app via NetBird",
  extraFlags: [netbirdPasswordFlag, netbirdPinFlag, netbirdGroupsFlag],
  rewriteHostViaBridge: true,
  versionArgs: ["status", "--json"],
  validateReady: (result) => {
    let status: string | undefined;
    try {
      const parsed: unknown = JSON.parse(result.stdout);
      if (parsed && typeof parsed === "object" && "daemonStatus" in parsed) {
        const daemonStatus = parsed.daemonStatus;
        if (typeof daemonStatus === "string") status = daemonStatus;
      }
    } catch {
      status = undefined;
    }
    if (status !== "Connected") {
      throw new Error(
        `NetBird is not connected${status ? ` (status: ${status})` : ""}. Run \`netbird up\`, then run portless again.`
      );
    }
  },
  buildArgs: buildNetbirdArgs,
  buildEnv: buildNetbirdEnv,
  extractUrl: extractNetbirdUrl,
  formatOutputError: (output) => {
    const details = normalizeSpace(output);
    return new Error(
      `Failed to start NetBird tunnel: ${details || "NetBird exited before printing a public URL"}`
    );
  },
  notFound:
    "NetBird CLI not found. Install NetBird (https://netbird.io/download) and ensure `netbird` is on PATH.",
  timeout:
    "Timed out waiting for NetBird to print a public URL. Check that NetBird is connected and try again.",
  formatHint: (message) =>
    message.includes("not connected") ? ["Make sure NetBird is connected:", "  netbird up"] : null,
  resolveEnvOptions: (env) => {
    const password = readExtraFlagEnv(netbirdPasswordFlag, env);
    const pin = readExtraFlagEnv(netbirdPinFlag, env);
    const groups = readExtraFlagEnv(netbirdGroupsFlag, env);
    if (password === undefined && pin === undefined && groups === undefined) return undefined;
    return {
      ...(password === undefined ? {} : { password }),
      ...(pin === undefined ? {} : { pin }),
      ...(groups === undefined ? {} : { groups: groups.split(",") }),
    };
  },
});

const LOCALTUNNEL_BLOCKED_ENV_VARS = [
  "HOST",
  "LOCAL_HOST",
  "SUBDOMAIN",
  "LOCAL_HTTPS",
  "LOCAL_CERT",
  "LOCAL_KEY",
  "LOCAL_CA",
  "ALLOW_INVALID_CERT",
  "OPEN",
  "PRINT_REQUESTS",
] as const;

const localtunnel = defineProcessTunnel({
  id: "localtunnel",
  label: "localtunnel",
  binary: "lt",
  via: "localtunnel",
  install: "npm install -g localtunnel",
  help: "Share the app publicly via localtunnel",
  runHelp: "Share the app publicly via localtunnel (requires lt)",
  rewriteHostViaBridge: true,
  versionArgs: ["--version"],
  buildArgs: (localPort) => ["--port", String(localPort)],
  buildEnv: () => Object.fromEntries(LOCALTUNNEL_BLOCKED_ENV_VARS.map((key) => [key, undefined])),
  extractUrl: extractLocaltunnelUrl,
  formatOutputError: (output) => {
    const details = normalizeSpace(output);
    return new Error(
      `Failed to start localtunnel tunnel: ${details || "lt exited before printing a public URL"}`
    );
  },
  notFound:
    "localtunnel CLI not found. Install localtunnel with `npm install -g localtunnel` (https://github.com/localtunnel/localtunnel) and ensure `lt` is on PATH.",
  timeout:
    "Timed out waiting for localtunnel to print a public URL. Check your network access to localtunnel.me or rate limits and try again.",
});

export const PROCESS_TUNNELS: readonly ProcessTunnelSpec[] = [
  ngrok,
  cloudflare,
  netbird,
  localtunnel,
];

export function getProcessTunnel(id: ProcessTunnelId): ProcessTunnelSpec {
  const spec = PROCESS_TUNNELS.find((tunnel) => tunnel.id === id);
  if (!spec) throw new Error(`Unknown tunnel: ${id}`);
  return spec;
}

/** Parse the env var behind an extra flag, ignoring a blank one unless the flag rejects blanks. */
function readExtraFlagEnv(
  extra: ProcessTunnelExtraFlag,
  env: NodeJS.ProcessEnv
): string | undefined {
  const raw = env[extra.env];
  if (raw === undefined) return undefined;
  if (!raw.trim() && extra.rejectBlankEnv !== true) return undefined;
  return extra.parse(raw, extra.env);
}

function buildTunnelFlagSpec(): Readonly<Record<string, "boolean" | "value">> {
  const specs: Record<string, "boolean" | "value"> = {};
  for (const tunnel of PROCESS_TUNNELS) {
    specs[tunnel.flag] = "boolean";
    for (const extra of tunnel.extraFlags ?? []) specs[extra.flag] = "value";
  }
  return specs;
}

/** How every tunnel flag is parsed: a bare switch or one that takes a value. */
export const PROCESS_TUNNEL_FLAG_SPEC: Readonly<Record<string, "boolean" | "value">> =
  buildTunnelFlagSpec();

function buildTunnelValueFlags(): readonly string[] {
  const flags: string[] = [];
  for (const [flag, kind] of Object.entries(PROCESS_TUNNEL_FLAG_SPEC)) {
    if (kind === "value") flags.push(flag);
  }
  return flags;
}

/** Tunnel flags that take a value, in registry order. */
export const PROCESS_TUNNEL_VALUE_FLAGS: readonly string[] = buildTunnelValueFlags();

function buildTunnelEnvVars(): readonly string[] {
  const names: string[] = [];
  for (const tunnel of PROCESS_TUNNELS) {
    names.push(tunnel.env, tunnel.urlEnv);
    for (const extra of tunnel.extraFlags ?? []) names.push(extra.env);
  }
  return names;
}

function buildTunnelOutputEnvVars(): readonly string[] {
  return PROCESS_TUNNELS.map((tunnel) => tunnel.urlEnv);
}

/** Every env var that selects or configures a tunnel, so a child process does not inherit it. */
export const PROCESS_TUNNEL_ENV_VARS: readonly string[] = buildTunnelEnvVars();

/** Env vars portless sets for a shared app, which a child process must not inherit. */
export const PROCESS_TUNNEL_OUTPUT_ENV_VARS: readonly string[] = buildTunnelOutputEnvVars();

/**
 * Record a tunnel flag in `env` the same way the CLI does. Returns false when
 * no process tunnel owns the flag, and throws when its value is invalid.
 */
export function applyProcessTunnelFlag(
  flag: string,
  value?: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  for (const spec of PROCESS_TUNNELS) {
    if (flag === spec.flag) {
      env[spec.env] = "1";
      return true;
    }
    for (const extra of spec.extraFlags ?? []) {
      if (flag !== extra.flag) continue;
      env[extra.env] = extra.parse(value ?? "", flag);
      env[spec.env] = "1";
      return true;
    }
  }
  return false;
}

/** A tunnel the environment asked for, bound to its spec and settings. */
export interface ResolvedTunnelRequest {
  readonly spec: ProcessTunnelSpec;
  start(localPort: number, context: TunnelRunContext): Promise<StartedTunnel>;
}

function isDisabledTunnelEnv(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "0" || normalized === "false";
}

/** Tunnels the environment enables, with their env settings already parsed. */
export function resolveRequestedTunnels(
  env: NodeJS.ProcessEnv = process.env
): ResolvedTunnelRequest[] {
  const requests: ResolvedTunnelRequest[] = [];
  for (const spec of PROCESS_TUNNELS) {
    const raw = env[spec.env];
    if (isDisabledTunnelEnv(raw)) continue;
    const enabled = raw === "1" || raw === "true";
    const extraOptions = spec.resolveEnvOptions?.(env);
    if (!enabled && extraOptions === undefined) continue;
    requests.push({
      spec,
      start: (localPort, context) => startTunnel(spec, localPort, { ...extraOptions, ...context }),
    });
  }
  return requests;
}

/** The install or setup lines that match a tunnel failure message. */
export function formatTunnelHint(spec: ProcessTunnelSpec, message: string): string[] | null {
  if (
    message.includes(`${spec.binary} CLI not found`) ||
    message.includes(`${spec.label} CLI not found`)
  ) {
    return [`Install ${spec.binary}: ${spec.install}`];
  }
  return spec.formatHint?.(message) ?? null;
}

const HELP_FLAG_COLUMN_WIDTH: Readonly<Record<"root" | "run", number>> = {
  root: 30,
  run: 23,
};

function formatHelpLine(flagText: string, help: string, width: number): string {
  const padded = flagText.length < width ? flagText.padEnd(width) : `${flagText}  `;
  return `  ${padded}${help}`;
}

function tunnelHelpText(spec: ProcessTunnelSpec, variant: "root" | "run"): string {
  if (variant === "run" && spec.runHelp) return spec.runHelp;
  return spec.help;
}

/** Help lines for every tunnel flag, aligned with the option list they join. */
export function formatProcessTunnelHelpLines(variant: "root" | "run"): string[] {
  const width = HELP_FLAG_COLUMN_WIDTH[variant];
  const lines: string[] = [];
  for (const spec of PROCESS_TUNNELS) {
    lines.push(formatHelpLine(spec.flag, tunnelHelpText(spec, variant), width));
    for (const extra of spec.extraFlags ?? []) {
      lines.push(formatHelpLine(`${extra.flag} ${extra.arg}`, extra.help, width));
    }
  }
  return lines;
}

/** Tunnel CLI names as a sentence list, such as "ngrok, cloudflared, and netbird". */
export function formatProcessTunnelBinaries(): string {
  const names = PROCESS_TUNNELS.map((tunnel) => tunnel.binary);
  if (names.length <= 1) return names.join("");
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;
}

/** The `list --json` field each tunnel writes, such as "ngrokUrl". */
export function formatProcessTunnelUrlFields(): string[] {
  return PROCESS_TUNNELS.map((tunnel) => `${tunnel.id}Url`);
}

/** Flat route fields written by releases that stored one tunnel per provider. */
export const LEGACY_ROUTE_TUNNEL_KEYS = {
  ngrok: { url: "ngrokUrl", pid: "ngrokPid" },
  cloudflare: { url: "cloudflareUrl", pid: "cloudflarePid" },
  netbird: { url: "netbirdUrl", pid: "netbirdPid" },
} as const;

type LegacyRouteTunnelId = keyof typeof LEGACY_ROUTE_TUNNEL_KEYS;
type LegacyRouteTunnelKey = (typeof LEGACY_ROUTE_TUNNEL_KEYS)[LegacyRouteTunnelId];

export type LegacyRouteTunnelFieldName = LegacyRouteTunnelKey["url"] | LegacyRouteTunnelKey["pid"];

const LEGACY_ROUTE_TUNNEL_FIELD_NAMES: ReadonlySet<string> = new Set(
  Object.values(LEGACY_ROUTE_TUNNEL_KEYS).flatMap((keys) => [keys.url, keys.pid])
);

export function isProcessTunnelId(value: string): value is ProcessTunnelId {
  return (PROCESS_TUNNEL_IDS as readonly string[]).includes(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readTunnelRecord(entry: Record<string, unknown>): RouteTunnelRecord | undefined {
  const record: RouteTunnelRecord = {};
  const url = entry.url;
  if (typeof url === "string" && url.length > 0) record.url = url;
  const pid = entry.pid;
  if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) record.pid = pid;
  return record.url === undefined && record.pid === undefined ? undefined : record;
}

/** Read `tunnels` from a stored route, lifting the legacy flat fields into it. */
export function normalizeRouteTunnels(raw: Record<string, unknown>): RouteTunnels | undefined {
  const tunnels: RouteTunnels = {};
  const stored = raw.tunnels;
  if (isPlainObject(stored)) {
    for (const id of PROCESS_TUNNEL_IDS) {
      const entry = stored[id];
      if (!isPlainObject(entry)) continue;
      const record = readTunnelRecord(entry);
      if (record) tunnels[id] = record;
    }
  }
  for (const [id, { url: urlKey, pid: pidKey }] of Object.entries(LEGACY_ROUTE_TUNNEL_KEYS) as [
    LegacyRouteTunnelId,
    LegacyRouteTunnelKey,
  ][]) {
    const legacyUrl = raw[urlKey];
    const legacyPid = raw[pidKey];
    const url = typeof legacyUrl === "string" && legacyUrl.length > 0 ? legacyUrl : undefined;
    const pid =
      typeof legacyPid === "number" && Number.isInteger(legacyPid) && legacyPid > 0
        ? legacyPid
        : undefined;
    if (url === undefined && pid === undefined) continue;
    const record: RouteTunnelRecord = { ...tunnels[id] };
    if (record.url === undefined && url !== undefined) record.url = url;
    if (record.pid === undefined && pid !== undefined) record.pid = pid;
    tunnels[id] = record;
  }
  return Object.keys(tunnels).length > 0 ? tunnels : undefined;
}

/** Copy a route without the flat tunnel fields older releases wrote. */
export function stripLegacyRouteTunnelFields<T extends Record<string, unknown>>(
  route: T
): Omit<T, LegacyRouteTunnelFieldName> {
  const clean: Record<string, unknown> = { ...route };
  for (const field of LEGACY_ROUTE_TUNNEL_FIELD_NAMES) delete clean[field];
  return clean as unknown as Omit<T, LegacyRouteTunnelFieldName>;
}

export function hasRecordedTunnelPid(tunnels: RouteTunnels | undefined): boolean {
  if (!tunnels) return false;
  return Object.values(tunnels).some((record) => record?.pid !== undefined);
}
