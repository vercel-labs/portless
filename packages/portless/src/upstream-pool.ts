import * as http from "node:http";
import * as net from "node:net";
import * as nodeTls from "node:tls";
import type { Readable } from "node:stream";
import type { RouteInfo } from "./types.js";
import { createLoopbackConnection, isLoopbackPeer } from "./utils.js";

const MAX_PENDING_DIALS = 8;
const MAX_REQUEST_SOCKETS = 48;
const MAX_REMOTE_PEER_SOCKETS = 16;
const MAX_QUEUED_REQUESTS = 512;
const UPSTREAM_CONNECT_TIMEOUT_MS = 10_000;
const RESPONSE_STALL_TIMEOUT_MS = 30_000;
const UPSTREAM_FIRST_BYTE_TIMEOUT_MS = 120_000;
const UPSTREAM_BODY_IDLE_TIMEOUT_MS = 120_000;
const REQUEST_BODY_IDLE_TIMEOUT_MS = 15_000;
const QUEUE_WAIT_TIMEOUT_MS = 30_000;
const SHUTDOWN_GRACE_MS = 5_000;

export type UpstreamRejectReason =
  | "queue_timeout"
  | "queue_full"
  | "gateway_timeout"
  | "request_timeout"
  | "route_changed";

/** Options for dispatching an HTTP request through an upstream pool. */
export interface UpstreamDispatchOptions {
  method?: string;
  path?: string;
  headers: http.OutgoingHttpHeaders;
  freshConnection?: boolean;
  onReject?: (reason: UpstreamRejectReason) => void;
}

type CompatStream = {
  session?: { socket?: net.Socket };
  once?: (event: string, listener: () => void) => void;
  removeListener?: (event: string, listener: () => void) => void;
};
type CompatServerResponse = http.ServerResponse & { stream?: CompatStream };

type BackendState = "idle" | "dialing" | "atCapacity";
type UploadState = "pendingSocket" | "waitingForClient" | "waitingForUpstream" | "finished";
type WaitingDispatch = {
  pool: UpstreamPool;
  socketKey: string;
  freshConnection: boolean;
  peerKey: string | null;
  res: http.ServerResponse;
  waitTimer: ReturnType<typeof setTimeout>;
  cancelWait: () => void;
  start: () => void;
};
type BackendAdmission = {
  /** Port and dial target, so two backends on one port keep separate budgets. */
  key: string;
  activeRequests: number;
  peerActive: Map<string, number>;
  dialing: number;
  longLived: number;
  waiting: WaitingDispatch[];
};
type DialRef = { cancel?: () => void; onDialError: () => void };
type UpstreamOptions = http.RequestOptions & {
  upstreamRoute: RouteInfo;
  upstreamDial: DialRef;
};

const REJECT_INFO: Record<UpstreamRejectReason, { status: number; code: string; message: string }> =
  {
    gateway_timeout: {
      status: 504,
      code: "ETIMEDOUT",
      message: "Gateway Timeout: upstream did not respond in time",
    },
    queue_full: {
      status: 503,
      code: "ECONNABORTED",
      message: "Service Unavailable: upstream request queue is full",
    },
    queue_timeout: {
      status: 503,
      code: "ETIMEDOUT",
      message: "Service Unavailable: upstream request queue timed out",
    },
    request_timeout: {
      status: 408,
      code: "ETIMEDOUT",
      message: "Request Timeout: request body timed out",
    },
    route_changed: {
      status: 503,
      code: "ECONNABORTED",
      message: "Service Unavailable: the app's route changed while the request waited",
    },
  };

const STREAMING_MEDIA_TYPES = new Set([
  "text/event-stream",
  "application/x-ndjson",
  "application/stream+json",
  "multipart/x-mixed-replace",
]);

const admissions = new Map<string, BackendAdmission>();

/** Key suffix for routes that dial both loopback families. */
const DEFAULT_DIAL_KEY = "loopback";

