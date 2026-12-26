import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import colors from "./colors.js";
import { DEFAULT_APP_PORT_RANGE, type AppPortStrategy } from "./config.js";
import {
  tailscaleShareFromRoute,
  tailscaleShareKey,
  type TailscaleShareRecord,
} from "./tailscale.js";
import type { RouteInfo } from "./types.js";
import { LAZY_TOKEN_PATTERN } from "./lazy.js";
import {
  openTrustedStateDir,
  StateDirLockError,
  withEnsuredStateDir,
  type TrustedStateDir,
} from "./state-dir.js";
import {
  hasRecordedTunnelPid,
  normalizeRouteTunnels,
  stripLegacyRouteTunnelFields,
  type ProcessTunnelId,
  type RouteTunnelRecord,
  type RouteTunnels,
} from "./tunnel.js";
import {
  explainUnsafeStateDir,
  isErrnoException,
  isProcessAlive as isPidAlive,
  parseLoopbackAddress,
  requireStateDir,
} from "./utils.js";

export type { ProcessTunnelId, RouteTunnelRecord, RouteTunnels };

/** File permission mode for state files. */
export const FILE_MODE = 0o644;

const ROUTES_FILE = "routes.json";
const ROUTES_FILE_MODE = 0o600;
const LOCK_DIR = "routes.lock";
const RANDOM_PORT_ATTEMPTS = 50;

const PORT_RELEASE_POLL_MS = 50;
const PORT_RELEASE_TIMEOUT_MS = 2000;

const BLOCKED_PORTS: ReadonlySet<number> = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);

export async function isPortFree(port: number): Promise<boolean> {
  for (const host of ["127.0.0.1", "::1", "0.0.0.0", "::"]) {
    const free = await new Promise<boolean>((resolve) => {
      const server = net.createServer();
      server.once("error", (err: NodeJS.ErrnoException) => {
        resolve(err.code === "EADDRNOTAVAIL" || err.code === "EAFNOSUPPORT");
      });
      server.listen(port, host, () => server.close(() => resolve(true)));
    });
    if (!free) return false;
  }
  return true;
}

/** 32-bit FNV-1a hash of a key's Unicode code points, so a name maps to a stable start port. */
function hashKey(key: string): number {
  let hash = 0x811c9dc5;
  for (const char of key) {
    hash = (hash ^ (char.codePointAt(0) ?? 0)) >>> 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Yield candidate ports in the order a strategy prefers. Every port in the
 * range is yielded once, so an exhausted loop means nothing was left untried.
 */
export function* portCandidates(
  strategy: AppPortStrategy,
  range: readonly [number, number],
  key: string
): Generator<number> {
  const [min, max] = range;
  const size = max - min + 1;
  if (strategy === "random") {
    for (let i = 0; i < RANDOM_PORT_ATTEMPTS; i++) {
      yield min + Math.floor(Math.random() * size);
    }
    for (let port = min; port <= max; port++) yield port;
    return;
  }
  if (strategy === "sequential") {
    for (let port = min; port <= max; port++) yield port;
    return;
  }
  const start = hashKey(key) % size;
  for (let i = 0; i < size; i++) {
    yield min + ((start + i) % size);
  }
}

export interface RouteMapping extends RouteInfo {
  pid: number;
  /** Set when a write keeps this record after its owner died, so a reused PID cannot make it active again. */
  retired?: true;
  /** Process group of the command portless spawned for this route. */
  childPgid?: number;
  /** Start time of the process group leader, as reported by `ps`. */
  childStartTime?: string;
  orphanPid?: number;
  orphanStartTime?: string;
  tailscaleUrl?: string;
  tailscaleShare?: TailscaleShareRecord;
  tailscaleSharePending?: true;
  tailscaleHttpsPort?: number;
  tailscaleFunnel?: boolean;
  /** Public URL and process id of each sharing tunnel, keyed by backend. */
  tunnels?: RouteTunnels;
  /** Set while a public tunnel for this route starts or runs, so its port stays reserved. */
  tunnelPending?: true;
}

export type RouteMetadataPatch = {
  childPgid?: number | null;
  childStartTime?: string | null;
  tailscaleUrl?: string | null;
  tailscaleShare?: TailscaleShareRecord | null;
  tailscaleSharePending?: true | null;
  tailscaleHttpsPort?: number | null;
  tailscaleFunnel?: boolean | null;
  tunnels?: Partial<Record<ProcessTunnelId, RouteTunnelRecord | null>> | null;
  tunnelPending?: true | null;
  lazy?: RouteInfo["lazy"] | null;
};

/** A live route that holds a port in the range a forced registration wants. */
interface ConflictingOwner {
  pid: number;
  port: number;
  tunnelPids: number[];
}

/** The owners a forced registration can reclaim from, plus the pids it already signaled. */
type ReclaimedRange = {
  owners: ConflictingOwner[];
  preKilledPids: number[];
};

/** A routes file that exists but cannot be read or parsed, so it is not an empty table. */
export class RoutesFileError extends Error {
  constructor(
    readonly file: string,
    readonly reason: "corrupt" | "unreadable",
    message: string
  ) {
    super(message);
    this.name = "RoutesFileError";
  }
}

export function isValidUpstream(value: unknown): value is NonNullable<RouteInfo["upstream"]> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const upstream = value as Record<string, unknown>;
  if (Object.keys(upstream).some((key) => key !== "tls" && key !== "host")) return false;
  if ("tls" in upstream && typeof upstream.tls !== "boolean") return false;
  if (!("host" in upstream)) return true;
  if (typeof upstream.host !== "string" || !upstream.host) return false;
  const authority = upstream.host;
  const match = /^(\[[^\]]+\]|[^:]+)(?::([0-9]+))?$/.exec(authority);
  if (!match) return false;
  const hostname = match[1];
  if (
    match[2] !== undefined &&
    (match[2].length > 5 || Number(match[2]) < 1 || Number(match[2]) > 65535)
  )
    return false;
  if (hostname.startsWith("[")) return net.isIPv6(hostname.slice(1, -1));
  if (/^[0-9.]+$/.test(hostname) && hostname.includes(".")) return net.isIPv4(hostname);
  if (hostname.length > 253) return false;
  return hostname.split(".").every((label) => /^(?!-)[a-z0-9-]{1,63}(?<!-)$/i.test(label));
}

