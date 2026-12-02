import * as fs from "node:fs";
import * as path from "node:path";
import { HOSTS_SYNC_AUTH_FILE, HOSTS_SYNC_AUTH_TEMP_FILE } from "./hosts-sync-auth.js";
import { openTrustedStateDir, withEnsuredStateDir, type TrustedStateDir } from "./state-dir.js";
import { isErrnoException } from "./utils.js";

/** Default TLD when PORTLESS_TLD is not set. */
export const DEFAULT_TLD = "localhost";

/** State file that holds the running proxy's process id. */
export const PID_FILE = "proxy.pid";

/** State file that holds the running proxy's port. */
export const PORT_FILE = "proxy.port";

export const START_FILE = "proxy.start";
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
  TLD_FILE,
  TLDS_FILE,
  LAN_FILE,
  HOSTS_SYNC_AUTH_FILE,
  HOSTS_SYNC_AUTH_TEMP_FILE,
];

/** Proxy settings persisted in a state directory. */
export type ProxySettings = {
  port: number | null;
  tls: boolean;
  customCert: boolean;
  unprivileged: boolean;
  lanIp: string | null;
  tlds: string[];
};

/** Whether nothing exists at `dir`, as opposed to an existing path that cannot be trusted. */
export function isMissingDir(dir: string): boolean {
  try {
    fs.lstatSync(dir);
    return false;
  } catch (error) {
    return isErrnoException(error) && error.code === "ENOENT";
  }
}

function readTrimmed(handle: TrustedStateDir, name: string): string | null {
  const content = handle.readFile(name, { maxBytes: MAX_STATE_FILE_BYTES });
  return content === null ? null : content.toString("utf-8").trim();
}

/** A setting's text, or null when it is absent, empty, or refused as unsafe. */
function readSettingText(handle: TrustedStateDir, name: string): string | null {
  try {
    return readTrimmed(handle, name) || null;
  } catch {
    return null;
  }
}

/**
 * Read a state file's trimmed text through a directory checked by openTrustedStateDir.
 * Throws when the directory or the file cannot be trusted.
 */
export function readProxyStateFile(file: string): string | null {
  const dir = path.dirname(file);
  if (isMissingDir(dir)) return null;
  const opened = openTrustedStateDir(dir);
  if (opened.handle === null) {
    throw new Error(`Cannot use state directory ${dir}: ${opened.error}`);
  }
  try {
    return readTrimmed(opened.handle, path.basename(file));
  } finally {
    opened.handle.close();
  }
}

function withOpenDir<T>(
  dir: string,
  followSymlinks: boolean,
  fallback: T,
  fn: (handle: TrustedStateDir) => T
): T {
  const opened = openTrustedStateDir(dir, { followSymlinks });
  if (opened.handle === null) return fallback;
  try {
    return fn(opened.handle);
  } finally {
    opened.handle.close();
  }
}

function parsePortText(raw: string | null): number | null {
  if (raw === null) return null;
  const port = parseInt(raw, 10);
  return isNaN(port) ? null : port;
}

function readLegacyTld(handle: TrustedStateDir): string {
  return readSettingText(handle, TLD_FILE) ?? DEFAULT_TLD;
}

function readTldsFrom(handle: TrustedStateDir): string[] {
  const raw = readSettingText(handle, TLDS_FILE);
  if (raw === null) return [readLegacyTld(handle)];
  try {
    const parsed: unknown = raw.startsWith("[")
      ? JSON.parse(raw)
      : raw
          .split(/\r?\n/)
          .flatMap((line) => line.split(","))
          .map((line) => line.trim())
          .filter(Boolean);
    if (!Array.isArray(parsed)) return [readLegacyTld(handle)];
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
    return [readLegacyTld(handle)];
  }
}

function setMarker(handle: TrustedStateDir, name: string, enabled: boolean): void {
  if (enabled) {
    handle.writeAtomicFile(name, "1");
  } else {
    handle.removeFile(name);
  }
}

function writeLanIp(handle: TrustedStateDir, ip: string | null): void {
  if (ip) {
    handle.writeAtomicFile(LAN_FILE, ip);
  } else {
    handle.removeFile(LAN_FILE);
  }
}

function writeTlds(handle: TrustedStateDir, tlds: readonly string[]): void {
  const unique = [...new Set(tlds)];
  if (unique.length === 1 && unique[0] === DEFAULT_TLD) {
    handle.removeFile(TLDS_FILE);
    handle.removeFile(TLD_FILE);
    return;
  }
  handle.writeAtomicFile(TLDS_FILE, unique.join("\n") + "\n");
  handle.writeAtomicFile(TLD_FILE, unique[0] ?? DEFAULT_TLD);
}

/** Record the listener's start time, or drop it when there is none or it cannot be written. */
function writeStartTime(handle: TrustedStateDir, startTime: string | null): void {
  handle.removeFile(START_TEMP_FILE);
  if (startTime === null) {
    handle.removeFile(START_FILE);
    return;
  }
  try {
    handle.writeAtomicFile(START_FILE, startTime, 0o644);
  } catch {
    handle.removeFile(START_FILE);
  }
}

