/**
 * Explicit app readiness state machine over Portless's route store, proxy
 * discovery, loopback port probes, and hostname resolution.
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
import { classifyRoute, lazyRouteState, RouteStore, type RouteState } from "./routes.js";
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
  ready: boolean;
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
const DEFAULT_POLL_INTERVAL_MS = 250,
  HTTP_PROBE_TIMEOUT_MS = 2_000,
  MAX_ERROR_BODY_BYTES = 2048;

function requestedTlds(): string[] | undefined {
  const raw = process.env.PORTLESS_TLD?.trim();
  if (!raw) return undefined;
  try {
    return parseTldList(raw, "PORTLESS_TLD");
  } catch {
    return undefined;
  }
}

function abortError(): Error {
  const error = new Error("Readiness wait cancelled");
  error.name = "AbortError";
  return error;
}

function pendingSnapshot(target: AppTarget): ReadinessSnapshot {
  return {
    ...target,
    phase: "waiting_for_route",
    ready: false,
    detail: `Waiting for ${target.hostname}.`,
  };
}

/** Resolve an app name to its active Portless hostname, URL, and proxy settings. */
export async function resolveAppTarget(options: {
  name: string;
  cwd?: string;
  noWorktree?: boolean;
}): Promise<AppTarget> {
  const cwd = options.cwd ?? process.cwd();
  const appConfig = options.noWorktree ? null : loadEffectiveAppConfig(cwd);
  const worktree = resolveWorktreeNaming({
    cwd,
    config: appConfig?.worktree,
    override: options.noWorktree ? null : undefined,
  });
  const state = await discoverState();
  const tlds = normalizeTlds(selectAppTlds(state.tlds, requestedTlds()));
  const base = composeHostname(stripTld(options.name, [...tlds, DEFAULT_TLD]), worktree);
  const hostname = parseHostnames(base, tlds)[0]!;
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

function parseProxyError(chunks: Buffer[]): string | undefined {
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      error?: unknown;
      message?: unknown;
    };
    if (typeof parsed.error !== "string") return undefined;
    return typeof parsed.message === "string" && parsed.message.length > 0
      ? `${parsed.error}: ${parsed.message}`
      : parsed.error;
  } catch {
    return undefined;
  }
}