/**
 * Public lazy start state of a route: `idle` before the first request starts
 * its command, `starting` once the command runs but is not confirmed
 * listening yet. Undefined for a route that is not lazy or already serving.
 * The control port stays internal.
 */
export type LazyRouteState = "idle" | "starting";

export function lazyRouteState(route: Pick<RouteInfo, "lazy">): LazyRouteState | undefined {
  if (route.lazy === undefined) return undefined;
  return route.lazy.controlPort !== undefined ? "idle" : "starting";
}

/** Runtime check that a parsed JSON value is a valid lazy route marker. */
function isValidLazy(value: unknown): value is NonNullable<RouteInfo["lazy"]> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const lazy = value as Record<string, unknown>;
  if (Object.keys(lazy).some((key) => key !== "controlPort" && key !== "token")) return false;
  // The wake endpoint and its token are recorded and retired together.
  if ("controlPort" in lazy !== "token" in lazy) return false;
  if (!("controlPort" in lazy)) return true;
  const port = lazy.controlPort;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) return false;
  return typeof lazy.token === "string" && LAZY_TOKEN_PATTERN.test(lazy.token);
}

/** Runtime check for a stored loopback bind address: the exact form the proxy dials. */
function isValidBindHost(value: unknown): value is string {
  return typeof value === "string" && parseLoopbackAddress(value) === value;
}

/** Runtime check that a parsed JSON value is a valid RouteMapping. */
function isValidRoute(value: unknown): value is RouteMapping {
  if (typeof value !== "object" || value === null) return false;
  const r = value as RouteMapping;
  return (
    typeof r.hostname === "string" &&
    typeof r.port === "number" &&
    typeof r.pid === "number" &&
    (!("upstream" in value) || isValidUpstream(r.upstream)) &&
    (!("lazy" in value) || isValidLazy(r.lazy)) &&
    (!("bindHost" in value) || isValidBindHost(r.bindHost)) &&
    (!("cwd" in value) || (typeof r.cwd === "string" && r.cwd.length > 0)) &&
    (!("worktreeRoot" in value) ||
      (typeof r.worktreeRoot === "string" && r.worktreeRoot.length > 0)) &&
    (!("branch" in value) || (typeof r.branch === "string" && r.branch.length > 0))
  );
}

/** Keep a stored route with its tunnel metadata in the normalized `tunnels` shape. */
function normalizeRoute(route: RouteMapping): RouteMapping {
  const raw = route as unknown as Record<string, unknown>;
  const normalized = stripLegacyRouteTunnelFields(raw) as unknown as RouteMapping;
  const tunnels = normalizeRouteTunnels(raw);
  if (tunnels === undefined) delete normalized.tunnels;
  else normalized.tunnels = tunnels;
  return normalized;
}

/** Whether two entries describe the same route and the same recorded process group. */
function isSameRouteRecord(a: RouteMapping, b: RouteMapping): boolean {
  return (
    a.hostname === b.hostname &&
    a.port === b.port &&
    a.pid === b.pid &&
    a.childPgid === b.childPgid &&
    a.childStartTime === b.childStartTime
  );
}

/**
 * Whether the portless process that registered an entry is gone. A retired
 * record stays stale whatever runs under its PID now; aliases never go stale.
 */
function isOwnerStale(route: RouteMapping): boolean {
  return route.retired === true || (route.pid !== 0 && !isPidAlive(route.pid));
}

function hasTailscaleShare(route: RouteMapping): boolean {
  return route.tailscaleShare !== undefined || route.tailscaleHttpsPort !== undefined;
}

/** Every recorded public tunnel process that forwards traffic to the route's port. */
function recordedTunnelPids(route: RouteMapping): number[] {
  if (!route.tunnels) return [];
  const pids: number[] = [];
  for (const record of Object.values(route.tunnels)) {
    if (record?.pid !== undefined && Number.isInteger(record.pid) && record.pid > 0) {
      pids.push(record.pid);
    }
  }
  return pids;
}

/** Whether the route records a public tunnel at all, running or not. */
function hasRecordedTunnel(route: RouteMapping): boolean {
  if (route.tunnelPending === true) return true;
  if (!route.tunnels) return false;
  return Object.values(route.tunnels).some(
    (record) => record?.url !== undefined || record?.pid !== undefined
  );
}

/** Whether a recorded public tunnel for the route still runs or is still starting. */
function hasLiveRecordedTunnel(route: RouteMapping): boolean {
  return (
    (!isOwnerStale(route) && route.tunnelPending === true) ||
    recordedTunnelPids(route).some((tunnelPid) => isPidAlive(tunnelPid))
  );
}

/** What a stored route record means right now. */
export type RouteState = "active" | "live-missing-dir" | "dead" | "stale-with-share";

/** Whether a live route's recorded working directory no longer exists. */
function isRouteCwdMissing(route: RouteMapping): boolean {
  if (route.pid === 0 || !route.cwd) return false;
  try {
    return !fs.statSync(route.cwd).isDirectory();
  } catch (err) {
    return isErrnoException(err) && (err.code === "ENOENT" || err.code === "ENOTDIR");
  }
}

