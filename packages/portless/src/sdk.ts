import { spawn } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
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
  inspectProxy,
  resolveStateDir,
  triggerHostsSync,
  type ProxyInspection,
} from "./cli-utils.js";
import { loadConfig, resolveAppConfig } from "./config.js";
import { readHostsSyncToken } from "./hosts-sync-auth.js";
import { openProxyLease } from "./idle-exit.js";
import { DEFAULT_TLD } from "./proxy-state.js";
import { RouteStore } from "./routes.js";
import type { RouteInfo } from "./types.js";
import { formatUrl, parseHostnames, stripTld } from "./utils.js";

/** How long a started proxy gets to answer before registration fails. */
const PROXY_START_TIMEOUT_MS = 60_000;

/** How long a failed start command waits for another process's proxy to answer. */
const PROXY_START_GRACE_MS = 1_000;

/** How often a started proxy is asked whether it is answering yet. */
const PROXY_START_POLL_MS = 100;

/** How long a shutting down proxy gets to stop before registration fails. */
const PROXY_SHUTDOWN_WAIT_MS = 3_000;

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
  upstream?: RouteInfo["upstream"];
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

/** Seams tests use to replace proxy discovery and startup. */
export interface PortlessSdkHooks {
  /** Reads the running proxy. Defaults to the CLI's inspection. */
  inspect?: () => Promise<ProxyInspection>;
  /** Starts the proxy. Defaults to running `portless proxy start`. */
  startProxy?: () => Promise<void>;
}

/** A proxy the SDK could not find or start. */
export class PortlessProxyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PortlessProxyError";
  }
}

/** Hostnames this process holds through an open route handle. */
const heldHostnames = new Map<string, symbol>();

/** The one proxy start this process is waiting on, shared by concurrent callers. */
let pendingProxyStart: Promise<void> | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

/** Start the proxy once, even when several registrations ask at the same time. */
function startProxyOnce(start: () => Promise<void>): Promise<void> {
  if (!pendingProxyStart) {
    pendingProxyStart = start().finally(() => {
      pendingProxyStart = null;
    });
  }
  return pendingProxyStart;
}

/** Run `portless proxy start` and wait for the command to finish. */
async function startProxyProcess(): Promise<void> {
  // The SDK ships next to the CLI in the same package, so the daemon command is
  // one sibling file away. Stdout goes to stderr so a dev server's own output
  // stream stays clean, and stdin stays attached so sudo can prompt for a
  // privileged port.
  const cliPath = fileURLToPath(new URL("./cli.js", import.meta.url));
  const child = spawn(process.execPath, [cliPath, "proxy", "start"], {
    stdio: ["inherit", 2, "inherit"],
  });
  const outcome = await new Promise<{ code: number | null; error?: Error }>((resolve) => {
    child.once("error", (error) => resolve({ code: null, error }));
    child.once("exit", (code) => resolve({ code }));
  });
  if (outcome.error) {
    throw new PortlessProxyError(`Could not start the portless proxy: ${outcome.error.message}`);
  }
  if (outcome.code !== 0) {
    throw new PortlessProxyError(
      `The portless proxy did not start (exit code ${String(outcome.code)}). Run "portless proxy start" to see why.`
    );
  }
}

/** Poll the proxy until it answers or the budget runs out. */
async function waitForRunning(
  inspect: () => Promise<ProxyInspection>,
  timeoutMs: number
): Promise<ProxyInspection | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const inspection = await inspect();
    if (inspection.running) return inspection;
    if (Date.now() >= deadline) return null;
    await sleep(PROXY_START_POLL_MS);
  }
}

/** Wait for a shutting down proxy to stop listening. */
async function waitForProxyStop(inspect: () => Promise<ProxyInspection>): Promise<boolean> {
  const deadline = Date.now() + PROXY_SHUTDOWN_WAIT_MS;
  for (;;) {
    if (!(await inspect()).running) return true;
    if (Date.now() >= deadline) return false;
    await sleep(PROXY_START_POLL_MS);
  }
}

