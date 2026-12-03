import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough, type Duplex } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  PROCESS_TUNNELS,
  PROCESS_TUNNEL_ENV_VARS,
  PROCESS_TUNNEL_FLAG_SPEC,
  PROCESS_TUNNEL_OUTPUT_ENV_VARS,
  applyProcessTunnelFlag,
  ensureTunnelAvailable,
  formatProcessTunnelBinaries,
  formatTunnelHint,
  getProcessTunnel,
  hasRecordedTunnelPid,
  normalizeRouteTunnels,
  resolveRequestedTunnels,
  startHostRewriteBridge,
  startTunnel,
  stopTunnelProcess,
  type HostRewriteBridge,
  type TunnelChildProcess,
  type TunnelCommandRunner,
  type TunnelSpawner,
} from "./tunnel.js";

const ngrok = getProcessTunnel("ngrok");
const cloudflare = getProcessTunnel("cloudflare");
const netbird = getProcessTunnel("netbird");
const localtunnel = getProcessTunnel("localtunnel");

class MockChild extends EventEmitter {
  pid: number;
  stdout = new PassThrough();
  stderr = new PassThrough();
  killedWith: NodeJS.Signals | undefined;

  constructor(pid: number) {
    super();
    this.pid = pid;
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.killedWith = signal;
    return true;
  }
}

interface SpawnedTunnel {
  args: string[];
  env?: Record<string, string | undefined>;
}

function createSpawner(child: MockChild, spawned: SpawnedTunnel[] = []): TunnelSpawner {
  return (args, env) => {
    spawned.push({ args, ...(env === undefined ? {} : { env }) });
    return child as unknown as TunnelChildProcess;
  };
}

interface RecordedRequest {
  url?: string;
  host?: string;
  forwardedHost?: string | string[];
  forwardedProto?: string | string[];
}

function listenOnLoopback(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Expected a TCP address"));
        return;
      }
      resolve(address.port);
    });
  });
}

function closeLoopbackServer(server: http.Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

async function waitFor(
  condition: () => Promise<boolean> | boolean,
  message: string
): Promise<void> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(message);
}

function requestThroughBridge(
  port: number,
  path: string,
  agent: http.Agent
): Promise<{ body: string; socket: net.Socket }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path, agent, headers: { host: "demo.loca.lt" } },
      (res) => {
        let body = "";
        res.setEncoding("utf-8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => resolve({ body, socket: res.socket as net.Socket }));
      }
    );
    req.on("error", reject);
    req.end();
  });
}

const UPSTREAM = "myapp.localhost";
const PUBLIC_HOST = "demo.loca.lt";

function recordRequest(req: http.IncomingMessage): RecordedRequest {
  return {
    url: req.url,
    host: req.headers.host,
    forwardedHost: req.headers["x-forwarded-host"],
    forwardedProto: req.headers["x-forwarded-proto"],
  };
}

const REWRITTEN_REQUEST: RecordedRequest = {
  host: UPSTREAM,
  forwardedHost: PUBLIC_HOST,
  forwardedProto: "https",
};

