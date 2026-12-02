import * as path from "node:path";
import { HOSTS_SYNC_AUTH_FILE, HOSTS_SYNC_AUTH_TEMP_FILE } from "./hosts-sync-auth.js";
import { openTrustedStateDir, withEnsuredStateDir, type TrustedStateDir } from "./state-dir.js";

/** Default TLD when PORTLESS_TLD is not set. */
export const DEFAULT_TLD = "localhost";

/** Standard HTTP port the companion redirect listener uses when it is not pinned. */
export const DEFAULT_HTTP_REDIRECT_PORT = 80;

/** State file that holds the running proxy's process id. */
export const PID_FILE = "proxy.pid";

/** State file that holds the running proxy's port. */
export const PORT_FILE = "proxy.port";

/** State file that holds the running proxy's start time. */
export const START_FILE = "proxy.start";

/** Marker for a proxy that listens on the wildcard address without LAN mode. */
export const BIND_ALL_FILE = "proxy.bind-all";

/** State file that holds the address family the running proxy listens on. */
export const BIND_FILE = "proxy.bind";

/** Where the proxy listens: this machine only, or every interface. */
export type ProxyBindMode = "loopback" | "wildcard";

/** State file that holds the HTTP port that redirects to HTTPS, or 0 when redirecting is off. */
export const REDIRECT_PORT_FILE = "proxy.redirect-port";

const START_TEMP_FILE = `${START_FILE}.tmp`;

const LOG_FILE = "proxy.log";
const TLS_FILE = "proxy.tls";
const CUSTOM_CERT_FILE = "proxy.custom-cert";
const UNPRIVILEGED_FILE = "proxy.unprivileged";
const LAN_FILE = "proxy.lan";
const TLD_FILE = "proxy.tld";
const TLDS_FILE = "proxy.tlds";
const MAX_STATE_FILE_BYTES = 64 * 1024;

/** Every file name the proxy owns inside a state directory. */
export const PROXY_FILES: readonly string[] = [
  PID_FILE,
  PORT_FILE,
  START_FILE,
  START_TEMP_FILE,
  LOG_FILE,
  TLS_FILE,
  CUSTOM_CERT_FILE,
  UNPRIVILEGED_FILE,
  BIND_ALL_FILE,
  BIND_FILE,
  REDIRECT_PORT_FILE,
  TLD_FILE,
  TLDS_FILE,
  LAN_FILE,
  HOSTS_SYNC_AUTH_FILE,
  HOSTS_SYNC_AUTH_TEMP_FILE,
];

/** Proxy settings persisted in a state directory. */
export type ProxySettings = {
  pid: number | null;
  startTime: string | null;
  port: number | null;
  tls: boolean;
  customCert: boolean;
  unprivileged: boolean;
  bindAll: boolean;
  bind: ProxyBindMode;
  lanIp: string | null;
  tlds: string[];
  httpRedirectPort: number | null;
};

/** Read a proxy state file through its pinned directory handle, returning null when missing. */
export function readProxyStateFile(file: string): string | null {
  const dir = path.dirname(file);
  const opened = openTrustedStateDir(dir);
  if (opened.status === "missing") return null;
  if (opened.status !== "ok") {
    throw new Error(`Cannot use state directory ${dir}: ${opened.error}`);
  }
  try {
    const content = opened.handle.readFile(path.basename(file), MAX_STATE_FILE_BYTES);
    return content === null ? null : content.toString("utf-8").trim();
  } finally {
    opened.handle.close();
  }
}

