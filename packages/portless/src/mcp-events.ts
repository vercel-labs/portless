/**
 * MCP Events state machine (`io.modelcontextprotocol/events`, SEP-3415 Beta)
 * with poll and push delivery for Portless route and app readiness changes.
 */

import { randomBytes } from "node:crypto";
import { discoverState } from "./cli-utils.js";
import { META_SUBSCRIPTION_ID } from "./mcp-tasks.js";
import { probeAppReadiness, resolveAppTarget, type ReadinessSnapshot } from "./readiness.js";
import {
  classifyRoute,
  lazyRouteState,
  RouteStore,
  type LazyRouteState,
  type RouteState,
} from "./routes.js";
import { openTrustedStateDir } from "./state-dir.js";
import { formatUrl } from "./utils.js";

/** Extension identifier, capability, and JSON-RPC codes defined by SEP-3415. */
export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";
export const EVENTS_EXTENSION_CAPABILITY = { listChanged: false };
export const ERROR_EVENT_NOT_FOUND = -32023;
export const ERROR_EVENT_UNSUPPORTED = -32026;
export const ERROR_EVENT_RESOURCE_EXHAUSTED = -32025;

/** Default and bounded timing for polls, heartbeats, and monitor idle expiry. */
export const DEFAULT_NEXT_POLL_MS = 1000;
export const DEFAULT_HEARTBEAT_MS = 30_000;
export const MIN_HEARTBEAT_MS = 1_000;
export const MAX_HEARTBEAT_MS = 300_000;

const PAGE_SIZE = 64,
  MAX_BUFFERED_EVENTS = 256,
  DEFAULT_MAX_EVENTS = 64;
const STREAM_POLL_MS = 250,
  WATCHER_RETRY_POLL_MS = 500,
  MAX_CONCURRENT_STREAMS = 32,
  MAX_MONITORS = 32;
const MONITOR_IDLE_TTL_MS = 60_000,
  CURSOR_PATTERN = /^([0-9a-f]{8}):(\d+)$/;

/** Error raised by Events operations with a JSON-RPC error code. */
export class EventProtocolError extends Error {
  constructor(
    public code: number,
    message: string,
    public data?: unknown
  ) {
    super(message);
    this.name = "EventProtocolError";
  }
}

/** Delivery modes, type descriptor, and occurrence shape for the Events extension. */
export type EventDeliveryMode = "poll" | "push";
export interface EventTypeDescriptor {
  name: string;
  description: string;
  delivery: EventDeliveryMode[];
  inputSchema: Record<string, unknown>;
  payloadSchema: Record<string, unknown>;
}
export interface EventOccurrence {
  eventId: string;
  name: string;
  timestamp: string;
  data: Record<string, unknown>;
  cursor: string;
}

/** Event types Portless serves over the Events extension. */
export const EVENT_TYPES: EventTypeDescriptor[] = [
  {
    name: "route_changed",
    description: "Fires when a Portless route is added, updated or removed.",
    delivery: ["poll", "push"],
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1 },
        cwd: { type: "string", minLength: 1 },
        noWorktree: { type: "boolean" },
      },
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      required: ["change", "hostname"],
      properties: {
        change: { type: "string", enum: ["added", "updated", "removed"] },
        hostname: { type: "string" },
        url: { type: "string" },
        port: { type: "integer" },
        pid: { type: "integer" },
        routeState: {
          type: "string",
          enum: ["active", "live-missing-dir", "dead", "stale-with-share"],
        },
        lazy: { type: "string", enum: ["idle", "starting"] },
      },
    },
  },
  {
    name: "app_readiness_changed",
    description: "Fires when a Portless app's readiness state transitions.",
    delivery: ["poll", "push"],
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", minLength: 1 },
        path: { type: "string", pattern: "^/\\S*$" },
        expectedStatus: { type: "integer", minimum: 100, maximum: 599 },
        cwd: { type: "string", minLength: 1 },
        noWorktree: { type: "boolean" },
      },
      dependentRequired: { expectedStatus: ["path"] },
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      required: ["state", "ready", "name", "hostname", "url", "detail"],
      properties: {
        previousState: { type: "string" },
        state: { type: "string" },
        ready: { type: "boolean" },
        name: { type: "string" },
        hostname: { type: "string" },
        url: { type: "string" },
        port: { type: "integer" },
        httpStatus: { type: "integer" },
        detail: { type: "string" },
      },
    },
  },
];

