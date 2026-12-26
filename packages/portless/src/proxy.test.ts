import { describe, it, expect, afterAll, afterEach, beforeAll, vi } from "vitest";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as http2 from "node:http2";
import * as https from "node:https";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as tls from "node:tls";
import {
  createHttpRedirectServer,
  createProxyServer,
  HOSTS_SYNC_PATH,
  PORTLESS_HEADER,
} from "./proxy.js";
import { HOSTS_SYNC_AUTH_HEADER, HOSTS_SYNC_AUTH_PROOF_HEADER } from "./hosts-sync-auth.js";
import {
  LEASE_ACK,
  LEASE_HEADER,
  LEASE_PATH,
  type LeaseConnection,
  type LeaseResult,
} from "./idle-exit.js";
import type { ProxyServer } from "./proxy.js";
import type { RouteInfo } from "./types.js";
import { ensureCerts } from "./certs.js";
import { createLazyStarter, LAZY_CAPABILITY_HEADER, LAZY_CAPABILITY_PATH } from "./lazy.js";

const TEST_PROXY_PORT = 1355;

/** Helper type covering both http.Server and http2.Http2SecureServer */
type AnyServer = http.Server | ProxyServer;

function request(
  server: AnyServer,
  options: {
    hostname?: string;
    host?: string;
    path?: string;
    method?: string;
    headers?: http.OutgoingHttpHeaders;
    accept?: string | null;
  }
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      return reject(new Error("Server not listening"));
    }
    const accept = options.accept === undefined ? "text/html" : options.accept;
    const req = http.request(
      {
        hostname: options.hostname || "127.0.0.1",
        port: addr.port,
        path: options.path || "/",
        method: options.method || "GET",
        headers: {
          host: options.host || "",
          ...(accept === null ? {} : { accept }),
          ...options.headers,
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function listen(server: AnyServer): Promise<void> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
}

function makeRoutes(count: number): RouteInfo[] {
  return Array.from({ length: count }, (_, i) => ({
    hostname: `app${i}.localhost`,
    port: 4000 + i,
  }));
}

describe("createProxyServer", () => {
  const servers: AnyServer[] = [];

  function trackServer<T extends AnyServer>(server: T): T {
    servers.push(server);
    return server;
  }

  afterEach(async () => {
    for (const s of servers) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    servers.length = 0;
  });

  describe("request routing", () => {
    it("returns 404 when Host header has no matching route", async () => {
      const routes: RouteInfo[] = [];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "nonexistent.localhost" });
      expect(res.status).toBe(404);
      expect(res.body).toContain("Not Found");
    });

    it("returns a 421 HTML page with a DNS note for a public host that has no route", async () => {
      const routes = makeRoutes(1);
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "<script>alert(1)</script>.com" });
      expect(res.status).toBe(421);
      expect(res.headers["content-type"]).toBe("text/html");
      expect(res.headers.vary).toBe("Accept");
      expect(res.body).toContain("Misdirected Request");
      expect(res.body).toContain(
        "DNS sent &lt;script&gt;alert(1)&lt;/script&gt;.com to this computer"
      );
      expect(res.body).not.toContain("<script>alert(1)</script>");
      expect(res.body).not.toContain("app0.localhost");
      expect(res.body).not.toContain("Active apps");
    });

    it("returns a 421 JSON error for a public host that has no route", async () => {
      const server = trackServer(
        createProxyServer({ getRoutes: () => [], proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "example.com", accept: "application/json" });
      expect(res.status).toBe(421);
      expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
      expect(JSON.parse(res.body)).toEqual({
        error: "misdirected_request",
        upstream: "example.com",
        message: "DNS sent example.com to this computer. This is not the real site.",
      });
    });

    it("keeps the 404 page for unknown names inside every configured TLD and for IP hosts", async () => {
      const server = trackServer(
        createProxyServer({
          getRoutes: () => [],
          proxyPort: TEST_PROXY_PORT,
          tld: "test",
          tlds: ["test", "localhost"],
        })
      );
      await listen(server);

      for (const host of [
        "unknown.localhost",
        "unknown.localhost.",
        "unknown.test",
        "localhost",
        "MyApp.Localhost",
        "127.0.0.1:1355",
      ]) {
        const res = await request(server, { host });
        expect(res.status).toBe(404);
      }
    });

    it("returns 404 with HTML page for unknown host", async () => {
      const routes: RouteInfo[] = [];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "unknown.localhost" });
      expect(res.status).toBe(404);
      expect(res.headers["content-type"]).toBe("text/html");
      expect(res.body).toContain("Not Found");
      expect(res.body).toContain("unknown.localhost");
      expect(res.body).toContain("No apps running.");
    });

    it("shows active routes in 404 page when routes exist", async () => {
      const routes: RouteInfo[] = [
        { hostname: "myapp.localhost", port: 4001 },
        { hostname: "api.localhost", port: 4002 },
      ];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "other.localhost" });
      expect(res.status).toBe(404);
      expect(res.body).toContain("Active apps");
      expect(res.body).toContain("myapp.localhost");
      expect(res.body).toContain("api.localhost");
    });

    it("shows uptime for a route registered 2 hours ago in the 404 page", async () => {
      const routes: RouteInfo[] = [
        { hostname: "api.localhost", port: 4001, registeredAt: Date.now() - 2 * 3600 * 1000 },
      ];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "other.localhost" });
      expect(res.status).toBe(404);
      expect(res.body).toContain("up 2h");
    });

    it("shows an alias label instead of uptime for pid 0 routes in the 404 page", async () => {
      const routes: RouteInfo[] = [
        {
          hostname: "db.localhost",
          port: 4001,
          pid: 0,
          registeredAt: Date.now() - 2 * 3600 * 1000,
        },
      ];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "other.localhost" });
      expect(res.body).toContain('class="uptime">alias<');
      expect(res.body).not.toContain("up 2h");
    });

    it("renders routes without a valid registeredAt with no uptime in the 404 page", async () => {
      const routes = [
        { hostname: "old.localhost", port: 4001 },
        { hostname: "bad.localhost", port: 4002, registeredAt: "yesterday" },
      ] as RouteInfo[];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "other.localhost" });
      expect(res.status).toBe(404);
      expect(res.body).toContain("old.localhost");
      expect(res.body).toContain("bad.localhost");
      expect(res.body).toContain("127.0.0.1:4001");
      expect(res.body).toContain("127.0.0.1:4002");
      expect(res.body).not.toContain('class="uptime"');
    });

    it("includes correct port in 404 page links", async () => {
      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: 4001 }];
      const server = trackServer(createProxyServer({ getRoutes: () => routes, proxyPort: 8080 }));
      await listen(server);

      const res = await request(server, { host: "other.localhost" });
      expect(res.status).toBe(404);
      expect(res.body).toContain('href="http://myapp.localhost:8080"');
    });

    it("omits port 80 in 404 page links", async () => {
      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: 4001 }];
      const server = trackServer(createProxyServer({ getRoutes: () => routes, proxyPort: 80 }));
      await listen(server);

      const res = await request(server, { host: "other.localhost" });
      expect(res.status).toBe(404);
      expect(res.body).toContain('href="http://myapp.localhost"');
      expect(res.body).not.toContain(":80");
    });

    it.each([
      ["/callback?code=abc&state=xyz", "/callback?code=abc&amp;state=xyz"],
      ["/?foo=bar", "/?foo=bar"],
      ["/", ""],
      ["http://evil.com/phish", ""],
      ["*", ""],
    ])("preserves only origin-form paths in 404 links: %s", async (path, suffix) => {
      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: 4001 }];
      const server = trackServer(createProxyServer({ getRoutes: () => routes, proxyPort: 8080 }));
      await listen(server);

      const res = await request(server, { host: "other.localhost", path });
      expect(res.status).toBe(404);
      expect(res.body).toContain(`href="http://myapp.localhost:8080${suffix}"`);
      if (!suffix) expect(res.body).not.toContain('href="http://myapp.localhost:8080/');
    });

    it("serves an empty dashboard at portless.localhost", async () => {
      const server = trackServer(
        createProxyServer({ getRoutes: () => [], proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "portless.localhost" });
      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toContain("text/html");
      expect(res.body).toContain("No apps running.");
      expect(res.body).toContain("portless myapp your-command");
    });

    it("shows active routes and shared filter controls on the dashboard", async () => {
      const routes = makeRoutes(6);
      routes[0].registeredAt = Date.now() - 2 * 3600 * 1000;
      const server = trackServer(createProxyServer({ getRoutes: () => routes, proxyPort: 8080 }));
      await listen(server);

      const res = await request(server, { host: "portless.localhost", path: "/dashboard?x=1" });
      expect(res.status).toBe(200);
      expect(res.body).toContain('href="http://app0.localhost:8080"');
      expect(res.body).not.toContain('href="http://app0.localhost:8080/dashboard');
      expect(res.body).toContain("app0.localhost");
      expect(res.body).toContain("127.0.0.1:4000");
      expect(res.body).toContain("up 2h");
      expect(res.body).toContain('type="search"');
      expect(res.body).toContain("Newest first");
      expect(res.body).toContain("<script>");
    });

    it.each(["portless.test", "portless.localhost"])(
      "serves the dashboard for %s with a custom TLD",
      async (host) => {
        const server = trackServer(
          createProxyServer({ getRoutes: () => [], proxyPort: TEST_PROXY_PORT, tld: "test" })
        );
        await listen(server);

        const res = await request(server, { host });
        expect(res.status).toBe(200);
        expect(res.body).toContain("TLD: .test");
      }
    );

    it("returns dashboard routes as JSON with Vary: Accept", async () => {
      const routes = makeRoutes(2);
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT, tld: "test" })
      );
      await listen(server);

      const res = await request(server, { host: "portless.test", accept: "application/json" });
      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toContain("application/json");
      expect(res.headers.vary).toBe("Accept");
      expect(JSON.parse(res.body)).toEqual({
        proxy: { port: TEST_PROXY_PORT, tls: false, tlds: ["test"] },
        routes,
      });
    });

    it("keeps internal route fields out of the dashboard JSON", async () => {
      type InternalRoute = RouteInfo & { ngrokPid: number };
      const routes = [
        {
          hostname: "app0.localhost",
          port: 4000,
          registeredAt: 1_700_000_000_000,
          pid: 1234,
          cwd: "/Users/me/project",
          worktreeRoot: "/Users/me/project",
          branch: "feature/login",
          ngrokPid: 4321,
        },
      ] as InternalRoute[];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT, tld: "test" })
      );
      await listen(server);

      const res = await request(server, { host: "portless.test", accept: "application/json" });
      expect(res.status).toBe(200);
      const parsed = JSON.parse(res.body) as { routes: RouteInfo[] };
      expect(parsed.routes).toEqual([
        { hostname: "app0.localhost", port: 4000, registeredAt: 1_700_000_000_000, pid: 1234 },
      ]);
      expect(res.body).not.toContain("/Users/me/project");
      expect(res.body).not.toContain("feature/login");
      expect(parsed.routes[0]).not.toHaveProperty("cwd");
      expect(parsed.routes[0]).not.toHaveProperty("worktreeRoot");
      expect(parsed.routes[0]).not.toHaveProperty("branch");
      expect(parsed.routes[0]).not.toHaveProperty("ngrokPid");
    });

    it("dials the route's loopback bind address and falls back to 502 without it", async (ctx) => {
      const backend = trackServer(
        http.createServer((_req, res) => res.end("backend on 127.0.0.2"))
      );
      const bound = await new Promise<boolean>((resolve) => {
        backend.once("error", () => resolve(false));
        backend.listen(0, "127.0.0.2", () => resolve(true));
      });
      // macOS runs without the 127.0.0.0/8 aliases configured until added.
      if (!bound) ctx.skip();
      const addr = backend.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [
        { hostname: "extra.localhost", port: addr.port, bindHost: "127.0.0.2" },
      ];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "extra.localhost" });
      expect(res.status).toBe(200);
      expect(res.body).toBe("backend on 127.0.0.2");

      // Without the address a fresh proxy dials 127.0.0.1, where nothing answers.
      const fallbackRoutes: RouteInfo[] = [{ hostname: "extra.localhost", port: addr.port }];
      const fallback = trackServer(
        createProxyServer({ getRoutes: () => fallbackRoutes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(fallback);
      const failed = await request(fallback, { host: "extra.localhost" });
      expect(failed.status).toBe(502);
    });

    it("keeps two backends that share a port on different loopback addresses apart", async (ctx) => {
      const first = trackServer(http.createServer((_req, res) => res.end("first")));
      await listen(first);
      const addr = first.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");

      // The same port number on another loopback address is a separate backend.
      const second = trackServer(http.createServer((_req, res) => res.end("second")));
      const bound = await new Promise<boolean>((resolve) => {
        second.once("error", () => resolve(false));
        second.listen(addr.port, "127.0.0.2", () => resolve(true));
      });
      if (!bound) ctx.skip();

      const routes: RouteInfo[] = [
        { hostname: "first.localhost", port: addr.port, bindHost: "127.0.0.1" },
        { hostname: "second.localhost", port: addr.port, bindHost: "127.0.0.2" },
      ];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      // Sequential requests would reuse the first backend's idle keep-alive
      // socket for the second route without a per-address socket key.
      for (const expected of ["first", "second", "first", "second"]) {
        const host = expected === "first" ? "first.localhost" : "second.localhost";
        const res = await request(server, { host });
        expect(res.status, host).toBe(200);
        expect(res.body, host).toBe(expected);
      }
    });

    it("prefers an explicit portless.localhost route over the dashboard", async () => {
      const backend = trackServer(http.createServer((_req, res) => res.end("backend")));
      await listen(backend);
      const addr = backend.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");
      const routes: RouteInfo[] = [{ hostname: "portless.localhost", port: addr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "portless.localhost" });
      expect(res.status).toBe(200);
      expect(res.body).toBe("backend");
    });

    it("passes structured contexts to the custom renderer for 404 and dashboard pages", async () => {
      const routes = makeRoutes(1);
      const renderPage = vi.fn(() => "<html>custom page</html>");
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT, renderPage })
      );
      await listen(server);

      const missing = await request(server, { host: "missing.localhost", path: "/callback?x=1" });
      expect(missing.status).toBe(404);
      expect(missing.body).toBe("<html>custom page</html>");
      expect(renderPage).toHaveBeenNthCalledWith(1, {
        status: 404,
        host: "missing.localhost",
        path: "/callback?x=1",
        routes,
        proxyPort: TEST_PROXY_PORT,
        tls: false,
        tlds: ["localhost"],
        message: "No app registered for missing.localhost",
      });

      const dashboard = await request(server, { host: "portless.localhost", path: "/dashboard" });
      expect(dashboard.status).toBe(200);
      expect(dashboard.body).toBe("<html>custom page</html>");
      expect(renderPage).toHaveBeenNthCalledWith(2, {
        status: 200,
        host: "portless.localhost",
        path: "/dashboard",
        routes,
        proxyPort: TEST_PROXY_PORT,
        tls: false,
        tlds: ["localhost"],
      });
    });

    it.each([null, undefined])(
      "uses the built-in page when the renderer returns %s",
      async (value) => {
        const renderPage = vi.fn(() => value);
        const server = trackServer(
          createProxyServer({ getRoutes: () => [], proxyPort: TEST_PROXY_PORT, renderPage })
        );
        await listen(server);

        const res = await request(server, { host: "missing.localhost" });
        expect(res.status).toBe(404);
        expect(res.body).toContain("Not Found");
        expect(renderPage).toHaveBeenCalledOnce();
      }
    );

    it("logs a renderer error and falls back to the built-in page", async () => {
      const routes: RouteInfo[] = [{ hostname: "app.localhost", port: 4001 }];
      const onError = vi.fn();
      const server = trackServer(
        createProxyServer({
          getRoutes: () => routes,
          proxyPort: TEST_PROXY_PORT,
          onError,
          renderPage: (ctx) => {
            (ctx.routes as RouteInfo[]).pop();
            (ctx.tlds as string[]).push("mutated");
            throw new Error("renderer failed");
          },
        })
      );
      await listen(server);

      const res = await request(server, { host: "portless.localhost" });
      expect(res.status).toBe(200);
      expect(res.body).toContain("app.localhost");
      expect(res.body).not.toContain("mutated");
      expect(routes).toHaveLength(1);
      expect(onError).toHaveBeenCalledWith(expect.stringContaining("renderer failed"));
    });

    it("passes connection errors and loop hops to the custom renderer", async () => {
      const closedServer = http.createServer();
      await listen(closedServer);
      const closedAddr = closedServer.address();
      if (!closedAddr || typeof closedAddr === "string") throw new Error("no addr");
      const deadPort = closedAddr.port;
      await new Promise<void>((resolve) => closedServer.close(() => resolve()));

      const routes: RouteInfo[] = [{ hostname: "dead.localhost", port: deadPort }];
      const renderPage = vi.fn(() => "custom error");
      const server = trackServer(
        createProxyServer({
          getRoutes: () => routes,
          proxyPort: TEST_PROXY_PORT,
          onError: () => {},
          renderPage,
        })
      );
      await listen(server);

      const badGateway = await request(server, { host: "dead.localhost" });
      expect(badGateway.status).toBe(502);
      expect(badGateway.body).toBe("custom error");
      expect(renderPage).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: 502, code: "ECONNREFUSED" })
      );

      const loop = await request(server, {
        host: "dead.localhost",
        headers: { "x-portless-hops": "5" },
      });
      expect(loop.status).toBe(508);
      expect(loop.body).toBe("custom error");
      expect(renderPage).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: 508, hops: 5 })
      );
    });

    it("preserves bracketed IPv6 hosts and strips trailing dots in 404 suggestions", async () => {
      const renderPage = vi.fn(() => null);
      const server = trackServer(
        createProxyServer({ getRoutes: () => [], proxyPort: TEST_PROXY_PORT, renderPage })
      );
      await listen(server);

      const ipv6 = await request(server, { host: "[::1]:1355" });
      expect(ipv6.status).toBe(404);
      expect(ipv6.body).toContain("<strong>[::1]</strong>");
      expect(renderPage).toHaveBeenLastCalledWith(expect.objectContaining({ host: "[::1]" }));

      const dotted = await request(server, { host: "myapp.localhost." });
      expect(dotted.status).toBe(404);
      expect(dotted.body).toContain("portless myapp your-command");
    });

    it("does not invoke the renderer for JSON error and dashboard responses", async () => {
      const renderPage = vi.fn(() => "custom page");
      const server = trackServer(
        createProxyServer({ getRoutes: () => [], proxyPort: TEST_PROXY_PORT, renderPage })
      );
      await listen(server);

      const missing = await request(server, {
        host: "missing.localhost",
        accept: "application/json",
      });
      const dashboard = await request(server, {
        host: "portless.localhost",
        accept: "application/json",
      });
      expect(missing.status).toBe(404);
      expect(dashboard.status).toBe(200);
      expect(missing.headers["content-type"]).toContain("application/json");
      expect(dashboard.headers["content-type"]).toContain("application/json");
      expect(renderPage).not.toHaveBeenCalled();
    });

    it("renders the filter controls and script only above 5 routes", async () => {
      const five = trackServer(
        createProxyServer({ getRoutes: () => makeRoutes(5), proxyPort: TEST_PROXY_PORT })
      );
      await listen(five);
      const fiveRes = await request(five, { host: "other.localhost" });
      expect(fiveRes.body).not.toContain('type="search"');
      expect(fiveRes.body).not.toContain("<script>");

      const six = trackServer(
        createProxyServer({ getRoutes: () => makeRoutes(6), proxyPort: TEST_PROXY_PORT })
      );
      await listen(six);
      const sixRes = await request(six, { host: "other.localhost" });
      expect(sixRes.body).toContain('type="search"');
      expect(sixRes.body).toContain("<script>");
    });

    it("renders the filter controls and no-match message hidden for a long list", async () => {
      const server = trackServer(
        createProxyServer({ getRoutes: () => makeRoutes(20), proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "other.localhost" });
      expect(res.body).toMatch(/<div class="filter" hidden>/);
      expect(res.body).toMatch(/<p class="empty" role="status" hidden>/);
      const input = res.body.match(/<input[^>]*>/)![0];
      expect(input).toContain('type="search"');
      expect(input).toContain('autocomplete="off"');
      expect(input).toContain("aria-label=");
      expect(res.body).not.toContain("<form");
    });

    it("renders a newest-first toggle in the hidden controls row, rows in registration order", async () => {
      const server = trackServer(
        createProxyServer({ getRoutes: () => makeRoutes(20), proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "other.localhost" });
      const controls = res.body.match(/<div class="filter" hidden>.*?<\/div>/)![0];
      expect(controls).toContain(
        '<button type="button" aria-pressed="false">Newest first</button>'
      );
      const names = [...res.body.matchAll(/app(\d+)\.localhost<\/span>/g)].map((m) => Number(m[1]));
      expect(names).toEqual(Array.from({ length: 20 }, (_, i) => i));
    });

    it("proxies request to matching route", async () => {
      const backend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("hello from backend");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "myapp.localhost" });
      expect(res.status).toBe(200);
      expect(res.body).toBe("hello from backend");
    });

    it("proxies to a backend listening on IPv6 loopback only (issue #320)", async (ctx) => {
      const backend = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("hello from ipv6 backend");
      });
      const ipv6Available = await new Promise<boolean>((resolve) => {
        backend.once("error", () => resolve(false));
        backend.listen(0, "::1", () => resolve(true));
      });
      if (!ipv6Available) return ctx.skip();
      trackServer(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "myapp.localhost" });
      expect(res.status).toBe(200);
      expect(res.body).toBe("hello from ipv6 backend");
    });

    it("routes a wildcard subdomain to the most specific parent in any order (issue #380)", async () => {
      const backends = await Promise.all(
        ["parent", "child"].map(async (name) => {
          const backend = trackServer(http.createServer((_req, res) => res.end(name)));
          await listen(backend);
          const addr = backend.address();
          if (!addr || typeof addr === "string") throw new Error("no addr");
          return addr.port;
        })
      );
      const parent = { hostname: "acme.localhost", port: backends[0] };
      const child = { hostname: "api.acme.localhost", port: backends[1] };

      for (const routes of [
        [parent, child],
        [child, parent],
      ]) {
        const server = trackServer(
          createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT, strict: false })
        );
        await listen(server);
        expect((await request(server, { host: "admin.api.acme.localhost" })).body).toBe("child");
        expect((await request(server, { host: "tenant.acme.localhost" })).body).toBe("parent");
        expect((await request(server, { host: "api.acme.localhost" })).body).toBe("child");
      }
    });

    it("does not forward client hop-by-hop headers to the backend (issue #434)", async () => {
      let received: http.IncomingHttpHeaders = {};
      const backend = trackServer(
        http.createServer((req, res) => {
          received = req.headers;
          res.end("ok");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, {
        host: "myapp.localhost",
        headers: {
          connection: "close, X-Client-Hop, X-Portless-Hops, Content-Length",
          "keep-alive": "timeout=5",
          "proxy-connection": "keep-alive",
          upgrade: "h2c",
          "x-client-hop": "secret",
          "content-length": "0",
        },
      });
      expect(res.status).toBe(200);
      // the pooled upstream agent sets its own keep-alive, a forwarded client
      // value would show up as close
      expect(received.connection).toBe("keep-alive");
      expect(received["keep-alive"]).toBeUndefined();
      expect(received["proxy-connection"]).toBeUndefined();
      expect(received.upgrade).toBeUndefined();
      expect(received["x-client-hop"]).toBeUndefined();
      expect(received["x-portless-hops"]).toBe("1");
      expect(received["content-length"]).toBe("0");
    });

    it("strips hop-by-hop headers and Connection-listed tokens from plain HTTP responses while preserving transfer-encoding (issue #482)", async () => {
      const backend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, {
            "Content-Type": "text/plain",
            Connection: "close, X-Backend-Hop",
            "X-Backend-Hop": "leak",
            "Keep-Alive": "timeout=99",
            "Proxy-Connection": "keep-alive",
            Upgrade: "h2c",
            "X-Custom": "preserved",
          });
          res.write("chunk1");
          res.end("chunk2");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "myapp.localhost" });
      expect(res.status).toBe(200);
      expect(res.headers.connection).toBe("keep-alive");
      expect(res.headers["keep-alive"]).not.toBe("timeout=99");
      expect(res.headers["proxy-connection"]).toBeUndefined();
      expect(res.headers.upgrade).toBeUndefined();
      expect(res.headers["x-backend-hop"]).toBeUndefined();
      expect(res.headers["transfer-encoding"]).toBe("chunked");
      expect(res.headers["x-custom"]).toBe("preserved");
      expect(res.body).toBe("chunk1chunk2");
    });

    it("strips transfer-encoding and trailer and omits chunk framing for HTTP/1.0 clients", async () => {
      const backend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain", Trailer: "X-Checksum" });
          res.write("chunk1");
          res.write("chunk2");
          res.addTrailers({ "X-Checksum": "abc" });
          res.end();
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");

      const raw = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(addr.port, "127.0.0.1", () => {
          socket.write("GET / HTTP/1.0\r\nHost: myapp.localhost\r\n\r\n");
        });
        let data = "";
        socket.on("data", (chunk) => {
          data += chunk.toString("utf8");
        });
        socket.on("end", () => resolve(data));
        socket.on("error", reject);
      });

      const [head, body] = raw.split("\r\n\r\n");
      expect(head.toLowerCase()).not.toContain("transfer-encoding:");
      expect(head.toLowerCase()).not.toContain("trailer:");
      expect(body).toBe("chunk1chunk2");

      const followUp = await request(server, { host: "myapp.localhost" });
      expect(followUp.status).toBe(200);
    });

    it("strips client Trailer headers on non-chunked requests without throwing", async () => {
      let received: http.IncomingHttpHeaders = {};
      const backend = trackServer(
        http.createServer((req, res) => {
          received = req.headers;
          res.end("ok");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");

      const raw = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(addr.port, "127.0.0.1", () => {
          socket.write(
            "GET / HTTP/1.1\r\nHost: myapp.localhost\r\nTrailer: X-Client-Trailer\r\nConnection: close\r\n\r\n"
          );
        });
        let data = "";
        socket.on("data", (chunk) => {
          data += chunk.toString("utf8");
        });
        socket.on("end", () => resolve(data));
        socket.on("error", reject);
      });

      expect(raw).toContain("HTTP/1.1 200 OK");
      expect(received.trailer).toBeUndefined();
    });

    it("reuses the client connection on plain HTTP responses when the backend sends Connection: close (issue #482)", async () => {
      const backend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { Connection: "close" });
          res.end("ok");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      let clientConnections = 0;
      server.on("connection", () => {
        clientConnections += 1;
      });

      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");
      const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
      try {
        for (let i = 0; i < 2; i++) {
          const status = await new Promise<number | undefined>((resolve, reject) => {
            const req = http.request(
              {
                hostname: "127.0.0.1",
                port: addr.port,
                path: "/",
                method: "GET",
                headers: { host: "myapp.localhost", accept: "text/html" },
                agent,
              },
              (res) => {
                res.resume();
                res.on("end", () => resolve(res.statusCode));
              }
            );
            req.on("error", reject);
            req.end();
          });
          expect(status).toBe(200);
        }
      } finally {
        agent.destroy();
      }
      expect(clientConnections).toBe(1);
    });

    it("survives a backend resetting a kept-alive connection (issue #434)", async () => {
      const sockets = new Set<net.Socket>();
      const backend = trackServer(
        http.createServer((_req, res) => {
          res.end("ok");
        })
      );
      backend.on("connection", (socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
      });
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const uncaught: Error[] = [];
      const onUncaught = (err: Error) => uncaught.push(err);
      process.prependListener("uncaughtException", onUncaught);
      try {
        const first = await request(server, {
          host: "myapp.localhost",
          headers: { connection: "keep-alive" },
        });
        expect(first.status).toBe(200);
        for (const socket of sockets) socket.resetAndDestroy();
        await new Promise((resolve) => setTimeout(resolve, 100));

        const second = await request(server, { host: "myapp.localhost" });
        expect(second.status).toBe(200);
        expect(uncaught).toEqual([]);
      } finally {
        process.removeListener("uncaughtException", onUncaught);
      }
    });

    it("forwards a chunked DELETE body intact", async () => {
      let body = "";
      const backend = trackServer(
        http.createServer((req, res) => {
          req.on("data", (chunk) => (body += chunk));
          req.on("end", () => res.end("ok"));
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");

      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: addr.port,
            method: "DELETE",
            headers: { host: "myapp.localhost", "transfer-encoding": "chunked" },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode!));
          }
        );
        req.on("error", reject);
        req.write("part-one,");
        req.end("part-two");
      });
      expect(status).toBe(200);
      expect(body).toBe("part-one,part-two");
    });

    it("routes wildcard subdomain to matching parent route when strict is false", async () => {
      const backend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("wildcard hit");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({
          getRoutes: () => routes,
          proxyPort: TEST_PROXY_PORT,
          strict: false,
        })
      );
      await listen(server);

      const res = await request(server, { host: "tenant.myapp.localhost" });
      expect(res.status).toBe(200);
      expect(res.body).toBe("wildcard hit");
    });

    it("prefers exact match over wildcard subdomain match", async () => {
      const exactBackend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("exact");
        })
      );
      await listen(exactBackend);
      const exactAddr = exactBackend.address();
      if (!exactAddr || typeof exactAddr === "string") throw new Error("no addr");

      const wildcardBackend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("wildcard");
        })
      );
      await listen(wildcardBackend);
      const wildcardAddr = wildcardBackend.address();
      if (!wildcardAddr || typeof wildcardAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [
        { hostname: "tenant.myapp.localhost", port: exactAddr.port },
        { hostname: "myapp.localhost", port: wildcardAddr.port },
      ];
      const server = trackServer(
        createProxyServer({
          getRoutes: () => routes,
          proxyPort: TEST_PROXY_PORT,
          strict: false,
        })
      );
      await listen(server);

      const res = await request(server, { host: "tenant.myapp.localhost" });
      expect(res.status).toBe(200);
      expect(res.body).toBe("exact");
    });

    it("returns 404 when subdomain does not match any route", async () => {
      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: 4001 }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "other.localhost" });
      expect(res.status).toBe(404);
    });

    it("strips port from Host header for matching", async () => {
      const backend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("matched");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "myapp.localhost:80" });
      expect(res.status).toBe(200);
      expect(res.body).toBe("matched");
    });

    it("routes requests addressed to a route's tailscale hostname (issue #297)", async () => {
      const backend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("funnel hit");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [
        {
          hostname: "myapp.localhost",
          port: backendAddr.port,
          tailscaleUrl: "https://my-device.tail1234.ts.net",
        },
      ];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "my-device.tail1234.ts.net" });
      expect(res.status).toBe(200);
      expect(res.body).toBe("funnel hit");
    });

    it("routes tailscale hostname even when the local hostname is worktree-prefixed (issue #343)", async () => {
      const backend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("worktree funnel hit");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [
        {
          hostname: "myfeature.myapp.localhost",
          port: backendAddr.port,
          tailscaleUrl: "https://my-device.tail1234.ts.net",
        },
      ];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT, strict: true })
      );
      await listen(server);

      const res = await request(server, { host: "my-device.tail1234.ts.net" });
      expect(res.status).toBe(200);
      expect(res.body).toBe("worktree funnel hit");
    });

    it("does not match tailscale hostname against unrelated hosts", async () => {
      const routes: RouteInfo[] = [
        {
          hostname: "myapp.localhost",
          port: 4001,
          tailscaleUrl: "https://my-device.tail1234.ts.net",
        },
      ];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "other-device.tail1234.ts.net" });
      expect(res.status).toBe(421);
      expect(res.body).not.toContain("my-device");
    });

    it("matches the tailscale route registered for the request port", async () => {
      const backendA = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("app on :443");
        })
      );
      const backendB = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("app on :8443");
        })
      );
      await listen(backendA);
      await listen(backendB);
      const addrA = backendA.address();
      const addrB = backendB.address();
      if (!addrA || typeof addrA === "string") throw new Error("no addr");
      if (!addrB || typeof addrB === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [
        {
          hostname: "app-a.localhost",
          port: addrA.port,
          tailscaleUrl: "https://my-device.tail1234.ts.net",
        },
        {
          hostname: "app-b.localhost",
          port: addrB.port,
          tailscaleUrl: "https://my-device.tail1234.ts.net:8443",
        },
      ];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const resB = await request(server, { host: "my-device.tail1234.ts.net:8443" });
      expect(resB.status).toBe(200);
      expect(resB.body).toBe("app on :8443");

      const resA = await request(server, { host: "my-device.tail1234.ts.net" });
      expect(resA.status).toBe(200);
      expect(resA.body).toBe("app on :443");
    });

    it("matches a tailscale route by hostname when the request port differs", async () => {
      const backend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("only app");
        })
      );
      await listen(backend);
      const addr = backend.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [
        {
          hostname: "myapp.localhost",
          port: addr.port,
          tailscaleUrl: "https://my-device.tail1234.ts.net:8443",
        },
      ];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "my-device.tail1234.ts.net" });
      expect(res.status).toBe(200);
      expect(res.body).toBe("only app");
    });

    it("routes an explicit :443 tailscale Host to the default-port app when another route shares the hostname (review: ctate)", async () => {
      const backendDefault = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("app on :443");
        })
      );
      const backendAlt = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("app on :8443");
        })
      );
      await listen(backendDefault);
      await listen(backendAlt);
      const addrDefault = backendDefault.address();
      const addrAlt = backendAlt.address();
      if (!addrDefault || typeof addrDefault === "string") throw new Error("no addr");
      if (!addrAlt || typeof addrAlt === "string") throw new Error("no addr");

      // The alternate-port route is listed first so a port-insensitive fallback
      // would resolve the explicit :443 request to the wrong app.
      const routes: RouteInfo[] = [
        {
          hostname: "app-b.localhost",
          port: addrAlt.port,
          tailscaleUrl: "https://my-device.tail1234.ts.net:8443",
        },
        {
          hostname: "app-a.localhost",
          port: addrDefault.port,
          tailscaleUrl: "https://my-device.tail1234.ts.net",
        },
      ];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "my-device.tail1234.ts.net:443" });
      expect(res.status).toBe(200);
      expect(res.body).toBe("app on :443");
    });

    it("matches a tailscale hostname case-insensitively (review: ctate)", async () => {
      const backend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("mixed case funnel hit");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [
        {
          hostname: "myapp.localhost",
          port: backendAddr.port,
          tailscaleUrl: "https://my-device.tail1234.ts.net",
        },
      ];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "My-Device.Tail1234.TS.net" });
      expect(res.status).toBe(200);
      expect(res.body).toBe("mixed case funnel hit");
    });

    it("routes IPv4, IPv6 and exact Tailscale authorities", async () => {
      const fallback = trackServer(http.createServer((_req, res) => res.end("fallback")));
      const exact = trackServer(http.createServer((_req, res) => res.end("exact")));
      await listen(fallback);
      await listen(exact);
      const fallbackAddr = fallback.address();
      const exactAddr = exact.address();
      if (!fallbackAddr || typeof fallbackAddr === "string") throw new Error("no addr");
      if (!exactAddr || typeof exactAddr === "string") throw new Error("no addr");
      const routes: RouteInfo[] = [
        {
          hostname: "fallback.localhost",
          port: fallbackAddr.port,
          tailscaleUrl: "https://device.ts.net",
        },
        {
          hostname: "exact.localhost",
          port: exactAddr.port,
          tailscaleUrl: "https://device.ts.net:80",
        },
        { hostname: "ipv4.localhost", port: exactAddr.port, tailscaleUrl: "http://100.64.0.10" },
        {
          hostname: "ipv6.localhost",
          port: exactAddr.port,
          tailscaleUrl: "http://[fd7a:115c:a1e0::1]:8080",
        },
      ];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);
      for (const host of ["100.64.0.10:80", "[fd7a:115c:a1e0::1]:8080", "device.ts.net:80"]) {
        const res = await request(server, { host });
        expect(res.status).toBe(200);
        expect(res.body).toBe("exact");
      }
    });

    it("returns 404 for unregistered subdomain prefix by default", async () => {
      const backend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("should not reach");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "unknown.myapp.localhost" });
      expect(res.status).toBe(404);
      expect(res.body).toContain("Not Found");
    });

    it("still routes exact matches by default", async () => {
      const backend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("exact match");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "myapp.localhost" });
      expect(res.status).toBe(200);
      expect(res.body).toBe("exact match");
    });

    it("routes registered subdomain prefix but not unregistered ones", async () => {
      const parentBackend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("parent");
        })
      );
      await listen(parentBackend);
      const parentAddr = parentBackend.address();
      if (!parentAddr || typeof parentAddr === "string") throw new Error("no addr");

      const childBackend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("child");
        })
      );
      await listen(childBackend);
      const childAddr = childBackend.address();
      if (!childAddr || typeof childAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [
        { hostname: "myapp.localhost", port: parentAddr.port },
        { hostname: "feat.myapp.localhost", port: childAddr.port },
      ];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      // Registered prefix routes to its own backend
      const childRes = await request(server, { host: "feat.myapp.localhost" });
      expect(childRes.status).toBe(200);
      expect(childRes.body).toBe("child");

      // Unregistered prefix returns 404
      const unknownRes = await request(server, { host: "other.myapp.localhost" });
      expect(unknownRes.status).toBe(404);

      // Parent still works
      const parentRes = await request(server, { host: "myapp.localhost" });
      expect(parentRes.status).toBe(200);
      expect(parentRes.body).toBe("parent");
    });
  });

  describe("missing Host header", () => {
    it("returns 400 when Host header is missing", async () => {
      const routes: RouteInfo[] = [];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");

      // Use raw TCP to send HTTP request without a Host header
      const response = await new Promise<string>((resolve, reject) => {
        const socket = net.createConnection(addr.port, "127.0.0.1", () => {
          socket.write("GET / HTTP/1.0\r\n\r\n");
        });
        let data = "";
        socket.on("data", (chunk) => (data += chunk));
        socket.on("end", () => resolve(data));
        socket.on("error", reject);
      });

      expect(response).toContain("400");
      expect(response).toContain("Missing Host header");
    });
  });

  describe("lazy routes", () => {
    /** A loopback port nothing listens on now, which a lazy app can bind later. */
    async function reservedPort(): Promise<number> {
      const probe = net.createServer();
      await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
      const addr = probe.address() as net.AddressInfo;
      await new Promise<void>((resolve) => probe.close(() => resolve()));
      return addr.port;
    }

    async function waitFor(check: () => boolean): Promise<void> {
      const deadline = Date.now() + 2_000;
      while (!check()) {
        if (Date.now() > deadline) throw new Error("Timed out waiting for the lazy start");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }

    it("returns a waiting 503 and starts the app on its first request", async () => {
      const port = await reservedPort();
      const starter = await createLazyStarter();
      let starts = 0;
      starter.arm(() => {
        starts++;
      });
      try {
        const errors: string[] = [];
        const routes: RouteInfo[] = [
          {
            hostname: "lazy.localhost",
            port,
            lazy: { controlPort: starter.controlPort, token: starter.token },
          },
        ];
        const server = trackServer(
          createProxyServer({
            getRoutes: () => routes,
            proxyPort: TEST_PROXY_PORT,
            onError: (msg) => errors.push(msg),
          })
        );
        await listen(server);

        const waitingJson = await request(server, {
          host: "lazy.localhost",
          accept: "application/json",
        });
        expect(waitingJson.status).toBe(503);
        expect(waitingJson.headers["retry-after"]).toBe("1");
        expect(JSON.parse(waitingJson.body)).toMatchObject({
          error: "starting",
          upstream: "lazy.localhost",
          message: "The app is starting on its first request. Retry in a moment.",
        });
        await waitFor(() => starts === 1);

        const waitingHtml = await request(server, { host: "lazy.localhost" });
        expect(waitingHtml.status).toBe(503);
        expect(waitingHtml.headers["retry-after"]).toBe("1");
        expect(waitingHtml.body).toContain("503 - Service Unavailable");
        expect(waitingHtml.body).toContain("The app is starting on its first request.");
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(starts).toBe(1);
        expect(errors).toEqual([]);

        // The run retires the wake endpoint when it hands the port to the
        // command, and drops the marker once the command is confirmed on the
        // port; only then does the proxy forward.
        routes[0] = { ...routes[0]!, lazy: {} };
        const app = trackServer(http.createServer((_req, res) => res.end("app")));
        await new Promise<void>((resolve) => app.listen(port, "127.0.0.1", resolve));
        const booting = await request(server, { host: "lazy.localhost" });
        expect(booting.status).toBe(503);
        routes[0] = { hostname: "lazy.localhost", port };
        const proxied = await request(server, { host: "lazy.localhost" });
        expect(proxied.status).toBe(200);
        expect(proxied.body).toBe("app");
        expect(starts).toBe(1);
      } finally {
        starter.close();
      }
    });

    it("never forwards an idle lazy route to another listener on its port", async () => {
      const port = await reservedPort();
      let otherHits = 0;
      const otherListener = trackServer(
        http.createServer((_req, res) => {
          otherHits++;
          res.end("other app");
        })
      );
      otherListener.on("upgrade", (_req, socket) => {
        otherHits++;
        socket.destroy();
      });
      await new Promise<void>((resolve) => otherListener.listen(port, "127.0.0.1", resolve));

      const starter = await createLazyStarter();
      let starts = 0;
      starter.arm(() => {
        starts++;
      });
      try {
        const server = trackServer(
          createProxyServer({
            getRoutes: () => [
              {
                hostname: "idle.lazy.localhost",
                port,
                lazy: { controlPort: starter.controlPort, token: starter.token },
              },
            ],
            proxyPort: TEST_PROXY_PORT,
            onError: () => {},
          })
        );
        await listen(server);

        const res = await request(server, {
          host: "idle.lazy.localhost",
          method: "POST",
          accept: "application/json",
        });
        expect(res.status).toBe(503);
        expect(res.headers["retry-after"]).toBe("1");
        expect(JSON.parse(res.body)).toMatchObject({ error: "starting" });
        expect(res.body).not.toContain("other app");

        const addr = server.address() as net.AddressInfo;
        const upgrade = await new Promise<string>((resolve) => {
          let data = "";
          const socket = net.connect(addr.port, "127.0.0.1", () => {
            socket.write(
              "GET / HTTP/1.1\r\nHost: idle.lazy.localhost\r\nConnection: Upgrade\r\n" +
                "Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\n" +
                "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
            );
          });
          socket.on("data", (chunk: Buffer) => {
            data += chunk.toString("utf8");
          });
          socket.on("error", () => resolve(data));
          socket.on("close", () => resolve(data));
        });
        expect(upgrade.startsWith("HTTP/1.1 503 Service Unavailable\r\n")).toBe(true);

        await waitFor(() => starts === 1);
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(otherHits).toBe(0);
      } finally {
        starter.close();
      }
    });

    it("only forwards a booting route once the run confirms the started app", async () => {
      const port = await reservedPort();
      // A listener the run has not confirmed as the started command holds the
      // port while the route boots.
      let otherHits = 0;
      const otherListener = trackServer(
        http.createServer((_req, res) => {
          otherHits++;
          res.end("other app");
        })
      );
      otherListener.on("upgrade", (_req, socket) => {
        otherHits++;
        socket.destroy();
      });
      await new Promise<void>((resolve) => otherListener.listen(port, "127.0.0.1", resolve));
      const server = trackServer(
        createProxyServer({
          getRoutes: () => [{ hostname: "boot.localhost", port, lazy: {} }],
          proxyPort: TEST_PROXY_PORT,
          onError: () => {},
        })
      );
      await listen(server);

      const waiting = await request(server, { host: "boot.localhost" });
      expect(waiting.status).toBe(503);
      expect(waiting.headers["retry-after"]).toBe("1");
      expect(waiting.body).toContain("The app is starting on its first request.");
      expect(waiting.body).not.toContain("other app");

      const addr = server.address() as net.AddressInfo;
      const upgrade = await new Promise<string>((resolve) => {
        let data = "";
        const socket = net.connect(addr.port, "127.0.0.1", () => {
          socket.write(
            "GET / HTTP/1.1\r\nHost: boot.localhost\r\nConnection: Upgrade\r\n" +
              "Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\n" +
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
          );
        });
        socket.on("data", (chunk: Buffer) => {
          data += chunk.toString("utf8");
        });
        socket.on("error", () => resolve(data));
        socket.on("close", () => resolve(data));
      });
      expect(upgrade.startsWith("HTTP/1.1 503 Service Unavailable\r\n")).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(otherHits).toBe(0);
    });

    it("starts a lazy app for a WebSocket upgrade and answers a waiting 503", async () => {
      const port = await reservedPort();
      const starter = await createLazyStarter();
      let starts = 0;
      starter.arm(() => {
        starts++;
      });
      try {
        const errors: string[] = [];
        const server = trackServer(
          createProxyServer({
            getRoutes: () => [
              {
                hostname: "ws.lazy.localhost",
                port,
                lazy: { controlPort: starter.controlPort, token: starter.token },
              },
            ],
            proxyPort: TEST_PROXY_PORT,
            onError: (msg) => errors.push(msg),
          })
        );
        await listen(server);
        const addr = server.address() as net.AddressInfo;
        const response = await new Promise<string>((resolve) => {
          let data = "";
          const socket = net.connect(addr.port, "127.0.0.1", () => {
            socket.write(
              "GET / HTTP/1.1\r\nHost: ws.lazy.localhost\r\nConnection: Upgrade\r\n" +
                "Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\n" +
                "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
            );
          });
          socket.on("data", (chunk: Buffer) => {
            data += chunk.toString("utf8");
          });
          socket.on("error", () => resolve(data));
          socket.on("close", () => resolve(data));
        });
        expect(response.startsWith("HTTP/1.1 503 Service Unavailable\r\n")).toBe(true);
        expect(response).toMatch(/\r\nRetry-After: 1\r\n/i);
        expect(response).toContain("The app is starting on its first request.");
        await waitFor(() => starts === 1);
        expect(errors).toEqual([]);
      } finally {
        starter.close();
      }
    });

    it("keeps the 502 and error log for a non-lazy WebSocket upgrade to a closed port", async () => {
      const port = await reservedPort();
      const errors: string[] = [];
      const server = trackServer(
        createProxyServer({
          getRoutes: () => [{ hostname: "ws.plain.localhost", port }],
          proxyPort: TEST_PROXY_PORT,
          onError: (msg) => errors.push(msg),
        })
      );
      await listen(server);
      const addr = server.address() as net.AddressInfo;
      const response = await new Promise<string>((resolve) => {
        let data = "";
        const socket = net.connect(addr.port, "127.0.0.1", () => {
          socket.write(
            "GET / HTTP/1.1\r\nHost: ws.plain.localhost\r\nConnection: Upgrade\r\n" +
              "Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\n" +
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
          );
        });
        socket.on("data", (chunk: Buffer) => {
          data += chunk.toString("utf8");
        });
        socket.on("error", () => resolve(data));
        socket.on("close", () => resolve(data));
      });
      expect(response.startsWith("HTTP/1.1 502 Bad Gateway\r\n")).toBe(true);
      expect(response).not.toMatch(/Retry-After/i);
      expect(errors.some((msg) => msg.includes("WebSocket proxy error"))).toBe(true);
    });
    it("answers the lazy capability probe on loopback only", async () => {
      const server = trackServer(
        createProxyServer({ getRoutes: () => [], proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);
      const addr = server.address() as net.AddressInfo;

      const probe = await request(server, {
        host: `127.0.0.1:${addr.port}`,
        path: LAZY_CAPABILITY_PATH,
        method: "POST",
        accept: "application/json",
      });
      expect(probe.status).toBe(204);
      expect(probe.headers[LAZY_CAPABILITY_HEADER.toLowerCase()]).toBe("2");
      expect(probe.headers["cache-control"]).toBe("no-store");
    });

    it("refuses the lazy capability probe from a non-loopback peer", async (ctx) => {
      const lanIp = Object.values(os.networkInterfaces())
        .flat()
        .find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address;
      if (!lanIp) return ctx.skip();

      const server = trackServer(
        createProxyServer({ getRoutes: () => [], proxyPort: TEST_PROXY_PORT })
      );
      await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", () => resolve()));
      const addr = server.address() as net.AddressInfo;

      // A loopback Host reaches the capability handler, so the peer check is
      // what turns this request away.
      const remote = await new Promise<{ status: number; lazy: unknown; body: string }>(
        (resolve, reject) => {
          const req = http.request(
            {
              hostname: lanIp,
              port: addr.port,
              path: LAZY_CAPABILITY_PATH,
              method: "POST",
              headers: { host: `127.0.0.1:${addr.port}` },
            },
            (res) => {
              let body = "";
              res.setEncoding("utf8");
              res.on("data", (chunk: string) => (body += chunk));
              res.on("end", () =>
                resolve({
                  status: res.statusCode ?? 0,
                  lazy: res.headers[LAZY_CAPABILITY_HEADER.toLowerCase()],
                  body,
                })
              );
            }
          );
          req.on("error", reject);
          req.end();
        }
      );
      expect(remote.status).toBe(403);
      expect(remote.body).toBe("Forbidden");
      expect(remote.lazy).toBeUndefined();
    });
  });

  describe("error handling", () => {
    it("returns 502 when backend is not running", async () => {
      const errors: string[] = [];
      const routes: RouteInfo[] = [{ hostname: "dead.localhost", port: 59999 }];
      const server = trackServer(
        createProxyServer({
          getRoutes: () => routes,
          proxyPort: TEST_PROXY_PORT,
          onError: (msg) => errors.push(msg),
        })
      );
      await listen(server);

      const res = await request(server, { host: "dead.localhost" });
      expect(res.status).toBe(502);
      expect(res.body).toContain("Bad Gateway");
      expect(errors.length).toBeGreaterThan(0);
      expect(errors[0]).toContain("dead.localhost");
      expect(errors[0]).toContain("ECONNREFUSED");
      expect(errors[0]).toContain("127.0.0.1:59999");
      expect(errors[0]).toContain("::1:59999");
    });

    const errorScenarios = [
      {
        name: "404",
        status: 404,
        error: "not_found",
        host: "missing.localhost",
        routes: [] as RouteInfo[],
        headers: {} as http.OutgoingHttpHeaders,
        message: "No app registered for missing.localhost",
      },
      {
        name: "502",
        status: 502,
        error: "bad_gateway",
        host: "dead.localhost",
        routes: [{ hostname: "dead.localhost", port: 59999 }] as RouteInfo[],
        headers: {} as http.OutgoingHttpHeaders,
        message: "The target app is not responding. It may have crashed.",
      },
      {
        name: "508",
        status: 508,
        error: "loop_detected",
        host: "app.localhost",
        routes: [{ hostname: "app.localhost", port: 59999 }] as RouteInfo[],
        headers: { "x-portless-hops": "5" } as http.OutgoingHttpHeaders,
        message: "Request passed through portless 5 times",
      },
    ];

    it.each(errorScenarios)("returns a compact JSON $name error to JSON clients", async (s) => {
      const server = trackServer(
        createProxyServer({
          getRoutes: () => s.routes,
          proxyPort: TEST_PROXY_PORT,
          onError: () => {},
        })
      );
      await listen(server);

      const res = await request(server, {
        host: s.host,
        accept: "application/json",
        headers: s.headers,
      });
      expect(res.status).toBe(s.status);
      expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
      expect(res.headers.vary).toBe("Accept");
      expect(JSON.parse(res.body)).toEqual({
        error: s.error,
        upstream: s.host,
        message: s.message,
      });
    });

    it.each([["*/*"], [null]])("returns JSON when Accept is %s", async (accept) => {
      const server = trackServer(
        createProxyServer({ getRoutes: () => [], proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "missing.localhost", accept });
      expect(res.status).toBe(404);
      expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    });

    it("returns the HTML page to browsers", async () => {
      const server = trackServer(
        createProxyServer({ getRoutes: () => [], proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, {
        host: "missing.localhost",
        accept: "text/html,application/xhtml+xml,*/*;q=0.8",
      });
      expect(res.status).toBe(404);
      expect(res.headers["content-type"]).toBe("text/html");
      expect(res.headers.vary).toBe("Accept");
      expect(res.body).toContain("Not Found");
    });

    it("passes an upstream 5xx JSON response through unchanged for JSON clients", async () => {
      const upstreamBody = '{"error":"database unavailable","retry":true}';
      const backend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(503, { "Content-Type": "application/json", "X-Backend": "yes" });
          res.end(upstreamBody);
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "api.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "api.localhost", accept: "application/json" });
      expect(res.status).toBe(503);
      expect(res.headers["content-type"]).toBe("application/json");
      expect(res.headers["x-backend"]).toBe("yes");
      expect(res.headers.vary).toBeUndefined();
      expect(res.body).toBe(upstreamBody);
    });

    it("keeps reading the request body after a 502 so the connection can be reused", async () => {
      const routes: RouteInfo[] = [{ hostname: "dead.localhost", port: 59999 }];
      const server = trackServer(
        createProxyServer({
          getRoutes: () => routes,
          proxyPort: TEST_PROXY_PORT,
          onError: () => {},
        })
      );
      await listen(server);

      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");

      const bodySize = 1024 * 1024;
      const client = net.createConnection(addr.port, "127.0.0.1");
      const responses = await new Promise<number>((resolve, reject) => {
        let data = "";
        const count = () => (data.match(/HTTP\/1\.1 502/g) || []).length;
        const timer = setTimeout(() => resolve(count()), 2000);
        client.on("data", (chunk) => {
          data += chunk;
          if (count() === 2) {
            clearTimeout(timer);
            resolve(2);
          }
        });
        client.on("error", reject);
        client.write(
          `POST / HTTP/1.1\r\nHost: dead.localhost\r\nContent-Length: ${bodySize}\r\n\r\n`
        );
        client.write(Buffer.alloc(bodySize));
        client.write("GET / HTTP/1.1\r\nHost: dead.localhost\r\n\r\n");
      });
      client.destroy();
      expect(responses).toBe(2);
    });

    it("keeps reading the request body after an early response so the connection can be reused", async () => {
      const backend = trackServer(
        http.createServer((req, res) => {
          if (req.method === "POST") {
            res.writeHead(413, { "Content-Type": "text/plain" });
            res.end("too large");
            return;
          }
          res.end("ok");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "api.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const statuses: string[] = [];
      const client = net.createConnection((server.address() as net.AddressInfo).port, "127.0.0.1");
      const bodySize = 1024 * 1024;
      const firstChunk = 1024;
      const remaining = bodySize - firstChunk;
      const initial = Buffer.concat([
        Buffer.from(
          "POST /upload HTTP/1.1\r\nHost: api.localhost\r\nContent-Length: 1048576\r\n\r\n"
        ),
        Buffer.alloc(firstChunk),
      ]);

      try {
        await new Promise<void>((resolve, reject) => {
          let data = "";
          let sentFollowUp = false;
          const timer = setTimeout(
            () => reject(new Error("timed out waiting for reused connection")),
            2000
          );
          client.on("data", (chunk) => {
            data += chunk.toString("utf8");
            const matches = data.match(/HTTP\/1\.1 \d{3}/g) || [];
            if (!sentFollowUp && data.includes("too large")) {
              sentFollowUp = true;
              client.write(Buffer.alloc(remaining));
              client.write("GET / HTTP/1.1\r\nHost: api.localhost\r\n\r\n");
            }
            if (matches.length === 2) {
              clearTimeout(timer);
              statuses.push(...matches);
              resolve();
            }
          });
          client.once("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
          client.write(initial);
        });
      } finally {
        client.destroy();
      }
      expect(statuses).toEqual(["HTTP/1.1 413", "HTTP/1.1 200"]);
    });
  });

  describe("upstream connections", () => {
    it("serves an IPv6 backend while the IPv4 connection stays pending", async (ctx) => {
      const backend = http.createServer((_req, res) => res.end("ipv6"));
      const ipv6Available = await new Promise<boolean>((resolve) => {
        backend.once("error", () => resolve(false));
        backend.listen(0, "::1", () => resolve(true));
      });
      if (!ipv6Available) return ctx.skip();
      trackServer(backend);
      const backendPort = (backend.address() as net.AddressInfo).port;
      const server = trackServer(
        createProxyServer({
          getRoutes: () => [{ hostname: "myapp.localhost", port: backendPort }],
          proxyPort: TEST_PROXY_PORT,
        })
      );
      await listen(server);
      const connect = net.Socket.prototype.connect;
      const pending: net.Socket[] = [];
      const spy = vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (
        this: net.Socket,
        ...args: unknown[]
      ) {
        const options = (Array.isArray(args[0]) ? args[0][0] : args[0]) as
          | net.NetConnectOpts
          | undefined;
        if (
          options &&
          "port" in options &&
          options.port === backendPort &&
          (options.host === "127.0.0.1" || options.host === "localhost")
        ) {
          Reflect.set(this, "connecting", true);
          pending.push(this);
          return this;
        }
        return Reflect.apply(connect, this, args);
      });
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const res = await Promise.race([
          request(server, { host: "myapp.localhost" }),
          new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(() => reject(new Error("IPv4 blocked the IPv6 backend")), 1000);
          }),
        ]);
        expect(res.status).toBe(200);
        expect(res.body).toBe("ipv6");
        expect(pending).toHaveLength(1);
        expect(pending[0].destroyed).toBe(true);
      } finally {
        clearTimeout(timeout);
        for (const socket of pending) socket.destroy();
        spy.mockRestore();
      }
    });

    it("streams a POST after IPv6 refuses while IPv4 is still pending", async () => {
      const backend = trackServer(
        http.createServer((req, res) => {
          req.on("data", (chunk) => res.write(chunk));
          req.on("end", () => res.end());
        })
      );
      await listen(backend);
      const backendAddr = backend.address() as net.AddressInfo;
      const server = trackServer(
        createProxyServer({
          getRoutes: () => [{ hostname: "myapp.localhost", port: backendAddr.port }],
          proxyPort: TEST_PROXY_PORT,
        })
      );
      await listen(server);
      const connect = net.Socket.prototype.connect;
      let ipv4Pending = false;
      let releaseIpv4: (() => void) | undefined;
      let refusedWhilePending = false;
      const spy = vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (
        this: net.Socket,
        ...args: unknown[]
      ) {
        const options = (Array.isArray(args[0]) ? args[0][0] : args[0]) as
          | net.NetConnectOpts
          | undefined;
        if (options && "port" in options && options.port === backendAddr.port) {
          if (options.host === "127.0.0.1") {
            ipv4Pending = true;
            releaseIpv4 = () => {
              ipv4Pending = false;
              if (!this.destroyed) Reflect.apply(connect, this, args);
            };
            return this;
          }
          if (options.host === "::1") {
            this.once("error", () => {
              refusedWhilePending = ipv4Pending;
              setImmediate(() => releaseIpv4?.());
            });
          }
        }
        return Reflect.apply(connect, this, args);
      });
      let client: http.ClientRequest | undefined;
      try {
        const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
          client = http.request(
            {
              host: "127.0.0.1",
              port: (server.address() as net.AddressInfo).port,
              method: "POST",
              headers: { host: "myapp.localhost" },
              agent: false,
            },
            (res) => {
              let body = "";
              res.on("error", reject);
              res.once("data", () => client!.end("-last"));
              res.on("data", (chunk) => (body += chunk));
              res.on("end", () => resolve({ status: res.statusCode!, body }));
            }
          );
          client.on("error", reject);
          client.write("first");
        });
        expect(refusedWhilePending).toBe(true);
        expect(result).toEqual({ status: 200, body: "first-last" });
      } finally {
        client?.destroy();
        spy.mockRestore();
      }
    });

    it("reuses one upstream connection across requests (issue #370)", async () => {
      const connections = new Set<net.Socket>();
      const backend = trackServer(http.createServer((_req, res) => res.end("ok")));
      backend.on("connection", (socket) => connections.add(socket));
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      for (let i = 0; i < 5; i++) {
        expect((await request(server, { host: "myapp.localhost" })).status).toBe(200);
      }
      expect(connections.size).toBe(1);
    });

    it("finishes an in-flight response when the proxy closes", async () => {
      let finishResponse: (() => void) | undefined;
      const backend = trackServer(
        http.createServer((_req, res) => {
          finishResponse = () => res.end("last");
          res.write("first");
        })
      );
      await listen(backend);
      const backendPort = (backend.address() as net.AddressInfo).port;

      const server = trackServer(
        createProxyServer({
          getRoutes: () => [{ hostname: "myapp.localhost", port: backendPort }],
          proxyPort: TEST_PROXY_PORT,
        })
      );
      let client: http.ClientRequest | undefined;
      let closePromise: Promise<void> | undefined;

      try {
        await listen(server);
        const proxyPort = (server.address() as net.AddressInfo).port;

        let body = "";
        const response = new Promise<string>((resolve, reject) => {
          client = http.get(
            {
              host: "127.0.0.1",
              port: proxyPort,
              headers: { host: "myapp.localhost" },
              agent: false,
            },
            (res) => {
              res.once("data", () => {
                closePromise = new Promise<void>((resolve) => server.close(() => resolve()));
                finishResponse?.();
              });
              res.on("data", (chunk) => {
                body += chunk.toString();
              });
              res.on("end", () => resolve(body));
              res.on("error", reject);
            }
          );
          client.on("error", reject);
        });

        expect(await response).toBe("firstlast");
        await closePromise;
      } finally {
        finishResponse?.();
        client?.destroy();
        backend.closeAllConnections();
        (server as http.Server).closeAllConnections();
        await closePromise;
      }
    });

    it("keeps serving requests while many long-lived responses are open", async () => {
      // SSE and streaming responses hold their upstream socket for good, so a
      // cap on open sockets would leave every later request waiting forever
      const backend = trackServer(
        http.createServer((req, res) => {
          if (req.url === "/stream") {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write("data: hi\n\n");
            return;
          }
          res.end("ok");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);
      const proxyAddr = server.address();
      if (!proxyAddr || typeof proxyAddr === "string") throw new Error("no addr");

      const streams = await Promise.all(
        Array.from(
          { length: 80 },
          () =>
            new Promise<http.ClientRequest>((resolve, reject) => {
              const req = http.get(
                {
                  port: proxyAddr.port,
                  path: "/stream",
                  headers: { host: "myapp.localhost" },
                  agent: false,
                },
                (res) => res.once("data", () => resolve(req))
              );
              req.on("error", reject);
            })
        )
      );

      const res = await request(server, { host: "myapp.localhost" });
      expect(res.status).toBe(200);
      expect(res.body).toBe("ok");
      for (const stream of streams) stream.destroy();
    });

    it("replays a request when the backend resets a pooled connection", async () => {
      // answer the first request on a connection then reset the next one, which
      // is what an idle close looks like when it crosses our write
      const handled = new WeakMap<net.Socket, number>();
      let resets = 0;
      const backend = trackServer(
        http.createServer((req, res) => {
          const count = (handled.get(req.socket) ?? 0) + 1;
          handled.set(req.socket, count);
          if (count === 1) return res.end("ok");
          resets++;
          req.socket.resetAndDestroy();
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const errors: string[] = [];
      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({
          getRoutes: () => routes,
          proxyPort: TEST_PROXY_PORT,
          onError: (msg) => errors.push(msg),
        })
      );
      await listen(server);

      for (let i = 0; i < 4; i++) {
        const res = await request(server, { host: "myapp.localhost" });
        expect(res.status).toBe(200);
        expect(res.body).toBe("ok");
      }
      expect(resets).toBeGreaterThan(0);
      expect(errors).toEqual([]);
    });

    it("replays on a new connection when every pooled connection is stale", async () => {
      const handled = new WeakSet<net.Socket>();
      const warming: http.ServerResponse[] = [];
      let resets = 0;
      const backend = trackServer(
        http.createServer((req, res) => {
          if (handled.has(req.socket)) {
            resets++;
            req.socket.resetAndDestroy();
            return;
          }
          handled.add(req.socket);
          if (req.url !== "/warm") return res.end("ok");
          warming.push(res);
          if (warming.length === 2) for (const pending of warming) pending.end("ok");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const errors: string[] = [];
      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({
          getRoutes: () => routes,
          proxyPort: TEST_PROXY_PORT,
          onError: (msg) => errors.push(msg),
        })
      );
      await listen(server);

      await Promise.all([
        request(server, { host: "myapp.localhost", path: "/warm" }),
        request(server, { host: "myapp.localhost", path: "/warm" }),
      ]);
      const res = await request(server, { host: "myapp.localhost" });
      expect(res.status).toBe(200);
      expect(res.body).toBe("ok");
      expect(resets).toBe(1);
      expect(errors).toEqual([]);
    });

    it("closes a replayed long-lived response on plain HTTP proxy shutdown", async () => {
      const handled = new WeakSet<net.Socket>();
      let resets = 0;
      let streamSocket: net.Socket | undefined;
      const backend = trackServer(
        http.createServer((req, res) => {
          if (handled.has(req.socket)) {
            resets++;
            req.socket.resetAndDestroy();
            return;
          }
          handled.add(req.socket);
          if (req.url !== "/events") return res.end("ok");
          streamSocket = req.socket;
          res.writeHead(200, { "content-Type": "text/event-stream" });
          res.write("data: ready\n\n");
        })
      );
      await listen(backend);
      const server = trackServer(
        createProxyServer({
          getRoutes: () => [
            { hostname: "myapp.localhost", port: (backend.address() as net.AddressInfo).port },
          ],
          proxyPort: TEST_PROXY_PORT,
          loopbackOnly: false,
          onError: () => {},
        })
      );
      let events: http.ClientRequest | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await listen(server);
        await request(server, { host: "myapp.localhost", path: "/warm" });
        events = http.get({
          hostname: "127.0.0.1",
          port: (server.address() as net.AddressInfo).port,
          path: "/events",
          headers: { host: "myapp.localhost" },
          agent: false,
        });
        events.on("error", () => {});
        await new Promise<void>((resolve, reject) => {
          events!.once("response", (res) => {
            res.on("error", () => {});
            res.resume();
            resolve();
          });
          events!.once("error", reject);
        });
        expect(resets).toBe(1);
        expect(streamSocket?.destroyed).toBe(false);
        const streamClosed = new Promise<void>((resolve) => streamSocket!.once("close", resolve));
        const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
        await Promise.race([
          Promise.all([streamClosed, serverClosed]),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("Proxy shutdown timed out")), 2_000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
        events?.destroy();
        backend.closeAllConnections();
        (server as http.Server).closeAllConnections();
      }
    });
  });

  describe("X-Portless header", () => {
    it("includes X-Portless header on 404 responses", async () => {
      const routes: RouteInfo[] = [];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "unknown.localhost" });
      expect(res.headers[PORTLESS_HEADER.toLowerCase()]).toBe("1");
    });

    it("includes X-Portless header on 400 responses", async () => {
      const routes: RouteInfo[] = [];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "" });
      expect(res.headers[PORTLESS_HEADER.toLowerCase()]).toBe("1");
    });
  });

  describe("proxy loop detection", () => {
    it("returns 508 when X-Portless-Hops reaches the threshold", async () => {
      const backend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200);
          res.end("should not reach here");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "app.localhost", port: backendAddr.port }];
      const errors: string[] = [];
      const server = trackServer(
        createProxyServer({
          getRoutes: () => routes,
          proxyPort: TEST_PROXY_PORT,
          onError: (msg) => errors.push(msg),
        })
      );
      await listen(server);

      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");

      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: addr.port,
            path: "/",
            method: "GET",
            headers: {
              host: "app.localhost",
              accept: "text/html",
              "x-portless-hops": "5",
            },
          },
          (res) => {
            let body = "";
            res.on("data", (chunk) => (body += chunk));
            res.on("end", () => resolve({ status: res.statusCode!, body }));
          }
        );
        req.on("error", reject);
        req.end();
      });

      expect(res.status).toBe(508);
      expect(res.body).toContain("Loop Detected");
      expect(res.body).toContain("changeOrigin");
      expect(errors.length).toBeGreaterThan(0);
      expect(errors[0]).toContain("Loop detected");
    });

    it("allows requests with hops below the threshold", async () => {
      const backend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("ok");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "app.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");

      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: addr.port,
            path: "/",
            method: "GET",
            headers: {
              host: "app.localhost",
              "x-portless-hops": "2",
            },
          },
          (res) => {
            let body = "";
            res.on("data", (chunk) => (body += chunk));
            res.on("end", () => resolve({ status: res.statusCode!, body }));
          }
        );
        req.on("error", reject);
        req.end();
      });

      expect(res.status).toBe(200);
      expect(res.body).toBe("ok");
    });

    it("increments X-Portless-Hops when forwarding to backend", async () => {
      let receivedHops = "";
      const backend = trackServer(
        http.createServer((req, res) => {
          receivedHops = req.headers["x-portless-hops"] as string;
          res.writeHead(200);
          res.end("ok");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      // Request with no existing hops header; should be set to 1
      await request(server, { host: "myapp.localhost" });
      expect(receivedHops).toBe("1");

      // Request with existing hops; should be incremented
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");

      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: addr.port,
            path: "/",
            method: "GET",
            headers: {
              host: "myapp.localhost",
              "x-portless-hops": "3",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve());
          }
        );
        req.on("error", reject);
        req.end();
      });
      expect(receivedHops).toBe("4");
    });

    it("closes socket on WebSocket upgrade when hops exceed threshold", async () => {
      const backend = trackServer(http.createServer());
      backend.on("upgrade", (_req, socket) => {
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "\r\n"
        );
        socket.end();
      });
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "ws.localhost", port: backendAddr.port }];
      const errors: string[] = [];
      const server = trackServer(
        createProxyServer({
          getRoutes: () => routes,
          proxyPort: TEST_PROXY_PORT,
          onError: (msg) => errors.push(msg),
        })
      );
      await listen(server);

      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");

      const destroyed = await new Promise<boolean>((resolve) => {
        const req = http.request({
          hostname: "127.0.0.1",
          port: addr.port,
          path: "/",
          headers: {
            host: "ws.localhost",
            connection: "Upgrade",
            upgrade: "websocket",
            "x-portless-hops": "5",
          },
        });
        req.on("error", () => resolve(true));
        req.on("close", () => resolve(true));
        req.on("upgrade", () => resolve(false));
        req.end();
      });

      expect(destroyed).toBe(true);
      expect(errors.length).toBeGreaterThan(0);
      expect(errors[0]).toContain("WebSocket loop detected");
    });

    it("detects loop with real proxy loop scenario", async () => {
      const routes: RouteInfo[] = [];
      const proxyServer = trackServer(
        createProxyServer({
          getRoutes: () => routes,
          proxyPort: TEST_PROXY_PORT,
          onError: () => {},
        })
      );
      await listen(proxyServer);
      const proxyAddr = proxyServer.address();
      if (!proxyAddr || typeof proxyAddr === "string") throw new Error("no addr");

      // Backend that proxies /api requests back through portless with the
      // same Host header (simulates Vite without changeOrigin: true)
      const loopingBackend = trackServer(
        http.createServer((req, res) => {
          if (req.url?.startsWith("/api")) {
            const proxyReq = http.request(
              {
                hostname: "127.0.0.1",
                port: proxyAddr.port,
                path: req.url,
                method: req.method,
                headers: { ...req.headers },
              },
              (proxyRes) => {
                res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
                proxyRes.pipe(res);
              }
            );
            proxyReq.on("error", () => {
              if (!res.headersSent) {
                res.writeHead(502);
                res.end("proxy error");
              }
            });
            req.pipe(proxyReq);
          } else {
            res.writeHead(200);
            res.end("frontend page");
          }
        })
      );
      await listen(loopingBackend);
      const backendAddr = loopingBackend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      routes.push({ hostname: "frontend.localhost", port: backendAddr.port });

      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: proxyAddr.port,
            path: "/api/tasks",
            method: "GET",
            headers: { host: "frontend.localhost", accept: "text/html" },
          },
          (res) => {
            let body = "";
            res.on("data", (chunk) => (body += chunk));
            res.on("end", () => resolve({ status: res.statusCode!, body }));
          }
        );
        req.on("error", reject);
        req.setTimeout(5000, () => {
          req.destroy();
          reject(new Error("timeout - loop was not detected"));
        });
        req.end();
      });

      expect(res.status).toBe(508);
      expect(res.body).toContain("Loop Detected");
    });
  });

  describe("custom TLD", () => {
    it("uses custom TLD in 404 page suggested command", async () => {
      const routes: RouteInfo[] = [];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT, tld: "test" })
      );
      await listen(server);

      const res = await request(server, { host: "unknown.test" });
      expect(res.status).toBe(404);
      expect(res.body).toContain("unknown.test");
      expect(res.body).toContain("portless unknown your-command");
    });

    it("uses custom TLD in 508 loop detection page", async () => {
      const backend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200);
          res.end("ok");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "app.test", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({
          getRoutes: () => routes,
          proxyPort: TEST_PROXY_PORT,
          tld: "test",
          onError: () => {},
        })
      );
      await listen(server);

      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");

      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: addr.port,
            path: "/",
            method: "GET",
            headers: {
              host: "app.test",
              accept: "text/html",
              "x-portless-hops": "5",
            },
          },
          (res) => {
            let body = "";
            res.on("data", (chunk) => (body += chunk));
            res.on("end", () => resolve({ status: res.statusCode!, body }));
          }
        );
        req.on("error", reject);
        req.end();
      });

      expect(res.status).toBe(508);
      expect(res.body).toContain(".test");
    });

    it("routes requests with custom TLD hostnames", async () => {
      const backend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("custom tld hit");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "myapp.test", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT, tld: "test" })
      );
      await listen(server);

      const res = await request(server, { host: "myapp.test" });
      expect(res.status).toBe(200);
      expect(res.body).toBe("custom tld hit");
    });

    it("routes requests with multi-segment custom TLD hostnames (issue #260)", async () => {
      const backend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("multi-segment tld hit");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "myapp.dev.example.com", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({
          getRoutes: () => routes,
          proxyPort: TEST_PROXY_PORT,
          tlds: ["dev.example.com"],
        })
      );
      await listen(server);

      const res = await request(server, { host: "myapp.dev.example.com" });
      expect(res.status).toBe(200);
      expect(res.body).toBe("multi-segment tld hit");
    });

    it("suggests the longest matching overlapping TLD in 404 page (issue #260)", async () => {
      const routes: RouteInfo[] = [];
      const server = trackServer(
        createProxyServer({
          getRoutes: () => routes,
          proxyPort: TEST_PROXY_PORT,
          tlds: ["example.com", "dev.example.com"],
        })
      );
      await listen(server);

      const res = await request(server, { host: "missing.dev.example.com" });
      expect(res.status).toBe(404);
      expect(res.body).toContain("portless missing your-command");
    });
  });

  describe("XSS safety", () => {
    it("escapes hostname in 404 page", async () => {
      const routes: RouteInfo[] = [];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      // The proxy extracts hostname from the Host header before the colon
      const res = await request(server, { host: "<script>alert(1)</script>.localhost" });
      expect(res.status).toBe(404);
      expect(res.body).not.toContain("<script>alert(1)</script>");
      expect(res.body).toContain("&lt;script&gt;");
    });

    it("keeps a hostile requested host out of the filter script", async () => {
      const server = trackServer(
        createProxyServer({ getRoutes: () => makeRoutes(6), proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: '"</script><script>.localhost' });
      expect(res.status).toBe(404);
      expect(res.body).toContain("&lt;/script&gt;&lt;script&gt;");
      expect(res.body.match(/<script>/g)).toHaveLength(1);
      expect(res.body.match(/<\/script>/g)).toHaveLength(1);
    });

    it("escapes route hostnames in active apps list", async () => {
      // Route hostnames come from the route store, but defense-in-depth matters
      const routes: RouteInfo[] = [{ hostname: '<img src=x onerror="alert(1)">', port: 4001 }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const res = await request(server, { host: "other.localhost" });
      expect(res.status).toBe(404);
      expect(res.body).not.toContain("<img src=x");
      expect(res.body).toContain("&lt;img");
    });
  });

  describe("WebSocket upgrade", () => {
    it("proxies WebSocket upgrade to matching route", async () => {
      // Create a backend that accepts WebSocket upgrades
      const backend = trackServer(http.createServer());
      backend.on("upgrade", (req, socket) => {
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "\r\n"
        );
        socket.end();
      });
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "ws.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");

      const upgraded = await new Promise<boolean>((resolve) => {
        const req = http.request({
          hostname: "127.0.0.1",
          port: addr.port,
          path: "/",
          headers: {
            host: "ws.localhost",
            connection: "Upgrade",
            upgrade: "websocket",
          },
        });
        req.on("error", () => resolve(false));
        req.on("upgrade", () => resolve(true));
        req.setTimeout(2000, () => {
          req.destroy();
          resolve(false);
        });
        req.end();
      });

      expect(upgraded).toBe(true);
    });

    it("responds 502 when the backend answers the handshake with a non-HTTP response", async () => {
      const backend = trackServer(http.createServer());
      backend.on("upgrade", (_req, socket) => {
        // Next.js dev rejects a WebSocket whose Origin is not in
        // allowedDevOrigins by writing a bare string with no status line.
        socket.end("Unauthorized");
      });
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "ws.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({
          getRoutes: () => routes,
          proxyPort: TEST_PROXY_PORT,
          onError: () => {},
        })
      );
      await listen(server);

      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");

      const result = await new Promise<{ status?: number; failed: boolean }>((resolve) => {
        const req = http.request({
          hostname: "127.0.0.1",
          port: addr.port,
          path: "/_next/webpack-hmr",
          headers: {
            host: "ws.localhost",
            connection: "Upgrade",
            upgrade: "websocket",
            "sec-websocket-version": "13",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          },
        });
        req.on("response", (res) => {
          res.resume();
          resolve({ status: res.statusCode, failed: false });
        });
        req.on("upgrade", () => resolve({ failed: true }));
        req.on("error", () => resolve({ failed: true }));
        req.setTimeout(2000, () => {
          req.destroy();
          resolve({ failed: true });
        });
        req.end();
      });

      // The client gets a diagnosable 502 instead of an abrupt connection close.
      expect(result.failed).toBe(false);
      expect(result.status).toBe(502);
    });

    it("does not report an error when shutdown aborts a pending WebSocket upgrade", async () => {
      const backendPort = TEST_PROXY_PORT + 1;
      const pending: net.Socket[] = [];
      let resolvePending!: () => void;
      const pendingStarted = new Promise<void>((resolve) => (resolvePending = resolve));
      const connect = net.Socket.prototype.connect;
      const spy = vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (
        this: net.Socket,
        ...args: unknown[]
      ) {
        const options = (Array.isArray(args[0]) ? args[0][0] : args[0]) as
          | net.NetConnectOpts
          | undefined;
        if (options && "port" in options && options.port === backendPort) {
          Reflect.set(this, "connecting", true);
          pending.push(this);
          if (pending.length === 2) resolvePending();
          return this;
        }
        return Reflect.apply(connect, this, args);
      });
      const onError = vi.fn();
      const server = trackServer(
        createProxyServer({
          getRoutes: () => [{ hostname: "ws.localhost", port: backendPort }],
          proxyPort: TEST_PROXY_PORT,
          onError,
        })
      );
      await listen(server);
      const resultPromise = new Promise<{ status?: number; closed: boolean }>((resolve, reject) => {
        let status: number | undefined;
        const req = http.request({
          hostname: "127.0.0.1",
          port: (server.address() as net.AddressInfo).port,
          headers: { host: "ws.localhost", connection: "Upgrade", upgrade: "websocket" },
        });
        req.on("socket", (socket) => socket.once("close", () => resolve({ status, closed: true })));
        req.on("response", (res) => {
          status = res.statusCode;
          res.resume();
        });
        req.on("error", reject);
        req.end();
      });

      try {
        await pendingStarted;
        expect(pending.every((socket) => !socket.destroyed)).toBe(true);
        await new Promise<void>((resolve) => server.close(() => resolve()));
        expect(await resultPromise).toEqual({ status: 502, closed: true });
        expect(pending.every((socket) => socket.destroyed)).toBe(true);
        expect(onError).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
        for (const socket of pending) socket.destroy();
      }
    });

    it("forwards backend Sec-WebSocket-Accept and custom headers", async () => {
      const testAcceptValue = "dGhlIHNhbXBsZSBub25jZQ==";
      const testProtocol = "graphql-ws";

      const backend = trackServer(http.createServer());
      backend.on("upgrade", (_req, socket) => {
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            `Sec-WebSocket-Accept: ${testAcceptValue}\r\n` +
            `Sec-WebSocket-Protocol: ${testProtocol}\r\n` +
            "\r\n"
        );
        socket.end();
      });
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "ws.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");

      const result = await new Promise<{
        upgraded: boolean;
        accept?: string;
        protocol?: string;
      }>((resolve) => {
        const req = http.request({
          hostname: "127.0.0.1",
          port: addr.port,
          path: "/",
          headers: {
            host: "ws.localhost",
            connection: "Upgrade",
            upgrade: "websocket",
          },
        });
        req.on("error", () => resolve({ upgraded: false }));
        req.on("upgrade", (res) => {
          resolve({
            upgraded: true,
            accept: res.headers["sec-websocket-accept"],
            protocol: res.headers["sec-websocket-protocol"],
          });
        });
        req.setTimeout(2000, () => {
          req.destroy();
          resolve({ upgraded: false });
        });
        req.end();
      });

      expect(result.upgraded).toBe(true);
      expect(result.accept).toBe(testAcceptValue);
      expect(result.protocol).toBe(testProtocol);
    });

    it("destroys socket for unknown host on upgrade", async () => {
      const routes: RouteInfo[] = [];
      const server = trackServer(
        createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
      );
      await listen(server);

      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");

      // Attempt a WebSocket upgrade to an unknown host
      const destroyed = await new Promise<boolean>((resolve) => {
        const req = http.request({
          hostname: "127.0.0.1",
          port: addr.port,
          path: "/",
          headers: {
            host: "unknown.localhost",
            connection: "Upgrade",
            upgrade: "websocket",
          },
        });
        req.on("error", () => resolve(true));
        req.on("close", () => resolve(true));
        req.on("upgrade", () => resolve(false));
        req.end();
      });

      expect(destroyed).toBe(true);
    });
  });
});

