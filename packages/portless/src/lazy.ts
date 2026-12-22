import * as http from "node:http";
import * as net from "node:net";
import type { LazyRouteInfo } from "./types.js";

/** Loopback path the proxy posts to so a lazy route's command starts. */
export const LAZY_START_PATH = "/.portless/lazy/start";

/** Loopback path that tells a client whether this proxy can wake lazy routes. */
export const LAZY_CAPABILITY_PATH = "/.portless/lazy-capability";

/** Response header that marks a proxy with lazy route support. */
export const LAZY_CAPABILITY_HEADER = "X-Portless-Lazy";

/** How long the proxy waits for a lazy route's control server to answer (ms). */
const LAZY_START_TIMEOUT_MS = 2_000;

/** A lazy run's loopback control server, which starts the command once on request. */
export interface LazyStarter {
  /** Loopback port the proxy posts to. It is recorded on the route. */
  readonly controlPort: number;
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
  const controlPort = route.controlPort;
  if (controlPort === undefined) return;
  const req = http.request({
    host: "127.0.0.1",
    port: controlPort,
    path: LAZY_START_PATH,
    method: "POST",
    agent: false,
    headers: { "Content-Length": "0", Connection: "close" },
    timeout: LAZY_START_TIMEOUT_MS,
  });
  req.on("response", (res) => res.resume());
  req.on("timeout", () => req.destroy());
  req.on("error", () => {});
  req.end();
}
