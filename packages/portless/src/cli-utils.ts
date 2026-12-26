import * as crypto from "node:crypto";
import { errorMonitor, type EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { execFileSync, execSync, spawn, spawnSync, type StdioOptions } from "node:child_process";
import {
  HOSTS_SYNC_PATH,
  PORTLESS_CAPABILITIES_HEADER,
  PORTLESS_HEADER,
  ROUTE_BIND_HOST_CAPABILITY,
} from "./proxy.js";
import { LAZY_CAPABILITY_HEADER, LAZY_CAPABILITY_PATH, LAZY_CAPABILITY_VERSION } from "./lazy.js";
import {
  DEFAULT_HTTP_REDIRECT_PORT,
  DEFAULT_TLD,
  ProxyState,
  defaultProxySettings,
  hasRecoverableSession,
  normalizeTlds,
  parseTldList,
  primaryTld,
  type ProxyBindMode,
  type ProxySettings,
} from "./proxy-state.js";
import {
  DEFAULT_HTTP_PORT,
  DEFAULT_HTTPS_PORT,
  parseProxyEnvRequest,
  resolveProxyMode,
  type ProxyBindTarget,
  type ProxyStartRequest,
} from "./proxy-mode.js";
import {
  checkHostResolution,
  getManagedHostnames,
  syncHostsFile,
  type HostsResult,
} from "./hosts.js";
import { createLoopbackConnection, isProcessAlive, parsePort, resolveUserHome } from "./utils.js";
import {
  HOSTS_SYNC_AUTH_CHALLENGE_HEADER,
  HOSTS_SYNC_AUTH_HEADER,
  HOSTS_SYNC_AUTH_PROOF_HEADER,
  createHostsSyncProof,
  generateHostsSyncChallenge,
  isValidHostsSyncToken,
  readHostsSyncToken,
} from "./hosts-sync-auth.js";

/** True when running on Windows. */
export const isWindows = process.platform === "win32";

/** Unprivileged fallback port used when standard ports are unavailable. */
export const FALLBACK_PROXY_PORT = 1355;

/**
 * @deprecated Use FALLBACK_PROXY_PORT instead. Kept for backward compatibility
 * with tests and external consumers.
 */
export const DEFAULT_PROXY_PORT = FALLBACK_PROXY_PORT;

/** Ports below this threshold require root/sudo to bind (Unix only). */
export const PRIVILEGED_PORT_THRESHOLD = 1024;

/** Internal env var used to preserve an auto-detected LAN IP across daemonization. */
export const INTERNAL_LAN_IP_ENV = "PORTLESS_INTERNAL_LAN_IP";

/** Internal-only flag used to pass an auto-detected LAN IP through re-exec. */
export const INTERNAL_LAN_IP_FLAG = "--lan-ip-auto";

/**
 * @deprecated No longer used. All state now lives in USER_STATE_DIR.
 * Kept as a read-only reference for migration and cleanup of old installs.
 */
export const LEGACY_SYSTEM_STATE_DIR = isWindows
  ? path.join(os.tmpdir(), "portless")
  : "/tmp/portless";

/** Per-user state directory. All proxy state lives here regardless of port. */
export const USER_STATE_DIR = path.join(resolveUserHome(), ".portless");

/** TCP connect timeout (ms) when checking if something is listening. */
const SOCKET_TIMEOUT_MS = 500;

/** Timeout (ms) for PID lookup when finding a process on a port. */
const PID_LOOKUP_TIMEOUT_MS = 5000;

/** Maximum poll attempts when waiting for the proxy to become ready. */
export const WAIT_FOR_PROXY_MAX_ATTEMPTS = 20;

/** Interval (ms) between proxy readiness polls. */
export const WAIT_FOR_PROXY_INTERVAL_MS = 250;

/** Signal name to signal number mapping for exit code calculation. */
export const SIGNAL_CODES: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGABRT: 6,
  SIGKILL: 9,
  SIGTERM: 15,
};

const COMMAND_SHUTDOWN_GRACE_MS = 5000;
const COMMAND_SHUTDOWN_FORCE_MS = 10_000;
const COMMAND_SHUTDOWN_POLL_MS = 50;
/**
 * How long to wait for an asynchronous exit cleanup hook to settle before
 * exiting anyway. A synchronous hook that blocks the event loop is not
 * interrupted by this limit.
 */
const COMMAND_CLEANUP_TIMEOUT_MS = 5000;

/** How long (ms) to wait for a signaled process group to exit before reporting it as surviving. */
const PROCESS_GROUP_EXIT_TIMEOUT_MS = 2000;

/** Interval (ms) between process group exit polls. */
const PROCESS_GROUP_POLL_MS = 100;

type TrackedProcess = {
  pid: number;
  pgid: number;
};

function trackProcessTree(rootPid: number, tracked: Map<number, TrackedProcess>): void {
  tracked.set(rootPid, { pid: rootPid, pgid: rootPid });
  if (isWindows) {
    return;
  }

  try {
    const output = execFileSync("ps", ["-axo", "pid=,ppid=,pgid="], {
      encoding: "utf-8",
      timeout: PID_LOOKUP_TIMEOUT_MS,
    });
    const rows = output
      .trim()
      .split("\n")
      .map((line) => {
        const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)$/);
        if (!match) return null;
        return {
          pid: parseInt(match[1], 10),
          ppid: parseInt(match[2], 10),
          pgid: parseInt(match[3], 10),
        };
      })
      .filter((row): row is { pid: number; ppid: number; pgid: number } => row !== null);

    const descendants = new Set([rootPid]);
    let foundDescendant = true;
    while (foundDescendant) {
      foundDescendant = false;
      for (const row of rows) {
        if (descendants.has(row.ppid) && !descendants.has(row.pid)) {
          descendants.add(row.pid);
          foundDescendant = true;
        }
      }
    }

    for (const row of rows) {
      if (descendants.has(row.pid)) {
        tracked.set(row.pid, { pid: row.pid, pgid: row.pgid });
      }
    }
  } catch {
    // Fall back to the root process group that was already tracked.
  }
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function hasRunningProcesses(tracked: Map<number, TrackedProcess>): boolean {
  return [...tracked.keys()].some(isProcessRunning);
}

function signalTrackedProcesses(
  tracked: Map<number, TrackedProcess>,
  signal: NodeJS.Signals
): void {
  if (isWindows) {
    for (const { pid } of tracked.values()) {
      killWindowsTree(pid);
    }
    return;
  }

  const groups = new Set([...tracked.values()].map(({ pgid }) => pgid));
  for (const pgid of groups) {
    try {
      process.kill(-pgid, signal);
    } catch {
      // Already dead
    }
  }
}

/**
 * Check whether this process may bind `port` on every target without root.
 * Resolves false only when a bind fails with EACCES (or EPERM), so callers can
 * elevate for that case alone. Any other outcome, such as EADDRINUSE, resolves
 * true and is left for the real listen to report.
 */
export async function canBindProxyPort(
  port: number,
  targets: readonly ProxyBindTarget[]
): Promise<boolean> {
  for (const target of targets) {
    const code = await new Promise<string | null>((resolve) => {
      const probe = net.createServer();
      probe.once("error", (err: NodeJS.ErrnoException) => resolve(err.code ?? "UNKNOWN"));
      probe.listen({ port, host: target.host, ipv6Only: target.ipv6Only, exclusive: true }, () =>
        probe.close(() => resolve(null))
      );
    });
    if (code === "EACCES" || code === "EPERM") return false;
  }
  return true;
}

/**
 * Whether this process can bind `port` without root on `platform`. macOS
 * allows any port on the wildcard address since Mojave. Linux moves the
 * boundary with `net.ipv4.ip_unprivileged_port_start`. Windows has none.
 */
export function canBindWithoutRoot(
  port: number,
  platform: NodeJS.Platform = process.platform,
  readUnprivilegedPortStart: () => string = () =>
    fs.readFileSync("/proc/sys/net/ipv4/ip_unprivileged_port_start", "utf-8")
): { ok: true } | { ok: false; reason: string } {
  if (port >= PRIVILEGED_PORT_THRESHOLD || platform === "darwin" || platform === "win32") {
    return { ok: true };
  }
  if (platform !== "linux") {
    return {
      ok: false,
      reason: `Binding port ${port} without root is not supported on ${platform}.`,
    };
  }
  let start: number;
  try {
    start = parseInt(readUnprivilegedPortStart().trim(), 10);
  } catch {
    return { ok: false, reason: "Could not read net.ipv4.ip_unprivileged_port_start." };
  }
  if (!Number.isNaN(start) && port >= start) {
    return { ok: true };
  }
  return {
    ok: false,
    reason: `Port ${port} is below net.ipv4.ip_unprivileged_port_start (${Number.isNaN(start) ? "unreadable" : start}).`,
  };
}

/**
 * Start a proxy listener on loopback unless LAN mode explicitly enables
 * access through the machine's network interfaces.
 */
export function listenOnProxyInterface(
  server: net.Server,
  port: number,
  target: ProxyBindTarget,
  listener?: () => void
): void {
  server.listen({ port, host: target.host, ipv6Only: target.ipv6Only }, listener);
}

/**
 * Kill a process and all of its descendants on Windows. Windows has no process
 * groups, and child.kill() only terminates the cmd.exe wrapper, which leaves
 * the dev server running and attached to the console.
 */
export function killWindowsTree(pid: number): void {
  try {
    execFileSync("taskkill", ["/T", "/F", "/PID", String(pid)], {
      stdio: "ignore",
      timeout: PID_LOOKUP_TIMEOUT_MS,
      windowsHide: true,
    });
  } catch {
    // Already dead
  }
}

/**
 * Kill the command's descendants if this process dies without running its own
 * cleanup, such as when it is terminated with `taskkill /F`. Windows does not
 * end children with their parent, and the cmd.exe wrapper can exit alongside
 * us, so a detached watcher walks ParentProcessId links from the wrapper pid
 * (which survive the parent's exit) and checks creation times so a reused pid
 * is never killed.
 */
/**
 * Pids from `[pid, parentPid, createdAtMs]` rows that belong to the tree rooted
 * at `root`. A pid is only ours if its creation time fits the lineage: the root
 * was created before the watcher started, and every descendant after its
 * parent. A process holding the root pid that was created later is a reuse; it
 * and anything created after it are left alone. A child of the root must also
 * be created at or after the root itself (or `rootNotBefore` when the root row
 * is gone or reused), since Windows keeps a stale parent pid on orphans whose
 * parent exited, and that pid can later belong to the root. Without a known
 * root creation time nothing is owned. Runs inside the watcher script, so it
 * must stay self-contained.
 */
export function ownedProcessIds(
  rows: ReadonlyArray<readonly [number, number, number]>,
  root: number,
  watcherStartedAt: number,
  rootNotBefore?: number
): number[] {
  const valid = rows.filter(
    ([pid, ppid, at]) =>
      Number.isInteger(pid) && Number.isInteger(ppid) && Number.isFinite(at) && at > 0
  );
  const rootRow = valid.find(([pid]) => pid === root);
  const impostorAt = rootRow && rootRow[2] > watcherStartedAt ? rootRow[2] : Infinity;
  const created = new Map<number, number>();
  if (rootRow && impostorAt === Infinity) created.set(root, rootRow[2]);
  const childFloor = created.get(root) ?? rootNotBefore;
  if (childFloor === undefined || !Number.isFinite(childFloor)) return [];
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, ppid, at] of valid) {
      if (created.has(pid) || pid === root) continue;
      const parentAt = created.get(ppid);
      const ok =
        ppid === root
          ? at >= childFloor && at < impostorAt
          : parentAt !== undefined && at >= parentAt;
      if (ok) {
        created.set(pid, at);
        grew = true;
      }
    }
  }
  return [...created.keys()];
}

