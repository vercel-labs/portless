import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { writeHostsSyncToken } from "./hosts-sync-auth.js";
import {
  IDLE_EXIT_BOOT_GRACE_MS,
  LEASE_ACK,
  LEASE_HEADER,
  LEASE_PATH,
  MAX_LEASES,
  acquireProxyLease,
  createIdleExitTracker,
  holdProxyLease,
  type IdleExitTimers,
  type LeaseConnection,
} from "./idle-exit.js";

function createTimers(): {
  timers: IdleExitTimers;
  advance: (ms: number) => void;
  pending: () => number;
} {
  let now = 0;
  let nextId = 1;
  const scheduled = new Map<number, { callback: () => void; at: number }>();
  const timers: IdleExitTimers = {
    setTimeout: (callback, ms) => {
      const id = nextId++;
      scheduled.set(id, { callback, at: now + ms });
      return id;
    },
    clearTimeout: (handle) => {
      scheduled.delete(handle as number);
    },
    now: () => now,
  };
  const advance = (ms: number): void => {
    now += ms;
    for (const [id, entry] of [...scheduled]) {
      if (!scheduled.has(id)) continue;
      if (entry.at > now) continue;
      scheduled.delete(id);
      entry.callback();
    }
  };
  return { timers, advance, pending: () => scheduled.size };
}

class FakeLease implements LeaseConnection {
  ended = false;
  private closeListener: (() => void) | null = null;

  on(_event: "close", listener: () => void): this {
    this.closeListener = listener;
    return this;
  }

  end(): void {
    this.ended = true;
  }

  close(): void {
    this.closeListener?.();
  }
}

function trackerWith(
  overrides: Partial<{
    graceMs: number;
    hasLiveRoutes: () => boolean;
    onIdle: () => void;
  }> = {}
) {
  const clock = createTimers();
  const tracker = createIdleExitTracker({
    graceMs: overrides.graceMs ?? 1000,
    hasLiveRoutes: overrides.hasLiveRoutes ?? (() => false),
    onIdle: overrides.onIdle ?? (() => {}),
    timers: clock.timers,
  });
  return { tracker, ...clock };
}

