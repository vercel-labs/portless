import * as crypto from "node:crypto";
import * as http from "node:http";
import * as net from "node:net";
import type { LazyRouteInfo } from "./types.js";

/** Loopback path the proxy posts to so a lazy route's command starts. */
export const LAZY_START_PATH = "/.portless/lazy/start";

/** Loopback path that tells a client whether this proxy can wake lazy routes. */
export const LAZY_CAPABILITY_PATH = "/.portless/lazy-capability";

/** Response header that marks a proxy with lazy route support. */
export const LAZY_CAPABILITY_HEADER = "X-Portless-Lazy";

/** Request header carrying the route's start token to the control server. */
export const LAZY_TOKEN_HEADER = "X-Portless-Lazy-Token";

/** Shape of a start token: 32 random bytes as lowercase hex. */
export const LAZY_TOKEN_PATTERN = /^[0-9a-f]{64}$/;

/** Whether `presented` matches `expected`, compared in constant time. */
function tokenMatches(presented: string | string[] | undefined, expected: string): boolean {
  if (typeof presented !== "string") return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** How long the proxy waits for a lazy route's control server to answer (ms). */
const LAZY_START_TIMEOUT_MS = 2_000;

/** A lazy run's loopback control server, which starts the command once on request. */
export interface LazyStarter {
  /** Loopback port the proxy posts to. It is recorded on the route. */
  readonly controlPort: number;
  /**
   * Secret the proxy must send to start the command. It is recorded on the
   * route, so only a reader of the state directory can start the command;
   * a web page or another local client that only knows the port cannot.
   */
  readonly token: string;
  /**
   * Provide the command launcher. A trigger that arrived before this call
   * starts the command immediately, so a request that races route registration
   * still wakes the app.
   */
  arm(start: () => void): void;
  close(): void;
}

/**
 * Listen on a loopback port for the proxy's start trigger. The command starts
 * once, on the first trigger, and later triggers are ignored.
 */
export async function createLazyStarter(): Promise<LazyStarter> {
  const token = crypto.randomBytes(32).toString("hex");
  let start: (() => void) | undefined;
  let started = false;
  let pending = false;

  const trigger = (): void => {
    if (started) return;
    if (start === undefined) {
      pending = true;
      return;
    }
    started = true;
    start();
  };

  const server = http.createServer((req, res) => {
    // The trigger has no body, but drain one if a client sends it anyway.
    req.resume();
    if (req.method !== "POST" || req.url !== LAZY_START_PATH) {
      res.writeHead(404, { "Content-Type": "text/plain", Connection: "close" });
      res.end("Not found");
      return;
    }
    if (!tokenMatches(req.headers[LAZY_TOKEN_HEADER.toLowerCase()], token)) {
      res.writeHead(403, { "Content-Type": "text/plain", Connection: "close" });
      res.end("Forbidden");
      return;
    }
    trigger();
    res.writeHead(204, { Connection: "close" });
    res.end();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });

  const controlPort = (server.address() as net.AddressInfo).port;

  return {
    controlPort,
    token,
    arm(launch) {
      start = launch;
      if (pending) {
        pending = false;
        trigger();
      }
    },
    close() {
      server.close();
    },
  };
}

/**
 * Wake a lazy route. The proxy calls this when the upstream refuses a
 * connection, so the app starts and a later request reaches it. A missing
 * control server means the owning process is gone, which the route reload
 * already handles, so failures are silent.
 */
export function notifyLazyStart(route: LazyRouteInfo): void {
  const { controlPort, token } = route;
  if (controlPort === undefined || token === undefined) return;
  const req = http.request({
    host: "127.0.0.1",
    port: controlPort,
    path: LAZY_START_PATH,
    method: "POST",
    agent: false,
    headers: { "Content-Length": "0", Connection: "close", [LAZY_TOKEN_HEADER]: token },
    timeout: LAZY_START_TIMEOUT_MS,
  });
  req.on("response", (res) => res.resume());
  req.on("timeout", () => req.destroy());
  req.on("error", () => {});
  req.end();
}

/**
 * Watch a started lazy command until its port accepts a connection, checking
 * up to `attempts` times. The route's lazy marker is cleared either way: once
 * the app listens, or once the budget runs out, so a command that never binds
 * (or binds late) stops getting a waiting response for refused connections.
 * Resolves to whether the app was seen listening.
 */
export async function watchLazyBoot(options: {
  isListening: () => Promise<boolean>;
  clear: () => void;
  attempts: number;
  intervalMs: number;
}): Promise<boolean> {
  let listening = false;
  try {
    for (let attempt = 0; attempt < options.attempts; attempt++) {
      if (await options.isListening()) {
        listening = true;
        break;
      }
      if (attempt + 1 < options.attempts) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, options.intervalMs).unref();
        });
      }
    }
  } catch {
    // A failed probe ends the watch; the marker is still cleared below.
  }
  options.clear();
  return listening;
}

/** A lazy run's own listener on its reserved app port, held until the command starts. */
export interface LazyPortHold {
  /** Stop listening so the command can bind the port. Safe to call more than once. */
  release(): Promise<void>;
}

function listenOn(server: net.Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once("error", onError);
    server.listen({ port, host, exclusive: true }, () => {
      server.off("error", onError);
      resolve();
    });
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
  });
}

/**
 * Bind the reserved app port on loopback for the run itself, so no other
 * program can take it while the command has not started. Connections are
 * closed at once; the proxy never forwards to an idle lazy route. IPv6
 * loopback is held when the host has it. A port still held by a process
 * being replaced is retried for `waitMs`.
 */
export async function holdLazyPort(
  port: number,
  options: { waitMs?: number; intervalMs?: number } = {}
): Promise<LazyPortHold> {
  const deadline = Date.now() + (options.waitMs ?? 0);
  const servers: net.Server[] = [];
  const create = (): net.Server => {
    const server = net.createServer((socket) => socket.destroy());
    servers.push(server);
    return server;
  };
  const releaseAll = async (): Promise<void> => {
    await Promise.all(servers.splice(0).map(closeServer));
  };

  for (;;) {
    try {
      await listenOn(create(), port, "127.0.0.1");
      break;
    } catch (err) {
      await releaseAll();
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE" || Date.now() >= deadline) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 100));
    }
  }
  try {
    await listenOn(create(), port, "::1");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // No IPv6 loopback on this host: there is nothing to hold there.
    if (code !== "EADDRNOTAVAIL" && code !== "EAFNOSUPPORT") {
      await releaseAll();
      throw err;
    }
    servers.pop();
  }
  return { release: releaseAll };
}