describe("createProxyServer with TLS (HTTP/2)", () => {
  let tlsCert: Buffer;
  let tlsKey: Buffer;
  let certDir: string;
  const servers: AnyServer[] = [];

  function trackServer<T extends AnyServer>(server: T): T {
    servers.push(server);
    return server;
  }

  beforeAll(() => {
    certDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-proxy-test-"));
    const certs = ensureCerts(certDir);
    tlsCert = fs.readFileSync(certs.certPath);
    tlsKey = fs.readFileSync(certs.keyPath);
  }, 180_000);

  afterAll(() => {
    fs.rmSync(certDir, { recursive: true, force: true });
  });

  afterEach(async () => {
    // Force-close all servers with a timeout to avoid hanging on open HTTP/2 sessions
    await Promise.all(
      servers.map(
        (s) =>
          new Promise<void>((resolve) => {
            s.close(() => resolve());
            // Force resolve after 1s if connections don't drain
            setTimeout(resolve, 1000);
          })
      )
    );
    servers.length = 0;
  });

  function httpsRequest(
    server: AnyServer,
    options: { host?: string; path?: string; method?: string; accept?: string | null }
  ): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    return new Promise((resolve, reject) => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        return reject(new Error("Server not listening"));
      }
      const accept = options.accept === undefined ? "text/html" : options.accept;
      const req = https.request(
        {
          hostname: "127.0.0.1",
          port: addr.port,
          path: options.path || "/",
          method: options.method || "GET",
          headers: { host: options.host || "", ...(accept === null ? {} : { accept }) },
          rejectUnauthorized: false,
        },
        (res) => {
          let body = "";
          res.on("data", (chunk: Buffer) => (body += chunk));
          res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
        }
      );
      req.on("error", reject);
      req.end();
    });
  }

  it("forwards HTTP/1 and HTTP/2 POST bodies to a TLS upstream using its authority", async () => {
    const received: {
      host: string | undefined;
      forwardedHost: string | undefined;
      sni: string | false | null;
      body: string;
    }[] = [];
    const backend = trackServer(
      https.createServer({ cert: tlsCert, key: tlsKey }, (req, res) => {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          received.push({
            host: req.headers.host,
            forwardedHost: req.headers["x-forwarded-host"] as string | undefined,
            sni: (req.socket as import("node:tls").TLSSocket).servername,
            body,
          });
          res.end("received");
        });
      })
    );
    await listen(backend);
    const backendAddr = backend.address() as net.AddressInfo;
    const routes: RouteInfo[] = [
      {
        hostname: "api.localhost",
        port: backendAddr.port,
        upstream: { tls: true, host: "api.internal:8443" },
      },
    ];
    const plain = trackServer(
      createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
    );
    const secure = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(plain);
    await listen(secure);

    const http1Body = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: (plain.address() as net.AddressInfo).port,
          method: "POST",
          headers: { host: "api.localhost:1444" },
        },
        (res) => {
          let body = "";
          res.on("data", (chunk) => (body += chunk));
          res.on("end", () => resolve(body));
        }
      );
      req.on("error", reject);
      req.end("http1 body");
    });
    expect(http1Body).toBe("received");

    const client = http2.connect(
      `https://127.0.0.1:${(secure.address() as net.AddressInfo).port}`,
      {
        rejectUnauthorized: false,
      }
    );
    try {
      const http2Body = await new Promise<string>((resolve, reject) => {
        const req = client.request({
          ":method": "POST",
          ":path": "/",
          ":authority": "api.localhost:1444",
        });
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => resolve(body));
        req.on("error", reject);
        req.end("http2 body");
      });
      expect(http2Body).toBe("received");
    } finally {
      client.destroy();
    }
    expect(received).toEqual([
      {
        host: "api.internal:8443",
        forwardedHost: "api.localhost:1444",
        sni: "api.internal",
        body: "http1 body",
      },
      {
        host: "api.internal:8443",
        forwardedHost: "api.localhost:1444",
        sni: "api.internal",
        body: "http2 body",
      },
    ]);
  });

  it("rewrites only redirects to the configured upstream origin", async () => {
    const backend = trackServer(
      https.createServer({ cert: tlsCert, key: tlsKey }, (req, res) => {
        const locations: Record<string, string> = {
          "/matching": "https://api.internal:8443/login?next=1#section",
          "/other": "https://elsewhere.internal/login",
          "/relative": "/login",
        };
        res.writeHead(302, { location: locations[req.url ?? ""] });
        res.end();
      })
    );
    await listen(backend);
    const routes: RouteInfo[] = [
      {
        hostname: "api.localhost",
        port: (backend.address() as net.AddressInfo).port,
        upstream: { tls: true, host: "api.internal:8443" },
      },
    ];
    const plain = trackServer(
      createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
    );
    const secure = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(plain);
    await listen(secure);

    for (const [proxy, encrypted, host, location] of [
      [plain, false, "api.localhost", "http://api.localhost/login?next=1#section"],
      [plain, false, "api.localhost:80", "http://api.localhost/login?next=1#section"],
      [plain, false, "api.localhost:1444", "http://api.localhost:1444/login?next=1#section"],
      [secure, true, "api.localhost", "https://api.localhost/login?next=1#section"],
      [secure, true, "api.localhost:443", "https://api.localhost/login?next=1#section"],
      [secure, true, "api.localhost:1444", "https://api.localhost:1444/login?next=1#section"],
    ] as const) {
      const response = encrypted
        ? await httpsRequest(proxy, { host, path: "/matching" })
        : await request(proxy, { host, path: "/matching" });
      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(location);
    }

    for (const [path, location] of [
      ["/other", "https://elsewhere.internal/login"],
      ["/relative", "/login"],
    ]) {
      const response = await request(plain, { host: "api.localhost:1444", path });
      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(location);
    }
  });

  it("reuses TLS sockets only for the same upstream authority and protocol", async () => {
    let connections = 0;
    const backend = trackServer(
      https.createServer({ cert: tlsCert, key: tlsKey }, (req, res) => {
        res.end(
          JSON.stringify({
            sni: (req.socket as import("node:tls").TLSSocket).servername,
            host: req.headers.host,
          })
        );
      })
    );
    backend.on("secureConnection", () => connections++);
    await listen(backend);
    const route: RouteInfo = {
      hostname: "api.localhost",
      port: (backend.address() as net.AddressInfo).port,
      upstream: { tls: true, host: "a.internal" },
    };
    const server = trackServer(
      createProxyServer({ getRoutes: () => [route], proxyPort: TEST_PROXY_PORT, onError: () => {} })
    );
    await listen(server);
    const get = () => request(server, { host: "api.localhost" });
    expect(JSON.parse((await get()).body)).toEqual({ sni: "a.internal", host: "a.internal" });
    expect(JSON.parse((await get()).body)).toEqual({ sni: "a.internal", host: "a.internal" });
    expect(connections).toBe(1);
    route.upstream = { tls: true, host: "b.internal" };
    expect(JSON.parse((await get()).body)).toEqual({ sni: "b.internal", host: "b.internal" });
    expect(connections).toBe(2);
    route.upstream = { tls: false, host: "a.internal" };
    expect((await get()).status).toBe(502);
    route.upstream = { tls: true, host: "a.internal" };
    expect(JSON.parse((await get()).body)).toEqual({ sni: "a.internal", host: "a.internal" });
    expect(connections).toBe(2);
  });

  it("closes a replayed long-lived response when the proxy shuts down", async () => {
    const handled = new WeakSet<net.Socket>();
    let resets = 0;
    let streamSocket: net.Socket | undefined;
    const backend = trackServer(
      http.createServer((req, res) => {
        if (handled.has(req.socket)) {
          resets++;
          req.socket.resetAndDestroy();
          return;
        }
        handled.add(req.socket);
        if (req.url !== "/events") return res.end("ok");
        streamSocket = req.socket;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("data: ready\n\n");
      })
    );
    await listen(backend);
    const routes: RouteInfo[] = [
      { hostname: "api.localhost", port: (backend.address() as net.AddressInfo).port },
    ];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
        onError: () => {},
      })
    );
    let events: http.ClientRequest | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await listen(server);
      await httpsRequest(server, { host: "api.localhost", path: "/warm" });
      events = https.get({
        hostname: "127.0.0.1",
        port: (server.address() as net.AddressInfo).port,
        path: "/events",
        headers: { host: "api.localhost" },
        rejectUnauthorized: false,
      });
      events.on("error", () => {});
      await new Promise<void>((resolve, reject) => {
        events!.once("response", (res) => {
          res.on("error", () => {});
          res.resume();
          resolve();
        });
        events!.once("error", reject);
      });
      expect(resets).toBe(1);
      expect(streamSocket?.destroyed).toBe(false);

      const streamClosed = new Promise<void>((resolve) => streamSocket!.once("close", resolve));
      server.close();
      await Promise.race([
        streamClosed,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Stream shutdown timed out")), 2_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      events?.destroy();
      backend.closeAllConnections();
    }
  });

  it("reports a TLS mismatch against a plaintext backend and recovers", async () => {
    const backend = trackServer(http.createServer((_req, res) => res.end("ok")));
    await listen(backend);
    const route: RouteInfo = {
      hostname: "api.localhost",
      port: (backend.address() as net.AddressInfo).port,
      upstream: { tls: true },
    };
    const server = trackServer(
      createProxyServer({ getRoutes: () => [route], proxyPort: TEST_PROXY_PORT, onError: () => {} })
    );
    await listen(server);
    expect((await request(server, { host: "api.localhost" })).status).toBe(502);
    route.upstream = { tls: false };
    expect((await request(server, { host: "api.localhost" })).body).toBe("ok");
  });

  it("reaches an IPv6-only TLS backend", async (context) => {
    const backend = trackServer(
      https.createServer({ cert: tlsCert, key: tlsKey }, (_req, res) => res.end("ipv6"))
    );
    try {
      await new Promise<void>((resolve, reject) => {
        backend.once("error", reject);
        backend.listen({ port: 0, host: "::1", ipv6Only: true }, () => resolve());
      });
    } catch (error) {
      if (["EAFNOSUPPORT", "EADDRNOTAVAIL"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        context.skip();
        return;
      }
      throw error;
    }
    const routes: RouteInfo[] = [
      {
        hostname: "api.localhost",
        port: (backend.address() as net.AddressInfo).port,
        upstream: { tls: true, host: "api.internal" },
      },
    ];
    const server = trackServer(
      createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
    );
    await listen(server);
    expect((await request(server, { host: "api.localhost" })).body).toBe("ipv6");
  });

  it("times out, cancels and shuts down stalled TLS handshakes without losing dial slots", async () => {
    const backend = trackServer(
      https.createServer({ cert: tlsCert, key: tlsKey }, (_req, res) => res.end("ok"))
    );
    await listen(backend);
    const sockets = new Set<net.Socket>();
    const incomingSockets = new Set<net.Socket>();
    let accepted = 0;
    let forward = false;
    const tunnel = trackServer(
      net.createServer((socket) => {
        accepted++;
        sockets.add(socket);
        incomingSockets.add(socket);
        socket.on("close", () => {
          sockets.delete(socket);
          incomingSockets.delete(socket);
        });
        socket.on("error", () => {});
        if (forward) {
          const target = net.connect((backend.address() as net.AddressInfo).port, "127.0.0.1");
          sockets.add(target);
          target.on("close", () => sockets.delete(target));
          target.on("error", () => socket.destroy());
          socket.pipe(target).pipe(socket);
        } else {
          socket.resume();
        }
      })
    );
    await listen(tunnel);
    const route: RouteInfo = {
      hostname: "api.localhost",
      port: (tunnel.address() as net.AddressInfo).port,
      upstream: { tls: true, host: "timeout.internal" },
    };
    const server = trackServer(
      createProxyServer({ getRoutes: () => [route], proxyPort: TEST_PROXY_PORT, onError: () => {} })
    );
    await listen(server);
    const port = (server.address() as net.AddressInfo).port;
    const clients: http.ClientRequest[] = [];
    const open = () => {
      const client = http.get({
        host: "127.0.0.1",
        port,
        headers: { host: "api.localhost" },
        agent: false,
      });
      client.on("error", () => {});
      client.on("response", (res) => res.resume());
      clients.push(client);
      return client;
    };
    try {
      const timeout = await request(server, { host: "api.localhost", accept: "application/json" });
      expect(timeout.status).toBe(502);
      expect(JSON.parse(timeout.body).message).toBe("The target app may not be running.");
      await vi.waitFor(() => expect(sockets.size).toBe(0));
      route.upstream = { tls: true, host: "cancel.internal" };
      const initial = accepted;
      const stalled = Array.from({ length: 8 }, open);
      await vi.waitFor(() => expect(accepted - initial).toBe(8));
      const queued = request(server, { host: "api.localhost" });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(accepted - initial).toBe(8);
      forward = true;
      stalled.forEach((client) => client.destroy());
      expect((await queued).body).toBe("ok");
      await vi.waitFor(() => expect(accepted - initial).toBe(9));
      forward = false;
      route.upstream = { tls: true, host: "shutdown.internal" };
      const beforeShutdown = accepted;
      Array.from({ length: 9 }, open);
      await vi.waitFor(() => expect(accepted - beforeShutdown).toBe(8));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(accepted - beforeShutdown).toBe(8);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await vi.waitFor(() => expect(incomingSockets.size).toBe(0));
    } finally {
      clients.forEach((client) => client.destroy());
      sockets.forEach((socket) => socket.destroy());
    }
  }, 20_000);

  it("streams TLS upstream events without blocking another request", async () => {
    let stream: http.ServerResponse | undefined;
    const backend = trackServer(
      https.createServer({ cert: tlsCert, key: tlsKey }, (req, res) => {
        if (req.url === "/events") {
          stream = res;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write("data: first\n\n");
        } else res.end("ok");
      })
    );
    await listen(backend);
    const routes: RouteInfo[] = [
      {
        hostname: "api.localhost",
        port: (backend.address() as net.AddressInfo).port,
        upstream: { tls: true },
      },
    ];
    const server = trackServer(
      createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT })
    );
    await listen(server);
    let incoming: http.IncomingMessage | undefined;
    const req = http.get({
      host: "127.0.0.1",
      port: (server.address() as net.AddressInfo).port,
      path: "/events",
      headers: { host: "api.localhost" },
    });
    try {
      const chunk = await new Promise<string>((resolve, reject) => {
        req.on("error", reject);
        req.on("response", (res) => {
          incoming = res;
          res.once("data", (data) => resolve(String(data)));
          res.on("error", reject);
        });
      });
      expect(chunk).toBe("data: first\n\n");
      expect((await request(server, { host: "api.localhost" })).body).toBe("ok");
    } finally {
      incoming?.destroy();
      req.destroy();
      stream?.end();
    }
  });

  it("creates an HTTPS server that responds to requests", async () => {
    const routes: RouteInfo[] = [];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);

    const res = await httpsRequest(server, { host: "unknown.localhost" });
    expect(res.status).toBe(404);
    expect(res.body).toContain("Not Found");
  });

  it("includes X-Portless header on TLS responses", async () => {
    const routes: RouteInfo[] = [];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);

    const res = await httpsRequest(server, { host: "unknown.localhost" });
    expect(res.headers[PORTLESS_HEADER.toLowerCase()]).toBe("1");
  });

  it("proxies HTTPS request to matching route", async () => {
    const backend = trackServer(
      http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("hello from backend via h2");
      })
    );
    await listen(backend);
    const backendAddr = backend.address();
    if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

    const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);

    const res = await httpsRequest(server, { host: "myapp.localhost" });
    expect(res.status).toBe(200);
    expect(res.body).toBe("hello from backend via h2");
  });

  it("supports HTTP/2 connections", async () => {
    const routes: RouteInfo[] = [];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);

    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");

    const result = await new Promise<{ status: number; protocol: string }>((resolve, reject) => {
      const client = http2.connect(`https://127.0.0.1:${addr.port}`, {
        rejectUnauthorized: false,
      });
      client.on("error", reject);

      const req = client.request({
        ":method": "GET",
        ":path": "/",
        host: "test.localhost",
      });

      req.on("response", (headers) => {
        const status = headers[":status"] as number;
        req.close();
        client.close();
        resolve({ status, protocol: "h2" });
      });

      req.on("error", reject);
      req.end();
    });

    expect(result.status).toBe(404);
    expect(result.protocol).toBe("h2");
  });

  it("frames h2 request bodies sent without content-length (issue #414)", async () => {
    const received: { method?: string; te?: string; body: string }[] = [];
    const clientErrors: string[] = [];
    const backend = trackServer(
      http.createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          received.push({ method: req.method, te: req.headers["transfer-encoding"], body });
          res.end("ok");
        });
      })
    );
    backend.on("clientError", (err: NodeJS.ErrnoException, socket: net.Socket) => {
      clientErrors.push(err.code ?? err.message);
      socket.destroy();
    });
    await listen(backend);
    const backendAddr = backend.address();
    if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

    const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");

    const client = http2.connect(`https://127.0.0.1:${addr.port}`, { rejectUnauthorized: false });
    const send = (method: string, body?: string, headers: http2.OutgoingHttpHeaders = {}) =>
      new Promise<number>((resolve, reject) => {
        const req = client.request(
          { ":method": method, ":path": "/", ":authority": "myapp.localhost", ...headers },
          { endStream: body === undefined }
        );
        req.on("response", (headers) => resolve(headers[":status"] as number));
        req.on("error", reject);
        req.resume();
        if (body !== undefined) req.end(body);
      });

    try {
      expect(await send("DELETE", '{"id":1}')).toBe(200);
      expect(await send("GET", "x")).toBe(200);
      expect(await send("GET")).toBe(200);
      expect(await send("DELETE", "{}", { "content-length": "2" })).toBe(200);
    } finally {
      client.close();
    }

    expect(clientErrors).toEqual([]);
    expect(received).toEqual([
      { method: "DELETE", te: "chunked", body: '{"id":1}' },
      { method: "GET", te: "chunked", body: "x" },
      { method: "GET", te: undefined, body: "" },
      { method: "DELETE", te: undefined, body: "{}" },
    ]);
  });

  it("resets the h2 stream with an error when the backend drops a response mid-body", async () => {
    const backend = trackServer(
      http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("partial", () => res.socket?.destroy());
      })
    );
    await listen(backend);
    const backendAddr = backend.address();
    if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

    const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");

    const client = http2.connect(`https://127.0.0.1:${addr.port}`, { rejectUnauthorized: false });
    try {
      const rstCode = await new Promise<number>((resolve) => {
        const req = client.request({ ":path": "/", ":authority": "myapp.localhost" });
        req.on("error", () => {});
        req.on("close", () => resolve(req.rstCode));
        req.resume();
      });
      expect(rstCode).toBe(http2.constants.NGHTTP2_INTERNAL_ERROR);
    } finally {
      client.close();
    }
  });

  it("keeps an unframed h2 body from reaching another client's pooled request", async () => {
    const received: { url?: string; auth?: string }[] = [];
    const backend = trackServer(
      http.createServer((req, res) => {
        received.push({ url: req.url, auth: req.headers.authorization });
        req.resume();
        req.on("end", () => res.end("ok"));
      })
    );
    backend.on("clientError", (_err: Error, socket: net.Socket) => socket.destroy());
    await listen(backend);
    const backendAddr = backend.address();
    if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

    const server = trackServer(
      createProxyServer({
        getRoutes: () => [{ hostname: "myapp.localhost", port: backendAddr.port }],
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");

    const send = (path: string, headers: http2.OutgoingHttpHeaders, body?: string) => {
      const client = http2.connect(`https://127.0.0.1:${addr.port}`, { rejectUnauthorized: false });
      return new Promise<number>((resolve, reject) => {
        const req = client.request(
          { ":method": "GET", ":path": path, ":authority": "myapp.localhost", ...headers },
          { endStream: body === undefined }
        );
        req.on("response", (h) => resolve(h[":status"] as number));
        req.on("error", reject);
        req.on("close", () => client.close());
        req.resume();
        if (body !== undefined) req.end(body);
      });
    };

    // An incomplete request in a GET body must not prefix the next request
    // that reuses the same upstream socket.
    expect(await send("/", {}, "GET /admin HTTP/1.1\r\nX-Ignore: ")).toBe(200);
    expect(await send("/profile", { authorization: "Bearer victim" })).toBe(200);

    expect(received.some((r) => r.url === "/admin")).toBe(false);
    expect(received).toContainEqual({ url: "/profile", auth: "Bearer victim" });
  });

  it("returns compact JSON errors over TLS to JSON clients", async () => {
    const server = trackServer(
      createProxyServer({
        getRoutes: () => [],
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);

    const res = await httpsRequest(server, {
      host: "missing.localhost",
      accept: "application/json",
    });
    expect(res.status).toBe(404);
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(JSON.parse(res.body).error).toBe("not_found");
  });

  it("forwards the :authority hostname as Host to the backend (h2 -> HTTP/1.1)", async () => {
    let receivedHost = "";
    const backend = trackServer(
      http.createServer((req, res) => {
        receivedHost = req.headers.host || "";
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("ok");
      })
    );
    await listen(backend);
    const backendAddr = backend.address();
    if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

    const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);

    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");

    const status = await new Promise<number>((resolve, reject) => {
      const client = http2.connect(`https://127.0.0.1:${addr.port}`, {
        rejectUnauthorized: false,
      });
      client.on("error", reject);
      // Real h2 clients (browsers, curl) send only :authority — no Host header.
      const req = client.request({
        ":method": "GET",
        ":path": "/",
        ":authority": "myapp.localhost",
      });
      req.on("response", (headers) => {
        const s = headers[":status"] as number;
        req.resume();
        req.on("end", () => {
          client.close();
          resolve(s);
        });
      });
      req.on("error", reject);
      req.end();
    });

    expect(status).toBe(200);
    expect(receivedHost).toBe("myapp.localhost");
  });

  it("still accepts HTTP/1.1 connections over TLS (allowHTTP1)", async () => {
    const routes: RouteInfo[] = [];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);

    const res = await httpsRequest(server, { host: "fallback.localhost" });
    expect(res.status).toBe(404);
    expect(res.body).toContain("Not Found");
  });

  it("generates https:// URLs in 404 page", async () => {
    const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: 4001 }];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);

    const res = await httpsRequest(server, { host: "other.localhost" });
    expect(res.status).toBe(404);
    expect(res.body).toContain("https://myapp.localhost:1355");
  });

  it("sets x-forwarded-proto to http for plain HTTP requests on non-TLS proxy", async () => {
    let receivedProto = "";
    const backend = trackServer(
      http.createServer((req, res) => {
        receivedProto = req.headers["x-forwarded-proto"] as string;
        res.writeHead(200);
        res.end("ok");
      })
    );
    await listen(backend);
    const backendAddr = backend.address();
    if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

    const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
    const server = trackServer(createProxyServer({ getRoutes: () => routes, proxyPort: 80 }));
    await listen(server);

    await request(server, { host: "myapp.localhost" });
    expect(receivedProto).toBe("http");
  });

  it("sets x-forwarded-proto to https when proxying", async () => {
    let receivedProto = "";
    const backend = trackServer(
      http.createServer((req, res) => {
        receivedProto = req.headers["x-forwarded-proto"] as string;
        res.writeHead(200);
        res.end("ok");
      })
    );
    await listen(backend);
    const backendAddr = backend.address();
    if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

    const routes: RouteInfo[] = [{ hostname: "myapp.localhost", port: backendAddr.port }];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);

    await httpsRequest(server, { host: "myapp.localhost" });
    expect(receivedProto).toBe("https");
  });

  it("proxies WebSocket upgrade over TLS", async () => {
    const backend = trackServer(http.createServer());
    backend.on("upgrade", (_req, socket) => {
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          "\r\n"
      );
      socket.end();
    });
    await listen(backend);
    const backendAddr = backend.address();
    if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

    const routes: RouteInfo[] = [{ hostname: "ws.localhost", port: backendAddr.port }];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);

    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");

    const upgraded = await new Promise<boolean>((resolve) => {
      const req = https.request({
        hostname: "127.0.0.1",
        port: addr.port,
        path: "/",
        headers: {
          host: "ws.localhost",
          connection: "Upgrade",
          upgrade: "websocket",
        },
        rejectUnauthorized: false,
      });
      req.on("error", () => resolve(false));
      req.on("upgrade", () => resolve(true));
      req.setTimeout(2000, () => {
        req.destroy();
        resolve(false);
      });
      req.end();
    });

    expect(upgraded).toBe(true);
  });

  /** Open an HTTP/2 client session to the proxy and wait for its SETTINGS frame. */
  function h2Session(
    server: AnyServer
  ): Promise<{ client: http2.ClientHttp2Session; settings: http2.Settings }> {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");
    return new Promise((resolve, reject) => {
      const client = http2.connect(`https://127.0.0.1:${addr.port}`, {
        rejectUnauthorized: false,
      });
      client.on("error", reject);
      client.on("remoteSettings", (settings) => resolve({ client, settings }));
    });
  }

  it("distinguishes unavailable TLS upstreams from TLS protocol errors for HTTP and WebSockets", async () => {
    let reset = false;
    const backend = trackServer(http.createServer());
    backend.on("clientError", (_err, socket) => {
      if (reset) socket.destroy();
      else socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    });
    await listen(backend);
    const port = (backend.address() as net.AddressInfo).port;
    await new Promise<void>((resolve, reject) =>
      backend.close((err) => (err ? reject(err) : resolve()))
    );

    const errors: string[] = [];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => [
          { hostname: "ws.localhost", port, upstream: { tls: true, host: "ws.internal" } },
        ],
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
        onError: (error) => errors.push(error),
      })
    );
    await listen(server);
    const { client } = await h2Session(server);
    const wsHeaders = {
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    };
    const h2WebSocket = () =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = client.request({
          ":method": "CONNECT",
          ":protocol": "websocket",
          ":path": "/",
          ":authority": "ws.localhost",
          ":scheme": "https",
          "sec-websocket-version": "13",
        });
        let status = 0;
        let body = "";
        req.on("response", (headers) => (status = headers[":status"] as number));
        req.on("data", (chunk: Buffer) => (body += chunk));
        req.on("end", () => resolve({ status, body }));
        req.on("error", reject);
        req.end();
      });

    try {
      const json = await httpsRequest(server, { host: "ws.localhost", accept: "application/json" });
      const html = await httpsRequest(server, { host: "ws.localhost" });
      const ws = await request(server, { host: "ws.localhost", headers: wsHeaders });
      const h2ws = await h2WebSocket();
      const unavailable = "The target app is not responding. It may have crashed.";
      expect.soft(json.status).toBe(502);
      expect.soft(JSON.parse(json.body).message).toBe(unavailable);
      expect.soft(html.status).toBe(502);
      expect.soft(html.body.includes(unavailable)).toBe(true);
      for (const response of [ws, h2ws]) {
        expect.soft(response.status).toBe(502);
        expect.soft(response.body).toContain("target app is not responding");
        expect.soft(response.body).not.toContain("supports TLS");
      }

      await new Promise<void>((resolve) => backend.listen(port, "127.0.0.1", resolve));
      const mismatchHttp = await httpsRequest(server, {
        host: "ws.localhost",
        accept: "application/json",
      });
      const mismatchWs = await request(server, { host: "ws.localhost", headers: wsHeaders });
      const mismatchH2ws = await h2WebSocket();
      for (const response of [mismatchHttp, mismatchWs, mismatchH2ws]) {
        expect.soft(response.status).toBe(502);
        expect.soft(response.body).toContain("supports TLS on the configured port");
      }
      expect.soft(errors.some((error) => /wrong version number/i.test(error))).toBe(true);
      reset = true;
      const resetResponse = await httpsRequest(server, {
        host: "ws.localhost",
        accept: "application/json",
      });
      expect.soft(resetResponse.status).toBe(502);
      expect
        .soft(JSON.parse(resetResponse.body).message)
        .toBe("The target app may not be running.");

      await new Promise<void>((resolve, reject) =>
        backend.close((err) => (err ? reject(err) : resolve()))
      );
      const recovered = trackServer(
        https.createServer({ cert: tlsCert, key: tlsKey }, (_req, res) => res.end("recovered"))
      );
      await new Promise<void>((resolve) => recovered.listen(port, "127.0.0.1", resolve));
      const response = await httpsRequest(server, { host: "ws.localhost" });
      expect(response.status).toBe(200);
      expect(response.body).toBe("recovered");
    } finally {
      client.close();
    }
  });

  it("reports a malformed WebSocket response after a successful upstream TLS handshake", async () => {
    let handshakes = 0;
    const backend = trackServer(https.createServer({ cert: tlsCert, key: tlsKey }));
    backend.on("secureConnection", () => handshakes++);
    backend.on("upgrade", (_req, socket) => socket.end("Unauthorized"));
    await listen(backend);
    const routes: RouteInfo[] = [
      {
        hostname: "ws.localhost",
        port: (backend.address() as net.AddressInfo).port,
        upstream: { tls: true, host: "ws.internal" },
      },
    ];
    const server = trackServer(
      createProxyServer({ getRoutes: () => routes, proxyPort: TEST_PROXY_PORT, onError: () => {} })
    );
    await listen(server);
    const response = await request(server, {
      host: "ws.localhost",
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    });
    expect(handshakes).toBe(1);
    expect(response.status).toBe(502);
    expect(response.body).toContain("invalid response to the WebSocket handshake");
    expect(response.body).not.toContain("supports TLS");
  });

  it("forwards HTTP/1 and RFC 8441 WebSockets through TLS with upstream headers", async () => {
    const received: {
      host: string | undefined;
      forwarded: string | undefined;
      sni: string | false | null;
    }[] = [];
    const backend = trackServer(https.createServer({ cert: tlsCert, key: tlsKey }));
    backend.on("upgrade", (req, socket) => {
      received.push({
        host: req.headers.host,
        forwarded: req.headers["x-forwarded-host"] as string | undefined,
        sni: (req.socket as import("node:tls").TLSSocket).servername,
      });
      const accept = crypto
        .createHash("sha1")
        .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      socket.on("data", (data) => socket.write(`echo:${data}`));
    });
    await listen(backend);
    const routes: RouteInfo[] = [
      {
        hostname: "ws.localhost",
        port: (backend.address() as net.AddressInfo).port,
        upstream: { tls: true, host: "ws.internal:8443" },
      },
    ];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);
    const http1 = await new Promise<string>((resolve, reject) => {
      const req = https.request({
        host: "127.0.0.1",
        port: (server.address() as net.AddressInfo).port,
        rejectUnauthorized: false,
        headers: {
          host: "ws.localhost:1444",
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
        },
      });
      req.on("error", reject);
      req.on("response", (res) => reject(new Error(`unexpected HTTP ${res.statusCode}`)));
      req.on("upgrade", (_res, socket) => {
        socket.on("error", reject);
        socket.once("data", (data) => {
          resolve(String(data));
          socket.destroy();
        });
        socket.write("ping");
      });
      req.end();
    });
    expect(http1).toBe("echo:ping");
    const { client } = await h2Session(server);
    try {
      const result = await new Promise<{ status: number; data: string }>((resolve, reject) => {
        const stream = client.request({
          ":method": "CONNECT",
          ":protocol": "websocket",
          ":path": "/ws",
          ":authority": "ws.localhost:1444",
          ":scheme": "https",
          "sec-websocket-version": "13",
        });
        stream.on("error", reject);
        stream.on("response", (headers) => {
          stream.write("ping");
          stream.once("data", (data) => {
            resolve({ status: Number(headers[":status"]), data: String(data) });
            stream.close();
          });
        });
      });
      expect(result).toEqual({ status: 200, data: "echo:ping" });
    } finally {
      client.destroy();
    }
    expect(received).toEqual(
      Array(2).fill({
        host: "ws.internal:8443",
        forwarded: "ws.localhost:1444",
        sni: "ws.internal",
      })
    );
  });

  it("proxies WebSocket over HTTP/2 extended CONNECT (RFC 8441)", async () => {
    const received: http.IncomingHttpHeaders = {};
    const backend = trackServer(http.createServer());
    backend.on("upgrade", (req, socket) => {
      Object.assign(received, req.headers);
      const accept = crypto
        .createHash("sha1")
        .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n` +
          "\r\n"
      );
      socket.on("data", (d) => socket.write(`echo:${d}`));
    });
    await listen(backend);
    const backendAddr = backend.address();
    if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

    const routes: RouteInfo[] = [{ hostname: "ws.localhost", port: backendAddr.port }];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);

    const { client, settings } = await h2Session(server);
    try {
      expect(settings.enableConnectProtocol).toBe(true);

      const result = await new Promise<{
        status: number;
        accept?: string;
        echoed: string;
      }>((resolve, reject) => {
        const req = client.request({
          ":method": "CONNECT",
          ":protocol": "websocket",
          ":path": "/_next/webpack-hmr",
          ":authority": "ws.localhost",
          ":scheme": "https",
          "sec-websocket-version": "13",
        });
        req.on("error", reject);
        req.on("response", (headers) => {
          req.write("ping");
          req.on("data", (d: Buffer) => {
            resolve({
              status: headers[":status"] as number,
              accept: headers["sec-websocket-accept"] as string | undefined,
              echoed: d.toString(),
            });
            req.close();
          });
        });
      });

      // RFC 8441 handshake succeeds with :status 200 and no Accept header.
      expect(result.status).toBe(200);
      expect(result.accept).toBeUndefined();
      expect(result.echoed).toBe("echo:ping");
      // The backend saw a synthesized HTTP/1.1 handshake.
      expect(received.connection).toBe("Upgrade");
      expect(received.upgrade).toBe("websocket");
      expect(received["sec-websocket-version"]).toBe("13");
      expect(Buffer.from(String(received["sec-websocket-key"]), "base64")).toHaveLength(16);
      expect(received.host).toBe("ws.localhost");
      expect(received["x-portless-hops"]).toBe("1");
      expect(received["x-forwarded-proto"]).toBe("https");
    } finally {
      client.close();
    }
  });

  it("opens no upstream sockets when shutdown starts during extended CONNECT routing", async () => {
    let closed: Promise<void> | undefined;
    const server = trackServer(
      createProxyServer({
        getRoutes: () => {
          closed = new Promise<void>((resolve) => server.close(() => resolve()));
          return [{ hostname: "ws.localhost", port: 12345 }];
        },
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);
    const { client } = await h2Session(server);
    const connect = vi.spyOn(net.Socket.prototype, "connect");
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const req = client.request({
          ":method": "CONNECT",
          ":protocol": "websocket",
          ":path": "/ws",
          ":authority": "ws.localhost",
          ":scheme": "https",
        });
        req.on("error", reject);
        req.on("response", (headers) => {
          req.resume();
          req.on("end", () => resolve(headers[":status"] as number));
        });
        req.end();
      });
      expect(status).toBe(502);
      expect(connect).not.toHaveBeenCalled();
      client.destroy();
      await closed;
    } finally {
      connect.mockRestore();
      client.destroy();
    }
  });

  it("proxies WS-over-H2 extended CONNECT with a multi-segment custom TLD (issue #260)", async () => {
    const backend = trackServer(http.createServer());
    backend.on("upgrade", (req, socket) => {
      const accept = crypto
        .createHash("sha1")
        .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n` +
          "\r\n"
      );
      socket.on("data", (d) => socket.write(`echo:${d}`));
    });
    await listen(backend);
    const backendAddr = backend.address();
    if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

    const routes: RouteInfo[] = [{ hostname: "myapp.dev.example.com", port: backendAddr.port }];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tlds: ["dev.example.com"],
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);

    const { client } = await h2Session(server);
    try {
      const result = await new Promise<{ status: number; echoed: string }>((resolve, reject) => {
        const req = client.request({
          ":method": "CONNECT",
          ":protocol": "websocket",
          ":path": "/ws",
          ":authority": "myapp.dev.example.com",
          ":scheme": "https",
          "sec-websocket-version": "13",
        });
        req.on("error", reject);
        req.on("response", (headers) => {
          req.write("ping");
          req.on("data", (d: Buffer) => {
            resolve({ status: headers[":status"] as number, echoed: d.toString() });
            req.close();
          });
        });
      });

      expect(result.status).toBe(200);
      expect(result.echoed).toBe("echo:ping");
    } finally {
      client.close();
    }
  });

  it("answers 502 when the backend's Sec-WebSocket-Accept does not match", async () => {
    const backend = trackServer(http.createServer());
    backend.on("upgrade", (_req, socket) => {
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          "Sec-WebSocket-Accept: not-the-right-hash\r\n" +
          "\r\n"
      );
      socket.on("data", (d) => socket.write(`leak:${d}`));
    });
    await listen(backend);
    const backendAddr = backend.address();
    if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

    const routes: RouteInfo[] = [{ hostname: "ws.localhost", port: backendAddr.port }];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
        onError: () => {},
      })
    );
    await listen(server);

    const { client } = await h2Session(server);
    try {
      const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = client.request({
          ":method": "CONNECT",
          ":protocol": "websocket",
          ":path": "/_next/webpack-hmr",
          ":authority": "ws.localhost",
          ":scheme": "https",
          "sec-websocket-version": "13",
        });
        req.on("error", reject);
        req.on("response", (headers) => {
          let body = "";
          req.on("data", (d: Buffer) => (body += d.toString()));
          req.on("end", () => resolve({ status: headers[":status"] as number, body }));
        });
      });

      // The tunnel must not open: no payload from the backend leaks through.
      expect(result.status).toBe(502);
      expect(result.body).toContain("invalid response to the WebSocket handshake");
      expect(result.body).not.toContain("leak:");
    } finally {
      client.close();
    }
  });

  it("forwards backend rejection of an extended CONNECT as an HTTP response", async () => {
    const backend = trackServer(http.createServer());
    backend.on("upgrade", (_req, socket) => {
      socket.write(
        "HTTP/1.1 307 Temporary Redirect\r\n" +
          "Location: /login\r\n" +
          "Content-Length: 0\r\n" +
          "\r\n"
      );
      socket.end();
    });
    await listen(backend);
    const backendAddr = backend.address();
    if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

    const routes: RouteInfo[] = [{ hostname: "ws.localhost", port: backendAddr.port }];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);

    const { client } = await h2Session(server);
    try {
      const result = await new Promise<{ status: number; location?: string }>((resolve, reject) => {
        const req = client.request({
          ":method": "CONNECT",
          ":protocol": "websocket",
          ":path": "/_next/webpack-hmr",
          ":authority": "ws.localhost",
          ":scheme": "https",
        });
        req.on("error", reject);
        req.on("response", (headers) => {
          resolve({
            status: headers[":status"] as number,
            location: headers.location as string | undefined,
          });
          req.close();
        });
      });

      expect(result.status).toBe(307);
      expect(result.location).toBe("/login");
    } finally {
      client.close();
    }
  });

  it("wakes a lazy route on an HTTP/2 WebSocket extended CONNECT and answers a waiting 503", async () => {
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const appPort = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const starter = await createLazyStarter();
    let starts = 0;
    starter.arm(() => {
      starts++;
    });
    try {
      const errors: string[] = [];
      const routes: RouteInfo[] = [
        {
          hostname: "lazyws.localhost",
          port: appPort,
          lazy: { controlPort: starter.controlPort, token: starter.token },
        },
      ];
      const server = trackServer(
        createProxyServer({
          getRoutes: () => routes,
          proxyPort: TEST_PROXY_PORT,
          onError: (msg) => errors.push(msg),
          tls: { cert: tlsCert, key: tlsKey },
        })
      );
      await listen(server);

      const { client } = await h2Session(server);
      try {
        const headers = await new Promise<http2.IncomingHttpHeaders>((resolve, reject) => {
          const req = client.request({
            ":method": "CONNECT",
            ":protocol": "websocket",
            ":path": "/",
            ":authority": "lazyws.localhost",
            ":scheme": "https",
          });
          req.on("error", reject);
          req.on("response", (responseHeaders) => {
            resolve(responseHeaders);
            req.close();
          });
          req.end();
        });
        expect(headers[":status"]).toBe(503);
        expect(headers["retry-after"]).toBe("1");
      } finally {
        client.close();
      }

      const deadline = Date.now() + 2_000;
      while (starts === 0) {
        if (Date.now() > deadline) throw new Error("Timed out waiting for the lazy start");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(starts).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      starter.close();
    }
  });

  it("returns 404 for extended CONNECT to an unknown host", async () => {
    const server = trackServer(
      createProxyServer({
        getRoutes: () => [],
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);

    const { client } = await h2Session(server);
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const req = client.request({
          ":method": "CONNECT",
          ":protocol": "websocket",
          ":path": "/",
          ":authority": "unknown.localhost",
          ":scheme": "https",
        });
        req.on("error", reject);
        req.on("response", (headers) => {
          resolve(headers[":status"] as number);
          req.close();
        });
      });
      expect(status).toBe(404);
    } finally {
      client.close();
    }
  });

  it("returns 501 for a classic CONNECT without :protocol", async () => {
    const server = trackServer(
      createProxyServer({
        getRoutes: () => [],
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);

    const { client } = await h2Session(server);
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const req = client.request({
          ":method": "CONNECT",
          ":authority": "example.com:443",
        });
        req.on("error", reject);
        req.on("response", (headers) => {
          resolve(headers[":status"] as number);
          req.close();
        });
      });
      expect(status).toBe(501);
    } finally {
      client.close();
    }
  });

  it("proxies plain-HTTP WebSocket upgrades on the TLS port instead of dropping them", async () => {
    const backend = trackServer(http.createServer());
    backend.on("upgrade", (_req, socket) => {
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          "\r\n"
      );
      socket.end();
    });
    await listen(backend);
    const backendAddr = backend.address();
    if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

    const routes: RouteInfo[] = [{ hostname: "ws.localhost", port: backendAddr.port }];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");

    const upgraded = await new Promise<boolean>((resolve) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port: addr.port,
        path: "/",
        headers: {
          host: "ws.localhost",
          connection: "Upgrade",
          upgrade: "websocket",
        },
      });
      req.on("error", () => resolve(false));
      req.on("upgrade", () => resolve(true));
      req.setTimeout(2000, () => {
        req.destroy();
        resolve(false);
      });
      req.end();
    });

    expect(upgraded).toBe(true);
  });

  it("redirects plain HTTP to HTTPS on the TLS-enabled port", async () => {
    const routes: RouteInfo[] = [];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: 443,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);

    const res = await request(server, { host: "myapp.localhost", path: "/dashboard" });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("https://myapp.localhost/dashboard");
  });

  it("includes port in redirect Location when proxy is not on 443", async () => {
    const routes: RouteInfo[] = [];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);

    const res = await request(server, { host: "myapp.localhost" });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`https://myapp.localhost:${TEST_PROXY_PORT}/`);
  });

  it("includes X-Portless header in HTTP-to-HTTPS redirect", async () => {
    const server = trackServer(
      createProxyServer({
        getRoutes: () => [],
        proxyPort: 443,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);

    const res = await request(server, { host: "myapp.localhost" });
    expect(res.status).toBe(302);
    expect(res.headers["x-portless"]).toBe("1");
  });

  it("strips hop-by-hop headers from proxied TLS responses (HTTP/2 client)", async () => {
    const backend = trackServer(
      http.createServer((_req, res) => {
        // Backend sends hop-by-hop headers that are invalid in HTTP/2
        res.writeHead(200, {
          "Content-Type": "text/plain",
          Connection: "keep-alive, X-Backend-Hop",
          "Keep-Alive": "timeout=5",
          "X-Backend-Hop": "leak",
          "X-Custom": "preserved",
        });
        res.write("ok");
        res.end();
      })
    );
    await listen(backend);
    const backendAddr = backend.address();
    if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

    const routes: RouteInfo[] = [{ hostname: "hop.localhost", port: backendAddr.port }];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);

    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");

    // Use HTTP/2 client; hop-by-hop headers must be stripped for HTTP/2
    const result = await new Promise<{
      status: number;
      headers: Record<string, string>;
      body: string;
    }>((resolve, reject) => {
      const client = http2.connect(`https://127.0.0.1:${addr.port}`, {
        rejectUnauthorized: false,
      });
      client.on("error", reject);

      const req = client.request({
        ":method": "GET",
        ":path": "/",
        host: "hop.localhost",
      });

      let status = 0;
      const responseHeaders: Record<string, string> = {};
      req.on("response", (headers) => {
        status = headers[":status"] as number;
        for (const [key, value] of Object.entries(headers)) {
          if (key !== ":status" && typeof value === "string") {
            responseHeaders[key] = value;
          }
        }
      });

      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk));
      req.on("end", () => {
        client.close();
        resolve({ status, headers: responseHeaders, body });
      });
      req.on("error", reject);
      req.end();
    });

    expect(result.status).toBe(200);
    expect(result.headers["connection"]).toBeUndefined();
    expect(result.headers["keep-alive"]).toBeUndefined();
    expect(result.headers["x-backend-hop"]).toBeUndefined();
    expect(result.headers["transfer-encoding"]).toBeUndefined();
    expect(result.headers["x-custom"]).toBe("preserved");
    expect(result.body).toBe("ok");
  });

  it("strips transfer-encoding and trailer and omits chunk framing for HTTP/1.0 clients over TLS", async () => {
    const backend = trackServer(
      http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain", Trailer: "X-Checksum" });
        res.write("chunk1");
        res.write("chunk2");
        res.addTrailers({ "X-Checksum": "abc" });
        res.end();
      })
    );
    await listen(backend);
    const backendAddr = backend.address();
    if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

    const routes: RouteInfo[] = [{ hostname: "hop.localhost", port: backendAddr.port }];
    const server = trackServer(
      createProxyServer({
        getRoutes: () => routes,
        proxyPort: TEST_PROXY_PORT,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    await listen(server);
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");

    const raw = await new Promise<string>((resolve, reject) => {
      const socket = tls.connect(
        {
          host: "127.0.0.1",
          port: addr.port,
          rejectUnauthorized: false,
        },
        () => {
          socket.write("GET / HTTP/1.0\r\nHost: hop.localhost\r\n\r\n");
        }
      );
      let data = "";
      socket.on("data", (chunk) => {
        data += chunk.toString("utf8");
      });
      socket.on("end", () => resolve(data));
      socket.on("error", reject);
    });

    const [head, body] = raw.split("\r\n\r\n");
    expect(head.toLowerCase()).not.toContain("transfer-encoding:");
    expect(head.toLowerCase()).not.toContain("trailer:");
    expect(body).toBe("chunk1chunk2");
  });

  // streamResetBurst/streamResetRate server options require Node 22.11+;
  // on older versions they are silently ignored and GOAWAY fires at ~1000 resets.
  // Also skipped on Windows where the rapid burst overwhelms the test backend.
  const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
  it.skipIf(nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 11) || process.platform === "win32")(
    "session survives sustained stream cancellation (issues #217, #221)",
    async () => {
      const backend = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("ok");
        })
      );
      await listen(backend);
      const backendAddr = backend.address();
      if (!backendAddr || typeof backendAddr === "string") throw new Error("no addr");

      const routes: RouteInfo[] = [{ hostname: "h2burst.localhost", port: backendAddr.port }];
      const server = trackServer(
        createProxyServer({
          getRoutes: () => routes,
          proxyPort: TEST_PROXY_PORT,
          tls: { cert: tlsCert, key: tlsKey },
        })
      );
      await listen(server);

      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");

      // Simulate Vite/Nuxt HMR: sustained bursts of stream cancellations.
      // Without streamResetBurst/streamResetRate tuning, Node sends GOAWAY
      // INTERNAL_ERROR (code 2) after ~1000 cumulative resets, killing the
      // HTTP/2 session and causing ERR_HTTP2_PROTOCOL_ERROR in Chrome.
      const client = http2.connect(`https://127.0.0.1:${addr.port}`, {
        rejectUnauthorized: false,
      });

      let gotGoaway = false;
      client.on("goaway", () => {
        gotGoaway = true;
      });
      client.on("error", () => {});

      // Send 1500 resets in rapid batches (exceeds the ~1000 threshold that
      // triggers GOAWAY on an untuned server).
      const TOTAL = 1500;
      const BATCH = 100;
      let sent = 0;
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (gotGoaway || sent >= TOTAL) {
            clearInterval(timer);
            resolve();
            return;
          }
          for (let i = 0; i < BATCH && sent < TOTAL; i++) {
            const req = client.request({
              ":method": "GET",
              ":path": `/${sent}`,
              host: "h2burst.localhost",
            });
            req.on("error", () => {});
            req.close(http2.constants.NGHTTP2_CANCEL);
            sent++;
          }
        }, 10);
      });

      // Verify the session is still alive with a real request
      let finalStatus = 0;
      if (!client.destroyed && !client.closed) {
        finalStatus = await new Promise<number>((resolve, reject) => {
          const req = client.request({
            ":method": "GET",
            ":path": "/final",
            host: "h2burst.localhost",
          });
          req.on("response", (headers) => {
            req.close();
            resolve(headers[":status"] as number);
          });
          req.on("error", reject);
          req.end();
        });
      }

      client.close();
      expect(gotGoaway).toBe(false);
      expect(finalStatus).toBe(200);
    },
    15_000
  );
});

