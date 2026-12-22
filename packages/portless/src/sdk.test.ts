import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { defaultProxySettings } from "./proxy-state.js";
import { LEASE_ACK, LEASE_HEADER, LEASE_PATH } from "./idle-exit.js";
import { RouteStore, type RouteMapping } from "./routes.js";
import { registerRoute, PortlessProxyError, type PortlessSdkHooks } from "./sdk.js";
import type { ProxyInspection } from "./cli-utils.js";

function runningProxy(
  stateDir: string,
  overrides: { port?: number; tls?: boolean; tlds?: string[]; idleExit?: number } = {}
): ProxyInspection {
  const port = overrides.port ?? 443;
  return {
    running: true,
    pid: 4242,
    port,
    settings: defaultProxySettings({
      pid: 4242,
      port,
      tls: overrides.tls ?? true,
      tlds: overrides.tlds ?? ["localhost"],
      idleExit: overrides.idleExit ?? 0,
    }),
    stateDir,
    intendedPort: port,
    occupantPid: 4242,
    occupantIsPortless: true,
  };
}

function stoppedProxy(stateDir: string): ProxyInspection {
  return {
    running: false,
    pid: null,
    port: 443,
    settings: defaultProxySettings({ tls: true }),
    stateDir,
    intendedPort: 443,
    occupantPid: null,
    occupantIsPortless: null,
  };
}

/** Hooks that answer with each inspection in turn, then keep answering with the last. */
function sequenceOf(inspections: ProxyInspection[]): {
  hooks: PortlessSdkHooks;
  counts: { start: number; inspect: number };
} {
  const counts = { start: 0, inspect: 0 };
  return {
    counts,
    hooks: {
      inspect: async () => {
        const index = Math.min(counts.inspect, inspections.length - 1);
        counts.inspect += 1;
        return inspections[index]!;
      },
      startProxy: async () => {
        counts.start += 1;
      },
    },
  };
}

function routesIn(stateDir: string): RouteMapping[] {
  return new RouteStore(stateDir).loadRoutes();
}

