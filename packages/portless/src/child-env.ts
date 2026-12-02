import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openTrustedStateDir, type TrustedStateDir } from "./state-dir.js";
import { PROCESS_TUNNEL_OUTPUT_ENV_VARS } from "./tunnel.js";

export const DEFAULT_PORT_VAR = "PORT";
export const DEFAULT_HOST_VAR = "HOST";
export const PEER_URL_ENV_PREFIX = "PORTLESS_URL_";
export const CA_BUNDLE_PREFIX = "ca-bundle-";

export interface EnvVarNaming {
  portVar: string;
  hostVar: string;
}

export interface EnvVarOverrides {
  portVar?: string;
  hostVar?: string;
}

export interface PeerApp {
  baseName: string;
  url: string;
}

export type ChildEnvMap = Record<string, string>;

export interface ChildEnvEntry {
  port?: number;
  host?: string;
  url?: string;
  tlds?: readonly string[];
  childPrefix?: string;
  lan?: boolean;
  shareEnv?: Readonly<Record<string, string>>;
  namedUrls?: Readonly<Record<string, string>>;
}

export interface ChildEnvOptions {
  peers?: readonly PeerApp[];
  naming?: EnvVarNaming;
  shareUrl?: string;
  shareUrls?: readonly string[];
  viteMultiHost?: boolean;
  caPath?: string;
  parentEnv?: NodeJS.ProcessEnv;
  onWarning?: (message: string) => void;
}

export interface ChildEnvResult {
  env: ChildEnvMap;
  display: string;
}

export class ChildEnvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChildEnvError";
  }
}

export function isValidEnvVarName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

const RESERVED_ENV_VAR_NAMES = new Set([
  "PORTLESS_URL",
  "PORTLESS_PREFIX",
  "PORTLESS_LAN",
  "PORTLESS_TAILSCALE_URL",
  ...PROCESS_TUNNEL_OUTPUT_ENV_VARS,
  "__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS",
  "NODE_EXTRA_CA_CERTS",
]);

export function isReservedEnvVarName(name: string): boolean {
  return RESERVED_ENV_VAR_NAMES.has(name) || name.startsWith(PEER_URL_ENV_PREFIX);
}

export function resolveEnvVarNaming(
  overrides?: EnvVarOverrides,
  config?: EnvVarOverrides,
  parentEnv: NodeJS.ProcessEnv = process.env
): EnvVarNaming {
  function resolve(
    override: string | undefined,
    envValue: string | undefined,
    configValue: string | undefined,
    envName: string,
    fallback: string
  ): string {
    const source = override !== undefined ? "override" : envValue ? envName : "config";
    const value = override ?? (envValue || undefined) ?? configValue ?? fallback;
    if (!isValidEnvVarName(value)) {
      throw new ChildEnvError(
        `Invalid environment variable name "${value}" from ${source}. Names must start with a letter or underscore and contain only letters, digits, and underscores.`
      );
    }
    if (isReservedEnvVarName(value)) {
      throw new ChildEnvError(`Environment variable name "${value}" is reserved by portless.`);
    }
    return value;
  }

  const portVar = resolve(
    overrides?.portVar,
    parentEnv.PORTLESS_PORT_VAR,
    config?.portVar,
    "PORTLESS_PORT_VAR",
    DEFAULT_PORT_VAR
  );
  const hostVar = resolve(
    overrides?.hostVar,
    parentEnv.PORTLESS_HOST_VAR,
    config?.hostVar,
    "PORTLESS_HOST_VAR",
    DEFAULT_HOST_VAR
  );
  if (portVar === hostVar) {
    throw new ChildEnvError(
      `Port and host environment variables cannot use the same name ("${portVar}").`
    );
  }
  return { portVar, hostVar };
}

export interface ViteAllowedHostsOptions {
  includeTldsWithShares?: boolean;
  allowMultipleHosts?: boolean;
}

function readVitePackageVersion(packageJsonPath: string): string | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(packageJsonPath, "utf-8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed && typeof parsed === "object" && "version" in parsed) {
    const version: unknown = (parsed as { version?: unknown }).version;
    if (typeof version === "string") return version;
  }
  return undefined;
}

