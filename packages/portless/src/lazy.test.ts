import { afterEach, describe, expect, it } from "vitest";
import * as http from "node:http";
import { createLazyStarter, LAZY_START_PATH, notifyLazyStart, type LazyStarter } from "./lazy.js";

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
  method = "POST"
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, agent: false }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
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

    expect(await post(created.controlPort)).toEqual({ status: 204, body: "" });
    await waitFor(() => starts === 1);

    expect(await post(created.controlPort)).toEqual({ status: 204, body: "" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(starts).toBe(1);
  });

  it("accepts only POST on the start path", async () => {
    let starts = 0;
    const created = await starter();
    created.arm(() => {
      starts++;
    });

    expect((await post(created.controlPort, LAZY_START_PATH, "GET")).status).toBe(404);
    expect((await post(created.controlPort, "/other")).status).toBe(404);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(starts).toBe(0);
  });

  it("starts the command for a trigger that arrived before arming", async () => {
    let starts = 0;
    const created = await starter();

    expect((await post(created.controlPort)).status).toBe(204);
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

    await expect(post(port)).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });
});

describe("notifyLazyStart", () => {
  it("triggers the control server", async () => {
    let starts = 0;
    const created = await starter();
    created.arm(() => {
      starts++;
    });

    notifyLazyStart({ controlPort: created.controlPort });
    await waitFor(() => starts === 1);
  });

  it("stays quiet when the control server is gone", async () => {
    const created = await starter();
    const port = created.controlPort;
    created.close();
    starters.splice(starters.indexOf(created), 1);

    expect(() => notifyLazyStart({ controlPort: port })).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  it("does nothing for a booting route without a control port", () => {
    expect(() => notifyLazyStart({ booting: true })).not.toThrow();
  });
});
