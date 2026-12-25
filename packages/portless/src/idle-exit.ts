import * as http from "node:http";
import * as https from "node:https";
import { HOSTS_SYNC_AUTH_HEADER, readHostsSyncToken } from "./hosts-sync-auth.js";

/** How long an idle exit proxy keeps running after boot before any app has leased it. */
export const IDLE_EXIT_BOOT_GRACE_MS = 30_000;

/** Most leases one idle exit proxy tracks before refusing new holders. */
export const MAX_LEASES = 128;

/** Internal request path a client uses to hold a lease. */
export const LEASE_PATH = "/.portless/lease";

/** Request header that marks a lease request. */
export const LEASE_HEADER = "x-portless-lease";

/** Body the proxy writes back once it accepts a lease. */
export const LEASE_ACK = "leased\n";

const LEASE_TIMEOUT_MS = 2000;

/** Lease requests made while a proxy answers that it is shutting down. */
export const LEASE_ACQUIRE_ATTEMPTS = 60;

/** Pause between lease requests to a shutting down proxy. */
export const LEASE_RETRY_INTERVAL_MS = 50;

/** A held response a client keeps open, closing it to release the lease. */
export interface LeaseConnection {
  on(event: "close", listener: () => void): unknown;
  end(): void;
}

/** Result of offering a lease to the proxy that owns it. */
export type LeaseResult = "held" | "full" | "closing";

/** Result of holding a lease from a client's point of view. */
export type ProxyLease = LeaseResult | "unsupported" | "unreachable";

/** Timer hooks the tracker uses, injectable so tests control time. */
export interface IdleExitTimers {
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  now: () => number;
}

/** Inputs an idle exit tracker needs from the running proxy. */
export interface IdleExitTrackerOptions {
  graceMs: number;
  hasLiveRoutes: () => boolean;
  onIdle: () => void;
  timers?: IdleExitTimers;
}

const defaultTimers: IdleExitTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
  now: () => Date.now(),
};

type IdleExitResumeState =
  | { kind: "boot"; deadline: number }
  | { kind: "lingering" }
  | { kind: "watching-routes" };

type IdleExitState =
  | { kind: "created" }
  | IdleExitResumeState
  | { kind: "active"; resume: IdleExitResumeState }
  | { kind: "closed" };

/**
 * Track the leases, boot grace, and linger countdown that decide when an idle
 * exit proxy stops. Call `start` once, and `closeAll` on shutdown.
 */
export function createIdleExitTracker(options: IdleExitTrackerOptions): {
  start(): void;
  lease(connection: LeaseConnection): LeaseResult;
  setPinned(value: boolean): void;
  closeAll(): void;
} {
  if (!(options.graceMs > 0)) {
    throw new RangeError("Idle exit grace must be greater than 0");
  }
  const timers = options.timers ?? defaultTimers;
  let state: IdleExitState = { kind: "created" };
  let pinned = false;
  const leases = new Set<LeaseConnection>();
  let timer: unknown = null;

  function clearTimer(): void {
    if (timer === null) return;
    timers.clearTimeout(timer);
    timer = null;
  }

  function enter(next: IdleExitState): void {
    clearTimer();
    state = next;
    switch (next.kind) {
      case "boot":
        timer = timers.setTimeout(expire, Math.max(options.graceMs, next.deadline - timers.now()));
        return;
      case "lingering":
      case "watching-routes":
        timer = timers.setTimeout(expire, options.graceMs);
        return;
      case "created":
      case "active":
      case "closed":
        return;
    }
  }

  function resumeIfIdle(): void {
    if (state.kind !== "active" || leases.size > 0 || pinned) return;
    if (state.resume.kind === "boot" && state.resume.deadline - timers.now() > options.graceMs) {
      enter(state.resume);
      return;
    }
    if (state.resume.kind === "watching-routes") {
      enter({ kind: "watching-routes" });
      return;
    }
    enter({ kind: "lingering" });
  }

  function expire(): void {
    timer = null;
    switch (state.kind) {
      case "boot":
      case "lingering":
        if (options.hasLiveRoutes()) {
          enter({ kind: "watching-routes" });
          return;
        }
        enter({ kind: "closed" });
        options.onIdle();
        return;
      case "watching-routes":
        enter(options.hasLiveRoutes() ? { kind: "watching-routes" } : { kind: "lingering" });
        return;
      case "created":
      case "active":
      case "closed":
        return;
    }
  }

  return {
    start(): void {
      if (state.kind !== "created") return;
      const deadline = timers.now() + Math.max(options.graceMs, IDLE_EXIT_BOOT_GRACE_MS);
      if (leases.size > 0 || pinned) {
        enter({
          kind: "active",
          resume: leases.size > 0 ? { kind: "lingering" } : { kind: "boot", deadline },
        });
        return;
      }
      enter({ kind: "boot", deadline });
    },
    lease(connection: LeaseConnection): LeaseResult {
      if (state.kind === "closed") return "closing";
      if (leases.size >= MAX_LEASES) return "full";
      leases.add(connection);
      if (state.kind !== "created") enter({ kind: "active", resume: { kind: "lingering" } });
      connection.on("close", () => {
        if (state.kind !== "closed" && leases.delete(connection)) resumeIfIdle();
      });
      return "held";
    },
    setPinned(value: boolean): void {
      if (state.kind === "closed" || value === pinned) return;
      pinned = value;
      if (state.kind === "created") return;
      if (pinned) {
        const resume: IdleExitResumeState =
          state.kind === "active"
            ? state.resume
            : state.kind === "boot" || state.kind === "watching-routes"
              ? state
              : { kind: "lingering" };
        enter({ kind: "active", resume });
        return;
      }
      resumeIfIdle();
    },
    closeAll(): void {
      if (state.kind === "closed") return;
      enter({ kind: "closed" });
      const open = [...leases];
      leases.clear();
      for (const connection of open) connection.end();
    },
  };
}

