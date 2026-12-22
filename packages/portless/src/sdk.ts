import * as path from "node:path";
import {
  composeHostname,
  inferProjectName,
  resolveWorktreeIdentity,
  resolveWorktreeNaming,
  routeOriginFromIdentity,
  type RouteOrigin,
} from "./auto.js";
import {
  getDefaultTlds,
  resolveStateDir,
  triggerHostsSync,
  type ProxyInspection,
} from "./cli-utils.js";
import { loadEffectiveAppConfig } from "./config.js";
import { acquireProxyLease, leaseTargetOf } from "./idle-exit.js";
import { requestedTldsFromEnv, selectAppTlds } from "./proxy-mode.js";
import { DEFAULT_TLD } from "./proxy-state.js";
import { RouteStore } from "./routes.js";
import { PortlessProxyError } from "./sdk-error.js";
import { ensureProxy, isSdkProxyRunning, waitForProxyStop } from "./sdk-proxy.js";
import { formatUrl, parseHostnames, stripTld } from "./utils.js";

export { PortlessProxyError } from "./sdk-error.js";
export { RouteConflictError } from "./routes.js";

/** Registration attempts after the proxy turns out to be shutting down. */
const MAX_REGISTRATION_ATTEMPTS = 2;

/** Options for {@link registerRoute}. */
export interface PortlessRouteOptions {
  /** Local port the dev server listens on. */
  port: number;
  /**
   * Name before the TLD, such as `myapp` for `myapp.localhost`. Defaults to the
   * project name from `portless.json`, `package.json`, the git root, or the
   * directory name, in that order.
   */
  name?: string;
  /** Extra names that share the same route. */
  aliases?: readonly string[];
  /** Directory the route is attributed to. Defaults to `process.cwd()`. */
  cwd?: string;
  /** Upstream override, for a server that speaks TLS or listens on another host. */
  upstream?: { tls?: boolean; host?: string };
  /** Replace a route that another process holds. */
  force?: boolean;
  /** Start the proxy when none is running. Defaults to `true`. */
  startProxy?: boolean;
}

/** A route the SDK registered for a dev server. */
export interface PortlessRoute {
  /** URL for the first hostname, such as `https://myapp.localhost`. */
  url: string;
  /** One URL per registered hostname, primary name first. */
  urls: readonly string[];
  /** Registered hostnames, including aliases and every configured TLD. */
  hostnames: readonly string[];
  /** Local port the dev server listens on. */
  port: number;
  /** Port the proxy listens on. */
  proxyPort: number;
  /** Whether the proxy serves HTTPS. */
  tls: boolean;
  /**
   * Remove the route and release the proxy lease. Rejects when the route table
   * cannot be written, and can be called again after that.
   */
  close(): Promise<void>;
}

/** Hostnames this process holds through an open route handle. */
const heldHostnames = new Map<string, symbol>();

function assertPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new TypeError(`port must be an integer from 1 to 65535, received ${String(port)}`);
  }
}

/** Take in-process ownership of every hostname, or reject the overlap. */
function claimHostnames(hostnames: readonly string[]): symbol {
  for (const hostname of hostnames) {
    if (heldHostnames.has(hostname)) {
      throw new Error(
        `"${hostname}" is already registered in this process. Close that route before registering it again.`
      );
    }
  }
  const token = Symbol("portless-route");
  for (const hostname of hostnames) heldHostnames.set(hostname, token);
  return token;
}

function releaseHostnames(hostnames: readonly string[], token: symbol): void {
  for (const hostname of hostnames) {
    if (heldHostnames.get(hostname) === token) heldHostnames.delete(hostname);
  }
}

/**
 * Hostnames for the route, composed the same way the CLI composes them: the
 * effective app config (workspace root worktree settings included) and the
 * TLDs `PORTLESS_TLD` asks for, led by the requested ones.
 */
function resolveHostnames(
  options: PortlessRouteOptions,
  cwd: string,
  proxyTlds: readonly string[]
): { hostnames: string[]; origin: RouteOrigin } {
  const tlds = selectAppTlds(
    proxyTlds.length > 0 ? proxyTlds : getDefaultTlds(),
    requestedTldsFromEnv()
  );
  const appConfig = loadEffectiveAppConfig(cwd);
  const baseName = options.name ?? appConfig?.name ?? inferProjectName(cwd).name;
  const identity = resolveWorktreeIdentity(cwd, appConfig?.worktree);
  const naming = resolveWorktreeNaming({ cwd, config: appConfig?.worktree, identity });
  const hostnames = parseHostnames(
    composeHostname(stripTld(baseName, [...tlds, DEFAULT_TLD]), naming),
    tlds
  );
  for (const alias of options.aliases ?? []) {
    for (const hostname of parseHostnames(alias, tlds)) {
      if (!hostnames.includes(hostname)) hostnames.push(hostname);
    }
  }
  return { hostnames, origin: routeOriginFromIdentity(cwd, identity) };
}

