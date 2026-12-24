import {
  DEFAULT_HTTP_REDIRECT_PORT,
  DEFAULT_IDLE_EXIT_SECONDS,
  DEFAULT_TLD,
  MAX_IDLE_EXIT_SECONDS,
  matchedTld,
  normalizeTlds,
  parseIdleExitSeconds,
  parseTldList,
  primaryTld,
  type ProxyBindMode,
  type ProxySettings,
} from "./proxy-state.js";
import { parsePort } from "./utils.js";

export type { ProxyBindMode } from "./proxy-state.js";

/** Standard HTTP port used when the proxy runs without TLS. */
export const DEFAULT_HTTP_PORT = 80;

/** Standard HTTPS port used when the proxy runs with TLS. */
export const DEFAULT_HTTPS_PORT = 443;

/** Which peers the proxy serves: loopback only, or any peer. */
export type ProxyPeerPolicy = "loopback" | "any";

/** Whether starting the proxy may ask for elevation. */
export type ProxyElevationPolicy = "allow" | "never";

/** One address the proxy listens on. */
export type ProxyBindTarget = {
  host: string;
  ipv6Only?: boolean;
};

/** IPv4 listener address used when the proxy is only accessible from this machine. */
export const IPV4_LOOPBACK_PROXY_HOST = "127.0.0.1";

/** IPv6 listener address used when the proxy is only accessible from this machine. */
export const IPV6_LOOPBACK_PROXY_HOST = "::1";

/** IPv4 listener address used when the proxy listens on every interface. */
export const IPV4_LAN_PROXY_HOST = "0.0.0.0";

/** IPv6 listener address used when the proxy listens on every interface. */
export const IPV6_LAN_PROXY_HOST = "::";

/** Listener targets for a proxy reachable only from this machine. */
export const LOOPBACK_BIND_TARGETS: readonly ProxyBindTarget[] = [
  { host: IPV4_LOOPBACK_PROXY_HOST },
  { host: IPV6_LOOPBACK_PROXY_HOST, ipv6Only: true },
];

/** Listener targets for a proxy reachable from every interface. */
const WILDCARD_BIND_TARGETS: readonly ProxyBindTarget[] = [
  { host: IPV4_LAN_PROXY_HOST },
  { host: IPV6_LAN_PROXY_HOST, ipv6Only: true },
];

/** Return fresh listener targets for the given bind mode. */
export function getProxyBindTargets(bind: ProxyBindMode): ProxyBindTarget[] {
  const targets = bind === "wildcard" ? WILDCARD_BIND_TARGETS : LOOPBACK_BIND_TARGETS;
  return targets.map((target) => ({ ...target }));
}

/** Parsed start intent, from flags, env vars, or a config file. */
export interface ProxyStartRequest {
  port?: number;
  tls?: boolean;
  customCertPath?: string | null;
  customKeyPath?: string | null;
  lanMode?: boolean;
  lanIp?: string | null;
  tlds?: string[];
  useWildcard?: boolean;
  unprivileged?: boolean;
  bindAll?: boolean;
  httpRedirect?: null | number | "default";
  idleExit?: boolean;
  idleExitAfter?: number;
}

/** Host facts that resolveProxyMode cannot discover on its own. */
export interface ResolveProxyModeOptions {
  recoverCrashedState?: boolean;
  canBindLoopback?: boolean;
  mdnsSupported?: boolean;
}

/** The single decided proxy mode that every start and inspect path uses. */
export interface ResolvedProxyMode {
  port: number;
  tls: boolean;
  customCertPath: string | null;
  customKeyPath: string | null;
  tlds: string[];
  tld: string;
  lanMode: boolean;
  lanIp: string | null;
  lanIpExplicit: boolean;
  useWildcard: boolean;
  unprivileged: boolean;
  bindAll: boolean;
  bind: ProxyBindMode;
  peers: ProxyPeerPolicy;
  announceMdns: boolean;
  httpRedirectPort: number | null;
  idleExit: number;
  elevation: ProxyElevationPolicy;
}

function readPortEnv(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const port = parsePort(raw);
  if (port === null) {
    throw new Error(`Invalid ${name} "${raw}": expected an integer from 1 to 65535.`);
  }
  return port;
}