/** Reads and writes the proxy's state directory through pinned directory handles. */
export class ProxyState {
  readonly dir: string;
  private readonly followSymlinks: boolean;

  constructor(dir: string, options?: { followSymlinks?: boolean }) {
    this.dir = dir;
    this.followSymlinks = options?.followSymlinks ?? true;
  }

  /** Run fn with a pinned directory handle, or return fallback when the directory is untrusted or missing. */
  withOpenRead<T>(fallback: T, fn: (handle: TrustedStateDir) => T): T {
    return withOpenDir(this.dir, this.followSymlinks, fallback, fn);
  }

  /** Read every persisted setting from one pinned handle. Unsafe files read as absent. */
  read(): ProxySettings {
    const defaults: ProxySettings = {
      port: null,
      tls: false,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
    };
    return this.withOpenRead(defaults, (handle) => ({
      port: parsePortText(readSettingText(handle, PORT_FILE)),
      tls: handle.hasRegularFile(TLS_FILE),
      customCert: handle.hasRegularFile(CUSTOM_CERT_FILE),
      unprivileged: handle.hasRegularFile(UNPRIVILEGED_FILE),
      lanIp: readSettingText(handle, LAN_FILE),
      tlds: readTldsFrom(handle),
    }));
  }

  publishListener(pid: number, port: number, startTime: string | null): void {
    withEnsuredStateDir(this.dir, (handle) => {
      writeStartTime(handle, startTime);
      handle.writeAtomicFile(PID_FILE, String(pid));
      handle.writeAtomicFile(PORT_FILE, String(port));
    });
  }

  /** Persist what a freshly started proxy is serving. */
  publish(settings: {
    tls: boolean;
    customCert: boolean;
    unprivileged: boolean;
    lanIp: string | null;
    tlds: readonly string[];
  }): void {
    withEnsuredStateDir(this.dir, (handle) => {
      setMarker(handle, TLS_FILE, settings.tls);
      setMarker(handle, CUSTOM_CERT_FILE, settings.tls && settings.customCert);
      writeTlds(handle, settings.tlds);
      writeLanIp(handle, settings.lanIp);
      setMarker(handle, UNPRIVILEGED_FILE, settings.unprivileged);
    });
  }

  /** Record the last known LAN IP, or clear the LAN marker with null. */
  setLanIp(ip: string | null): void {
    withEnsuredStateDir(this.dir, (handle) => writeLanIp(handle, ip));
  }

  /** Clear the runtime markers a stopped proxy leaves behind, keeping the TLS marker an unprivileged proxy needs to stay HTTPS. */
  reset(): void {
    withOpenDir<void>(this.dir, this.followSymlinks, undefined, (handle) => {
      handle.removeFile(START_FILE);
      handle.removeFile(START_TEMP_FILE);
      if (!handle.hasRegularFile(UNPRIVILEGED_FILE)) setMarker(handle, TLS_FILE, false);
      setMarker(handle, CUSTOM_CERT_FILE, false);
      writeTlds(handle, [DEFAULT_TLD]);
      writeLanIp(handle, null);
    });
  }

  /**
   * Remove a state file only while its trimmed contents equal `expected`. Returns true when the
   * file is missing or removed, and false when it differs or the directory cannot be trusted.
   */
  removeFileIfMatches(name: string, expected: string): boolean {
    return withOpenDir(this.dir, this.followSymlinks, isMissingDir(this.dir), (handle) => {
      const content = handle.readFile(name, { maxBytes: MAX_STATE_FILE_BYTES });
      if (content === null) return true;
      if (content.toString("utf-8").trim() !== expected) return false;
      handle.removeFile(name);
      return true;
    });
  }

  /** Remove the named files through one pinned handle. Does nothing when the directory is untrusted or missing. */
  removeFiles(...names: string[]): void {
    withOpenDir<void>(this.dir, this.followSymlinks, undefined, (handle) => {
      for (const name of names) handle.removeFile(name);
    });
  }

  readPort(): number | null {
    return this.withOpenRead(null, (handle) => parsePortText(readSettingText(handle, PORT_FILE)));
  }

  readTls(): boolean {
    return this.withOpenRead(false, (handle) => handle.hasRegularFile(TLS_FILE));
  }

  readCustomCert(): boolean {
    return this.withOpenRead(false, (handle) => handle.hasRegularFile(CUSTOM_CERT_FILE));
  }

  readUnprivileged(): boolean {
    return this.withOpenRead(false, (handle) => handle.hasRegularFile(UNPRIVILEGED_FILE));
  }

  readLanIp(): string | null {
    return this.withOpenRead(null, (handle) => readSettingText(handle, LAN_FILE));
  }

  readTlds(): string[] {
    return this.withOpenRead([DEFAULT_TLD], (handle) => readTldsFrom(handle));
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
