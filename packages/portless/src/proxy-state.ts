import * as path from "node:path";
import { HOSTS_SYNC_AUTH_FILE, HOSTS_SYNC_AUTH_TEMP_FILE } from "./hosts-sync-auth.js";
import { openTrustedStateDir, withEnsuredStateDir, type TrustedStateDir } from "./state-dir.js";

/** Default TLD when PORTLESS_TLD is not set. */
export const DEFAULT_TLD = "localhost";

/** Standard HTTP port the companion redirect listener uses when it is not pinned. */
export const DEFAULT_HTTP_REDIRECT_PORT = 80;

/** State file that holds the running proxy's process id. */
export const PID_FILE = "proxy.pid";

/** Legacy state file that held the running proxy's port. */
export const PORT_FILE = "proxy.port";

/** State file that holds the running proxy's start time. */
export const START_FILE = "proxy.start";

/** Marker for a proxy that listens on the wildcard address without LAN mode. */
export const BIND_ALL_FILE = "proxy.bind-all";

/** State file that holds the address family the running proxy listens on. */
export const BIND_FILE = "proxy.bind";

/** Where the proxy listens: this machine only, or every interface. */
export type ProxyBindMode = "loopback" | "wildcard";

/** Legacy state file that held the HTTP port that redirects to HTTPS, or 0 when off. */
export const REDIRECT_PORT_FILE = "proxy.redirect-port";

/** Legacy state file that held the idle exit grace period in seconds, or 0 when off. */
export const IDLE_EXIT_FILE = "proxy.idle-exit";

/** Legacy state file that remembered the port an idle exit proxy was listening on. */
export const IDLE_PORT_FILE = "proxy.idle-port";

/** Default linger seconds an idle exit proxy waits after its last lease closes. */
export const DEFAULT_IDLE_EXIT_SECONDS = 5;

/** Largest idle exit period that still fits a safe Node timer delay of `seconds * 1000`. */
export const MAX_IDLE_EXIT_SECONDS = 2_147_483;

/** The one state file that holds the proxy's lifecycle and settings. */
export const STATE_FILE = "proxy.state.json";

const STATE_VERSION = 1;

const START_TEMP_FILE = `${START_FILE}.tmp`;

const LOG_FILE = "proxy.log";
const TLS_FILE = "proxy.tls";
const CUSTOM_CERT_FILE = "proxy.custom-cert";
const UNPRIVILEGED_FILE = "proxy.unprivileged";
const LAN_FILE = "proxy.lan";
const TLD_FILE = "proxy.tld";
const TLDS_FILE = "proxy.tlds";
const MAX_STATE_FILE_BYTES = 64 * 1024;
const MAX_STATE_JSON_BYTES = 256 * 1024;

/** Marker files a state directory carried before the single state file. */
const LEGACY_STATE_FILES: readonly string[] = [
  PORT_FILE,
  IDLE_PORT_FILE,
  TLS_FILE,
  CUSTOM_CERT_FILE,
  UNPRIVILEGED_FILE,
  BIND_ALL_FILE,
  BIND_FILE,
  REDIRECT_PORT_FILE,
  IDLE_EXIT_FILE,
  TLD_FILE,
  TLDS_FILE,
  LAN_FILE,
];

/** Legacy markers that describe a proxy session rather than a sticky setting. */
const LEGACY_SESSION_FILES: readonly string[] = [
  TLS_FILE,
  CUSTOM_CERT_FILE,
  BIND_FILE,
  LAN_FILE,
  TLD_FILE,
  TLDS_FILE,
  REDIRECT_PORT_FILE,
];

/** Every file name the proxy owns inside a state directory. */
export const PROXY_FILES: readonly string[] = [
  STATE_FILE,
  PID_FILE,
  START_FILE,
  START_TEMP_FILE,
  LOG_FILE,
  ...LEGACY_STATE_FILES,
  HOSTS_SYNC_AUTH_FILE,
  HOSTS_SYNC_AUTH_TEMP_FILE,
];

