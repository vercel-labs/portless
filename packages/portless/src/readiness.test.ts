import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createProxyServer } from "./proxy.js";
import { waitForAppReadiness, type ReadinessPhase } from "./readiness.js";
import { RouteStore } from "./routes.js";

const servers: net.Server[] = [];
let stateDir: string;
let previousEnv: {
  state: string | undefined;
  port: string | undefined;
  tld: string | undefined;
};

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-readiness-"));
  previousEnv = {
    state: process.env.PORTLESS_STATE_DIR,
    port: process.env.PORTLESS_PORT,
    tld: process.env.PORTLESS_TLD,
  };
  process.env.PORTLESS_STATE_DIR = stateDir;
  delete process.env.PORTLESS_PORT;
  delete process.env.PORTLESS_TLD;
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => close(server)));
  if (previousEnv.state === undefined) delete process.env.PORTLESS_STATE_DIR;
  else process.env.PORTLESS_STATE_DIR = previousEnv.state;
  if (previousEnv.port === undefined) delete process.env.PORTLESS_PORT;
  else process.env.PORTLESS_PORT = previousEnv.port;
  if (previousEnv.tld === undefined) delete process.env.PORTLESS_TLD;
  else process.env.PORTLESS_TLD = previousEnv.tld;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

async function close(server: net.Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    (server as http.Server).closeAllConnections?.();
  });
}

async function listen(server: net.Server, port = 0): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return (server.address() as net.AddressInfo).port;
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  await close(server);
  return port;
}

async function waitForValue(values: readonly string[], value: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!values.includes(value)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${value}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("waitForAppReadiness", () => {
  it("walks waiting_for_route to waiting_for_listener to listening", async () => {
    const port = await freePort();
    const phases: ReadinessPhase[] = [];
    const waiting = waitForAppReadiness({
      name: "app",
      noWorktree: true,
      timeoutMs: 5_000,
      pollIntervalMs: 25,
      onStateChange: (snapshot) => phases.push(snapshot.phase),
    });

    await waitForValue(phases, "waiting_for_route");
    await new RouteStore(stateDir).register({
      hostnames: ["app.localhost"],
      pid: process.pid,
      port,
    });
    await waitForValue(phases, "waiting_for_listener");

    const backend = net.createServer();
    await listen(backend, port);
    const result = await waiting;

    expect(result).toMatchObject({ phase: "listening", ready: true, timedOut: false, port });
    expect(phases).toEqual(["waiting_for_route", "waiting_for_listener", "listening"]);
  });

  it("waits for /health through the proxy from 503 to 200", async () => {
    let status = 503;
    const backend = http.createServer((_req, res) => {
      res.writeHead(status, { "content-type": "text/plain" });
      res.end(String(status));
    });
    const backendPort = await listen(backend);
    const proxy = createProxyServer({
      getRoutes: () => [{ hostname: "app.localhost", port: backendPort }],
      proxyPort: 1355,
      onError: () => {},
    }) as http.Server;
    const proxyPort = await listen(proxy);
    process.env.PORTLESS_PORT = String(proxyPort);
    await new RouteStore(stateDir).register({
      hostnames: ["app.localhost"],
      pid: process.pid,
      port: backendPort,
    });

    const phases: string[] = [];
    const waiting = waitForAppReadiness({
      name: "app",
      noWorktree: true,
      path: "/health",
      expectedStatus: 200,
      timeoutMs: 5_000,
      pollIntervalMs: 25,
      onStateChange: (snapshot) => phases.push(`${snapshot.phase}:${snapshot.httpStatus ?? ""}`),
    });

    await waitForValue(phases, "waiting_for_http:503");
    status = 200;
    const result = await waiting;

    expect(result).toMatchObject({
      phase: "ready",
      ready: true,
      httpStatus: 200,
      timedOut: false,
    });
    expect(phases).toContain("waiting_for_http:503");
  });

  it("aborts without stopping the app server", async () => {
    const backend = http.createServer((_req, res) => res.end("ok"));
    const port = await listen(backend);
    const controller = new AbortController();
    const phases: ReadinessPhase[] = [];
    const waiting = waitForAppReadiness({
      name: "app",
      noWorktree: true,
      timeoutMs: 5_000,
      pollIntervalMs: 25,
      signal: controller.signal,
      onStateChange: (snapshot) => phases.push(snapshot.phase),
    });

    await waitForValue(phases, "waiting_for_route");
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });

    const body = await new Promise<string>((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port }, (res) => {
          let text = "";
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () => resolve(text));
        })
        .on("error", reject);
    });
    expect(body).toBe("ok");
  });
});
