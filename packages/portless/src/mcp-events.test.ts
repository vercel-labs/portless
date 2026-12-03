import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createEventManager, EventProtocolError, type EventOccurrence } from "./mcp-events.js";
import { RouteStore } from "./routes.js";

type Message = Record<string, unknown>;
type Manager = ReturnType<typeof createEventManager>;

const servers: net.Server[] = [];
const managers: Manager[] = [];
let stateDir: string;
let previousEnv: {
  state: string | undefined;
  port: string | undefined;
  tld: string | undefined;
};

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-events-"));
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
  for (const manager of managers.splice(0)) manager.shutdown();
  await Promise.all(servers.splice(0).map((server) => close(server)));
  if (previousEnv.state === undefined) delete process.env.PORTLESS_STATE_DIR;
  else process.env.PORTLESS_STATE_DIR = previousEnv.state;
  if (previousEnv.port === undefined) delete process.env.PORTLESS_PORT;
  else process.env.PORTLESS_PORT = previousEnv.port;
  if (previousEnv.tld === undefined) delete process.env.PORTLESS_TLD;
  else process.env.PORTLESS_TLD = previousEnv.tld;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function createManager(emit?: (message: Message) => void): Manager {
  const manager = createEventManager(emit ? { emit } : {});
  managers.push(manager);
  return manager;
}