describe("registerRoute", () => {
  let stateDir: string;
  let projectDir: string;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-sdk-state-"));
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-sdk-project-"));
    fs.writeFileSync(
      path.join(projectDir, "package.json"),
      JSON.stringify({ name: "@acme/demo-app" })
    );
    delete process.env.PORTLESS_URL;
    delete process.env.PORTLESS_PREFIX;
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
    delete process.env.PORTLESS_URL;
    delete process.env.PORTLESS_PREFIX;
  });

  it("registers the port under the project name and returns its URL", async () => {
    const route = await registerRoute(
      { port: 3000, cwd: projectDir },
      { inspect: async () => runningProxy(stateDir) }
    );

    expect(route.url).toBe("https://demo-app.localhost");
    expect(route.hostnames).toEqual(["demo-app.localhost"]);
    expect(route.proxyPort).toBe(443);
    expect(route.tls).toBe(true);

    const stored = routesIn(stateDir);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      hostname: "demo-app.localhost",
      port: 3000,
      pid: process.pid,
      cwd: fs.realpathSync.native(projectDir),
    });

    await route.close();
  });

  it("uses an explicit name instead of the inferred one", async () => {
    const route = await registerRoute(
      { port: 5173, name: "shop", cwd: projectDir },
      { inspect: async () => runningProxy(stateDir) }
    );

    expect(route.url).toBe("https://shop.localhost");
    expect(routesIn(stateDir)[0]?.hostname).toBe("shop.localhost");

    await route.close();
  });

  it("keeps the proxy port in the URL when it is not a protocol default", async () => {
    const route = await registerRoute(
      { port: 3000, name: "myapp", cwd: projectDir },
      { inspect: async () => runningProxy(stateDir, { port: 1355, tls: false }) }
    );

    expect(route.url).toBe("http://myapp.localhost:1355");
    expect(route.proxyPort).toBe(1355);
    expect(route.tls).toBe(false);

    await route.close();
  });

  it("registers every TLD the proxy serves, plus aliases", async () => {
    const route = await registerRoute(
      { port: 3000, name: "myapp", aliases: ["api"], cwd: projectDir },
      { inspect: async () => runningProxy(stateDir, { tlds: ["localhost", "local"] }) }
    );

    expect(route.hostnames).toEqual([
      "myapp.localhost",
      "myapp.local",
      "api.localhost",
      "api.local",
    ]);
    expect(route.url).toBe("https://myapp.localhost");
    expect(route.urls).toEqual([
      "https://myapp.localhost",
      "https://myapp.local",
      "https://api.localhost",
      "https://api.local",
    ]);
    expect(
      routesIn(stateDir)
        .map((entry) => entry.hostname)
        .sort()
    ).toEqual(["api.local", "api.localhost", "myapp.local", "myapp.localhost"]);

    await route.close();
  });

  it("starts the proxy when none is running", async () => {
    const { hooks, counts } = sequenceOf([stoppedProxy(stateDir), runningProxy(stateDir)]);

    const route = await registerRoute({ port: 3000, name: "myapp", cwd: projectDir }, hooks);

    expect(counts.start).toBe(1);
    expect(route.url).toBe("https://myapp.localhost");
    expect(routesIn(stateDir)).toHaveLength(1);

    await route.close();
  });

  it("starts the proxy only once for registrations that overlap", async () => {
    let running = false;
    let starts = 0;
    const hooks: PortlessSdkHooks = {
      inspect: async () => (running ? runningProxy(stateDir) : stoppedProxy(stateDir)),
      startProxy: async () => {
        starts += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        running = true;
      },
    };

    const [first, second] = await Promise.all([
      registerRoute({ port: 3000, name: "first", cwd: projectDir }, hooks),
      registerRoute({ port: 3001, name: "second", cwd: projectDir }, hooks),
    ]);

    expect(starts).toBe(1);
    expect(first.url).toBe("https://first.localhost");
    expect(second.url).toBe("https://second.localhost");
    expect(routesIn(stateDir)).toHaveLength(2);

    await first.close();
    await second.close();
  });

  it("uses a proxy another process started while this one's start command failed", async () => {
    let inspected = 0;
    const hooks: PortlessSdkHooks = {
      inspect: async () => {
        inspected += 1;
        return inspected === 1 ? stoppedProxy(stateDir) : runningProxy(stateDir);
      },
      startProxy: async () => {
        throw new Error("start command failed");
      },
    };

    const route = await registerRoute({ port: 3000, name: "myapp", cwd: projectDir }, hooks);

    expect(route.url).toBe("https://myapp.localhost");
    await route.close();
  });

  it("refuses to register without a running proxy when startProxy is false", async () => {
    await expect(
      registerRoute(
        { port: 3000, name: "myapp", startProxy: false, cwd: projectDir },
        { inspect: async () => stoppedProxy(stateDir) }
      )
    ).rejects.toBeInstanceOf(PortlessProxyError);
    expect(routesIn(stateDir)).toHaveLength(0);
  });

  it("fails when the started proxy never answers", async () => {
    vi.useFakeTimers();
    try {
      const { hooks } = sequenceOf([stoppedProxy(stateDir)]);
      const pending = registerRoute({ port: 3000, name: "myapp", cwd: projectDir }, hooks);
      const failure = expect(pending).rejects.toBeInstanceOf(PortlessProxyError);
      await vi.advanceTimersByTimeAsync(61_000);
      await failure;
    } finally {
      vi.useRealTimers();
    }
    expect(routesIn(stateDir)).toHaveLength(0);
  });

  it("reports the start error when the proxy never answers after a failed start", async () => {
    vi.useFakeTimers();
    try {
      const hooks: PortlessSdkHooks = {
        inspect: async () => stoppedProxy(stateDir),
        startProxy: async () => {
          throw new Error("start command failed");
        },
      };
      const pending = registerRoute({ port: 3000, name: "myapp", cwd: projectDir }, hooks);
      const failure = expect(pending).rejects.toThrow("start command failed");
      await vi.advanceTimersByTimeAsync(2_000);
      await failure;
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses to register inside a portless run", async () => {
    process.env.PORTLESS_URL = "https://demo-app.localhost";

    await expect(
      registerRoute(
        { port: 3000, cwd: projectDir },
        { inspect: async () => runningProxy(stateDir) }
      )
    ).rejects.toThrow(/already served by portless/);
    expect(routesIn(stateDir)).toHaveLength(0);
  });

  it("rejects a port that is not a usable TCP port", async () => {
    await expect(registerRoute({ port: 0, name: "myapp" })).rejects.toThrow(TypeError);
    await expect(registerRoute({ port: 70_000, name: "myapp" })).rejects.toThrow(TypeError);
  });

  it("stores an upstream override on the route", async () => {
    const route = await registerRoute(
      {
        port: 3000,
        name: "myapp",
        cwd: projectDir,
        upstream: { tls: true, host: "127.0.0.1:3443" },
      },
      { inspect: async () => runningProxy(stateDir) }
    );

    expect(routesIn(stateDir)[0]?.upstream).toEqual({ tls: true, host: "127.0.0.1:3443" });
    await route.close();
  });

  it("reports a hostname that another live process holds and leaves it in place", async () => {
    await new RouteStore(stateDir).register({
      hostnames: ["demo-app.localhost"],
      pid: process.ppid,
      port: 4100,
    });

    await expect(
      registerRoute(
        { port: 3000, cwd: projectDir },
        { inspect: async () => runningProxy(stateDir) }
      )
    ).rejects.toMatchObject({ name: "RouteConflictError" });

    expect(routesIn(stateDir).map((entry) => entry.pid)).toEqual([process.ppid]);
  });

  it("refuses a second registration of a hostname this process already holds", async () => {
    const first = await registerRoute(
      { port: 3000, name: "same", cwd: projectDir },
      { inspect: async () => runningProxy(stateDir) }
    );

    await expect(
      registerRoute(
        { port: 3001, name: "same", cwd: projectDir },
        { inspect: async () => runningProxy(stateDir) }
      )
    ).rejects.toThrow(/already registered in this process/);
    expect(routesIn(stateDir)).toHaveLength(1);

    await first.close();

    const second = await registerRoute(
      { port: 3001, name: "same", cwd: projectDir },
      { inspect: async () => runningProxy(stateDir) }
    );
    expect(second.url).toBe("https://same.localhost");
    await second.close();
  });

  it("removes only its own routes on close, and close is repeatable", async () => {
    await new RouteStore(stateDir).register({
      hostnames: ["other.localhost"],
      pid: process.ppid,
      port: 4100,
    });

    const route = await registerRoute(
      { port: 3000, name: "myapp", cwd: projectDir },
      { inspect: async () => runningProxy(stateDir) }
    );
    expect(routesIn(stateDir)).toHaveLength(2);

    await route.close();
    await route.close();

    expect(routesIn(stateDir).map((entry) => entry.hostname)).toEqual(["other.localhost"]);
  });

  it("keeps close retryable when the route table cannot be written", async () => {
    const route = await registerRoute(
      { port: 3000, name: "myapp", cwd: projectDir },
      { inspect: async () => runningProxy(stateDir) }
    );
    const routesPath = path.join(stateDir, "routes.json");
    const saved = fs.readFileSync(routesPath, "utf-8");
    fs.writeFileSync(routesPath, "{");

    await expect(route.close()).rejects.toThrow(/Corrupted routes file/);

    fs.writeFileSync(routesPath, saved);
    await route.close();

    expect(routesIn(stateDir)).toHaveLength(0);
  });

  it("is published as the portless/sdk subpath without changing the main entry", () => {
    const pkg = JSON.parse(
      fs.readFileSync(new URL("../package.json", import.meta.url), "utf-8")
    ) as { exports: Record<string, { import: string; types: string }> };

    expect(pkg.exports["./sdk"]).toEqual({
      import: "./dist/sdk.js",
      types: "./dist/sdk.d.ts",
    });
    expect(pkg.exports["."]).toEqual({
      import: "./dist/index.js",
      types: "./dist/index.d.ts",
    });
  });
});

