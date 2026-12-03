/**
 * Explicit app readiness state machine reusing Portless's route store,
 * proxy discovery, loopback port probing, and hostname resolution.
 */

import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import { composeHostname, resolveWorktreeNaming } from "./auto.js";
import { discoverState, isPortListening, isProxyRunning } from "./cli-utils.js";
import { loadEffectiveAppConfig } from "./config.js";
import { PORTLESS_HEADER } from "./proxy.js";
import { selectAppTlds } from "./proxy-mode.js";
import { DEFAULT_TLD, normalizeTlds, parseTldList } from "./proxy-state.js";
import { classifyRoute, RouteStore, type RouteState } from "./routes.js";
import { openTrustedStateDir } from "./state-dir.js";
import { formatUrl, parseHostnames, stripTld } from "./utils.js";

/** Named states of a Portless app's readiness lifecycle. */
export type ReadinessPhase =
  | "waiting_for_route"
  | "waiting_for_listener"
  | "waiting_for_proxy"
  | "waiting_for_http"
  | "listening"
  | "ready";

/** Resolved identity and proxy coordinates for a Portless app name. */
export interface AppTarget {
  name: string;
  hostname: string;
  url: string;
  stateDir: string;
  proxyPort: number;
  tls: boolean;
}

/** Point-in-time observation from the readiness state machine. */
export interface ReadinessSnapshot {
  phase: ReadinessPhase;
  ready: boolean;
  name: string;
  hostname: string;
  url: string;
  stateDir: string;
  proxyPort: number;
  tls: boolean;
  port?: number;
  pid?: number;
  routeState?: RouteState;
  httpStatus?: number;
  detail: string;
}

/** Terminal outcome of waiting for an app to become ready. */
export interface ReadinessWaitResult extends ReadinessSnapshot {
  elapsedMs: number;
  timedOut: boolean;
}

/** Options for probing or waiting on a Portless app. */
export interface ReadinessOptions {
  name: string;
  cwd?: string;
  noWorktree?: boolean;
  path?: string;
  expectedStatus?: number;
  timeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
  onStateChange?: (snapshot: ReadinessSnapshot) => void;
}

/** Default maximum time to wait for an app to become ready (ms). */
export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const HTTP_PROBE_TIMEOUT_MS = 2_000;
const MAX_ERROR_BODY_BYTES = 2048;

function requestedTldsFromEnv(): string[] | undefined {
  const raw = process.env.PORTLESS_TLD?.trim();
  if (!raw) return undefined;
  try {
    return parseTldList(raw, "PORTLESS_TLD");
  } catch {
    return undefined;
  }
}

function isValidTcpPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** Resolve an app name to its active Portless hostname, URL, and proxy settings. */
export async function resolveAppTarget(options: {
  name: string;
  cwd?: string;
  noWorktree?: boolean;
}): Promise<AppTarget> {
  const cwd = options.cwd ?? process.cwd();
  const skipWorktree = options.noWorktree === true;
  const appConfig = skipWorktree ? null : loadEffectiveAppConfig(cwd);
  const worktree = resolveWorktreeNaming({
    cwd,
    config: appConfig?.worktree,
    override: skipWorktree ? null : undefined,
  });
  const state = await discoverState();
  const appTlds = selectAppTlds(state.tlds, requestedTldsFromEnv());
  const normalizedTlds = normalizeTlds(appTlds);
  const composed = composeHostname(
    stripTld(options.name, [...normalizedTlds, DEFAULT_TLD]),
    worktree
  );
  const hostname = parseHostnames(composed, normalizedTlds)[0]!;
  return {
    name: options.name,
    hostname,
    url: formatUrl(hostname, state.port, state.tls),
    stateDir: state.dir,
    proxyPort: state.port,
    tls: state.tls,
  };
}

interface HttpProbeOutcome {
  kind: "response" | "not_proxy" | "network_error";
  status?: number;
  proxyError?: string;
  errorMessage?: string;
}

