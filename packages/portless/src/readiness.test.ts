import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createProxyServer } from "./proxy.js";
import {
  probeAppReadiness,
  resolveAppTarget,
  waitForAppReadiness,
  type ReadinessPhase,
} from "./readiness.js";
import { RouteStore } from "./routes.js";
import { createLazyStarter } from "./lazy.js";

const servers: net.Server[] = [];
const savedEnv = { ...process.env };
let stateDir: string;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-readiness-"));
  process.env.PORTLESS_STATE_DIR = stateDir;
  delete process.env.PORTLESS_PORT;
  delete process.env.PORTLESS_TLD;
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map(close));
  for (const key of ["PORTLESS_STATE_DIR", "PORTLESS_PORT", "PORTLESS_TLD"]) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

async function close(server: net.Server): Promise<void> {
  if (!server.listening) return;
  (server as http.Server).closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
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
    await listen(net.createServer(), port);

    const result = await waiting;
    expect(result).toMatchObject({ phase: "listening", ready: true, timedOut: false, port });
    expect(phases).toEqual(["waiting_for_route", "waiting_for_listener", "listening"]);
  });

  it("wakes an idle lazy route through the proxy and waits until it listens", async () => {
    const appPort = await freePort();
    const proxyPort = await freePort();
    const starter = await createLazyStarter();
    let starts = 0;
    let registeredAt = 0;
    starter.arm(() => {
      starts++;
      void listen(
        http.createServer((_request, response) => response.end("ok")),
        appPort
      ).then(() => {
        // The run clears the marker once it confirms the started command.
        new RouteStore(stateDir).setLazyMarker(
          ["lazy.localhost"],
          { pid: process.pid, registeredAt },
          null
        );
      });
    });
    try {
      const lazy = { controlPort: starter.controlPort, token: starter.token };
      const getRoutes = () => [{ hostname: "lazy.localhost", port: appPort, lazy }];
      await listen(createProxyServer({ getRoutes, proxyPort }) as http.Server, proxyPort);
      process.env.PORTLESS_PORT = String(proxyPort);
      ({ registeredAt } = await new RouteStore(stateDir).register({
        hostnames: ["lazy.localhost"],
        pid: process.pid,
        port: appPort,
        lazy,
      }));

      const result = await waitForAppReadiness({
        name: "lazy",
        noWorktree: true,
        timeoutMs: 5_000,
        pollIntervalMs: 25,
      });
      expect(result).toMatchObject({ phase: "listening", ready: true, timedOut: false });
      expect(starts).toBe(1);
    } finally {
      starter.close();
    }
  });

  it("never reports a lazy route ready while its marker is set, even if its port accepts", async () => {
    const appPort = await freePort();
    const proxyPort = await freePort();
    const starter = await createLazyStarter();
    let starts = 0;
    starter.arm(() => starts++);
    try {
      const lazy = { controlPort: starter.controlPort, token: starter.token };
      const getRoutes = () => [{ hostname: "held.localhost", port: appPort, lazy }];
      await listen(createProxyServer({ getRoutes, proxyPort }) as http.Server, proxyPort);
      process.env.PORTLESS_PORT = String(proxyPort);
      const store = new RouteStore(stateDir);
      const { registeredAt } = await store.register({
        hostnames: ["held.localhost"],
        pid: process.pid,
        port: appPort,
        lazy,
      });
      // The run's placeholder listener, or an unconfirmed command, holds the port.
      await listen(
        net.createServer((socket) => socket.destroy()),
        appPort
      );

      const idle = await waitForAppReadiness({
        name: "held",
        noWorktree: true,
        timeoutMs: 300,
        pollIntervalMs: 25,
      });
      expect(idle).toMatchObject({ phase: "waiting_for_listener", ready: false, timedOut: true });
      expect(starts).toBe(1);

      store.setLazyMarker(["held.localhost"], { pid: process.pid, registeredAt }, {});
      const booting = await waitForAppReadiness({
        name: "held",
        noWorktree: true,
        timeoutMs: 300,
        pollIntervalMs: 25,
      });
      expect(booting).toMatchObject({
        phase: "waiting_for_listener",
        ready: false,
        timedOut: true,
      });
    } finally {
      starter.close();
    }
  });

  it("waits for /health through the proxy from 503 to 200", async () => {
    let status = 503;
    const backendPort = await listen(
      http.createServer((_request, response) => {
        response.writeHead(status, { "content-type": "text/plain" });
        response.end(String(status));
      })
    );
    const proxyPort = await freePort();
    const getRoutes = () => [{ hostname: "app.localhost", port: backendPort }];
    await listen(createProxyServer({ getRoutes, proxyPort }) as http.Server, proxyPort);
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
    expect(result).toMatchObject({ phase: "ready", ready: true, httpStatus: 200, timedOut: false });
  });

  it("cuts off a streaming JSON error at timeoutMs", async () => {
    const backendPort = await listen(net.createServer());
    const proxy = http.createServer((request, response) => {
      response.writeHead(503, { "content-type": "application/json", "x-portless": "1" });
      if (request.method === "HEAD") {
        response.end();
        return;
      }
      response.write('{"error":"not_ready","message":"');
      const timer = setInterval(() => response.write("x".repeat(256)), 5);
      response.on("close", () => clearInterval(timer));
    });
    const proxyPort = await listen(proxy);
    process.env.PORTLESS_PORT = String(proxyPort);
    await new RouteStore(stateDir).register({
      hostnames: ["app.localhost"],
      pid: process.pid,
      port: backendPort,
    });

    const startedAt = Date.now();
    const result = await waitForAppReadiness({
      name: "app",
      noWorktree: true,
      path: "/health",
      expectedStatus: 200,
      timeoutMs: 300,
      pollIntervalMs: 25,
    });

    expect(result).toMatchObject({ ready: false, timedOut: true, phase: "waiting_for_http" });
    expect(Date.now() - startedAt).toBeLessThan(1_500);
  });

  it("closes streaming SSE probe sockets immediately after reading status", async () => {
    const openSockets = new Set<net.Socket>();
    const backend = http.createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      response.write("data: open\n\n");
    });
    backend.on("connection", (socket) => {
      openSockets.add(socket);
      socket.on("close", () => openSockets.delete(socket));
    });
    const backendPort = await listen(backend);
    const proxy = createProxyServer({
      getRoutes: () => [{ hostname: "app.localhost", port: backendPort }],
      proxyPort: 0,
      onError: () => {},
    });
    const proxyPort = await listen(proxy);
    process.env.PORTLESS_PORT = String(proxyPort);
    await new RouteStore(stateDir).register({
      hostnames: ["app.localhost"],
      pid: process.pid,
      port: backendPort,
    });

    const target = await resolveAppTarget({ name: "app", noWorktree: true });
    for (let i = 0; i < 5; i += 1) {
      const snapshot = await probeAppReadiness(target, { path: "/events" });
      expect(snapshot).toMatchObject({ ready: true, phase: "ready", httpStatus: 200 });
    }

    const deadline = Date.now() + 2_000;
    while (openSockets.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(openSockets.size).toBe(0);
  });

  it("finds a listener on the route's bind address, not just 127.0.0.1", async (ctx) => {
    const backend = net.createServer();
    const bound = await new Promise<boolean>((resolve) => {
      backend.once("error", () => resolve(false));
      backend.listen(0, "127.0.0.2", () => resolve(true));
    });
    // macOS runs without the 127.0.0.0/8 aliases configured until added.
    if (!bound) ctx.skip();
    servers.push(backend);
    const port = (backend.address() as net.AddressInfo).port;
    process.env.PORTLESS_PORT = String(await freePort());
    await new RouteStore(stateDir).register({
      hostnames: ["app.localhost"],
      pid: process.pid,
      port,
      bindHost: "127.0.0.2",
    });

    const target = await resolveAppTarget({ name: "app", noWorktree: true });
    const snapshot = await probeAppReadiness(target);
    expect(snapshot).toMatchObject({ phase: "listening", ready: true, port });
  });

  it("still waits when nothing listens on the route's bind address", async (ctx) => {
    const backend = net.createServer();
    const bound = await new Promise<boolean>((resolve) => {
      backend.once("error", () => resolve(false));
      backend.listen(0, "127.0.0.2", () => resolve(true));
    });
    if (!bound) ctx.skip();
    servers.push(backend);
    const port = (backend.address() as net.AddressInfo).port;
    process.env.PORTLESS_PORT = String(await freePort());
    await new RouteStore(stateDir).register({
      hostnames: ["app.localhost"],
      pid: process.pid,
      port,
      bindHost: "127.0.0.3",
    });

    const target = await resolveAppTarget({ name: "app", noWorktree: true });
    const snapshot = await probeAppReadiness(target);
    expect(snapshot).toMatchObject({ phase: "waiting_for_listener", ready: false });
  });

  it("aborts without stopping the app server", async () => {
    const port = await listen(http.createServer((_request, response) => response.end("ok")));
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
        .get({ host: "127.0.0.1", port }, (response) => {
          let text = "";
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () => resolve(text));
        })
        .on("error", reject);
    });
    expect(body).toBe("ok");
  });
});
