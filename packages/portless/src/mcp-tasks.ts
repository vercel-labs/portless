/**
 * Explicit MCP Tasks state machine (`io.modelcontextprotocol/tasks`, SEP-2663)
 * with legacy 2025-11-25 task compatibility and modern `subscriptions/listen`
 * task notifications.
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

const MIN_TASK_TTL_MS = 1_000;
const MAX_TASK_TTL_MS = 3_600_000;
const FAST_POLL_INTERVAL_MS = 500;
const SLOW_POLL_INTERVAL_MS = 2_000;
const FAST_POLL_WINDOW_MS = 5_000;
const MAX_CONCURRENT_TASKS = 16;
const PAGE_SIZE = 64;

/** Return whether a task status is terminal and cannot transition further. */
export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function clampTtl(ttlMs?: number): number {
  if (ttlMs === undefined) return DEFAULT_TASK_TTL_MS;
  return Math.min(MAX_TASK_TTL_MS, Math.max(MIN_TASK_TTL_MS, ttlMs));
}

function computePollInterval(createdAtMs: number, nowMs: number): number {
  return nowMs - createdAtMs < FAST_POLL_WINDOW_MS ? FAST_POLL_INTERVAL_MS : SLOW_POLL_INTERVAL_MS;
}

interface PendingInput {
  resolve: (responses: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

interface TaskRecord {
  taskId: string;
  era: TaskEra;
  status: TaskStatus;
  statusMessage?: string;
  createdAtMs: number;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number;
  expiresAtMs: number;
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
  | {
      status: "input_required";
      statusMessage?: string;
      inputRequests?: Record<string, unknown>;
    }
  | { status: "completed"; result: Record<string, unknown>; statusMessage?: string }
  | {
      status: "failed";
      error: TaskErrorPayload;
      result?: Record<string, unknown>;
      statusMessage?: string;
    }
  | { status: "cancelled"; statusMessage?: string };

/** Create an in-memory task manager backed by an explicit state machine. */
export function createTaskManager(
  options: {
    emit?: (message: Record<string, unknown>) => void;
    now?: () => number;
  } = {}
) {
  const emit = options.emit ?? (() => {});
  const now = options.now ?? (() => Date.now());
  const tasks = new Map<string, TaskRecord>();
  const subscriptions = new Map<string, SubscriptionRecord>();

  function subscriptionKey(id: string | number): string {
    return `${typeof id}:${String(id)}`;
  }

  function iso(ms: number): string {
    return new Date(ms).toISOString();
  }

  function clearExpiry(record: TaskRecord): void {
    if (record.expiryTimer) {
      clearTimeout(record.expiryTimer);
      record.expiryTimer = undefined;
    }
  }

  function wakeResultWaiters(record: TaskRecord): void {
    const waiters = record.resultWaiters.splice(0);
    for (const waiter of waiters) waiter.resolve();
  }

  function rejectPendingInput(record: TaskRecord, reason: string): void {
    const pending = record.pendingInput;
    if (!pending) return;
    record.pendingInput = undefined;
    pending.reject(new Error(reason));
  }

  function toModernCreatePayload(record: TaskRecord): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      resultType: "task",
      taskId: record.taskId,
      status: record.status,
      createdAt: record.createdAt,
      lastUpdatedAt: record.lastUpdatedAt,
      ttlMs: record.ttlMs,
      pollIntervalMs: computePollInterval(record.createdAtMs, now()),
    };
    if (record.statusMessage !== undefined) payload.statusMessage = record.statusMessage;
    return payload;
  }

  function toModernDetailedPayload(record: TaskRecord): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      taskId: record.taskId,
      status: record.status,
      createdAt: record.createdAt,
      lastUpdatedAt: record.lastUpdatedAt,
      ttlMs: record.ttlMs,
    };
    if (!isTerminalTaskStatus(record.status)) {
      payload.pollIntervalMs = computePollInterval(record.createdAtMs, now());
    }
    if (record.statusMessage !== undefined) payload.statusMessage = record.statusMessage;
    if (record.status === "input_required" && record.inputRequests !== undefined) {
      payload.inputRequests = record.inputRequests;
    }
    if (record.status === "completed" && record.result !== undefined) {
      payload.result = record.result;
    }
    if (record.status === "failed" && record.error !== undefined) {
      payload.error = record.error;
    }
    return payload;
  }

  function toLegacyTaskPayload(record: TaskRecord): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      taskId: record.taskId,
      status: record.status,
      createdAt: record.createdAt,
      lastUpdatedAt: record.lastUpdatedAt,
      ttl: record.ttlMs,
    };
    if (!isTerminalTaskStatus(record.status)) {
      payload.pollInterval = computePollInterval(record.createdAtMs, now());
    }
    if (record.statusMessage !== undefined) payload.statusMessage = record.statusMessage;
    return payload;
  }

  function notifyTaskSubscribers(record: TaskRecord): void {
    if (record.era !== "modern") return;
    const detailed = toModernDetailedPayload(record);
    for (const sub of subscriptions.values()) {
      if (!sub.taskIds.has(record.taskId)) continue;
      emit({
        jsonrpc: "2.0",
        method: "notifications/tasks",
        params: {
          ...detailed,
          _meta: { [META_SUBSCRIPTION_ID]: sub.id },
        },
      });
    }
  }

  function transitionTask(record: TaskRecord, next: TaskTransition): boolean {
    if (isTerminalTaskStatus(record.status)) return false;

    const ts = now();
    record.status = next.status;
    record.lastUpdatedAt = iso(ts);

    switch (next.status) {
      case "working":
        record.inputRequests = undefined;
        if (next.statusMessage !== undefined) record.statusMessage = next.statusMessage;
        break;
      case "input_required":
        record.inputRequests = next.inputRequests;
        if (next.statusMessage !== undefined) record.statusMessage = next.statusMessage;
        break;
      case "completed":
        record.inputRequests = undefined;
        record.result = next.result;
        record.error = undefined;
        if (next.statusMessage !== undefined) record.statusMessage = next.statusMessage;
        rejectPendingInput(record, "Task completed");
        wakeResultWaiters(record);
        break;
      case "failed":
        record.inputRequests = undefined;
        record.error = next.error;
        record.result = next.result;
        if (next.statusMessage !== undefined) record.statusMessage = next.statusMessage;
        rejectPendingInput(record, next.error.message);
        wakeResultWaiters(record);
        break;
      case "cancelled":
        record.inputRequests = undefined;
        record.result = undefined;
        record.error = undefined;
        if (next.statusMessage !== undefined) record.statusMessage = next.statusMessage;
        rejectPendingInput(record, "Task cancelled");
        wakeResultWaiters(record);
        break;
    }

    notifyTaskSubscribers(record);
    return true;
  }

  function expireTask(taskId: string): void {
    const record = tasks.get(taskId);
    if (!record) return;
    clearExpiry(record);
    if (!isTerminalTaskStatus(record.status)) {
      record.onCancel?.();
      transitionTask(record, { status: "cancelled", statusMessage: "Task expired." });
    }
    tasks.delete(taskId);
  }

  function purgeExpired(): void {
    const current = now();
    for (const [taskId, record] of tasks) {
      if (current >= record.expiresAtMs) expireTask(taskId);
    }
  }

  function requireRecord(taskId: string): TaskRecord {
    purgeExpired();
    const record = tasks.get(taskId);
    if (!record) throw new TaskProtocolError(-32602, `Unknown task: ${taskId}`);
    return record;
  }

  return {
    createTask(params: {
      era: TaskEra;
      ttlMs?: number;
      statusMessage?: string;
      onCancel?: () => void;
    }): { taskId: string; createPayload: Record<string, unknown> } {
      purgeExpired();
      let activeCount = 0;
      for (const record of tasks.values()) {
        if (!isTerminalTaskStatus(record.status)) activeCount += 1;
      }
      if (activeCount >= MAX_CONCURRENT_TASKS) {
        throw new TaskProtocolError(
          -32603,
          `Maximum concurrent tasks (${MAX_CONCURRENT_TASKS}) reached`
        );
      }

      const ts = now();
      const ttlMs = clampTtl(params.ttlMs);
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
            ? toModernCreatePayload(record)
            : { task: toLegacyTaskPayload(record) },
      };
    },

    setStatusMessage(taskId: string, statusMessage: string): void {
      const record = tasks.get(taskId);
      if (!record || isTerminalTaskStatus(record.status)) return;
      if (record.statusMessage === statusMessage) return;
      record.statusMessage = statusMessage;
      record.lastUpdatedAt = iso(now());
      notifyTaskSubscribers(record);
    },

    requestInput(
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
        transitionTask(record, { status: "input_required", inputRequests, statusMessage });
      });
    },

    setLegacyInputRequired(taskId: string, required: boolean, statusMessage?: string): void {
      const record = tasks.get(taskId);
      if (!record || isTerminalTaskStatus(record.status)) return;
      transitionTask(
        record,
        required
          ? { status: "input_required", statusMessage }
          : { status: "working", statusMessage }
      );
    },

    completeTask(
      taskId: string,
      toolResult: Record<string, unknown>,
      options: { isToolError?: boolean; statusMessage?: string } = {}
    ): void {
      const record = tasks.get(taskId);
      if (!record || isTerminalTaskStatus(record.status)) return;
      if (record.era === "legacy" && options.isToolError) {
        const message = options.statusMessage ?? "Tool execution returned an error.";
        transitionTask(record, {
          status: "failed",
          error: { code: -32603, message },
          result: toolResult,
          statusMessage: message,
        });
        return;
      }
      transitionTask(record, {
        status: "completed",
        result: toolResult,
        statusMessage: options.statusMessage,
      });
    },

    failTask(taskId: string, error: TaskErrorPayload): void {
      const record = tasks.get(taskId);
      if (!record || isTerminalTaskStatus(record.status)) return;
      transitionTask(record, {
        status: "failed",
        error,
        statusMessage: error.message,
      });
    },

    cancelTask(taskId: string, era: TaskEra): Record<string, unknown> {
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
      transitionTask(record, { status: "cancelled", statusMessage: "Cancelled by client." });
      return era === "modern" ? {} : toLegacyTaskPayload(record);
    },

    deleteUnexposedTask(taskId: string): void {
      const record = tasks.get(taskId);
      if (!record) return;
      clearExpiry(record);
      tasks.delete(taskId);
    },

    getTask(taskId: string, era: TaskEra): Record<string, unknown> {
      const record = requireRecord(taskId);
      return era === "modern" ? toModernDetailedPayload(record) : toLegacyTaskPayload(record);
    },

    updateTask(taskId: string, inputResponses: Record<string, unknown>): Record<string, unknown> {
      const record = requireRecord(taskId);
      if (isTerminalTaskStatus(record.status)) return {};
      const pending = record.pendingInput;
      if (!pending) return {};
      record.pendingInput = undefined;
      transitionTask(record, { status: "working" });
      pending.resolve(inputResponses);
      return {};
    },

    listTasks(cursor?: unknown): Record<string, unknown> {
      purgeExpired();
      const all = [...tasks.values()].map(toLegacyTaskPayload);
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
    },

    async waitForTaskResult(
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
            const index = record.resultWaiters.indexOf(waiter);
            if (index !== -1) record.resultWaiters.splice(index, 1);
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
        const existingMeta =
          typeof record.result._meta === "object" &&
          record.result._meta !== null &&
          !Array.isArray(record.result._meta)
            ? (record.result._meta as Record<string, unknown>)
            : {};
        return {
          ...record.result,
          _meta: {
            ...existingMeta,
            [META_RELATED_TASK]: { taskId },
          },
        };
      }
      if (record.status === "failed") {
        const message = record.error?.message ?? `Task ${taskId} failed`;
        throw new TaskProtocolError(record.error?.code ?? -32603, message, record.error?.data);
      }
      throw new TaskProtocolError(-32603, `Task ${taskId} completed without a result`);
    },

    subscribe(subscriptionId: string | number, taskIds: string[]): void {
      purgeExpired();
      const uniqueIds = [...new Set(taskIds)];
      const key = subscriptionKey(subscriptionId);
      subscriptions.set(key, { id: subscriptionId, taskIds: new Set(uniqueIds) });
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
        if (record.status === "input_required" || isTerminalTaskStatus(record.status)) {
          emit({
            jsonrpc: "2.0",
            method: "notifications/tasks",
            params: {
              ...toModernDetailedPayload(record),
              _meta: { [META_SUBSCRIPTION_ID]: subscriptionId },
            },
          });
        }
      }
    },

    unsubscribe(
      subscriptionId: string | number,
      options: { sendComplete?: boolean } = {}
    ): boolean {
      const key = subscriptionKey(subscriptionId);
      const removed = subscriptions.delete(key);
      if (removed && options.sendComplete) {
        emit({
          jsonrpc: "2.0",
          id: subscriptionId,
          result: {
            resultType: "complete",
            _meta: { [META_SUBSCRIPTION_ID]: subscriptionId },
          },
        });
      }
      return removed;
    },

    shutdown(): void {
      for (const record of tasks.values()) {
        clearExpiry(record);
        if (!isTerminalTaskStatus(record.status)) {
          record.onCancel?.();
          transitionTask(record, { status: "cancelled", statusMessage: "Server shutting down." });
        }
      }
      for (const sub of [...subscriptions.values()]) {
        subscriptions.delete(subscriptionKey(sub.id));
        emit({
          jsonrpc: "2.0",
          id: sub.id,
          result: {
            resultType: "complete",
            _meta: { [META_SUBSCRIPTION_ID]: sub.id },
          },
        });
      }
      tasks.clear();
    },
  };
}