/** Proxy settings persisted in a state directory. */
export type ProxySettings = {
  pid: number | null;
  startTime: string | null;
  port: number | null;
  idlePort: number | null;
  tls: boolean;
  customCert: boolean;
  customCertPath: string | null;
  customKeyPath: string | null;
  unprivileged: boolean;
  bindAll: boolean;
  bind: ProxyBindMode;
  lanIp: string | null;
  tlds: string[];
  httpRedirectPort: number | null;
  idleExit: number;
};

/** Settings that belong to one proxy session. */
export type ProxySessionSettings = {
  tls: boolean;
  customCert: boolean;
  customCertPath: string | null;
  customKeyPath: string | null;
  bind: ProxyBindMode;
  lanIp: string | null;
  tlds: string[];
  httpRedirectPort: number | null;
};

/** Settings that outlive a session until the user changes them. */
export type ProxyStickySettings = {
  unprivileged: boolean;
  unprivilegedTls: boolean;
  bindAll: boolean;
  idleExit: number;
};

/**
 * What the state directory knows about the proxy: stopped with only sticky
 * settings, running on a port, or dormant on the port an idle exit left behind.
 */
export type ProxyLifecycle =
  | { state: "stopped"; sticky: ProxyStickySettings }
  | {
      state: "running";
      port: number | null;
      session: ProxySessionSettings;
      sticky: ProxyStickySettings;
    }
  | {
      state: "dormant";
      reason: "idle";
      port: number;
      session: ProxySessionSettings;
      sticky: ProxyStickySettings;
    };

/** Whether persisted settings hold a previous session to recover after a crash or idle exit. */
export function hasRecoverableSession(settings: Pick<ProxySettings, "port" | "idlePort">): boolean {
  return settings.port !== null || settings.idlePort !== null;
}

function readText(
  handle: TrustedStateDir,
  name: string,
  maxBytes = MAX_STATE_FILE_BYTES
): string | null {
  try {
    return handle.readFile(name, maxBytes)?.toString("utf-8").trim() || null;
  } catch {
    return null;
  }
}

function removeBestEffort(handle: TrustedStateDir, name: string): void {
  try {
    handle.removeFile(name);
  } catch {
    return;
  }
}

function parsePort(raw: string | null): number | null {
  if (raw === null) return null;
  const port = parseInt(raw, 10);
  return isNaN(port) ? null : port;
}

/** Parse idle exit seconds, returning null unless the value is a whole number within range. */
export function parseIdleExitSeconds(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const seconds = Number(trimmed);
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > MAX_IDLE_EXIT_SECONDS) return null;
  return seconds;
}

/** Parse a recorded process id, or null when it is absent or not a positive integer. */
function parsePid(raw: string | null): number | null {
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const pid = Number(raw);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/**
 * Resolve the bind mode a proxy without a recorded bind file used, matching
 * proxies that always bound the wildcard address for LAN, bind-all, and unprivileged runs.
 */
function inferBind(lanIp: string | null, bindAll: boolean, unprivileged: boolean): ProxyBindMode {
  return lanIp !== null || bindAll || unprivileged ? "wildcard" : "loopback";
}

function parseBind(raw: string | null, fallback: ProxyBindMode): ProxyBindMode {
  return raw === "loopback" || raw === "wildcard" ? raw : fallback;
}

/**
 * Resolve the HTTP port that redirects to HTTPS, or null when redirecting is off.
 * The default is port 80 unless the proxy itself already serves HTTP on it.
 */
function parseHttpRedirectPort(
  raw: string | null,
  tls: boolean,
  port: number | null
): number | null {
  if (!tls) return null;
  if (raw === "0") return null;
  if (raw !== null && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (parsed >= 1 && parsed <= 65535) return parsed === port ? null : parsed;
  }
  return port === DEFAULT_HTTP_REDIRECT_PORT ? null : DEFAULT_HTTP_REDIRECT_PORT;
}

/** Parsed custom certificate record stored in the custom cert file. */
type CustomCertRecord = {
  customCert: boolean;
  customCertPath: string | null;
  customKeyPath: string | null;
};

/** Parse a stored custom certificate record, or null when it is not a usable path pair. */
function parseCustomCertRecord(raw: string): { cert: string; key: string } | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { cert, key } = parsed as { cert?: unknown; key?: unknown };
    if (typeof cert !== "string" || typeof key !== "string" || !cert || !key) return null;
    return { cert, key };
  } catch {
    return null;
  }
}