describe("registerRoute idle exit lease", () => {
  let stateDir: string;
  let projectDir: string;
  let server: http.Server;
  let proxyPort: number;
  let leases: number;
  let released: number;
  let leaseStatus: number;
  let leaseStatusAfterFirst: number | null;

  beforeEach(async () => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-sdk-lease-state-"));
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-sdk-lease-project-"));
    leases = 0;
    released = 0;
    leaseStatus = 200;
    leaseStatusAfterFirst = null;
    server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === LEASE_PATH) {
        const status =
          leases === 0 || leaseStatusAfterFirst === null ? leaseStatus : leaseStatusAfterFirst;
        if (status !== 200 || req.headers[LEASE_HEADER] !== "1") {
          leases += 1;
          res.writeHead(status === 200 ? 400 : status);
          res.end();
          return;
        }
        leases += 1;
        res.writeHead(200);
        res.write(LEASE_ACK);
        res.on("close", () => {
          released += 1;
        });
        return;
      }
      res.writeHead(200, { "x-portless": "1" });
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    proxyPort = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
    delete process.env.PORTLESS_URL;
    delete process.env.PORTLESS_PREFIX;
  });

  const proxyWithIdleExit = (): ProxyInspection => ({
    running: true,
    pid: 4242,
    port: proxyPort,
    settings: defaultProxySettings({
      pid: 4242,
      port: proxyPort,
      tls: false,
      tlds: ["localhost"],
      idleExit: 5,
    }),
    stateDir,
    intendedPort: proxyPort,
    occupantPid: 4242,
    occupantIsPortless: true,
  });

  it("holds a lease while the route is open and releases it on close", async () => {
    const route = await registerRoute(
      { port: 3000, name: "myapp", cwd: projectDir },
      { inspect: async () => proxyWithIdleExit() }
    );

    expect(leases).toBe(1);
    expect(released).toBe(0);

    await route.close();

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(released).toBe(1);
  });

  it("does not ask for a lease when the proxy has no idle exit", async () => {
    const inspection = proxyWithIdleExit();
    inspection.settings.idleExit = 0;

    const route = await registerRoute(
      { port: 3000, name: "myapp", cwd: projectDir },
      { inspect: async () => inspection }
    );

    expect(leases).toBe(0);
    await route.close();
  });

  it("removes the route when the proxy refuses another lease", async () => {
    leaseStatus = 429;

    await expect(
      registerRoute(
        { port: 3000, name: "myapp", cwd: projectDir },
        { inspect: async () => proxyWithIdleExit() }
      )
    ).rejects.toBeInstanceOf(PortlessProxyError);
    expect(routesIn(stateDir)).toHaveLength(0);
  });

  it("restarts a proxy that is shutting down, then registers again", async () => {
    let stopped = false;
    let starts = 0;
    leaseStatus = 503;
    leaseStatusAfterFirst = 200;
    const hooks: PortlessSdkHooks = {
      inspect: async () => (stopped ? stoppedProxy(stateDir) : proxyWithIdleExit()),
      startProxy: async () => {
        starts += 1;
        stopped = false;
      },
    };
    // The proxy reports the shutdown through the lease answer, then stops.
    const originalHandler = server.listeners("request")[0] as http.RequestListener;
    server.removeAllListeners("request");
    server.on("request", (req, res) => {
      if (req.method === "POST" && req.url === LEASE_PATH && leases === 0) {
        stopped = true;
      }
      originalHandler(req, res);
    });

    const route = await registerRoute({ port: 3000, name: "myapp", cwd: projectDir }, hooks);

    expect(starts).toBe(1);
    expect(leases).toBe(2);
    expect(route.url).toBe(`http://myapp.localhost:${proxyPort}`);
    expect(routesIn(stateDir)).toHaveLength(1);

    await route.close();
  });

  it("rolls back and rejects a shutting down proxy when it cannot start one", async () => {
    leaseStatus = 503;

    await expect(
      registerRoute(
        { port: 3000, name: "myapp", startProxy: false, cwd: projectDir },
        { inspect: async () => proxyWithIdleExit() }
      )
    ).rejects.toThrow(/stopped answering/);
    expect(routesIn(stateDir)).toHaveLength(0);
  });
});