function watchParentOnWindows(
  childPid: number,
  spawnedAt: number
): ReturnType<typeof spawn> | undefined {
  const script = `
    const { spawnSync } = require("child_process");
    const [parent, root, since] = process.argv.slice(1).map(Number);
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const watcherStartedAt = Date.now();
    const ownedProcessIds = ${ownedProcessIds.toString()};
    const descendants = () => {
      const ps = "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }";
      const out = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, timeout: ${PID_LOOKUP_TIMEOUT_MS} }).stdout || "";
      const rows = out.trim().split(/\\r?\\n/).map((l) => l.trim().split(" ").map(Number)).filter((r) => r.length === 3 && r[2] >= since);
      return ownedProcessIds(rows, root, watcherStartedAt, since);
    };
    const timer = setInterval(() => {
      if (alive(parent)) {
        if (!alive(root)) process.exit(0);
        return;
      }
      clearInterval(timer);
      for (const pid of descendants()) spawnSync("taskkill", ["/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true, timeout: ${PID_LOOKUP_TIMEOUT_MS} });
      process.exit(0);
    }, 500);
  `;
  try {
    // Run outside the user's cwd so the watcher never holds that directory open.
    const watcher = spawn(
      process.execPath,
      ["-e", script, String(process.pid), String(childPid), String(spawnedAt)],
      { cwd: path.dirname(process.execPath), detached: true, stdio: "ignore", windowsHide: true }
    );
    watcher.on("error", () => {});
    watcher.unref();
    return watcher;
  } catch {
    // Best effort; normal shutdown still kills the tree.
    return undefined;
  }
}

const orphanWatchers = new Set<ReturnType<typeof spawn>>();

function killWatcher(watcher: ReturnType<typeof spawn>): void {
  try {
    watcher.kill();
  } catch {
    return;
  }
}

function stopOrphanWatchers(): void {
  for (const watcher of orphanWatchers) killWatcher(watcher);
  orphanWatchers.clear();
}

/** Watch for a forced parent exit on Windows until the child exits or errors. */
export function guardWindowsOrphans(child: ReturnType<typeof spawn>, spawnedAt: number): void {
  const watcher = isWindows && child.pid ? watchParentOnWindows(child.pid, spawnedAt) : undefined;
  if (!watcher) return;

  if (orphanWatchers.size === 0) process.once("exit", stopOrphanWatchers);
  orphanWatchers.add(watcher);

  const cleanup = () => {
    child.removeListener("exit", cleanup);
    child.removeListener("error", cleanup);
    orphanWatchers.delete(watcher);
    if (orphanWatchers.size === 0) process.removeListener("exit", stopOrphanWatchers);
    killWatcher(watcher);
  };
  child.once("exit", cleanup);
  child.once("error", cleanup);
}

/**
 * Kill a child process and its entire process tree. On Unix, when the child
 * was spawned with `detached: true`, it leads its own process group and
 * process.kill(-pid) reaches every descendant. On Windows, taskkill /T walks
 * the tree. Falls back to killing just the child when neither is possible.
 */
export function killTree(
  child: ReturnType<typeof spawn>,
  signal: NodeJS.Signals = "SIGTERM"
): void {
  if (!child.pid) {
    child.kill(signal);
    return;
  }
  if (isWindows) {
    killWindowsTree(child.pid);
    return;
  }
  try {
    process.kill(-child.pid, signal);
    return;
  } catch {
    // Process group may already be gone; fall through
  }
  try {
    child.kill(signal);
  } catch {
    // Already dead
  }
}

// ---------------------------------------------------------------------------
// Port configuration
// ---------------------------------------------------------------------------

/**
 * Return the protocol-standard port for the given scheme.
 * HTTPS -> 443, HTTP -> 80.
 */
export function getProtocolPort(tls: boolean): number {
  return tls ? DEFAULT_HTTPS_PORT : DEFAULT_HTTP_PORT;
}

/**
 * Return the effective default proxy port. Reads the PORTLESS_PORT env var
 * first, then falls back to the protocol-standard port (443 for HTTPS,
 * 80 for HTTP). When `tls` is undefined the legacy fallback (1355) is used
 * so callers that don't yet know the protocol get backward-compatible behavior.
 */
export function getDefaultPort(tls?: boolean): number {
  const envPort = process.env.PORTLESS_PORT;
  if (envPort) {
    const port = parsePort(envPort);
    if (port !== null) return port;
  }
  return tls === undefined ? FALLBACK_PROXY_PORT : getProtocolPort(tls);
}

// ---------------------------------------------------------------------------
// State directory resolution
// ---------------------------------------------------------------------------

/**
 * Determine the state directory.
 * Always returns USER_STATE_DIR (~/.portless) unless PORTLESS_STATE_DIR is set.
 */
export function resolveStateDir(): string {
  if (process.env.PORTLESS_STATE_DIR) return process.env.PORTLESS_STATE_DIR;
  return USER_STATE_DIR;
}

/** TLDs that work but have known pitfalls worth warning about. */
export const RISKY_TLDS = new Map<string, string>([
  ["local", "conflicts with mDNS/Bonjour on macOS"],
  ["dev", "Google-owned; browsers force HTTPS via preloaded HSTS"],
  ["app", "Google-owned; browsers force HTTPS via preloaded HSTS"],
  ["com", "public TLD; DNS requests will leak to the internet"],
  ["org", "public TLD; DNS requests will leak to the internet"],
  ["net", "public TLD; DNS requests will leak to the internet"],
  ["io", "public TLD; DNS requests will leak to the internet"],
  ["edu", "public TLD; DNS requests will leak to the internet"],
  ["gov", "public TLD; DNS requests will leak to the internet"],
  ["mil", "public TLD; DNS requests will leak to the internet"],
  ["int", "public TLD; DNS requests will leak to the internet"],
]);

/**
 * Risky TLDs whose failure mode applies to the whole suffix tree, so
 * multi-segment TLDs under them inherit the risk: mDNS claims all of
 * `*.local`, and the `.dev`/`.app` HSTS preload entries carry
 * includeSubDomains. Ownership-class entries (com, org, ...) only matter
 * for a bare TLD — a multi-segment TLD under a domain the user owns is
 * the recommended setup, not a pitfall.
 */
const SUFFIX_RISKY_TLDS = new Set(["local", "dev", "app"]);

/**
 * Look up the risky-TLD warning for a configured TLD. Matches exact entries
 * ("dev"), plus multi-segment TLDs whose suffix carries a tree-wide risk
 * ("example.dev" inherits the HSTS preload).
 */
export function getRiskyTldReason(tld: string): string | undefined {
  const exact = RISKY_TLDS.get(tld);
  if (exact) return exact;
  for (const risky of SUFFIX_RISKY_TLDS) {
    if (tld.endsWith(`.${risky}`)) return RISKY_TLDS.get(risky);
  }
  return undefined;
}

/**
 * Return the effective TLD list. Reads the PORTLESS_TLD env var first,
 * falling back to DEFAULT_TLD ("localhost"). Throws on invalid values.
 */
export function getDefaultTlds(): string[] {
  const val = process.env.PORTLESS_TLD?.trim().toLowerCase();
  if (!val) return [DEFAULT_TLD];
  const tlds = parseTldList(val, "PORTLESS_TLD");
  return tlds.length > 0 ? tlds : [DEFAULT_TLD];
}

/**
 * Return the primary effective TLD. Kept for callers that only need the
 * display or compatibility value.
 */
export function getDefaultTld(): string {
  return getDefaultTlds()[0] ?? DEFAULT_TLD;
}

/**
 * @deprecated Use isHttpsEnvDisabled instead. HTTPS is now enabled by default;
 * check whether it is disabled rather than enabled.
 */
export function isHttpsEnvEnabled(): boolean {
  const val = process.env.PORTLESS_HTTPS;
  return val === "1" || val === "true";
}

/**
 * Return whether HTTPS is explicitly disabled via the PORTLESS_HTTPS env var.
 * PORTLESS_HTTPS=0 is the env-var equivalent of --no-tls.
 */
export function isHttpsEnvDisabled(): boolean {
  const val = process.env.PORTLESS_HTTPS;
  return val === "0" || val === "false";
}

/**
 * Return whether wildcard subdomain fallback is requested via the
 * PORTLESS_WILDCARD env var.
 */
export function isWildcardEnvEnabled(): boolean {
  const val = process.env.PORTLESS_WILDCARD;
  return val === "1" || val === "true";
}

/**
 * Return whether LAN mode is requested via the PORTLESS_LAN env var.
 */
export function isLanEnvEnabled(): boolean {
  const val = process.env.PORTLESS_LAN;
  return val === "1" || val === "true";
}

/**
 * Return whether unprivileged mode is requested via the PORTLESS_UNPRIVILEGED
 * env var: bind the wildcard address, accept loopback peers only, never sudo.
 */
export function isUnprivilegedEnvEnabled(): boolean {
  const val = process.env.PORTLESS_UNPRIVILEGED;
  return val === "1" || val === "true";
}

export function buildProxyStartConfig(options: {
  useHttps: boolean;
  customCertPath?: string | null;
  customKeyPath?: string | null;
  lanMode: boolean;
  lanIp?: string | null;
  lanIpExplicit?: boolean;
  tld: string;
  tlds?: readonly string[];
  useWildcard?: boolean;
  unprivileged?: boolean;
  bindAll?: boolean;
  httpRedirectPort?: number | null;
  foreground?: boolean;
  includePort?: boolean;
  proxyPort?: number;
  skipTrust?: boolean;
  idleExit?: number;
}): { effectiveTld: string; effectiveTlds: string[]; args: string[] } {
  const requestedTlds =
    options.tlds && options.tlds.length > 0
      ? normalizeTlds(options.tlds)
      : normalizeTlds([options.tld]);
  const effectiveTlds = options.lanMode
    ? requestedTlds.includes("local")
      ? requestedTlds
      : requestedTlds.length === 1 && requestedTlds[0] === DEFAULT_TLD
        ? ["local"]
        : normalizeTlds([...requestedTlds, "local"])
    : requestedTlds;
  const effectiveTld = primaryTld(effectiveTlds);
  const defaultOnlyTld = options.lanMode ? "local" : DEFAULT_TLD;
  const args: string[] = [];

  if (options.foreground) {
    args.push("--foreground");
  }

  if (options.includePort && options.proxyPort !== undefined) {
    args.push("--port", options.proxyPort.toString());
  }

  if (options.useHttps) {
    if (options.customCertPath && options.customKeyPath) {
      args.push("--cert", options.customCertPath, "--key", options.customKeyPath);
    } else {
      args.push("--https");
    }
  } else {
    args.push("--no-tls");
  }

  if (options.lanMode) {
    args.push("--lan");
    if (options.lanIp) {
      args.push(options.lanIpExplicit ? "--ip" : INTERNAL_LAN_IP_FLAG, options.lanIp);
    }
  }

  if (effectiveTlds.length > 1 || effectiveTld !== defaultOnlyTld) {
    for (const tld of effectiveTlds) {
      args.push("--tld", tld);
    }
  }

  if (options.useWildcard) {
    args.push("--wildcard");
  }

  if (options.unprivileged) {
    args.push("--unprivileged");
  }

  if (options.bindAll) {
    args.push("--bind-all");
  }

  if (options.useHttps && options.httpRedirectPort !== undefined) {
    const effectivePort = options.proxyPort ?? getProtocolPort(true);
    const defaultRedirect =
      effectivePort === DEFAULT_HTTP_REDIRECT_PORT ? null : DEFAULT_HTTP_REDIRECT_PORT;
    if (options.httpRedirectPort === null && defaultRedirect !== null) {
      args.push("--no-http-redirect");
    } else if (
      typeof options.httpRedirectPort === "number" &&
      options.httpRedirectPort !== defaultRedirect &&
      options.httpRedirectPort !== effectivePort
    ) {
      args.push("--redirect-port", String(options.httpRedirectPort));
    }
  }

  if (options.idleExit) {
    args.push("--idle-exit", "--idle-exit-after", options.idleExit.toString());
  }

  if (options.skipTrust) {
    args.push("--skip-trust");
  }

  return { effectiveTld, effectiveTlds, args };
}

