import * as path from "node:path";
import { HOSTS_SYNC_AUTH_FILE, HOSTS_SYNC_AUTH_TEMP_FILE } from "./hosts-sync-auth.js";
import { openTrustedStateDir, withEnsuredStateDir, type TrustedStateDir } from "./state-dir.js";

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
  private readonly followSymlinks: boolean;

  constructor(dir: string, options?: { followSymlinks?: boolean }) {
    this.dir = dir;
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

  /** Read the persisted settings from one pinned handle, falling back to defaults for absent files. */
  read(): ProxySettings {
    const defaults: ProxySettings = {
      port: null,
      tls: false,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
    };
    return this.withOpen(defaults, (handle) => ({
      port: parsePort(readText(handle, PORT_FILE)),
      tls: handle.hasRegularFile(TLS_FILE),
      customCert: handle.hasRegularFile(CUSTOM_CERT_FILE),
      unprivileged: handle.hasRegularFile(UNPRIVILEGED_FILE),
      lanIp: readText(handle, LAN_FILE),
      tlds: readTldsFrom(handle),
    }));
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
    lanIp: string | null;
    tlds: readonly string[];
  }): void {
    withEnsuredStateDir(this.dir, (handle) => {
      setMarker(handle, TLS_FILE, settings.tls);
      setMarker(handle, CUSTOM_CERT_FILE, settings.tls && settings.customCert);
      writeTldsTo(handle, settings.tlds);
      if (settings.lanIp) handle.writeAtomicFile(LAN_FILE, settings.lanIp);
      else removeBestEffort(handle, LAN_FILE);
      setMarker(handle, UNPRIVILEGED_FILE, settings.unprivileged);
    });
  }

  /** Record the last known LAN IP, or clear the LAN marker with null. */
  setLanIp(ip: string | null): void {
    withEnsuredStateDir(this.dir, (handle) => {
      if (ip) handle.writeAtomicFile(LAN_FILE, ip);
      else removeBestEffort(handle, LAN_FILE);
    });
  }

  /** Clear the runtime markers a stopped proxy leaves behind, keeping the TLS marker an unprivileged proxy needs to stay HTTPS. */
  reset(): void {
    this.withOpen<void>(undefined, (handle) => {
      removeBestEffort(handle, START_FILE);
      removeBestEffort(handle, START_TEMP_FILE);
      if (!handle.hasRegularFile(UNPRIVILEGED_FILE)) removeBestEffort(handle, TLS_FILE);
      removeBestEffort(handle, CUSTOM_CERT_FILE);
      writeTldsTo(handle, [DEFAULT_TLD]);
      removeBestEffort(handle, LAN_FILE);
    });
  }

  readPort(): number | null {
    return this.withOpen(null, (handle) => parsePort(readText(handle, PORT_FILE)));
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