/** The running proxy, starting one when it is absent and allowed. */
async function ensureProxy(
  options: PortlessRouteOptions,
  hooks: PortlessSdkHooks
): Promise<ProxyInspection> {
  const inspect = hooks.inspect ?? inspectProxy;
  const inspection = await inspect();
  if (inspection.running) return inspection;
  if (options.startProxy === false) {
    throw new PortlessProxyError(
      'No portless proxy is running. Start one with "portless proxy start", or leave startProxy enabled.'
    );
  }
  let startError: Error | null = null;
  try {
    await startProxyOnce(hooks.startProxy ?? startProxyProcess);
  } catch (err) {
    startError = err instanceof Error ? err : new Error(String(err));
  }
  // Another process can start the proxy while this one's start command fails,
  // so look again before reporting the start error.
  const started = await waitForRunning(
    inspect,
    startError ? PROXY_START_GRACE_MS : PROXY_START_TIMEOUT_MS
  );
  if (started) return started;
  if (startError) throw startError;
  throw new PortlessProxyError(
    'The portless proxy did not answer. Run "portless proxy start" to see why.'
  );
}

/** Ask the proxy to keep running while the route is open. */
async function takeLease(
  inspection: ProxyInspection,
  stateDir: string
): Promise<{ kind: "none" } | { kind: "held"; release: () => void } | { kind: "retry" }> {
  if (inspection.settings.idleExit <= 0) return { kind: "none" };
  const lease = await openProxyLease(
    inspection.port,
    inspection.settings.tls,
    readHostsSyncToken(stateDir)
  );
  if (lease.result === "held") return { kind: "held", release: lease.release };
  if (lease.result === "full") {
    throw new PortlessProxyError(
      "The portless proxy reached its idle-exit lease limit. Stop another app or start the proxy with PORTLESS_IDLE_EXIT=0."
    );
  }
  if (lease.result === "unsupported") return { kind: "none" };
  return { kind: "retry" };
}

/** Hostnames for the route, composed the same way the CLI composes them. */
function resolveHostnames(
  options: PortlessRouteOptions,
  tlds: readonly string[]
): { hostnames: string[]; origin: RouteOrigin } {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const loaded = loadConfig(cwd);
  const appConfig = loaded ? resolveAppConfig(loaded.config, loaded.configDir, cwd) : null;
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
export async function registerRoute(
  options: PortlessRouteOptions,
  hooks: PortlessSdkHooks = {}
): Promise<PortlessRoute> {
  assertPort(options.port);
  const wrappedUrl = process.env.PORTLESS_URL;
  if (wrappedUrl) {
    throw new Error(
      `This app is already served by portless at ${wrappedUrl}. Remove portless from the dev script before registering a route from the SDK, or set PORTLESS=skip for the wrapper.`
    );
  }

  let inspection = await ensureProxy(options, hooks);
  const tlds = inspection.settings.tlds.length > 0 ? inspection.settings.tlds : getDefaultTlds();
  const { hostnames, origin } = resolveHostnames(options, tlds);
  const token = claimHostnames(hostnames);
  const inspect = hooks.inspect ?? inspectProxy;
  let store: RouteStore | null = null;
  let wrote = false;
  let release: (() => void) | null = null;

  try {
    for (let attempt = 1; ; attempt++) {
      const proxyPort = inspection.port;
      const tls = inspection.settings.tls;
      const stateDir = inspection.stateDir ?? resolveStateDir();
      store = new RouteStore(stateDir);
      const routeStore = store;

      await routeStore.register({
        hostnames,
        pid: process.pid,
        port: options.port,
        ...(options.force ? { force: true } : {}),
        ...(options.upstream === undefined ? {} : { upstream: options.upstream }),
        ...origin,
      });
      wrote = true;

      const lease = await takeLease(inspection, stateDir);
      if (lease.kind === "retry") {
        routeStore.remove(hostnames, process.pid);
        wrote = false;
        const retryable = options.startProxy !== false && attempt < MAX_REGISTRATION_ATTEMPTS;
        if (!retryable || !(await waitForProxyStop(inspect))) {
          throw new PortlessProxyError(
            "The portless proxy stopped answering while the route was being registered. Start it again, then retry registration."
          );
        }
        inspection = await ensureProxy(options, hooks);
        continue;
      }

      release = lease.kind === "held" ? lease.release : null;
      await triggerHostsSync(proxyPort, tls, stateDir);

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
          routeStore.remove(hostnames, process.pid);
          release?.();
          release = null;
          releaseHostnames(hostnames, token);
          closed = true;
        },
      };
    }
  } catch (err) {
    release?.();
    if (wrote && store) {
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
}
