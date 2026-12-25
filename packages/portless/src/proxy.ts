import * as crypto from "node:crypto";
import * as http from "node:http";
import * as http2 from "node:http2";
import * as net from "node:net";
import type { ProxyPageContext, ProxyServerOptions, RouteInfo } from "./types.js";
import { UpstreamPool } from "./upstream-pool.js";
import { notifyLazyStart, LAZY_CAPABILITY_HEADER, LAZY_CAPABILITY_PATH } from "./lazy.js";
import { isLoopbackPeer, parsePort } from "./utils.js";
import { renderPage } from "./pages.js";
import { LEASE_ACK, LEASE_HEADER, LEASE_PATH } from "./idle-exit.js";
import {
  HOSTS_SYNC_AUTH_CHALLENGE_HEADER,
  HOSTS_SYNC_AUTH_HEADER,
  HOSTS_SYNC_AUTH_PROOF_HEADER,
  createHostsSyncProof,
  isValidHostsSyncToken,
} from "./hosts-sync-auth.js";

/** Response header used to identify a portless proxy (for health checks). */
export const PORTLESS_HEADER = "X-Portless";

/**
 * Response header naming what a running proxy understands, so the CLI can spot
 * a proxy started by an older portless instead of serving 502s. A proxy from
 * before this header sends no value, which means no capabilities.
 */
export const PORTLESS_CAPABILITIES_HEADER = "X-Portless-Capabilities";

/** Route field this version dials instead of racing both loopback families. */
export const ROUTE_BIND_HOST_CAPABILITY = "route-bind-host";

const PORTLESS_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  [PORTLESS_HEADER]: "1",
  [PORTLESS_CAPABILITIES_HEADER]: ROUTE_BIND_HOST_CAPABILITY,
};

/**
 * RFC 6455 magic GUID: a compliant WebSocket backend answers an upgrade with
 * Sec-WebSocket-Accept = base64(sha1(Sec-WebSocket-Key + WS_GUID)).
 */
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-connection",
  "trailer",
  "upgrade",
] as const;
const PROTECTED_HEADERS = new Set(["content-length", "host"]);

function formatProxyError(error: Error): string {
  return error instanceof AggregateError
    ? [error.message, ...error.errors.map(String)].filter(Boolean).join("; ")
    : error.message;
}

function isTlsError(error: NodeJS.ErrnoException): boolean {
  return error.code?.startsWith("ERR_SSL_") === true || error.code?.startsWith("ERR_TLS_") === true;
}

const REPLAYABLE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

type HttpProtocol = "http1.0" | "http1.1" | "http2";

/** Determine the HTTP protocol version spoken by an incoming client request. */
function getClientProtocol(req: http.IncomingMessage, h2Stream: unknown): HttpProtocol {
  if (h2Stream || req.httpVersionMajor >= 2) return "http2";
  if (req.httpVersionMajor === 1 && req.httpVersionMinor >= 1) return "http1.1";
  return "http1.0";
}

/**
 * Strip HTTP hop-by-hop headers (RFC 9110 section 7.6.1), including Trailer
 * and any header names listed in Connection. Keeps transfer-encoding only on
 * HTTP/1.1 hops; HTTP/1.0 and HTTP/2 forbid it.
 */
function stripHopByHop(headers: http.OutgoingHttpHeaders, protocol: HttpProtocol): void {
  const keepTransferEncoding = protocol === "http1.1";
  const connection = headers.connection;
  if (connection !== undefined) {
    const values = Array.isArray(connection) ? connection : [String(connection)];
    for (const value of values) {
      for (const token of value.split(",")) {
        const name = token.trim().toLowerCase();
        if (
          name &&
          Object.hasOwn(headers, name) &&
          !PROTECTED_HEADERS.has(name) &&
          (name !== "transfer-encoding" || !keepTransferEncoding)
        ) {
          delete headers[name];
        }
      }
    }
  }
  for (const header of HOP_BY_HOP_HEADERS) {
    delete headers[header];
  }
  if (!keepTransferEncoding) {
    delete headers["transfer-encoding"];
  }
}

/**
 * Get the effective host value from a request.
 * HTTP/2 uses the :authority pseudo-header; HTTP/1.1 uses Host.
 */
function getRequestHost(req: http.IncomingMessage): string {
  // HTTP/2 :authority pseudo-header (available via compatibility API)
  const authority = req.headers[":authority"];
  if (typeof authority === "string" && authority) return authority;
  return req.headers.host || "";
}

function extractHostname(authority: string): string {
  if (authority.startsWith("[")) {
    const closeBracket = authority.indexOf("]");
    return closeBracket === -1 ? authority : authority.slice(0, closeBracket + 1);
  }
  return authority.split(":")[0];
}

/**
 * Detect whether a request arrived over an encrypted (TLS) connection.
 * Works for both native TLS sockets and HTTP/2 streams.
 */
function isEncrypted(req: http.IncomingMessage): boolean {
  return !!(req.socket as net.Socket & { encrypted?: boolean }).encrypted;
}

export const HOSTS_SYNC_PATH = "/.portless/hosts-sync";

function hasValidPort(authority: string, hostname: string): boolean {
  if (authority === hostname) return true;
  const port = authority.slice(hostname.length + 1);
  return parsePort(port) !== null;
}

function isLoopbackAuthority(authority: string): boolean {
  if (authority === "127.0.0.1" || authority === "[::1]") return true;
  if (authority.startsWith("127.0.0.1:")) return hasValidPort(authority, "127.0.0.1");
  if (authority.startsWith("[::1]:")) return hasValidPort(authority, "[::1]");
  return false;
}

function getSingleRawHeader(req: http.IncomingMessage, name: string): string | null {
  const values = req.rawHeaders.reduce<string[]>((matches, value, index) => {
    if (index % 2 === 0 && value.toLowerCase() === name) {
      matches.push(req.rawHeaders[index + 1] ?? "");
    }
    return matches;
  }, []);
  return values.length === 1 ? values[0] : null;
}

