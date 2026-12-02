import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import colors from "./colors.js";
import { DEFAULT_APP_PORT_RANGE, type AppPortStrategy } from "./config.js";
import { PID_FILE, PORT_FILE, START_FILE } from "./proxy-state.js";
import {
  tailscaleShareFromRoute,
  tailscaleShareKey,
  type TailscaleShareRecord,
} from "./tailscale.js";
import type { RouteInfo } from "./types.js";
import { withTrustedStateDir } from "./state-dir.js";
import {
  explainUnsafeStateDir,
  fixOwnership,
  isErrnoException,
  isProcessAlive as isPidAlive,
  requireStateDir,
} from "./utils.js";

/** How long (ms) before a lock directory is considered stale and forcibly removed. */
const STALE_LOCK_THRESHOLD_MS = 10_000;

/** Total time budget (ms) for acquiring the file lock before giving up. */
const LOCK_TIMEOUT_MS = 15_000;

/** Initial delay (ms) between lock acquisition retries (doubles each attempt). */
const LOCK_RETRY_BASE_MS = 10;

/** Maximum delay (ms) between lock acquisition retries. */
const LOCK_RETRY_CAP_MS = 100;

/** File permission mode for route and state files. */
export const FILE_MODE = 0o644;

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
  ngrokUrl?: string;
  ngrokPid?: number;
  cloudflareUrl?: string;
  cloudflarePid?: number;
  netbirdUrl?: string;
  netbirdPid?: number;
}

type RouteMetadataPatch = {
  childPgid?: number | null;
  childStartTime?: string | null;
  tailscaleUrl?: string | null;
  tailscaleShare?: TailscaleShareRecord | null;
  tailscaleSharePending?: true | null;
  tailscaleHttpsPort?: number | null;
  tailscaleFunnel?: boolean | null;
  ngrokUrl?: string | null;
  ngrokPid?: number | null;
  cloudflareUrl?: string | null;
  cloudflarePid?: number | null;
  netbirdUrl?: string | null;
  netbirdPid?: number | null;
};