/** Read-only snapshot of the proxy that every status and doctor path shares. */
export interface ProxyInspection {
  running: boolean;
  pid: number | null;
  port: number;
  settings: ProxySettings;
  stateDir: string | null;
  intendedPort: number;
  occupantPid: number | null;
  occupantIsPortless: boolean | null;
}

/** Proxy status with every key present, whether the proxy runs or not. */
export interface ProxyStatus {
  running: boolean;
  pid: number | null;
  port: number;
  intendedPort: number;
  tls: boolean | null;
  tlds: string[] | null;
  lan: boolean | null;
  unprivileged: boolean | null;
  bindAll: boolean | null;
  bind: ProxyBindMode | null;
  httpRedirectPort: number | null;
  idleExit: number | null;
  stateDir: string | null;
  occupantPid: number | null;
  occupantIsPortless: boolean | null;
}

/**
 * Build the start request an inspection reads from PORTLESS_* env. Idle exit
 * timing cannot change the intended port, so it is dropped here.
 */
function parseEnvRequestForInspect(env: NodeJS.ProcessEnv): ProxyStartRequest {
  const safe: NodeJS.ProcessEnv = { ...env };
  const dropInvalidPort = (name: string): void => {
    const raw = safe[name]?.trim();
    if (raw && parsePort(raw) === null) delete safe[name];
  };
  dropInvalidPort("PORTLESS_PORT");
  dropInvalidPort("PORTLESS_REDIRECT_PORT");
  const httpRedirect = safe.PORTLESS_HTTP_REDIRECT?.trim();
  if (httpRedirect === "0" || httpRedirect === "false") delete safe.PORTLESS_REDIRECT_PORT;
  delete safe.PORTLESS_IDLE_EXIT_AFTER;
  const tld = safe.PORTLESS_TLD?.trim();
  if (tld) {
    try {
      parseTldList(tld, "PORTLESS_TLD");
    } catch {
      delete safe.PORTLESS_TLD;
    }
  }
  try {
    return parseProxyEnvRequest(safe);
  } catch {
    return {};
  }
}

/**
 * Report what the proxy is doing without writing or deleting anything. The CLI,
 * the MCP server, and doctor all read this so they agree on one answer.
 */
async function inspectProxyInternal(
  options:
    | {
        port?: number;
        env?: NodeJS.ProcessEnv;
        request?: ProxyStartRequest;
      }
    | undefined,
  includeOccupant: boolean
): Promise<ProxyInspection> {
  const env = options?.env ?? process.env;
  const baseRequest = options?.request ?? parseEnvRequestForInspect(env);
  const request = {
    ...(options?.port !== undefined ? { ...baseRequest, port: options.port } : baseRequest),
    idleExitAfter: undefined,
  };
  const defaultDir = env.PORTLESS_STATE_DIR || USER_STATE_DIR;
  const defaultSettings = new ProxyState(defaultDir).read();
  const intendedMode = resolveProxyMode(request, defaultSettings, {
    recoverCrashedState: hasRecoverableSession(defaultSettings),
  });
  const intendedPort = options?.port ?? intendedMode.port;
  const verifyRecordedPid = (settings: ProxySettings): number | null => {
    if (settings.pid === null || !isProcessAlive(settings.pid)) return null;
    const liveStart = settings.startTime !== null ? getProcessStartTime(settings.pid) : null;
    const startMatches =
      settings.startTime === null || liveStart === null || liveStart === settings.startTime;
    return startMatches ? settings.pid : null;
  };
  const isOwnedByStateDir = (
    settings: ProxySettings,
    port: number,
    verifiedPid: number | null
  ): boolean => {
    if (settings.port !== port) return false;
    if (settings.pid !== null && verifiedPid === null) return false;
    return true;
  };
  const resolveRunningPids = (
    settings: ProxySettings,
    port: number,
    existingHolders?: number[]
  ): { pid: number | null; occupantPid: number | null } => {
    const pid = verifyRecordedPid(settings);
    if (!includeOccupant) return { pid, occupantPid: pid };
    const holders = existingHolders ?? findPidsOnPort(port);
    return { pid, occupantPid: holders[0] ?? pid };
  };
  const running = (
    settings: ProxySettings,
    port: number,
    stateDir: string | null,
    pid: number | null,
    occupantPid: number | null
  ): ProxyInspection => ({
    running: true,
    pid,
    port,
    settings,
    stateDir,
    intendedPort,
    occupantPid,
    occupantIsPortless: true,
  });
  const stopped = (
    port: number,
    stateDir: string,
    occupantPid: number | null = null,
    occupantIsPortless: boolean | null = null
  ): ProxyInspection => ({
    running: false,
    pid: null,
    port,
    settings: defaultSettings,
    stateDir,
    intendedPort: port,
    occupantPid,
    occupantIsPortless,
  });
  const stoppedResult = async (port: number, stateDir: string): Promise<ProxyInspection> => {
    if (!includeOccupant) return stopped(port, stateDir);
    if (await isProxyRunning(port)) return stopped(port, stateDir, findPidOnPort(port), true);
    if (await isPortListening(port)) return stopped(port, stateDir, findPidOnPort(port), false);
    return stopped(port, stateDir);
  };

  if (env.PORTLESS_STATE_DIR) {
    const stateDir = env.PORTLESS_STATE_DIR;
    const recordedPort = defaultSettings.port;
    if (
      !includeOccupant &&
      options?.port === undefined &&
      defaultSettings.lanIp === null &&
      (recordedPort === null || recordedPort === intendedPort)
    ) {
      return stopped(intendedPort, stateDir);
    }
    if (
      recordedPort !== null &&
      (options?.port === undefined || options.port === recordedPort) &&
      (await isProxyRunning(recordedPort))
    ) {
      const { pid, occupantPid } = resolveRunningPids(defaultSettings, recordedPort);
      if (isOwnedByStateDir(defaultSettings, recordedPort, pid)) {
        return running(defaultSettings, recordedPort, stateDir, pid, occupantPid);
      }
      if (recordedPort === intendedPort) {
        return stopped(
          intendedPort,
          stateDir,
          includeOccupant ? (occupantPid ?? findPidOnPort(intendedPort)) : null,
          true
        );
      }
    }
    const targetPort = options?.port ?? intendedPort;
    return stoppedResult(targetPort, stateDir);
  }

  const legacySettings = new ProxyState(LEGACY_SYSTEM_STATE_DIR, {
    followSymlinks: false,
  }).read();

  const matchAttributedRunning = async (probePort: number): Promise<ProxyInspection> => {
    const holders = findPidsOnPort(probePort);
    const holderPid = holders[0] ?? null;
    const claimsProbePort = (settings: ProxySettings, verifiedPid: number | null): boolean =>
      isOwnedByStateDir(settings, probePort, verifiedPid) ||
      (holderPid !== null && settings.pid === holderPid && verifiedPid !== null);
    for (const [settings, dir] of [
      [defaultSettings, USER_STATE_DIR],
      [legacySettings, LEGACY_SYSTEM_STATE_DIR],
    ] as const) {
      const { pid, occupantPid } = resolveRunningPids(settings, probePort, holders);
      if (!claimsProbePort(settings, pid)) continue;
      return running(settings, probePort, dir, pid, occupantPid ?? holderPid);
    }
    const tls = probePort === DEFAULT_HTTPS_PORT || (await isProxyRunning(probePort, true));
    const inferred = defaultProxySettings({
      pid: holderPid,
      port: probePort,
      tls,
      httpRedirectPort:
        tls && probePort !== DEFAULT_HTTP_REDIRECT_PORT ? DEFAULT_HTTP_REDIRECT_PORT : null,
    });
    return running(inferred, probePort, null, holderPid, holderPid);
  };

  if (options?.port !== undefined) {
    if (await isProxyRunning(options.port)) return matchAttributedRunning(options.port);
    return stoppedResult(options.port, USER_STATE_DIR);
  }

  if (defaultSettings.port !== null && (await isProxyRunning(defaultSettings.port))) {
    const { pid, occupantPid } = resolveRunningPids(defaultSettings, defaultSettings.port);
    if (isOwnedByStateDir(defaultSettings, defaultSettings.port, pid)) {
      return running(defaultSettings, defaultSettings.port, USER_STATE_DIR, pid, occupantPid);
    }
  }

  if (legacySettings.port !== null && (await isProxyRunning(legacySettings.port))) {
    const { pid, occupantPid } = resolveRunningPids(legacySettings, legacySettings.port);
    if (isOwnedByStateDir(legacySettings, legacySettings.port, pid)) {
      return running(
        legacySettings,
        legacySettings.port,
        LEGACY_SYSTEM_STATE_DIR,
        pid,
        occupantPid
      );
    }
  }

  const probePorts = new Set([
    DEFAULT_HTTPS_PORT,
    DEFAULT_HTTP_PORT,
    FALLBACK_PROXY_PORT,
    intendedPort,
  ]);
  for (const probePort of probePorts) {
    if (await isProxyRunning(probePort)) return matchAttributedRunning(probePort);
  }

  return stoppedResult(intendedPort, USER_STATE_DIR);
}

/**
 * Inspect the shared proxy read-only: report whether a portless proxy is
 * responding, its persisted settings, the port `proxy start` would target,
 * and any non-portless process holding that port.
 */
export function inspectProxy(options?: {
  port?: number;
  env?: NodeJS.ProcessEnv;
  request?: ProxyStartRequest;
}): Promise<ProxyInspection> {
  return inspectProxyInternal(options, true);
}