function isAuthorizedDaemonRequest(
  req: http.IncomingMessage,
  hostsSyncToken: string | undefined
): boolean {
  const suppliedToken = getSingleRawHeader(req, HOSTS_SYNC_AUTH_HEADER);
  return (
    req.headers.origin === undefined &&
    req.headers["sec-fetch-site"] === undefined &&
    suppliedToken !== null &&
    isValidHostsSyncToken(suppliedToken) &&
    typeof hostsSyncToken === "string" &&
    isValidHostsSyncToken(hostsSyncToken) &&
    crypto.timingSafeEqual(Buffer.from(suppliedToken), Buffer.from(hostsSyncToken))
  );
}

/** Message for a request that reached a lazy route before its app listens. */
const LAZY_STARTING_MESSAGE = "The app is starting on its first request. Retry in a moment.";

/** Plain-text body for a WebSocket handshake that reached a starting lazy app. */
const LAZY_STARTING_TEXT = `Service Unavailable: ${LAZY_STARTING_MESSAGE}\n`;

/** Raw HTTP/1.1 answer to a WebSocket upgrade that reached a starting lazy app. */
const LAZY_STARTING_UPGRADE_RESPONSE =
  "HTTP/1.1 503 Service Unavailable\r\n" +
  "Content-Type: text/plain\r\n" +
  "Retry-After: 1\r\n" +
  "Connection: close\r\n" +
  "\r\n" +
  LAZY_STARTING_TEXT;

/**
 * Whether a lazy route's command has not started yet. Its app port belongs to
 * no app of this route until the run hands it over, so the proxy must not
 * forward there.
 */
function isIdleLazyRoute(
  route: RouteInfo
): route is RouteInfo & { lazy: NonNullable<RouteInfo["lazy"]> } {
  return route.lazy?.controlPort !== undefined;
}

/**
 * Answer whether this proxy can wake lazy routes. It carries no state, so any
 * loopback client may ask, and it stays outside the route table.
 */
function handleLazyCapabilityRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
  if (!isLoopbackPeer(req.socket.remoteAddress)) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("Forbidden");
    return;
  }
  req.resume();
  res.writeHead(204, {
    [LAZY_CAPABILITY_HEADER]: "1",
    "Cache-Control": "no-store",
  });
  res.end();
}

function handleHostsSyncRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  onHostsSyncRequest: (() => "acted" | "disabled") | undefined,
  hostsSyncToken: string | undefined
): void {
  if (!isLoopbackPeer(req.socket.remoteAddress)) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("Forbidden");
    return;
  }
  if (!isAuthorizedDaemonRequest(req, hostsSyncToken)) {
    res.writeHead(401, { "Content-Type": "text/plain" });
    res.end("Unauthorized");
    return;
  }
  if (!onHostsSyncRequest) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
    return;
  }
  if (onHostsSyncRequest() === "disabled") {
    res.writeHead(409, { "Content-Type": "text/plain" });
    res.end("Hosts sync disabled");
    return;
  }
  res.writeHead(204);
  res.end();
}

function handleLeaseRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  onLeaseRequest: ProxyServerOptions["onLeaseRequest"],
  hostsSyncToken: string | undefined
): void {
  if (
    !isLoopbackPeer(req.socket.remoteAddress) ||
    getSingleRawHeader(req, LEASE_HEADER) !== "1" ||
    req.headers.origin !== undefined ||
    req.headers["sec-fetch-site"] !== undefined
  ) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("Forbidden");
    return;
  }
  if (!isAuthorizedDaemonRequest(req, hostsSyncToken)) {
    res.writeHead(401, { "Content-Type": "text/plain" });
    res.end("Unauthorized");
    return;
  }
  if (!onLeaseRequest) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
    return;
  }
  const result = onLeaseRequest({
    on: (event, listener) => res.on(event, listener),
    end: () => res.end(),
  });
  if (result === "full") {
    res.writeHead(429, { "Content-Type": "text/plain" });
    res.end("Too many leases");
    return;
  }
  if (result === "closing") {
    res.writeHead(503, { "Content-Type": "text/plain", Connection: "close" });
    res.end("Proxy is stopping");
    return;
  }
  res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
  res.write(LEASE_ACK);
}

/**
 * Build X-Forwarded-* headers for a proxied request.
 */
function buildForwardedHeaders(req: http.IncomingMessage, tls: boolean): Record<string, string> {
  const headers: Record<string, string> = {};
  const remoteAddress = req.socket.remoteAddress || "127.0.0.1";
  const proto = tls ? "https" : "http";
  const defaultPort = tls ? "443" : "80";
  const hostHeader = getRequestHost(req);

  headers["x-forwarded-for"] = req.headers["x-forwarded-for"]
    ? `${req.headers["x-forwarded-for"]}, ${remoteAddress}`
    : remoteAddress;
  headers["x-forwarded-proto"] = (req.headers["x-forwarded-proto"] as string) || proto;
  headers["x-forwarded-host"] = (req.headers["x-forwarded-host"] as string) || hostHeader;
  headers["x-forwarded-port"] =
    (req.headers["x-forwarded-port"] as string) || hostHeader.split(":")[1] || defaultPort;

  return headers;
}

/**
 * Request header tracking how many times a request has passed through a
 * portless proxy. Used to detect forwarding loops (e.g. a frontend dev
 * server proxying back through portless without rewriting the Host header).
 */
const PORTLESS_HOPS_HEADER = "x-portless-hops";

/**
 * Maximum number of times a request may pass through the portless proxy
 * before it is rejected as a loop. Two hops is normal when a frontend
 * proxies API calls to a separate portless-managed backend; five gives
 * comfortable headroom for multi-tier setups while catching loops quickly.
 */
const MAX_PROXY_HOPS = 5;

function buildUpstreamHeaders(
  req: http.IncomingMessage,
  route: RouteInfo,
  hops: number,
  stripHopByHopHeaders: boolean
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = { ...req.headers };
  for (const key of Object.keys(headers)) {
    if (key.startsWith(":")) delete headers[key];
  }
  if (stripHopByHopHeaders) {
    stripHopByHop(headers, "http1.1");
  } else {
    delete headers.trailer;
  }
  Object.assign(headers, buildForwardedHeaders(req, isEncrypted(req)), {
    [PORTLESS_HOPS_HEADER]: String(hops + 1),
    host: route.upstream?.host ?? headers.host ?? getRequestHost(req),
  });
  return headers;
}