/** The address a route is dialed on, or the sentinel for the default race. */
function dialTarget(route: Pick<RouteInfo, "bindHost">): string {
  return route.bindHost ?? DEFAULT_DIAL_KEY;
}

function admissionKey(route: Pick<RouteInfo, "port" | "bindHost">): string {
  return `${route.port}|${dialTarget(route)}`;
}

function errnoError(message: string, code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

function hasChunkBytes(chunk: unknown): boolean {
  if (typeof chunk === "string") return chunk.length > 0;
  return ArrayBuffer.isView(chunk) && chunk.byteLength > 0;
}

function createTimer() {
  let handle: ReturnType<typeof setTimeout> | undefined;
  return {
    get active(): boolean {
      return handle !== undefined;
    },
    arm(ms: number, onFire: () => void): void {
      clearTimeout(handle);
      handle = setTimeout(() => {
        handle = undefined;
        onFire();
      }, ms);
    },
    clear(): void {
      clearTimeout(handle);
      handle = undefined;
    },
  };
}

function getAdmission(route: Pick<RouteInfo, "port" | "bindHost">): BackendAdmission {
  const key = admissionKey(route);
  let admission = admissions.get(key);
  if (!admission) {
    admission = {
      key,
      activeRequests: 0,
      peerActive: new Map(),
      dialing: 0,
      longLived: 0,
      waiting: [],
    };
    admissions.set(key, admission);
  }
  return admission;
}

function getAdmissionState(admission: BackendAdmission): BackendState {
  if (admission.activeRequests >= MAX_REQUEST_SOCKETS) return "atCapacity";
  if (admission.dialing >= MAX_PENDING_DIALS) return "dialing";
  return "idle";
}

function peerHasCapacity(admission: BackendAdmission, peerKey: string | null): boolean {
  return peerKey === null || (admission.peerActive.get(peerKey) ?? 0) < MAX_REMOTE_PEER_SOCKETS;
}

function pruneAdmission(admission: BackendAdmission): void {
  if (
    admission.activeRequests === 0 &&
    admission.peerActive.size === 0 &&
    admission.dialing === 0 &&
    admission.longLived === 0 &&
    admission.waiting.length === 0 &&
    admissions.get(admission.key) === admission
  ) {
    admissions.delete(admission.key);
  }
}

function removeWaiter(admission: BackendAdmission, waiting: WaitingDispatch): void {
  clearTimeout(waiting.waitTimer);
  const index = admission.waiting.indexOf(waiting);
  if (index !== -1) admission.waiting.splice(index, 1);
  waiting.res.removeListener("close", waiting.cancelWait);
}

/** Destroy a downstream response with an error so HTTP/2 resets the stream instead of ending it cleanly. */
function abortResponse(res: http.ServerResponse, error: Error): void {
  if (!res.destroyed) res.destroy(error);
}

function rejectResponse(
  res: http.ServerResponse,
  reason: UpstreamRejectReason,
  onReject?: (reason: UpstreamRejectReason) => void
): void {
  if (res.destroyed) return;
  const info = REJECT_INFO[reason];
  if (res.headersSent) {
    abortResponse(res, errnoError(info.message, info.code));
    return;
  }
  if (onReject) {
    onReject(reason);
    return;
  }
  res.writeHead(info.status, { "Content-Type": "text/plain" });
  res.end(`${info.message}\n`);
}

function isLongLivedResponse(res: http.IncomingMessage): boolean {
  const mediaType = res.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
  return mediaType !== undefined && STREAMING_MEDIA_TYPES.has(mediaType);
}

function getClientStream(res: http.ServerResponse): CompatStream | undefined {
  return (res as CompatServerResponse).stream;
}

function remotePeerKey(res: http.ServerResponse): string | null {
  const addr = res.socket?.remoteAddress ?? getClientStream(res)?.session?.socket?.remoteAddress;
  if (!addr || isLoopbackPeer(addr)) return null;
  return addr.startsWith("::ffff:") ? addr.slice(7) : addr;
}

/** Manages per-backend upstream pooling, dial pacing, fresh-connection replay, and shutdown. */
export class UpstreamPool {
  private readonly keepAliveAgent = new http.Agent({ keepAlive: true });
  private readonly freshSockets = new Set<net.Socket>();
  private readonly longLivedRequests = new Set<http.ClientRequest>();
  private readonly pendingDials = new Set<() => void>();
  private closing = false;
  private shutdownTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly isCurrent: ((route: RouteInfo) => boolean) | undefined;

  /**
   * `isCurrent` tells whether a route a request was dispatched for is still
   * the current registration and may be forwarded to. A request that waited
   * in the queue is checked again before it dials, so it never reaches a port
   * whose route was registered again or gated meanwhile.
   */
  constructor(options: { isCurrent?: (route: RouteInfo) => boolean } = {}) {
    this.isCurrent = options.isCurrent;
    const originalAgentName = this.keepAliveAgent.getName.bind(this.keepAliveAgent);
    this.keepAliveAgent.getName = (options) => {
      const route = (options as UpstreamOptions).upstreamRoute;
      return `${originalAgentName(options)}:${JSON.stringify([
        !!route?.upstream?.tls,
        route?.upstream?.host ?? "",
        // Two routes can share a port number on different loopback addresses,
        // so the dial target is part of the socket key. Routes without a bind
        // address share the default dual-stack race.
        route?.bindHost ?? DEFAULT_DIAL_KEY,
        // A keep-alive socket belongs to the registration that opened it. A
        // route registered again on the same port, or a lazy route whose run
        // just confirmed its app, never reuses a socket opened for an earlier
        // registration, which may reach a different listener.
        route?.pid ?? 0,
        route?.registeredAt ?? 0,
      ])}`;
    };
    this.keepAliveAgent.createConnection = (options, callback) => {
      const { upstreamRoute: route, upstreamDial: dialRef } = options as UpstreamOptions;
      dialRef.cancel = this.dial(getAdmission(route), route, false, callback!, dialRef.onDialError);
      return undefined;
    };
    this.keepAliveAgent.on("free", (_socket, options) => {
      const route = (options as UpstreamOptions).upstreamRoute;
      const admission = route ? admissions.get(admissionKey(route)) : undefined;
      if (admission) UpstreamPool.drainAdmission(admission);
    });
  }

  private socketKey(route: RouteInfo): string {
    return this.keepAliveAgent.getName({
      port: route.port,
      upstreamRoute: route,
    } as UpstreamOptions);
  }

  private hasIdleSocket(key: string): boolean {
    return (this.keepAliveAgent.freeSockets[key]?.length ?? 0) > 0;
  }

  private static canDispatchTo(
    admission: BackendAdmission,
    pool: UpstreamPool,
    socketKey: string,
    freshConnection: boolean,
    peerKey: string | null
  ): boolean {
    switch (getAdmissionState(admission)) {
      case "atCapacity":
        return false;
      case "dialing":
        return (
          !freshConnection && pool.hasIdleSocket(socketKey) && peerHasCapacity(admission, peerKey)
        );
      case "idle":
        return peerHasCapacity(admission, peerKey);
    }
  }

  private static drainAdmission(admission: BackendAdmission): void {
    for (let i = 0; i < admission.waiting.length; ) {
      if (getAdmissionState(admission) === "atCapacity") break;
      const item = admission.waiting[i];
      if (item.pool.closing) {
        removeWaiter(admission, item);
        abortResponse(item.res, errnoError("Upstream pool is closing", "ABORT_ERR"));
        continue;
      }
      if (
        !UpstreamPool.canDispatchTo(
          admission,
          item.pool,
          item.socketKey,
          item.freshConnection,
          item.peerKey
        )
      ) {
        i++;
        continue;
      }
      removeWaiter(admission, item);
      item.start();
    }
    pruneAdmission(admission);
  }

  /** Open a raw or TLS-wrapped loopback socket to `route` outside the HTTP request pool. */
  connect(
    route: RouteInfo,
    callback: (error: NodeJS.ErrnoException | null, socket: net.Socket) => void
  ): () => void {
    if (this.closing) {
      queueMicrotask(() =>
        callback(errnoError("The operation was aborted", "ABORT_ERR"), undefined!)
      );
      return () => undefined;
    }
    let settled = false;
    let tlsSocket: nodeTls.TLSSocket | undefined;
    let cancelDial = () => {};
    const timer = setTimeout(() => {
      finish(errnoError("Upstream connection timed out", "ETIMEDOUT"));
    }, UPSTREAM_CONNECT_TIMEOUT_MS);
    const finish = (error: NodeJS.ErrnoException | null, socket?: net.Socket) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      this.pendingDials.delete(cancel);
      if (error) {
        cancelDial();
        if (tlsSocket) {
          tlsSocket.on("error", () => {});
          tlsSocket.destroy();
        }
      }
      callback(error, socket!);
    };
    const cancel = () => finish(errnoError("The operation was aborted", "ABORT_ERR"));
    this.pendingDials.add(cancel);
    cancelDial = createLoopbackConnection(
      route.port,
      (error, socket) => {
        if (settled) {
          socket?.destroy();
          return;
        }
        if (error || !socket) {
          finish(error ?? errnoError("Upstream connection failed", "ECONNRESET"));
          return;
        }
        if (!route.upstream?.tls) {
          finish(null, socket);
          return;
        }
        const authority = route.upstream.host;
        const hostname = authority?.startsWith("[")
          ? authority.slice(1, authority.indexOf("]"))
          : authority?.split(":")[0];
        try {
          tlsSocket = nodeTls.connect({
            socket,
            ...(hostname && !net.isIP(hostname) ? { servername: hostname } : {}),
            ALPNProtocols: ["http/1.1"],
            rejectUnauthorized: false,
          });
          tlsSocket.once("secureConnect", () => finish(null, tlsSocket));
          tlsSocket.once("error", (err) => finish(err));
          tlsSocket.once("close", () =>
            finish(errnoError("Upstream TLS handshake closed", "ECONNRESET"))
          );
        } catch (err) {
          socket.destroy();
          finish(err as NodeJS.ErrnoException);
        }
      },
      route.bindHost
    );
    return cancel;
  }

  private dial(
    admission: BackendAdmission,
    route: RouteInfo,
    freshConnection: boolean,
    callback: (error: NodeJS.ErrnoException | null, socket: net.Socket) => void,
    onDialError: () => void
  ): () => void {
    admission.dialing++;
    return this.connect(route, (error, socket) => {
      admission.dialing--;
      if (error) onDialError();
      if (!error && freshConnection) {
        this.freshSockets.add(socket);
        socket.once("close", () => this.freshSockets.delete(socket));
      }
      callback(error, socket);
      UpstreamPool.drainAdmission(admission);
    });
  }

  private dispatchActive(
    admission: BackendAdmission,
    route: RouteInfo,
    options: UpstreamDispatchOptions,
    freshConnection: boolean,
    peerKey: string | null,
    res: http.ServerResponse,
    onRequest: (request: http.ClientRequest) => void
  ): void {
    if (res.destroyed) return;
    if (this.closing) {
      abortResponse(res, errnoError("Upstream pool is closing", "ABORT_ERR"));
      return;
    }

    let slotPhase: "active" | "longLived" | "released" = "active";
    let hasResponse = false;
    let requestFinished = false;
    let socketConnected = false;
    let requestClosed = false;
    let responseClosed = false;
    let uploadState: UploadState = "pendingSocket";
    let proxyReq: http.ClientRequest;
    let proxyResponse: http.IncomingMessage | undefined;

    const pipedSources = new Set<Readable>();
    const uploadTimer = createTimer();
    const firstByteTimer = createTimer();
    const bodyIdleTimer = createTimer();
    const stallTimer = createTimer();
    const clientChannel = getClientStream(res) ?? res.socket;

    admission.activeRequests++;
    if (peerKey !== null) {
      admission.peerActive.set(peerKey, (admission.peerActive.get(peerKey) ?? 0) + 1);
    }

    const deriveUploadState = (): UploadState => {
      if (requestFinished) return "finished";
      if (!socketConnected) return "pendingSocket";
      if (proxyReq.writableNeedDrain || proxyReq.writableEnded) return "waitingForUpstream";
      return "waitingForClient";
    };
    const syncUploadTimer = (resetActive: boolean) => {
      if (slotPhase !== "active") {
        uploadTimer.clear();
        return;
      }
      const next = deriveUploadState();
      const changed = next !== uploadState;
      uploadState = next;
      switch (next) {
        case "pendingSocket":
        case "finished":
          uploadTimer.clear();
          break;
        case "waitingForClient":
          if (changed || resetActive || !uploadTimer.active) {
            uploadTimer.arm(REQUEST_BODY_IDLE_TIMEOUT_MS, () => timeoutUpload("request_timeout"));
          }
          break;
        case "waitingForUpstream":
          if (changed || resetActive || !uploadTimer.active) {
            uploadTimer.arm(UPSTREAM_FIRST_BYTE_TIMEOUT_MS, () => timeoutUpload("gateway_timeout"));
          }
          break;
      }
    };
    const onUploadDrain = () => syncUploadTimer(true);
    const onPipe = (source: Readable) => pipedSources.add(source);
    const onUnpipe = (source: Readable) => pipedSources.delete(source);
    const detachUploadWatchers = () => {
      uploadTimer.clear();
      uploadState = "finished";
      proxyReq?.removeListener("drain", onUploadDrain);
      proxyReq?.removeListener("pipe", onPipe);
      proxyReq?.removeListener("unpipe", onUnpipe);
      pipedSources.clear();
    };
    const timeoutUpload = (reason: "request_timeout" | "gateway_timeout") => {
      if (slotPhase !== "active" || requestFinished) return;
      for (const source of [...pipedSources]) source.unpipe(proxyReq);
      detachUploadWatchers();
      if (!res.headersSent) {
        if (!getClientStream(res)) res.shouldKeepAlive = false;
        rejectResponse(res, reason, options.onReject);
      } else if (!res.writableFinished) {
        const info = REJECT_INFO[reason];
        abortResponse(res, errnoError(info.message, info.code));
      }
      if (!proxyReq.destroyed) proxyReq.destroy();
      release();
    };
    const abortTimedOut = (message: string) => {
      proxyReq.destroy();
      abortResponse(res, errnoError(message, "ETIMEDOUT"));
      release();
    };
    const maybeStartFirstByteTimer = () => {
      if (
        hasResponse ||
        slotPhase !== "active" ||
        firstByteTimer.active ||
        !requestFinished ||
        !socketConnected
      ) {
        return;
      }
      firstByteTimer.arm(UPSTREAM_FIRST_BYTE_TIMEOUT_MS, () => {
        rejectResponse(res, "gateway_timeout", options.onReject);
        proxyReq.destroy();
        release();
      });
    };
    const resetBodyIdleTimer = () => {
      if (slotPhase !== "active") {
        bodyIdleTimer.clear();
        return;
      }
      bodyIdleTimer.arm(UPSTREAM_BODY_IDLE_TIMEOUT_MS, () =>
        abortTimedOut("Upstream response body timed out")
      );
    };
    const clearStallTimer = () => stallTimer.clear();
    const startStallTimer = () => {
      if (stallTimer.active || slotPhase !== "active") return;
      stallTimer.arm(RESPONSE_STALL_TIMEOUT_MS, () => abortTimedOut("Downstream response stalled"));
    };
    const detachResponseTimers = () => {
      firstByteTimer.clear();
      bodyIdleTimer.clear();
      stallTimer.clear();
      proxyResponse?.removeListener("data", resetBodyIdleTimer);
      proxyResponse?.removeListener("pause", startStallTimer);
      proxyResponse?.removeListener("resume", clearStallTimer);
      res.removeListener("drain", clearStallTimer);
    };
    const onClientAbort = () => {
      dialRef.cancel?.();
      if (!proxyReq.destroyed) proxyReq.destroy();
    };
    const onClientClose = () => {
      if (!res.writableFinished) onClientAbort();
    };
    const releaseActiveSlot = () => {
      admission.activeRequests--;
      if (peerKey !== null) {
        const count = admission.peerActive.get(peerKey)! - 1;
        if (count === 0) admission.peerActive.delete(peerKey);
        else admission.peerActive.set(peerKey, count);
      }
    };
    const release = () => {
      if (slotPhase === "released") return;
      detachUploadWatchers();
      detachResponseTimers();
      this.longLivedRequests.delete(proxyReq);
      const prev = slotPhase;
      slotPhase = "released";
      if (prev === "active") releaseActiveSlot();
      else admission.longLived--;
      res.removeListener("close", onClientClose);
      clientChannel?.removeListener?.("close", onClientAbort);
      UpstreamPool.drainAdmission(admission);
    };
    const promoteToLongLived = () => {
      if (slotPhase !== "active") return;
      detachUploadWatchers();
      detachResponseTimers();
      slotPhase = "longLived";
      this.longLivedRequests.add(proxyReq);
      releaseActiveSlot();
      admission.longLived++;
      if (this.closing) proxyReq.destroy();
      else UpstreamPool.drainAdmission(admission);
    };

    const dialRef: DialRef = { onDialError: release };
    const requestOptions = {
      port: route.port,
      method: options.method,
      path: options.path,
      headers: options.headers,
    };
    try {
      proxyReq = freshConnection
        ? http.request({
            ...requestOptions,
            createConnection: (_opts, callback) => {
              dialRef.cancel = this.dial(admission, route, true, callback, release);
              return undefined;
            },
          })
        : http.request({
            ...requestOptions,
            agent: this.keepAliveAgent,
            upstreamRoute: route,
            upstreamDial: dialRef,
          } as UpstreamOptions);
    } catch (error) {
      release();
      throw error;
    }

    const originalWrite = proxyReq.write;
    const originalEnd = proxyReq.end;
    proxyReq.write = ((...args: unknown[]) => {
      const hadBytes = hasChunkBytes(args[0]);
      const result = Reflect.apply(originalWrite, proxyReq, args) as boolean;
      syncUploadTimer(hadBytes && !proxyReq.writableNeedDrain && !proxyReq.writableEnded);
      return result;
    }) as typeof proxyReq.write;
    proxyReq.end = ((...args: unknown[]) => {
      const result = Reflect.apply(originalEnd, proxyReq, args) as http.ClientRequest;
      syncUploadTimer(false);
      return result;
    }) as typeof proxyReq.end;
    proxyReq.on("drain", onUploadDrain);
    proxyReq.on("pipe", onPipe);
    proxyReq.on("unpipe", onUnpipe);
    proxyReq.once("socket", () => {
      socketConnected = true;
      syncUploadTimer(false);
      maybeStartFirstByteTimer();
    });
    proxyReq.once("finish", () => {
      requestFinished = true;
      detachUploadWatchers();
      maybeStartFirstByteTimer();
    });
    proxyReq.once("response", (proxyRes) => {
      hasResponse = true;
      proxyResponse = proxyRes;
      firstByteTimer.clear();
      if (isLongLivedResponse(proxyRes)) {
        promoteToLongLived();
      } else {
        resetBodyIdleTimer();
        proxyRes.once("end", detachResponseTimers);
        queueMicrotask(() => {
          if (slotPhase !== "active" || proxyRes.complete || proxyRes.destroyed) return;
          proxyRes.on("data", resetBodyIdleTimer);
          proxyRes.on("pause", startStallTimer);
          proxyRes.on("resume", clearStallTimer);
          res.on("drain", clearStallTimer);
          if (proxyRes.isPaused() || res.writableNeedDrain) startStallTimer();
        });
      }
      proxyRes.once("close", () => {
        responseClosed = true;
        if (requestClosed) release();
      });
    });
    proxyReq.once("error", release);
    proxyReq.once("close", () => {
      requestClosed = true;
      dialRef.cancel?.();
      if (!hasResponse || responseClosed) release();
    });
    res.once("close", onClientClose);
    clientChannel?.once?.("close", onClientAbort);
    onRequest(proxyReq);
  }

  /** Dispatch an HTTP request to `route`, respecting request capacity and dial pacing. */
  dispatch(
    route: RouteInfo,
    options: UpstreamDispatchOptions,
    res: http.ServerResponse,
    onRequest: (request: http.ClientRequest) => void
  ): void {
    if (res.destroyed) return;
    if (this.closing) {
      abortResponse(res, errnoError("Upstream pool is closing", "ABORT_ERR"));
      return;
    }
    const admission = getAdmission(route);
    const socketKey = this.socketKey(route);
    const freshConnection = Boolean(options.freshConnection);
    const peerKey = remotePeerKey(res);
    const start = () =>
      this.dispatchActive(admission, route, options, freshConnection, peerKey, res, onRequest);

    if (UpstreamPool.canDispatchTo(admission, this, socketKey, freshConnection, peerKey)) {
      start();
      pruneAdmission(admission);
      return;
    }
    if (admission.waiting.length >= MAX_QUEUED_REQUESTS) {
      rejectResponse(res, "queue_full", options.onReject);
      pruneAdmission(admission);
      return;
    }
    const cancelWait = () => {
      removeWaiter(admission, waiting);
      pruneAdmission(admission);
    };
    const waiting: WaitingDispatch = {
      pool: this,
      socketKey,
      freshConnection,
      peerKey,
      res,
      cancelWait,
      start: () => {
        if (this.isCurrent !== undefined && !this.isCurrent(route)) {
          rejectResponse(res, "route_changed", options.onReject);
          return;
        }
        start();
      },
      waitTimer: setTimeout(() => {
        removeWaiter(admission, waiting);
        pruneAdmission(admission);
        rejectResponse(res, "queue_timeout", options.onReject);
      }, QUEUE_WAIT_TIMEOUT_MS),
    };
    admission.waiting.push(waiting);
    res.once("close", cancelWait);
  }

  /** Stop dispatching new requests and cancel pending dials while in-flight sockets finish. */
  close(): void {
    this.closing = true;
    for (const admission of admissions.values()) {
      for (const item of [...admission.waiting]) {
        if (item.pool !== this) continue;
        removeWaiter(admission, item);
        abortResponse(item.res, errnoError("Upstream pool is closing", "ABORT_ERR"));
      }
      pruneAdmission(admission);
    }
    for (const cancel of [...this.pendingDials]) cancel();
    for (const sockets of Object.values(this.keepAliveAgent.freeSockets)) {
      for (const socket of sockets ?? []) socket.destroy();
    }
    for (const req of this.longLivedRequests) req.destroy();
    clearTimeout(this.shutdownTimer);
    this.shutdownTimer = undefined;
    if (
      this.freshSockets.size > 0 ||
      Object.values(this.keepAliveAgent.sockets).some((sockets) => (sockets?.length ?? 0) > 0)
    ) {
      this.shutdownTimer = setTimeout(() => {
        this.shutdownTimer = undefined;
        this.destroy();
      }, SHUTDOWN_GRACE_MS);
      this.shutdownTimer.unref?.();
    }
  }

  /** Stop all work and destroy every pooled, fresh, and pending upstream socket. */
  destroy(): void {
    this.close();
    clearTimeout(this.shutdownTimer);
    this.shutdownTimer = undefined;
    this.keepAliveAgent.destroy();
    for (const socket of this.freshSockets) socket.destroy();
    this.freshSockets.clear();
    this.longLivedRequests.clear();
  }

  /** Re-enable dispatching when a closed proxy server listens again. */
  reopen(): void {
    clearTimeout(this.shutdownTimer);
    this.shutdownTimer = undefined;
    this.closing = false;
  }
}