/** Project an inspection to the flat status shape that `proxy status --json` prints. */
export function toProxyStatus(inspection: ProxyInspection): ProxyStatus {
  if (inspection.running) {
    return {
      running: true,
      pid: inspection.pid,
      port: inspection.port,
      intendedPort: inspection.intendedPort,
      tls: inspection.settings.tls,
      tlds: inspection.settings.tlds,
      lan: inspection.settings.lanIp !== null,
      unprivileged: inspection.settings.unprivileged,
      bindAll: inspection.settings.bindAll,
      bind: inspection.stateDir === null ? null : inspection.settings.bind,
      httpRedirectPort: inspection.settings.httpRedirectPort,
      idleExit: inspection.settings.idleExit > 0 ? inspection.settings.idleExit : null,
      stateDir: inspection.stateDir,
      occupantPid: inspection.occupantPid,
      occupantIsPortless: true,
    };
  }
  return {
    running: false,
    pid: null,
    port: inspection.intendedPort,
    intendedPort: inspection.intendedPort,
    tls: null,
    tlds: null,
    lan: null,
    unprivileged: null,
    bindAll: null,
    bind: null,
    httpRedirectPort: null,
    idleExit: null,
    stateDir: inspection.stateDir,
    occupantPid: inspection.occupantPid,
    occupantIsPortless: inspection.occupantIsPortless,
  };
}

/**
 * Discover the active proxy's state directory, port, TLS mode, TLD, LAN mode,
 * and current LAN IP when available.
 * Reads the same inspection every other proxy status path uses.
 */
export async function discoverState(): Promise<{
  dir: string;
  port: number;
  tls: boolean;
  tld: string;
  tlds: string[];
  lanMode: boolean;
  lanIp: string | null;
  idleExit: number;
}> {
  const info = await inspectProxyInternal(undefined, false);
  return {
    dir: info.stateDir ?? resolveStateDir(),
    port: info.port,
    tls: info.settings.tls,
    tld: info.settings.tlds[0] ?? DEFAULT_TLD,
    tlds: info.settings.tlds,
    lanMode: info.settings.lanIp !== null,
    lanIp: info.running ? info.settings.lanIp : null,
    idleExit: info.settings.idleExit,
  };
}

// ---------------------------------------------------------------------------
// Port utilities
// ---------------------------------------------------------------------------

/**
 * Check if a portless proxy is listening on the given port at 127.0.0.1.
 * Makes an HTTP(S) request and verifies the X-Portless response header to
 * distinguish the portless proxy from unrelated services.
 *
 * When `tls` is true, uses HTTPS with certificate verification disabled
 * (the proxy may use a self-signed or locally-trusted CA cert).
 */
export function isProxyRunning(port: number, tls = false): Promise<boolean> {
  return probeProxyHeader(port, tls, "HEAD", "/", PORTLESS_HEADER);
}

/**
 * Send one loopback request to a proxy and resolve whether the response
 * carries `header` set to `expected` ("1" by default). Any error or timeout
 * resolves false.
 */