/**
 * Register against one proxy. Resolves with `null`, after rolling back, when
 * that proxy is going away and the caller should find or start a fresh one.
 */
async function registerWithProxy(
  options: PortlessRouteOptions,
  cwd: string,
  inspection: ProxyInspection
): Promise<PortlessRoute | null> {
  const { hostnames, origin } = resolveHostnames(options, cwd, inspection.settings.tlds);
  const token = claimHostnames(hostnames);
  const proxyPort = inspection.port;
  const tls = inspection.settings.tls;
  const stateDir = inspection.stateDir ?? resolveStateDir();
  const store = new RouteStore(stateDir);
  let wrote = false;
  let release: (() => void) | null = null;

  try {
    store.recoverCorruptRoutesFile();
    await store.register({
      hostnames,
      pid: process.pid,
      port: options.port,
      ...(options.force ? { force: true } : {}),
      ...(options.upstream === undefined ? {} : { upstream: options.upstream }),
      ...origin,
    });
    wrote = true;

    const lease = await acquireProxyLease(leaseTargetOf(inspection), isSdkProxyRunning);
    if (lease.kind === "full") {
      throw new PortlessProxyError(
        "The portless proxy reached its idle-exit lease limit. Stop another app or start the proxy with PORTLESS_IDLE_EXIT=0."
      );
    }
    if (lease.kind === "restart") {
      store.remove(hostnames, process.pid);
      wrote = false;
      releaseHostnames(hostnames, token);
      return null;
    }
    release = lease.kind === "held" ? lease.release : null;
    await triggerHostsSync(proxyPort, tls, stateDir);
  } catch (err) {
    release?.();
    if (wrote) {
      try {
        store.remove(hostnames, process.pid);
      } catch {
        // The record is stale once this process exits, so the original error
        // stays the one the caller sees.
      }
    }
    releaseHostnames(hostnames, token);
    throw err;
  }

  const urls = hostnames.map((hostname) => formatUrl(hostname, proxyPort, tls));
  let closed = false;
  return {
    url: urls[0]!,
    urls,
    hostnames,
    port: options.port,
    proxyPort,
    tls,
    async close() {
      if (closed) return;
      store.remove(hostnames, process.pid);
      release?.();
      release = null;
      releaseHostnames(hostnames, token);
      closed = true;
    },
  };
}

/**
 * Register a running dev server with the portless proxy, so a framework can
 * expose the server without the CLI wrapper.
 *
 * The proxy starts when it is not already running. The route is owned by the
 * calling process, so it clears on {@link PortlessRoute.close} and is pruned
 * as stale if the process exits without closing. A process holds one route per
 * hostname: registering a hostname that an open handle already holds rejects.
 *
 * ```ts
 * import { registerRoute } from "portless/sdk";
 *
 * const route = await registerRoute({ port: 3000 });
 * console.log(route.url); // https://myapp.localhost
 * ```
 */
export async function registerRoute(options: PortlessRouteOptions): Promise<PortlessRoute> {
  assertPort(options.port);
  const wrappedUrl = process.env.PORTLESS_URL;
  if (wrappedUrl) {
    throw new Error(
      `This app is already served by portless at ${wrappedUrl}. Remove portless from the dev script before registering a route from the SDK, or set PORTLESS=0 for the wrapper.`
    );
  }

  const cwd = path.resolve(options.cwd ?? process.cwd());
  const mayStart = options.startProxy !== false;
  let inspection = await ensureProxy(mayStart);
  for (let attempt = 1; ; attempt++) {
    const route = await registerWithProxy(options, cwd, inspection);
    if (route) return route;
    // The proxy went away mid-registration. Hostnames are resolved again
    // against the fresh proxy, whose TLDs can differ from the stopped one.
    const retryable = mayStart && attempt < MAX_REGISTRATION_ATTEMPTS;
    if (!retryable || !(await waitForProxyStop())) {
      throw new PortlessProxyError(
        "The portless proxy stopped answering while the route was being registered. Start it again, then retry registration."
      );
    }
    inspection = await ensureProxy(true);
  }
}