/** Read the custom certificate marker and its file paths from one pinned handle. */
function readCustomCertFrom(handle: TrustedStateDir): CustomCertRecord {
  if (!handle.hasRegularFile(CUSTOM_CERT_FILE)) {
    return { customCert: false, customCertPath: null, customKeyPath: null };
  }
  const raw = readText(handle, CUSTOM_CERT_FILE);
  const record = raw?.startsWith("{") ? parseCustomCertRecord(raw) : null;
  if (record) return { customCert: true, customCertPath: record.cert, customKeyPath: record.key };
  return { customCert: true, customCertPath: null, customKeyPath: null };
}

function readTldsFrom(handle: TrustedStateDir): string[] {
  const legacy = () => readText(handle, TLD_FILE) ?? DEFAULT_TLD;
  const raw = readText(handle, TLDS_FILE);
  if (raw === null) return [legacy()];
  try {
    const parsed: unknown = raw.startsWith("[")
      ? JSON.parse(raw)
      : raw
          .split(/\r?\n/)
          .flatMap((line) => line.split(","))
          .map((line) => line.trim())
          .filter(Boolean);
    if (!Array.isArray(parsed)) return [legacy()];
    const tlds: string[] = parsed.flatMap((value: unknown) => {
      if (typeof value !== "string") return [];
      try {
        return parseTldList(value);
      } catch {
        console.warn(`Warning: ignoring invalid TLD entry in ${TLDS_FILE}`);
        return [];
      }
    });
    return tlds.length > 0 ? [...new Set(tlds)] : [DEFAULT_TLD];
  } catch {
    return [legacy()];
  }
}

/** Normalize a redirect port: null when redirecting is off, the port when it is on. */
function redirectPortFor(tls: boolean, port: number | null | undefined): number | null {
  if (!tls) return null;
  const resolved = port === undefined ? DEFAULT_HTTP_REDIRECT_PORT : port;
  return resolved !== null && resolved >= 1 && resolved <= 65535 ? resolved : null;
}

/** Default sticky settings for a proxy the state directory has never recorded. */
function defaultSticky(): ProxyStickySettings {
  return { unprivileged: false, unprivilegedTls: false, bindAll: false, idleExit: 0 };
}

/** Default lifecycle for a proxy the state directory has never recorded. */
function defaultLifecycle(): ProxyLifecycle {
  return { state: "stopped", sticky: defaultSticky() };
}

/** Settings a stopped proxy keeps: only the TLS choice an unprivileged run remembers. */
function sessionFromSticky(sticky: ProxyStickySettings): ProxySessionSettings {
  const tls = sticky.unprivileged && sticky.unprivilegedTls;
  return {
    tls,
    customCert: false,
    customCertPath: null,
    customKeyPath: null,
    bind: inferBind(null, sticky.bindAll, sticky.unprivileged),
    lanIp: null,
    tlds: [DEFAULT_TLD],
    httpRedirectPort: tls ? DEFAULT_HTTP_REDIRECT_PORT : null,
  };
}

function sessionOf(lifecycle: ProxyLifecycle): ProxySessionSettings {
  return lifecycle.state === "stopped" ? sessionFromSticky(lifecycle.sticky) : lifecycle.session;
}