function probeProxyHeader(
  port: number,
  tls: boolean,
  method: string,
  requestPath: string,
  header: string,
  expected = "1"
): Promise<boolean> {
  return new Promise((resolve) => {
    const requestFn = tls ? https.request : http.request;
    const req = requestFn(
      {
        hostname: "127.0.0.1",
        port,
        path: requestPath,
        method,
        timeout: SOCKET_TIMEOUT_MS,
        ...(tls ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        res.resume();
        resolve(res.headers[header.toLowerCase()] === expected);
      }
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

/**
 * Ask a running proxy whether its code supports lazy routes as this run needs
 * them. Proxies started before lazy support answer without the capability
 * header (or 404), and earlier lazy proxies answer an older version, so a
 * caller can ask for a restart instead of registering a route nothing wakes
 * or that is forwarded before its command is confirmed.
 */
export function proxySupportsLazyRoutes(port: number, tls = false): Promise<boolean> {
  return probeProxyHeader(
    port,
    tls,
    "POST",
    LAZY_CAPABILITY_PATH,
    LAZY_CAPABILITY_HEADER,
    LAZY_CAPABILITY_VERSION
  );
}

/**
 * Whether this machine can bind `address` at all. A loopback address outside
 * 127.0.0.1 needs an interface alias on macOS before an app can use it.
 */
export function probeBindAddress(
  address: string
): Promise<{ ok: true } | { ok: false; code?: string }> {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const finish = (result: { ok: true } | { ok: false; code?: string }) => {
      if (settled) return;
      settled = true;
      server.removeAllListeners();
      try {
        server.close();
      } catch {
        void 0;
      }
      resolve(result);
    };
    server.once("error", (err: NodeJS.ErrnoException) =>
      finish({ ok: false, ...(err.code === undefined ? {} : { code: err.code }) })
    );
    server.listen(0, address, () => finish({ ok: true }));
  });
}

/** Lines that tell a user how to make an app bind address usable on this platform. */
export function appHostUnavailableHint(
  address: string,
  platform: NodeJS.Platform = process.platform
): string[] {
  if (platform === "darwin" && !address.includes(":")) {
    return [
      `Add ${address} to the loopback interface, then run the command again:`,
      `  sudo ifconfig lo0 alias ${address} up`,
    ];
  }
  return ["Choose a loopback address this machine can bind, such as 127.0.0.1."];
}

/**
 * Null when this machine can bind `address`; otherwise the error code and the
 * lines that tell the user how to make the address usable.
 */
export async function checkAppHostBindable(
  address: string,
  platform: NodeJS.Platform = process.platform
): Promise<null | { code?: string; lines: string[] }> {
  const probe = await probeBindAddress(address);
  if (probe.ok) return null;
  return {
    ...(probe.code === undefined ? {} : { code: probe.code }),
    lines: appHostUnavailableHint(address, platform),
  };
}

/**
 * Whether the running proxy dials a route's `bindHost` instead of racing both
 * loopback families. A proxy started by an older portless sends no capabilities
 * header, so its routes on another loopback address would fail with 502.
 */
export function proxySupportsRouteBindHost(port: number, tls = false): Promise<boolean> {
  return new Promise((resolve) => {
    const requestFn = tls ? https.request : http.request;
    const req = requestFn(
      {
        hostname: "127.0.0.1",
        port,
        path: "/",
        method: "HEAD",
        timeout: SOCKET_TIMEOUT_MS,
        ...(tls ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        res.resume();
        const value = res.headers[PORTLESS_CAPABILITIES_HEADER.toLowerCase()];
        const header = Array.isArray(value) ? value.join(",") : (value ?? "");
        resolve(
          header
            .split(",")
            .map((entry) => entry.trim())
            .includes(ROUTE_BIND_HOST_CAPABILITY)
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
}

/** Display name for the hosts file in user-facing text. */
export const HOSTS_DISPLAY = process.platform === "win32" ? "hosts file" : "/etc/hosts";

export function hostsUnresolvedMessage(hostnames: string[]): string {
  return `${hostnames.join(", ")} will not resolve. Run: portless hosts sync`;
}

const HOSTS_SYNC_TRIGGER_TIMEOUT_MS = 500;
const UNTRIGGERED_SYNC_CEILING_MS = 3500;

export type HostsSyncTrigger = "acted" | "absent" | "disabled" | "mute";

function probeHostsSyncAuth(
  port: number,
  tls: boolean,
  token: string | null,
  challenge: string,
  signal: AbortSignal
): Promise<"available" | "absent" | "mute"> {
  return new Promise((resolve) => {
    const requestFn = tls ? https.request : http.request;
    const req = requestFn(
      {
        hostname: "127.0.0.1",
        port,
        path: "/",
        method: "HEAD",
        headers: { [HOSTS_SYNC_AUTH_CHALLENGE_HEADER]: challenge },
        signal,
        ...(tls ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        const isPortless = res.headers[PORTLESS_HEADER.toLowerCase()] === "1";
        const expectedProof = token ? createHostsSyncProof(token, challenge) : null;
        const suppliedProof = res.headers[HOSTS_SYNC_AUTH_PROOF_HEADER];
        const available =
          isPortless &&
          typeof suppliedProof === "string" &&
          expectedProof !== null &&
          isValidHostsSyncToken(suppliedProof) &&
          crypto.timingSafeEqual(Buffer.from(suppliedProof), Buffer.from(expectedProof));
        res.resume();
        res.on("end", () => resolve(available ? "available" : isPortless ? "mute" : "absent"));
        res.on("error", () => resolve("mute"));
      }
    );
    req.on("error", (err: NodeJS.ErrnoException) => {
      resolve(err.code === "ECONNREFUSED" || err.code === "ENOTFOUND" ? "absent" : "mute");
    });
    req.end();
  });
}

export async function triggerHostsSync(
  port: number,
  tls = false,
  stateDir = resolveStateDir()
): Promise<HostsSyncTrigger> {
  const signal = AbortSignal.timeout(HOSTS_SYNC_TRIGGER_TIMEOUT_MS);
  const token = readHostsSyncToken(stateDir);
  const challenge = generateHostsSyncChallenge();
  const capability = await probeHostsSyncAuth(port, tls, token, challenge, signal);
  if (capability !== "available") return capability;
  if (!token) return Promise.resolve("mute");
  return new Promise((resolve) => {
    const requestFn = tls ? https.request : http.request;
    const req = requestFn(
      {
        hostname: "127.0.0.1",
        port,
        path: HOSTS_SYNC_PATH,
        method: "POST",
        headers: { [HOSTS_SYNC_AUTH_HEADER]: token },
        signal,
        ...(tls ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        const result =
          res.statusCode === 204 ? "acted" : res.statusCode === 409 ? "disabled" : "mute";
        res.resume();
        res.on("end", () => resolve(result));
        res.on("error", () => resolve("mute"));
      }
    );
    req.on("error", (err: NodeJS.ErrnoException) => {
      resolve(err.code === "ECONNREFUSED" || err.code === "ENOTFOUND" ? "absent" : "mute");
    });
    req.end();
  });
}

/**
 * Warn if a route hostname will not resolve. Issue #364.
 *
 * Reports resolution, not whether the file was written. `.localhost` resolves
 * without a hosts entry on current macOS and glibc (RFC 6761 says SHOULD), so a
 * skipped write there is invisible; a custom TLD resolves on neither.
 *
 * Waits by reading the hosts file, not by re-querying the resolver, because a
 * negative lookup can be cached and a name that is about to resolve would stay
 * negative.
 */
export async function reportHostsSync(
  hostnames: string[],
  port: number,
  tls: boolean,
  lanMode: boolean,
  onWarn: (message: string) => void,
  trigger: (port: number, tls: boolean) => Promise<HostsSyncTrigger> = triggerHostsSync,
  resolves: (hostname: string) => Promise<boolean> = checkHostResolution,
  ceilingMs = UNTRIGGERED_SYNC_CEILING_MS,
  readManaged: () => string[] = getManagedHostnames
): Promise<void> {
  const managed = lanMode
    ? hostnames.filter((hostname) => !hostname.endsWith(".local"))
    : hostnames;
  const found = await trigger(port, tls);

  const unresolved = async () => {
    const checked = await Promise.all(managed.map((hostname) => resolves(hostname)));
    return managed.filter((_, i) => !checked[i]);
  };

  if (found !== "mute") {
    const missing = await unresolved();
    if (missing.length > 0) onWarn(hostsUnresolvedMessage(missing));
    return;
  }

  const deadline = Date.now() + ceilingMs;
  while (Date.now() < deadline) {
    const written = new Set(readManaged());
    if (managed.every((hostname) => written.has(hostname))) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  const missing = await unresolved();
  if (missing.length > 0) onWarn(hostsUnresolvedMessage(missing));
}

/**
 * Run a hosts-file sync and emit a one-time warning when it fails, so a daemon
 * that cannot write does not fill its log with the same line on every route
 * reload.
 *
 * This governs the daemon's own log only. Delivery to users is per request, so
 * this latch cannot silence anyone: several apps registering against the same
 * failing daemon are each told, which an earlier one-shot design got wrong.
 *
 * Returns the next "already warned" state, which the caller threads back in: a
 * failed sync latches it, a successful one re-arms it. An empty-route sync (the
 * warm-up at startup, or all routes removed) has nothing user-visible to write,
 * so its failure must not consume the latch, or the first real route's failure
 * finds it already spent.
 */
export function syncHostsWithWarning(
  hostnames: string[],
  alreadyWarned: boolean,
  onWarn: () => void,
  sync: (hostnames: string[]) => HostsResult = syncHostsFile
): boolean {
  if (sync(hostnames).action !== "failed") return false;
  if (hostnames.length === 0) return alreadyWarned;
  if (!alreadyWarned) onWarn();
  return true;
}

/**
 * Check whether a process is listening on the given port. Without `host` both
 * loopback families are probed; with one, only that address is, so a route
 * whose app binds 127.0.0.2 is not reported as missing.
 */
export function isPortListening(port: number, host?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const cancel = createLoopbackConnection(
      port,
      (error, socket) => {
        clearTimeout(timer);
        socket?.destroy();
        resolve(error === null);
      },
      host
    );
    const timer = setTimeout(cancel, SOCKET_TIMEOUT_MS);
  });
}

// ---------------------------------------------------------------------------
// Process utilities
// ---------------------------------------------------------------------------

/**
 * Parse the PID of a process listening on a given port from netstat output.
 * Exported for testing.
 */
export function parsePidFromNetstat(output: string, port: number): number | null {
  for (const line of output.split(/\r?\n/)) {
    if (!line.includes("LISTENING")) continue;
    const parts = line.trim().split(/\s+/);
    // Format: TCP  0.0.0.0:PORT  0.0.0.0:0  LISTENING  PID
    if (parts.length < 5) continue;
    const localAddr = parts[1];
    const lastColon = localAddr.lastIndexOf(":");
    if (lastColon === -1) continue;
    const addrPort = parseInt(localAddr.substring(lastColon + 1), 10);
    if (addrPort === port) {
      const pid = parseInt(parts[parts.length - 1], 10);
      if (!isNaN(pid) && pid > 0) return pid;
    }
  }
  return null;
}

/**
 * Every listening TCP socket on `port`, from any user, as `socket:[inode]`
 * links the way /proc/PID/fd shows them.
 */
function listeningSocketsFromProc(port: number): Set<string> {
  const sockets = new Set<string>();
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    if (!fs.existsSync(table)) continue;
    for (const line of fs.readFileSync(table, "utf-8").split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields[3] === "0A" && parseInt(fields[1].split(":")[1], 16) === port) {
        sockets.add(`socket:[${fields[9]}]`);
      }
    }
  }
  return sockets;
}

/** Remove from `sockets` every socket link that `pid` holds open. */
function takeHeldSockets(pid: number, sockets: Set<string>): void {
  let fds: string[];
  try {
    fds = fs.readdirSync(`/proc/${pid}/fd`);
  } catch {
    return;
  }
  for (const fd of fds) {
    try {
      sockets.delete(fs.readlinkSync(`/proc/${pid}/fd/${fd}`));
    } catch {
      // The fd closed while it was read.
    }
  }
}

/**
 * Parse every PID listening on `port` from `netstat -ano` output, IPv4 and
 * IPv6 rows alike. The state column is translated on non-English Windows
 * ("ABHÖREN", "À l'écoute"), so a listener is recognized by its foreign
 * address instead: only a listening socket has port 0 there. The pid is the
 * last column. Exported for testing.
 */
export function parseListenerPidsFromNetstat(output: string, port: number): number[] {
  const pids = new Set<number>();
  for (const line of output.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4 || parts[0].toUpperCase() !== "TCP") continue;
    const [, localAddr, foreignAddr] = parts;
    if (!/:0$/.test(foreignAddr)) continue;
    const addrPort = Number(localAddr.slice(localAddr.lastIndexOf(":") + 1));
    const pid = Number(parts[parts.length - 1]);
    if (addrPort === port && Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids];
}

/** Pids of this process and the processes it started, read from Win32_Process. */
function windowsDescendantsOfSelf(): Set<number> {
  const ps =
    "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }";
  const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
    encoding: "utf-8",
    timeout: PID_LOOKUP_TIMEOUT_MS,
    windowsHide: true,
  });
  const rows = output
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim().split(" ").map(Number))
    .filter(
      (row): row is [number, number, number] => row.length === 3 && row.every(Number.isFinite)
    );
  return new Set(ownedProcessIds(rows, process.pid, Date.now()));
}

/**
 * Listening TCP sockets on `port` in BSD `netstat -an` output (macOS), as
 * `family address` keys such as `4 127.0.0.1`, `6 ::1` or `6 *`. netstat
 * lists every user's sockets. Null when the list is not a complete snapshot:
 * netstat notes when sockets were created or deleted while it read the table
 * ("Some tcp sockets may have been created or deleted.", in any wording), and
 * then a socket can be missing. Exported for testing.
 */
export function parseBsdNetstatListeners(output: string, port: number): string[] | null {
  if (/sockets?\s+may\s+have\s+been\s+(created|deleted)/i.test(output)) return null;
  const keys: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 6 || !parts[0].startsWith("tcp") || parts[parts.length - 1] !== "LISTEN") {
      continue;
    }
    const local = parts[3];
    const dot = local.lastIndexOf(".");
    if (dot === -1 || Number(local.slice(dot + 1)) !== port) continue;
    const family =
      parts[0] === "tcp4" ? "4" : parts[0] === "tcp" && !local.includes(":") ? "4" : "6";
    keys.push(`${family} ${local.slice(0, dot)}`);
  }
  return keys;
}

/**
 * Listening sockets on `port` in `lsof -F ptn` output, with their pid, keyed
 * like parseBsdNetstatListeners. lsof without root lists only what this user
 * may inspect. Exported for testing.
 */
export function parseLsofListeners(
  output: string,
  port: number
): Array<{ pid: number; key: string }> {
  const listeners: Array<{ pid: number; key: string }> = [];
  let pid = 0;
  let family = "";
  for (const line of output.split(/\r?\n/)) {
    const field = line[0];
    const value = line.slice(1);
    if (field === "p") pid = Number(value);
    else if (field === "f") family = "";
    else if (field === "t") family = value === "IPv4" ? "4" : value === "IPv6" ? "6" : "";
    else if (field === "n" && pid > 0 && family) {
      const colon = value.lastIndexOf(":");
      if (colon === -1 || Number(value.slice(colon + 1)) !== port) continue;
      listeners.push({ pid, key: `${family} ${value.slice(0, colon).replace(/^\[|\]$/g, "")}` });
    }
  }
  return listeners;
}

/**
 * Judge the listeners on a port from a full socket list (`netstat`, every
 * user) and the attributed one (`lsof`, possibly partial). Every socket
 * netstat lists must be matched to exactly one socket of the command's
 * `members`; a socket lsof attributes to anything else is `other`, and a
 * socket lsof cannot attribute, or more than one on the same address, leaves
 * the answer `unknown`. Exported for testing.
 */
export function judgeBsdListeners(
  netstatKeys: readonly string[] | null,
  lsofListeners: ReadonlyArray<{ pid: number; key: string }>,
  members: readonly number[]
): "started" | "other" | "unknown" {
  if (lsofListeners.some((listener) => !members.includes(listener.pid))) return "other";
  if (netstatKeys === null || netstatKeys.length === 0) return "unknown";
  const owned = new Set(lsofListeners.map((listener) => listener.key));
  const seen = new Set<string>();
  for (const key of netstatKeys) {
    if (seen.has(key) || !owned.has(key)) return "unknown";
    seen.add(key);
  }
  return "started";
}

/**
 * Run a lookup and return what it wrote to stdout and stderr, so a note on
 * either stream is seen. Any failure throws, so the caller treats the
 * inventory as unknown, except an exit with `emptyStatus` and no output,
 * which the tool uses for "nothing found" (lsof exits 1).
 */
function readLookup(file: string, args: string[], emptyStatus?: number): string {
  const result = spawnSync(file, args, { encoding: "utf-8", timeout: PID_LOOKUP_TIMEOUT_MS });
  if (result.error) throw result.error;
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status === 0) return output;
  if (emptyStatus !== undefined && result.status === emptyStatus && output.trim() === "") return "";
  throw new Error(`${file} exited with ${result.status ?? result.signal}`);
}

/**
 * Who holds the listening sockets on `port`, judged against the command this
 * process started: `started` when at least one listener exists and every one
 * belongs to it, `other` when a listener belongs to anything else, and
 * `unknown` when nothing listens or ownership cannot be established.
 *
 * On Linux every listening socket on the port is counted, including ones of
 * other users, so a socket the command does not hold makes the answer
 * `other`. The command is its process group (`groupId`, the pid spawnCommand
 * reports). Windows has no process groups, so the started processes are the
 * descendants of this one, and netstat lists listeners of every user.
 * Elsewhere netstat lists every socket and lsof attributes the ones it can
 * see; a socket lsof cannot attribute makes the answer `unknown`.
 */
export function portListenerOwner(
  port: number,
  groupId: number | undefined
): "started" | "other" | "unknown" {
  try {
    if (isWindows) {
      const output = execSync("netstat -ano", {
        encoding: "utf-8",
        timeout: PID_LOOKUP_TIMEOUT_MS,
        windowsHide: true,
      });
      const pids = parseListenerPidsFromNetstat(output, port);
      if (pids.length === 0) return "unknown";
      const started = windowsDescendantsOfSelf();
      return pids.every((pid) => pid !== process.pid && started.has(pid)) ? "started" : "other";
    }
    if (groupId === undefined) return "unknown";
    const members = listProcessGroupMembers(groupId);
    if (members === null) return "unknown";
    if (process.platform === "linux") {
      const sockets = listeningSocketsFromProc(port);
      if (sockets.size === 0) return "unknown";
      for (const pid of members) takeHeldSockets(pid, sockets);
      return sockets.size === 0 ? "started" : "other";
    }
    const netstatKeys = parseBsdNetstatListeners(readLookup("netstat", ["-an"]), port);
    const lsofListeners = parseLsofListeners(
      readLookup("lsof", ["-nP", "-a", `-iTCP:${port}`, "-sTCP:LISTEN", "-F", "ptn"], 1),
      port
    );
    return judgeBsdListeners(netstatKeys, lsofListeners, members);
  } catch {
    return "unknown";
  }
}

/**
 * PIDs holding a listening TCP socket on `port`, read from /proc. Like lsof
 * without root, it sees only processes whose file descriptors are readable.
 */
function findPidsOnPortFromProc(port: number): number[] {
  const sockets = listeningSocketsFromProc(port);
  if (sockets.size === 0) return [];
  return fs
    .readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry))
    .filter((pid) => {
      let fds: string[];
      try {
        fds = fs.readdirSync(`/proc/${pid}/fd`);
      } catch {
        return false;
      }
      return fds.some((fd) => {
        try {
          return sockets.has(fs.readlinkSync(`/proc/${pid}/fd/${fd}`));
        } catch {
          return false;
        }
      });
    })
    .map(Number);
}

/**
 * Find all PIDs listening on the given TCP port.
 * Reads /proc on Linux, uses lsof on macOS and netstat on Windows.
 */