describe("startHostRewriteBridge", () => {
  it("rewrites the Host header on every request of a keep-alive connection", async () => {
    const requests: RecordedRequest[] = [];
    const upstream = http.createServer((req, res) => {
      requests.push(recordRequest(req));
      const body = JSON.stringify({ url: req.url });
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
      });
      res.end(body);
    });
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    let bridge: HostRewriteBridge | undefined;
    try {
      const upstreamPort = await listenOnLoopback(upstream);
      bridge = await startHostRewriteBridge(upstreamPort, UPSTREAM, [PUBLIC_HOST]);

      const first = await requestThroughBridge(bridge.port, "/one", agent);
      const second = await requestThroughBridge(bridge.port, "/two", agent);

      expect(requests).toEqual([
        { ...REWRITTEN_REQUEST, url: "/one" },
        { ...REWRITTEN_REQUEST, url: "/two" },
      ]);
      expect(JSON.parse(first.body)).toEqual({ url: "/one" });
      expect(JSON.parse(second.body)).toEqual({ url: "/two" });
      expect(second.socket).toBe(first.socket);
    } finally {
      agent.destroy();
      bridge?.close();
      await closeLoopbackServer(upstream);
    }
  });

  it("relays a WebSocket upgrade with the rewritten Host header", async () => {
    const upgrades: RecordedRequest[] = [];
    const upgradedSockets: Duplex[] = [];
    const upstream = http.createServer((_req, res) => res.end());
    upstream.on("upgrade", (req, socket) => {
      upgradedSockets.push(socket);
      upgrades.push(recordRequest(req));
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
      );
      socket.on("data", (chunk) => socket.write(chunk));
    });
    let bridge: HostRewriteBridge | undefined;
    let client: net.Socket | undefined;
    try {
      const upstreamPort = await listenOnLoopback(upstream);
      bridge = await startHostRewriteBridge(upstreamPort, UPSTREAM, [PUBLIC_HOST]);

      client = net.connect(bridge.port, "127.0.0.1");
      let received = "";
      client.setEncoding("utf-8");
      client.on("data", (chunk: string) => (received += chunk));
      await new Promise<void>((resolve) => client?.once("connect", () => resolve()));

      client.write(
        `GET /ws HTTP/1.1\r\nHost: ${PUBLIC_HOST}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`
      );
      await waitFor(
        () => received.includes("101 Switching Protocols"),
        "The bridge never relayed the upgrade response"
      );

      client.write("payload-through-the-bridge");
      await waitFor(
        () => received.includes("payload-through-the-bridge"),
        "The bridge never relayed the upgraded socket data"
      );

      expect(upgrades).toEqual([{ ...REWRITTEN_REQUEST, url: "/ws" }]);
    } finally {
      client?.destroy();
      for (const socket of upgradedSockets) socket.destroy();
      bridge?.close();
      await closeLoopbackServer(upstream);
    }
  });

  it("spawns the backend against the bridge port and frees it with the child", async () => {
    const requests: RecordedRequest[] = [];
    const upstream = http.createServer((req, res) => {
      requests.push(recordRequest(req));
      res.end("through the bridge");
    });
    const child = new MockChild(24680);
    const spawned: SpawnedTunnel[] = [];
    let started: Awaited<ReturnType<typeof startTunnel>> | undefined;
    const agent = new http.Agent();
    let bridgePort = 0;
    try {
      const upstreamPort = await listenOnLoopback(upstream);
      const promise = startTunnel(localtunnel, upstreamPort, {
        hostHeader: UPSTREAM,
        spawner: createSpawner(child, spawned),
        timeoutMs: 1000,
      });
      child.stdout.write(`your url is: https://${PUBLIC_HOST}/\n`);
      started = await promise;

      expect(spawned[0].args[0]).toBe("--port");
      bridgePort = Number(spawned[0].args[1]);
      expect(Number.isInteger(bridgePort)).toBe(true);
      expect(bridgePort).not.toBe(upstreamPort);

      await waitFor(() => canConnect(bridgePort), `Bridge port ${bridgePort} never opened`);
      const response = await requestThroughBridge(bridgePort, "/through-bridge", agent);
      expect(response.body).toBe("through the bridge");
      expect(requests).toEqual([{ ...REWRITTEN_REQUEST, url: "/through-bridge" }]);

      stopTunnelProcess(started.child);
      expect(child.killedWith).toBe("SIGTERM");
      await waitFor(
        async () => !(await canConnect(bridgePort)),
        `Bridge port ${bridgePort} still accepts connections`
      );
    } finally {
      agent.destroy();
      stopTunnelProcess(started?.child);
      await closeLoopbackServer(upstream);
    }
  });

  it("rejects unrecognized Host headers on HTTP and WebSocket upgrades", async () => {
    let upstreamHits = 0;
    const upstream = http.createServer((_req, res) => {
      upstreamHits += 1;
      res.end("ok");
    });
    upstream.on("upgrade", (_req, socket) => {
      upstreamHits += 1;
      socket.destroy();
    });
    let bridge: HostRewriteBridge | undefined;
    let client: net.Socket | undefined;
    try {
      const upstreamPort = await listenOnLoopback(upstream);
      bridge = await startHostRewriteBridge(upstreamPort, UPSTREAM, [PUBLIC_HOST]);

      const httpStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: bridge!.port,
            path: "/secret",
            headers: { host: "evil.example" },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          }
        );
        req.on("error", reject);
        req.end();
      });
      expect(httpStatus).toBe(403);

      client = net.connect(bridge.port, "127.0.0.1");
      let wsResponse = "";
      client.setEncoding("utf-8");
      client.on("data", (chunk: string) => (wsResponse += chunk));
      await new Promise<void>((resolve) => client?.once("connect", () => resolve()));
      client.write(
        "GET /ws HTTP/1.1\r\nHost: evil.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"
      );
      await waitFor(
        () => wsResponse.includes("403 Forbidden"),
        "The bridge did not reject an untrusted WebSocket Host header"
      );
      expect(upstreamHits).toBe(0);
    } finally {
      client?.destroy();
      bridge?.close();
      await closeLoopbackServer(upstream);
    }
  });

  it("reaches an IPv6-only loopback app for both HTTP and WebSocket upgrades", async () => {
    const upstream = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`ipv6:${req.headers.host}`);
    });
    const upgradedSockets: Duplex[] = [];
    upstream.on("upgrade", (req, socket) => {
      upgradedSockets.push(socket);
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Host: ${req.headers.host}\r\n\r\n`
      );
      socket.on("data", (chunk) => socket.write(chunk));
    });
    let bridge: HostRewriteBridge | undefined;
    let client: net.Socket | undefined;
    let listening = false;
    try {
      const upstreamPort = await new Promise<number>((resolve, reject) => {
        upstream.once("error", reject);
        upstream.listen(0, "::1", () => {
          listening = true;
          const address = upstream.address();
          if (!address || typeof address === "string") {
            reject(new Error("Missing IPv6 address"));
            return;
          }
          resolve(address.port);
        });
      });
      bridge = await startHostRewriteBridge(upstreamPort, UPSTREAM, [PUBLIC_HOST]);

      const httpBody = await new Promise<string>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: bridge!.port,
            path: "/v6",
            headers: { host: PUBLIC_HOST },
          },
          (res) => {
            let body = "";
            res.setEncoding("utf-8");
            res.on("data", (c) => (body += c));
            res.on("end", () => resolve(`${res.statusCode}:${body}`));
          }
        );
        req.on("error", reject);
        req.end();
      });
      expect(httpBody).toBe(`200:ipv6:${UPSTREAM}`);

      client = net.connect(bridge.port, "127.0.0.1");
      let received = "";
      client.setEncoding("utf-8");
      client.on("data", (chunk: string) => (received += chunk));
      await new Promise<void>((resolve) => client?.once("connect", () => resolve()));
      client.write(
        `GET /ws HTTP/1.1\r\nHost: ${PUBLIC_HOST}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`
      );
      await waitFor(
        () => received.includes(`X-Host: ${UPSTREAM}`),
        "The bridge did not relay WebSocket upgrade to IPv6-only upstream"
      );
      client.write("v6-frame");
      await waitFor(() => received.includes("v6-frame"), "The bridge did not relay IPv6 WS data");
    } finally {
      client?.destroy();
      for (const socket of upgradedSockets) socket.destroy();
      bridge?.close();
      if (listening) await closeLoopbackServer(upstream);
    }
  });
});

describe("process tunnel registry", () => {
  it("registers every backend in one registry", () => {
    expect(PROCESS_TUNNELS.map((tunnel) => tunnel.id)).toEqual([
      "ngrok",
      "cloudflare",
      "netbird",
      "localtunnel",
    ]);
  });

  it("derives every flag and env var name from the backend id", () => {
    expect(PROCESS_TUNNELS.map(({ flag, env, urlEnv }) => [flag, env, urlEnv])).toEqual([
      ["--ngrok", "PORTLESS_NGROK", "PORTLESS_NGROK_URL"],
      ["--cloudflare", "PORTLESS_CLOUDFLARE", "PORTLESS_CLOUDFLARE_URL"],
      ["--netbird", "PORTLESS_NETBIRD", "PORTLESS_NETBIRD_URL"],
      ["--localtunnel", "PORTLESS_LOCALTUNNEL", "PORTLESS_LOCALTUNNEL_URL"],
    ]);
  });

  it("parses each backend flag as a switch and each extra flag as a value", () => {
    for (const tunnel of PROCESS_TUNNELS) {
      expect(PROCESS_TUNNEL_FLAG_SPEC[tunnel.flag]).toBe("boolean");
      for (const extra of tunnel.extraFlags ?? []) {
        expect(PROCESS_TUNNEL_FLAG_SPEC[extra.flag]).toBe("value");
      }
    }
    expect(PROCESS_TUNNEL_FLAG_SPEC["--localtunnel"]).toBe("boolean");
  });

  it("looks a backend up by id and rejects an unknown one", () => {
    expect(getProcessTunnel("cloudflare").binary).toBe("cloudflared");
    expect(() => getProcessTunnel("tailscale" as never)).toThrow("Unknown tunnel: tailscale");
  });

  it("names the tunnel binaries as a sentence", () => {
    expect(formatProcessTunnelBinaries()).toBe("ngrok, cloudflared, netbird, and lt");
  });

  it("marks the backends that rewrite the public Host header through a loopback bridge", () => {
    expect(ngrok.rewriteHostViaBridge).toBeFalsy();
    expect(cloudflare.rewriteHostViaBridge).toBeFalsy();
    expect(netbird.rewriteHostViaBridge).toBe(true);
    expect(localtunnel.rewriteHostViaBridge).toBe(true);
  });
});

describe("PROCESS_TUNNEL_ENV_VARS", () => {
  it("covers every enable var, URL var and extra flag var", () => {
    expect(PROCESS_TUNNEL_ENV_VARS).toEqual(
      expect.arrayContaining([
        "PORTLESS_NGROK",
        "PORTLESS_NGROK_URL",
        "PORTLESS_NGROK_CUSTOM_URL",
        "PORTLESS_CLOUDFLARE",
        "PORTLESS_CLOUDFLARE_URL",
        "PORTLESS_NETBIRD",
        "PORTLESS_NETBIRD_URL",
        "PORTLESS_NETBIRD_PASSWORD",
        "PORTLESS_NETBIRD_PIN",
        "PORTLESS_NETBIRD_GROUPS",
        "PORTLESS_LOCALTUNNEL",
        "PORTLESS_LOCALTUNNEL_URL",
      ])
    );
    for (const tunnel of PROCESS_TUNNELS) {
      expect(PROCESS_TUNNEL_ENV_VARS).toContain(tunnel.env);
      expect(PROCESS_TUNNEL_ENV_VARS).toContain(tunnel.urlEnv);
      for (const extra of tunnel.extraFlags ?? []) {
        expect(PROCESS_TUNNEL_ENV_VARS).toContain(extra.env);
      }
    }
  });

  it("reserves only the URL vars the backends print, not their switches", () => {
    expect(PROCESS_TUNNEL_OUTPUT_ENV_VARS).toEqual(
      expect.arrayContaining([
        "PORTLESS_NGROK_URL",
        "PORTLESS_CLOUDFLARE_URL",
        "PORTLESS_NETBIRD_URL",
        "PORTLESS_LOCALTUNNEL_URL",
      ])
    );
    expect(PROCESS_TUNNEL_OUTPUT_ENV_VARS).not.toContain("PORTLESS_NGROK");
    expect(PROCESS_TUNNEL_OUTPUT_ENV_VARS).not.toContain("PORTLESS_NETBIRD_PASSWORD");
  });
});

describe("applyProcessTunnelFlag", () => {
  it("enables the backend behind a bare flag", () => {
    const env: NodeJS.ProcessEnv = {};
    expect(applyProcessTunnelFlag("--cloudflare", undefined, env)).toBe(true);
    expect(env).toEqual({ PORTLESS_CLOUDFLARE: "1" });
  });

  it("records an extra flag value and enables its backend", () => {
    const env: NodeJS.ProcessEnv = {};
    expect(applyProcessTunnelFlag("--netbird-groups", " dev , ops ", env)).toBe(true);
    expect(env).toEqual({ PORTLESS_NETBIRD_GROUPS: "dev,ops", PORTLESS_NETBIRD: "1" });
  });

  it("normalizes a custom ngrok URL before recording it", () => {
    const env: NodeJS.ProcessEnv = {};
    expect(applyProcessTunnelFlag("--ngrok-url", "abc123.ngrok.dev/", env)).toBe(true);
    expect(env).toEqual({
      PORTLESS_NGROK_CUSTOM_URL: "https://abc123.ngrok.dev",
      PORTLESS_NGROK: "1",
    });
    expect(() => applyProcessTunnelFlag("--ngrok-url", "ftp://abc123.ngrok.dev", {})).toThrow(
      "Invalid ngrok URL"
    );
    expect(() => applyProcessTunnelFlag("--ngrok-url", "   ", {})).toThrow(
      "ngrok URL cannot be empty."
    );
  });

  it("leaves a flag no backend owns alone", () => {
    const env: NodeJS.ProcessEnv = {};
    expect(applyProcessTunnelFlag("--tailscale", undefined, env)).toBe(false);
    expect(env).toEqual({});
  });
});

describe("resolveRequestedTunnels", () => {
  it("asks for nothing when the environment selects no tunnel", () => {
    expect(resolveRequestedTunnels({})).toEqual([]);
  });

  it.each(["1", "true"])("enables a backend for PORTLESS_NGROK=%s", (value) => {
    expect(resolveRequestedTunnels({ PORTLESS_NGROK: value }).map((r) => r.spec.id)).toEqual([
      "ngrok",
    ]);
  });

  it.each(["0", "false"])("stays off for PORTLESS_NGROK=%s", (value) => {
    expect(resolveRequestedTunnels({ PORTLESS_NGROK: value })).toEqual([]);
  });

  it("returns the enabled backends in registry order", () => {
    const env = { PORTLESS_NETBIRD: "1", PORTLESS_NGROK: "1" };

    expect(resolveRequestedTunnels(env).map((request) => request.spec.id)).toEqual([
      "ngrok",
      "netbird",
    ]);
  });

  it("runs a backend whose extra flag env var is set", async () => {
    const [request] = resolveRequestedTunnels({
      PORTLESS_NGROK_CUSTOM_URL: "abc123.ngrok.dev",
    });
    expect(request.spec.id).toBe("ngrok");
    const child = new MockChild(12345);
    const spawned: SpawnedTunnel[] = [];
    const promise = request.start(4123, { spawner: createSpawner(child, spawned) });

    child.stdout.write("Forwarding https://abc123.ngrok.dev -> http://127.0.0.1:4123\n");

    await expect(promise).resolves.toMatchObject({ url: "https://abc123.ngrok.dev" });
    expect(spawned[0].args).toContain("--url=https://abc123.ngrok.dev");
  });

  it("rejects a blank NetBird credential from the environment", () => {
    expect(() => resolveRequestedTunnels({ PORTLESS_NETBIRD_PIN: "  " })).toThrow(
      "PORTLESS_NETBIRD_PIN cannot be blank."
    );
  });
});

describe("ngrok", () => {
  it("checks the ngrok CLI version", () => {
    const calls: string[][] = [];
    const runner: TunnelCommandRunner = (args) => {
      calls.push(args);
      return { status: 0, stdout: "ngrok version 3.0.0", stderr: "" };
    };

    expect(() => ensureTunnelAvailable(ngrok, runner)).not.toThrow();
    expect(calls).toEqual([["version"]]);
  });

  it("throws an install hint when the ngrok CLI is missing", () => {
    const error = Object.assign(new Error("spawn ngrok ENOENT"), { code: "ENOENT" });
    const runner: TunnelCommandRunner = () => ({ status: null, stdout: "", stderr: "", error });

    expect(() => ensureTunnelAvailable(ngrok, runner)).toThrow("ngrok CLI not found");
  });

  it("throws command output when the version check fails", () => {
    const runner: TunnelCommandRunner = () => ({
      status: 1,
      stdout: "",
      stderr: "permission denied",
    });

    expect(() => ensureTunnelAvailable(ngrok, runner)).toThrow("permission denied");
  });

  it("forwards HTTP traffic to the local app port with host rewriting", () => {
    expect(ngrok.buildArgs(4123, {})).toEqual([
      "http",
      "--log=stdout",
      "--log-format=logfmt",
      "--host-header=rewrite",
      "http://127.0.0.1:4123",
    ]);
  });

  it("normalizes a configured public URL before passing it to ngrok", () => {
    expect(
      ngrok.buildArgs(4123, { hostHeader: "myapp.localhost", url: "abc123.ngrok.dev/" })
    ).toEqual([
      "http",
      "--log=stdout",
      "--log-format=logfmt",
      "--host-header=myapp.localhost",
      "--url=https://abc123.ngrok.dev",
      "http://127.0.0.1:4123",
    ]);
  });

  it("extracts the public URL from forwarding output", () => {
    expect(ngrok.extractUrl("Forwarding https://abc123.ngrok.app -> http://127.0.0.1:4123")).toBe(
      "https://abc123.ngrok.app"
    );
  });

  it("extracts the public URL from logged url output", () => {
    expect(
      ngrok.extractUrl(
        't=2026-06-04 lvl=info msg="started tunnel" obj=tunnels url=http://abc123.ngrok-free.app'
      )
    ).toBe("http://abc123.ngrok-free.app");
  });

  it.each(["https", "http"])(
    "extracts the public %s URL instead of the local address",
    (scheme) => {
      expect(
        ngrok.extractUrl(
          `msg="started tunnel" addr=http://127.0.0.1:4000 url=${scheme}://my-app.ngrok.dev`
        )
      ).toBe(`${scheme}://my-app.ngrok.dev`);
    }
  );

  it("ignores ngrok docs URLs from errors", () => {
    expect(ngrok.extractUrl("ERROR see https://ngrok.com/docs/errors/err_ngrok_4018")).toBeNull();
  });

  it("spawns ngrok and resolves with the public URL", async () => {
    const child = new MockChild(12345);
    const spawned: SpawnedTunnel[] = [];
    const promise = startTunnel(ngrok, 4123, {
      spawner: createSpawner(child, spawned),
      timeoutMs: 1000,
    });

    child.stdout.write("Forwarding https://abc123.ngrok.app -> http://127.0.0.1:4123\n");

    await expect(promise).resolves.toMatchObject({
      url: "https://abc123.ngrok.app",
      pid: 12345,
    });
    expect(spawned).toEqual([
      {
        args: [
          "http",
          "--log=stdout",
          "--log-format=logfmt",
          "--host-header=rewrite",
          "http://127.0.0.1:4123",
        ],
      },
    ]);
  });

  it("notifies when ngrok exits after startup", async () => {
    const child = new MockChild(12345);
    const exits: Array<{ code: number | null; signal: NodeJS.Signals | null }> = [];
    const promise = startTunnel(ngrok, 4123, {
      onExit: (code, signal) => exits.push({ code, signal }),
      spawner: createSpawner(child),
      timeoutMs: 1000,
    });

    child.stdout.write("Forwarding https://abc123.ngrok.app -> http://127.0.0.1:4123\n");

    await expect(promise).resolves.toMatchObject({ url: "https://abc123.ngrok.app" });
    child.emit("exit", 0, null);
    expect(exits).toEqual([{ code: 0, signal: null }]);
  });

  it("throws an install hint when the ngrok CLI is missing", async () => {
    const error = Object.assign(new Error("spawn ngrok ENOENT"), { code: "ENOENT" });
    const spawner: TunnelSpawner = () => {
      throw error;
    };

    await expect(startTunnel(ngrok, 4123, { spawner })).rejects.toThrow("ngrok CLI not found");
  });

  it("throws an auth hint when ngrok has no authtoken", async () => {
    const child = new MockChild(12345);
    const promise = startTunnel(ngrok, 4123, {
      spawner: createSpawner(child),
      timeoutMs: 1000,
    });

    child.stderr.write(
      "ERROR:  authentication failed: This ngrok session is not authenticated.\nERROR:  ERR_NGROK_4018\n"
    );
    child.emit("exit", 1, null);

    await expect(promise).rejects.toThrow("authentication is not configured");
  });

  it("throws ngrok's own error when the authtoken is rejected", async () => {
    const child = new MockChild(12345);
    const promise = startTunnel(ngrok, 4123, {
      spawner: createSpawner(child),
      timeoutMs: 1000,
    });

    child.stdout.write('t=now lvl=crit msg="command failed" err="authentication failed"\n');
    child.stderr.write(
      "ERROR:  authentication failed: The authtoken you specified does not look like a proper ngrok authtoken.\nERROR:  \nERROR:  ERR_NGROK_105\n"
    );
    child.emit("exit", 1, null);

    await expect(promise).rejects.toThrow(
      "Failed to start ngrok tunnel: authentication failed: The authtoken you specified does not look like a proper ngrok authtoken. ERR_NGROK_105 (exit 1)"
    );
  });

  it("kills ngrok when no public URL appears before the timeout", async () => {
    const child = new MockChild(12345);
    const promise = startTunnel(ngrok, 4123, {
      spawner: createSpawner(child),
      timeoutMs: 1,
    });

    await expect(promise).rejects.toThrow("Timed out waiting for ngrok");
    expect(child.killedWith).toBe("SIGTERM");
  });
});