function readText(handle: TrustedStateDir, name: string): string | null {
  try {
    return handle.readFile(name, MAX_STATE_FILE_BYTES)?.toString("utf-8").trim() || null;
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

function setMarker(handle: TrustedStateDir, name: string, enabled: boolean): void {
  if (enabled) handle.writeAtomicFile(name, "1");
  else removeBestEffort(handle, name);
}

function parsePort(raw: string | null): number | null {
  if (raw === null) return null;
  const port = parseInt(raw, 10);
  return isNaN(port) ? null : port;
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

/** Record the redirect port on a pinned handle, or clear it when redirecting is off. */
function setHttpRedirectPortOn(handle: TrustedStateDir, tls: boolean, port: number | null): void {
  if (!tls || port === DEFAULT_HTTP_REDIRECT_PORT) {
    removeBestEffort(handle, REDIRECT_PORT_FILE);
    return;
  }
  handle.writeAtomicFile(REDIRECT_PORT_FILE, port === null ? "0" : String(port));
}

function writeTldsTo(handle: TrustedStateDir, tlds: readonly string[]): void {
  const unique = [...new Set(tlds)];
  if (unique.length === 1 && unique[0] === DEFAULT_TLD) {
    removeBestEffort(handle, TLDS_FILE);
    removeBestEffort(handle, TLD_FILE);
    return;
  }
  handle.writeAtomicFile(TLDS_FILE, unique.join("\n") + "\n");
  handle.writeAtomicFile(TLD_FILE, unique[0] ?? DEFAULT_TLD);
}

/** Reads and writes the proxy's state directory. */
export class ProxyState {
  readonly dir: string;
  readonly pidPath: string;
  readonly portPath: string;
  readonly startPath: string;
  private readonly followSymlinks: boolean;

  constructor(dir: string, options?: { followSymlinks?: boolean }) {
    this.dir = dir;
    this.pidPath = path.join(dir, PID_FILE);
    this.portPath = path.join(dir, PORT_FILE);
    this.startPath = path.join(dir, START_FILE);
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

  /** Read one state file, throwing instead of falling back when it is unsafe or unreadable. */
  private readRaw(name: string): string | null {
    const opened = openTrustedStateDir(this.dir, { followSymlinks: this.followSymlinks });
    if (opened.status === "missing") return null;
    if (opened.status !== "ok") {
      throw new Error(`Cannot use state directory ${this.dir}: ${opened.error}`);
    }
    try {
      const content = opened.handle.readFile(name, MAX_STATE_FILE_BYTES);
      return content === null ? null : content.toString("utf-8").trim();
    } finally {
      opened.handle.close();
    }
  }

  /**
   * Remove a state file only while its contents still match `expected`, so
   * callers leave a file another proxy has taken over in place.
   */
  private removeIfMatches(name: string, expected: string): boolean {
    const opened = openTrustedStateDir(this.dir, { followSymlinks: this.followSymlinks });
    if (opened.status === "missing") return true;
    if (opened.status !== "ok") {
      throw new Error(`Cannot use state directory ${this.dir}: ${opened.error}`);
    }
    try {
      const content = opened.handle.readFile(name, MAX_STATE_FILE_BYTES);
      if (content === null) return true;
      if (content.toString("utf-8").trim() !== expected) return false;
      opened.handle.removeFile(name);
      return true;
    } finally {
      opened.handle.close();
    }
  }

  /** Read the persisted settings from one pinned handle, falling back to defaults for absent files. */
  read(): ProxySettings {
    const defaults: ProxySettings = {
      pid: null,
      startTime: null,
      port: null,
      tls: false,
      customCert: false,
      unprivileged: false,
      bindAll: false,
      bind: "loopback",
      lanIp: null,
      tlds: [DEFAULT_TLD],
      httpRedirectPort: null,
    };
    return this.withOpen(defaults, (handle) => {
      const port = parsePort(readText(handle, PORT_FILE));
      const tls = handle.hasRegularFile(TLS_FILE);
      const unprivileged = handle.hasRegularFile(UNPRIVILEGED_FILE);
      const bindAll = handle.hasRegularFile(BIND_ALL_FILE);
      const lanIp = readText(handle, LAN_FILE);
      return {
        pid: parsePid(readText(handle, PID_FILE)),
        startTime: readText(handle, START_FILE),
        port,
        tls,
        customCert: handle.hasRegularFile(CUSTOM_CERT_FILE),
        unprivileged,
        bindAll,
        bind: parseBind(readText(handle, BIND_FILE), inferBind(lanIp, bindAll, unprivileged)),
        lanIp,
        tlds: readTldsFrom(handle),
        httpRedirectPort: parseHttpRedirectPort(readText(handle, REDIRECT_PORT_FILE), tls, port),
      };
    });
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
      handle.writeAtomicFile(PORT_FILE, String(port));
    });
  }

  /** Persist what a freshly started proxy is serving. */
  publish(settings: {
    tls: boolean;
    customCert: boolean;
    unprivileged: boolean;
    bindAll?: boolean;
    bind?: ProxyBindMode;
    lanIp: string | null;
    tlds: readonly string[];
    httpRedirectPort?: number | null;
  }): void {
    withEnsuredStateDir(this.dir, (handle) => {
      setMarker(handle, TLS_FILE, settings.tls);
      setMarker(handle, CUSTOM_CERT_FILE, settings.tls && settings.customCert);
      writeTldsTo(handle, settings.tlds);
      if (settings.lanIp) handle.writeAtomicFile(LAN_FILE, settings.lanIp);
      else removeBestEffort(handle, LAN_FILE);
      setMarker(handle, UNPRIVILEGED_FILE, settings.unprivileged);
      setMarker(handle, BIND_ALL_FILE, settings.bindAll ?? false);
      handle.writeAtomicFile(
        BIND_FILE,
        settings.bind ?? inferBind(settings.lanIp, settings.bindAll ?? false, settings.unprivileged)
      );
      setHttpRedirectPortOn(
        handle,
        settings.tls,
        settings.httpRedirectPort === undefined
          ? DEFAULT_HTTP_REDIRECT_PORT
          : settings.httpRedirectPort
      );
    });
  }

  /** Record the HTTP port that redirects to HTTPS, or 0 when redirecting is off. */
  setHttpRedirectPort(tls: boolean, port: number | null): void {
    withEnsuredStateDir(this.dir, (handle) => setHttpRedirectPortOn(handle, tls, port));
  }

  /** Record the last known LAN IP, or clear the LAN marker with null. */
  setLanIp(ip: string | null): void {
    withEnsuredStateDir(this.dir, (handle) => {
      if (ip) handle.writeAtomicFile(LAN_FILE, ip);
      else removeBestEffort(handle, LAN_FILE);
    });
  }

  /** Clear the runtime markers a stopped proxy leaves behind, keeping the sticky mode markers. */
  reset(): void {
    this.withOpen<void>(undefined, (handle) => {
      removeBestEffort(handle, START_FILE);
      removeBestEffort(handle, START_TEMP_FILE);
      if (!handle.hasRegularFile(UNPRIVILEGED_FILE)) removeBestEffort(handle, TLS_FILE);
      removeBestEffort(handle, CUSTOM_CERT_FILE);
      removeBestEffort(handle, REDIRECT_PORT_FILE);
      removeBestEffort(handle, BIND_FILE);
      writeTldsTo(handle, [DEFAULT_TLD]);
      removeBestEffort(handle, LAN_FILE);
    });
  }

  /** Read the recorded proxy process id, or null when the file is absent or not a positive integer. */
  readPid(): number | null {
    return this.withOpen(null, (handle) => parsePid(readText(handle, PID_FILE)));
  }

  /** Read the raw proxy process id, throwing on unsafe or unreadable files. */
  readRawPid(): string | null {
    return this.readRaw(PID_FILE);
  }

  /** Read the recorded proxy start time, or null when the file is absent or unsafe. */
  readStartTime(): string | null {
    return this.withOpen(null, (handle) => readText(handle, START_FILE));
  }

  /** Read the raw proxy start time, throwing on unsafe or unreadable files. */
  readRawStartTime(): string | null {
    return this.readRaw(START_FILE);
  }

  /** Return whether a proxy pid file exists. */
  hasPidFile(): boolean {
    return this.withOpen(false, (handle) => handle.hasRegularFile(PID_FILE));
  }

  /** Return whether a proxy port file exists. */
  hasPortFile(): boolean {
    return this.withOpen(false, (handle) => handle.hasRegularFile(PORT_FILE));
  }

  /** Read the sticky marker for a proxy that listens on the wildcard address. */
  readBindAll(): boolean {
    return this.withOpen(false, (handle) => handle.hasRegularFile(BIND_ALL_FILE));
  }

  /** Read the recorded bind mode, inferring it from the persisted flags when the file is absent. */
  readBind(): ProxyBindMode {
    return this.withOpen<ProxyBindMode>("loopback", (handle) =>
      parseBind(
        readText(handle, BIND_FILE),
        inferBind(
          readText(handle, LAN_FILE),
          handle.hasRegularFile(BIND_ALL_FILE),
          handle.hasRegularFile(UNPRIVILEGED_FILE)
        )
      )
    );
  }

  /**
   * Read the HTTP port that redirects to HTTPS, or null when redirecting is off.
   * The default is port 80 unless the proxy itself already serves HTTP on it.
   */
  readHttpRedirectPort(tls = this.readTls(), port = this.readPort()): number | null {
    return this.withOpen(null, (handle) =>
      parseHttpRedirectPort(readText(handle, REDIRECT_PORT_FILE), tls, port)
    );
  }

  readPort(): number | null {
    return this.withOpen(null, (handle) => parsePort(readText(handle, PORT_FILE)));
  }

  /** Read the raw proxy port, throwing on unsafe or unreadable files. */
  readRawPort(): string | null {
    return readProxyStateFile(this.portPath);
  }

  readTls(): boolean {
    return this.withOpen(false, (handle) => handle.hasRegularFile(TLS_FILE));
  }

  readCustomCert(): boolean {
    return this.withOpen(false, (handle) => handle.hasRegularFile(CUSTOM_CERT_FILE));
  }

  readUnprivileged(): boolean {
    return this.withOpen(false, (handle) => handle.hasRegularFile(UNPRIVILEGED_FILE));
  }

  readLanIp(): string | null {
    return this.withOpen(null, (handle) => readText(handle, LAN_FILE));
  }

  /** Remove the pid file when it still records `pid`, returning false when another pid is there. */
  removePidIfMatches(pid: number): boolean {
    return this.removeIfMatches(PID_FILE, String(pid));
  }

  /** Remove the port file when it still records `port`, returning false when another port is there. */
  removePortIfMatches(port: number): boolean {
    return this.removeIfMatches(PORT_FILE, String(port));
  }

  /** Remove the recorded pid. */
  clearPid(): void {
    this.withOpen<void>(undefined, (handle) => removeBestEffort(handle, PID_FILE));
  }

  /** Remove the recorded port. */
  clearPort(): void {
    this.withOpen<void>(undefined, (handle) => removeBestEffort(handle, PORT_FILE));
  }

  /** Remove every marker that identifies a running listener. */
  clearListener(): void {
    this.withOpen<void>(undefined, (handle) => {
      removeBestEffort(handle, PID_FILE);
      removeBestEffort(handle, PORT_FILE);
      removeBestEffort(handle, START_FILE);
      removeBestEffort(handle, START_TEMP_FILE);
    });
  }

  readTlds(): string[] {
    return this.withOpen([DEFAULT_TLD], (handle) => readTldsFrom(handle));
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