/** Project a lifecycle onto the settings snapshot the rest of the CLI reads. */
function settingsFromLifecycle(
  lifecycle: ProxyLifecycle
): Omit<ProxySettings, "pid" | "startTime"> {
  const { unprivileged, bindAll, idleExit } = lifecycle.sticky;
  if (lifecycle.state === "stopped") {
    return {
      port: null,
      idlePort: null,
      ...sessionFromSticky(lifecycle.sticky),
      unprivileged,
      bindAll,
      idleExit,
    };
  }
  const { session } = lifecycle;
  return {
    port: lifecycle.state === "running" ? lifecycle.port : null,
    idlePort: lifecycle.state === "dormant" ? lifecycle.port : null,
    tls: session.tls,
    customCert: session.customCert,
    customCertPath: session.customCertPath,
    customKeyPath: session.customKeyPath,
    bind: session.bind,
    lanIp: session.lanIp,
    tlds: session.tlds,
    httpRedirectPort:
      session.tls && session.httpRedirectPort !== lifecycle.port ? session.httpRedirectPort : null,
    unprivileged,
    bindAll,
    idleExit,
  };
}

/** Keep a lifecycle's state and sticky settings while replacing its session settings. */
function lifecycleWithSession(
  lifecycle: ProxyLifecycle,
  session: ProxySessionSettings
): ProxyLifecycle {
  if (lifecycle.state === "stopped") {
    return { state: "running", port: null, session, sticky: lifecycle.sticky };
  }
  return { ...lifecycle, session };
}

/** Remember a running proxy's port for the next auto-start, keeping its settings. */
function idleLifecycle(lifecycle: ProxyLifecycle): ProxyLifecycle {
  if (lifecycle.state !== "running" || lifecycle.port === null) return lifecycle;
  return {
    state: "dormant",
    reason: "idle",
    port: lifecycle.port,
    session: lifecycle.session,
    sticky: lifecycle.sticky,
  };
}

/** Drop the session settings a stop clears, remembering what sticky settings keep. */
function stoppedLifecycle(lifecycle: ProxyLifecycle): ProxyLifecycle {
  const { unprivileged, bindAll, idleExit } = lifecycle.sticky;
  const previousTls =
    lifecycle.state === "stopped" ? lifecycle.sticky.unprivilegedTls : lifecycle.session.tls;
  return {
    state: "stopped",
    sticky: { unprivileged, unprivilegedTls: unprivileged && previousTls, bindAll, idleExit },
  };
}

/** Whether a lifecycle records nothing, so its state file can be removed outright. */
function isDefaultStopped(lifecycle: ProxyLifecycle): boolean {
  return (
    lifecycle.state === "stopped" &&
    !lifecycle.sticky.unprivileged &&
    !lifecycle.sticky.bindAll &&
    lifecycle.sticky.idleExit === 0
  );
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function sanitizePath(value: unknown, enabled: boolean): string | null {
  return enabled && typeof value === "string" ? value : null;
}

function sanitizePort(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    return null;
  }
  return value;
}

function sanitizeIdleExit(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value)) return 0;
  return value >= 0 && value <= MAX_IDLE_EXIT_SECONDS ? value : 0;
}

function sanitizeTlds(value: unknown): string[] {
  if (!Array.isArray(value)) return [DEFAULT_TLD];
  const valid = value.filter(
    (entry): entry is string => typeof entry === "string" && validateTld(entry) === null
  );
  return normalizeTlds(valid);
}

/** Read session settings, replacing every value that is missing or malformed. */
function sanitizeSession(value: unknown): ProxySessionSettings {
  const record = asRecord(value);
  const tls = record.tls === true;
  const customCert = tls && record.customCert === true;
  const bind = record.bind;
  return {
    tls,
    customCert,
    customCertPath: sanitizePath(record.customCertPath, customCert),
    customKeyPath: sanitizePath(record.customKeyPath, customCert),
    bind: bind === "loopback" || bind === "wildcard" ? bind : "loopback",
    lanIp: typeof record.lanIp === "string" && record.lanIp ? record.lanIp : null,
    tlds: sanitizeTlds(record.tlds),
    httpRedirectPort: sanitizePort(record.httpRedirectPort),
  };
}