/** Read the installed Vite version, searching `node_modules/vite` upward from `cwd`. */
export function readInstalledViteVersion(cwd: string): string | undefined {
  let dir = path.resolve(cwd);
  for (;;) {
    const version = readVitePackageVersion(path.join(dir, "node_modules", "vite", "package.json"));
    if (version !== undefined) return version;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Whether Vite reads more than one allowed host from its env var, or undefined if unknown. */
export function supportsMultipleViteAllowedHosts(version: string | undefined): boolean | undefined {
  const match = /^(\d+)\.(\d+)/.exec(version?.trim() ?? "");
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 8 || (major === 8 && minor >= 1);
}

function shareHostnames(shares: readonly string[]): string[] {
  const hosts: string[] = [];
  for (const share of shares) {
    let hostname: string;
    try {
      hostname = new URL(share).hostname;
    } catch {
      continue;
    }
    if (!hostname) continue;
    if (!hosts.includes(hostname)) hosts.push(hostname);
  }
  return hosts;
}

/**
 * Build the value for `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS` from TLDs and share URLs,
 * keeping every share host when the installed Vite supports multiple hosts.
 */
export function formatViteAllowedHosts(
  tlds: readonly string[],
  shareUrl?: string | readonly string[],
  options: ViteAllowedHostsOptions = {}
): string {
  let shares: readonly string[] = [];
  if (typeof shareUrl === "string") {
    shares = [shareUrl];
  } else if (shareUrl !== undefined) {
    shares = shareUrl;
  }
  const shareHosts = shareHostnames(shares);
  if (shareHosts.length === 0) return tlds.map((t) => `.${t}`).join(",");
  if (options.allowMultipleHosts === false) return shareHosts[0];
  const hosts: string[] = [];
  if (options.includeTldsWithShares) {
    for (const tld of tlds) {
      const entry = `.${tld}`;
      if (tld !== "localhost" && !hosts.includes(entry)) hosts.push(entry);
    }
  }
  for (const host of shareHosts) {
    if (!hosts.includes(host)) hosts.push(host);
  }
  return hosts.join(",");
}

export function peerUrlEnvName(baseName: string): string {
  return PEER_URL_ENV_PREFIX + baseName.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

export function buildPeerUrlEnv(
  peers: readonly PeerApp[],
  onWarning?: (message: string) => void
): ChildEnvMap {
  const env: ChildEnvMap = {};
  const owners = new Map<string, PeerApp>();
  for (const peer of peers) {
    if (!/[a-z0-9]/i.test(peer.baseName)) continue;
    const name = peerUrlEnvName(peer.baseName);
    const owner = owners.get(name);
    if (owner !== undefined) {
      if (owner.baseName !== peer.baseName || owner.url !== peer.url) {
        onWarning?.(
          `Environment variable ${name} is already used by "${owner.baseName}" (${owner.url}); skipping "${peer.baseName}" (${peer.url}).`
        );
      }
      continue;
    }
    owners.set(name, peer);
    env[name] = peer.url;
  }
  return env;
}

function writeBundleInHandle(
  handle: TrustedStateDir,
  filename: string,
  combined: string,
  mode: number
): void {
  try {
    if (handle.readFile(filename)?.toString("utf-8") === combined) return;
  } catch {
    void 0;
  }
  handle.writeAtomicFile(filename, combined, mode);
}

function writeFallbackCaBundle(filename: string, combined: string): string | undefined {
  try {
    const uid = process.getuid?.();
    const dir = path.resolve(os.tmpdir(), `portless-ca-${uid ?? "user"}`);
    fs.mkdirSync(dir, { mode: 0o700, recursive: true });
    const opened = openTrustedStateDir(dir, { followSymlinks: false });
    if (opened.status !== "ok") return undefined;
    try {
      const stat = fs.statSync(opened.handle.basePath);
      if ((uid !== undefined && stat.uid !== uid) || (stat.mode & 0o077) !== 0) return undefined;
      writeBundleInHandle(opened.handle, filename, combined, 0o600);
      return path.join(dir, filename);
    } finally {
      opened.handle.close();
    }
  } catch {
    return undefined;
  }
}

export function resolveExtraCaCerts(
  caPath: string | undefined,
  parentEnv: NodeJS.ProcessEnv = process.env
): string | undefined {
  if (!caPath) return undefined;
  const absCaPath = path.resolve(caPath);
  const caDir = path.dirname(absCaPath);
  const opened = openTrustedStateDir(caDir);
  if (opened.status !== "ok") return undefined;
  try {
    let raw: Buffer | null;
    try {
      raw = opened.handle.readFile(path.basename(absCaPath));
    } catch {
      return undefined;
    }
    const portlessPem = raw?.toString("utf-8") ?? null;
    if (portlessPem === null || !portlessPem.trim()) return undefined;
    const existing = parentEnv.NODE_EXTRA_CA_CERTS?.trim();
    if (!existing) return absCaPath;
    const absExisting = path.resolve(existing);
    if (absExisting === absCaPath) return absCaPath;
    let existingPem: string;
    try {
      existingPem = fs.readFileSync(absExisting, "utf-8");
    } catch {
      return absCaPath;
    }
    if (existingPem.includes(portlessPem.trim())) return absExisting;
    let combined = `${existingPem.trimEnd()}\n${portlessPem.trimStart()}`;
    if (!combined.endsWith("\n")) combined += "\n";
    const hash = crypto.createHash("sha256").update(combined).digest("hex").slice(0, 16);
    const filename = `${CA_BUNDLE_PREFIX}${hash}.pem`;
    try {
      writeBundleInHandle(opened.handle, filename, combined, 0o644);
      return path.join(caDir, filename);
    } catch {
      return writeFallbackCaBundle(filename, combined) ?? absCaPath;
    }
  } finally {
    opened.handle.close();
  }
}

function setEnv(env: ChildEnvMap, key: string, value: string): void {
  Object.defineProperty(env, key, { value, writable: true, enumerable: true, configurable: true });
}

export function childEnv(entry: ChildEnvEntry, options: ChildEnvOptions = {}): ChildEnvResult {
  const naming = options.naming ?? { portVar: DEFAULT_PORT_VAR, hostVar: DEFAULT_HOST_VAR };
  const env: ChildEnvMap = {};
  if (options.peers?.length) Object.assign(env, buildPeerUrlEnv(options.peers, options.onWarning));
  if (entry.namedUrls) {
    for (const [key, value] of Object.entries(entry.namedUrls)) setEnv(env, key, value);
  }
  if (entry.childPrefix !== undefined) env.PORTLESS_PREFIX = entry.childPrefix;
  if (entry.port !== undefined) setEnv(env, naming.portVar, String(entry.port));
  if (entry.host !== undefined) setEnv(env, naming.hostVar, entry.host);
  if (entry.url !== undefined) env.PORTLESS_URL = entry.url;
  if (entry.tlds && entry.tlds.length > 0) {
    let rawShareUrls: readonly string[] = [];
    if (options.shareUrls !== undefined) {
      rawShareUrls = options.shareUrls;
    } else if (options.shareUrl !== undefined) {
      rawShareUrls = [options.shareUrl];
    } else if (entry.shareEnv?.PORTLESS_TAILSCALE_URL) {
      rawShareUrls = [entry.shareEnv.PORTLESS_TAILSCALE_URL];
    }
    const shareHosts = shareHostnames(rawShareUrls);
    if (options.viteMultiHost === false && shareHosts.length > 1) {
      const extraHosts = shareHosts.slice(1).join(", ");
      options.onWarning?.(
        `Vite < 8.1 reads only one host from __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS; ${extraHosts} may return 403 unless added to server.allowedHosts or Vite is upgraded to 8.1+.`
      );
    }
    env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS = formatViteAllowedHosts(entry.tlds, rawShareUrls, {
      allowMultipleHosts: options.viteMultiHost !== false,
      includeTldsWithShares: options.viteMultiHost === true,
    });
  }
  if (entry.lan) env.PORTLESS_LAN = "1";
  if (entry.shareEnv) Object.assign(env, entry.shareEnv);
  if (options.caPath) {
    const resolvedCa = resolveExtraCaCerts(options.caPath, options.parentEnv);
    if (resolvedCa) env.NODE_EXTRA_CA_CERTS = resolvedCa;
  }
  const parts: string[] = [];
  if (entry.port !== undefined) parts.push(`${naming.portVar}=${entry.port}`);
  if (entry.host !== undefined) parts.push(`${naming.hostVar}=${entry.host}`);
  if (entry.url !== undefined) parts.push(`PORTLESS_URL=${entry.url}`);
  if (env.NODE_EXTRA_CA_CERTS) parts.push(`NODE_EXTRA_CA_CERTS="${env.NODE_EXTRA_CA_CERTS}"`);
  return { env, display: parts.join(" ") };
}

export function formatShellExports(env: Readonly<Record<string, string>>): string {
  const lines = Object.entries(env).map(
    ([key, value]) => `export ${key}='${value.replace(/'/g, "'\\''")}'`
  );
  return lines.length ? `${lines.join("\n")}\n` : "";
}
