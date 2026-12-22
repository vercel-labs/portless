import { afterEach, describe, expect, it } from "vitest";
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
  it("clears the marker once the app listens", async () => {
    let checks = 0;
    let cleared = 0;
    const listening = await watchLazyBoot({
      isListening: async () => ++checks >= 3,
      clear: () => cleared++,
      attempts: 10,
      intervalMs: 1,
    });
    expect(listening).toBe(true);
    expect(checks).toBe(3);
    expect(cleared).toBe(1);
  });

  it("clears the marker when the boot budget runs out", async () => {
    let checks = 0;
    let cleared = 0;
    const listening = await watchLazyBoot({
      isListening: async () => {
        checks++;
        return false;
      },
      clear: () => cleared++,
      attempts: 4,
      intervalMs: 1,
    });
    expect(listening).toBe(false);
    expect(checks).toBe(4);
    expect(cleared).toBe(1);
  });

  it("clears the marker when a probe fails", async () => {
    let cleared = 0;
    const listening = await watchLazyBoot({
      isListening: async () => {
        throw new Error("probe failed");
      },
      clear: () => cleared++,
      attempts: 4,
      intervalMs: 1,
    });
    expect(listening).toBe(false);
    expect(cleared).toBe(1);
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

  function tryListen(port: number): Promise<net.Server | NodeJS.ErrnoException> {
    return new Promise((resolve) => {
      const server = net.createServer();
      server.once("error", (err: NodeJS.ErrnoException) => resolve(err));
      server.listen(port, "127.0.0.1", () => resolve(server));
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
});