const BANNER =
  "INF Thank you for trying Cloudflare Tunnel.\nINF |  https://red-fox-ab.trycloudflare.com  |\n";
const REGISTERED = "INF Registered tunnel connection connIndex=0 protocol=quic\n";
const QUICK_URL = "https://red-fox-ab.trycloudflare.com";

describe("cloudflare", () => {
  it("builds a quick tunnel command that ignores the user config", () => {
    expect(
      cloudflare.buildArgs(4123, { hostHeader: "myapp.localhost", configPath: "/c.yml" }).join(" ")
    ).toBe(
      "tunnel --no-autoupdate --grace-period 1s --config /c.yml --url http://127.0.0.1:4123 --http-host-header myapp.localhost"
    );
  });

  it("reports the URL only once a connection is registered", () => {
    expect(cloudflare.extractUrl(BANNER)).toBeNull();
    expect(cloudflare.extractUrl(BANNER + REGISTERED)).toBe(QUICK_URL);
    expect(cloudflare.extractUrl("https://api.trycloudflare.com\n" + REGISTERED)).toBeNull();
    expect(cloudflare.extractUrl(BANNER + "INF Connection 4b2f-9a7b registered\n")).toBe(QUICK_URL);
  });

  it("writes an empty config and resolves once connected", async () => {
    const configPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "portless-cf-")), "c.yml");
    const child = new MockChild(12345);
    const promise = startTunnel(cloudflare, 4123, {
      configPath,
      spawner: createSpawner(child),
      timeoutMs: 1000,
    });
    expect(fs.readFileSync(configPath, "utf-8")).toBe("{}");
    child.stderr.write(BANNER + REGISTERED);
    await expect(promise).resolves.toMatchObject({ url: QUICK_URL, pid: 12345 });
  });

  it("writes the quick tunnel config under the state directory", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-cf-state-"));
    const configPath = path.join(stateDir, "cloudflared.yml");
    const child = new MockChild(12345);
    const spawned: SpawnedTunnel[] = [];
    const promise = startTunnel(cloudflare, 4123, {
      stateDir,
      spawner: createSpawner(child, spawned),
      timeoutMs: 1000,
    });
    expect(fs.readFileSync(configPath, "utf-8")).toBe("{}");
    expect(spawned[0].args).toContain(configPath);
    child.stderr.write(BANNER + REGISTERED);
    await expect(promise).resolves.toMatchObject({ url: QUICK_URL });
  });

  it("reports ERR lines, or a generic message, when cloudflared exits early", async () => {
    const fail = (output: string) => {
      const child = new MockChild(12345);
      const configPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "portless-cf-")), "c.yml");
      const promise = startTunnel(cloudflare, 4123, {
        configPath,
        spawner: createSpawner(child),
        timeoutMs: 1000,
      });
      child.stderr.write(output);
      child.emit("exit", 1, null);
      return promise.catch((err: Error) => err.message);
    };
    expect(await fail(BANNER + "2026-10-16T12:00:01Z ERR failed to request quick Tunnel\n")).toBe(
      "Failed to start Cloudflare tunnel: 2026-10-16T12:00:01Z ERR failed to request quick Tunnel (exit 1)"
    );
    expect(await fail(BANNER)).toBe(
      "Failed to start Cloudflare tunnel: cloudflared exited before connecting (exit 1)"
    );
  });
});