type Timer = ReturnType<typeof setTimeout>;
type ArgKind = "string" | "path" | "boolean" | "integer";
interface RouteSnapshot {
  port: number;
  pid?: number;
  upstream: string;
  routeState: RouteState;
  lazy?: LazyRouteState;
  url: string;
}
interface Monitor {
  key: string;
  name: string;
  args: Record<string, unknown>;
  generation: string;
  seq: number;
  currentCursor: string;
  buffer: EventOccurrence[];
  subscribers: Set<(occurrence: EventOccurrence) => void>;
  inFlightRefresh: Promise<void> | null;
  stopWatch: (() => void) | null;
  watchedDir: string | null;
  lastDir: string | null;
  retryTimer: Timer | null;
  pollTimer: Timer | null;
  idleTimer: Timer | null;
  baselined: boolean;
  previousRoutes: Map<string, RouteSnapshot>;
  routeFilter: string | null;
  readinessKey: string | null;
  readinessPhase: ReadinessSnapshot["phase"] | null;
  abort: AbortController;
  closed: boolean;
}
interface StreamRecord {
  subscriptionId: string | number;
  unsubscribe: () => void;
  heartbeat: ReturnType<typeof setInterval>;
}
interface EventSelection {
  events: EventOccurrence[];
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
}

const ARG_RULES: Record<string, { required?: string[]; optional?: Record<string, ArgKind> }> = {
  route_changed: { optional: { name: "string", cwd: "string", noWorktree: "boolean" } },
  app_readiness_changed: {
    required: ["name"],
    optional: {
      name: "string",
      path: "path",
      expectedStatus: "integer",
      cwd: "string",
      noWorktree: "boolean",
    },
  },
};

function fail(message: string): never {
  throw new EventProtocolError(-32602, message);
}
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function subscriptionKey(id: string | number): string {
  return `${typeof id}:${String(id)}`;
}
function parseCursor(cursor: string): { generation: string; seq: number } | null {
  const match = CURSOR_PATTERN.exec(cursor);
  return match ? { generation: match[1]!, seq: Number(match[2]) } : null;
}
function canonicalArguments(args: Record<string, unknown>): string {
  return JSON.stringify(
    Object.keys(args)
      .sort()
      .map((key) => [key, args[key]])
  );
}
function appOptions(args: Record<string, unknown>): {
  name: string;
  cwd?: string;
  noWorktree?: boolean;
} {
  return {
    name: String(args.name),
    ...(typeof args.cwd === "string" ? { cwd: args.cwd } : {}),
    ...(args.noWorktree === true ? { noWorktree: true } : {}),
  };
}
function validateValue(key: string, kind: ArgKind, value: unknown): unknown {
  if (kind === "boolean")
    return typeof value === "boolean" ? value : fail(`Argument ${key} must be a boolean`);
  if (kind === "integer")
    return typeof value === "number" &&
      Number.isInteger(value) &&
      value >= (key === "expectedStatus" ? 100 : 1) &&
      value <= (key === "expectedStatus" ? 599 : Infinity)
      ? value
      : fail(`Argument ${key} is out of range`);
  if (typeof value !== "string" || value.length === 0 || value.includes("\0"))
    fail(`Argument ${key} must be a non-empty string`);
  if (kind === "path" && (!value.startsWith("/") || /\s/.test(value)))
    fail(`Argument ${key} must start with / and contain no whitespace`);
  return value;
}
function lookupEventType(name: unknown): EventTypeDescriptor {
  if (typeof name !== "string" || name.length === 0) fail("Event name must be a non-empty string");
  const descriptor = EVENT_TYPES.find((event) => event.name === name);
  if (descriptor) return descriptor;
  throw new EventProtocolError(ERROR_EVENT_NOT_FOUND, `Unknown event: ${name}`, { kind: "event" });
}
function validateArguments(name: string, input: unknown): Record<string, unknown> {
  const source = input === undefined ? {} : input;
  if (!isPlainObject(source)) fail("Event arguments must be an object");
  const rules = ARG_RULES[name]!,
    output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    const kind = rules.optional?.[key];
    if (!kind) fail(`Unknown argument: ${key}`);
    output[key] = validateValue(key, kind, value);
  }
  for (const key of rules.required ?? [])
    if (!(key in output)) fail(`Missing required argument: ${key}`);
  if (output.expectedStatus !== undefined && output.path === undefined)
    fail("expectedStatus requires path");
  return output;
}
function requireParams(params: unknown): Record<string, unknown> {
  if (!isPlainObject(params)) fail("Event request params must be an object");
  return params;
}
function parseCursorField(source: Record<string, unknown>): string | null {
  const cursor = source.cursor;
  if (cursor == null) return null;
  return typeof cursor === "string" ? cursor : fail("cursor must be a string or null");
}
function optionalNumber(source: Record<string, unknown>, key: string): number | undefined {
  const value = source[key];
  if (value === undefined) return undefined;
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fail(`${key} must be a non-negative number`);
}
function optionalMaxEvents(source: Record<string, unknown>): number {
  const value = source.maxEvents;
  if (value === undefined) return DEFAULT_MAX_EVENTS;
  return typeof value === "number" && Number.isInteger(value) && value >= 1
    ? value
    : fail("maxEvents must be a positive integer");
}
function parseHeartbeat(source: Record<string, unknown>): number {
  const value = source.heartbeatMs;
  if (value === undefined) return DEFAULT_HEARTBEAT_MS;
  if (typeof value !== "number" || !Number.isFinite(value)) fail("heartbeatMs must be a number");
  return Math.min(MAX_HEARTBEAT_MS, Math.max(MIN_HEARTBEAT_MS, value));
}
function parseRequest(params: unknown) {
  const source = requireParams(params),
    descriptor = lookupEventType(source.name);
  return {
    source,
    descriptor,
    args: validateArguments(descriptor.name, source.arguments),
    cursor: parseCursorField(source),
  };
}

