import * as http from "node:http";
import * as https from "node:https";
import { HOSTS_SYNC_AUTH_HEADER } from "./hosts-sync-auth.js";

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
  let closed = false;
  let pinned = false;
  let everLeased = false;
  let sawLiveRoutes = false;
  let bootUntil: number | null = null;
  const leases = new Set<LeaseConnection>();
  let timer: unknown = null;

  function arm(ms: number): void {
    timer = timers.setTimeout(expire, ms);
  }

  function expire(): void {
    timer = null;
    if (closed) return;
    if (options.hasLiveRoutes()) {
      everLeased = true;
      sawLiveRoutes = true;
      transition();
      return;
    }
    if (sawLiveRoutes) {
      sawLiveRoutes = false;
      transition();
      return;
    }
    closed = true;
    options.onIdle();
  }

  function transition(): void {
    if (closed) return;
    if (timer !== null) {
      timers.clearTimeout(timer);
      timer = null;
    }
    if (leases.size > 0 || pinned || bootUntil === null) return;
    arm(everLeased ? options.graceMs : Math.max(options.graceMs, bootUntil - timers.now()));
  }

  return {
    start(): void {
      if (closed || bootUntil !== null) return;
      bootUntil = timers.now() + Math.max(options.graceMs, IDLE_EXIT_BOOT_GRACE_MS);
      transition();
    },
    lease(connection: LeaseConnection): LeaseResult {
      if (closed) return "closing";
      if (leases.size >= MAX_LEASES) return "full";
      leases.add(connection);
      everLeased = true;
      sawLiveRoutes = false;
      transition();
      connection.on("close", () => {
        if (!closed && leases.delete(connection)) transition();
      });
      return "held";
    },
    setPinned(value: boolean): void {
      if (closed || value === pinned) return;
      pinned = value;
      transition();
    },
    closeAll(): void {
      if (closed) return;
      closed = true;
      if (timer !== null) {
        timers.clearTimeout(timer);
        timer = null;
      }
      const open = [...leases];
      leases.clear();
      for (const connection of open) connection.end();
    },
  };
}

/**
 * Hold a lease against a running proxy, resolving once the proxy acknowledges
 * it. A held lease keeps the socket open until the caller drops it.
 */
export function holdProxyLease(
  port: number,
  tls = false,
  token?: string | null
): Promise<ProxyLease> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (result: ProxyLease): void => {
      if (settled) return;
      settled = true;
      resolve(result);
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
    const req = tls ? https.request(options) : http.request(options);
    req.on("timeout", () => {
      req.destroy();
      settle("unreachable");
    });
    req.on("error", () => {
      req.destroy();
      settle("unreachable");
    });
    req.on("response", (res) => {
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
          req.setTimeout(0);
          req.socket?.setTimeout(0);
          req.socket?.unref();
          settle("held");
        } else if (received.length >= LEASE_ACK.length) {
          req.destroy();
          settle("unsupported");
        }
      });
      res.on("end", () => settle("unsupported"));
      res.on("error", () => settle("unreachable"));
    });
    req.end();
  });
}
