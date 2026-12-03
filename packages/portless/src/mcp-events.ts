/**
 * MCP Events state machine (`io.modelcontextprotocol/events`, SEP-3415 Beta)
 * with poll and push delivery for Portless route and app readiness changes.
 */

import { discoverState } from "./cli-utils.js";
import { META_SUBSCRIPTION_ID } from "./mcp-tasks.js";
import { probeAppReadiness, resolveAppTarget, type ReadinessSnapshot } from "./readiness.js";
import { classifyRoute, RouteStore, type RouteState } from "./routes.js";
import { openTrustedStateDir } from "./state-dir.js";
import { formatUrl } from "./utils.js";

/** Extension identifier defined by SEP-3415. */
export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";

/** Server settings advertised for the Events extension. */
export const EVENTS_EXTENSION_CAPABILITY = { listChanged: false };

/** JSON-RPC code for an unknown event name. */
export const ERROR_EVENT_NOT_FOUND = -32023;

/** JSON-RPC code for a well-formed but unsupported Events request. */
export const ERROR_EVENT_UNSUPPORTED = -32026;

/** JSON-RPC code when an Events stream or subscription cap is reached. */
export const ERROR_EVENT_RESOURCE_EXHAUSTED = -32025;

/** Poll delay the server recommends when no events are available. */
export const DEFAULT_NEXT_POLL_MS = 1000;

/** Heartbeat interval used when the client suggests none. */
export const DEFAULT_HEARTBEAT_MS = 30_000;

/** Smallest heartbeat interval the server grants. */
export const MIN_HEARTBEAT_MS = 1_000;

/** Largest heartbeat interval the server grants. */
export const MAX_HEARTBEAT_MS = 300_000;

const PAGE_SIZE = 64;
const MAX_BUFFERED_EVENTS = 256;
const DEFAULT_MAX_EVENTS = 64;
const STREAM_POLL_MS = 250;
const WATCHER_RETRY_POLL_MS = 500;
const MAX_CONCURRENT_STREAMS = 32;
const MAX_MONITORS = 32;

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

/** Delivery modes the Events extension defines. */
export type EventDeliveryMode = "poll" | "push";

/** Descriptor returned by `events/list` for one event type. */
export interface EventTypeDescriptor {
  name: string;
  description: string;
  delivery: EventDeliveryMode[];
  inputSchema: Record<string, unknown>;
  payloadSchema: Record<string, unknown>;
}

/** One delivered occurrence of an event type. */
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
        name: { type: "string" },
        cwd: { type: "string" },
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
        name: { type: "string" },
        path: { type: "string", pattern: "^/\\S*$" },
        expectedStatus: { type: "integer", minimum: 100, maximum: 599 },
        cwd: { type: "string" },
        noWorktree: { type: "boolean" },
      },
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

type ArgumentRule = "string" | "path" | "boolean" | "integer";

interface ArgumentRules {
  required: Record<string, ArgumentRule>;
  optional: Record<string, ArgumentRule>;
}

const EVENT_ARGUMENT_RULES: Record<string, ArgumentRules> = {
  route_changed: {
    required: {},
    optional: { name: "string", cwd: "string", noWorktree: "boolean" },
  },
  app_readiness_changed: {
    required: { name: "string" },
    optional: {
      path: "path",
      expectedStatus: "integer",
      cwd: "string",
      noWorktree: "boolean",
    },
  },
};

interface RouteSnapshot {
  port: number;
  pid?: number;
  upstream: string;
  routeState: RouteState;
  url: string;
}

