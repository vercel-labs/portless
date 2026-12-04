/**
 * Explicit MCP Tasks state machine (`io.modelcontextprotocol/tasks`, SEP-2663)
 * with legacy 2025-11-25 task compatibility and modern task notifications.
 */

import { randomUUID } from "node:crypto";

/** Protocol status values defined by the MCP Tasks specification. */
export type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

/** Protocol era that owns a task's wire format and lifecycle semantics. */
export type TaskEra = "modern" | "legacy";

/** JSON-RPC error payload attached to a failed task. */
export interface TaskErrorPayload {
  code: number;
  message: string;
  data?: unknown;
}

/** Error raised by task manager operations with a JSON-RPC error code. */
export class TaskProtocolError extends Error {
  constructor(
    public code: number,
    message: string,
    public data?: unknown
  ) {
    super(message);
    this.name = "TaskProtocolError";
  }
}

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
export const META_RELATED_TASK = "io.modelcontextprotocol/related-task";
export const META_SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId";
export const ERROR_MISSING_CLIENT_CAPABILITY = -32021;
export const DEFAULT_TASK_TTL_MS = 300_000;
export const DEFAULT_TASK_GRACE_MS = 250;

const MIN_TASK_TTL_MS = 1_000,
  MAX_TASK_TTL_MS = 3_600_000,
  FAST_POLL_INTERVAL_MS = 500;
const SLOW_POLL_INTERVAL_MS = 2_000,
  FAST_POLL_WINDOW_MS = 5_000,
  MAX_CONCURRENT_TASKS = 16;
const PAGE_SIZE = 64;

/** Return whether a task status is terminal and cannot transition further. */
export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

interface PendingInput {
  resolve: (responses: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

interface TaskRecord {
  taskId: string;
  era: TaskEra;
  status: TaskStatus;
  createdAtMs: number;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number;
  expiresAtMs: number;
  statusMessage?: string;
  inputRequests?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: TaskErrorPayload;
  onCancel?: () => void;
  pendingInput?: PendingInput;
  resultWaiters: Array<{ resolve: () => void }>;
  expiryTimer?: ReturnType<typeof setTimeout>;
}

interface SubscriptionRecord {
  id: string | number;
  taskIds: Set<string>;
}

type TaskTransition =
  | { status: "working"; statusMessage?: string }
  | { status: "input_required"; statusMessage?: string; inputRequests?: Record<string, unknown> }
  | { status: "completed"; result: Record<string, unknown>; statusMessage?: string }
  | {
      status: "failed";
      error: TaskErrorPayload;
      result?: Record<string, unknown>;
      statusMessage?: string;
    }
  | { status: "cancelled"; statusMessage?: string };

type RunOutcome =
  | { kind: "done"; result: Record<string, unknown> }
  | { kind: "cancelled" }
  | { kind: "error"; error: TaskErrorPayload };

const NEXT_STATUSES: Record<TaskStatus, readonly TaskStatus[]> = {
  working: ["working", "input_required", "completed", "failed", "cancelled"],
  input_required: ["working", "input_required", "completed", "failed", "cancelled"],
  completed: [],
  failed: [],
  cancelled: [],
};

function resultMessage(result: Record<string, unknown>): string | undefined {
  const first = Array.isArray(result.content)
    ? (result.content[0] as { text?: unknown })
    : undefined;
  return typeof first?.text === "string" ? first.text : undefined;
}

function waitForGraceOrRun(
  run: Promise<RunOutcome>,
  graceMs: number,
  signal?: AbortSignal
): Promise<"grace" | "abort" | RunOutcome> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve("abort");
      return;
    }
    if (graceMs <= 0) {
      resolve("grace");
      return;
    }
    let settled = false;
    const finish = (value: "grace" | "abort" | RunOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish("abort");
    const timer = setTimeout(() => finish("grace"), graceMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    void run.then(finish);
  });
}