/** A lease attempt and the handle that closes a held lease. */
export interface ProxyLeaseHandle {
  result: ProxyLease;
  /** Close the held socket, so the proxy can idle exit again. Safe to repeat. */
  release(): void;
}

/**
 * Ask a running proxy for a lease and keep the handle, so a caller that is not
 * a process can give the lease back. A held lease keeps the socket open until
 * the caller releases it.
 */
export function openProxyLease(
  port: number,
  tls = false,
  token?: string | null
): Promise<ProxyLeaseHandle> {
  return new Promise((resolve) => {
    let settled = false;
    let release = (): void => {};
    const settle = (result: ProxyLease): void => {
      if (settled) return;
      settled = true;
      resolve({ result, release });
    };
    const options: https.RequestOptions = {
      host: "127.0.0.1",
      port,
      path: LEASE_PATH,
      method: "POST",
      headers: {
        [LEASE_HEADER]: "1",
        ...(token ? { [HOSTS_SYNC_AUTH_HEADER]: token } : {}),
      },
      agent: false,
      timeout: LEASE_TIMEOUT_MS,
      ...(tls ? { rejectUnauthorized: false } : {}),
    };
    const request = tls ? https.request(options) : http.request(options);
    release = () => request.destroy();
    request.on("timeout", () => {
      request.destroy();
      settle("unreachable");
    });
    request.on("error", () => {
      request.destroy();
      settle("unreachable");
    });
    request.on("response", (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        if (res.statusCode === 503) settle("closing");
        else if (res.statusCode === 429) settle("full");
        else settle("unsupported");
        return;
      }
      let received = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        if (settled) return;
        received += chunk;
        if (received.startsWith(LEASE_ACK)) {
          request.setTimeout(0);
          request.socket?.setTimeout(0);
          request.socket?.unref();
          settle("held");
        } else if (received.length >= LEASE_ACK.length) {
          request.destroy();
          settle("unsupported");
        }
      });
      res.on("end", () => settle("unsupported"));
      res.on("error", () => settle("unreachable"));
    });
    request.end();
  });
}

/**
 * Hold a lease against a running proxy, resolving once the proxy acknowledges
 * it. A held lease keeps the socket open until the caller drops it.
 */
export async function holdProxyLease(
  port: number,
  tls = false,
  token?: string | null
): Promise<ProxyLease> {
  return (await openProxyLease(port, tls, token)).result;
}

/** The proxy a lease is requested from. */
export interface ProxyLeaseTarget {
  port: number;
  tls: boolean;
  /** Idle exit seconds the proxy runs with; zero means it never idle exits. */
  idleExit: number;
  /** State directory holding the proxy's hosts-sync token, or null when unknown. */
  stateDir: string | null;
}

/** The lease target of an inspected proxy. */
export function leaseTargetOf(inspection: {
  port: number;
  settings: { tls: boolean; idleExit: number };
  stateDir: string | null;
}): ProxyLeaseTarget {
  return {
    port: inspection.port,
    tls: inspection.settings.tls,
    idleExit: inspection.settings.idleExit,
    stateDir: inspection.stateDir,
  };
}

/**
 * Outcome of {@link acquireProxyLease}: no lease is needed, a lease is held,
 * the proxy refused another holder, or the proxy is going away and the caller
 * should start a fresh one.
 */
export type ProxyLeaseOutcome =
  | { kind: "none" }
  | { kind: "held"; release: () => void }
  | { kind: "full" }
  | { kind: "restart" };

/**
 * Lease policy shared by the CLI and the SDK. A proxy without idle exit, with
 * an unknown state directory, or without a hosts-sync token needs no lease.
 * While the proxy answers that it is shutting down, the request is repeated
 * until it accepts, stops running, or the attempts run out.
 */
export async function acquireProxyLease(
  target: ProxyLeaseTarget,
  isRunning: (port: number) => Promise<boolean>
): Promise<ProxyLeaseOutcome> {
  if (target.stateDir === null || target.idleExit <= 0) return { kind: "none" };
  for (let attempt = 0; attempt < LEASE_ACQUIRE_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, LEASE_RETRY_INTERVAL_MS));
      if (!(await isRunning(target.port))) return { kind: "restart" };
    }
    const token = readHostsSyncToken(target.stateDir);
    if (!token) return { kind: "none" };
    const lease = await openProxyLease(target.port, target.tls, token);
    switch (lease.result) {
      case "held":
        return { kind: "held", release: lease.release };
      case "full":
        return { kind: "full" };
      case "unreachable":
        return { kind: "restart" };
      case "unsupported":
        return { kind: "none" };
      case "closing":
        break;
    }
  }
  return { kind: "restart" };
}