export function findPidsOnPort(port: number): number[] {
  try {
    if (process.platform === "linux") return findPidsOnPortFromProc(port);
    if (isWindows) {
      const output = execSync("netstat -ano -p tcp", {
        encoding: "utf-8",
        timeout: PID_LOOKUP_TIMEOUT_MS,
        windowsHide: true,
      });
      const pid = parsePidFromNetstat(output, port);
      return pid === null ? [] : [pid];
    }

    const output = execSync(`lsof -ti tcp:${port} -sTCP:LISTEN`, {
      encoding: "utf-8",
      timeout: PID_LOOKUP_TIMEOUT_MS,
    });
    return output
      .trim()
      .split("\n")
      .map((s) => parseInt(s, 10))
      .filter((n) => !isNaN(n) && n > 0);
  } catch {
    return [];
  }
}

function isProcessGroupAlive(groupId: number): boolean {
  if (isWindows || !Number.isInteger(groupId) || groupId <= 1) return false;
  try {
    process.kill(-groupId, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * PIDs of a process group that have not exited, or null where groups cannot be
 * listed. Unreaped zombies are left out: they keep the group number alive but
 * are not running.
 */
export function listProcessGroupMembers(groupId: number): number[] | null {
  if (isWindows || !Number.isInteger(groupId) || groupId <= 1) return null;
  try {
    const output = execFileSync("ps", ["-e", "-o", "pid=,pgid=,stat="], {
      encoding: "utf-8",
      timeout: PID_LOOKUP_TIMEOUT_MS,
    });
    const members: number[] = [];
    for (const line of output.split("\n")) {
      const [pid, group, stat] = line.trim().split(/\s+/);
      if (Number(group) !== groupId || Number(pid) <= 1) continue;
      if (stat?.startsWith("Z") === true) continue;
      members.push(Number(pid));
    }
    return members;
  } catch {
    return null;
  }
}

/** Whether a process group still has a running member. */
function groupHasLiveMember(groupId: number): boolean {
  const members = listProcessGroupMembers(groupId);
  return members === null ? isProcessGroupAlive(groupId) : members.length > 0;
}

/** Whether this exact process instance is still a member of the group. */
function isGroupMember(pid: number, startTime: string | undefined, groupId: number): boolean {
  return (
    startTime !== undefined &&
    pid > 1 &&
    getProcessGroupId(pid) === groupId &&
    getProcessStartTime(pid) === startTime
  );
}

/**
 * Find the listener a command left on `port` after its launcher exited, for
 * commands that self-daemonize (print an address and exit while the server
 * keeps running). The wait lasts up to `timeoutMs` while processes from the
 * launcher's process group are alive, or after a clean exit, since a detached
 * daemon leaves the group and may bind later. A failed foreground exit with an
 * empty group returns at once. Windows has no process group to watch.
 */
export async function findSelfDaemonizedListener(
  port: number,
  processGroupId: number | undefined,
  timeoutMs: number,
  exitedCleanly = false,
  host?: string
): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await isPortListening(port, host)) {
      const pid = findPidOnPort(port);
      if (pid !== null) return pid;
    }
    const groupAlive =
      !isWindows && processGroupId !== undefined && isProcessGroupAlive(processGroupId);
    if (!groupAlive && !exitedCleanly) return null;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, COMMAND_SHUTDOWN_POLL_MS));
  }
}

/**
 * Read a process's start time. Paired with the PID it identifies one process
 * instance, so a recycled PID does not match. Linux reads the boot-relative
 * tick count from /proc, which wall-clock adjustments cannot shift; other
 * platforms use `ps` in a fixed locale and time zone. Returns null on Windows
 * or when the process does not exist.
 */
export function getProcessStartTime(pid: number): string | null {
  if (isWindows || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === "linux") {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
      // Fields after the parenthesized command name; starttime is field 22.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return fields[19] || null;
    }
    const output = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf-8",
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      timeout: PID_LOOKUP_TIMEOUT_MS,
    });
    return output.trim().replace(/\s+/g, " ") || null;
  } catch {
    return null;
  }
}

/** Read the executable name of a process, without the Windows .exe suffix. Returns null if unreadable. */
export function getProcessCommand(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (isWindows) {
      const output = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction Stop).Name`,
        ],
        { encoding: "utf-8", windowsHide: true, timeout: PID_LOOKUP_TIMEOUT_MS }
      );
      return (
        output
          .trim()
          .replace(/\.exe$/i, "")
          .toLowerCase() || null
      );
    }
    const output = execFileSync("ps", ["-o", "comm=", "-p", String(pid)], {
      encoding: "utf-8",
      timeout: PID_LOOKUP_TIMEOUT_MS,
    });
    return path.basename(output.trim()) || null;
  } catch {
    return null;
  }
}

const SCRIPT_EXTENSIONS: readonly string[] = [".js", ".cjs", ".mjs"];

const WINDOWS_SHIM_EXTENSIONS: readonly string[] = [".cmd", ".bat", ".exe", ".com"];

function isScriptInterpreter(name: string): boolean {
  return ["node", "sh", "bash", "dash", "zsh", "bun", "deno"].includes(name);
}

function isJsInterpreter(name: string): boolean {
  return ["node", "bun", "deno"].includes(name);
}

function isInlineCodeOption(token: string): boolean {
  return (
    ["-e", "--eval", "-p", "--print", "-c"].includes(token) ||
    token.startsWith("--eval=") ||
    token.startsWith("--print=")
  );
}

function isInterpreterOptionWithArgument(token: string): boolean {
  return ["-r", "--require", "--import", "--loader", "--conditions"].includes(token);
}

/** The script a command line runs, or undefined for a non-script or inline code. */
function findScriptArgument(tokens: readonly string[]): string | undefined {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (isInlineCodeOption(token)) return undefined;
    if (isInterpreterOptionWithArgument(token)) {
      index += 1;
      continue;
    }
    if (token.startsWith("-")) continue;
    return token;
  }
  return undefined;
}

/**
 * Outcome of checking what a pid runs: a confirmed match, a match on a Windows
 * shim wrapper whose tree should be killed, a mismatch, or an unreadable command.
 */
export type ProcessCommandVerdict = "match" | "match-tree" | "mismatch" | "unreadable";

/** Split a Windows command line into tokens, keeping each double-quoted span as one token. */
function tokenizeWindowsCommandLine(commandLine: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quoted = false;
  for (const char of commandLine) {
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && /\s/.test(char)) {
      if (current) tokens.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

/** The executable a cmd.exe `/c` command line runs, with any outer quoting removed. */
function cmdExecutableToken(commandLine: string): string {
  const match = commandLine.match(/(?:^|\s)\/c\s+([\s\S]+)$/i);
  if (!match) return "";
  const prefix = commandLine.slice(0, match.index ?? 0);
  const hasStripFlag = /(?:^|\s)\/s(?=\s|$)/i.test(prefix);
  let cmdPart = (match[1] ?? "").trim();
  if (cmdPart.startsWith('"') && cmdPart.endsWith('"') && cmdPart.length >= 2) {
    const quotes = cmdPart.split('"').length - 1;
    if (hasStripFlag || cmdPart.startsWith('""') || quotes > 2) {
      cmdPart = cmdPart.slice(1, -1).trim();
    }
  }
  if (cmdPart.startsWith('"')) {
    const close = cmdPart.indexOf('"', 1);
    return close === -1 ? "" : cmdPart.slice(1, close);
  }
  return cmdPart.match(/^(\S+)/)?.[1] ?? "";
}

/**
 * Match a Windows process against a tunnel binary. A cmd.exe wrapper counts as
 * the shim's whole process tree, and a JS interpreter matches by script basename.
 */
export function matchWindowsCommandLine(
  command: string,
  commandLine: string,
  binary: string
): ProcessCommandVerdict {
  const lowerBinary = binary.toLowerCase();
  if (command === "cmd") {
    const token = cmdExecutableToken(commandLine);
    if (!token) return "mismatch";
    const base = path.win32.basename(token).toLowerCase();
    const matches =
      base === lowerBinary ||
      WINDOWS_SHIM_EXTENSIONS.some((ext) => base === `${lowerBinary}${ext}`);
    return matches ? "match-tree" : "mismatch";
  }
  if (isJsInterpreter(command)) {
    const tokens = tokenizeWindowsCommandLine(commandLine);
    const script = findScriptArgument(tokens.slice(1));
    if (script === undefined) return "mismatch";
    const base = path.win32.basename(script).toLowerCase();
    const matches =
      base === lowerBinary || SCRIPT_EXTENSIONS.some((ext) => base === `${lowerBinary}${ext}`);
    return matches ? "match" : "mismatch";
  }
  return "mismatch";
}

/** Read the full command line of a Windows process, or null when it cannot be read. */
function readWindowsCommandLine(pid: number): string | null {
  try {
    const output = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction Stop).CommandLine`,
      ],
      { encoding: "utf-8", windowsHide: true, timeout: PID_LOOKUP_TIMEOUT_MS }
    );
    return output.trim() || null;
  } catch {
    return null;
  }
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** Whether `script` is `binary`, or `binary` plus a JS extension for a JS interpreter. */
function matchesScriptBasename(script: string, interpreter: string, binary: string): boolean {
  const base = path.basename(script);
  return (
    base === binary ||
    (isJsInterpreter(interpreter) && SCRIPT_EXTENSIONS.some((ext) => base === `${binary}${ext}`))
  );
}

/** Exact argv tokens of a live process from procfs, or null when the cmdline cannot be read. */
function readProcCmdlineTokens(pid: number): string[] | null {
  try {
    const tokens = fs.readFileSync(`/proc/${pid}/cmdline`, "utf-8").split("\0");
    if (tokens.at(-1) === "") tokens.pop();
    return tokens;
  } catch {
    return null;
  }
}

function readPsField(pid: number, field: string): string | null {
  try {
    const output = execFileSync("ps", ["-ww", "-o", field, "-p", String(pid)], {
      encoding: "utf-8",
      timeout: PID_LOOKUP_TIMEOUT_MS,
    }).trim();
    return output || null;
  } catch {
    return null;
  }
}

/**
 * Match a script CLI on Linux from the exact argv the kernel reports, so a path
 * with spaces needs no re-parsing and a real mismatch is never a guess.
 */
function inspectLinuxProcessCommand(pid: number, binary: string): ProcessCommandVerdict {
  const tokens = readProcCmdlineTokens(pid);
  if (!tokens || tokens.length === 0) return "unreadable";
  const interpreter = path.basename(tokens[0] ?? "");
  if (!isScriptInterpreter(interpreter)) return "mismatch";
  const script = findScriptArgument(tokens.slice(1));
  if (script === undefined) return "mismatch";
  return matchesScriptBasename(script, interpreter, binary) ? "match" : "mismatch";
}

/**
 * Match a script CLI on other POSIX systems, where ps prints one command line as
 * a whitespace-joined string. Interpreter flags are skipped and the script path
 * is the first whitespace prefix that exists on disk, so spaces survive.
 */