function rewriteUpstreamLocation(
  headers: http.OutgoingHttpHeaders,
  route: RouteInfo,
  req: http.IncomingMessage
): void {
  const location = headers.location;
  const host = route.upstream?.host;
  if (typeof location !== "string" || !host) return;
  try {
    const url = new URL(location);
    const upstream = new URL(`${route.upstream?.tls ? "https" : "http"}://${host}`);
    if (url.origin !== upstream.origin || url.username || url.password) return;
    const client = new URL(`${isEncrypted(req) ? "https" : "http"}://${getRequestHost(req)}`);
    url.protocol = client.protocol;
    url.host = client.host;
    url.port = client.port;
    headers.location = url.toString();
  } catch {
    return;
  }
}

/** Authority (hostname, plus port when non-default) of a route's tailscaleUrl, or undefined if unset or invalid. */
function tailscaleAuthority(tailscaleUrl: string | undefined): string | undefined {
  if (!tailscaleUrl) return undefined;
  try {
    // `URL` lowercases the host and drops the default `:443`, so the value is
    // already in the normalized form findRoute compares against.
    return new URL(tailscaleUrl).host;
  } catch {
    return undefined;
  }
}

/**
 * Normalize a request authority for comparison: lowercase it (Host is
 * case-insensitive) and drop an explicit `:443`, the default HTTPS port that
 * `URL` strips from a route's stored tailscale authority. Without this a
 * mixed-case Host never matches, and an explicit `dev.ts.net:443` misses the
 * authority tier and falls through to the port-insensitive hostname tier,
 * resolving to the wrong app when several routes share a `.ts.net` hostname on
 * different ports.
 */
function normalizeAuthority(host: string): string {
  const lower = host.toLowerCase();
  if (!lower.startsWith("[") && lower.indexOf(":") !== lower.lastIndexOf(":")) return lower;
  const hostname = extractAuthorityHostname(lower);
  const port = lower.slice(hostname.length);
  return port === ":443" || port === ":80" ? hostname : lower;
}

function extractAuthorityHostname(authority: string): string {
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    return end === -1 ? authority : authority.slice(0, end + 1);
  }
  const idx = authority.lastIndexOf(":");
  return idx === -1 ? authority : authority.slice(0, idx);
}

function findMostSpecificParent<T extends { hostname: string }>(
  routes: T[],
  hostname: string
): T | undefined {
  let best: T | undefined;
  for (const r of routes) {
    if (
      hostname.endsWith("." + r.hostname.toLowerCase()) &&
      (!best || r.hostname.length > best.hostname.length)
    ) {
      best = r;
    }
  }
  return best;
}

/**
 * Find the route matching a request's host, which may include a port. Match
 * order: local hostname, tailscale authority (hostname and port), tailscale
 * hostname ignoring port, then wildcard subdomain. The authority tier
 * disambiguates apps sharing a `.ts.net` hostname on different ports; the
 * hostname tier keeps other-port requests resolving. The wildcard tier picks the
 * longest registered parent, so nested routes resolve regardless of storage
 * order. `strict` drops the wildcard.
 * All comparisons run against the normalized authority so they are
 * case-insensitive and treat an explicit `:443` as the default HTTPS port.
 */
function findRoute(routes: RouteInfo[], host: string, strict?: boolean): RouteInfo | undefined {
  const exactAuthority = host.toLowerCase();
  const authority = normalizeAuthority(host);
  const hostname = extractAuthorityHostname(authority);
  return (
    routes.find((r) => r.hostname.toLowerCase() === hostname) ||
    routes.find((r) => tailscaleAuthority(r.tailscaleUrl) === exactAuthority) ||
    routes.find((r) => tailscaleAuthority(r.tailscaleUrl) === authority) ||
    routes.find((r) => {
      const tsAuthority = tailscaleAuthority(r.tailscaleUrl);
      return tsAuthority !== undefined && extractAuthorityHostname(tsAuthority) === hostname;
    }) ||
    (strict ? undefined : findMostSpecificParent(routes, hostname))
  );
}

/**
 * Copy of a route that is safe to send to clients: public fields only, so page context and the
 * dashboard JSON never expose local checkout paths, the git branch, or internal route state.
 */
function toPublicRoute(route: RouteInfo): RouteInfo {
  return {
    hostname: route.hostname,
    port: route.port,
    ...(route.upstream !== undefined ? { upstream: route.upstream } : {}),
    ...(route.tailscaleUrl !== undefined ? { tailscaleUrl: route.tailscaleUrl } : {}),
    ...(route.registeredAt !== undefined ? { registeredAt: route.registeredAt } : {}),
    ...(route.pid !== undefined ? { pid: route.pid } : {}),
  };
}

/**
 * Send a portless-generated error as the HTML page when the client accepts text/html, otherwise as a small JSON body.
 * `renderHtml` is only called for HTML clients, so JSON clients never pay for building the page.
 */
function sendProxyError(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  error: string,
  upstream: string,
  context: ProxyPageContext,
  renderHtml: (context: ProxyPageContext) => string
): void {
  res.setHeader("Vary", "Accept");
  if ((req.headers.accept ?? "").toLowerCase().includes("text/html")) {
    res.writeHead(context.status, { "Content-Type": "text/html" });
    res.end(renderHtml(context));
    return;
  }
  res.writeHead(context.status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error, upstream, message: context.message ?? "" }));
}

/** Server type returned by createProxyServer (plain HTTP/1.1 or net.Server TLS wrapper). */
export type ProxyServer = http.Server | net.Server;

/**
 * Create an HTTP proxy server that routes requests based on the Host header.
 *
 * Uses Node's built-in http module for proxying (no external dependencies).
 * The `getRoutes` callback is invoked on every request so callers can provide
 * either a static list or a live-updating one.
 *
 * When `tls` is provided, creates an HTTP/2 secure server with HTTP/1.1
 * fallback (`allowHTTP1: true`). This enables HTTP/2 multiplexing for
 * browsers. WebSockets work over both protocol versions: HTTP/1.1 Upgrade
 * requests are forwarded as-is, and HTTP/2 extended CONNECT (RFC 8441) is
 * bridged to an HTTP/1.1 handshake against the backend.
 */