function probeHttpThroughProxy(
  target: AppTarget,
  probePath: string,
  signal: AbortSignal | undefined,
  timeoutMs: number
): Promise<HttpProbeOutcome> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ kind: "network_error", errorMessage: "aborted" });
      return;
    }
    let req: http.ClientRequest;
    let activeRes: http.IncomingMessage | undefined;
    let settled = false;
    try {
      req = (target.tls ? https.request : http.request)(
        {
          hostname: "127.0.0.1",
          port: target.proxyPort,
          path: probePath,
          method: "GET",
          agent: false,
          headers: {
            Host: target.hostname,
            Accept: "application/json, text/plain, */*",
            Connection: "close",
          },
          ...(target.tls ? { servername: target.hostname, rejectUnauthorized: false } : {}),
        },
        (res) => {
          activeRes = res;
          res.on("error", (error) =>
            finish({ kind: "network_error", errorMessage: error.message })
          );
          if (res.headers[PORTLESS_HEADER.toLowerCase()] !== "1") {
            finish({ kind: "not_proxy" });
            return;
          }
          const status = res.statusCode ?? 0;
          const json = String(res.headers["content-type"] ?? "")
            .toLowerCase()
            .includes("application/json");
          if (status < 400 || !json) {
            finish({ kind: "response", status });
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          const finishBody = () =>
            finish({ kind: "response", status, proxyError: parseProxyError(chunks) });
          res.on("data", (chunk: Buffer) => {
            const room = MAX_ERROR_BODY_BYTES - total;
            if (room <= 0) return;
            chunks.push(chunk.subarray(0, room));
            total += Math.min(chunk.length, room);
            if (total >= MAX_ERROR_BODY_BYTES) {
              finishBody();
            }
          });
          res.on("end", finishBody);
        }
      );
    } catch (error) {
      resolve({
        kind: "network_error",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const finish = (outcome: HttpProbeOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      signal?.removeEventListener("abort", onAbort);
      activeRes?.destroy();
      req.destroy();
      resolve(outcome);
    };
    const onAbort = () => {
      finish({ kind: "network_error", errorMessage: "aborted" });
    };
    const deadlineTimer = setTimeout(() => {
      finish({ kind: "network_error", errorMessage: `probe timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    req.on("error", (error) => finish({ kind: "network_error", errorMessage: error.message }));
    req.end();
  });
}

/** Evaluate a single readiness snapshot using the explicit readiness state machine. */
export async function probeAppReadiness(
  target: AppTarget,
  options: { path?: string; expectedStatus?: number; signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<ReadinessSnapshot> {
  const base = pendingSnapshot(target);
  const opened = openTrustedStateDir(target.stateDir);
  if (opened.status === "missing")
    return { ...base, detail: `No active route for ${target.hostname}.` };
  if (opened.status !== "ok") {
    throw new Error(`Cannot use state directory ${target.stateDir}: ${opened.error}`);
  }
  opened.handle.close();

  const route = new RouteStore(target.stateDir).findActiveRoute(target.hostname);
  if (!route) return { ...base, detail: `No active route for ${target.hostname}.` };
  const info = { ...base, port: route.port, pid: route.pid, routeState: classifyRoute(route) };
  const state = (phase: ReadinessPhase, detail: string, extra: Partial<ReadinessSnapshot> = {}) =>
    ({ ...info, phase, detail, ...extra }) as ReadinessSnapshot;

  const validPort = Number.isInteger(route.port) && route.port >= 1 && route.port <= 65535;
  if (!validPort || !(await isPortListening(route.port))) {
    const lazy = lazyRouteState(route);
    if (lazy === "idle" && validPort) {
      // A lazy route starts its command on the first request through the
      // proxy. The app is not listening, so this request never reaches it;
      // the proxy only wakes the command and answers that it is starting.
      await probeHttpThroughProxy(
        target,
        options.path ?? "/",
        options.signal,
        options.timeoutMs ?? HTTP_PROBE_TIMEOUT_MS
      );
      return state(
        "waiting_for_listener",
        `Route ${target.hostname} is lazy on port ${route.port}; requested its start, waiting for a listener.`
      );
    }
    if (lazy === "starting") {
      return state(
        "waiting_for_listener",
        `Route ${target.hostname} is starting on port ${route.port}, waiting for a listener.`
      );
    }
    const detail = `Route ${target.hostname} is registered on port ${route.port}, waiting for a listener.`;
    return state("waiting_for_listener", detail);
  }
  if (options.path === undefined) {
    return state("listening", `${target.hostname} is listening on port ${route.port}.`, {
      ready: true,
    });
  }

  const probe = await probeHttpThroughProxy(
    target,
    options.path,
    options.signal,
    options.timeoutMs ?? HTTP_PROBE_TIMEOUT_MS
  );
  if (probe.kind === "not_proxy") {
    return state(
      "waiting_for_proxy",
      `Portless proxy is not responding on port ${target.proxyPort}.`
    );
  }
  if (probe.kind === "network_error") {
    const cutShort =
      probe.errorMessage === "aborted" || probe.errorMessage?.startsWith("probe timed out");
    if (!cutShort && !(await isProxyRunning(target.proxyPort, target.tls))) {
      return state(
        "waiting_for_proxy",
        `Portless proxy is not running on port ${target.proxyPort}.`
      );
    }
    return state(
      "waiting_for_http",
      `GET ${options.path} failed: ${probe.errorMessage ?? "connection error"}.`
    );
  }

  const status = probe.status ?? 0;
  const matched =
    options.expectedStatus !== undefined
      ? status === options.expectedStatus
      : status >= 200 && status < 400;
  if (matched) {
    const detail = `${target.hostname}${options.path} responded with HTTP ${status}.`;
    return state("ready", detail, { ready: true, httpStatus: status });
  }
  const expected =
    options.expectedStatus !== undefined ? String(options.expectedStatus) : "2xx/3xx";
  const reason = probe.proxyError ? ` (${probe.proxyError})` : "";
  return state(
    "waiting_for_http",
    `GET ${options.path} returned HTTP ${status}${reason}, expected ${expected}.`,
    { httpStatus: status }
  );
}

function sleepUntilWake(
  ms: number,
  signal: AbortSignal,
  registerWake: (wake: () => void) => () => void
): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unregister();
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const unregister = registerWake(finish);
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/**
 * Wait until a Portless app reaches `listening` (or `ready` when `path` is set),
 * the timeout elapses, or `signal` aborts. Never alters or stops the app.
 */
export async function waitForAppReadiness(options: ReadinessOptions): Promise<ReadinessWaitResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;

  const waitAbort = new AbortController();
  let deadlineHit = false;
  const deadlineTimer = setTimeout(() => {
    deadlineHit = true;
    waitAbort.abort();
  }, timeoutMs);
  const onAbort = () => waitAbort.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });

  let watchedDir: string | null = null;
  let stopWatch: (() => void) | null = null;
  const waiters = new Set<() => void>();
  const wakeAll = () => {
    for (const wake of waiters) wake();
  };
  const closeWatcher = () => {
    if (!stopWatch) return;
    stopWatch();
    stopWatch = null;
    watchedDir = null;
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

  let lastSnapshot: ReadinessSnapshot | null = null;
  let lastKey: string | null = null;
  const timeoutResult = (): ReadinessWaitResult => ({
    ...lastSnapshot!,
    ready: false,
    elapsedMs: Date.now() - startedAt,
    timedOut: true,
  });

  try {
    for (;;) {
      if (options.signal?.aborted) throw abortError();
      const target = await resolveAppTarget({
        name: options.name,
        cwd: options.cwd,
        noWorktree: options.noWorktree,
      });
      lastSnapshot ??= pendingSnapshot(target);
      syncWatcher(target.stateDir);

      if (options.signal?.aborted) throw abortError();
      if (deadlineHit || Date.now() > deadline) return timeoutResult();

      const snapshot = await probeAppReadiness(target, {
        path: options.path,
        expectedStatus: options.expectedStatus,
        signal: waitAbort.signal,
        timeoutMs: Math.min(HTTP_PROBE_TIMEOUT_MS, Math.max(1, deadline - Date.now())),
      });
      lastSnapshot = snapshot;

      if (options.signal?.aborted) throw abortError();
      if (deadlineHit || Date.now() > deadline) return timeoutResult();

      const key = JSON.stringify(snapshot);
      if (key !== lastKey) {
        lastKey = key;
        options.onStateChange?.(snapshot);
      }
      if (snapshot.ready)
        return { ...snapshot, elapsedMs: Date.now() - startedAt, timedOut: false };

      const remaining = deadline - Date.now();
      if (remaining <= 0) return timeoutResult();
      await sleepUntilWake(Math.min(pollIntervalMs, remaining), waitAbort.signal, (wake) => {
        waiters.add(wake);
        return () => waiters.delete(wake);
      });
    }
  } finally {
    clearTimeout(deadlineTimer);
    options.signal?.removeEventListener("abort", onAbort);
    closeWatcher();
    waiters.clear();
  }
}