describe("internal hosts-sync route", () => {
  const servers: AnyServer[] = [];
  const token = "a".repeat(64);

  afterEach(async () => {
    for (const server of servers) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    servers.length = 0;
  });

  function start(
    onHostsSyncRequest?: () => "acted" | "disabled",
    routes: RouteInfo[] = []
  ): Promise<AnyServer> {
    const server = createProxyServer({
      getRoutes: () => routes,
      proxyPort: TEST_PROXY_PORT,
      onHostsSyncRequest,
      hostsSyncToken: token,
    });
    servers.push(server);
    return listen(server).then(() => server);
  }

  it("accepts canonical loopback authorities with optional ports", async () => {
    let calls = 0;
    const server = await start(() => {
      calls += 1;
      return "acted";
    });
    for (const host of ["127.0.0.1", "127.0.0.1:1355", "[::1]", "[::1]:1355"]) {
      const res = await request(server, {
        host,
        path: HOSTS_SYNC_PATH,
        method: "POST",
        headers: { [HOSTS_SYNC_AUTH_HEADER]: token },
      });
      expect(res.status).toBe(204);
    }
    expect(calls).toBe(4);
  });

  it("accepts an IPv6 loopback peer with canonical authority", async (ctx) => {
    let calls = 0;
    const server = createProxyServer({
      getRoutes: () => [],
      proxyPort: TEST_PROXY_PORT,
      onHostsSyncRequest: () => {
        calls += 1;
        return "acted";
      },
      hostsSyncToken: token,
    });
    servers.push(server);
    const available = await new Promise<boolean>((resolve, reject) => {
      server.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EAFNOSUPPORT" || error.code === "EADDRNOTAVAIL") {
          resolve(false);
        } else {
          reject(error);
        }
      });
      server.listen(0, "::1", () => resolve(true));
    });
    if (!available) return ctx.skip();
    const res = await request(server, {
      hostname: "::1",
      host: "[::1]",
      path: HOSTS_SYNC_PATH,
      method: "POST",
      headers: { [HOSTS_SYNC_AUTH_HEADER]: token },
    });

    expect(res.status).toBe(204);
    expect(calls).toBe(1);
  });

  it("proxies a registered hostname beginning with 127", async () => {
    const upstream = http.createServer((_req, res) => res.end("app response"));
    servers.push(upstream);
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("no address");

    const server = await start(() => "acted", [{ hostname: "127.evil.test", port: address.port }]);
    const res = await request(server, {
      host: "127.evil.test",
      path: HOSTS_SYNC_PATH,
      method: "POST",
    });
    expect(res.status).toBe(200);
    expect(res.body).toBe("app response");
    expect(res.headers[HOSTS_SYNC_AUTH_PROOF_HEADER]).toBeUndefined();
  });

  it("refuses a canonical loopback authority from a non-loopback peer", async (ctx) => {
    const lanIp = Object.values(os.networkInterfaces())
      .flat()
      .find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address;
    if (!lanIp) return ctx.skip();

    const server = createProxyServer({
      getRoutes: () => [],
      proxyPort: TEST_PROXY_PORT,
      onHostsSyncRequest: () => "acted",
      hostsSyncToken: token,
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");

    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: lanIp,
          port: address.port,
          path: HOSTS_SYNC_PATH,
          method: "POST",
          headers: { host: "127.0.0.1", [HOSTS_SYNC_AUTH_HEADER]: token },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }
      );
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(403);
  });

  it("answers 404 when the daemon has no hosts-sync producer", async () => {
    const server = await start();
    const res = await request(server, {
      host: "127.0.0.1",
      path: HOSTS_SYNC_PATH,
      method: "POST",
      headers: { [HOSTS_SYNC_AUTH_HEADER]: token },
    });
    expect(res.status).toBe(404);
  });

  it("does not acknowledge when hosts sync is disabled", async () => {
    const server = await start(() => "disabled");
    const res = await request(server, {
      host: "127.0.0.1",
      path: HOSTS_SYNC_PATH,
      method: "POST",
      headers: { [HOSTS_SYNC_AUTH_HEADER]: token },
    });
    expect(res.status).toBe(409);
  });

  const rejectedRequests: [string, http.OutgoingHttpHeaders][] = [
    ["missing authorization", {}],
    ["malformed authorization", { [HOSTS_SYNC_AUTH_HEADER]: "not-a-token" }],
    ["incorrect authorization", { [HOSTS_SYNC_AUTH_HEADER]: "b".repeat(64) }],
    ["duplicated authorization", { [HOSTS_SYNC_AUTH_HEADER]: [token, token] }],
    ["browser origin", { [HOSTS_SYNC_AUTH_HEADER]: token, origin: "https://attacker.example" }],
    ...["cross-site", "same-site", "same-origin", "none"].map(
      (site): [string, http.OutgoingHttpHeaders] => [
        `browser fetch metadata ${site}`,
        { [HOSTS_SYNC_AUTH_HEADER]: token, "sec-fetch-site": site },
      ]
    ),
  ];

  it.each(rejectedRequests)("rejects %s before the callback", async (_name, headers) => {
    let calls = 0;
    const server = await start(() => {
      calls += 1;
      return "acted";
    });
    const res = await request(server, {
      host: "127.0.0.1",
      path: HOSTS_SYNC_PATH,
      method: "POST",
      headers,
    });
    expect(res.status).toBe(401);
    expect(calls).toBe(0);
  });

  it("does not dispatch a browser preflight", async () => {
    let calls = 0;
    const server = await start(() => {
      calls += 1;
      return "acted";
    });
    const res = await request(server, {
      host: "127.0.0.1",
      path: HOSTS_SYNC_PATH,
      method: "OPTIONS",
      headers: {
        origin: "https://attacker.example",
        "access-control-request-method": "POST",
        "access-control-request-headers": HOSTS_SYNC_AUTH_HEADER,
      },
    });
    expect(res.status).not.toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(calls).toBe(0);
  });

  it.each(["127.1", "2130706433", "127.0.0.1@evil.test"])(
    "does not accept alternate authority %s",
    async (host) => {
      const server = await start(() => "acted");
      const res = await request(server, {
        host,
        path: HOSTS_SYNC_PATH,
        method: "POST",
        headers: { [HOSTS_SYNC_AUTH_HEADER]: token },
      });
      expect(res.status).not.toBe(204);
    }
  );
});

