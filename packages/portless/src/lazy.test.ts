import { afterEach, describe, expect, it, vi } from "vitest";
import * as http from "node:http";
import * as net from "node:net";
import {
  createLazyStarter,
  holdLazyPort,
  LAZY_START_PATH,
  LAZY_TOKEN_HEADER,
  notifyLazyStart,
  watchLazyBoot,
  type LazyStarter,
} from "./lazy.js";

const starters: LazyStarter[] = [];

afterEach(() => {
  for (const starter of starters.splice(0)) starter.close();
});

async function starter(): Promise<LazyStarter> {
  const created = await createLazyStarter();
  starters.push(created);
  return created;
}

function post(
  port: number,
  path = LAZY_START_PATH,
  method = "POST",
  headers: http.OutgoingHttpHeaders = {}
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const options = { host: "127.0.0.1", port, path, method, agent: false, headers };
    const req = http.request(options, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

function auth(created: LazyStarter): http.OutgoingHttpHeaders {
  return { [LAZY_TOKEN_HEADER]: created.token };
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the command to start");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("createLazyStarter", () => {
  it("starts the command once on the first trigger", async () => {
    let starts = 0;
    const created = await starter();
    created.arm(() => {
      starts++;
    });

    expect(await post(created.controlPort, LAZY_START_PATH, "POST", auth(created))).toEqual({
      status: 204,
      body: "",
    });
    await waitFor(() => starts === 1);

    expect(await post(created.controlPort, LAZY_START_PATH, "POST", auth(created))).toEqual({
      status: 204,
      body: "",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(starts).toBe(1);
  });

  it("accepts only POST on the start path", async () => {
    let starts = 0;
    const created = await starter();
    created.arm(() => {
      starts++;
    });

    expect((await post(created.controlPort, LAZY_START_PATH, "GET", auth(created))).status).toBe(
      404
    );
    expect((await post(created.controlPort, "/other", "POST", auth(created))).status).toBe(404);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(starts).toBe(0);
  });

  it("refuses a start request without the route's token", async () => {
    let starts = 0;
    const created = await starter();
    created.arm(() => {
      starts++;
    });
    expect(created.token).toMatch(/^[0-9a-f]{64}$/);

    expect(await post(created.controlPort)).toEqual({ status: 403, body: "Forbidden" });
    const wrong = { [LAZY_TOKEN_HEADER]: "0".repeat(64) };
    expect((await post(created.controlPort, LAZY_START_PATH, "POST", wrong)).status).toBe(403);
    const short = { [LAZY_TOKEN_HEADER]: created.token.slice(1) };
    expect((await post(created.controlPort, LAZY_START_PATH, "POST", short)).status).toBe(403);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(starts).toBe(0);

    expect((await post(created.controlPort, LAZY_START_PATH, "POST", auth(created))).status).toBe(
      204
    );
    await waitFor(() => starts === 1);
  });

  it("gives each starter its own token", async () => {
    const first = await starter();
    const second = await starter();
    expect(first.token).not.toBe(second.token);
  });

  it("starts the command for a trigger that arrived before arming", async () => {
    let starts = 0;
    const created = await starter();

    expect((await post(created.controlPort, LAZY_START_PATH, "POST", auth(created))).status).toBe(
      204
    );
    created.arm(() => {
      starts++;
    });
    await waitFor(() => starts === 1);
  });

  it("stops listening once closed", async () => {
    const created = await starter();
    created.arm(() => {});
    const port = created.controlPort;
    created.close();
    starters.splice(starters.indexOf(created), 1);

    await expect(post(port, LAZY_START_PATH, "POST", auth(created))).rejects.toMatchObject({
      code: "ECONNREFUSED",
    });
  });
});

describe("notifyLazyStart", () => {
  it("triggers the control server", async () => {
    let starts = 0;
    const created = await starter();
    created.arm(() => {
      starts++;
    });

    notifyLazyStart({ controlPort: created.controlPort, token: created.token });
    await waitFor(() => starts === 1);
  });

  it("stays quiet when the control server is gone", async () => {
    const created = await starter();
    const port = created.controlPort;
    created.close();
    starters.splice(starters.indexOf(created), 1);

    expect(() => notifyLazyStart({ controlPort: port, token: created.token })).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  it("does nothing for a booting route without a control port", () => {
    expect(() => notifyLazyStart({})).not.toThrow();
  });
});

describe("watchLazyBoot", () => {
  /** Each check advances a fake monotonic clock by 10ms. */
  function watch(
    results: Array<"started" | "other" | "unknown" | Error>,
    options: { timeoutMs?: number; cancelAfter?: number } = {}
  ) {
    const calls = { checks: 0, cleared: 0, failed: [] as string[] };
    let clock = 0;
    const done = watchLazyBoot({
      check: async () => {
        clock += 10;
        const next = results[Math.min(calls.checks++, results.length - 1)]!;
        if (next instanceof Error) throw next;
        return next;
      },
      clear: () => calls.cleared++,
      fail: (reason) => calls.failed.push(reason),
      timeoutMs: options.timeoutMs ?? 1_000,
      intervalMs: 1,
      now: () => clock,
      cancelled: () => options.cancelAfter !== undefined && calls.checks >= options.cancelAfter,
    });
    return { calls, done };
  }

  it("clears the marker once the started command holds the port", async () => {
    const { calls, done } = watch(["unknown", "unknown", "started"]);
    expect(await done).toBe("started");
    expect(calls.checks).toBe(3);
    expect(calls.cleared).toBe(1);
    expect(calls.failed).toEqual([]);
  });

  it("keeps the marker and fails when another process holds the port", async () => {
    const { calls, done } = watch(["unknown", "other", "started"]);
    expect(await done).toBe("other");
    expect(calls.checks).toBe(2);
    expect(calls.cleared).toBe(0);
    expect(calls.failed).toEqual(["other"]);
  });

  it("keeps the marker and fails once the deadline passes", async () => {
    const { calls, done } = watch(["unknown"], { timeoutMs: 30 });
    expect(await done).toBe("timeout");
    expect(calls.checks).toBe(3);
    expect(calls.cleared).toBe(0);
    expect(calls.failed).toEqual(["timeout"]);
  });

  it("does not clear the marker for a check that finishes after the deadline", async () => {
    // The second check starts at 10ms and reports started at 20ms, past 15ms.
    const { calls, done } = watch(["unknown", "started"], { timeoutMs: 15 });
    expect(await done).toBe("timeout");
    expect(calls.checks).toBe(2);
    expect(calls.cleared).toBe(0);
    expect(calls.failed).toEqual(["timeout"]);
  });

  it("treats a failed check as unknown and keeps checking", async () => {
    const { calls, done } = watch([new Error("probe failed"), "started"]);
    expect(await done).toBe("started");
    expect(calls.checks).toBe(2);
    expect(calls.cleared).toBe(1);
  });

  it("leaves the route alone once the run stops, even after a passing check", async () => {
    const { calls, done } = watch(["unknown", "started"], { cancelAfter: 2 });
    expect(await done).toBe("cancelled");
    expect(calls.cleared).toBe(0);
    expect(calls.failed).toEqual([]);
  });

  it("measures the deadline on a monotonic clock, not the wall clock", async () => {
    const realNow = Date.now.bind(Date);
    let checks = 0;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 3_600_000 * checks);
    try {
      const result = await watchLazyBoot({
        check: async () => (++checks >= 3 ? "started" : "unknown"),
        clear: () => {},
        fail: () => {},
        timeoutMs: 5_000,
        intervalMs: 1,
      });
      expect(result).toBe("started");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("holdLazyPort", () => {
  async function freePort(): Promise<number> {
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
  }

  function tryListen(
    port: number,
    host = "127.0.0.1"
  ): Promise<net.Server | NodeJS.ErrnoException> {
    return new Promise((resolve) => {
      const server = net.createServer();
      server.once("error", (err: NodeJS.ErrnoException) => resolve(err));
      server.listen(port, host, () => resolve(server));
    });
  }

  /** A port the OS assigns free on `host`. */
  async function freePortOn(host: string): Promise<number> {
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, host, resolve));
    const port = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
  }

  /** A port free on every host given. */
  async function freePortOnAll(hosts: string[]): Promise<number> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const port = await freePortOn(hosts[0]);
      let free = true;
      for (const host of hosts) {
        const probe = await tryListen(port, host);
        if (!(probe instanceof net.Server)) {
          free = false;
          break;
        }
        await new Promise<void>((resolve) => probe.close(() => resolve()));
      }
      if (free) return port;
    }
    throw new Error(`No port free on ${hosts.join(", ")}`);
  }

  function canBindHost(host: string): Promise<boolean> {
    return new Promise((resolve) => {
      const probe = net.createServer();
      probe.once("error", () => resolve(false));
      probe.listen(0, host, () => probe.close(() => resolve(true)));
    });
  }

  it("keeps another listener off the port until released", async () => {
    const port = await freePort();
    const hold = await holdLazyPort(port);
    try {
      const blocked = await tryListen(port);
      expect(blocked).toMatchObject({ code: "EADDRINUSE" });
    } finally {
      await hold.release();
      await hold.release();
    }
    const app = await tryListen(port);
    expect(app).toBeInstanceOf(net.Server);
    await new Promise<void>((resolve) => (app as net.Server).close(() => resolve()));
  });

  it("refuses a port another program already holds", async () => {
    const port = await freePort();
    const other = (await tryListen(port)) as net.Server;
    try {
      await expect(holdLazyPort(port)).rejects.toMatchObject({ code: "EADDRINUSE" });
    } finally {
      await new Promise<void>((resolve) => other.close(() => resolve()));
    }
  });

  it("waits for a port that a replaced process is releasing", async () => {
    const port = await freePort();
    const other = (await tryListen(port)) as net.Server;
    setTimeout(() => other.close(), 150);
    const hold = await holdLazyPort(port, { waitMs: 3_000, intervalMs: 25 });
    await hold.release();
  });

  it.skipIf(process.platform === "win32")(
    "holds the requested app host rather than the default loopback",
    async (ctx) => {
      // macOS runs without the 127.0.0.0/8 aliases until they are added.
      if (!(await canBindHost("127.0.0.2"))) ctx.skip();

      const port = await freePortOn("127.0.0.2");
      const hold = await holdLazyPort(port, { host: "127.0.0.2" });
      try {
        // The proxy dials the app here, so another program must not take it.
        const taken = await tryListen(port, "127.0.0.2");
        expect(taken).toMatchObject({ code: "EADDRINUSE" });
      } finally {
        await hold.release();
      }
      const app = await tryListen(port, "127.0.0.2");
      expect(app).toBeInstanceOf(net.Server);
      await new Promise<void>((resolve) => (app as net.Server).close(() => resolve()));
    }
  );

  it("holds only the requested app host when it is not the default loopback", async (ctx) => {
    if (!(await canBindHost("127.0.0.2"))) ctx.skip();

    const port = await freePortOnAll(["127.0.0.2", "127.0.0.1"]);
    const hold = await holdLazyPort(port, { host: "127.0.0.2" });
    try {
      // The hold covers the app's endpoint, not an unrelated loopback address.
      const free = await tryListen(port, "127.0.0.1");
      expect(free).toBeInstanceOf(net.Server);
      if (free instanceof net.Server) {
        await new Promise<void>((resolve) => free.close(() => resolve()));
      }
    } finally {
      await hold.release();
    }
  });
});