/** Read sticky settings, replacing every value that is missing or malformed. */
function sanitizeSticky(value: unknown): ProxyStickySettings {
  const record = asRecord(value);
  return {
    unprivileged: record.unprivileged === true,
    unprivilegedTls: record.unprivilegedTls === true,
    bindAll: record.bindAll === true,
    idleExit: sanitizeIdleExit(record.idleExit),
  };
}

/** Parse the state file, returning null when it is not a usable version 1 record. */
function parseStateFile(raw: string | null): ProxyLifecycle | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const record = asRecord(parsed);
  if (record.version !== STATE_VERSION) return null;
  const sticky = sanitizeSticky(record.sticky);
  if (record.state === "stopped") return { state: "stopped", sticky };
  const session = sanitizeSession(record.session);
  const port = sanitizePort(record.port);
  if (record.state === "running") return { state: "running", port, session, sticky };
  if (record.state === "dormant" && record.reason === "idle" && port !== null) {
    return { state: "dormant", reason: "idle", port, session, sticky };
  }
  return null;
}

/** Whether a legacy directory recorded session settings on top of its port. */
function hasLegacySession(handle: TrustedStateDir): boolean {
  return LEGACY_SESSION_FILES.some((name) => handle.hasRegularFile(name));
}

/** Read a directory written before the single state file into the same lifecycle. */
function readLegacyLifecycle(handle: TrustedStateDir): ProxyLifecycle {
  const port = parsePort(readText(handle, PORT_FILE));
  const idlePort = parsePort(readText(handle, IDLE_PORT_FILE));
  const tls = handle.hasRegularFile(TLS_FILE);
  const unprivileged = handle.hasRegularFile(UNPRIVILEGED_FILE);
  const bindAll = handle.hasRegularFile(BIND_ALL_FILE);
  const lanIp = readText(handle, LAN_FILE);
  const { customCert, customCertPath, customKeyPath } = readCustomCertFrom(handle);
  const sticky: ProxyStickySettings = {
    unprivileged,
    unprivilegedTls: unprivileged && tls,
    bindAll,
    idleExit: parseIdleExitSeconds(readText(handle, IDLE_EXIT_FILE) ?? "") ?? 0,
  };
  const session: ProxySessionSettings = {
    tls,
    customCert,
    customCertPath,
    customKeyPath,
    bind: parseBind(readText(handle, BIND_FILE), inferBind(lanIp, bindAll, unprivileged)),
    lanIp,
    tlds: readTldsFrom(handle),
    httpRedirectPort: parseHttpRedirectPort(
      readText(handle, REDIRECT_PORT_FILE),
      tls,
      port ?? idlePort
    ),
  };
  if (port !== null) return { state: "running", port, session, sticky };
  if (idlePort !== null) {
    return { state: "dormant", reason: "idle", port: idlePort, session, sticky };
  }
  if (hasLegacySession(handle)) return { state: "running", port: null, session, sticky };
  return { state: "stopped", sticky };
}

/** Read the lifecycle from one pinned handle, accepting directories written before it. */
function readLifecycleFrom(handle: TrustedStateDir): ProxyLifecycle {
  if (!handle.hasRegularFile(STATE_FILE)) return readLegacyLifecycle(handle);
  return parseStateFile(readText(handle, STATE_FILE, MAX_STATE_JSON_BYTES)) ?? defaultLifecycle();
}