describe("internal lease route", () => {
  const servers: AnyServer[] = [];
  const leaseToken = "a".repeat(64);
  const authorizedHeaders: http.OutgoingHttpHeaders = {
    [LEASE_HEADER]: "1",
    [HOSTS_SYNC_AUTH_HEADER]: leaseToken,
  };

  afterEach(async () => {
    for (const server of servers) {
      if (server instanceof http.Server) server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    servers.length = 0;
  });

  function holdLease(
    server: AnyServer,
    headers: http.OutgoingHttpHeaders = authorizedHeaders,
    host = "127.0.0.1"
  ): Promise<{
    status: number;
    headers: http.IncomingHttpHeaders;
    body: string;
    abort: () => void;
  }> {
    return new Promise((resolve, reject) => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Server not listening"));
        return;
      }
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: address.port,
          path: LEASE_PATH,
          method: "POST",
          headers: { host, ...headers },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            body += chunk;
            if (body.startsWith(LEASE_ACK)) {
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body,
                abort: () => req.destroy(),
              });
            }
          });
          res.on("end", () => {
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body,
              abort: () => req.destroy(),
            });
          });
        }
      );
      req.on("error", () => {});
      req.end();
    });
  }

  async function startLeases(
    onLeaseRequest: ((lease: LeaseConnection) => LeaseResult) | undefined,
    hostsSyncToken: string | undefined = leaseToken
  ): Promise<AnyServer> {
    const server = createProxyServer({
      getRoutes: () => [],
      proxyPort: TEST_PROXY_PORT,
      onLeaseRequest,
      hostsSyncToken,
    });
    servers.push(server);
    await listen(server);
    return server;
  }

  it("holds a lease and closes it when the client drops the connection", async () => {
    let closed = 0;
    let release: (() => void) | null = null;
    const closedOnce = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = await startLeases((lease) => {
      lease.on("close", () => {
        closed += 1;
        release?.();
      });
      return "held";
    });
    const lease = await holdLease(server);
    expect(lease.status).toBe(200);
    expect(lease.headers["cache-control"]).toBe("no-store");
    expect(lease.body).toBe(LEASE_ACK);
    lease.abort();
    await closedOnce;
    expect(closed).toBe(1);
  });

  it.each([
    ["full", 429, "Too many leases", false],
    ["closing", 503, "Proxy is stopping", true],
  ] as Array<[LeaseResult, number, string, boolean]>)(
    "answers %s leases with %i",
    async (result, status, message, closesConnection) => {
      const server = await startLeases(() => result);
      const res = await request(server, {
        host: "127.0.0.1",
        path: LEASE_PATH,
        method: "POST",
        headers: authorizedHeaders,
      });
      expect(res.status).toBe(status);
      expect(res.body).toBe(message);
      if (closesConnection) expect(res.headers.connection).toBe("close");
    }
  );

  it("answers 404 when the proxy has no idle exit tracker", async () => {
    const server = await startLeases(undefined);
    const res = await request(server, {
      host: "127.0.0.1",
      path: LEASE_PATH,
      method: "POST",
      headers: authorizedHeaders,
    });
    expect(res.status).toBe(404);
  });

  const rejectedRequests: [string, http.OutgoingHttpHeaders][] = [
    ["missing the lease header", { [HOSTS_SYNC_AUTH_HEADER]: leaseToken }],
    ["a wrong lease header", { [LEASE_HEADER]: "0", [HOSTS_SYNC_AUTH_HEADER]: leaseToken }],
    [
      "a duplicated lease header",
      { [LEASE_HEADER]: ["1", "1"], [HOSTS_SYNC_AUTH_HEADER]: leaseToken },
    ],
    ["a browser origin", { ...authorizedHeaders, origin: "https://attacker.example" }],
    ["cross-site fetch metadata", { ...authorizedHeaders, "sec-fetch-site": "cross-site" }],
  ];

  it.each(rejectedRequests)("rejects %s", async (_name, headers) => {
    let calls = 0;
    const server = await startLeases(() => {
      calls += 1;
      return "held";
    });
    const res = await request(server, {
      host: "127.0.0.1",
      path: LEASE_PATH,
      method: "POST",
      headers,
    });
    expect(res.status).toBe(403);
    expect(res.body).toBe("Forbidden");
    expect(calls).toBe(0);
  });

  const unauthorizedRequests: [string, http.OutgoingHttpHeaders][] = [
    ["missing daemon token", { [LEASE_HEADER]: "1" }],
    ["malformed daemon token", { [LEASE_HEADER]: "1", [HOSTS_SYNC_AUTH_HEADER]: "bad" }],
    ["wrong daemon token", { [LEASE_HEADER]: "1", [HOSTS_SYNC_AUTH_HEADER]: "b".repeat(64) }],
    [
      "duplicated daemon token",
      { [LEASE_HEADER]: "1", [HOSTS_SYNC_AUTH_HEADER]: [leaseToken, leaseToken] },
    ],
  ];

  it.each(unauthorizedRequests)("rejects %s with 401", async (_name, headers) => {
    let calls = 0;
    const server = await startLeases(() => {
      calls += 1;
      return "held";
    });
    const res = await request(server, {
      host: "127.0.0.1",
      path: LEASE_PATH,
      method: "POST",
      headers,
    });
    expect(res.status).toBe(401);
    expect(res.body).toBe("Unauthorized");
    expect(calls).toBe(0);
  });

  it("answers leases without reading the route table", async () => {
    const server = createProxyServer({
      getRoutes: () => {
        throw new Error("route table unavailable");
      },
      proxyPort: TEST_PROXY_PORT,
      onLeaseRequest: () => "held",
      hostsSyncToken: leaseToken,
    });
    servers.push(server);
    await listen(server);
    const lease = await holdLease(server);
    expect(lease.status).toBe(200);
    expect(lease.body).toBe(LEASE_ACK);
    lease.abort();
  });

  it("does not dispatch a GET to the lease path", async () => {
    let calls = 0;
    const server = await startLeases(() => {
      calls += 1;
      return "held";
    });
    const res = await request(server, { host: "127.0.0.1", path: LEASE_PATH, method: "GET" });
    expect(res.status).not.toBe(200);
    expect(calls).toBe(0);
  });

  it("proxies a lease path request for a registered hostname", async () => {
    const upstream = http.createServer((_req, res) => res.end("app response"));
    servers.push(upstream);
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("no address");
    let calls = 0;
    const server = createProxyServer({
      getRoutes: () => [{ hostname: "app.localhost", port: address.port }],
      proxyPort: TEST_PROXY_PORT,
      onLeaseRequest: () => {
        calls += 1;
        return "held";
      },
    });
    servers.push(server);
    await listen(server);
    const res = await request(server, {
      host: "app.localhost",
      path: LEASE_PATH,
      method: "POST",
      headers: { [LEASE_HEADER]: "1" },
    });
    expect(res.status).toBe(200);
    expect(res.body).toBe("app response");
    expect(calls).toBe(0);
  });
});