function readFlagEnv(env: NodeJS.ProcessEnv, name: string): boolean | undefined {
  const raw = env[name];
  if (raw === undefined) return undefined;
  return raw === "1" || raw === "true";
}

function readTlsEnv(env: NodeJS.ProcessEnv): boolean | undefined {
  const raw = env.PORTLESS_HTTPS;
  if (raw === undefined) return undefined;
  if (raw === "0" || raw === "false") return false;
  if (raw === "1" || raw === "true") return true;
  return raw.trim() ? true : undefined;
}

/** Parse the PORTLESS_* variables into a start request without touching the environment. */
export function parseProxyEnvRequest(env: NodeJS.ProcessEnv = process.env): ProxyStartRequest {
  const request: ProxyStartRequest = {};

  const port = readPortEnv(env, "PORTLESS_PORT");
  if (port !== undefined) request.port = port;

  const tls = readTlsEnv(env);
  if (tls !== undefined) request.tls = tls;

  const lanMode = readFlagEnv(env, "PORTLESS_LAN");
  if (lanMode !== undefined) request.lanMode = lanMode;

  const lanIp = env.PORTLESS_LAN_IP?.trim();
  if (lanIp) {
    request.lanIp = lanIp;
    request.lanMode = true;
  }

  const tldValue = env.PORTLESS_TLD?.trim();
  if (tldValue) request.tlds = normalizeTlds(parseTldList(tldValue, "PORTLESS_TLD"));

  const useWildcard = readFlagEnv(env, "PORTLESS_WILDCARD");
  if (useWildcard !== undefined) request.useWildcard = useWildcard;

  const unprivileged = readFlagEnv(env, "PORTLESS_UNPRIVILEGED");
  if (unprivileged !== undefined) request.unprivileged = unprivileged;

  const bindAll = readFlagEnv(env, "PORTLESS_BIND_ALL");
  if (bindAll !== undefined) request.bindAll = bindAll;

  const httpRedirect = env.PORTLESS_HTTP_REDIRECT?.trim();
  const redirectPortRaw = env.PORTLESS_REDIRECT_PORT?.trim();
  if (httpRedirect === "0" || httpRedirect === "false") {
    if (redirectPortRaw) {
      throw new Error("PORTLESS_HTTP_REDIRECT=0 cannot be combined with PORTLESS_REDIRECT_PORT.");
    }
    request.httpRedirect = null;
  } else if (redirectPortRaw) {
    const redirectPort = parsePort(redirectPortRaw);
    if (redirectPort === null) {
      throw new Error(
        `Invalid PORTLESS_REDIRECT_PORT "${redirectPortRaw}": expected an integer from 1 to 65535.`
      );
    }
    request.httpRedirect = redirectPort;
  } else if (httpRedirect === "1" || httpRedirect === "true") {
    request.httpRedirect = "default";
  }

  const idleExit = readFlagEnv(env, "PORTLESS_IDLE_EXIT");
  if (idleExit !== undefined) request.idleExit = idleExit;

  const idleExitAfterRaw = env.PORTLESS_IDLE_EXIT_AFTER?.trim();
  if (idleExitAfterRaw && idleExit !== false) {
    const idleExitAfter = parseIdleExitSeconds(idleExitAfterRaw);
    if (idleExitAfter === null) {
      throw new Error(
        `Invalid PORTLESS_IDLE_EXIT_AFTER "${idleExitAfterRaw}". Use a whole number of seconds from 1 to ${MAX_IDLE_EXIT_SECONDS}.`
      );
    }
    request.idleExitAfter = idleExitAfter;
  }

  return request;
}