/** Commit the single state file before dropping legacy markers so a failed write keeps them. */
function writeLifecycle(handle: TrustedStateDir, lifecycle: ProxyLifecycle): void {
  if (isDefaultStopped(lifecycle)) {
    removeBestEffort(handle, STATE_FILE);
  } else {
    handle.writeAtomicFile(
      STATE_FILE,
      `${JSON.stringify({ version: STATE_VERSION, ...lifecycle })}\n`
    );
  }
  for (const name of LEGACY_STATE_FILES) removeBestEffort(handle, name);
}

/** Build a full settings snapshot, starting from the values an empty state directory reads. */
export function defaultProxySettings(overrides: Partial<ProxySettings> = {}): ProxySettings {
  return {
    pid: null,
    startTime: null,
    port: null,
    idlePort: null,
    tls: false,
    customCert: false,
    customCertPath: null,
    customKeyPath: null,
    unprivileged: false,
    bindAll: false,
    bind: "loopback",
    lanIp: null,
    tlds: [DEFAULT_TLD],
    httpRedirectPort: null,
    idleExit: 0,
    ...overrides,
  };
}

/** Reads and writes the proxy's state directory. */
export class ProxyState {
  readonly dir: string;
  readonly pidPath: string;
  private readonly followSymlinks: boolean;

  constructor(dir: string, options?: { followSymlinks?: boolean }) {
    this.dir = dir;
    this.pidPath = path.join(dir, PID_FILE);
    this.followSymlinks = options?.followSymlinks ?? true;
  }

  private withOpen<T>(fallback: T, fn: (handle: TrustedStateDir) => T): T {
    const opened = openTrustedStateDir(this.dir, { followSymlinks: this.followSymlinks });
    if (opened.status !== "ok") return fallback;
    try {
      return fn(opened.handle);
    } finally {
      opened.handle.close();
    }
  }

  /**
   * Run `fn` on a pinned handle, returning `whenMissing` for an absent directory
   * and throwing when the directory is unsafe or unreadable.
   */
  private withStrictOpen<T>(whenMissing: T, fn: (handle: TrustedStateDir) => T): T {
    const opened = openTrustedStateDir(this.dir, { followSymlinks: this.followSymlinks });
    if (opened.status === "missing") return whenMissing;
    if (opened.status !== "ok") {
      throw new Error(`Cannot use state directory ${this.dir}: ${opened.error}`);
    }
    try {
      return fn(opened.handle);
    } finally {
      opened.handle.close();
    }
  }

  /** Read one state file, throwing instead of falling back when it is unsafe or unreadable. */
  private readRaw(name: string): string | null {
    return this.withStrictOpen(null, (handle) => {
      const content = handle.readFile(name, MAX_STATE_FILE_BYTES);
      return content === null ? null : content.toString("utf-8").trim();
    });
  }

  /**
   * Remove a state file only while its contents still match `expected`, so
   * callers leave a file another proxy has taken over in place.
   */
  private removeIfMatches(name: string, expected: string): boolean {
    return this.withStrictOpen(true, (handle) => {
      const content = handle.readFile(name, MAX_STATE_FILE_BYTES);
      if (content === null) return true;
      if (content.toString("utf-8").trim() !== expected) return false;
      handle.removeFile(name);
      return true;
    });
  }

  /** Read the persisted settings from one pinned handle, falling back to defaults for absent files. */
  read(): ProxySettings {
    const defaults = defaultProxySettings();
    return this.withOpen(defaults, (handle) => ({
      pid: parsePid(readText(handle, PID_FILE)),
      startTime: readText(handle, START_FILE),
      ...settingsFromLifecycle(readLifecycleFrom(handle)),
    }));
  }

  /** Read the lifecycle the state directory records. */
  readLifecycle(): ProxyLifecycle {
    return this.withOpen(defaultLifecycle(), (handle) => readLifecycleFrom(handle));
  }