function probeHttpThroughProxy(
  target: AppTarget,
  probePath: string,
  signal?: AbortSignal
): Promise<HttpProbeOutcome> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ kind: "network_error", errorMessage: "aborted" });
      return;
    }
    let settled = false;
    const finish = (outcome: HttpProbeOutcome) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };

    const requestFn = target.tls ? https.request : http.request;
    const req = requestFn(
      {
        hostname: "127.0.0.1",
        port: target.proxyPort,
        path: probePath,
        method: "GET",
        timeout: HTTP_PROBE_TIMEOUT_MS,
        headers: {
          Host: target.hostname,
          Accept: "application/json, text/plain, */*",
          Connection: "close",
        },
        ...(target.tls ? { servername: target.hostname, rejectUnauthorized: false } : {}),
      },
      (res) => {
        if (res.headers[PORTLESS_HEADER.toLowerCase()] !== "1") {
          res.resume();
          finish({ kind: "not_proxy" });
          return;
        }
        const status = res.statusCode ?? 0;
        const contentType = String(res.headers["content-type"] ?? "").toLowerCase();
        if (status >= 400 && contentType.includes("application/json")) {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", (chunk: Buffer) => {
            if (total < MAX_ERROR_BODY_BYTES) {
              chunks.push(chunk.subarray(0, MAX_ERROR_BODY_BYTES - total));
              total += chunk.length;
            }
          });
          res.on("end", () => {
            let proxyError: string | undefined;
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                error?: unknown;
                message?: unknown;
              };
              if (typeof parsed.error === "string") {
                proxyError =
                  typeof parsed.message === "string" && parsed.message.length > 0
                    ? `${parsed.error}: ${parsed.message}`
                    : parsed.error;
              }
            } catch {
              proxyError = undefined;
            }
            finish({ kind: "response", status, proxyError });
          });
          res.on("error", (err) => finish({ kind: "network_error", errorMessage: err.message }));
          return;
        }
        res.resume();
        finish({ kind: "response", status });
      }
    );

    const onAbort = () => {
      req.destroy();
      finish({ kind: "network_error", errorMessage: "aborted" });
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    req.on("timeout", () => {
      req.destroy();
      finish({
        kind: "network_error",
        errorMessage: `probe timed out after ${HTTP_PROBE_TIMEOUT_MS}ms`,
      });
    });
    req.on("error", (err) => {
      finish({ kind: "network_error", errorMessage: err.message });
    });
    req.end();
  });
}

function statusMatches(status: number, expectedStatus?: number): boolean {
  if (expectedStatus !== undefined) return status === expectedStatus;
  return status >= 200 && status < 400;
}

/** Evaluate a single readiness snapshot using the explicit readiness state machine. */
export async function probeAppReadiness(
  target: AppTarget,
  options: { path?: string; expectedStatus?: number; signal?: AbortSignal } = {}
): Promise<ReadinessSnapshot> {
  const base = {
    name: target.name,
    hostname: target.hostname,
    url: target.url,
    stateDir: target.stateDir,
    proxyPort: target.proxyPort,
    tls: target.tls,
  };

  const opened = openTrustedStateDir(target.stateDir);
  if (opened.status === "missing") {
    return {
      ...base,
      phase: "waiting_for_route",
      ready: false,
      detail: `No active route for ${target.hostname}.`,
    };
  }
  if (opened.status !== "ok") {
    throw new Error(`Cannot use state directory ${target.stateDir}: ${opened.error}`);
  }
  opened.handle.close();

  const route = new RouteStore(target.stateDir).findActiveRoute(target.hostname);
  if (!route) {
    return {
      ...base,
      phase: "waiting_for_route",
      ready: false,
      detail: `No active route for ${target.hostname}.`,
    };
  }

  const routeState = classifyRoute(route);
  const routeInfo = {
    ...base,
    port: route.port,
    pid: route.pid,
    routeState,
  };

  if (!isValidTcpPort(route.port) || !(await isPortListening(route.port))) {
    return {
      ...routeInfo,
      phase: "waiting_for_listener",
      ready: false,
      detail: `Route ${target.hostname} is registered on port ${route.port}, waiting for a listener.`,
    };
  }

  if (options.path === undefined) {
    return {
      ...routeInfo,
      phase: "listening",
      ready: true,
      detail: `${target.hostname} is listening on port ${route.port}.`,
    };
  }

  const probe = await probeHttpThroughProxy(target, options.path, options.signal);
  if (probe.kind === "not_proxy") {
    return {
      ...routeInfo,
      phase: "waiting_for_proxy",
      ready: false,
      detail: `Portless proxy is not responding on port ${target.proxyPort}.`,
    };
  }
  if (probe.kind === "network_error") {
    const proxyUp = await isProxyRunning(target.proxyPort, target.tls);
    if (!proxyUp) {
      return {
        ...routeInfo,
        phase: "waiting_for_proxy",
        ready: false,
        detail: `Portless proxy is not running on port ${target.proxyPort}.`,
      };
    }
    return {
      ...routeInfo,
      phase: "waiting_for_http",
      ready: false,
      detail: `GET ${options.path} failed: ${probe.errorMessage ?? "connection error"}.`,
    };
  }

  const status = probe.status ?? 0;
  if (statusMatches(status, options.expectedStatus)) {
    return {
      ...routeInfo,
      phase: "ready",
      ready: true,
      httpStatus: status,
      detail: `${target.hostname}${options.path} responded with HTTP ${status}.`,
    };
  }

  const expectedLabel =
    options.expectedStatus !== undefined ? String(options.expectedStatus) : "2xx/3xx";
  const reason = probe.proxyError ? ` (${probe.proxyError})` : "";
  return {
    ...routeInfo,
    phase: "waiting_for_http",
    ready: false,
    httpStatus: status,
    detail: `GET ${options.path} returned HTTP ${status}${reason}, expected ${expectedLabel}.`,
  };
}