function inspectPosixProcessCommand(pid: number, binary: string): ProcessCommandVerdict {
  const commFull = readPsField(pid, "comm=");
  const argsLine = readPsField(pid, "args=");
  if (!commFull || !argsLine) return "unreadable";
  const argv0 = argsLine.match(/^(\S+)/)?.[1] ?? "";
  if (argsLine === commFull) return "mismatch";
  let rest = argsLine.startsWith(`${commFull} `)
    ? argsLine.slice(commFull.length).trimStart()
    : argsLine.slice(argv0.length).trimStart();
  const commInterpreter = path.basename(commFull);
  const interpreter = isScriptInterpreter(commInterpreter) ? commInterpreter : path.basename(argv0);
  if (!isScriptInterpreter(interpreter)) return "mismatch";
  while (rest.startsWith("-")) {
    const token = rest.match(/^(\S+)/)?.[1] ?? "";
    if (isInlineCodeOption(token)) return "mismatch";
    rest = rest.slice(token.length).trimStart();
    if (isInterpreterOptionWithArgument(token)) rest = rest.replace(/^\S+\s*/, "");
  }
  if (!rest) return "mismatch";
  const ends: number[] = [rest.length];
  for (let index = 0; index < rest.length; index += 1) {
    if (/\s/.test(rest[index]!)) ends.push(index);
  }
  ends.sort((a, b) => a - b);
  for (const end of ends) {
    const candidate = rest.slice(0, end);
    if (isRegularFile(candidate)) {
      return matchesScriptBasename(candidate, interpreter, binary) ? "match" : "mismatch";
    }
  }
  const flagBoundary = rest.search(/\s-/);
  const fallback = (flagBoundary === -1 ? rest : rest.slice(0, flagBoundary)).trim();
  return matchesScriptBasename(fallback, interpreter, binary) ? "match" : "mismatch";
}

/**
 * Check whether a process runs `binary`, distinguishing a confirmed mismatch
 * from an unreadable process. Script CLIs are matched by script basename using
 * boundary-preserving kernel arguments on Linux and space-aware path resolution
 * on other POSIX platforms.
 */
export function inspectProcessCommand(pid: number, binary: string): ProcessCommandVerdict {
  const command = getProcessCommand(pid);
  if (!command) return "unreadable";
  if (command === binary || (process.platform === "win32" && command === binary.toLowerCase())) {
    return "match";
  }
  if (process.platform === "win32") {
    if (command !== "cmd" && !isJsInterpreter(command)) return "mismatch";
    const commandLine = readWindowsCommandLine(pid);
    if (!commandLine) return "unreadable";
    return matchWindowsCommandLine(command, commandLine, binary);
  }
  return process.platform === "linux"
    ? inspectLinuxProcessCommand(pid, binary)
    : inspectPosixProcessCommand(pid, binary);
}

/**
 * Read the process group a live pid belongs to. Groups outlive their leader, so
 * a match here is evidence about a process, never proof it belongs to us.
 * Returns null on Windows or when the process is gone.
 */
export function getProcessGroupId(pid: number): number | null {
  if (isWindows || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const output = execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], {
      encoding: "utf-8",
      timeout: PID_LOOKUP_TIMEOUT_MS,
    });
    const pgid = Number(output.trim());
    return Number.isInteger(pgid) && pgid > 0 ? pgid : null;
  } catch {
    return null;
  }
}

/**
 * How a recorded process group ended after a stop attempt. A group is only
 * reported as stopped once it has no live member left, so a process that
 * closes its port but keeps running is never reported as killed.
 */
export type ProcessGroupState = "gone" | "stopped" | "survived" | "unverified";

export interface ProcessGroupStop {
  state: ProcessGroupState;
  /** Whether a signal reached the group. */
  signaled: boolean;
  /** A member that outlived the signal, recorded so a retry can verify it. */
  survivor?: { pid: number; startTime: string };
}

/** The member to record for a retry: a live listener of the recorded port first, then any live member. */
function pickGroupSurvivor(
  groupId: number,
  excluded: Set<number>,
  port: number | undefined
): { pid: number; startTime: string } | undefined {
  const members = listProcessGroupMembers(groupId) ?? [];
  const listeners =
    port === undefined ? [] : findPidsOnPort(port).filter((pid) => members.includes(pid));
  for (const pid of [...listeners, ...members]) {
    if (excluded.has(pid)) continue;
    const startTime = getProcessStartTime(pid);
    if (startTime) return { pid, startTime };
  }
  return undefined;
}

/**
 * Try to stop a recorded process group. Every identity recorded for the group is
 * tried, so one stale record cannot hide a valid one, and the group is signaled
 * only while the recorded leader or a recorded member still matches, so a
 * recycled group number is never signaled. The wait ends on real member exit,
 * not on the port closing, and a survivor is a member still running after the
 * signal, so a retry anchor is never a process that already exited.
 */
export async function stopProcessGroup(
  groupId: number,
  leaderStartTimes: (string | undefined)[],
  recordedMembers: { pid: number; startTime: string | undefined }[],
  signal: NodeJS.Signals = "SIGTERM",
  options: { port?: number; timeoutMs?: number } = {}
): Promise<ProcessGroupStop> {
  if (!groupHasLiveMember(groupId)) return { state: "gone", signaled: false };
  const proven =
    leaderStartTimes.some((startTime) => isGroupMember(groupId, startTime, groupId)) ||
    recordedMembers.some((member) => isGroupMember(member.pid, member.startTime, groupId));
  if (!proven) return { state: "unverified", signaled: false };
  let signaled = false;
  try {
    process.kill(-groupId, signal);
    signaled = true;
  } catch {
    signaled = false;
  }
  const deadline = Date.now() + (options.timeoutMs ?? PROCESS_GROUP_EXIT_TIMEOUT_MS);
  while (groupHasLiveMember(groupId)) {
    if (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, PROCESS_GROUP_POLL_MS));
      continue;
    }
    const excluded = new Set([groupId, ...recordedMembers.map((member) => member.pid)]);
    return {
      state: "survived",
      signaled,
      survivor: pickGroupSurvivor(groupId, excluded, options.port),
    };
  }
  return { state: "stopped", signaled };
}

/**
 * Try to find the PID of a process listening on the given TCP port.
 * Reads /proc on Linux, uses lsof on macOS and netstat on Windows.
 * Returns null if the PID cannot be determined.
 */
export function findPidOnPort(port: number): number | null {
  return findPidsOnPort(port)[0] ?? null;
}

/**
 * Poll until the proxy is listening or the timeout is reached.
 * Returns true if the proxy became ready, false on timeout.
 */
export async function waitForProxy(
  port: number,
  maxAttempts = WAIT_FOR_PROXY_MAX_ATTEMPTS,
  intervalMs = WAIT_FOR_PROXY_INTERVAL_MS,
  tls = false
): Promise<boolean> {
  for (let i = 0; i < maxAttempts; i++) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    if (await isProxyRunning(port, tls)) {
      return true;
    }
  }
  return false;
}

/** Escape a string for safe inclusion in a single-quoted shell argument. */
function shellEscape(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * Walk up from `cwd` to the filesystem root, collecting all
 * `node_modules/.bin` directories that exist. Returns them in
 * nearest-first order so the closest binaries take priority.
 */
function collectBinPaths(cwd: string): string[] {
  const dirs: string[] = [];
  let dir = cwd;
  for (;;) {
    const bin = path.join(dir, "node_modules", ".bin");
    if (fs.existsSync(bin)) {
      dirs.push(bin);
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dirs;
}

/**
 * Build a PATH string with `node_modules/.bin` directories prepended and the
 * running node's directory appended as a fallback.
 */
export function augmentedPath(env: NodeJS.ProcessEnv | undefined, cwd?: string): string {
  const source = env ?? process.env;
  // On Windows, the PATH variable may be stored as "Path" (case-insensitive in
  // process.env but case-sensitive in plain objects created via spread).
  const base =
    source.PATH ?? (isWindows ? getEnvCaseInsensitive(source, "PATH") : source.Path) ?? "";
  const bins = collectBinPaths(cwd ?? process.cwd());
  // node's own directory goes last, as a fallback for .cmd wrappers in
  // node_modules/.bin on Windows ("node not recognized"). Ahead of the caller's
  // PATH it would shadow the node a version manager (asdf, nvm, fnm, mise) chose.
  const nodeBin = path.dirname(process.execPath);
  return [...bins, base, nodeBin].filter(Boolean).join(path.delimiter);
}

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  const upperName = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upperName && env[key] !== undefined) return env[key];
  }
  return undefined;
}

function buildChildEnv(
  env: NodeJS.ProcessEnv | undefined,
  cwd?: string
): Record<string, string | undefined> {
  const next = { ...(env ?? process.env) };
  const pathValue = augmentedPath(next, cwd);
  if (isWindows) {
    for (const key of Object.keys(next)) {
      if (key !== "PATH" && key.toUpperCase() === "PATH") delete next[key];
    }
  }
  next.PATH = pathValue;
  return next;
}