describe("createIdleExitTracker", () => {
  it("rejects a grace period that is not positive", () => {
    const timers = createTimers().timers;
    for (const graceMs of [0, -1, Number.NaN]) {
      expect(() =>
        createIdleExitTracker({ graceMs, hasLiveRoutes: () => false, onIdle: () => {}, timers })
      ).toThrow(RangeError);
    }
  });

  it("stops after the boot grace expires without a lease", () => {
    const onIdle = vi.fn();
    const { tracker, advance } = trackerWith({ onIdle });
    tracker.start();
    advance(IDLE_EXIT_BOOT_GRACE_MS - 1);
    expect(onIdle).not.toHaveBeenCalled();
    advance(1);
    expect(onIdle).toHaveBeenCalledOnce();
    advance(60_000);
    expect(onIdle).toHaveBeenCalledOnce();
  });

  it("uses a grace period longer than the boot window when one is configured", () => {
    const onIdle = vi.fn();
    const { tracker, advance } = trackerWith({ graceMs: 60_000, onIdle });
    tracker.start();
    advance(59_999);
    expect(onIdle).not.toHaveBeenCalled();
    advance(1);
    expect(onIdle).toHaveBeenCalledOnce();
  });

  it("does not extend the boot window when start is called again", () => {
    const onIdle = vi.fn();
    const { tracker, advance } = trackerWith({ onIdle });
    tracker.start();
    advance(IDLE_EXIT_BOOT_GRACE_MS / 2);
    tracker.start();
    advance(IDLE_EXIT_BOOT_GRACE_MS / 2);
    expect(onIdle).toHaveBeenCalledOnce();
  });

  it("keeps running while a lease is open and lingers after it closes", () => {
    const onIdle = vi.fn();
    const { tracker, advance } = trackerWith({ onIdle });
    const lease = new FakeLease();
    tracker.start();
    expect(tracker.lease(lease)).toBe("held");
    advance(IDLE_EXIT_BOOT_GRACE_MS * 2);
    expect(onIdle).not.toHaveBeenCalled();
    lease.close();
    advance(999);
    expect(onIdle).not.toHaveBeenCalled();
    advance(1);
    expect(onIdle).toHaveBeenCalledOnce();
  });

  it("waits a full grace period after live routes disappear", () => {
    const onIdle = vi.fn();
    let live = false;
    const { tracker, advance } = trackerWith({ onIdle, hasLiveRoutes: () => live });
    const lease = new FakeLease();
    tracker.start();
    tracker.lease(lease);
    lease.close();
    live = true;
    advance(1000);
    expect(onIdle).not.toHaveBeenCalled();
    live = false;
    advance(1000);
    expect(onIdle).not.toHaveBeenCalled();
    advance(999);
    expect(onIdle).not.toHaveBeenCalled();
    advance(1);
    expect(onIdle).toHaveBeenCalledOnce();
  });

  it("keeps the proxy alive while pinned and resumes counting when unpinned", () => {
    const onIdle = vi.fn();
    const { tracker, advance } = trackerWith({ onIdle });
    tracker.start();
    advance(10_000);
    tracker.setPinned(true);
    advance(120_000);
    expect(onIdle).not.toHaveBeenCalled();
    tracker.setPinned(false);
    advance(999);
    expect(onIdle).not.toHaveBeenCalled();
    advance(1);
    expect(onIdle).toHaveBeenCalledOnce();
  });

  it("keeps the proxy alive when pinned before start and expires after unpinning", () => {
    const onIdle = vi.fn();
    const { tracker, advance } = trackerWith({ onIdle });
    tracker.setPinned(true);
    tracker.start();
    advance(120_000);
    expect(onIdle).not.toHaveBeenCalled();
    tracker.setPinned(false);
    advance(999);
    expect(onIdle).not.toHaveBeenCalled();
    advance(1);
    expect(onIdle).toHaveBeenCalledOnce();
  });

  it("pins across a closed lease", () => {
    const onIdle = vi.fn();
    const { tracker, advance } = trackerWith({ onIdle });
    const lease = new FakeLease();
    tracker.start();
    tracker.lease(lease);
    tracker.setPinned(true);
    lease.close();
    advance(60_000);
    expect(onIdle).not.toHaveBeenCalled();
    tracker.setPinned(false);
    advance(1000);
    expect(onIdle).toHaveBeenCalledOnce();
  });

  it("keeps a full grace after unpinning while watching live routes", () => {
    let live = true;
    const onIdle = vi.fn();
    const { tracker, advance } = trackerWith({ hasLiveRoutes: () => live, onIdle });
    const lease = new FakeLease();
    tracker.start();
    tracker.lease(lease);
    lease.close();
    advance(1000);
    expect(onIdle).not.toHaveBeenCalled();

    tracker.setPinned(true);
    advance(5000);
    tracker.setPinned(false);
    live = false;
    advance(1000);
    expect(onIdle).not.toHaveBeenCalled();
    advance(999);
    expect(onIdle).not.toHaveBeenCalled();
    advance(1);
    expect(onIdle).toHaveBeenCalledOnce();
  });

  it("refuses leases at the limit and frees slots as they close", () => {
    const { tracker, advance } = trackerWith();
    tracker.start();
    const first = new FakeLease();
    expect(tracker.lease(first)).toBe("held");
    for (let index = 1; index < MAX_LEASES; index += 1) {
      expect(tracker.lease(new FakeLease())).toBe("held");
    }
    expect(tracker.lease(new FakeLease())).toBe("full");
    first.close();
    expect(tracker.lease(new FakeLease())).toBe("held");
    advance(60_000);
  });

  it("closes every lease and refuses new ones after closeAll", () => {
    const onIdle = vi.fn();
    const { tracker, advance } = trackerWith({ onIdle });
    const first = new FakeLease();
    const second = new FakeLease();
    tracker.start();
    tracker.lease(first);
    tracker.lease(second);
    tracker.closeAll();
    expect(first.ended).toBe(true);
    expect(second.ended).toBe(true);
    expect(tracker.lease(new FakeLease())).toBe("closing");
    first.close();
    advance(120_000);
    expect(onIdle).not.toHaveBeenCalled();
  });

  it("ignores start and lease work after shutdown", () => {
    const onIdle = vi.fn();
    const { tracker, advance, pending } = trackerWith({ onIdle });
    tracker.closeAll();
    tracker.start();
    tracker.setPinned(true);
    expect(pending()).toBe(0);
    advance(120_000);
    expect(onIdle).not.toHaveBeenCalled();
    expect(tracker.lease(new FakeLease())).toBe("closing");
  });
});

