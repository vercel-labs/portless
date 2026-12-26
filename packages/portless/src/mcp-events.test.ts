import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createEventManager, type EventOccurrence } from "./mcp-events.js";
import { RouteStore } from "./routes.js";

type Message = Record<string, unknown>;
type Manager = ReturnType<typeof createEventManager>;
const servers: net.Server[] = [],
  managers: Manager[] = [],
  envKeys = ["PORTLESS_STATE_DIR", "PORTLESS_PORT", "PORTLESS_TLD"];
let stateDir: string, previousEnv: Record<string, string | undefined>;
beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-events-"));
  previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  process.env.PORTLESS_STATE_DIR = stateDir;
  delete process.env.PORTLESS_PORT;
  delete process.env.PORTLESS_TLD;
});
afterEach(async () => {
  for (const manager of managers.splice(0)) manager.shutdown();
  await Promise.all(servers.splice(0).map((server) => close(server)));
  for (const key of envKeys) {
    const value = previousEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function close(server: net.Server): Promise<void> {
  return server.listening
    ? new Promise((resolve) => server.close(() => resolve()))
    : Promise.resolve();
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
function manager(emit?: (message: Message) => void): Manager {
  const created = createEventManager(emit ? { emit } : {});
  managers.push(created);
  return created;
}
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function waitFor<T>(read: () => T | undefined, label: string): Promise<T> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(10);
  }
}
const subscriptionIdOf = (message: Message) =>
  (
    (message.params as Record<string, unknown> | undefined)?._meta as
      | Record<string, unknown>
      | undefined
  )?.["io.modelcontextprotocol/subscriptionId"];
const eventData = (message: Message) =>
  (message.params as Record<string, unknown>).data as Record<string, unknown>;
const eventNotifications = (messages: Message[], id: string | number) =>
  messages.filter(
    (message) => message.method === "notifications/events/event" && subscriptionIdOf(message) === id
  );
const changesOf = (result: Record<string, unknown>) =>
  (result.events as EventOccurrence[]).map((event) => event.data.change);

describe("createEventManager", () => {
  it("lists event types and rejects unknown events", async () => {
    const events = manager();
    const page = events.listEvents() as { events: Array<Record<string, unknown>> };
    expect(page.events.map((event) => event.name)).toEqual([
      "route_changed",
      "app_readiness_changed",
    ]);
    expect(page.events[0]!.delivery).toEqual(["poll", "push"]);
    expect(
      (events.listEvents("1") as { events: Array<Record<string, unknown>> }).events.map(
        (event) => event.name
      )
    ).toEqual(["app_readiness_changed"]);
    await expect(events.pollEvents({ name: "missing", cursor: null })).rejects.toMatchObject({
      code: -32023,
      data: { kind: "event" },
    });
  });
  it("baselines polls and reports route add, update, and remove", async () => {
    const events = manager(),
      store = new RouteStore(stateDir);
    const baseline = await events.pollEvents({ name: "route_changed", cursor: null });
    expect(baseline).toMatchObject({
      events: [],
      truncated: false,
      hasMore: false,
      nextPollMs: 1_000,
    });
    const port = await freePort();
    await store.register({ hostnames: ["app.localhost"], pid: process.pid, port });
    const added = await events.pollEvents({
      name: "route_changed",
      cursor: baseline.cursor as string,
    });
    expect((added.events as EventOccurrence[])[0]!.data).toMatchObject({
      change: "added",
      hostname: "app.localhost",
      routeState: "active",
    });
    await store.register({ hostnames: ["app.localhost"], pid: process.pid, port: port + 1 });
    const updated = await events.pollEvents({
      name: "route_changed",
      cursor: added.cursor as string,
    });
    store.remove(["app.localhost"], process.pid);
    const removed = await events.pollEvents({
      name: "route_changed",
      cursor: updated.cursor as string,
    });
    expect([...changesOf(updated), ...changesOf(removed)]).toEqual(["updated", "removed"]);
  });
  it("reports a lazy route's start state and its transitions", async () => {
    const events = manager(),
      store = new RouteStore(stateDir);
    const baseline = await events.pollEvents({ name: "route_changed", cursor: null });
    await store.register({
      hostnames: ["lazy.localhost"],
      pid: process.pid,
      port: await freePort(),
      lazy: { controlPort: 43210, token: "b".repeat(64) },
    });
    const added = await events.pollEvents({
      name: "route_changed",
      cursor: baseline.cursor as string,
    });
    const addedData = (added.events as EventOccurrence[])[0]!.data;
    expect(addedData).toMatchObject({ change: "added", hostname: "lazy.localhost", lazy: "idle" });
    expect(JSON.stringify(addedData)).not.toContain("43210");

    store.updateRoute("lazy.localhost", { lazy: {} });
    const starting = await events.pollEvents({
      name: "route_changed",
      cursor: added.cursor as string,
    });
    expect((starting.events as EventOccurrence[]).map((event) => event.data)).toEqual([
      expect.objectContaining({ change: "updated", lazy: "starting" }),
    ]);

    store.updateRoute("lazy.localhost", { lazy: null });
    const serving = await events.pollEvents({
      name: "route_changed",
      cursor: starting.cursor as string,
    });
    const servingData = (serving.events as EventOccurrence[]).map((event) => event.data);
    expect(servingData).toEqual([expect.objectContaining({ change: "updated" })]);
    expect(servingData[0]).not.toHaveProperty("lazy");
  });
  it("captures a transient add and remove between polls", async () => {
    const events = manager(),
      store = new RouteStore(stateDir);
    const baseline = await events.pollEvents({ name: "route_changed", cursor: null });
    await store.register({
      hostnames: ["app.localhost"],
      pid: process.pid,
      port: await freePort(),
    });
    await delay(350);
    store.remove(["app.localhost"], process.pid);
    await delay(350);
    const result = await events.pollEvents({
      name: "route_changed",
      cursor: baseline.cursor as string,
    });
    expect(changesOf(result)).toEqual(["added", "removed"]);
  });
  it("caps a poll batch with maxEvents and reports hasMore", async () => {
    const events = manager(),
      store = new RouteStore(stateDir);
    const baseline = await events.pollEvents({ name: "route_changed", cursor: null });
    await store.register({
      hostnames: ["a.localhost", "b.localhost", "c.localhost"],
      pid: process.pid,
      port: await freePort(),
    });
    const first = await events.pollEvents({
      name: "route_changed",
      cursor: baseline.cursor as string,
      maxEvents: 2,
    });
    expect(first.events).toHaveLength(2);
    expect(first.hasMore).toBe(true);
    const second = await events.pollEvents({
      name: "route_changed",
      cursor: first.cursor as string,
    });
    expect(second.events).toHaveLength(1);
    expect(second.hasMore).toBe(false);
  });
  it("marks expired and stale-generation cursors as truncated", async () => {
    const events = manager(),
      store = new RouteStore(stateDir);
    const baseline = await events.pollEvents({ name: "route_changed", cursor: null });
    await store.register({
      hostnames: ["app.localhost"],
      pid: process.pid,
      port: await freePort(),
    });
    await events.pollEvents({ name: "route_changed", cursor: baseline.cursor as string });
    await delay(20);
    const expired = await events.pollEvents({
      name: "route_changed",
      cursor: baseline.cursor as string,
      maxAgeMs: 1,
    });
    expect(expired).toMatchObject({ events: [], truncated: true });
    const cursor = baseline.cursor as string;
    expect(
      (
        await events.pollEvents({
          name: "route_changed",
          cursor: `${cursor[0] === "0" ? "1" : "0"}${cursor.slice(1)}`,
        })
      ).truncated
    ).toBe(true);
  });
  it("streams route changes and stops after cancellation", async () => {
    const messages: Message[] = [],
      events = manager((message) => messages.push(message)),
      store = new RouteStore(stateDir);
    await events.streamEvents(7, { name: "route_changed", arguments: {}, cursor: null });
    expect(
      messages.find((message) => message.method === "notifications/events/active")!.params
    ).toMatchObject({ truncated: false, heartbeatMs: 30_000 });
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
    expect(events.cancelStream(7, { sendComplete: true })).toBe(true);
    const count = eventNotifications(messages, 7).length;
    store.remove(["app.localhost"], process.pid);
    await delay(600);
    expect(eventNotifications(messages, 7)).toHaveLength(count);
    expect(events.cancelStream(7)).toBe(false);
  });
  it("streams app readiness transitions", async () => {
    const messages: Message[] = [],
      events = manager((message) => messages.push(message)),
      store = new RouteStore(stateDir);
    const port = await freePort();
    await events.streamEvents("readiness", {
      name: "app_readiness_changed",
      arguments: { name: "app", noWorktree: true },
      cursor: null,
    });
    await store.register({ hostnames: ["app.localhost"], pid: process.pid, port });
    const waiting = await waitFor(
      () =>
        eventNotifications(messages, "readiness").find(
          (message) => eventData(message).state === "waiting_for_listener"
        ),
      "waiting_for_listener"
    );
    expect(eventData(waiting).previousState).toBe("waiting_for_route");
    await listen(net.createServer(), port);
    const listening = await waitFor(
      () =>
        eventNotifications(messages, "readiness").find(
          (message) => eventData(message).state === "listening"
        ),
      "listening"
    );
    expect(eventData(listening)).toMatchObject({
      previousState: "waiting_for_listener",
      ready: true,
      name: "app",
      hostname: "app.localhost",
      port,
    });
    expect(events.cancelStream("readiness", { sendComplete: true })).toBe(true);
  });
  it("enforces the concurrent stream capacity limit", async () => {
    const events = manager();
    const results = await Promise.allSettled(
      Array.from({ length: 33 }, (_, index) =>
        events.streamEvents(index, { name: "route_changed", arguments: {}, cursor: null })
      )
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(32);
    expect(
      (results.find((result) => result.status === "rejected") as PromiseRejectedResult).reason
    ).toMatchObject({ code: -32025 });
  });
});