/** A live route that holds a port in the range a forced registration wants. */
interface ConflictingOwner {
  pid: number;
  port: number;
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

/** Runtime check that a parsed JSON value is a valid RouteMapping. */
function isValidRoute(value: unknown): value is RouteMapping {
  if (typeof value !== "object" || value === null) return false;
  const r = value as RouteMapping;
  return (
    typeof r.hostname === "string" &&
    typeof r.port === "number" &&
    typeof r.pid === "number" &&
    (!("upstream" in value) || isValidUpstream(r.upstream)) &&
    (!("cwd" in value) || (typeof r.cwd === "string" && r.cwd.length > 0)) &&
    (!("worktreeRoot" in value) ||
      (typeof r.worktreeRoot === "string" && r.worktreeRoot.length > 0)) &&
    (!("branch" in value) || (typeof r.branch === "string" && r.branch.length > 0))
  );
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
    route.ngrokPid !== undefined ||
    route.cloudflarePid !== undefined ||
    route.netbirdPid !== undefined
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
  private readonly lockPath: string;
  readonly pidPath: string;
  readonly portFilePath: string;
  readonly startTimePath: string;
  private readonly onWarning: (message: string) => void;

  constructor(dir: string, options?: { onWarning?: (message: string) => void }) {
    this.dir = dir;
    this.routesPath = path.join(dir, "routes.json");
    this.lockPath = path.join(dir, "routes.lock");
    this.pidPath = path.join(dir, PID_FILE);
    this.portFilePath = path.join(dir, PORT_FILE);
    this.startTimePath = path.join(dir, START_FILE);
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
    if (!fs.existsSync(this.dir)) return [];
    return withTrustedStateDir(this.dir, (handle) => {
      const raw = handle.readFile(path.basename(this.routesPath));
      if (raw === null) return [];
      const routes = this.parseRouteContent(this.routesPath, raw.toString("utf-8"));
      return options?.includeStale ? routes : routes.filter((route) => !isOwnerStale(route));
    });
  }

  getRoutesPath(): string {
    return this.routesPath;
  }

  watch(onChange: () => void): () => void {
    this.ensureDir();
    if (!fs.existsSync(this.routesPath)) {
      fs.writeFileSync(this.routesPath, "[]", { mode: FILE_MODE });
    }
    try {
      fs.chmodSync(this.routesPath, FILE_MODE);
    } catch {
      void 0;
    }
    fixOwnership(this.routesPath);

    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const watcher = fs.watch(this.dir, (_event, filename) => {
        if (filename && filename !== path.basename(this.routesPath)) return;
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
  }

  // Locking
  // ---------------------------------------------------------------------------

  private static readonly sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

  private syncSleep(ms: number): void {
    Atomics.wait(RouteStore.sleepBuffer, 0, 0, ms);
  }

  private acquireLock(): boolean {
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    let delay = LOCK_RETRY_BASE_MS;

    while (Date.now() < deadline) {
      try {
        fs.mkdirSync(this.lockPath, { mode: 0o700 });
        try {
          const ownerPath = path.join(this.lockPath, "owner");
          const ownerFlags =
            fs.constants.O_WRONLY |
            fs.constants.O_CREAT |
            fs.constants.O_EXCL |
            (fs.constants.O_NOFOLLOW ?? 0);
          const fd = fs.openSync(ownerPath, ownerFlags, 0o600);
          try {
            fs.writeFileSync(fd, JSON.stringify({ pid: process.pid }));
          } finally {
            fs.closeSync(fd);
          }
        } catch (writeError) {
          fs.rmSync(this.lockPath, { recursive: true, force: true });
          throw writeError;
        }
        return true;
      } catch (err: unknown) {
        if (!isErrnoException(err)) return false;
        if (err.code === "EEXIST") {
          try {
            const stat = fs.statSync(this.lockPath);
            if (Date.now() - stat.mtimeMs > STALE_LOCK_THRESHOLD_MS) {
              let pid: unknown;
              try {
                const ownerFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
                const fd = fs.openSync(path.join(this.lockPath, "owner"), ownerFlags);
                try {
                  const owner: unknown = JSON.parse(fs.readFileSync(fd, "utf-8"));
                  if (typeof owner === "object" && owner !== null && "pid" in owner)
                    pid = owner.pid;
                } finally {
                  fs.closeSync(fd);
                }
              } catch {
                void 0;
              }
              let reclaim =
                typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 2147483647;
              if (!reclaim && typeof pid === "number") {
                try {
                  process.kill(pid, 0);
                } catch (error) {
                  reclaim = isErrnoException(error) && error.code === "ESRCH";
                }
              }
              if (reclaim) {
                fs.rmSync(this.lockPath, { recursive: true });
                continue;
              }
            }
          } catch {
            continue;
          }
        } else if (process.platform !== "win32" || err.code !== "EPERM") {
          return false;
        }
        const jitter = Math.floor(Math.random() * delay);
        this.syncSleep(delay + jitter);
        delay = Math.min(delay * 2, LOCK_RETRY_CAP_MS);
      }
    }
    return false;
  }

  private releaseLock(): void {
    try {
      fs.rmSync(this.lockPath, { recursive: true });
    } catch {
      void 0;
    }
  }

  // Route I/O
  // ---------------------------------------------------------------------------

  /** Whether the process that owns `route` is still running. */
  isRouteOwnerAlive(route: RouteMapping): boolean {
    return !isOwnerStale(route);
  }

  loadRoutes(options?: { includeStale?: boolean }): RouteMapping[] {
    const routes = this.readRouteFile(this.routesPath);
    return options?.includeStale ? routes : routes.filter((route) => !isOwnerStale(route));
  }

  /** The live route a hostname resolves to in the trusted table, if any. */
  findActiveRoute(hostname: string): RouteMapping | undefined {
    if (this.untrustedReason()) return undefined;
    try {
      return findActiveRouteEntry(this.loadTrustedRoutes(), hostname);
    } catch (err) {
      if (err instanceof RoutesFileError) return undefined;
      throw err;
    }
  }

  private withLock<T>(run: () => T): T {
    this.ensureDir();
    if (!this.acquireLock()) {
      throw new Error("Failed to acquire route lock");
    }
    try {
      return run();
    } finally {
      this.releaseLock();
    }
  }

  /**
   * Read and validate the routes file. A missing file is an empty table. An
   * unreadable or corrupt file throws, so callers never report it as empty.
   */
  private readRouteFile(file: string): RouteMapping[] {
    if (!fs.existsSync(file)) {
      return [];
    }
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf-8");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new RoutesFileError(
        file,
        "unreadable",
        `Could not read routes file ${file}: ${message}`
      );
    }
    return this.parseRouteContent(file, raw);
  }

  /** Parse and validate routes file content read from a trusted source. */
  private parseRouteContent(file: string, raw: string): RouteMapping[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new RoutesFileError(
        file,
        "corrupt",
        `Corrupted routes file (invalid JSON): ${file}. Move it aside.`
      );
    }
    if (!Array.isArray(parsed)) {
      throw new RoutesFileError(
        file,
        "corrupt",
        `Corrupted routes file (expected array): ${file}. Move it aside.`
      );
    }
    const routes = orderActiveFirst(parsed.filter(isValidRoute));
    if (routes.length !== parsed.length) {
      this.onWarning?.(`Skipped invalid route entries in ${file}`);
    }
    return routes;
  }