describe("netbird", () => {
  it("checks the netbird CLI status", () => {
    const calls: string[][] = [];
    const runner: TunnelCommandRunner = (args) => {
      calls.push(args);
      return { status: 0, stdout: '{"daemonStatus":"Connected"}', stderr: "" };
    };

    expect(() => ensureTunnelAvailable(netbird, runner)).not.toThrow();
    expect(calls).toEqual([["status", "--json"]]);
  });

  it("throws an install hint when the netbird CLI is missing", () => {
    const error = Object.assign(new Error("spawn netbird ENOENT"), { code: "ENOENT" });
    const runner: TunnelCommandRunner = () => ({ status: null, stdout: "", stderr: "", error });

    expect(() => ensureTunnelAvailable(netbird, runner)).toThrow("NetBird CLI not found");
  });

  it("throws when netbird is not connected", () => {
    const runner: TunnelCommandRunner = () => ({
      status: 0,
      stdout: '{"daemonStatus":"Disconnected"}',
      stderr: "",
    });

    expect(() => ensureTunnelAvailable(netbird, runner)).toThrow(
      "NetBird is not connected (status: Disconnected)"
    );
  });

  it("throws when netbird status is unreadable", () => {
    const runner: TunnelCommandRunner = () => ({ status: 0, stdout: "not json", stderr: "" });

    expect(() => ensureTunnelAvailable(netbird, runner)).toThrow("NetBird is not connected.");
  });

  it("builds the expose command with sanitized prefix and groups without secrets in argv", () => {
    expect(
      netbird.buildArgs(4123, {
        appName: "My App! 2026 With A Very Long Name That Keeps Going",
        password: "secret",
        pin: "123456",
        groups: [" dev ", "", "ops"],
      })
    ).toEqual([
      "expose",
      "--protocol",
      "http",
      "--with-name-prefix",
      "my-app--2026-with-a-very-long-na",
      "--with-user-groups",
      "dev,ops",
      "4123",
    ]);
  });

  it("passes password and PIN via NB_WITH_* environment variables", () => {
    expect(netbird.buildEnv?.({ password: "secret", pin: "123456" })).toEqual({
      NB_WITH_PASSWORD: "secret",
      NB_WITH_PIN: "123456",
    });
    expect(netbird.buildEnv?.({})).toEqual({});
  });

  it("extracts the public URL from status output", () => {
    expect(netbird.extractUrl("URL: https://abc123.netbird.cloud/\n")).toBe(
      "https://abc123.netbird.cloud"
    );
  });

  it("ignores invalid URLs", () => {
    expect(netbird.extractUrl("URL: not-a-url\n")).toBeNull();
  });

  it("spawns netbird with credentials in child env and resolves with the public URL", async () => {
    const child = new MockChild(67890);
    const spawned: SpawnedTunnel[] = [];
    const promise = startTunnel(netbird, 4123, {
      password: "secret",
      pin: "123456",
      spawner: createSpawner(child, spawned),
      timeoutMs: 1000,
    });

    child.stdout.write("URL: https://abc123.netbird.cloud/\n");

    await expect(promise).resolves.toMatchObject({
      url: "https://abc123.netbird.cloud",
      pid: 67890,
    });
    expect(spawned).toEqual([
      {
        args: ["expose", "--protocol", "http", "4123"],
        env: { NB_WITH_PASSWORD: "secret", NB_WITH_PIN: "123456" },
      },
    ]);
  });

  it("waits for the newline before extracting a URL split across chunks", async () => {
    const child = new MockChild(67890);
    const promise = startTunnel(netbird, 4123, {
      spawner: createSpawner(child),
      timeoutMs: 1000,
    });
    let settled = false;
    const tracked = promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    child.stdout.write("URL: https://abc123.netbird");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false);

    child.stdout.write(".cloud/\n");
    await expect(promise).resolves.toMatchObject({
      url: "https://abc123.netbird.cloud",
      pid: 67890,
    });
    await tracked;
    expect(settled).toBe(true);
  });

  it("throws when netbird exits before printing a URL", async () => {
    const child = new MockChild(67890);
    const promise = startTunnel(netbird, 4123, {
      spawner: createSpawner(child),
      timeoutMs: 1000,
    });

    child.stderr.write("netbird error\n");
    child.emit("exit", 1, null);

    await expect(promise).rejects.toThrow("Failed to start NetBird tunnel: netbird error (exit 1)");
  });
});

