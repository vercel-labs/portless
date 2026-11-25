import {
  DEFAULT_HTTP_REDIRECT_PORT,
  DEFAULT_TLD,
  matchedTld,
  normalizeTlds,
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
  /** Idle-exit linger in seconds when asked for explicitly; 0 turns it off. */
  idleExit?: number;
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
  elevation: ProxyElevationPolicy;
  /** Seconds without apps before the proxy stops itself; 0 is off. */
  idleExit: number;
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

  const hasCustomCert = Boolean(request.customCertPath && request.customKeyPath);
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
  if (hasCustomCert) {
    tls = true;
  } else if (request.tls !== undefined) {
    tls = request.tls;
  } else if (unprivileged) {
    tls = request.unprivileged !== undefined ? false : persisted.tls;
  } else {
    tls = recoverCrashedState ? persisted.tls : true;
  }

  const customCertPath = tls && hasCustomCert ? (request.customCertPath ?? null) : null;
  const customKeyPath = tls && hasCustomCert ? (request.customKeyPath ?? null) : null;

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
    persisted.port !== null &&
    persisted.port !== protocolPort &&
    persisted.port !== persistedProtocolPort
  ) {
    port = persisted.port;
  } else {
    port = protocolPort;
  }

  const elevation: ProxyElevationPolicy = unprivileged ? "never" : "allow";
  const peers: ProxyPeerPolicy = lanMode || bindAll ? "any" : "loopback";
  const announceMdns = lanMode && mdnsSupported;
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
  } else if (
    recoverCrashedState &&
    persisted.tls &&
    persisted.port !== DEFAULT_HTTP_REDIRECT_PORT
  ) {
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
    elevation,
    idleExit: request.idleExit ?? persisted.idleExit,
  };
}

/** Whether a wildcard bind must reject non-loopback peers itself. */
export function needsLoopbackPeerGuard(mode: Pick<ResolvedProxyMode, "bind" | "peers">): boolean {
  return mode.bind === "wildcard" && mode.peers === "loopback";
}

/** Whether a hostname is under the mDNS-announced `.local` suffix. */
export function isMdnsAnnouncedHostname(hostname: string, tlds: readonly string[]): boolean {
  return matchedTld(hostname, tlds) === "local";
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