/** Decide the full proxy mode from a start request and the persisted state. */
export function resolveProxyMode(
  request: ProxyStartRequest,
  persisted: ProxySettings,
  options: ResolveProxyModeOptions = {}
): ResolvedProxyMode {
  const recoverCrashedState = options.recoverCrashedState ?? false;
  const canBindLoopback = options.canBindLoopback ?? true;
  const mdnsSupported = options.mdnsSupported ?? true;

  const savedPort = persisted.port ?? persisted.idlePort;
  const persistedCert =
    recoverCrashedState && persisted.customCertPath && persisted.customKeyPath
      ? { cert: persisted.customCertPath, key: persisted.customKeyPath }
      : null;
  const hasRequestedCert = Boolean(request.customCertPath && request.customKeyPath);
  const lanIpExplicit = Boolean(request.lanIp);
  let lanMode: boolean;
  if (lanIpExplicit) {
    lanMode = true;
  } else if (request.lanMode !== undefined) {
    lanMode = request.lanMode;
  } else {
    lanMode = persisted.lanIp !== null;
  }
  const lanIp = lanMode && lanIpExplicit ? (request.lanIp ?? null) : null;
  const unprivileged = request.unprivileged ?? persisted.unprivileged;
  const bindAll = request.bindAll ?? persisted.bindAll;
  const useWildcard = request.useWildcard ?? false;

  let tls: boolean;
  if (hasRequestedCert) {
    tls = true;
  } else if (request.tls !== undefined) {
    tls = request.tls;
  } else if (unprivileged) {
    tls = request.unprivileged !== undefined ? false : persisted.tls;
  } else {
    tls = recoverCrashedState ? persisted.tls : true;
  }

  let customCertPath: string | null = null;
  let customKeyPath: string | null = null;
  if (tls) {
    if (hasRequestedCert) {
      customCertPath = request.customCertPath ?? null;
      customKeyPath = request.customKeyPath ?? null;
    } else if (persistedCert) {
      customCertPath = persistedCert.cert;
      customKeyPath = persistedCert.key;
    }
  }

  let tlds: string[];
  if (lanMode) {
    if (request.tlds && request.tlds.length > 0) {
      tlds = normalizeTlds(
        request.tlds.includes("local") ? request.tlds : [...request.tlds, "local"]
      );
    } else if (recoverCrashedState && persisted.tlds.includes("local")) {
      tlds = normalizeTlds(persisted.tlds);
    } else {
      tlds = ["local"];
    }
  } else if (request.tlds && request.tlds.length > 0) {
    tlds = normalizeTlds(request.tlds);
  } else if (recoverCrashedState && !(request.lanMode === false && persisted.lanIp !== null)) {
    tlds = normalizeTlds(persisted.tlds);
  } else {
    tlds = [DEFAULT_TLD];
  }
  const tld = primaryTld(tlds);

  const protocolPort = tls ? DEFAULT_HTTPS_PORT : DEFAULT_HTTP_PORT;
  const persistedProtocolPort = persisted.tls ? DEFAULT_HTTPS_PORT : DEFAULT_HTTP_PORT;
  let port: number;
  if (request.port !== undefined) {
    port = request.port;
  } else if (
    recoverCrashedState &&
    savedPort !== null &&
    savedPort !== protocolPort &&
    savedPort !== persistedProtocolPort
  ) {
    port = savedPort;
  } else {
    port = protocolPort;
  }

  const elevation: ProxyElevationPolicy = unprivileged ? "never" : "allow";
  const peers: ProxyPeerPolicy = lanMode || bindAll ? "any" : "loopback";
  const announceMdns = lanMode && mdnsSupported;
  const idleExitEnabled = request.idleExit ?? persisted.idleExit > 0;
  if (!idleExitEnabled && request.idleExitAfter !== undefined) {
    throw new Error(
      "PORTLESS_IDLE_EXIT_AFTER or --idle-exit-after only applies with idle exit on. Add --idle-exit or set PORTLESS_IDLE_EXIT=1."
    );
  }
  const idleExit = idleExitEnabled
    ? (request.idleExitAfter ?? (persisted.idleExit || DEFAULT_IDLE_EXIT_SECONDS))
    : 0;
  let bind: ProxyBindMode;
  if (peers === "any") {
    bind = "wildcard";
  } else if (unprivileged && !canBindLoopback) {
    bind = "wildcard";
  } else {
    bind = "loopback";
  }

  let httpRedirectPort: number | null;
  if (!tls) {
    httpRedirectPort = null;
  } else if (request.httpRedirect === null) {
    httpRedirectPort = null;
  } else if (typeof request.httpRedirect === "number") {
    httpRedirectPort = request.httpRedirect === port ? null : request.httpRedirect;
  } else if (request.httpRedirect === "default") {
    httpRedirectPort = port === DEFAULT_HTTP_REDIRECT_PORT ? null : DEFAULT_HTTP_REDIRECT_PORT;
  } else if (recoverCrashedState && persisted.tls && savedPort !== DEFAULT_HTTP_REDIRECT_PORT) {
    httpRedirectPort = persisted.httpRedirectPort === port ? null : persisted.httpRedirectPort;
  } else {
    httpRedirectPort = port === DEFAULT_HTTP_REDIRECT_PORT ? null : DEFAULT_HTTP_REDIRECT_PORT;
  }

  return {
    port,
    tls,
    customCertPath,
    customKeyPath,
    tlds,
    tld,
    lanMode,
    lanIp,
    lanIpExplicit,
    useWildcard,
    unprivileged,
    bindAll,
    bind,
    peers,
    announceMdns,
    httpRedirectPort,
    idleExit,
    elevation,
  };
}