interface EventMonitor {
  name: string;
  args: Record<string, unknown>;
  buffer: EventOccurrence[];
  cursorSeq: number;
  currentCursor: string;
  subscribers: Set<(occurrence: EventOccurrence) => void>;
  pending: Promise<void>;
  refreshing: boolean;
  refreshQueued: boolean;
  stopWatch: (() => void) | null;
  watchedDir: string | null;
  lastKnownDir: string | null;
  watcherRetryTimer: ReturnType<typeof setInterval> | null;
  pollTimer: ReturnType<typeof setInterval> | null;
  baselined: boolean;
  previousRoutes: Map<string, RouteSnapshot>;
  routeFilterHostname: string | null;
  lastReadinessKey: string | null;
  lastReadinessPhase: ReadinessSnapshot["phase"] | null;
  lastAccessedAt: number;
  closed: boolean;
}

interface StreamRecord {
  subscriptionId: string | number;
  monitor: EventMonitor;
  unsubscribe: () => void;
  heartbeatTimer: ReturnType<typeof setInterval>;
}

interface EventSelection {
  events: EventOccurrence[];
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function subscriptionKey(subscriptionId: string | number): string {
  return `${typeof subscriptionId}:${String(subscriptionId)}`;
}

function cursorSequence(cursor: string): number | null {
  const match = /^evt_(\d+)$/.exec(cursor);
  return match ? Number(match[1]) : null;
}

function canonicalArguments(args: Record<string, unknown>): string {
  return JSON.stringify(
    Object.keys(args)
      .sort()
      .map((key) => [key, args[key]])
  );
}

function readinessKey(snapshot: ReadinessSnapshot): string {
  return [snapshot.phase, snapshot.port ?? "", snapshot.httpStatus ?? ""].join("|");
}

function validateArgumentValue(key: string, rule: ArgumentRule, value: unknown): unknown {
  switch (rule) {
    case "string":
      if (typeof value !== "string" || value.length === 0) {
        throw new EventProtocolError(-32602, `Argument ${key} must be a non-empty string`);
      }
      return value;
    case "path":
      if (
        typeof value !== "string" ||
        !value.startsWith("/") ||
        /\s/.test(value) ||
        value.includes("\0")
      ) {
        throw new EventProtocolError(
          -32602,
          `Argument ${key} must start with / and contain no whitespace`
        );
      }
      return value;
    case "boolean":
      if (typeof value !== "boolean") {
        throw new EventProtocolError(-32602, `Argument ${key} must be a boolean`);
      }
      return value;
    case "integer":
      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        (key === "expectedStatus" ? value < 100 || value > 599 : value <= 0)
      ) {
        throw new EventProtocolError(
          -32602,
          key === "expectedStatus"
            ? "Argument expectedStatus must be an integer between 100 and 599"
            : `Argument ${key} must be a positive integer`
        );
      }
      return value;
  }
}

function lookupEventType(name: unknown): EventTypeDescriptor {
  if (typeof name !== "string" || name.length === 0) {
    throw new EventProtocolError(-32602, "Event name must be a non-empty string");
  }
  const descriptor = EVENT_TYPES.find((event) => event.name === name);
  if (!descriptor) {
    throw new EventProtocolError(ERROR_EVENT_NOT_FOUND, `Unknown event: ${name}`, {
      kind: "event",
    });
  }
  return descriptor;
}

function validateArguments(name: string, input: unknown): Record<string, unknown> {
  const source = input === undefined ? {} : input;
  if (!isPlainObject(source)) {
    throw new EventProtocolError(-32602, "Event arguments must be an object");
  }
  const rules = EVENT_ARGUMENT_RULES[name];
  const allowed = { ...rules.required, ...rules.optional };
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    const rule = allowed[key];
    if (!rule) throw new EventProtocolError(-32602, `Unknown argument: ${key}`);
    output[key] = validateArgumentValue(key, rule, value);
  }
  for (const key of Object.keys(rules.required)) {
    if (!(key in output)) {
      throw new EventProtocolError(-32602, `Missing required argument: ${key}`);
    }
  }
  if (output.expectedStatus !== undefined && output.path === undefined) {
    throw new EventProtocolError(-32602, "expectedStatus requires path");
  }
  return output;
}