/** Create an in-memory Events manager backed by Portless route and readiness state. */
export function createEventManager(
  options: { emit?: (message: Record<string, unknown>) => void; now?: () => number } = {}
) {
  const emit = options.emit ?? (() => {}),
    now = options.now ?? (() => Date.now());
  const monitors = new Map<string, Monitor>(),
    streams = new Map<string, StreamRecord>();
  let pendingStreams = 0;
  const iso = (ms: number) => new Date(ms).toISOString();
  const clearTimer = (timer: Timer | null) => {
    if (timer) clearTimeout(timer);
    return null;
  };
  const notify = (method: string, params: Record<string, unknown>) =>
    emit({ jsonrpc: "2.0", method, params });
  function record(monitor: Monitor, data: Record<string, unknown>): void {
    const cursor = `${monitor.generation}:${monitor.seq++}`;
    const occurrence: EventOccurrence = {
      eventId: cursor,
      name: monitor.name,
      timestamp: iso(now()),
      data,
      cursor,
    };
    monitor.buffer.push(occurrence);
    if (monitor.buffer.length > MAX_BUFFERED_EVENTS) monitor.buffer.shift();
    monitor.currentCursor = cursor;
    for (const subscriber of monitor.subscribers) subscriber(occurrence);
  }
  function closeWatcher(monitor: Monitor): void {
    monitor.retryTimer = clearTimer(monitor.retryTimer);
    monitor.stopWatch?.();
    monitor.stopWatch = null;
    monitor.watchedDir = null;
  }
  function retire(monitor: Monitor): void {
    if (monitor.closed || monitor.subscribers.size > 0) return;
    monitor.closed = true;
    monitor.abort.abort();
    closeWatcher(monitor);
    monitor.pollTimer = clearTimer(monitor.pollTimer);
    monitor.idleTimer = clearTimer(monitor.idleTimer);
    monitors.delete(monitor.key);
  }
  function touchIdle(monitor: Monitor): void {
    monitor.idleTimer = clearTimer(monitor.idleTimer);
    if (monitor.closed || monitor.subscribers.size > 0) return;
    monitor.idleTimer = setTimeout(() => retire(monitor), MONITOR_IDLE_TTL_MS);
    monitor.idleTimer.unref?.();
  }
  function scheduleWatcherRetry(monitor: Monitor): void {
    if (monitor.closed || monitor.retryTimer || monitor.stopWatch) return;
    monitor.retryTimer = setTimeout(() => {
      monitor.retryTimer = null;
      if (!monitor.closed && monitor.lastDir) {
        syncWatcher(monitor, monitor.lastDir);
        void refresh(monitor).catch(() => {});
      }
    }, WATCHER_RETRY_POLL_MS);
    monitor.retryTimer.unref?.();
  }
  function syncWatcher(monitor: Monitor, dir: string): void {
    monitor.lastDir = dir;
    if (monitor.watchedDir === dir && monitor.stopWatch) return;
    closeWatcher(monitor);
    if (monitor.closed) return;
    const opened = openTrustedStateDir(dir);
    if (opened.status !== "ok") {
      scheduleWatcherRetry(monitor);
      return;
    }
    opened.handle.close();
    try {
      monitor.stopWatch = new RouteStore(dir).watch(() => void refresh(monitor).catch(() => {}));
      monitor.watchedDir = dir;
    } catch {
      monitor.stopWatch = null;
      monitor.watchedDir = null;
      scheduleWatcherRetry(monitor);
    }
  }
  const matchesRoute = (monitor: Monitor, hostname: string) =>
    monitor.routeFilter !== null
      ? hostname === monitor.routeFilter
      : typeof monitor.args.name !== "string" ||
        hostname === monitor.args.name ||
        hostname.startsWith(`${monitor.args.name}.`);
  const routePayload = (route: RouteSnapshot) => ({
    url: route.url,
    port: route.port,
    ...(route.pid !== undefined ? { pid: route.pid } : {}),
    routeState: route.routeState,
    ...(route.lazy !== undefined ? { lazy: route.lazy } : {}),
  });
  function applyRouteChanges(monitor: Monitor, next: Map<string, RouteSnapshot>): void {
    for (const [hostname, route] of next) {
      if (!matchesRoute(monitor, hostname)) continue;
      const previous = monitor.previousRoutes.get(hostname);
      if (!previous) record(monitor, { change: "added", hostname, ...routePayload(route) });
      else if (
        previous.port !== route.port ||
        previous.pid !== route.pid ||
        previous.upstream !== route.upstream ||
        previous.routeState !== route.routeState ||
        previous.lazy !== route.lazy
      )
        record(monitor, { change: "updated", hostname, ...routePayload(route) });
    }
    for (const [hostname, route] of monitor.previousRoutes)
      if (!next.has(hostname) && matchesRoute(monitor, hostname))
        record(monitor, { change: "removed", hostname, ...routePayload(route) });
    monitor.previousRoutes = next;
  }
  async function refreshRoutes(monitor: Monitor): Promise<void> {
    let dir: string, proxyPort: number, tls: boolean;
    if (typeof monitor.args.name === "string") {
      const target = await resolveAppTarget(appOptions(monitor.args));
      if (monitor.closed) return;
      monitor.routeFilter = target.hostname;
      dir = target.stateDir;
      proxyPort = target.proxyPort;
      tls = target.tls;
    } else {
      const state = await discoverState();
      if (monitor.closed) return;
      monitor.routeFilter = null;
      dir = state.dir;
      proxyPort = state.port;
      tls = state.tls;
    }
    const next = new Map<string, RouteSnapshot>();
    for (const route of new RouteStore(dir).loadRoutes())
      next.set(route.hostname, {
        port: route.port,
        ...(route.pid !== undefined ? { pid: route.pid } : {}),
        upstream: route.upstream
          ? `${route.upstream.tls === true ? "https" : "http"}://${route.upstream.host ?? "127.0.0.1"}`
          : "",
        routeState: classifyRoute(route),
        ...(route.lazy !== undefined ? { lazy: lazyRouteState(route) } : {}),
        url: formatUrl(route.hostname, proxyPort, tls),
      });
    if (monitor.closed) return;
    if (monitor.baselined) applyRouteChanges(monitor, next);
    else {
      monitor.baselined = true;
      monitor.previousRoutes = next;
    }
    syncWatcher(monitor, dir);
  }
  async function refreshReadiness(monitor: Monitor): Promise<void> {
    const target = await resolveAppTarget(appOptions(monitor.args));
    if (monitor.closed) return;
    const snapshot = await probeAppReadiness(target, {
      ...(typeof monitor.args.path === "string" ? { path: monitor.args.path } : {}),
      ...(typeof monitor.args.expectedStatus === "number"
        ? { expectedStatus: monitor.args.expectedStatus }
        : {}),
      signal: monitor.abort.signal,
    });
    if (monitor.closed) return;
    const key = [snapshot.phase, snapshot.port ?? "", snapshot.httpStatus ?? ""].join("|");
    if (!monitor.baselined) monitor.baselined = true;
    else if (monitor.readinessKey !== key)
      record(monitor, {
        ...(monitor.readinessPhase ? { previousState: monitor.readinessPhase } : {}),
        state: snapshot.phase,
        ready: snapshot.ready,
        name: snapshot.name,
        hostname: snapshot.hostname,
        url: snapshot.url,
        ...(snapshot.port !== undefined ? { port: snapshot.port } : {}),
        ...(snapshot.httpStatus !== undefined ? { httpStatus: snapshot.httpStatus } : {}),
        detail: snapshot.detail,
      });
    monitor.readinessKey = key;
    monitor.readinessPhase = snapshot.phase;
    syncWatcher(monitor, target.stateDir);
  }
  function refresh(monitor: Monitor): Promise<void> {
    if (monitor.closed) return Promise.resolve();
    if (monitor.inFlightRefresh) return monitor.inFlightRefresh;
    const run = (
      monitor.name === "route_changed" ? refreshRoutes(monitor) : refreshReadiness(monitor)
    ).finally(() => {
      monitor.inFlightRefresh = null;
    });
    monitor.inFlightRefresh = run;
    return run;
  }
  function startPolling(monitor: Monitor): void {
    if (
      monitor.closed ||
      monitor.pollTimer ||
      monitor.subscribers.size === 0 ||
      monitor.name !== "app_readiness_changed"
    )
      return;
    monitor.pollTimer = setTimeout(() => {
      monitor.pollTimer = null;
      void refresh(monitor)
        .catch(() => {})
        .then(() => startPolling(monitor));
    }, STREAM_POLL_MS);
    monitor.pollTimer.unref?.();
  }
  function addSubscriber(
    monitor: Monitor,
    listener: (occurrence: EventOccurrence) => void
  ): () => void {
    monitor.subscribers.add(listener);
    monitor.idleTimer = clearTimer(monitor.idleTimer);
    if (monitor.lastDir) syncWatcher(monitor, monitor.lastDir);
    startPolling(monitor);
    return () => {
      monitor.subscribers.delete(listener);
      if (monitor.subscribers.size > 0) return;
      monitor.pollTimer = clearTimer(monitor.pollTimer);
      touchIdle(monitor);
    };
  }
  function getMonitor(name: string, args: Record<string, unknown>): Monitor {
    const key = `${name}|${canonicalArguments(args)}`;
    const existing = monitors.get(key);
    if (existing) {
      touchIdle(existing);
      return existing;
    }
    if (monitors.size >= MAX_MONITORS)
      for (const candidate of monitors.values())
        if (candidate.subscribers.size === 0) {
          retire(candidate);
          break;
        }
    const generation = randomBytes(4).toString("hex");
    const monitor: Monitor = {
      key,
      name,
      args,
      generation,
      seq: 1,
      currentCursor: `${generation}:0`,
      buffer: [],
      subscribers: new Set(),
      inFlightRefresh: null,
      stopWatch: null,
      watchedDir: null,
      lastDir: null,
      retryTimer: null,
      pollTimer: null,
      idleTimer: null,
      baselined: false,
      previousRoutes: new Map(),
      routeFilter: null,
      readinessKey: null,
      readinessPhase: null,
      abort: new AbortController(),
      closed: false,
    };
    monitors.set(key, monitor);
    touchIdle(monitor);
    return monitor;
  }
  function selectEvents(
    monitor: Monitor,
    after: string,
    maxAgeMs: number | undefined,
    maxEvents: number
  ): EventSelection {
    const parsed = parseCursor(after),
      last = monitor.seq - 1;
    const oldest = parseCursor(monitor.buffer[0]?.cursor ?? "")?.seq ?? last + 1;
    const truncated =
      !parsed ||
      parsed.generation !== monitor.generation ||
      parsed.seq < oldest - 1 ||
      parsed.seq > last;
    const pending = truncated
      ? [...monitor.buffer]
      : monitor.buffer.filter(
          (occurrence) => (parseCursor(occurrence.cursor)?.seq ?? 0) > (parsed?.seq ?? 0)
        );
    const recent =
      maxAgeMs === undefined
        ? pending
        : pending.filter((occurrence) => now() - Date.parse(occurrence.timestamp) <= maxAgeMs);
    const expired = maxAgeMs !== undefined && recent.length < pending.length;
    const events = recent.slice(0, maxEvents);
    const cursor =
      events.length > 0
        ? events[events.length - 1]!.cursor
        : truncated || expired
          ? monitor.currentCursor
          : after;
    return {
      events,
      cursor,
      truncated: truncated || expired,
      hasMore: recent.length > events.length,
    };
  }
  function closeStream(id: string | number, complete: boolean): boolean {
    const key = subscriptionKey(id),
      stream = streams.get(key);
    if (!stream) return false;
    streams.delete(key);
    clearInterval(stream.heartbeat);
    stream.unsubscribe();
    if (complete)
      emit({
        jsonrpc: "2.0",
        id: stream.subscriptionId,
        result: {
          resultType: "complete",
          _meta: { [META_SUBSCRIPTION_ID]: stream.subscriptionId },
        },
      });
    return true;
  }

  return {
    listEvents(cursor?: unknown): Record<string, unknown> {
      if (
        cursor != null &&
        (typeof cursor !== "string" || !/^\d+$/.test(cursor) || Number(cursor) > EVENT_TYPES.length)
      )
        fail("Invalid events/list cursor");
      const start = Number(cursor ?? 0);
      return {
        events: EVENT_TYPES.slice(start, start + PAGE_SIZE).map((event) => ({ ...event })),
        ...(start + PAGE_SIZE < EVENT_TYPES.length
          ? { nextCursor: String(start + PAGE_SIZE) }
          : {}),
      };
    },
    async pollEvents(params: unknown): Promise<Record<string, unknown>> {
      const { source, descriptor, args, cursor } = parseRequest(params),
        monitor = getMonitor(descriptor.name, args);
      await refresh(monitor);
      touchIdle(monitor);
      const selection =
        cursor === null
          ? { events: [], cursor: monitor.currentCursor, truncated: false, hasMore: false }
          : selectEvents(
              monitor,
              cursor,
              optionalNumber(source, "maxAgeMs"),
              optionalMaxEvents(source)
            );
      return { ...selection, nextPollMs: DEFAULT_NEXT_POLL_MS };
    },
    async streamEvents(
      subscriptionId: string | number,
      params: unknown,
      signal?: AbortSignal
    ): Promise<Record<string, unknown> | null> {
      const { source, descriptor, args, cursor } = parseRequest(params);
      const maxAgeMs = optionalNumber(source, "maxAgeMs"),
        heartbeatMs = parseHeartbeat(source);
      closeStream(subscriptionId, false);
      if (streams.size + pendingStreams >= MAX_CONCURRENT_STREAMS)
        throw new EventProtocolError(
          ERROR_EVENT_RESOURCE_EXHAUSTED,
          `Maximum concurrent event streams (${MAX_CONCURRENT_STREAMS}) reached`,
          { limit: "streams", max: MAX_CONCURRENT_STREAMS }
        );
      pendingStreams += 1;
      try {
        const monitor = getMonitor(descriptor.name, args);
        await refresh(monitor);
        if (signal?.aborted || monitor.closed) return null;
        const selection: EventSelection =
          cursor === null
            ? { events: [], cursor: monitor.currentCursor, truncated: false, hasMore: false }
            : selectEvents(monitor, cursor, maxAgeMs, MAX_BUFFERED_EVENTS);
        const meta = { [META_SUBSCRIPTION_ID]: subscriptionId };
        const unsubscribe = addSubscriber(monitor, (occurrence) =>
          notify("notifications/events/event", { ...occurrence, _meta: meta })
        );
        const heartbeat = setInterval(
          () =>
            notify("notifications/events/heartbeat", {
              cursor: monitor.currentCursor,
              _meta: meta,
            }),
          heartbeatMs
        );
        heartbeat.unref?.();
        streams.set(subscriptionKey(subscriptionId), { subscriptionId, unsubscribe, heartbeat });
        notify("notifications/events/active", {
          cursor: selection.cursor,
          truncated: selection.truncated,
          heartbeatMs,
          _meta: meta,
        });
        for (const occurrence of selection.events)
          notify("notifications/events/event", { ...occurrence, _meta: meta });
        return { cursor: selection.cursor, truncated: selection.truncated, heartbeatMs };
      } finally {
        pendingStreams -= 1;
      }
    },
    cancelStream(
      subscriptionId: string | number,
      options: { sendComplete?: boolean } = {}
    ): boolean {
      return closeStream(subscriptionId, options.sendComplete === true);
    },
    shutdown(): void {
      for (const stream of [...streams.values()]) closeStream(stream.subscriptionId, true);
      for (const monitor of [...monitors.values()]) {
        monitor.closed = true;
        monitor.abort.abort();
        closeWatcher(monitor);
        monitor.pollTimer = clearTimer(monitor.pollTimer);
        monitor.idleTimer = clearTimer(monitor.idleTimer);
      }
      streams.clear();
      monitors.clear();
    },
  };
}