describe("holdProxyLease", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    servers.length = 0;
  });

  async function startServer(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
  ): Promise<number> {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    return (server.address() as AddressInfo).port;
  }

  it("holds a lease when the proxy acknowledges and checks the request shape", async () => {
    const token = "a".repeat(64);
    const seen: {
      method?: string;
      url?: string;
      header?: string;
      token?: string;
      origin?: string;
    } = {};
    const port = await startServer((req, res) => {
      seen.method = req.method;
      seen.url = req.url;
      seen.header = req.headers[LEASE_HEADER] as string | undefined;
      seen.token = req.headers["x-portless-hosts-sync-token"] as string | undefined;
      seen.origin = req.headers.origin;
      res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
      res.write(LEASE_ACK);
    });
    const result = await holdProxyLease(port, false, token);
    expect(result).toBe("held");
    expect(seen).toEqual({
      method: "POST",
      url: LEASE_PATH,
      header: "1",
      token,
      origin: undefined,
    });
  });

  it.each([
    [429, "full"],
    [503, "closing"],
    [404, "unsupported"],
  ] as Array<[number, string]>)("maps an HTTP %i answer to %s", async (status, expected) => {
    const port = await startServer((_req, res) => {
      res.writeHead(status, { "Content-Type": "text/plain" });
      res.end("nope");
    });
    expect(await holdProxyLease(port)).toBe(expected);
  });

  it("treats a 200 without the lease acknowledgement as unsupported", async () => {
    const port = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("not a lease");
    });
    expect(await holdProxyLease(port)).toBe("unsupported");
  });

  it("treats an answer that ends before the acknowledgement as unsupported", async () => {
    const port = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(LEASE_ACK.slice(0, 2));
    });
    expect(await holdProxyLease(port)).toBe("unsupported");
  });

  it("reports an unreachable proxy", async () => {
    const server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(await holdProxyLease(port)).toBe("unreachable");
  });
});

describe("acquireProxyLease", () => {
  const servers: http.Server[] = [];
  const dirs: string[] = [];
  const token = "b".repeat(64);

  afterEach(async () => {
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    servers.length = 0;
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  function stateDirWithToken(withToken = true): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-lease-policy-"));
    dirs.push(dir);
    if (withToken) writeHostsSyncToken(dir, token);
    return dir;
  }

  async function startServer(
    statuses: number[]
  ): Promise<{ port: number; requests: () => number }> {
    let requests = 0;
    const server = http.createServer((_req, res) => {
      const status = statuses[Math.min(requests, statuses.length - 1)]!;
      requests += 1;
      if (status === 200) {
        res.writeHead(200);
        res.write(LEASE_ACK);
        return;
      }
      res.writeHead(status);
      res.end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    return { port: (server.address() as AddressInfo).port, requests: () => requests };
  }

  const running = async () => true;

  it("needs no lease without idle exit, a state directory, or a hosts-sync token", async () => {
    const { port, requests } = await startServer([200]);
    const stateDir = stateDirWithToken();

    expect(await acquireProxyLease({ port, tls: false, idleExit: 0, stateDir }, running)).toEqual({
      kind: "none",
    });
    expect(
      await acquireProxyLease({ port, tls: false, idleExit: 5, stateDir: null }, running)
    ).toEqual({ kind: "none" });
    expect(
      await acquireProxyLease(
        { port, tls: false, idleExit: 5, stateDir: stateDirWithToken(false) },
        running
      )
    ).toEqual({ kind: "none" });
    expect(requests()).toBe(0);
  });

  it("asks again while a running proxy answers that it is shutting down", async () => {
    const { port, requests } = await startServer([503, 503, 200]);

    const lease = await acquireProxyLease(
      { port, tls: false, idleExit: 5, stateDir: stateDirWithToken() },
      running
    );

    expect(lease.kind).toBe("held");
    expect(requests()).toBe(3);
    if (lease.kind === "held") lease.release();
  });

  it("asks for a restart once a shutting down proxy stops running", async () => {
    const { port, requests } = await startServer([503]);

    const lease = await acquireProxyLease(
      { port, tls: false, idleExit: 5, stateDir: stateDirWithToken() },
      async () => false
    );

    expect(lease).toEqual({ kind: "restart" });
    expect(requests()).toBe(1);
  });

  it("reports a full proxy and treats an unsupported answer as no lease", async () => {
    const full = await startServer([429]);
    const unsupported = await startServer([404]);
    const stateDir = stateDirWithToken();

    expect(
      await acquireProxyLease({ port: full.port, tls: false, idleExit: 5, stateDir }, running)
    ).toEqual({ kind: "full" });
    expect(
      await acquireProxyLease(
        { port: unsupported.port, tls: false, idleExit: 5, stateDir },
        running
      )
    ).toEqual({ kind: "none" });
  });
});