export function createProxyServer(options: ProxyServerOptions): ProxyServer {
  const {
    getRoutes,
    proxyPort,
    tld = "localhost",
    tlds = [tld],
    strict = true,
    loopbackOnly = false,
    onError = (msg: string) => console.error(msg),
    onHostsSyncRequest,
    hostsSyncToken,
    onLeaseRequest,
    tls,
    renderPage: customRenderPage,
  } = options;
  const normalizedTlds = [...new Set(tlds.length > 0 ? tlds : [tld])];
  const tldSuffixes = normalizedTlds.map((value) => `.${value.toLowerCase()}`);

  const renderProxyPage = (context: ProxyPageContext): string => {
    if (customRenderPage) {
      try {
        const rendered = customRenderPage({
          ...context,
          routes: context.routes.map((route) => ({
            ...route,
            ...(route.upstream ? { upstream: { ...route.upstream } } : {}),
          })),
          tlds: [...context.tlds],
        });
        if (typeof rendered === "string") return rendered;
      } catch (error) {
        onError(
          `Custom page renderer failed: ${error instanceof Error ? formatProxyError(error) : String(error)}`
        );
      }
    }
    return renderPage(context);
  };

  const pool = new UpstreamPool();

  const refusesPeer = (address: string | undefined) => loopbackOnly && !isLoopbackPeer(address);

  const handleRequest = (req: http.IncomingMessage, res: http.ServerResponse, isReplay = false) => {
    if (refusesPeer(req.socket.remoteAddress)) {
      res.writeHead(403, { "Content-Type": "text/plain", ...PORTLESS_RESPONSE_HEADERS });
      res.end("Forbidden");
      return;
    }
    const reqTls = isEncrypted(req);
    for (const [name, value] of Object.entries(PORTLESS_RESPONSE_HEADERS)) {
      res.setHeader(name, value);
    }
    const rawHost = getRequestHost(req);
    if (hostsSyncToken && isValidHostsSyncToken(hostsSyncToken)) {
      const challenge = getSingleRawHeader(req, HOSTS_SYNC_AUTH_CHALLENGE_HEADER);
      const proof =
        req.method === "HEAD" &&
        req.url === "/" &&
        isLoopbackPeer(req.socket.remoteAddress) &&
        isLoopbackAuthority(rawHost.toLowerCase()) &&
        req.headers.origin === undefined &&
        req.headers["sec-fetch-site"] === undefined &&
        challenge !== null
          ? createHostsSyncProof(hostsSyncToken, challenge)
          : null;
      if (proof) {
        res.setHeader(HOSTS_SYNC_AUTH_PROOF_HEADER, proof);
        res.setHeader("Cache-Control", "no-store");
      }
    }

    if (req.method === "POST" && isLoopbackAuthority(rawHost.toLowerCase())) {
      if (req.url === LAZY_CAPABILITY_PATH) {
        handleLazyCapabilityRequest(req, res);
        return;
      }
      if (req.url === HOSTS_SYNC_PATH) {
        handleHostsSyncRequest(req, res, onHostsSyncRequest, hostsSyncToken);
        return;
      }
      if (req.url === LEASE_PATH) {
        handleLeaseRequest(req, res, onLeaseRequest, hostsSyncToken);
        return;
      }
    }

    const routes = getRoutes();

    const host = extractHostname(rawHost);

    if (!host) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Missing Host header");
      return;
    }

    const pageContext = (
      extra: Pick<ProxyPageContext, "status" | "message" | "code" | "hops">
    ): ProxyPageContext => ({
      host,
      path: req.url || "/",
      routes: routes.map(toPublicRoute),
      proxyPort,
      tls: reqTls,
      tlds: normalizedTlds,
      ...extra,
    });

    const sendError = (
      error: string,
      upstream: string,
      extra: Pick<ProxyPageContext, "status" | "message" | "code" | "hops">
    ): void => {
      sendProxyError(req, res, error, upstream, pageContext(extra), renderProxyPage);
    };

    const hops = parseInt(req.headers[PORTLESS_HOPS_HEADER] as string, 10) || 0;
    if (hops >= MAX_PROXY_HOPS) {
      onError(
        `Loop detected for ${host}: request has passed through portless ${hops} times. ` +
          `This usually means a backend is proxying back through portless without rewriting ` +
          `the Host header. If you use Vite/webpack proxy, set changeOrigin: true.`
      );
      sendError("loop_detected", host, {
        status: 508,
        message: `Request passed through portless ${hops} times`,
        hops,
      });
      return;
    }

    const route = findRoute(routes, rawHost, strict);

    if (!route) {
      const lowerHost = host.toLowerCase();
      const nameHost = lowerHost.endsWith(".") ? lowerHost.slice(0, -1) : lowerHost;
      const isDashboardHost =
        nameHost === "portless.localhost" ||
        tldSuffixes.some((suffix) => nameHost === `portless${suffix}`);
      if (isDashboardHost) {
        const accept = (req.headers.accept ?? "").toLowerCase();
        res.setHeader("Vary", "Accept");
        if (accept.includes("application/json") && !accept.includes("text/html")) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              proxy: { port: proxyPort, tls: reqTls, tlds: normalizedTlds },
              routes: routes.map(toPublicRoute),
            })
          );
        } else {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(renderProxyPage(pageContext({ status: 200 })));
        }
        return;
      }
      const isPortlessName = tldSuffixes.some(
        (suffix) => nameHost === suffix.slice(1) || nameHost.endsWith(suffix)
      );
      const isIpAddress = net.isIPv4(host) || rawHost.startsWith("[");
      if (!isPortlessName && !isIpAddress) {
        sendError("misdirected_request", host, {
          status: 421,
          message: `DNS sent ${host} to this computer. This is not the real site.`,
        });
        return;
      }

      sendError("not_found", host, {
        status: 404,
        message: `No app registered for ${host}`,
      });
      return;
    }

    // An idle lazy route's command has not started, so nothing it owns listens
    // on the app port yet. Never forward there: wake the command and answer
    // that it is starting. The run retires the wake endpoint once it hands the
    // port to the command, and only then does traffic reach the backend.
    if (isIdleLazyRoute(route)) {
      notifyLazyStart(route.lazy);
      req.resume();
      res.setHeader("Retry-After", "1");
      sendError("starting", getRequestHost(req), {
        status: 503,
        message: LAZY_STARTING_MESSAGE,
      });
      return;
    }

    const proxyReqHeaders = buildUpstreamHeaders(req, route, hops, true);
    // HTTP/2 frames the body itself, so a stream can carry DATA with no
    // content-length. Node only adds chunked framing by default for methods
    // that usually have a body, so a GET, DELETE or OPTIONS body would reach
    // the backend unframed and be parsed as garbage after the request.
    const h2Stream = (req as unknown as http2.Http2ServerRequest).stream;
    if (h2Stream && !h2Stream.endAfterHeaders && proxyReqHeaders["content-length"] === undefined) {
      proxyReqHeaders["transfer-encoding"] = "chunked";
    }

    let cancelUpstream: (() => void) | undefined;

    pool.dispatch(
      route,
      {
        method: req.method,
        path: req.url,
        headers: proxyReqHeaders,
        freshConnection: isReplay || undefined,
        onReject: (reason) => {
          cancelUpstream?.();
          const requestHost = getRequestHost(req);
          if (reason === "request_timeout") {
            sendError("request_timeout", requestHost, {
              status: 408,
              message: "The request body timed out before completing.",
            });
            return;
          }
          if (reason === "gateway_timeout") {
            sendError("gateway_timeout", requestHost, {
              status: 504,
              message: "The target app took too long to respond.",
            });
            return;
          }
          const detail =
            reason === "queue_full"
              ? "Too many requests are queued for the target app. Try again shortly."
              : "The request waited too long in the proxy queue for the target app.";
          sendError("service_unavailable", requestHost, {
            status: 503,
            message: detail,
          });
        },
      },
      res,
      (proxyReq) => {
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          res.off("close", finish);
          req.off("error", finish);
          req.unpipe(proxyReq);
          req.resume();
          if (!proxyReq.destroyed) {
            proxyReq.destroy();
          }
        };
        cancelUpstream = finish;

        proxyReq.on("response", (proxyRes) => {
          const responseHeaders: http.OutgoingHttpHeaders = { ...proxyRes.headers };
          rewriteUpstreamLocation(responseHeaders, route, req);
          stripHopByHop(responseHeaders, getClientProtocol(req, h2Stream));
          const te = responseHeaders["transfer-encoding"];
          if (
            te !== undefined &&
            !/\bchunked$/i.test(Array.isArray(te) ? te.join(",") : String(te))
          ) {
            res.shouldKeepAlive = false;
          }
          res.writeHead(proxyRes.statusCode || 502, responseHeaders);
          proxyRes.on("end", () => {
            if (!req.complete) {
              finish();
            }
          });
          proxyRes.on("error", (err) => {
            if (!res.headersSent) {
              res.writeHead(502, { "Content-Type": "text/plain" });
              res.end();
            } else {
              // Headers already sent (mid-stream): destroy instead of end to
              // send RST_STREAM. Calling res.end() here can cause a
              // content-length mismatch that Chrome treats as a session error.
              res.destroy(err);
            }
          });
          proxyRes.pipe(res);
        });

        proxyReq.on("error", (err) => {
          if (finished || res.destroyed || h2Stream?.destroyed || h2Stream?.closed) {
            finish();
            return;
          }
          const errWithCode = err as NodeJS.ErrnoException;
          // The backend closed a pooled socket as it was reused: replay once
          // instead of returning a 502.
          const shouldReplay =
            !isReplay &&
            proxyReq.reusedSocket &&
            errWithCode.code === "ECONNRESET" &&
            !res.headersSent &&
            REPLAYABLE_METHODS.has(req.method || "") &&
            // The first attempt consumed the body, so only bodiless requests replay.
            !proxyReqHeaders["transfer-encoding"] &&
            !Number(req.headers["content-length"]);
          finish();
          if (shouldReplay) {
            handleRequest(req, res, true);
            return;
          }
          // A lazy route whose command is still booting refuses connections
          // until it binds. Starting it here covers the first request without
          // waking the owner on every later one, and the refusal is a start in
          // progress rather than a crash.
          const starting = route.lazy !== undefined && errWithCode.code === "ECONNREFUSED";
          if (starting && route.lazy) notifyLazyStart(route.lazy);
          if (errWithCode.code !== "ABORT_ERR" && !starting) {
            onError(`Proxy error for ${getRequestHost(req)}: ${formatProxyError(err)}`);
          }
          if (!res.headersSent) {
            if (starting) {
              res.setHeader("Retry-After", "1");
              sendError("starting", getRequestHost(req), {
                status: 503,
                message: LAZY_STARTING_MESSAGE,
                code: errWithCode.code,
              });
              return;
            }
            const detail = isTlsError(errWithCode)
              ? "Could not connect to the target app over HTTPS. Check that it supports TLS on the configured port."
              : errWithCode.code === "ECONNREFUSED"
                ? "The target app is not responding. It may have crashed."
                : "The target app may not be running.";
            sendError("bad_gateway", getRequestHost(req), {
              status: 502,
              message: detail,
              code: errWithCode.code,
            });
          } else if (!res.writableFinished && !res.destroyed) {
            res.destroy(err);
          }
        });

        res.on("close", finish);
        req.on("error", finish);

        if (isReplay) {
          proxyReq.end();
        } else {
          req.pipe(proxyReq);
        }
      }
    );
  };

  const handleUpgrade = (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    if (refusesPeer(socket.remoteAddress)) {
      socket.destroy();
      return;
    }

    const hops = parseInt(req.headers[PORTLESS_HOPS_HEADER] as string, 10) || 0;
    if (hops >= MAX_PROXY_HOPS) {
      const host = getRequestHost(req).split(":")[0];
      onError(
        `WebSocket loop detected for ${host}: request has passed through portless ${hops} times. ` +
          `Set changeOrigin: true in your proxy config.`
      );
      socket.end(
        "HTTP/1.1 508 Loop Detected\r\n" +
          "Content-Type: text/plain\r\n" +
          "\r\n" +
          "Loop Detected: request has passed through portless too many times.\n" +
          "Add changeOrigin: true to your dev server proxy config.\n"
      );
      return;
    }

    const routes = getRoutes();
    const route = findRoute(routes, getRequestHost(req), strict);

    if (!route) {
      socket.destroy();
      return;
    }

    if (isIdleLazyRoute(route)) {
      notifyLazyStart(route.lazy);
      if (socket.writable) socket.end(LAZY_STARTING_UPGRADE_RESPONSE);
      else socket.destroy();
      return;
    }

    const proxyReqHeaders = buildUpstreamHeaders(req, route, hops, false);

    const connection: { cancel?: () => void } = {};
    const proxyReq = http.request({
      // Dial via createLoopbackConnection so ::1-only backends work too.
      createConnection: (_options, callback) => {
        connection.cancel = pool.connect(route, callback);
        return undefined;
      },
      path: req.url,
      method: req.method,
      headers: proxyReqHeaders,
    });

    socket.once("close", () => {
      connection.cancel?.();
      proxyReq.destroy();
    });

    // Whether the backend's handshake answer (101 or a rejection) has been
    // relayed to the client. Gates the error handler below: before relay a
    // proper 502 can still be written; after it the stream may carry
    // WebSocket frames, so the only safe reaction is to drop the socket.
    let handshakeRelayed = false;

    proxyReq.on("upgrade", (proxyRes, proxySocket, proxyHead) => {
      handshakeRelayed = true;
      // Forward the backend's actual 101 response including Sec-WebSocket-Accept,
      // subprotocol negotiation, and extension headers.
      let response = `HTTP/1.1 101 Switching Protocols\r\n`;
      for (let i = 0; i < proxyRes.rawHeaders.length; i += 2) {
        response += `${proxyRes.rawHeaders[i]}: ${proxyRes.rawHeaders[i + 1]}\r\n`;
      }
      response += "\r\n";
      socket.write(response);

      if (proxyHead.length > 0) {
        socket.write(proxyHead);
      }
      proxySocket.pipe(socket);
      socket.pipe(proxySocket);

      // Tear down both sockets when either side disconnects. destroy() is
      // idempotent, so duplicate calls from multiple events are harmless.
      const cleanup = () => {
        proxySocket.destroy();
        socket.destroy();
      };
      proxySocket.on("error", cleanup);
      socket.on("error", cleanup);
      proxySocket.on("close", cleanup);
      socket.on("close", cleanup);
      proxySocket.on("end", cleanup);
      socket.on("end", cleanup);
    });

    proxyReq.on("error", (err) => {
      if (socket.destroyed) return;
      const code = (err as NodeJS.ErrnoException).code;
      // A lazy app that is not listening yet is starting, not crashed: wake
      // it and tell the client to retry, as the HTTP path does.
      const starting = route.lazy !== undefined && code === "ECONNREFUSED";
      if (starting && route.lazy) notifyLazyStart(route.lazy);
      if (code !== "ABORT_ERR" && !starting) {
        onError(`WebSocket proxy error for ${getRequestHost(req)}: ${formatProxyError(err)}`);
      }
      if (starting && !handshakeRelayed && socket.writable) {
        socket.end(LAZY_STARTING_UPGRADE_RESPONSE);
        return;
      }
      // A dead backend (ECONNREFUSED) or a malformed rejection (e.g. Next.js
      // dev writes a bare "Unauthorized" with no status line when an Origin
      // is not allow-listed, which surfaces here as a parse error) would
      // otherwise close the connection with no response, leaving the client
      // nothing to diagnose. Answer with a real 502 while that is still safe.
      if (!handshakeRelayed && socket.writable) {
        socket.end(
          "HTTP/1.1 502 Bad Gateway\r\n" +
            "Content-Type: text/plain\r\n" +
            "Connection: close\r\n" +
            "\r\n" +
            (isTlsError(err as NodeJS.ErrnoException)
              ? "Bad Gateway: could not connect to the target app over HTTPS. Check that it supports TLS on the configured port.\n"
              : "Bad Gateway: the target app is not responding or sent an invalid response to the WebSocket handshake.\n")
        );
      } else {
        socket.destroy();
      }
    });

    proxyReq.on("response", (res) => {
      handshakeRelayed = true;
      // The backend responded with a normal HTTP response instead of upgrading.
      // Forward the rejection to the client.
      if (!socket.destroyed) {
        let response = `HTTP/1.1 ${res.statusCode} ${res.statusMessage}\r\n`;
        const responseHeaders: http.OutgoingHttpHeaders = { ...res.headers };
        rewriteUpstreamLocation(responseHeaders, route, req);
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          const name = res.rawHeaders[i];
          const value =
            name.toLowerCase() === "location" ? responseHeaders.location : res.rawHeaders[i + 1];
          response += `${name}: ${value}\r\n`;
        }
        response += "\r\n";
        socket.write(response);
        res.on("error", () => socket.destroy());
        res.pipe(socket);
      }
    });

    if (head.length > 0) {
      proxyReq.write(head);
    }
    proxyReq.end();
  };

  /**
   * Handle an RFC 8441 extended CONNECT request (WebSocket over HTTP/2).
   * Browsers open WebSockets this way when the connection is HTTP/2 and the
   * server advertises SETTINGS_ENABLE_CONNECT_PROTOCOL. The h2 stream is
   * bridged to a regular HTTP/1.1 Upgrade handshake against the backend:
   * the client never sends Sec-WebSocket-Key over h2, so one is synthesized
   * for the backend hop and the backend's Accept answer is dropped.
   */
  const handleExtendedConnect = (req: http2.Http2ServerRequest, res: http2.Http2ServerResponse) => {
    const compatReq = req as unknown as http.IncomingMessage;
    req.stream.on("error", () => {});
    for (const [name, value] of Object.entries(PORTLESS_RESPONSE_HEADERS)) {
      res.setHeader(name, value);
    }
    if (refusesPeer(compatReq.socket?.remoteAddress)) {
      res.writeHead(403);
      res.end();
      return;
    }

    // Classic CONNECT tunneling is not a portless feature; only WebSocket
    // bridging is supported.
    if (req.headers[":protocol"] !== "websocket") {
      res.writeHead(501, { "content-type": "text/plain" });
      res.end("CONNECT is only supported for WebSockets (RFC 8441)\n");
      return;
    }

    const hops = parseInt(req.headers[PORTLESS_HOPS_HEADER] as string, 10) || 0;
    if (hops >= MAX_PROXY_HOPS) {
      const host = getRequestHost(compatReq).split(":")[0];
      onError(
        `WebSocket loop detected for ${host}: request has passed through portless ${hops} times. ` +
          `Set changeOrigin: true in your proxy config.`
      );
      res.writeHead(508, { "content-type": "text/plain" });
      res.end(
        "Loop Detected: request has passed through portless too many times.\n" +
          "Add changeOrigin: true to your dev server proxy config.\n"
      );
      return;
    }

    const route = findRoute(getRoutes(), getRequestHost(compatReq), strict);
    if (!route) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end(`No app registered for ${getRequestHost(compatReq)}\n`);
      return;
    }

    if (isIdleLazyRoute(route)) {
      notifyLazyStart(route.lazy);
      res.writeHead(503, { "content-type": "text/plain", "retry-after": "1" });
      res.end(LAZY_STARTING_TEXT);
      return;
    }

    const proxyReqHeaders = buildUpstreamHeaders(compatReq, route, hops, false);
    // Translate the extended CONNECT into the HTTP/1.1 Upgrade handshake the
    // backend expects. Sec-WebSocket-Protocol/-Extensions pass through from
    // the copied headers so subprotocol and compression negotiation stay
    // end-to-end between client and backend.
    proxyReqHeaders.connection = "Upgrade";
    proxyReqHeaders.upgrade = "websocket";
    const wsKey = crypto.randomBytes(16).toString("base64");
    proxyReqHeaders["sec-websocket-key"] = wsKey;
    if (!proxyReqHeaders["sec-websocket-version"]) {
      proxyReqHeaders["sec-websocket-version"] = "13";
    }

    const connection: { cancel?: () => void } = {};
    const proxyReq = http.request({
      // Dial via createLoopbackConnection so ::1-only backends work too.
      createConnection: (_options, callback) => {
        connection.cancel = pool.connect(route, callback);
        return undefined;
      },
      path: req.url,
      method: "GET",
      headers: proxyReqHeaders,
    });

    proxyReq.on("upgrade", (proxyRes, proxySocket, proxyHead) => {
      // The h2 client never sees the synthesized key, so this proxy is the
      // only party that can verify the backend's accept hash. A 101 with the
      // wrong hash is not a WebSocket server speaking RFC 6455; bridging it
      // would hand the client a broken tunnel with nothing to diagnose.
      const expectedAccept = crypto
        .createHash("sha1")
        .update(wsKey + WS_GUID)
        .digest("base64");
      if (proxyRes.headers["sec-websocket-accept"] !== expectedAccept) {
        onError(
          `WebSocket proxy error for ${getRequestHost(compatReq)}: backend answered the handshake with an invalid Sec-WebSocket-Accept`
        );
        proxySocket.destroy();
        res.writeHead(502, { "content-type": "text/plain" });
        res.end(
          "Bad Gateway: the target app sent an invalid response to the WebSocket handshake.\n"
        );
        return;
      }
      const responseHeaders: http.OutgoingHttpHeaders = { ...proxyRes.headers };
      stripHopByHop(responseHeaders, "http2");
      // The Accept answers the key this proxy synthesized, not anything the
      // h2 client sent; RFC 8441 has no equivalent handshake header.
      delete responseHeaders["sec-websocket-accept"];
      // RFC 8441 signals a successful handshake with :status 200, not 101.
      res.writeHead(200, responseHeaders);
      if (proxyHead.length > 0) {
        res.write(proxyHead);
      }
      proxySocket.pipe(res);
      req.pipe(proxySocket);

      // Tear down both sides when either disconnects. pipe() already
      // propagates graceful ends; these catch aborts and errors. destroy()
      // is idempotent, so duplicate calls are harmless.
      const cleanup = () => {
        proxySocket.destroy();
        req.stream.destroy();
      };
      proxySocket.on("error", cleanup);
      proxySocket.on("close", cleanup);
      req.stream.on("close", cleanup);
    });

    proxyReq.on("response", (proxyRes) => {
      // The backend answered with a normal HTTP response instead of
      // upgrading (auth middleware redirects, 4xx, etc.). Forward it so the
      // client sees the rejection instead of a hung handshake.
      const responseHeaders: http.OutgoingHttpHeaders = { ...proxyRes.headers };
      rewriteUpstreamLocation(responseHeaders, route, compatReq);
      stripHopByHop(responseHeaders, "http2");
      res.writeHead(proxyRes.statusCode || 502, responseHeaders);
      proxyRes.on("error", (err) => req.stream.destroy(err));
      proxyRes.pipe(res);
    });

    proxyReq.on("error", (err) => {
      if (res.destroyed || req.stream.destroyed || req.stream.closed) return;
      const code = (err as NodeJS.ErrnoException).code;
      // A lazy app that is not listening yet is starting, not crashed: wake
      // it and tell the client to retry, as the HTTP path does.
      const starting = route.lazy !== undefined && code === "ECONNREFUSED";
      if (starting && route.lazy) notifyLazyStart(route.lazy);
      if (code !== "ABORT_ERR" && !starting) {
        onError(`WebSocket proxy error for ${getRequestHost(compatReq)}: ${formatProxyError(err)}`);
      }
      if (starting && !res.headersSent) {
        res.writeHead(503, { "content-type": "text/plain", "retry-after": "1" });
        res.end(LAZY_STARTING_TEXT);
        return;
      }
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain" });
        res.end(
          isTlsError(err as NodeJS.ErrnoException)
            ? "Bad Gateway: could not connect to the target app over HTTPS. Check that it supports TLS on the configured port.\n"
            : "Bad Gateway: the target app is not responding\n"
        );
      } else {
        req.stream.destroy(err);
      }
    });

    // Abort the backend handshake if the client goes away first.
    req.stream.on("close", () => {
      connection.cancel?.();
      if (!proxyReq.destroyed) {
        proxyReq.destroy();
      }
    });

    proxyReq.end();
  };

  if (tls) {
    const h2Server = http2.createSecureServer({
      cert: tls.ca ? Buffer.concat([tls.cert, tls.ca]) : tls.cert,
      key: tls.key,
      allowHTTP1: true,
      // Advertise RFC 8441 extended CONNECT so browsers can open WebSockets
      // over the existing HTTP/2 session (handled below via the 'connect'
      // event) instead of failing the wss:// handshake.
      settings: { enableConnectProtocol: true },
      // Tolerate high rates of RST_STREAM from browsers during HMR and
      // page navigations. Without this, Node sends GOAWAY INTERNAL_ERROR
      // after ~1000 cumulative stream resets and kills the session,
      // surfacing as ERR_HTTP2_PROTOCOL_ERROR in Chrome. Available in
      // Node 22.11+; silently ignored on older versions.
      ...({ streamResetBurst: 10000, streamResetRate: 100 } as Record<string, unknown>),
      ...(tls.SNICallback ? { SNICallback: tls.SNICallback } : {}),
    });

    // Absorb session-level errors (connection resets, protocol errors from
    // abrupt client disconnects) so they don't crash the proxy.
    h2Server.on("sessionError", () => {});

    // With allowHTTP1, the 'request' event receives objects compatible with
    // http.IncomingMessage / http.ServerResponse. Cast explicitly to satisfy TypeScript.
    h2Server.on("request", (req: http2.Http2ServerRequest, res: http2.Http2ServerResponse) => {
      // Absorb RST_STREAM errors from cancelled requests (browser navigation,
      // HMR) so they don't propagate to the HTTP/2 session.
      req.stream?.on("error", () => {});
      handleRequest(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse);
    });
    // WebSocket upgrades arrive over HTTP/1.1 connections (allowHTTP1)
    h2Server.on("upgrade", (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
      handleUpgrade(req, socket, head);
    });
    // WebSocket-over-HTTP/2 arrives as an extended CONNECT stream, which the
    // compat layer surfaces via the 'connect' event (never 'request'; without
    // a listener Node auto-responds 405 and the handshake dies).
    h2Server.on(
      "connect",
      (
        req: http2.Http2ServerRequest | http.IncomingMessage,
        resOrSocket: http2.Http2ServerResponse | net.Socket
      ) => {
        // With allowHTTP1, an HTTP/1.1 CONNECT fires this same event with a
        // (req, socket, head) signature. Classic CONNECT tunneling is not
        // supported on either protocol version.
        if (resOrSocket instanceof net.Socket) {
          resOrSocket.destroy();
          return;
        }
        handleExtendedConnect(req as http2.Http2ServerRequest, resOrSocket);
      }
    );

    // Plain HTTP on a TLS-enabled port -> 302 redirect to HTTPS.
    // The redirect targets the same port because the wrapper net.Server
    // demuxes TLS and plain HTTP on a single listener (peek at first byte).
    const plainServer = http.createServer((req, res) => {
      const host = getRequestHost(req).split(":")[0] || "localhost";
      const location = `https://${host}${proxyPort === 443 ? "" : `:${proxyPort}`}${req.url || "/"}`;
      res.writeHead(302, { Location: location, ...PORTLESS_RESPONSE_HEADERS });
      res.end();
    });
    // WebSocket clients cannot follow the 302 redirect a normal request
    // gets, so proxy plain-HTTP upgrades directly instead of dropping them.
    plainServer.on("upgrade", (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
      handleUpgrade(req, socket, head);
    });

    // Wrap both in a net.Server that peeks at the first byte to decide
    // whether the connection is TLS (0x16 = ClientHello) or plain HTTP.
    const wrapper = net.createServer((socket) => {
      // Absorb connection errors (ECONNRESET, EPIPE, etc.) from abrupt
      // client disconnects (tab close, page reload, HMR) so they don't
      // bubble up as uncaught exceptions and crash the proxy (#111).
      socket.on("error", () => {
        socket.destroy();
      });
      if (refusesPeer(socket.remoteAddress)) {
        socket.destroy();
        return;
      }
      socket.once("readable", () => {
        const buf: Buffer | null = socket.read(1);
        if (!buf) {
          socket.destroy();
          return;
        }
        socket.unshift(buf);
        if (buf[0] === 0x16) {
          // TLS handshake -> HTTP/2 secure server
          h2Server.emit("connection", socket);
        } else {
          // Plain HTTP -> redirect to HTTPS
          plainServer.emit("connection", socket);
        }
      });
    });

    // Proxy close() through to inner servers so tests and cleanup work.
    const origClose = wrapper.close.bind(wrapper);
    wrapper.close = function (cb?: (err?: Error) => void) {
      pool.destroy();
      h2Server.close();
      plainServer.close();
      return origClose(cb);
    } as typeof wrapper.close;

    wrapper.on("listening", () => {
      pool.reopen();
    });
    return wrapper;
  }

  const httpServer = http.createServer(handleRequest);
  httpServer.on("upgrade", handleUpgrade);
  httpServer.on("close", () => pool.destroy());
  const origClose = httpServer.close.bind(httpServer);
  httpServer.close = function (cb?: (err?: Error) => void) {
    pool.close();
    return origClose(cb);
  };

  const server = loopbackOnly ? guardLoopbackOnly(httpServer) : httpServer;
  server.on("listening", () => {
    pool.reopen();
  });
  return server;
}