/** Classify a stored route, so every caller decides on the same named state. */
export function classifyRoute(route: RouteMapping): RouteState {
  if (isOwnerStale(route)) return hasTailscaleShare(route) ? "stale-with-share" : "dead";
  if (isRouteCwdMissing(route)) return "live-missing-dir";
  return "active";
}

function isStaleState(state: RouteState): boolean {
  return state === "dead" || state === "stale-with-share";
}

/** Whether a stale entry still records a process group, share or member worth recovering. */
function hasRecoveryData(route: RouteMapping): boolean {
  return (
    route.childPgid !== undefined ||
    route.childStartTime !== undefined ||
    route.orphanPid !== undefined ||
    route.orphanStartTime !== undefined ||
    hasTailscaleShare(route) ||
    hasRecordedTunnelPid(route.tunnels)
  );
}

/**
 * Entries a write keeps: every live route plus stale records that still hold
 * recovery data. Each kept stale record is retired.
 */
function retainStaleRecords(routes: RouteMapping[]): RouteMapping[] {
  return routes.flatMap((route) => {
    if (!isOwnerStale(route)) return [route];
    return hasRecoveryData(route) ? [{ ...route, retired: true as const }] : [];
  });
}

/**
 * Put every active entry before stale recovery records, preserving relative
 * order within each group. Readers and on-disk consumers use the first entry
 * for a hostname, so an active route must never follow a closed generation.
 */
function orderActiveFirst(routes: RouteMapping[]): RouteMapping[] {
  const active: RouteMapping[] = [];
  const stale: RouteMapping[] = [];
  for (const route of routes) {
    (isOwnerStale(route) ? stale : active).push(route);
  }
  return [...active, ...stale];
}

/** The entry a writer or takeover means by a hostname: the first live one. */
function findActiveRouteEntry(routes: RouteMapping[], hostname: string): RouteMapping | undefined {
  return routes.find((route) => route.hostname === hostname && !isOwnerStale(route));
}

type RoutesSnapshot = { routes: RouteMapping[]; skipped: unknown[] };

function hasSkippedRoute(skipped: readonly unknown[], hostname: string): boolean {
  return skipped.some(
    (value) =>
      typeof value === "object" &&
      value !== null &&
      "hostname" in value &&
      value.hostname === hostname
  );
}

function isReplacedSkippedEntry(value: unknown, hostnames: readonly string[] | undefined): boolean {
  if (hostnames === undefined || typeof value !== "object" || value === null) return false;
  return "hostname" in value && typeof value.hostname === "string"
    ? hostnames.includes(value.hostname)
    : false;
}

/**
 * Thrown when a route is already registered by a live process and --force was
 * not specified. Carries the stored record and its state so callers can explain
 * the conflict; with --force, the existing process is killed instead.
 */
export class RouteConflictError extends Error {
  readonly hostname: string;
  readonly existingPid: number;
  readonly route: RouteMapping;
  readonly state: RouteState;

  constructor(hostname: string, route: RouteMapping) {
    super(
      route.pid === 0
        ? `"${hostname}" is a static alias. Use --force to replace it; re-add the alias with "portless alias" afterwards.`
        : `"${hostname}" is already registered by a running process (PID ${route.pid}). Use --force to override.`
    );
    this.name = "RouteConflictError";
    this.hostname = hostname;
    this.existingPid = route.pid;
    this.route = route;
    this.state = classifyRoute(route);
  }
}

/**
 * Manages route mappings stored as a JSON file on disk.
 * Supports file locking and stale-route cleanup.
 */
export class RouteStore {
  /** The state directory path. */
  readonly dir: string;
  private readonly routesPath: string;
  private readonly onWarning: (message: string) => void;

  constructor(dir: string, options?: { onWarning?: (message: string) => void }) {
    this.dir = dir;
    this.routesPath = path.join(dir, ROUTES_FILE);
    this.onWarning = options?.onWarning ?? ((message) => console.warn(colors.yellow(message)));
  }

  ensureDir(): void {
    requireStateDir(this.dir);
  }

  /**
   * Why what this directory records must not be acted on (processes to signal,
   * hostnames to publish, tunnels to stop), or null when only its owner can
   * change it. A directory that does not exist yet records nothing.
   */
  untrustedReason(): string | null {
    return fs.existsSync(this.dir) ? explainUnsafeStateDir(this.dir) : null;
  }

  /** Routes for the proxy to serve. Throws when the directory cannot be trusted. */
  loadTrustedRoutes(options?: { includeStale?: boolean }): RouteMapping[] {
    const opened = openTrustedStateDir(this.dir);
    if (opened.status === "missing") return [];
    if (opened.status !== "ok") {
      throw new Error(`Cannot use state directory ${this.dir}: ${opened.error}`);
    }
    try {
      const { routes } = this.readRoutesFile(opened.handle);
      return options?.includeStale ? routes : routes.filter((route) => !isOwnerStale(route));
    } finally {
      opened.handle.close();
    }
  }

  getRoutesPath(): string {
    return this.routesPath;
  }