/** Whether a wildcard bind must reject non-loopback peers itself. */
export function needsLoopbackPeerGuard(mode: Pick<ResolvedProxyMode, "bind" | "peers">): boolean {
  return mode.bind === "wildcard" && mode.peers === "loopback";
}

/** Whether the proxy uses Portless's managed local CA instead of HTTP or a custom cert. */
export function usesManagedCa(
  settings: Pick<ProxySettings, "tls"> & {
    customCert?: boolean;
    customCertPath?: string | null;
    customKeyPath?: string | null;
  }
): boolean {
  if (!settings.tls) return false;
  return !(settings.customCert || Boolean(settings.customCertPath && settings.customKeyPath));
}

/** Whether auto-start should generate and trust the managed local CA. */
export function needsManagedCaTrust(
  settings: Pick<ProxySettings, "tls" | "unprivileged"> & {
    customCert?: boolean;
    customCertPath?: string | null;
    customKeyPath?: string | null;
  }
): boolean {
  return !settings.unprivileged && usesManagedCa(settings);
}

/** Sticky env overrides (`=0`) required for a fresh start to clear remembered sticky flags. */
export function stickyDisableEnv(
  desired: Pick<ResolvedProxyMode, "unprivileged" | "bindAll" | "idleExit">,
  previous?: Pick<ProxySettings, "unprivileged" | "bindAll" | "idleExit"> | null
): string[] {
  if (!previous) return [];
  const env: string[] = [];
  if (previous.unprivileged && !desired.unprivileged) env.push("PORTLESS_UNPRIVILEGED=0");
  if (previous.bindAll && !desired.bindAll) env.push("PORTLESS_BIND_ALL=0");
  if (previous.idleExit > 0 && desired.idleExit === 0) env.push("PORTLESS_IDLE_EXIT=0");
  return env;
}

/** Whether a hostname is under the mDNS-announced `.local` suffix. */
export function isMdnsAnnouncedHostname(hostname: string, tlds: readonly string[]): boolean {
  return matchedTld(hostname, tlds) === "local";
}

/** The TLDs PORTLESS_TLD asks for, or undefined when it is unset or invalid. */
export function requestedTldsFromEnv(): string[] | undefined {
  const raw = process.env.PORTLESS_TLD?.trim();
  if (!raw) return undefined;
  try {
    return parseTldList(raw, "PORTLESS_TLD");
  } catch {
    return undefined;
  }
}

/** Lead with the requested TLDs that the proxy serves, then append the rest in proxy order. */
export function selectAppTlds(
  proxyTlds: readonly string[],
  requestedTlds?: readonly string[]
): string[] {
  if (!requestedTlds || requestedTlds.length === 0) return [...proxyTlds];
  const known = new Set(proxyTlds);
  const selected: string[] = [];
  for (const tld of requestedTlds) {
    if (known.has(tld) && !selected.includes(tld)) selected.push(tld);
  }
  for (const tld of proxyTlds) {
    if (!selected.includes(tld)) selected.push(tld);
  }
  return selected;
}