function snapshotKey(snapshot: ReadinessSnapshot): string {
  return [
    snapshot.phase,
    snapshot.hostname,
    snapshot.port ?? "",
    snapshot.httpStatus ?? "",
    snapshot.detail,
  ].join("|");
}

function sleepUntilWake(
  ms: number,
  signal: AbortSignal | undefined,
  registerWake: (wake: () => void) => () => void
): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted || ms <= 0) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unregister();
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const unregister = registerWake(finish);
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

/**
 * Wait until a Portless app reaches `listening` (or `ready` when `path` is set),
 * timeout elapses, or `signal` aborts. Never alters or stops the app.
 */
export async function waitForAppReadiness(options: ReadinessOptions): Promise<ReadinessWaitResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;

  let watchedDir: string | null = null;
  let stopWatch: (() => void) | null = null;
  const waiters = new Set<() => void>();

  const wakeAll = () => {
    for (const wake of waiters) wake();
  };

  const closeWatcher = () => {
    if (stopWatch) {
      stopWatch();
      stopWatch = null;
      watchedDir = null;
    }
  };

  const syncWatcher = (stateDir: string) => {
    if (watchedDir === stateDir && stopWatch) return;
    closeWatcher();
    if (!fs.existsSync(stateDir)) return;
    const opened = openTrustedStateDir(stateDir);
    if (opened.status !== "ok") return;
    opened.handle.close();
    try {
      stopWatch = new RouteStore(stateDir).watch(wakeAll);
      watchedDir = stateDir;
    } catch {
      stopWatch = null;
      watchedDir = null;
    }
  };

  let lastKey: string | null = null;

  try {
    for (;;) {
      if (options.signal?.aborted) {
        const err = new Error("Readiness wait cancelled");
        err.name = "AbortError";
        throw err;
      }

      const target = await resolveAppTarget({
        name: options.name,
        cwd: options.cwd,
        noWorktree: options.noWorktree,
      });
      syncWatcher(target.stateDir);

      const snapshot = await probeAppReadiness(target, {
        path: options.path,
        expectedStatus: options.expectedStatus,
        signal: options.signal,
      });

      if (options.signal?.aborted) {
        const err = new Error("Readiness wait cancelled");
        err.name = "AbortError";
        throw err;
      }

      const key = snapshotKey(snapshot);
      if (key !== lastKey) {
        lastKey = key;
        options.onStateChange?.(snapshot);
      }

      if (snapshot.ready) {
        return {
          ...snapshot,
          elapsedMs: Date.now() - startedAt,
          timedOut: false,
        };
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return {
          ...snapshot,
          elapsedMs: Date.now() - startedAt,
          timedOut: true,
        };
      }

      await sleepUntilWake(Math.min(pollIntervalMs, remaining), options.signal, (wake) => {
        waiters.add(wake);
        return () => waiters.delete(wake);
      });
    }
  } finally {
    closeWatcher();
    waiters.clear();
  }
}
