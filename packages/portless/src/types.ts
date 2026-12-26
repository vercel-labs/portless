import type { LeaseConnection, LeaseResult } from "./idle-exit.js";

/**
 * Lazy start state recorded on a route. While the command has not started,
 * `controlPort` is set and the proxy wakes the command through it. Once the
 * command starts, the marker stays without a port until the run confirms the
 * command listens on the app port. The proxy never forwards while the marker
 * is present and answers that the app is starting instead.
 */
export interface LazyRouteInfo {
  /** Loopback port of the owning run process's control server, while it listens. */
  controlPort?: number;
  /** Secret the control server requires to start the command; set with `controlPort`. */
  token?: string;
}

/** Route info used by the proxy server to map hostnames to ports. */
export interface RouteInfo {
  hostname: string;
  port: number;
  upstream?: { tls?: boolean; host?: string };
  /**
   * Public Tailscale Serve/Funnel URL for this route, when one is active
   * (e.g. "https://my-device.tail1234.ts.net"). Requests whose Host header
   * matches this URL's hostname are routed to the same upstream.
   */
  tailscaleUrl?: string;
  /** Epoch milliseconds when the route was registered. Absent on routes from older versions. */
  registeredAt?: number;
  /** Owning process id. Static aliases use 0. */
  pid?: number;
  /**
   * Loopback address the backend listens on, when it is not the default
   * (e.g. "127.0.0.2"). The proxy dials this address instead of racing
   * 127.0.0.1 and ::1.
   */
  bindHost?: string;
  /** Real path of the directory the app started in. */
  cwd?: string;
  /** Real path of the git work tree root, when the app started inside a git work tree. */
  worktreeRoot?: string;
  /** Checked-out git branch at registration. Absent outside git or on a detached HEAD. */
  branch?: string;
  /** Present on a route whose command starts on its first request. */
  lazy?: LazyRouteInfo;
}

/** Status codes for pages rendered directly by the proxy. */
export type ProxyPageStatus = 200 | 404 | 408 | 421 | 502 | 503 | 504 | 508;

/** Structured context passed to proxy page renderers. */
export interface ProxyPageContext {
  status: ProxyPageStatus;
  host: string;
  path: string;
  routes: readonly RouteInfo[];
  proxyPort: number;
  tls: boolean;
  tlds: readonly string[];
  message?: string;
  code?: string;
  hops?: number;
}

/** Custom page renderer hook. Return null or undefined to use the built-in page. */
export type ProxyPageRenderer = (context: ProxyPageContext) => string | null | undefined;

export interface ProxyServerOptions {
  /** Override HTML pages. Return null or undefined to use the built-in page. */
  renderPage?: ProxyPageRenderer;
  /** Called on each request to get the current route table. */
  getRoutes: () => RouteInfo[];
  /** The port the proxy is listening on (used to build correct URLs). */
  proxyPort: number;
  /** TLD suffix used for hostnames (default: "localhost"). */
  tld?: string;
  /** All TLD suffixes used for hostnames. The first one is used for examples. */
  tlds?: string[];
  /**
   * When true, only exact hostname matches are used. Unregistered subdomain
   * prefixes return 404 instead of falling back to the base service.
   * Defaults to true.
   */
  strict?: boolean;
  /**
   * When true, refuse every connection whose peer is not a loopback address:
   * at accept time, and again per request and per upgrade. Set when the proxy
   * binds the wildcard address only to take a privileged port without root.
   */
  loopbackOnly?: boolean;
  /** Optional error logger; defaults to console.error. */
  onError?: (message: string) => void;
  /** Run the daemon-owned hosts sync for the current route table. */
  onHostsSyncRequest?: () => "acted" | "disabled";
  hostsSyncToken?: string;
  /** Register a client lease that keeps an idle exit proxy alive while it is open. */
  onLeaseRequest?: (lease: LeaseConnection) => LeaseResult;
  /** When provided, enables HTTP/2 over TLS (HTTPS). */
  tls?: {
    cert: Buffer;
    key: Buffer;
    /** CA certificate to include in the chain so clients can verify the leaf. */
    ca?: Buffer;
    /** SNI callback for per-hostname certificate selection. */
    SNICallback?: (
      servername: string,
      cb: (err: Error | null, ctx?: import("node:tls").SecureContext) => void
    ) => void;
  };
}