async function close(server: net.Server): Promise<void> {
  if (!server.listening) return;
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

async function waitFor<T>(read: () => T | undefined, label: string): Promise<T> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function subscriptionIdOf(message: Message): unknown {
  const params = message.params as Record<string, unknown> | undefined;
  const meta = params?._meta as Record<string, unknown> | undefined;
  return meta?.["io.modelcontextprotocol/subscriptionId"];
}

function eventData(message: Message): Record<string, unknown> {
  return (message.params as Record<string, unknown>).data as Record<string, unknown>;
}

function eventNotifications(messages: Message[], subscriptionId: string | number): Message[] {
  return messages.filter(
    (message) =>
      message.method === "notifications/events/event" &&
      subscriptionIdOf(message) === subscriptionId
  );
}

describe("createEventManager", () => {
  it("lists event types with delivery and schemas", () => {
    const manager = createManager();
    const page = manager.listEvents() as {
      events: Array<Record<string, unknown>>;
      nextCursor?: string;
    };

    expect(page.events.map((event) => event.name)).toEqual([
      "route_changed",
      "app_readiness_changed",
    ]);
    expect(page.events[0]!.delivery).toEqual(["poll", "push"]);
    expect(page.events[0]!.inputSchema).toMatchObject({ type: "object" });
    expect(page.events[1]!.payloadSchema).toMatchObject({ type: "object" });
    expect(page.nextCursor).toBeUndefined();

    const second = manager.listEvents("1") as { events: Array<Record<string, unknown>> };
    expect(second.events.map((event) => event.name)).toEqual(["app_readiness_changed"]);
    expect(() => manager.listEvents("nope")).toThrowError(EventProtocolError);
  });

  it("baselines a null cursor and reports route add and remove", async () => {
    const manager = createManager();
    const baseline = await manager.pollEvents({ name: "route_changed", cursor: null });

    expect(baseline.events).toEqual([]);
    expect(baseline.truncated).toBe(false);
    expect(baseline.hasMore).toBe(false);
    expect(baseline.cursor).toBe("evt_0");
    expect(baseline.nextPollMs).toBe(1000);

    const store = new RouteStore(stateDir);
    await store.register({
      hostnames: ["app.localhost"],
      pid: process.pid,
      port: await freePort(),
    });

    const added = await manager.pollEvents({
      name: "route_changed",
      cursor: baseline.cursor,
    });
    const addedEvents = added.events as EventOccurrence[];
    expect(addedEvents).toHaveLength(1);
    expect(addedEvents[0]!.name).toBe("route_changed");
    expect(addedEvents[0]!.data).toMatchObject({
      change: "added",
      hostname: "app.localhost",
      routeState: "active",
    });
    expect(addedEvents[0]!.data.url).toContain("app.localhost");
    expect(added.truncated).toBe(false);

    store.remove(["app.localhost"], process.pid);

    const removed = await manager.pollEvents({
      name: "route_changed",
      cursor: added.cursor,
    });
    const removedEvents = removed.events as EventOccurrence[];
    expect(removedEvents).toHaveLength(1);
    expect(removedEvents[0]!.data).toMatchObject({
      change: "removed",
      hostname: "app.localhost",
    });
  });

  it("marks an unknown cursor as truncated", async () => {
    const manager = createManager();
    const baseline = await manager.pollEvents({ name: "route_changed", cursor: null });

    const store = new RouteStore(stateDir);
    await store.register({
      hostnames: ["app.localhost"],
      pid: process.pid,
      port: await freePort(),
    });

    const result = await manager.pollEvents({
      name: "route_changed",
      cursor: "evt_9999",
    });
    expect(result.truncated).toBe(true);
    expect((result.events as EventOccurrence[]).map((event) => event.data.change)).toEqual([
      "added",
    ]);

    const bogus = await manager.pollEvents({
      name: "route_changed",
      cursor: `${baseline.cursor}-bogus`,
    });
    expect(bogus.truncated).toBe(true);
  });

  it("caps a poll batch with maxEvents and reports hasMore", async () => {
    const manager = createManager();
    const baseline = await manager.pollEvents({ name: "route_changed", cursor: null });

    const store = new RouteStore(stateDir);
    await store.register({
      hostnames: ["a.localhost", "b.localhost", "c.localhost"],
      pid: process.pid,
      port: await freePort(),
    });

    const first = await manager.pollEvents({
      name: "route_changed",
      cursor: baseline.cursor,
      maxEvents: 2,
    });
    expect(first.events).toHaveLength(2);
    expect(first.hasMore).toBe(true);

    const second = await manager.pollEvents({
      name: "route_changed",
      cursor: first.cursor,
    });
    expect(second.events).toHaveLength(1);
    expect(second.hasMore).toBe(false);
  });

  it("rejects unknown events and invalid arguments", async () => {
    const manager = createManager();

    await expect(manager.pollEvents({ name: "missing", cursor: null })).rejects.toMatchObject({
      code: -32023,
      data: { kind: "event" },
    });
    await expect(
      manager.pollEvents({ name: "route_changed", arguments: { bogus: true }, cursor: null })
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      manager.pollEvents({
        name: "app_readiness_changed",
        arguments: { name: "app", expectedStatus: 200 },
        cursor: null,
      })
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      manager.pollEvents({
        name: "app_readiness_changed",
        arguments: { name: "app", path: "health" },
        cursor: null,
      })
    ).rejects.toMatchObject({ code: -32602 });
  });

  it("streams route changes and stops after cancellation", async () => {
    const messages: Message[] = [];
    const manager = createManager((message) => messages.push(message));

    await manager.streamEvents(7, { name: "route_changed", arguments: {}, cursor: null });

    const active = messages.find((message) => message.method === "notifications/events/active");
    expect(active).toBeDefined();
    expect(active!.params).toMatchObject({ truncated: false, heartbeatMs: 30_000 });
    expect(subscriptionIdOf(active!)).toBe(7);

    const store = new RouteStore(stateDir);
    await store.register({
      hostnames: ["app.localhost"],
      pid: process.pid,
      port: await freePort(),
    });

    const added = await waitFor(
      () =>
        eventNotifications(messages, 7).find((message) => eventData(message).change === "added"),
      "route added notification"
    );
    expect(eventData(added)).toMatchObject({ hostname: "app.localhost" });

    expect(manager.cancelStream(7, { sendComplete: true })).toBe(true);
    const complete = messages.find(
      (message) => message.id === 7 && (message.result as Record<string, unknown>)?.resultType
    );
    expect(complete?.result).toMatchObject({
      resultType: "complete",
      _meta: { "io.modelcontextprotocol/subscriptionId": 7 },
    });

    const before = eventNotifications(messages, 7).length;
    store.remove(["app.localhost"], process.pid);
    await delay(600);
    expect(eventNotifications(messages, 7)).toHaveLength(before);
    expect(manager.cancelStream(7)).toBe(false);
  });

  it("streams app readiness transitions", async () => {
    const messages: Message[] = [];
    const manager = createManager((message) => messages.push(message));
    const port = await freePort();

    await manager.streamEvents("readiness", {
      name: "app_readiness_changed",
      arguments: { name: "app", noWorktree: true },
      cursor: null,
    });
    expect(subscriptionIdOf(messages[0]!)).toBe("readiness");

    const store = new RouteStore(stateDir);
    await store.register({ hostnames: ["app.localhost"], pid: process.pid, port });

    const waiting = await waitFor(
      () =>
        eventNotifications(messages, "readiness").find(
          (message) => eventData(message).state === "waiting_for_listener"
        ),
      "waiting_for_listener notification"
    );
    expect(eventData(waiting).previousState).toBe("waiting_for_route");

    const backend = net.createServer();
    await listen(backend, port);

    const listening = await waitFor(
      () =>
        eventNotifications(messages, "readiness").find(
          (message) => eventData(message).state === "listening"
        ),
      "listening notification"
    );
    expect(eventData(listening)).toMatchObject({
      previousState: "waiting_for_listener",
      ready: true,
      name: "app",
      hostname: "app.localhost",
      port,
    });

    store.remove(["app.localhost"], process.pid);

    const gone = await waitFor(
      () =>
        eventNotifications(messages, "readiness").find(
          (message) => eventData(message).state === "waiting_for_route"
        ),
      "waiting_for_route notification"
    );
    expect(eventData(gone).previousState).toBe("listening");

    expect(manager.cancelStream("readiness", { sendComplete: true })).toBe(true);

    const before = eventNotifications(messages, "readiness").length;
    await store.register({ hostnames: ["app.localhost"], pid: process.pid, port });
    await delay(800);
    expect(eventNotifications(messages, "readiness")).toHaveLength(before);
  });
});