  publishListener(pid: number, port: number, startTime: string | null): void {
    withEnsuredStateDir(this.dir, (handle) => {
      try {
        removeBestEffort(handle, START_TEMP_FILE);
        if (startTime === null) removeBestEffort(handle, START_FILE);
        else handle.writeAtomicFile(START_FILE, startTime);
      } catch {
        removeBestEffort(handle, START_FILE);
      }
      handle.writeAtomicFile(PID_FILE, String(pid));
      const current = readLifecycleFrom(handle);
      writeLifecycle(handle, {
        state: "running",
        port,
        session: sessionOf(current),
        sticky: current.sticky,
      });
    });
  }

  /** Persist what a freshly started proxy is serving. */
  publish(settings: {
    tls: boolean;
    customCert: boolean;
    customCertPath?: string | null;
    customKeyPath?: string | null;
    unprivileged: boolean;
    bindAll?: boolean;
    bind?: ProxyBindMode;
    lanIp: string | null;
    tlds: readonly string[];
    httpRedirectPort?: number | null;
    idleExit?: number;
  }): void {
    withEnsuredStateDir(this.dir, (handle) => {
      const current = readLifecycleFrom(handle);
      const tls = settings.tls;
      const customCert = tls && settings.customCert;
      writeLifecycle(handle, {
        state: "running",
        port: current.state === "running" ? current.port : null,
        session: {
          tls,
          customCert,
          customCertPath: sanitizePath(settings.customCertPath, customCert),
          customKeyPath: sanitizePath(settings.customKeyPath, customCert),
          bind:
            settings.bind ??
            inferBind(settings.lanIp, settings.bindAll ?? false, settings.unprivileged),
          lanIp: settings.lanIp,
          tlds: normalizeTlds(settings.tlds),
          httpRedirectPort: redirectPortFor(tls, settings.httpRedirectPort),
        },
        sticky: {
          unprivileged: settings.unprivileged,
          unprivilegedTls: settings.unprivileged && tls,
          bindAll: settings.bindAll ?? false,
          idleExit:
            settings.idleExit === undefined
              ? current.sticky.idleExit
              : sanitizeIdleExit(settings.idleExit),
        },
      });
    });
  }

  /** Record the HTTP port that redirects to HTTPS, or null when redirecting is off. */
  setHttpRedirectPort(tls: boolean, port: number | null): void {
    withEnsuredStateDir(this.dir, (handle) => {
      const current = readLifecycleFrom(handle);
      const session = { ...sessionOf(current), httpRedirectPort: redirectPortFor(tls, port) };
      writeLifecycle(handle, lifecycleWithSession(current, session));
    });
  }

  /** Record the last known LAN IP, or clear it with null. */
  setLanIp(ip: string | null): void {
    withEnsuredStateDir(this.dir, (handle) => {
      const current = readLifecycleFrom(handle);
      const session = { ...sessionOf(current), lanIp: ip || null };
      writeLifecycle(handle, lifecycleWithSession(current, session));
    });
  }

  /**
   * Clear the state a stopped proxy leaves behind, remembering its port for the
   * next auto-start when `keepSettings` is set.
   */
  reset(options?: { keepSettings?: boolean }): void {
    this.withOpen<void>(undefined, (handle) => {
      const current = readLifecycleFrom(handle);
      if (options?.keepSettings) {
        writeLifecycle(handle, idleLifecycle(current));
        removeBestEffort(handle, PID_FILE);
        removeBestEffort(handle, START_FILE);
        removeBestEffort(handle, START_TEMP_FILE);
        return;
      }
      removeBestEffort(handle, START_FILE);
      removeBestEffort(handle, START_TEMP_FILE);
      writeLifecycle(handle, stoppedLifecycle(current));
    });
  }

  /** Read the raw proxy process id, throwing on unsafe or unreadable files. */
  readRawPid(): string | null {
    return this.readRaw(PID_FILE);
  }

  /** Return whether a proxy pid file exists. */
  hasPidFile(): boolean {
    return this.withOpen(false, (handle) => handle.hasRegularFile(PID_FILE));
  }

  readPort(): number | null {
    return this.read().port;
  }