/**
 * Wrap `inner` in the server that actually listens, so a connection from a
 * non-loopback peer is closed before the HTTP parser reads a byte. The inner
 * server only ever receives sockets that passed the check.
 */
function guardLoopbackOnly(inner: http.Server): net.Server {
  // Sockets handed over with emit("connection") are not in the inner
  // server's connection list, so its close() cannot end their keep-alive
  // idle time and the wrapper's close() would wait for them. Track them here.
  const sockets = new Set<net.Socket>();
  const wrapper = net.createServer((socket) => {
    if (!isLoopbackPeer(socket.remoteAddress)) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    inner.emit("connection", socket);
  });
  const origClose = wrapper.close.bind(wrapper);
  wrapper.close = function (cb?: (err?: Error) => void) {
    inner.close();
    for (const socket of sockets) {
      socket.destroy();
    }
    return origClose(cb);
  } as typeof wrapper.close;
  return wrapper;
}

/**
 * Create a minimal HTTP server that 302-redirects every request to HTTPS.
 * Meant to run on port 80 alongside an HTTPS proxy on port 443.
 */
export function createHttpRedirectServer(httpsPort: number, loopbackOnly = false): net.Server {
  const server = http.createServer((req, res) => {
    const host = (req.headers.host || "localhost").split(":")[0];
    const portSuffix = httpsPort === 443 ? "" : `:${httpsPort}`;
    const location = `https://${host}${portSuffix}${req.url || "/"}`;
    res.writeHead(302, { Location: location, ...PORTLESS_RESPONSE_HEADERS });
    res.end();
  });
  return loopbackOnly ? guardLoopbackOnly(server) : server;
}