  /**
   * Apply one change under the route lock. Every write works on the whole
   * stored array, so stale records with recovery data survive route adds,
   * updates, takeover and removals until `prune` resolves them.
   */
  private mutateRoutes<T>(
    mutate: (routes: RouteMapping[]) => { value: T; changed: boolean },
    replaceSkippedHostnames?: readonly string[]
  ): T {
    return this.withLock(() => {
      const routes = this.readRouteFile(this.routesPath);
      const outcome = mutate(routes);
      if (outcome.changed) this.saveRoutes(retainStaleRecords(routes), replaceSkippedHostnames);
      return outcome.value;
    });
  }

  private skippedRoutes(): unknown[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.routesPath, "utf-8");
    } catch (err) {
      if (isErrnoException(err) && err.code === "ENOENT") return [];
      throw err;
    }
    try {
      const existing: unknown = JSON.parse(raw);
      return Array.isArray(existing) ? existing.filter((value) => !isValidRoute(value)) : [];
    } catch {
      return [];
    }
  }

  private hasSkippedRoute(hostname: string): boolean {
    return this.skippedRoutes().some(
      (value) =>
        typeof value === "object" &&
        value !== null &&
        "hostname" in value &&
        value.hostname === hostname
    );
  }

  private saveRoutes(routes: RouteMapping[], replaceSkippedHostnames?: readonly string[]): void {
    const skipped = this.skippedRoutes().filter(
      (value) =>
        replaceSkippedHostnames === undefined ||
        typeof value !== "object" ||
        value === null ||
        !("hostname" in value) ||
        typeof value.hostname !== "string" ||
        !replaceSkippedHostnames.includes(value.hostname)
    );
    const tempPath = `${this.routesPath}.tmp`;
    try {
      fs.rmSync(tempPath, { force: true });
      fs.writeFileSync(
        tempPath,
        JSON.stringify([...orderActiveFirst(routes), ...skipped], null, 2),
        {
          mode: FILE_MODE,
          flag: "wx",
        }
      );
      fixOwnership(tempPath);
      fs.renameSync(tempPath, this.routesPath);
    } catch (err) {
      fs.rmSync(tempPath, { force: true });
      throw err;
    }
  }

  async register(input: {
    hostnames: readonly string[];
    pid: number;
    port?: number;
    strategy?: AppPortStrategy;
    range?: readonly [number, number];
    force?: boolean;
    upstream?: RouteInfo["upstream"];
    cwd?: string;
    worktreeRoot?: string;
    branch?: string;
  }): Promise<{ port: number; killedPids: number[] }> {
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
    const registerPort = (
      port: number,
      options: { preKilledPids?: readonly number[] } = {}
    ): { port: number; killedPids: number[] } | undefined => {
      const preKilledPids = options.preKilledPids ?? [];
      return this.mutateRoutes(
        (routes) => {
          const targets = new Set<number>();
          for (const hostname of hostnames) {
            if (!force && this.hasSkippedRoute(hostname)) {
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
            routes.some(
              (route) =>
                route.port === port &&
                !isOwnerStale(route) &&
                !preKilledPids.includes(route.pid)
            )
          ) {
            return { value: undefined, changed: false };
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
            if (hasTailscaleShare(route) && route.pid !== pid) return [{ ...route, retired: true }];
            return [];
          });
          for (const hostname of hostnames) {
            kept.push({
              hostname,
              port,
              pid,
              registeredAt: Date.now(),
              ...origin,
              ...(upstream === undefined ? {} : { upstream }),
            });
          }
          routes.length = 0;
          routes.push(...kept);
          return {
            value: { port, killedPids: [...new Set([...killedPids, ...preKilledPids])] },
            changed: true,
          };
        },
        force ? hostnames : undefined
      );
    };

    if (input.port !== undefined) return registerPort(input.port)!;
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
      const freedPort = await this.waitForReleasedPort(
        reclaimed.owners.map((owner) => owner.port)
      );
      if (freedPort !== undefined) {
        const result = registerPort(freedPort, { preKilledPids: reclaimed.preKilledPids });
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
    return this.withLock(() => {
      const routes = this.readRouteFile(this.routesPath);
      const owners: ConflictingOwner[] = [];
      for (const hostname of hostnames) {
        if (!force && this.hasSkippedRoute(hostname)) {
          throw new Error(
            `"${hostname}" has an invalid or unsupported stored route. Use --force to replace it.`
          );
        }
        const existing = findActiveRouteEntry(routes, hostname);
        if (!existing || existing.pid === pid) continue;
        if (!force) throw new RouteConflictError(hostname, existing);
        if (
          existing.pid !== 0 &&
          existing.port >= range[0] &&
          existing.port <= range[1] &&
          !BLOCKED_PORTS.has(existing.port) &&
          !hasTailscaleShare(existing) &&
          !owners.some((owner) => owner.pid === existing.pid && owner.port === existing.port)
        ) {
          owners.push({ pid: existing.pid, port: existing.port });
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

  /** Poll until a signaled owner releases one of its ports, or the budget runs out. */
  private async waitForReleasedPort(ports: readonly number[]): Promise<number | undefined> {
    const deadline = Date.now() + PORT_RELEASE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      for (const port of ports) {
        if (await isPortFree(port)) return port;
        if (Date.now() >= deadline) return undefined;
      }
      await new Promise((resolve) => setTimeout(resolve, PORT_RELEASE_POLL_MS));
    }
    return undefined;
  }

  /** Split stored routes into dead records and live routes whose directory is gone. */
  inspectForPrune(): { stale: RouteMapping[]; missingDir: RouteMapping[] } {
    return this.withLock(() => {
      const stale: RouteMapping[] = [];
      const missingDir: RouteMapping[] = [];
      for (const route of this.loadTrustedRoutes({ includeStale: true })) {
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
    return this.withLock(() => {
      try {
        this.readRouteFile(this.routesPath);
        return false;
      } catch (err) {
        if (!(err instanceof RoutesFileError) || err.reason !== "corrupt") throw err;
        const backup = `${this.routesPath}.corrupt-${Date.now()}`;
        fs.renameSync(this.routesPath, backup);
        this.onWarning?.(`Moved corrupted routes file to ${backup}. Starting with no routes.`);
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
   * the same hostname keeps the metadata it needs for recovery.
   */
  updateRoute(hostname: string, fields: RouteMetadataPatch): void {
    this.mutateRoutes((routes) => {
      const route = findActiveRouteEntry(routes, hostname);
      if (!route) return { value: undefined, changed: false };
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
      if ("ngrokUrl" in fields) {
        if (fields.ngrokUrl === null) delete route.ngrokUrl;
        else if (fields.ngrokUrl !== undefined) route.ngrokUrl = fields.ngrokUrl;
      }
      if ("ngrokPid" in fields) {
        if (fields.ngrokPid === null) delete route.ngrokPid;
        else if (fields.ngrokPid !== undefined) route.ngrokPid = fields.ngrokPid;
      }
      if ("cloudflareUrl" in fields) {
        if (fields.cloudflareUrl === null) delete route.cloudflareUrl;
        else if (fields.cloudflareUrl !== undefined) route.cloudflareUrl = fields.cloudflareUrl;
      }
      if ("cloudflarePid" in fields) {
        if (fields.cloudflarePid === null) delete route.cloudflarePid;
        else if (fields.cloudflarePid !== undefined) route.cloudflarePid = fields.cloudflarePid;
      }
      if ("netbirdUrl" in fields) {
        if (fields.netbirdUrl === null) delete route.netbirdUrl;
        else if (fields.netbirdUrl !== undefined) route.netbirdUrl = fields.netbirdUrl;
      }
      if ("netbirdPid" in fields) {
        if (fields.netbirdPid === null) delete route.netbirdPid;
        else if (fields.netbirdPid !== undefined) route.netbirdPid = fields.netbirdPid;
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
      if (!route) return { value: false, changed: false };
      route.pid = toPid;
      // Tunnels and Serve config stop with the previous owner.
      delete route.ngrokUrl;
      delete route.ngrokPid;
      delete route.cloudflareUrl;
      delete route.cloudflarePid;
      delete route.netbirdUrl;
      delete route.netbirdPid;
      delete route.tailscaleUrl;
      delete route.tailscaleShare;
      delete route.tailscaleSharePending;
      delete route.tailscaleHttpsPort;
      delete route.tailscaleFunnel;
      return { value: true, changed: true };
    });
  }

  remove(hostnames: readonly string[], ownerPid?: number): void {
    this.mutateRoutes((routes) => {
      const kept = routes.filter(
        (route) =>
          !hostnames.includes(route.hostname) ||
          isOwnerStale(route) ||
          (ownerPid !== undefined && route.pid !== ownerPid)
      );
      const changed = kept.length !== routes.length;
      routes.length = 0;
      routes.push(...kept);
      return { value: undefined, changed };
    });
  }
}