describe("loopbackOnly", () => {
  const servers: AnyServer[] = [];
  let certDir: string;
  let tlsCert: Buffer;
  let tlsKey: Buffer;

  /** A non-internal IPv4 address of this machine; connecting to it makes the peer non-loopback. */
  const lanIp = Object.values(os.networkInterfaces())
    .flat()
    .find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address;

  function track<T extends AnyServer>(server: T): T {
    servers.push(server);
    return server;
  }

  function listenAll(server: AnyServer): Promise<number> {
    return new Promise((resolve) => {
      server.listen(0, "0.0.0.0", () => {
        const addr = server.address();
        if (!addr || typeof addr === "string") throw new Error("no address");
        resolve(addr.port);
      });
    });
  }

  async function backend(): Promise<{ port: number; hits: () => number }> {
    let hits = 0;
    const server = track(
      http.createServer((_req, res) => {
        hits++;
        res.end("app");
      })
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no address");
    return { port: addr.port, hits: () => hits };
  }

  /** Plain request from `hostname` to the same host; resolves to the status or the socket error code. */
  function plainRequest(
    hostname: string,
    port: number,
    headers: http.OutgoingHttpHeaders = {}
  ): Promise<{ status?: number; error?: string }> {
    return new Promise((resolve) => {
      const req = http.request(
        { hostname, port, headers: { host: "myapp.localhost", ...headers } },
        (res) => {
          res.resume();
          res.on("end", () => resolve({ status: res.statusCode }));
        }
      );
      req.on("error", (err: NodeJS.ErrnoException) => resolve({ error: err.code ?? err.message }));
      req.end();
    });
  }

  function tlsRequest(
    hostname: string,
    port: number
  ): Promise<{ status?: number; error?: string }> {
    return new Promise((resolve) => {
      const req = https.request(
        {
          hostname,
          port,
          servername: "myapp.localhost",
          rejectUnauthorized: false,
          headers: { host: "myapp.localhost" },
          // No keep-alive, so closing the server never waits on this socket.
          agent: false,
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve({ status: res.statusCode }));
        }
      );
      req.on("error", (err: NodeJS.ErrnoException) => resolve({ error: err.code ?? err.message }));
      req.end();
    });
  }

  beforeAll(() => {
    certDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-loopback-only-"));
    const certs = ensureCerts(certDir);
    tlsCert = fs.readFileSync(certs.certPath);
    tlsKey = fs.readFileSync(certs.keyPath);
  }, 180_000);

  afterAll(() => {
    fs.rmSync(certDir, { recursive: true, force: true });
  });

  afterEach(async () => {
    for (const s of servers) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    servers.length = 0;
  });

  it("still serves loopback peers through the wildcard-bound plain server", async () => {
    const app = await backend();
    const server = track(
      createProxyServer({
        getRoutes: () => [{ hostname: "myapp.localhost", port: app.port }],
        proxyPort: TEST_PROXY_PORT,
        loopbackOnly: true,
      })
    );
    const port = await listenAll(server);
    expect(await plainRequest("127.0.0.1", port)).toEqual({ status: 200 });
    expect(app.hits()).toBe(1);
  });

  it("closes a non-loopback peer before the plain request reaches a backend", async (ctx) => {
    if (!lanIp) return ctx.skip();
    const app = await backend();
    const server = track(
      createProxyServer({
        getRoutes: () => [{ hostname: "myapp.localhost", port: app.port }],
        proxyPort: TEST_PROXY_PORT,
        loopbackOnly: true,
      })
    );
    const port = await listenAll(server);
    const result = await plainRequest(lanIp, port);
    expect(result.status).toBeUndefined();
    expect(result.error).toBeDefined();
    expect(app.hits()).toBe(0);
  });

  it("accepts the same non-loopback peer when loopbackOnly is off", async (ctx) => {
    if (!lanIp) return ctx.skip();
    const app = await backend();
    const server = track(
      createProxyServer({
        getRoutes: () => [{ hostname: "myapp.localhost", port: app.port }],
        proxyPort: TEST_PROXY_PORT,
      })
    );
    const port = await listenAll(server);
    expect(await plainRequest(lanIp, port)).toEqual({ status: 200 });
    expect(app.hits()).toBe(1);
  });

  it("closes a non-loopback peer before the TLS handshake", async (ctx) => {
    if (!lanIp) return ctx.skip();
    const app = await backend();
    const server = track(
      createProxyServer({
        getRoutes: () => [{ hostname: "myapp.localhost", port: app.port }],
        proxyPort: TEST_PROXY_PORT,
        loopbackOnly: true,
        tls: { cert: tlsCert, key: tlsKey },
      })
    );
    const port = await listenAll(server);
    expect((await tlsRequest(lanIp, port)).status).toBeUndefined();
    expect(await tlsRequest("127.0.0.1", port)).toEqual({ status: 200 });
    expect(app.hits()).toBe(1);
  });

  it("guards the HTTP-to-HTTPS redirect listener the same way", async (ctx) => {
    if (!lanIp) return ctx.skip();
    const server = track(createHttpRedirectServer(443, true));
    const port = await listenAll(server);
    expect((await plainRequest(lanIp, port)).status).toBeUndefined();
    expect(await plainRequest("127.0.0.1", port)).toEqual({ status: 302 });
  });
});