describe("localtunnel", () => {
  it("checks the lt CLI version", () => {
    const calls: string[][] = [];
    const runner: TunnelCommandRunner = (args) => {
      calls.push(args);
      return { status: 0, stdout: "1.9.0", stderr: "" };
    };

    expect(() => ensureTunnelAvailable(localtunnel, runner)).not.toThrow();
    expect(calls).toEqual([["--version"]]);
  });

  it("throws an install hint when the lt CLI is missing", () => {
    const error = Object.assign(new Error("spawn lt ENOENT"), { code: "ENOENT" });
    const runner: TunnelCommandRunner = () => ({ status: null, stdout: "", stderr: "", error });

    expect(() => ensureTunnelAvailable(localtunnel, runner)).toThrow("localtunnel CLI not found");
    expect(formatTunnelHint(localtunnel, "localtunnel CLI not found")).toEqual([
      "Install lt: npm install -g localtunnel",
    ]);
  });

  it("builds the port command", () => {
    expect(localtunnel.buildArgs(4123, {})).toEqual(["--port", "4123"]);
  });

  it("extracts the public URL from the printed line", () => {
    expect(localtunnel.extractUrl("your url is: https://demo.loca.lt/\n")).toBe(
      "https://demo.loca.lt"
    );
    expect(localtunnel.extractUrl("your url is: http://abc.localtunnel.me\n")).toBe(
      "http://abc.localtunnel.me"
    );
  });

  it("ignores loopback addresses and output without a URL", () => {
    expect(localtunnel.extractUrl("your url is: http://127.0.0.1:4123\n")).toBeNull();
    expect(localtunnel.extractUrl("your url is: http://localhost:4123\n")).toBeNull();
    expect(localtunnel.extractUrl("starting localtunnel\n")).toBeNull();
  });

  it("spawns lt and resolves with the public URL", async () => {
    const child = new MockChild(24680);
    const spawned: SpawnedTunnel[] = [];
    const promise = startTunnel(localtunnel, 4123, {
      spawner: createSpawner(child, spawned),
      timeoutMs: 1000,
    });

    child.stdout.write("your url is: https://demo.loca.lt/\n");

    await expect(promise).resolves.toMatchObject({ url: "https://demo.loca.lt", pid: 24680 });
    expect(spawned[0].args).toEqual(["--port", "4123"]);
    expect(spawned[0].env?.HOST).toBeUndefined();
  });

  it("waits for the printed line to end before extracting the public URL", async () => {
    const child = new MockChild(24680);
    const promise = startTunnel(localtunnel, 4123, {
      spawner: createSpawner(child),
      timeoutMs: 1000,
    });
    let settled = false;
    const tracked = promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    child.stdout.write("your url is: https://demo.loca");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false);

    child.stdout.write(".lt\n");
    await expect(promise).resolves.toMatchObject({ url: "https://demo.loca.lt", pid: 24680 });
    await tracked;
    expect(settled).toBe(true);
  });

  it("throws when lt exits before printing a URL", async () => {
    const child = new MockChild(24680);
    const promise = startTunnel(localtunnel, 4123, {
      spawner: createSpawner(child),
      timeoutMs: 1000,
    });

    child.stderr.write("lt: connection refused\n");
    child.emit("exit", 1, null);

    await expect(promise).rejects.toThrow(
      "Failed to start localtunnel tunnel: lt: connection refused (exit 1)"
    );
  });

  it("strips the variables that make lt read its own settings from the shell", () => {
    const env: Record<string, string | undefined> = localtunnel.buildEnv?.({}) ?? {};
    for (const key of [
      "HOST",
      "LOCAL_HOST",
      "SUBDOMAIN",
      "LOCAL_HTTPS",
      "OPEN",
      "PRINT_REQUESTS",
    ]) {
      expect(env).toHaveProperty(key);
      expect(env[key]).toBeUndefined();
    }
    expect(Object.values(env).every((value) => value === undefined)).toBe(true);
  });

  it("keeps stitching a split stdout URL while stderr prints", async () => {
    const child = new MockChild(24680);
    const promise = startTunnel(localtunnel, 4123, {
      spawner: createSpawner(child),
      timeoutMs: 1000,
    });
    let settled = false;
    const tracked = promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    child.stdout.write("your url is: https://demo.loca");
    child.stderr.write("starting localtunnel\n");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false);

    child.stdout.write(".lt\n");
    await expect(promise).resolves.toMatchObject({ url: "https://demo.loca.lt", pid: 24680 });
    await tracked;
    expect(settled).toBe(true);
  });
});