/** Create an in-memory task manager backed by an explicit state machine. */
export function createTaskManager(
  options: { emit?: (message: Record<string, unknown>) => void; now?: () => number } = {}
) {
  const emit = options.emit ?? (() => {});
  const now = options.now ?? (() => Date.now());
  const tasks = new Map<string, TaskRecord>();
  const subscriptions = new Map<string, SubscriptionRecord>();
  const iso = (ms: number) => new Date(ms).toISOString();
  const subKey = (id: string | number) => `${typeof id}:${String(id)}`;
  const pollInterval = (createdAtMs: number) =>
    now() - createdAtMs < FAST_POLL_WINDOW_MS ? FAST_POLL_INTERVAL_MS : SLOW_POLL_INTERVAL_MS;

  function payload(record: TaskRecord, modern: boolean): Record<string, unknown> {
    const out: Record<string, unknown> = {
      taskId: record.taskId,
      status: record.status,
      createdAt: record.createdAt,
      lastUpdatedAt: record.lastUpdatedAt,
      ...(modern ? { ttlMs: record.ttlMs } : { ttl: record.ttlMs }),
    };
    if (!isTerminalTaskStatus(record.status)) {
      out[modern ? "pollIntervalMs" : "pollInterval"] = pollInterval(record.createdAtMs);
    }
    if (record.statusMessage !== undefined) out.statusMessage = record.statusMessage;
    return out;
  }

  function detailed(record: TaskRecord): Record<string, unknown> {
    const out = payload(record, true);
    if (record.status === "input_required" && record.inputRequests !== undefined) {
      out.inputRequests = record.inputRequests;
    }
    if (record.status === "completed" && record.result !== undefined) out.result = record.result;
    if (record.status === "failed" && record.error !== undefined) out.error = record.error;
    return out;
  }

  function notify(record: TaskRecord): void {
    if (record.era !== "modern") return;
    for (const sub of subscriptions.values()) {
      if (!sub.taskIds.has(record.taskId)) continue;
      emit({
        jsonrpc: "2.0",
        method: "notifications/tasks",
        params: { ...detailed(record), _meta: { [META_SUBSCRIPTION_ID]: sub.id } },
      });
    }
  }

  function transition(record: TaskRecord, next: TaskTransition): boolean {
    if (!NEXT_STATUSES[record.status].includes(next.status)) return false;
    record.status = next.status;
    record.lastUpdatedAt = iso(now());
    record.inputRequests = next.status === "input_required" ? next.inputRequests : undefined;
    if (next.status === "completed") record.result = next.result;
    if (next.status === "failed") {
      record.error = next.error;
      record.result = next.result;
    }
    if (next.status === "cancelled") {
      record.result = undefined;
      record.error = undefined;
    }
    if (next.statusMessage !== undefined) record.statusMessage = next.statusMessage;
    if (isTerminalTaskStatus(next.status)) {
      const reason =
        next.status === "cancelled"
          ? "Task cancelled"
          : next.status === "failed"
            ? next.error.message
            : "Task completed";
      record.pendingInput?.reject(new Error(reason));
      record.pendingInput = undefined;
      for (const waiter of record.resultWaiters.splice(0)) waiter.resolve();
    }
    notify(record);
    return true;
  }

  function clearExpiry(record: TaskRecord): void {
    if (!record.expiryTimer) return;
    clearTimeout(record.expiryTimer);
    record.expiryTimer = undefined;
  }

  function expireTask(taskId: string): void {
    const record = tasks.get(taskId);
    if (!record) return;
    clearExpiry(record);
    if (!isTerminalTaskStatus(record.status)) {
      record.onCancel?.();
      transition(record, { status: "cancelled", statusMessage: "Task expired." });
    }
    tasks.delete(taskId);
  }

  function purgeExpired(): void {
    for (const [taskId, record] of tasks) if (now() >= record.expiresAtMs) expireTask(taskId);
  }

  function requireRecord(taskId: string): TaskRecord {
    purgeExpired();
    const record = tasks.get(taskId);
    if (!record) throw new TaskProtocolError(-32602, `Unknown task: ${taskId}`);
    return record;
  }

  function createTask(params: {
    era: TaskEra;
    ttlMs?: number;
    statusMessage?: string;
    onCancel?: () => void;
  }): { taskId: string; createPayload: Record<string, unknown> } {
    purgeExpired();
    let active = 0;
    for (const record of tasks.values()) if (!isTerminalTaskStatus(record.status)) active += 1;
    if (active >= MAX_CONCURRENT_TASKS) {
      throw new TaskProtocolError(
        -32603,
        `Maximum concurrent tasks (${MAX_CONCURRENT_TASKS}) reached`
      );
    }
    const ts = now();
    const ttlMs = Math.min(
      MAX_TASK_TTL_MS,
      Math.max(MIN_TASK_TTL_MS, params.ttlMs ?? DEFAULT_TASK_TTL_MS)
    );
    const taskId = randomUUID();
    const record: TaskRecord = {
      taskId,
      era: params.era,
      status: "working",
      statusMessage: params.statusMessage,
      createdAtMs: ts,
      createdAt: iso(ts),
      lastUpdatedAt: iso(ts),
      ttlMs,
      expiresAtMs: ts + ttlMs,
      onCancel: params.onCancel,
      resultWaiters: [],
    };
    record.expiryTimer = setTimeout(() => expireTask(taskId), ttlMs);
    record.expiryTimer.unref?.();
    tasks.set(taskId, record);
    return {
      taskId,
      createPayload:
        params.era === "modern"
          ? { resultType: "task", ...payload(record, true) }
          : { task: payload(record, false) },
    };
  }

  function setStatusMessage(taskId: string, statusMessage: string): void {
    const record = tasks.get(taskId);
    if (!record || isTerminalTaskStatus(record.status) || record.statusMessage === statusMessage)
      return;
    record.statusMessage = statusMessage;
    record.lastUpdatedAt = iso(now());
    notify(record);
  }

  function requestInput(
    taskId: string,
    inputRequests: Record<string, unknown>,
    statusMessage?: string,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const record = tasks.get(taskId);
    if (!record || isTerminalTaskStatus(record.status)) {
      return Promise.reject(new Error(`Task ${taskId} is not active`));
    }
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("Task input wait cancelled"));
        return;
      }
      const onAbort = () => {
        if (record.pendingInput) record.pendingInput = undefined;
        reject(new Error("Task input wait cancelled"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      record.pendingInput = {
        resolve: (responses) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(responses);
        },
        reject: (error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      };
      transition(record, { status: "input_required", inputRequests, statusMessage });
    });
  }

  function setLegacyInputRequired(taskId: string, required: boolean, statusMessage?: string): void {
    const record = tasks.get(taskId);
    if (!record || isTerminalTaskStatus(record.status)) return;
    transition(
      record,
      required ? { status: "input_required", statusMessage } : { status: "working", statusMessage }
    );
  }

  function completeTask(
    taskId: string,
    toolResult: Record<string, unknown>,
    options: { isToolError?: boolean; statusMessage?: string } = {}
  ): void {
    const record = tasks.get(taskId);
    if (!record || isTerminalTaskStatus(record.status)) return;
    if (record.era === "legacy" && options.isToolError) {
      const message = options.statusMessage ?? "Tool execution returned an error.";
      transition(record, {
        status: "failed",
        error: { code: -32603, message },
        result: toolResult,
        statusMessage: message,
      });
      return;
    }
    transition(record, {
      status: "completed",
      result: toolResult,
      statusMessage: options.statusMessage,
    });
  }

  function failTask(taskId: string, error: TaskErrorPayload): void {
    const record = tasks.get(taskId);
    if (!record || isTerminalTaskStatus(record.status)) return;
    transition(record, { status: "failed", error, statusMessage: error.message });
  }

  function cancelTask(taskId: string, era: TaskEra): Record<string, unknown> {
    const record = requireRecord(taskId);
    if (isTerminalTaskStatus(record.status)) {
      if (era === "legacy") {
        throw new TaskProtocolError(
          -32602,
          `Task ${taskId} is already in terminal state "${record.status}"`
        );
      }
      return {};
    }
    record.onCancel?.();
    transition(record, { status: "cancelled", statusMessage: "Cancelled by client." });
    return era === "modern" ? {} : payload(record, false);
  }

  function deleteUnexposedTask(taskId: string): void {
    const record = tasks.get(taskId);
    if (!record) return;
    clearExpiry(record);
    tasks.delete(taskId);
  }

  function getTask(taskId: string, era: TaskEra): Record<string, unknown> {
    const record = requireRecord(taskId);
    return era === "modern" ? detailed(record) : payload(record, false);
  }

  function updateTask(
    taskId: string,
    inputResponses: Record<string, unknown>
  ): Record<string, unknown> {
    const record = requireRecord(taskId);
    const pending = record.pendingInput;
    if (isTerminalTaskStatus(record.status) || !pending) return {};
    record.pendingInput = undefined;
    transition(record, { status: "working" });
    pending.resolve(inputResponses);
    return {};
  }

  function listTasks(cursor?: unknown): Record<string, unknown> {
    purgeExpired();
    const all = [...tasks.values()].map((record) => payload(record, false));
    if (
      cursor != null &&
      (typeof cursor !== "string" || !/^\d+$/.test(cursor) || Number(cursor) > all.length)
    ) {
      throw new TaskProtocolError(-32602, "Invalid tasks/list cursor");
    }
    const start = Number(cursor ?? 0);
    const end = start + PAGE_SIZE;
    return {
      tasks: all.slice(start, end),
      ...(end < all.length ? { nextCursor: String(end) } : {}),
    };
  }

  async function waitForTaskResult(
    taskId: string,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const record = requireRecord(taskId);
    if (!isTerminalTaskStatus(record.status)) {
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new TaskProtocolError(-32602, "Request cancelled"));
          return;
        }
        const waiter = {
          resolve: () => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          },
        };
        const onAbort = () => {
          record.resultWaiters = record.resultWaiters.filter((entry) => entry !== waiter);
          reject(new TaskProtocolError(-32602, "Request cancelled"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        record.resultWaiters.push(waiter);
      });
    }
    if (record.status === "cancelled") {
      throw new TaskProtocolError(-32602, `Task ${taskId} was cancelled`);
    }
    if (record.result) {
      const meta = record.result._meta;
      const existing =
        typeof meta === "object" && meta !== null && !Array.isArray(meta)
          ? (meta as Record<string, unknown>)
          : {};
      return { ...record.result, _meta: { ...existing, [META_RELATED_TASK]: { taskId } } };
    }
    if (record.status === "failed") {
      const message = record.error?.message ?? `Task ${taskId} failed`;
      throw new TaskProtocolError(record.error?.code ?? -32603, message, record.error?.data);
    }
    throw new TaskProtocolError(-32603, `Task ${taskId} completed without a result`);
  }

  function subscribe(subscriptionId: string | number, taskIds: string[]): void {
    purgeExpired();
    const uniqueIds = [...new Set(taskIds)];
    subscriptions.set(subKey(subscriptionId), { id: subscriptionId, taskIds: new Set(uniqueIds) });
    emit({
      jsonrpc: "2.0",
      method: "notifications/subscriptions/acknowledged",
      params: {
        _meta: { [META_SUBSCRIPTION_ID]: subscriptionId },
        notifications: { taskIds: uniqueIds },
      },
    });
    for (const taskId of uniqueIds) {
      const record = tasks.get(taskId);
      if (!record) continue;
      if (record.status !== "input_required" && !isTerminalTaskStatus(record.status)) continue;
      emit({
        jsonrpc: "2.0",
        method: "notifications/tasks",
        params: { ...detailed(record), _meta: { [META_SUBSCRIPTION_ID]: subscriptionId } },
      });
    }
  }

  function unsubscribe(
    subscriptionId: string | number,
    options: { sendComplete?: boolean } = {}
  ): boolean {
    const removed = subscriptions.delete(subKey(subscriptionId));
    if (removed && options.sendComplete) {
      emit({
        jsonrpc: "2.0",
        id: subscriptionId,
        result: { resultType: "complete", _meta: { [META_SUBSCRIPTION_ID]: subscriptionId } },
      });
    }
    return removed;
  }

  function shutdown(): void {
    for (const record of tasks.values()) {
      clearExpiry(record);
      if (isTerminalTaskStatus(record.status)) continue;
      record.onCancel?.();
      transition(record, { status: "cancelled", statusMessage: "Server shutting down." });
    }
    for (const sub of [...subscriptions.values()]) unsubscribe(sub.id, { sendComplete: true });
    tasks.clear();
  }

  /**
   * Run a tool call as a task: legacy tasks start immediately, while modern
   * tasks finish inside a grace window before being exposed as a task. The
   * `formatModernResult` callback must wrap a tool result in the modern wire
   * format, because completed modern tasks store and report that wrapper.
   */
  async function runToolTask(params: {
    era: TaskEra;
    ttlMs?: number;
    graceMs?: number;
    signal?: AbortSignal;
    statusMessage?: string;
    run: (ctx: {
      taskId: string;
      signal: AbortSignal;
      onStatus: (statusMessage: string) => void;
    }) => Promise<Record<string, unknown>>;
    formatModernResult: (result: Record<string, unknown>) => Record<string, unknown>;
  }): Promise<
    | { kind: "task"; taskId: string; payload: Record<string, unknown> }
    | { kind: "result"; result: Record<string, unknown> }
    | { kind: "error"; error: TaskErrorPayload }
    | null
  > {
    const runAbort = new AbortController();
    const { taskId, createPayload } = createTask({
      era: params.era,
      ttlMs: params.ttlMs,
      statusMessage: params.statusMessage ?? "Running",
      onCancel: () => runAbort.abort(),
    });
    let settled = false;
    const settle = (outcome: RunOutcome): void => {
      if (settled) return;
      settled = true;
      if (outcome.kind === "cancelled") return;
      if (outcome.kind === "error") return failTask(taskId, outcome.error);
      const result =
        params.era === "modern" ? params.formatModernResult(outcome.result) : outcome.result;
      completeTask(taskId, result, {
        isToolError: outcome.result.isError === true,
        statusMessage: resultMessage(outcome.result),
      });
    };
    const runPromise = (async (): Promise<RunOutcome> => {
      try {
        const result = await params.run({
          taskId,
          signal: runAbort.signal,
          onStatus: (message) => setStatusMessage(taskId, message),
        });
        return runAbort.signal.aborted ? { kind: "cancelled" } : { kind: "done", result };
      } catch (error) {
        if (error instanceof TaskProtocolError) {
          return {
            kind: "error",
            error: { code: error.code, message: error.message, data: error.data },
          };
        }
        return {
          kind: "error",
          error: { code: -32603, message: `Failed to run portless: ${(error as Error).message}` },
        };
      }
    })();

    if (params.era === "legacy") {
      void runPromise.then(settle);
      return { kind: "task", taskId, payload: createPayload };
    }

    let unexposed = true;
    void runPromise.then((outcome) => {
      if (!unexposed) settle(outcome);
    });
    const first = await waitForGraceOrRun(runPromise, params.graceMs ?? 0, params.signal);

    if (first === "abort") {
      runAbort.abort();
      deleteUnexposedTask(taskId);
      return null;
    }
    if (first === "grace") {
      unexposed = false;
      void runPromise.then(settle);
      return { kind: "task", taskId, payload: createPayload };
    }
    deleteUnexposedTask(taskId);
    if (first.kind === "cancelled") return null;
    if (first.kind === "error") return { kind: "error", error: first.error };
    return { kind: "result", result: params.formatModernResult(first.result) };
  }

  return {
    createTask,
    setStatusMessage,
    requestInput,
    setLegacyInputRequired,
    completeTask,
    failTask,
    cancelTask,
    deleteUnexposedTask,
    getTask,
    updateTask,
    listTasks,
    waitForTaskResult,
    subscribe,
    unsubscribe,
    shutdown,
    runToolTask,
  };
}