function requireParams(params: unknown): Record<string, unknown> {
  if (!isPlainObject(params)) {
    throw new EventProtocolError(-32602, "Event request params must be an object");
  }
  return params;
}

function parseCursorField(params: Record<string, unknown>): string | null {
  const cursor = params.cursor;
  if (cursor === undefined || cursor === null) return null;
  if (typeof cursor !== "string") {
    throw new EventProtocolError(-32602, "cursor must be a string or null");
  }
  return cursor;
}

function optionalNumber(params: Record<string, unknown>, key: string): number | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new EventProtocolError(-32602, `${key} must be a non-negative number`);
  }
  return value;
}

function optionalMaxEvents(params: Record<string, unknown>): number {
  const value = params.maxEvents;
  if (value === undefined) return DEFAULT_MAX_EVENTS;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new EventProtocolError(-32602, "maxEvents must be a positive integer");
  }
  return value;
}

function parseHeartbeat(params: Record<string, unknown>): number {
  const value = params.heartbeatMs;
  if (value === undefined) return DEFAULT_HEARTBEAT_MS;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new EventProtocolError(-32602, "heartbeatMs must be a number");
  }
  return Math.min(MAX_HEARTBEAT_MS, Math.max(MIN_HEARTBEAT_MS, value));
}

/** Create an in-memory Events manager backed by Portless route and readiness state. */
export function createEventManager(
  options: { emit?: (message: Record<string, unknown>) => void; now?: () => number } = {}
) {
  const emit = options.emit ?? (() => {});
  const now = options.now ?? (() => Date.now());
  const monitors = new Map<string, EventMonitor>();
  const streams = new Map<string, StreamRecord>();

  function iso(ms: number): string {
    return new Date(ms).toISOString();
  }

  function record(monitor: EventMonitor, data: Record<string, unknown>): EventOccurrence {
    const cursor = `evt_${monitor.cursorSeq}`;
    monitor.cursorSeq += 1;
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
    for (const notify of monitor.subscribers) notify(occurrence);
    return occurrence;
  }

  function clearWatcherRetry(monitor: EventMonitor): void {
    if (!monitor.watcherRetryTimer) return;
    clearInterval(monitor.watcherRetryTimer);
    monitor.watcherRetryTimer = null;
  }

  function closeWatcher(monitor: EventMonitor): void {
    clearWatcherRetry(monitor);
    if (!monitor.stopWatch) return;
    monitor.stopWatch();
    monitor.stopWatch = null;
    monitor.watchedDir = null;
  }

  function scheduleWatcherRetry(monitor: EventMonitor): void {
    if (monitor.closed || monitor.subscribers.size === 0 || monitor.watcherRetryTimer) return;
    monitor.watcherRetryTimer = setInterval(() => {
      if (monitor.closed || monitor.subscribers.size === 0 || monitor.stopWatch) {
        clearWatcherRetry(monitor);
        return;
      }
      void refresh(monitor).catch(() => {});
    }, WATCHER_RETRY_POLL_MS);
    monitor.watcherRetryTimer.unref?.();
  }

  function syncWatcher(monitor: EventMonitor, dir: string): void {
    monitor.lastKnownDir = dir;
    if (monitor.closed || monitor.subscribers.size === 0) {
      closeWatcher(monitor);
      return;
    }
    if (monitor.watchedDir === dir && monitor.stopWatch) {
      clearWatcherRetry(monitor);
      return;
    }
    closeWatcher(monitor);
    const opened = openTrustedStateDir(dir);
    if (opened.status !== "ok") {
      scheduleWatcherRetry(monitor);
      return;
    }
    opened.handle.close();
    try {
      monitor.stopWatch = new RouteStore(dir).watch(() => {
        void refresh(monitor).catch(() => {});
      });
      monitor.watchedDir = dir;
      clearWatcherRetry(monitor);
    } catch {
      monitor.stopWatch = null;
      monitor.watchedDir = null;
      scheduleWatcherRetry(monitor);
    }
  }

  function matchesRouteArguments(monitor: EventMonitor, hostname: string): boolean {
    if (monitor.routeFilterHostname !== null) {
      return hostname === monitor.routeFilterHostname;
    }
    const filter = monitor.args.name;
    if (typeof filter !== "string") return true;
    return hostname === filter || hostname.startsWith(`${filter}.`);
  }

  function routePayload(route: RouteSnapshot): Record<string, unknown> {
    return {
      url: route.url,
      port: route.port,
      ...(route.pid !== undefined ? { pid: route.pid } : {}),
      routeState: route.routeState,
    };
  }

  function applyRouteChanges(monitor: EventMonitor, next: Map<string, RouteSnapshot>): void {
    for (const [hostname, route] of next) {
      if (!matchesRouteArguments(monitor, hostname)) continue;
      const previous = monitor.previousRoutes.get(hostname);
      if (!previous) {
        record(monitor, { change: "added", hostname, ...routePayload(route) });
        continue;
      }
      if (
        previous.port !== route.port ||
        previous.pid !== route.pid ||
        previous.upstream !== route.upstream ||
        previous.routeState !== route.routeState
      ) {
        record(monitor, { change: "updated", hostname, ...routePayload(route) });
      }
    }
    for (const [hostname, route] of monitor.previousRoutes) {
      if (next.has(hostname)) continue;
      if (!matchesRouteArguments(monitor, hostname)) continue;
      record(monitor, { change: "removed", hostname, ...routePayload(route) });
    }
    monitor.previousRoutes = next;
  }

  async function refreshRoutes(monitor: EventMonitor): Promise<void> {
    let dir: string;
    let proxyPort: number;
    let tls: boolean;
    if (typeof monitor.args.name === "string") {
      const target = await resolveAppTarget({
        name: monitor.args.name,
        ...(typeof monitor.args.cwd === "string" ? { cwd: monitor.args.cwd } : {}),
        ...(monitor.args.noWorktree === true ? { noWorktree: true } : {}),
      });
      if (monitor.closed) return;
      monitor.routeFilterHostname = target.hostname;
      dir = target.stateDir;
      proxyPort = target.proxyPort;
      tls = target.tls;
    } else {
      const state = await discoverState();
      if (monitor.closed) return;
      monitor.routeFilterHostname = null;
      dir = state.dir;
      proxyPort = state.port;
      tls = state.tls;
    }

    const routes = new Map<string, RouteSnapshot>();
    const opened = openTrustedStateDir(dir);
    if (opened.status === "untrusted" || opened.status === "unreadable") {
      throw new Error(`Cannot use state directory ${dir}: ${opened.error}`);
    }
    if (opened.status === "ok") {
      opened.handle.close();
      for (const route of new RouteStore(dir).loadRoutes()) {
        routes.set(route.hostname, {
          port: route.port,
          ...(route.pid !== undefined ? { pid: route.pid } : {}),
          upstream: route.upstream
            ? `${route.upstream.tls === true ? "https" : "http"}://${route.upstream.host ?? "127.0.0.1"}`
            : "",
          routeState: classifyRoute(route),
          url: formatUrl(route.hostname, proxyPort, tls),
        });
      }
    }
    if (monitor.closed) return;
    if (monitor.baselined) {
      applyRouteChanges(monitor, routes);
    } else {
      monitor.baselined = true;
      monitor.previousRoutes = routes;
    }
    syncWatcher(monitor, dir);
  }

  async function refreshReadiness(monitor: EventMonitor): Promise<void> {
    const target = await resolveAppTarget({
      name: String(monitor.args.name),
      ...(typeof monitor.args.cwd === "string" ? { cwd: monitor.args.cwd } : {}),
      ...(monitor.args.noWorktree === true ? { noWorktree: true } : {}),
    });
    if (monitor.closed) return;
    const snapshot = await probeAppReadiness(target, {
      ...(typeof monitor.args.path === "string" ? { path: monitor.args.path } : {}),
      ...(typeof monitor.args.expectedStatus === "number"
        ? { expectedStatus: monitor.args.expectedStatus }
        : {}),
    });
    if (monitor.closed) return;
    const key = readinessKey(snapshot);
    if (!monitor.baselined) {
      monitor.baselined = true;
      monitor.lastReadinessKey = key;
      monitor.lastReadinessPhase = snapshot.phase;
    } else if (monitor.lastReadinessKey !== key) {
      record(monitor, {
        ...(monitor.lastReadinessPhase ? { previousState: monitor.lastReadinessPhase } : {}),
        state: snapshot.phase,
        ready: snapshot.ready,
        name: snapshot.name,
        hostname: snapshot.hostname,
        url: snapshot.url,
        ...(snapshot.port !== undefined ? { port: snapshot.port } : {}),
        ...(snapshot.httpStatus !== undefined ? { httpStatus: snapshot.httpStatus } : {}),
        detail: snapshot.detail,
      });
      monitor.lastReadinessKey = key;
      monitor.lastReadinessPhase = snapshot.phase;
    }
    syncWatcher(monitor, target.stateDir);
  }

  async function refreshNow(monitor: EventMonitor): Promise<void> {
    if (monitor.closed) return;
    if (monitor.name === "route_changed") {
      await refreshRoutes(monitor);
      return;
    }
    await refreshReadiness(monitor);
  }

  function refresh(monitor: EventMonitor): Promise<void> {
    if (monitor.closed) return Promise.resolve();
    if (monitor.refreshing) {
      monitor.refreshQueued = true;
      return monitor.pending;
    }
    monitor.refreshing = true;
    const run = (async () => {
      try {
        do {
          monitor.refreshQueued = false;
          await refreshNow(monitor);
        } while (monitor.refreshQueued && !monitor.closed);
      } finally {
        monitor.refreshing = false;
      }
    })();
    monitor.pending = run.catch(() => {});
    return run;
  }

  function startPolling(monitor: EventMonitor): void {
    if (monitor.closed) return;
    if (monitor.lastKnownDir) {
      syncWatcher(monitor, monitor.lastKnownDir);
    }
    if (monitor.name !== "app_readiness_changed" || monitor.pollTimer) return;
    monitor.pollTimer = setInterval(() => {
      void refresh(monitor).catch(() => {});
    }, STREAM_POLL_MS);
    monitor.pollTimer.unref?.();
  }

  function stopPollingIfIdle(monitor: EventMonitor): void {
    if (monitor.subscribers.size > 0) return;
    if (monitor.pollTimer !== null) {
      clearInterval(monitor.pollTimer);
      monitor.pollTimer = null;
    }
    closeWatcher(monitor);
  }

  function addSubscriber(
    monitor: EventMonitor,
    listener: (occurrence: EventOccurrence) => void
  ): () => void {
    monitor.subscribers.add(listener);
    startPolling(monitor);
    return () => {
      monitor.subscribers.delete(listener);
      stopPollingIfIdle(monitor);
    };
  }

  function evictIdleMonitors(): void {
    while (monitors.size >= MAX_MONITORS) {
      let oldestKey: string | null = null;
      let oldestTime = Infinity;
      for (const [key, candidate] of monitors) {
        if (candidate.subscribers.size > 0) continue;
        if (candidate.lastAccessedAt < oldestTime) {
          oldestTime = candidate.lastAccessedAt;
          oldestKey = key;
        }
      }
      if (oldestKey === null) break;
      const evicted = monitors.get(oldestKey);
      if (evicted) {
        evicted.closed = true;
        stopPollingIfIdle(evicted);
      }
      monitors.delete(oldestKey);
    }
  }

  function getMonitor(name: string, args: Record<string, unknown>): EventMonitor {
    const key = `${name}|${canonicalArguments(args)}`;
    const existing = monitors.get(key);
    if (existing) {
      existing.lastAccessedAt = now();
      return existing;
    }
    evictIdleMonitors();
    const monitor: EventMonitor = {
      name,
      args,
      buffer: [],
      cursorSeq: 1,
      currentCursor: "evt_0",
      subscribers: new Set(),
      pending: Promise.resolve(),
      refreshing: false,
      refreshQueued: false,
      stopWatch: null,
      watchedDir: null,
      lastKnownDir: null,
      watcherRetryTimer: null,
      pollTimer: null,
      baselined: false,
      previousRoutes: new Map(),
      routeFilterHostname: null,
      lastReadinessKey: null,
      lastReadinessPhase: null,
      lastAccessedAt: now(),
      closed: false,
    };
    monitors.set(key, monitor);
    return monitor;
  }

  function selectEvents(
    monitor: EventMonitor,
    afterCursor: string,
    maxAgeMs: number | undefined,
    maxEvents: number
  ): EventSelection {
    const sequence = cursorSequence(afterCursor);
    const lastIssued = monitor.cursorSeq - 1;
    const oldest =
      monitor.buffer.length > 0
        ? (cursorSequence(monitor.buffer[0]!.cursor) ?? lastIssued + 1)
        : lastIssued + 1;
    let truncated = sequence === null || sequence < oldest - 1 || sequence > lastIssued;
    const pending = truncated
      ? [...monitor.buffer]
      : monitor.buffer.filter(
          (occurrence) => (cursorSequence(occurrence.cursor) ?? 0) > (sequence ?? 0)
        );
    const recent =
      maxAgeMs === undefined
        ? pending
        : pending.filter((occurrence) => now() - Date.parse(occurrence.timestamp) <= maxAgeMs);
    if (maxAgeMs !== undefined && recent.length < pending.length) {
      truncated = true;
    }
    const events = recent.slice(0, maxEvents);
    const cursor =
      events.length > 0
        ? events[events.length - 1]!.cursor
        : truncated
          ? monitor.currentCursor
          : afterCursor;
    return { events, cursor, truncated, hasMore: recent.length > events.length };
  }

  function closeStream(subscriptionId: string | number, sendComplete: boolean): boolean {
    const key = subscriptionKey(subscriptionId);
    const stream = streams.get(key);
    if (!stream) return false;
    streams.delete(key);
    clearInterval(stream.heartbeatTimer);
    stream.unsubscribe();
    if (sendComplete) {
      emit({
        jsonrpc: "2.0",
        id: stream.subscriptionId,
        result: {
          resultType: "complete",
          _meta: { [META_SUBSCRIPTION_ID]: stream.subscriptionId },
        },
      });
    }
    return true;
  }

  return {
    listEvents(cursor?: unknown): Record<string, unknown> {
      if (
        cursor != null &&
        (typeof cursor !== "string" || !/^\d+$/.test(cursor) || Number(cursor) > EVENT_TYPES.length)
      ) {
        throw new EventProtocolError(-32602, "Invalid events/list cursor");
      }
      const start = Number(cursor ?? 0);
      const page = EVENT_TYPES.slice(start, start + PAGE_SIZE).map((event) => ({ ...event }));
      return {
        events: page,
        ...(start + PAGE_SIZE < EVENT_TYPES.length
          ? { nextCursor: String(start + PAGE_SIZE) }
          : {}),
      };
    },

    async pollEvents(params: unknown): Promise<Record<string, unknown>> {
      const source = requireParams(params);
      const descriptor = lookupEventType(source.name);
      const args = validateArguments(descriptor.name, source.arguments);
      const cursor = parseCursorField(source);
      const maxAgeMs = optionalNumber(source, "maxAgeMs");
      const maxEvents = optionalMaxEvents(source);
      const monitor = getMonitor(descriptor.name, args);
      await refresh(monitor);
      if (cursor === null) {
        return {
          events: [],
          cursor: monitor.currentCursor,
          truncated: false,
          hasMore: false,
          nextPollMs: DEFAULT_NEXT_POLL_MS,
        };
      }
      const selection = selectEvents(monitor, cursor, maxAgeMs, maxEvents);
      return {
        events: selection.events,
        cursor: selection.cursor,
        truncated: selection.truncated,
        hasMore: selection.hasMore,
        nextPollMs: DEFAULT_NEXT_POLL_MS,
      };
    },

    async streamEvents(
      subscriptionId: string | number,
      params: unknown,
      signal?: AbortSignal
    ): Promise<Record<string, unknown> | null> {
      const source = requireParams(params);
      const descriptor = lookupEventType(source.name);
      const args = validateArguments(descriptor.name, source.arguments);
      const cursor = parseCursorField(source);
      const maxAgeMs = optionalNumber(source, "maxAgeMs");
      const heartbeatMs = parseHeartbeat(source);

      closeStream(subscriptionId, false);
      if (streams.size >= MAX_CONCURRENT_STREAMS) {
        throw new EventProtocolError(
          ERROR_EVENT_RESOURCE_EXHAUSTED,
          `Maximum concurrent event streams (${MAX_CONCURRENT_STREAMS}) reached`,
          { limit: "streams", max: MAX_CONCURRENT_STREAMS }
        );
      }

      const monitor = getMonitor(descriptor.name, args);
      await refresh(monitor);
      if (signal?.aborted || monitor.closed) return null;

      const selection: EventSelection =
        cursor === null
          ? { events: [], cursor: monitor.currentCursor, truncated: false, hasMore: false }
          : selectEvents(monitor, cursor, maxAgeMs, MAX_BUFFERED_EVENTS);

      const subscriptionMeta = { [META_SUBSCRIPTION_ID]: subscriptionId };
      const unsubscribe = addSubscriber(monitor, (occurrence) => {
        emit({
          jsonrpc: "2.0",
          method: "notifications/events/event",
          params: { ...occurrence, _meta: subscriptionMeta },
        });
      });
      const heartbeatTimer = setInterval(() => {
        emit({
          jsonrpc: "2.0",
          method: "notifications/events/heartbeat",
          params: { cursor: monitor.currentCursor, _meta: subscriptionMeta },
        });
      }, heartbeatMs);
      heartbeatTimer.unref?.();
      streams.set(subscriptionKey(subscriptionId), {
        subscriptionId,
        monitor,
        unsubscribe,
        heartbeatTimer,
      });

      emit({
        jsonrpc: "2.0",
        method: "notifications/events/active",
        params: {
          cursor: selection.cursor,
          truncated: selection.truncated,
          heartbeatMs,
          _meta: subscriptionMeta,
        },
      });
      for (const occurrence of selection.events) {
        emit({
          jsonrpc: "2.0",
          method: "notifications/events/event",
          params: { ...occurrence, _meta: subscriptionMeta },
        });
      }
      return {
        cursor: selection.cursor,
        truncated: selection.truncated,
        heartbeatMs,
      };
    },

    cancelStream(
      subscriptionId: string | number,
      options: { sendComplete?: boolean } = {}
    ): boolean {
      return closeStream(subscriptionId, options.sendComplete === true);
    },

    shutdown(): void {
      for (const stream of [...streams.values()]) {
        closeStream(stream.subscriptionId, true);
      }
      for (const monitor of monitors.values()) {
        monitor.closed = true;
        if (monitor.pollTimer) {
          clearInterval(monitor.pollTimer);
          monitor.pollTimer = null;
        }
        closeWatcher(monitor);
      }
      streams.clear();
      monitors.clear();
    },
  };
}