describe("formatTunnelHint", () => {
  it("names the install page when the backend CLI is missing", () => {
    expect(formatTunnelHint(ngrok, ngrok.notFound)).toEqual([
      "Install ngrok: https://ngrok.com/download",
    ]);
    expect(formatTunnelHint(cloudflare, cloudflare.notFound)).toEqual([
      "Install cloudflared: https://developers.cloudflare.com/tunnel/downloads/",
    ]);
  });

  it("explains how to finish setting up an installed backend", () => {
    expect(
      formatTunnelHint(
        ngrok,
        "ngrok could not start because authentication is not configured. Run `ngrok config add-authtoken <token>`, then run portless again."
      )
    ).toEqual(["Configure ngrok authentication:", "  ngrok config add-authtoken <token>"]);
    expect(
      formatTunnelHint(netbird, "NetBird is not connected (status: Disconnected). Run `netbird up`")
    ).toEqual(["Make sure NetBird is connected:", "  netbird up"]);
  });

  it("returns no hint for a failure it cannot explain", () => {
    expect(formatTunnelHint(ngrok, ngrok.timeout)).toBeNull();
  });
});

describe("stopTunnelProcess", () => {
  it("terminates the child process", () => {
    const child = new MockChild(12345);
    stopTunnelProcess(child as unknown as TunnelChildProcess);
    expect(child.killedWith).toBe("SIGTERM");
  });

  it("terminates through the child handle on Windows so the spawner's tree kill runs", () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
    try {
      const child = new MockChild(12345);
      stopTunnelProcess(child as unknown as TunnelChildProcess);
      expect(child.killedWith).toBe("SIGTERM");
    } finally {
      Object.defineProperty(process, "platform", descriptor);
    }
  });
});