  /** Read the raw proxy port, throwing on unsafe or unreadable files. */
  readRawPort(): string | null {
    const hasStateFile = this.withOpen(false, (handle) => handle.hasRegularFile(STATE_FILE));
    if (!hasStateFile) return this.readRaw(PORT_FILE);
    const lifecycle = this.readLifecycle();
    return lifecycle.state === "running" && lifecycle.port !== null ? String(lifecycle.port) : null;
  }

  /** Remove the pid file when it still records `pid`, returning false when another pid is there. */
  removePidIfMatches(pid: number): boolean {
    return this.removeIfMatches(PID_FILE, String(pid));
  }

  /** Clear the recorded port when it still matches, returning false when another port is there. */
  removePortIfMatches(port: number): boolean {
    return this.withStrictOpen(true, (handle) => {
      const current = readLifecycleFrom(handle);
      if (current.state !== "running" || current.port === null) return true;
      if (current.port !== port) return false;
      writeLifecycle(handle, { ...current, port: null });
      return true;
    });
  }

  /** Remove the recorded pid. */
  clearPid(): void {
    this.withOpen<void>(undefined, (handle) => removeBestEffort(handle, PID_FILE));
  }

  /** Clear the recorded port. */
  clearPort(): void {
    this.withOpen<void>(undefined, (handle) => {
      const current = readLifecycleFrom(handle);
      if (current.state !== "running") return;
      writeLifecycle(handle, { ...current, port: null });
    });
  }
}

/**
 * Validate a TLD string. Returns an error message if invalid, or null if OK.
 * Does not check for risky TLDs (those produce warnings, not errors).
 */
export function validateTld(tld: string): string | null {
  if (!tld) return "TLD cannot be empty";
  if (tld.length > 253) {
    return `Invalid TLD "${tld}": exceeds 253-character DNS limit`;
  }

  const labelRe = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
  const labels = tld.split(".");
  for (const label of labels) {
    if (!label) {
      return `Invalid TLD "${tld}": labels cannot be empty`;
    }
    if (label.length > 63) {
      return `Invalid TLD "${tld}": label "${label}" exceeds 63-character DNS limit`;
    }
    if (!labelRe.test(label)) {
      return `Invalid TLD "${tld}": labels must contain only lowercase letters, digits, and interior hyphens`;
    }
  }
  return null;
}

/** Parse a comma separated TLD list and remove duplicates in order. */
export function parseTldList(value: string, source = "TLD"): string[] {
  const trimmed = value.trim();
  if (!trimmed) return [];

  const tlds: string[] = [];
  const seen = new Set<string>();
  for (const rawPart of trimmed.split(",")) {
    const tld = rawPart.trim().toLowerCase();
    const err = validateTld(tld);
    if (err) throw new Error(source === "TLD" ? err : `${source}: ${err}`);
    if (!seen.has(tld)) {
      seen.add(tld);
      tlds.push(tld);
    }
  }
  return tlds;
}

/** Deduplicate a TLD list in order, falling back to the default TLD when it is empty. */
export function normalizeTlds(tlds: readonly string[]): string[] {
  const unique = [...new Set(tlds)];
  return unique.length > 0 ? unique : [DEFAULT_TLD];
}

/** Return the first TLD in a list, or the default TLD when the list is empty. */
export function primaryTld(tlds: readonly string[]): string {
  return tlds[0] ?? DEFAULT_TLD;
}

/**
 * Return the longest TLD in `tlds` that `hostname` sits under, or null when none
 * matches. The hostname needs at least one label before that suffix.
 */
export function matchedTld(hostname: string, tlds: readonly string[]): string | null {
  const host = hostname.toLowerCase();
  let best: string | null = null;
  for (const tld of tlds) {
    const suffix = `.${tld.toLowerCase()}`;
    if (host.length <= suffix.length || !host.endsWith(suffix)) continue;
    if (best === null || tld.length > best.length) best = tld;
  }
  return best;
}