  watch(onChange: () => void): () => void {
    return withEnsuredStateDir(this.dir, (handle) => {
      let debounceTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        const watcher = fs.watch(handle.basePath, (_event, filename) => {
          if (filename && filename !== ROUTES_FILE) return;
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(onChange, 100);
        });
        return () => {
          if (debounceTimer) clearTimeout(debounceTimer);
          watcher.close();
        };
      } catch {
        console.warn(
          colors.yellow("fs.watch unavailable; falling back to polling for route changes")
        );
        const pollingInterval = setInterval(onChange, 3000);
        return () => clearInterval(pollingInterval);
      }
    });
  }

  /** Whether the process that owns `route` is still running. */
  isRouteOwnerAlive(route: RouteMapping): boolean {
    return !isOwnerStale(route);
  }

  loadRoutes(options?: { includeStale?: boolean }): RouteMapping[] {
    return this.loadTrustedRoutes(options);
  }

  /**
   * The live route a hostname resolves to in the trusted table, if any.
   * Throws when the state directory cannot be trusted or the routes file cannot be read.
   */
  findActiveRoute(hostname: string): RouteMapping | undefined {
    return findActiveRouteEntry(this.loadTrustedRoutes(), hostname);
  }

  /**
   * Run `run` while holding the route lock, with one verified state directory
   * handle open for the whole sequence so every read and write stays on it.
   */
  private withLock<T>(run: (handle: TrustedStateDir) => T): T {
    return withEnsuredStateDir(this.dir, (handle) => {
      try {
        return handle.withLock(LOCK_DIR, () => run(handle));
      } catch (err) {
        if (err instanceof StateDirLockError) throw new Error("Failed to acquire route lock");
        throw err;
      }
    });
  }

  /**
   * Read and validate the routes file through the pinned handle. A missing file
   * is an empty table. Security refusals from the handle propagate unchanged;
   * unreadable or corrupt content throws RoutesFileError.
   */
  private readRoutesFile(handle: TrustedStateDir): RoutesSnapshot {
    let raw: Buffer | null;
    try {
      raw = handle.readFile(ROUTES_FILE);
    } catch (err) {
      if (!isErrnoException(err)) throw err;
      throw new RoutesFileError(
        this.routesPath,
        "unreadable",
        `Could not read routes file ${this.routesPath}: ${err.message}`
      );
    }
    if (raw === null) return { routes: [], skipped: [] };
    return this.parseRoutesContent(raw.toString("utf-8"));
  }

  private parseRoutesContent(raw: string): RoutesSnapshot {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new RoutesFileError(
        this.routesPath,
        "corrupt",
        `Corrupted routes file (invalid JSON): ${this.routesPath}. Move it aside.`
      );
    }
    if (!Array.isArray(parsed)) {
      throw new RoutesFileError(
        this.routesPath,
        "corrupt",
        `Corrupted routes file (expected array): ${this.routesPath}. Move it aside.`
      );
    }
    const routes = orderActiveFirst(parsed.filter(isValidRoute).map(normalizeRoute));
    const skipped = parsed.filter((value) => !isValidRoute(value));
    if (skipped.length > 0) {
      this.onWarning?.(`Skipped invalid route entries in ${this.routesPath}`);
    }
    return { routes, skipped };
  }

  /**
   * Apply one change under the route lock. Every write works on the whole
   * stored array, so stale records with recovery data survive route adds,
   * updates, takeover and removals until `prune` resolves them.
   */
  private mutateRoutes<T>(
    mutate: (routes: RouteMapping[], skipped: readonly unknown[]) => { value: T; changed: boolean },
    replaceSkippedHostnames?: readonly string[]
  ): T {
    return this.withLock((handle) => {
      const { routes, skipped } = this.readRoutesFile(handle);
      const outcome = mutate(routes, skipped);
      if (outcome.changed) {
        this.saveRoutes(handle, retainStaleRecords(routes), skipped, replaceSkippedHostnames);
      }
      return outcome.value;
    });
  }

  private saveRoutes(
    handle: TrustedStateDir,
    routes: RouteMapping[],
    skipped: readonly unknown[],
    replaceSkippedHostnames?: readonly string[]
  ): void {
    const kept = skipped.filter((value) => !isReplacedSkippedEntry(value, replaceSkippedHostnames));
    handle.writeAtomicFile(
      ROUTES_FILE,
      JSON.stringify([...orderActiveFirst(routes), ...kept], null, 2),
      ROUTES_FILE_MODE
    );
  }

  async register(input: {
    hostnames: readonly string[];
    pid: number;
    port?: number;
    strategy?: AppPortStrategy;
    range?: readonly [number, number];
    force?: boolean;
    upstream?: RouteInfo["upstream"];
    lazy?: RouteInfo["lazy"];
    bindHost?: string;
    cwd?: string;
    worktreeRoot?: string;
    branch?: string;
  }): Promise<{ port: number; killedPids: number[]; registeredAt: number }> {
    const { pid, force, upstream } = input;
    const hostnames = [...new Set(input.hostnames)];
    const origin = {
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.worktreeRoot ? { worktreeRoot: input.worktreeRoot } : {}),
      ...(input.branch ? { branch: input.branch } : {}),
    };
    if (upstream !== undefined && !isValidUpstream(upstream)) {
      throw new Error("Invalid upstream configuration");
    }
    if (input.lazy !== undefined && !isValidLazy(input.lazy)) {
      throw new Error("Invalid lazy configuration");
    }
    const bindHost = input.bindHost;
    if (bindHost !== undefined && !isValidBindHost(bindHost)) {
      throw new Error("Invalid bind address");
    }
    const registerPort = (
      port: number,
      options: { preKilledPids?: readonly number[] } = {}
    ): { port: number; killedPids: number[]; registeredAt: number } | undefined => {
      const preKilledPids = options.preKilledPids ?? [];
      return this.mutateRoutes(
        (routes, skipped) => {
          const targets = new Set<number>();
          for (const hostname of hostnames) {
            if (!force && hasSkippedRoute(skipped, hostname)) {
              throw new Error(
                `"${hostname}" has an invalid or unsupported stored route. Use --force to replace it.`
              );
            }
            const existing = findActiveRouteEntry(routes, hostname);
            if (existing && existing.pid !== pid) {
              if (!force) throw new RouteConflictError(hostname, existing);
              if (existing.pid !== 0) targets.add(existing.pid);
            }
          }
          // Background Serve/Funnel forwarding can outlive both the owner and
          // its child. Keep its backend reserved until the share is cleaned up.
          const reservedByTailscale = routes.some(
            (route) =>
              route.port === port &&
              (classifyRoute(route) === "stale-with-share" ||
                (hasTailscaleShare(route) &&
                  force &&
                  hostnames.includes(route.hostname) &&
                  route.pid !== pid))
          );
          if (reservedByTailscale) {
            if (input.port !== undefined) {
              throw new Error(
                `Port ${port} is reserved by a Tailscale share. Stop the existing share or run: portless prune`
              );
            }
            return { value: undefined, changed: false };
          }
          if (
            input.port === undefined &&
            routes.some((route) => route.port === port && !isOwnerStale(route))
          ) {
            return { value: undefined, changed: false };
          }
          const reservedByTunnel =
            input.port === undefined &&
            routes.some((route) => route.port === port && hasLiveRecordedTunnel(route));
          if (reservedByTunnel) {
            return { value: undefined, changed: false };
          }
          // A lazy route wakes only when its port refuses a connection, so a
          // second route on the same fixed port would be served by the other
          // app and never start its own command.
          if (input.port !== undefined) {
            const sharing = routes.find(
              (route) =>
                route.port === port &&
                !hostnames.includes(route.hostname) &&
                route.pid !== pid &&
                !isOwnerStale(route) &&
                (input.lazy !== undefined || route.lazy !== undefined)
            );
            if (sharing) {
              throw new Error(
                `Port ${port} is already reserved by ${sharing.hostname}. A lazy route needs its own app port. Stop that app, or choose another app port.`
              );
            }
          }
          const killedPids: number[] = [];
          for (const target of targets) {
            if (preKilledPids.includes(target)) continue;
            try {
              process.kill(target, "SIGTERM");
              killedPids.push(target);
            } catch {
              void 0;
            }
          }
          const kept = routes.flatMap((route): RouteMapping[] => {
            if (!hostnames.includes(route.hostname) || isOwnerStale(route)) return [route];
            if ((hasTailscaleShare(route) || hasLiveRecordedTunnel(route)) && route.pid !== pid) {
              const retired: RouteMapping = { ...route, retired: true };
              delete retired.tunnelPending;
              return [retired];
            }
            return [];
          });
          const registeredAt = Date.now();
          for (const hostname of hostnames) {
            kept.push({
              hostname,
              port,
              pid,
              registeredAt,
              ...origin,
              ...(upstream === undefined ? {} : { upstream }),
              ...(input.lazy === undefined ? {} : { lazy: input.lazy }),
              ...(bindHost === undefined ? {} : { bindHost }),
            });
          }
          routes.length = 0;
          routes.push(...kept);
          return {
            value: {
              port,
              killedPids: [...new Set([...killedPids, ...preKilledPids])],
              registeredAt,
            },
            changed: true,
          };
        },
        force ? hostnames : undefined
      );
    };

    if (input.port !== undefined) {
      // A lazy command cannot start until its port is free, so an occupied
      // fixed port would leave the route pointing at another program. With
      // --force, a live route for these hostnames on that port is the one
      // being taken over, so its listener is about to be stopped.
      const takenOver =
        force === true &&
        hostnames.some((hostname) => {
          const existing = this.findActiveRoute(hostname);
          return existing !== undefined && existing.port === input.port && existing.pid !== pid;
        });
      if (input.lazy !== undefined && !takenOver && !(await isPortFree(input.port))) {
        throw new Error(
          `Port ${input.port} is already in use. A lazy route needs a free port for its app. Stop the process using it, or choose another app port.`
        );
      }
      return registerPort(input.port)!;
    }
    const strategy = input.strategy ?? "random";
    const range = input.range ?? DEFAULT_APP_PORT_RANGE;
    const key = hostnames[0] ?? "";
    for (const port of portCandidates(strategy, range, key)) {
      if (BLOCKED_PORTS.has(port) || !(await isPortFree(port))) continue;
      const result = registerPort(port);
      if (result) return result;
    }
    const reclaimed = this.reclaimFullRange(hostnames, pid, force === true, range);
    if (reclaimed.owners.length > 0) {
      const reclaimedPort = await this.waitForReclaimedPort(reclaimed.owners);
      if (reclaimedPort !== undefined) {
        const result = registerPort(reclaimedPort, { preKilledPids: reclaimed.preKilledPids });
        if (result) return result;
      }
    }
    throw new Error(`No free port found in range ${range[0]}-${range[1]}`);
  }

  /**
   * Explain why the port scan found nothing: a hostname conflict to report, or
   * the live owners holding ports in the range that a forced takeover can reclaim.
   */
  private reclaimFullRange(
    hostnames: readonly string[],
    pid: number,
    force: boolean,
    range: readonly [number, number]
  ): ReclaimedRange {
    return this.withLock((handle) => {
      const { routes, skipped } = this.readRoutesFile(handle);
      const owners: ConflictingOwner[] = [];
      for (const hostname of hostnames) {
        if (!force && hasSkippedRoute(skipped, hostname)) {
          throw new Error(
            `"${hostname}" has an invalid or unsupported stored route. Use --force to replace it.`
          );
        }
        const existing = findActiveRouteEntry(routes, hostname);
        if (!existing || existing.pid === pid) continue;
        if (!force) throw new RouteConflictError(hostname, existing);
        const portHeldElsewhere = routes.some(
          (route) =>
            route.port === existing.port &&
            !isOwnerStale(route) &&
            !hostnames.includes(route.hostname)
        );
        const portHasShareOrTunnel = routes.some(
          (route) =>
            route.port === existing.port &&
            (hasTailscaleShare(route) ||
              (!isOwnerStale(route) ? hasRecordedTunnel(route) : hasLiveRecordedTunnel(route)))
        );
        if (
          existing.pid !== 0 &&
          existing.port >= range[0] &&
          existing.port <= range[1] &&
          !BLOCKED_PORTS.has(existing.port) &&
          !portHeldElsewhere &&
          !portHasShareOrTunnel &&
          !owners.some((owner) => owner.pid === existing.pid && owner.port === existing.port)
        ) {
          owners.push({
            pid: existing.pid,
            port: existing.port,
            tunnelPids: recordedTunnelPids(existing),
          });
        }
      }
      const preKilledPids: number[] = [];
      for (const ownerPid of new Set(owners.map((owner) => owner.pid))) {
        try {
          process.kill(ownerPid, "SIGTERM");
          preKilledPids.push(ownerPid);
        } catch {
          void 0;
        }
      }
      return { owners, preKilledPids };
    });
  }

  /**
   * Whether a stored route still holds `port` through a Tailscale share or a
   * public tunnel. Fails closed if the table cannot be trusted or read.
   */
  private portHeldByShareOrTunnel(port: number): boolean {
    let routes: RouteMapping[];
    try {
      routes = this.loadTrustedRoutes({ includeStale: true });
    } catch {
      return true;
    }
    return routes.some(
      (route) => route.port === port && (hasTailscaleShare(route) || hasLiveRecordedTunnel(route))
    );
  }

  /**
   * Poll until a signaled owner has fully exited together with every recorded
   * tunnel, nothing else in the table claims the port through a share or a live
   * tunnel, and its port is free again. Returns the first reclaimed port.
   */
  private async waitForReclaimedPort(
    owners: readonly ConflictingOwner[]
  ): Promise<number | undefined> {
    const deadline = Date.now() + PORT_RELEASE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      for (const owner of owners) {
        if (isPidAlive(owner.pid)) continue;
        if (owner.tunnelPids.some((tunnelPid) => isPidAlive(tunnelPid))) continue;
        if (this.portHeldByShareOrTunnel(owner.port)) continue;
        if (await isPortFree(owner.port)) return owner.port;
      }
      if (Date.now() >= deadline) return undefined;
      await new Promise((resolve) => setTimeout(resolve, PORT_RELEASE_POLL_MS));
    }
    return undefined;
  }

  /** Split stored routes into dead records and live routes whose directory is gone. */
  inspectForPrune(): { stale: RouteMapping[]; missingDir: RouteMapping[] } {
    return this.withLock((handle) => {
      const stale: RouteMapping[] = [];
      const missingDir: RouteMapping[] = [];
      for (const route of this.readRoutesFile(handle).routes) {
        const state = classifyRoute(route);
        if (isStaleState(state)) stale.push(route);
        else if (state === "live-missing-dir") missingDir.push(route);
      }
      return { stale, missingDir };
    });
  }

  /** Return routes whose owners are dead without removing them from storage. */
  findStaleRoutes(): RouteMapping[] {
    return this.inspectForPrune().stale;
  }

  /**
   * Move a corrupt routes file aside so a write path can start with an empty
   * table. Missing and valid files are left alone; an unreadable file still
   * throws because it cannot be moved.
   */
  recoverCorruptRoutesFile(): boolean {
    return this.withLock((handle) => {
      try {
        this.readRoutesFile(handle);
        return false;
      } catch (err) {
        if (!(err instanceof RoutesFileError) || err.reason !== "corrupt") throw err;
        const backupName = `${ROUTES_FILE}.corrupt-${Date.now()}`;
        handle.renameEntry(ROUTES_FILE, backupName);
        this.onWarning?.(
          `Moved corrupted routes file to ${path.join(this.dir, backupName)}. Starting with no routes.`
        );
        return true;
      }
    });
  }

  /**
   * Record the group member `prune` verified this run, only while the stored
   * stale record is still the one it examined.
   */
  recordStaleOrphan(route: RouteMapping, orphanPid: number, orphanStartTime: string): boolean {
    return this.mutateRoutes((routes) => {
      const current = routes.find((entry) => isSameRouteRecord(entry, route));
      if (!current || !isOwnerStale(current)) return { value: false, changed: false };
      current.orphanPid = orphanPid;
      current.orphanStartTime = orphanStartTime;
      return { value: true, changed: true };
    });
  }

  claimTailscaleShare(hostname: string, record: TailscaleShareRecord): string | null {
    return this.mutateRoutes((routes) => {
      const key = tailscaleShareKey(record);
      const conflicting = routes.find((entry) => {
        if (entry.hostname === hostname || isOwnerStale(entry)) return false;
        const existing = tailscaleShareFromRoute(entry);
        return existing !== undefined && tailscaleShareKey(existing) === key;
      });
      if (conflicting) return { value: conflicting.hostname, changed: false };
      const route = findActiveRouteEntry(routes, hostname);
      if (!route) return { value: null, changed: false };
      route.tailscaleShare = record;
      route.tailscaleSharePending = true;
      return { value: null, changed: true };
    });
  }

  /** Remove one stale route and unshare its Tailscale listener atomically when no live route owns that share. */
  removeStaleRouteWithShare(
    hostname: string,
    ownerPid: number,
    onUnshare: (record: TailscaleShareRecord) => void
  ): { removed: boolean; pendingClaim?: boolean; unshared?: TailscaleShareRecord; error?: Error } {
    return this.mutateRoutes<{
      removed: boolean;
      pendingClaim?: boolean;
      unshared?: TailscaleShareRecord;
      error?: Error;
    }>((routes) => {
      const index = routes.findIndex(
        (route) => route.hostname === hostname && route.pid === ownerPid && isOwnerStale(route)
      );
      if (index === -1) return { value: { removed: false }, changed: false };
      const record = tailscaleShareFromRoute(routes[index]);
      let unshared: TailscaleShareRecord | undefined;
      if (record) {
        const key = tailscaleShareKey(record);
        const claims = routes.filter((entry) => {
          if (isOwnerStale(entry)) return false;
          const existing = tailscaleShareFromRoute(entry);
          return existing !== undefined && tailscaleShareKey(existing) === key;
        });
        const confirmed = claims.some((entry) => !entry.tailscaleSharePending);
        if (!confirmed && claims.some((entry) => entry.tailscaleSharePending)) {
          return { value: { removed: false, pendingClaim: true }, changed: false };
        }
        if (!confirmed) {
          try {
            onUnshare(record);
            unshared = record;
          } catch (err) {
            return {
              value: {
                removed: false,
                error: err instanceof Error ? err : new Error(String(err)),
              },
              changed: false,
            };
          }
        }
      }
      routes.splice(index, 1);
      return { value: { removed: true, ...(unshared ? { unshared } : {}) }, changed: true };
    });
  }

  /** Atomically unshare and remove an owned Tailscale route, or retain a retired recovery record on unshare failure. */
  releaseOwnedTailscaleShare(
    hostname: string,
    ownerPid: number,
    hostnames: readonly string[],
    port: number,
    record: TailscaleShareRecord,
    tailscaleUrl: string | undefined,
    onUnshare: (record: TailscaleShareRecord) => void
  ): { error?: Error } {
    return this.mutateRoutes<{ error?: Error }>((routes) => {
      const key = tailscaleShareKey(record);
      const claimedByAnother = routes.some((entry) => {
        if (entry.pid === ownerPid || isOwnerStale(entry) || entry.tailscaleSharePending)
          return false;
        const existing = tailscaleShareFromRoute(entry);
        return existing !== undefined && tailscaleShareKey(existing) === key;
      });
      if (!claimedByAnother) {
        try {
          onUnshare(record);
        } catch (err) {
          const secondary = hostnames.filter((h) => h !== hostname);
          const kept = routes.filter(
            (entry) =>
              !secondary.includes(entry.hostname) || isOwnerStale(entry) || entry.pid !== ownerPid
          );
          const existing =
            kept.find(
              (entry) =>
                entry.hostname === hostname && entry.pid === ownerPid && !isOwnerStale(entry)
            ) ??
            kept.find(
              (entry) =>
                entry.hostname === hostname && entry.pid === ownerPid && entry.retired === true
            );
          if (existing) {
            existing.tailscaleShare = record;
            delete existing.tailscaleSharePending;
            if (tailscaleUrl) existing.tailscaleUrl = tailscaleUrl;
            existing.retired = true;
          } else {
            kept.push({
              hostname,
              port,
              pid: ownerPid,
              retired: true,
              registeredAt: Date.now(),
              ...(tailscaleUrl ? { tailscaleUrl } : {}),
              tailscaleShare: record,
            });
          }
          routes.length = 0;
          routes.push(...kept);
          return {
            value: { error: err instanceof Error ? err : new Error(String(err)) },
            changed: true,
          };
        }
      }
      const kept = routes.filter((entry) => {
        if (entry.pid !== ownerPid) return true;
        if (entry.hostname === hostname && isOwnerStale(entry)) return false;
        return !hostnames.includes(entry.hostname) || isOwnerStale(entry);
      });
      const changed = kept.length !== routes.length;
      routes.length = 0;
      routes.push(...kept);
      return { value: {}, changed };
    });
  }

  /** Remove one route only while its recorded owner is still dead. */
  removeStaleRoute(hostname: string, ownerPid: number): boolean {
    return this.mutateRoutes((routes) => {
      const index = routes.findIndex(
        (route) => route.hostname === hostname && route.pid === ownerPid && isOwnerStale(route)
      );
      if (index === -1) return { value: false, changed: false };
      routes.splice(index, 1);
      return { value: true, changed: true };
    });
  }

  /**
   * Update metadata on an existing route entry. Only provided fields are
   * merged. The live entry for the hostname is updated, so a stale record with
   * the same hostname keeps the metadata it needs for recovery. With `owner`,
   * the entry must still belong to that registration (same pid and
   * registration time, checked under the route lock), so a run never writes
   * onto a route another run took over or registered again since.
   */
  updateRoute(
    hostname: string,
    fields: RouteMetadataPatch,
    owner?: { pid: number; registeredAt: number }
  ): void {
    this.mutateRoutes((routes) => {
      const route = findActiveRouteEntry(routes, hostname);
      if (!route) return { value: undefined, changed: false };
      if (
        owner !== undefined &&
        (route.pid !== owner.pid || route.registeredAt !== owner.registeredAt)
      ) {
        return { value: undefined, changed: false };
      }
      if ("childPgid" in fields) {
        if (fields.childPgid === null) delete route.childPgid;
        else if (fields.childPgid !== undefined) route.childPgid = fields.childPgid;
      }
      if ("childStartTime" in fields) {
        if (fields.childStartTime === null) delete route.childStartTime;
        else if (fields.childStartTime !== undefined) route.childStartTime = fields.childStartTime;
      }
      if ("tailscaleUrl" in fields) {
        if (fields.tailscaleUrl === null) delete route.tailscaleUrl;
        else if (fields.tailscaleUrl !== undefined) route.tailscaleUrl = fields.tailscaleUrl;
      }
      if ("tailscaleShare" in fields) {
        if (fields.tailscaleShare === null) delete route.tailscaleShare;
        else if (fields.tailscaleShare !== undefined) route.tailscaleShare = fields.tailscaleShare;
      }
      if ("tailscaleSharePending" in fields) {
        if (fields.tailscaleSharePending === null) delete route.tailscaleSharePending;
        else if (fields.tailscaleSharePending !== undefined)
          route.tailscaleSharePending = fields.tailscaleSharePending;
      }
      if ("tailscaleHttpsPort" in fields) {
        if (fields.tailscaleHttpsPort === null) delete route.tailscaleHttpsPort;
        else if (fields.tailscaleHttpsPort !== undefined)
          route.tailscaleHttpsPort = fields.tailscaleHttpsPort;
      }
      if ("tailscaleFunnel" in fields) {
        if (fields.tailscaleFunnel === null) delete route.tailscaleFunnel;
        else if (fields.tailscaleFunnel !== undefined)
          route.tailscaleFunnel = fields.tailscaleFunnel;
      }
      if ("tunnels" in fields) {
        if (fields.tunnels === null) {
          delete route.tunnels;
        } else if (fields.tunnels !== undefined) {
          const next: RouteTunnels = { ...route.tunnels };
          for (const [id, value] of Object.entries(fields.tunnels)) {
            if (value === null) {
              delete next[id as ProcessTunnelId];
            } else if (value !== undefined) {
              const record: RouteTunnelRecord = {
                ...(value.url ? { url: value.url } : {}),
                ...(value.pid !== undefined ? { pid: value.pid } : {}),
              };
              if (record.url === undefined && record.pid === undefined) {
                delete next[id as ProcessTunnelId];
              } else {
                next[id as ProcessTunnelId] = record;
              }
            }
          }
          if (Object.keys(next).length > 0) route.tunnels = next;
          else delete route.tunnels;
        }
      }
      if ("tunnelPending" in fields) {
        if (fields.tunnelPending === null) delete route.tunnelPending;
        else if (fields.tunnelPending !== undefined) route.tunnelPending = fields.tunnelPending;
      }
      if ("lazy" in fields) {
        if (fields.lazy === null) delete route.lazy;
        else if (fields.lazy !== undefined) route.lazy = fields.lazy;
      }
      return { value: undefined, changed: true };
    });
  }

  /**
   * Hand a route over to another process. Only applies while the route is
   * still owned by `fromPid`, so a `--force` takeover is never overwritten.
   */
  transferRoute(hostname: string, fromPid: number, toPid: number): boolean {
    return this.mutateRoutes((routes) => {
      const route = routes.find(
        (entry) => entry.hostname === hostname && entry.pid === fromPid && !isOwnerStale(entry)
      );
      // A lazy route still carrying its marker has not confirmed that the
      // started command listens on its port, so no other process takes it.
      if (!route || route.lazy !== undefined) return { value: false, changed: false };
      route.pid = toPid;
      // Tunnels and Serve config stop with the previous owner.
      delete route.tunnels;
      delete route.tunnelPending;
      delete route.tailscaleUrl;
      delete route.tailscaleShare;
      delete route.tailscaleSharePending;
      delete route.tailscaleHttpsPort;
      delete route.tailscaleFunnel;
      return { value: true, changed: true };
    });
  }

  /**
   * Set or clear the lazy marker on the routes one registration made. A route
   * matches only while it still has its marker and the same owner pid and
   * registration time, checked under the route lock, so a run never changes a
   * route that was taken over or registered again since. Returns whether any
   * route changed.
   */
  setLazyMarker(
    hostnames: readonly string[],
    owner: { pid: number; registeredAt: number },
    lazy: RouteInfo["lazy"] | null
  ): boolean {
    if (lazy !== null && !isValidLazy(lazy)) throw new Error("Invalid lazy configuration");
    return this.mutateRoutes((routes) => {
      let changed = false;
      for (const route of routes) {
        if (
          !hostnames.includes(route.hostname) ||
          route.lazy === undefined ||
          route.pid !== owner.pid ||
          route.registeredAt !== owner.registeredAt ||
          isOwnerStale(route)
        ) {
          continue;
        }
        if (lazy === null) delete route.lazy;
        else route.lazy = lazy;
        changed = true;
      }
      return { value: changed, changed };
    });
  }

  /**
   * Remove the routes for `hostnames`, skipping entries owned by another pid.
   * A live route whose recorded tunnel still runs is retired instead, so its
   * port stays reserved until that tunnel exits.
   */
  remove(hostnames: readonly string[], ownerPid?: number): void {
    this.mutateRoutes((routes) => {
      let changed = false;
      const kept: RouteMapping[] = [];
      for (const route of routes) {
        const targeted =
          hostnames.includes(route.hostname) &&
          !isOwnerStale(route) &&
          (ownerPid === undefined || route.pid === ownerPid);
        if (!targeted) {
          kept.push(route);
          continue;
        }
        changed = true;
        if (!recordedTunnelPids(route).some((tunnelPid) => isPidAlive(tunnelPid))) continue;
        const retired: RouteMapping = { ...route, retired: true };
        delete retired.tunnelPending;
        kept.push(retired);
      }
      routes.length = 0;
      routes.push(...kept);
      return { value: undefined, changed };
    });
  }
}