function cmdEscape(arg: string): string {
  if (arg === "") return '""';
  if (!/[\s"&|<>^()%!]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, "$1$1")}"`;
}

function buildCmdCommandLine(args: readonly string[]): string {
  return `"${args.map(cmdEscape).join(" ")}"`;
}

function resolveWindowsExecutable(
  cmd: string,
  pathValue: string,
  cwd: string | undefined,
  pathextValue: string | undefined
): string | null {
  if (!cmd) return null;
  const parsedExts = [
    ...new Set(
      (pathextValue ?? "")
        .split(";")
        .map((ext) => ext.trim().toLowerCase())
        .filter((ext) => ext.length > 0 && ext !== ".")
        .map((ext) => (ext.startsWith(".") ? ext : `.${ext}`))
    ),
  ];
  const exts = parsedExts.length > 0 ? parsedExts : [".com", ".exe", ".bat", ".cmd"];

  function isExecutableFile(filePath: string): boolean {
    try {
      return fs.statSync(filePath).isFile();
    } catch {
      return false;
    }
  }

  function probeDir(dir: string, name: string, exts: readonly string[]): string | null {
    if (!name || name === "." || name === "..") return null;
    const ext = path.extname(name).toLowerCase();
    const candidate = path.join(dir, name);
    if (ext && isExecutableFile(candidate)) return path.resolve(candidate);
    if (ext && exts.includes(ext)) return null;
    for (const patExt of exts) {
      const file = candidate + patExt;
      if (isExecutableFile(file)) return path.resolve(file);
    }
    return null;
  }

  if (path.isAbsolute(cmd) || cmd.includes("\\") || cmd.includes("/") || /^[A-Za-z]:/.test(cmd)) {
    if (cmd.endsWith("/") || cmd.endsWith("\\")) return null;
    const resolvedBase = path.resolve(cwd ?? process.cwd(), cmd);
    return probeDir(path.dirname(resolvedBase), path.basename(resolvedBase), exts);
  }

  for (const rawDir of pathValue.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, "");
    if (!dir) continue;
    const resolvedDir = path.resolve(cwd ?? process.cwd(), dir);
    const hit = probeDir(resolvedDir, cmd, exts);
    if (hit) return hit;
  }
  return null;
}

/** The command, args, and verbatim flag to hand to spawn on Windows. */
export interface WindowsSpawnCommand {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

/**
 * Resolve a command for Windows execution, routing `.cmd`/`.bat` shims through
 * `ComSpec` while leaving direct executables and missing commands unchanged so
 * missing binaries still report `ENOENT`.
 */
export function resolveWindowsSpawn(
  binary: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): WindowsSpawnCommand {
  if (process.platform !== "win32") return { command: binary, args: [...args] };
  const pathValue = getEnvCaseInsensitive(env, "PATH") ?? "";
  const pathextValue = getEnvCaseInsensitive(env, "PATHEXT");
  const resolved = resolveWindowsExecutable(binary, pathValue, undefined, pathextValue);
  if (!resolved) return { command: binary, args: [...args] };
  const ext = path.extname(resolved).toLowerCase();
  if (ext === ".exe" || ext === ".com") {
    return { command: resolved, args: [...args] };
  }
  const comSpec = getEnvCaseInsensitive(env, "ComSpec") || "cmd.exe";
  return {
    command: comSpec,
    args: ["/d", "/v:off", "/s", "/c", buildCmdCommandLine([resolved, ...args])],
    windowsVerbatimArguments: true,
  };
}

function planWindowsLaunch(
  argv: readonly string[],
  pathValue: string,
  cwd: string | undefined,
  pathextValue: string | undefined
): { kind: "direct"; file: string; args: string[] } | { kind: "cmd"; commandLine: string } {
  const resolved = resolveWindowsExecutable(argv[0], pathValue, cwd, pathextValue);
  if (resolved) {
    const ext = path.extname(resolved).toLowerCase();
    if (ext === ".exe" || ext === ".com") {
      return { kind: "direct", file: resolved, args: argv.slice(1) };
    }
    return { kind: "cmd", commandLine: buildCmdCommandLine([resolved, ...argv.slice(1)]) };
  }
  return { kind: "cmd", commandLine: buildCmdCommandLine(argv) };
}

/** Spawn a command with augmented PATH, Windows executable resolution, and orphan protection. */
export function spawnChild(
  argv: readonly string[],
  options?: {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    stdio?: StdioOptions;
  }
): ReturnType<typeof spawn> {
  if (argv.length === 0) throw new Error("spawnChild requires a non-empty command");
  const env = buildChildEnv(options?.env, options?.cwd);
  const stdio: StdioOptions = options?.stdio ?? "inherit";
  const spawnedAt = Date.now();

  let child: ReturnType<typeof spawn>;
  if (isWindows) {
    const plan = planWindowsLaunch(
      argv,
      env.PATH ?? "",
      options?.cwd,
      getEnvCaseInsensitive(env, "PATHEXT")
    );
    const comSpec = getEnvCaseInsensitive(env, "ComSpec") || "cmd.exe";
    child =
      plan.kind === "direct"
        ? spawn(plan.file, plan.args, { stdio, env, cwd: options?.cwd })
        : spawn(comSpec, ["/d", "/v:off", "/s", "/c", plan.commandLine], {
            stdio,
            env,
            cwd: options?.cwd,
            windowsVerbatimArguments: true,
          });
  } else {
    child = spawn("/bin/sh", ["-c", `exec ${argv.map(shellEscape).join(" ")}`], {
      stdio,
      env,
      cwd: options?.cwd,
      detached: true,
    });
  }

  guardWindowsOrphans(child, spawnedAt);
  const callerErrorListeners = new Set<unknown>();
  child.on("error", () => {});
  const events: EventEmitter = child;
  events.on(errorMonitor, (err: Error) => {
    if (callerErrorListeners.size === 0) {
      console.error(`Failed to run ${argv[0]}: ${err.message}`);
    }
  });
  child.on("newListener", (event, listener) => {
    if (event === "error") callerErrorListeners.add(listener);
  });
  child.on("removeListener", (event) => {
    if (event !== "error") return;
    const activeListeners = new Set<unknown>(child.listeners("error"));
    for (const listener of callerErrorListeners) {
      if (!activeListeners.has(listener)) callerErrorListeners.delete(listener);
    }
  });
  return child;
}

/** Run a command with signal forwarding, error handling, and exit code propagation. */
export function spawnCommand(
  commandArgs: string[],
  options?: {
    env?: NodeJS.ProcessEnv;
    noStdin?: boolean;
    onCleanup?: () => void | Promise<void>;
    /** Awaited after the command exits on its own, before cleanup runs. */
    onExit?: (childPid: number | undefined, code: number | null) => Promise<void>;
    /** Called with the child's PID, which is also its process group on Unix. */
    onSpawn?: (pid: number) => void;
  }
): CommandRun {
  const stdio: StdioOptions = options?.noStdin ? ["ignore", "inherit", "inherit"] : "inherit";
  const child = spawnChild(commandArgs, { env: options?.env, stdio });
  if (!isWindows && child.pid) options?.onSpawn?.(child.pid);

  let exiting = false;
  let shutdownSignal: NodeJS.Signals | undefined;
  let childExited = false;
  const trackedProcesses = new Map<number, TrackedProcess>();
  let graceTimer: NodeJS.Timeout | undefined;
  let forceTimer: NodeJS.Timeout | undefined;
  let shutdownPoll: NodeJS.Timeout | undefined;

  const cleanup = async (): Promise<void> => {
    if (graceTimer) clearTimeout(graceTimer);
    if (forceTimer) clearTimeout(forceTimer);
    if (shutdownPoll) clearInterval(shutdownPoll);
    const onCleanup = options?.onCleanup;
    if (!onCleanup) return;
    let timeout: NodeJS.Timeout | undefined;
    try {
      // Bound only the wait on an asynchronous cleanup hook, so a hook that
      // returns a promise which never settles cannot keep the CLI from
      // exiting. The timer can fire only while the event loop is free, so a
      // synchronous hook that blocks (for example on file lock acquisition)
      // still blocks the exit; this race cannot interrupt it.
      await Promise.race([
        Promise.resolve().then(() => onCleanup()),
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, COMMAND_CLEANUP_TIMEOUT_MS);
        }),
      ]);
    } catch {
      // Exit cleanup is best-effort.
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  };

  const finish = (code: number) => {
    if (exiting) return;
    exiting = true;
    // The signal listeners stay installed while cleanup runs, so a repeated
    // SIGINT, SIGTERM, or SIGHUP during cleanup is absorbed by `handleSignal`
    // instead of reaching Node's default disposition and killing the process
    // midway through route removal.
    void cleanup().then(() => {
      process.removeListener("SIGINT", onSigInt);
      process.removeListener("SIGTERM", onSigTerm);
      process.removeListener("SIGHUP", onSigHup);
      process.exit(code);
    });
  };

  const finishShutdownIfComplete = () => {
    if (!shutdownSignal || !childExited || hasRunningProcesses(trackedProcesses)) return;
    finish(128 + (SIGNAL_CODES[shutdownSignal] || 15));
  };

  const handleSignal = (signal: NodeJS.Signals) => {
    // Exit cleanup is already running: wait for it to finish instead of
    // signalling the tracked processes again or exiting early.
    if (exiting) return;
    if (shutdownSignal) {
      if (child.pid) trackProcessTree(child.pid, trackedProcesses);
      signalTrackedProcesses(trackedProcesses, signal);
      return;
    }
    shutdownSignal = signal;
    if (child.pid) trackProcessTree(child.pid, trackedProcesses);
    killTree(child, signal);

    graceTimer = setTimeout(() => {
      if (child.pid) trackProcessTree(child.pid, trackedProcesses);
      signalTrackedProcesses(trackedProcesses, "SIGTERM");
    }, COMMAND_SHUTDOWN_GRACE_MS);

    forceTimer = setTimeout(() => {
      if (child.pid) trackProcessTree(child.pid, trackedProcesses);
      signalTrackedProcesses(trackedProcesses, "SIGKILL");
    }, COMMAND_SHUTDOWN_FORCE_MS);

    shutdownPoll = setInterval(finishShutdownIfComplete, COMMAND_SHUTDOWN_POLL_MS);
  };

  const onSigInt = () => handleSignal("SIGINT");
  const onSigTerm = () => handleSignal("SIGTERM");
  // The child runs in its own process group, so it never sees the SIGHUP a
  // closing terminal sends to the foreground group.
  const onSigHup = () => handleSignal("SIGHUP");

  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);
  process.on("SIGHUP", onSigHup);

  child.on("error", (err) => {
    if (exiting || shutdownSignal) return;
    console.error(`Failed to run command: ${err.message}`);
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      console.error(`Is "${commandArgs[0]}" installed and in your PATH?`);
    }
    finish(1);
  });

  child.on("exit", (code, signal) => {
    if (exiting) return;
    childExited = true;
    if (shutdownSignal) {
      finishShutdownIfComplete();
      return;
    }
    if (signal) {
      finish(128 + (SIGNAL_CODES[signal] || 15));
      return;
    }
    const onExit = options?.onExit;
    if (!onExit) {
      finish(code ?? 1);
      return;
    }
    onExit(child.pid, code)
      .catch(() => {
        // Exit hooks are best-effort.
      })
      .finally(() => finish(code ?? 1));
  });

  return { stop: handleSignal };
}

/** Handle on a command started by spawnCommand. */
export interface CommandRun {
  /**
   * Stop the command as a signal to this process would: the child's process
   * tree is signaled, then escalated, and cleanup runs before exit.
   */
  stop(signal: NodeJS.Signals): void;
}

const ELEVATED_PORTLESS_ENV_VARS: readonly string[] = [
  "PORTLESS_STATE_DIR",
  "PORTLESS_PORT",
  "PORTLESS_HTTPS",
  "PORTLESS_TLD",
  "PORTLESS_WILDCARD",
  "PORTLESS_LAN",
  "PORTLESS_LAN_IP",
  "PORTLESS_UNPRIVILEGED",
  "PORTLESS_BIND_ALL",
  "PORTLESS_HTTP_REDIRECT",
  "PORTLESS_REDIRECT_PORT",
  "PORTLESS_IDLE_EXIT",
  "PORTLESS_IDLE_EXIT_AFTER",
  "PORTLESS_SYNC_HOSTS",
  "PORTLESS_OPENSSL_TIMEOUT_MS",
  "PORTLESS_QUIET",
  "PORTLESS_INTERNAL_LAN_IP",
  "PORTLESS_INTERNAL_CLEAN_DIRS",
  "PORTLESS_INTERNAL_CLEAN_STEPS",
  "PORTLESS_INTERNAL_CLEAN_PRESERVE_PROXY",
  "PORTLESS_INTERNAL_CLEAN_PRESERVE_ROUTES",
  "PORTLESS_INTERNAL_SERVICE_ELEVATED",
];

/** Collect allowlisted proxy and daemon PORTLESS_* env vars for sudo env calls, excluding sharing secrets. */
export function collectPortlessEnvArgs(
  env: NodeJS.ProcessEnv = process.env,
  omit: ReadonlySet<string> = new Set()
): string[] {
  const envArgs: string[] = [];
  for (const key of ELEVATED_PORTLESS_ENV_VARS) {
    const value = env[key];
    if (value && !omit.has(key)) {
      envArgs.push(`${key}=${value}`);
    }
  }
  return envArgs;
}

/**
 * Remove an environment variable, matching names case-insensitively on Windows.
 */
export function deleteEnvVar(env: NodeJS.ProcessEnv, name: string): void {
  if (isWindows) {
    const normalized = name.toLowerCase();
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === normalized) delete env[key];
    }
    return;
  }
  delete env[name];
}

/**
 * Prompt the user for input via readline. Returns empty string if stdin closes.
 */
export function prompt(question: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  return new Promise((resolve) => {
    rl.on("close", () => resolve(""));
    rl.question(question, (answer) => {
      resolve(answer.trim().toLowerCase());
      rl.close();
    });
  });
}