describe("normalizeRouteTunnels", () => {
  it("lifts every legacy flat field into tunnels", () => {
    expect(
      normalizeRouteTunnels({
        hostname: "app.localhost",
        port: 4000,
        ngrokUrl: "https://abc.ngrok.app",
        ngrokPid: 11,
        cloudflareUrl: "https://quick.trycloudflare.com",
        cloudflarePid: 22,
        netbirdUrl: "https://app.netbird.cloud",
        netbirdPid: 33,
      })
    ).toEqual({
      ngrok: { url: "https://abc.ngrok.app", pid: 11 },
      cloudflare: { url: "https://quick.trycloudflare.com", pid: 22 },
      netbird: { url: "https://app.netbird.cloud", pid: 33 },
    });
  });

  it("lifts a legacy record that only has a URL or only has a pid", () => {
    expect(normalizeRouteTunnels({ ngrokUrl: "https://abc.ngrok.app" })).toEqual({
      ngrok: { url: "https://abc.ngrok.app" },
    });
    expect(normalizeRouteTunnels({ cloudflarePid: 22 })).toEqual({ cloudflare: { pid: 22 } });
  });

  it("prefers a stored tunnels entry over the legacy keys", () => {
    expect(
      normalizeRouteTunnels({
        tunnels: { ngrok: { url: "https://stored.ngrok.app", pid: 99 } },
        ngrokUrl: "https://legacy.ngrok.app",
        ngrokPid: 11,
      })
    ).toEqual({ ngrok: { url: "https://stored.ngrok.app", pid: 99 } });
  });

  it("fills a stored tunnels entry from the legacy keys it does not set", () => {
    expect(
      normalizeRouteTunnels({
        tunnels: { ngrok: { pid: 99 } },
        ngrokUrl: "https://legacy.ngrok.app",
        ngrokPid: 11,
      })
    ).toEqual({ ngrok: { url: "https://legacy.ngrok.app", pid: 99 } });
  });

  it("drops malformed or unknown tunnel data", () => {
    expect(normalizeRouteTunnels({ tunnels: [] })).toBeUndefined();
    expect(normalizeRouteTunnels({ tunnels: "ngrok" })).toBeUndefined();
    expect(
      normalizeRouteTunnels({ tunnels: { ngrok: null, future: { url: "https://x.test" } } })
    ).toBeUndefined();
    expect(normalizeRouteTunnels({ tunnels: { ngrok: { url: 5, pid: "12" } } })).toBeUndefined();
    expect(
      normalizeRouteTunnels({ ngrokPid: 0, cloudflarePid: -5, netbirdPid: 1.5, netbirdUrl: "" })
    ).toBeUndefined();
  });

  it("returns nothing for a route without tunnel data", () => {
    expect(normalizeRouteTunnels({ hostname: "app.localhost", port: 4000 })).toBeUndefined();
  });
});

describe("hasRecordedTunnelPid", () => {
  it("is true only when a tunnel recorded a pid", () => {
    expect(hasRecordedTunnelPid(undefined)).toBe(false);
    expect(hasRecordedTunnelPid({})).toBe(false);
    expect(hasRecordedTunnelPid({ ngrok: { url: "https://abc.ngrok.app" } })).toBe(false);
    expect(hasRecordedTunnelPid({ netbird: { pid: 33 } })).toBe(true);
    expect(
      hasRecordedTunnelPid({ ngrok: { pid: 11 }, cloudflare: { url: "https://x.test" } })
    ).toBe(true);
  });
});
