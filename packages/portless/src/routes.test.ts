import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as net from "node:net";
import * as os from "node:os";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  RouteStore,
  RouteConflictError,
  RoutesFileError,
  classifyRoute,
  isPortFree,
  portCandidates,
  type RouteMapping,
} from "./routes.js";
import { DEFAULT_APP_PORT_RANGE } from "./config.js";

/** A well-formed lazy start token for route fixtures. */
const LAZY_TOKEN = "a".repeat(64);
import { ensureStateDir } from "./utils.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    mkdirSync: vi.fn(actual.mkdirSync),
    writeFileSync: vi.fn(actual.writeFileSync),
    fstatSync: vi.fn(actual.fstatSync),
  };
});

describe("RouteStore", () => {
  let tmpDir: string;
  let store: RouteStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-routes-test-"));
    store = new RouteStore(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("ensureDir", () => {
    it("creates directory if it does not exist", () => {
      const nested = path.join(tmpDir, "sub", "dir");
      const s = new RouteStore(nested);
      s.ensureDir();
      expect(fs.existsSync(nested)).toBe(true);
    });

    it("does not throw if directory already exists", () => {
      store.ensureDir();
      expect(() => store.ensureDir()).not.toThrow();
    });

    it.skipIf(process.platform === "win32")(
      "keeps the directory owner-writable only under a group-writable umask",
      () => {
        const previous = process.umask(0o002);
        try {
          const created = path.join(tmpDir, "umask");
          new RouteStore(created).ensureDir();
          expect(fs.statSync(created).mode & 0o777).toBe(0o755);
        } finally {
          process.umask(previous);
        }
      }
    );

    it.skipIf(process.platform === "win32")(
      "refuses a route write in a directory other users can write to and leaves it unchanged",
      async () => {
        const writable = path.join(tmpDir, "writable");
        fs.mkdirSync(writable);
        fs.chmodSync(writable, 0o777);
        const writableStore = new RouteStore(writable);
        await expect(
          writableStore.register({ hostnames: ["app.localhost"], port: 4000, pid: process.pid })
        ).rejects.toThrow("Cannot use state directory");
        expect(fs.statSync(writable).mode & 0o777).toBe(0o777);
        expect(writableStore.untrustedReason()).toContain("other users can write to it");
        expect(fs.existsSync(writableStore.getRoutesPath())).toBe(false);
      }
    );

    it.skipIf(process.platform === "win32")(
      "follows a symlink only another user could not have planted",
      () => {
        const real = path.join(tmpDir, "real");
        fs.mkdirSync(real, { mode: 0o700 });
        const link = path.join(tmpDir, "link");
        fs.symlinkSync(real, link);
        expect(ensureStateDir(link)).toBeNull();
        expect(fs.statSync(real).mode & 0o777).toBe(0o755);
      }
    );

    for (const kind of ["directory", "file"] as const) {
      it.skipIf(process.platform === "win32")(
        `never changes the mode of a ${kind} behind a symlink in a shared directory`,
        () => {
          const target = path.join(tmpDir, "protected");
          if (kind === "directory") fs.mkdirSync(target, { mode: 0o700 });
          else fs.writeFileSync(target, "secret", { mode: 0o600 });
          const shared = path.join(tmpDir, "shared");
          fs.mkdirSync(shared);
          fs.chmodSync(shared, 0o777);
          const link = path.join(shared, "state");
          fs.symlinkSync(target, link);

          expect(ensureStateDir(link)).toContain("other users can redirect it through");
          expect(fs.statSync(target).mode & 0o777).toBe(kind === "directory" ? 0o700 : 0o600);
        }
      );
    }
  });

  describe("loadRoutes", () => {
    it.skipIf(process.platform === "win32")(
      "refuses trusted route loading from a directory other users can write to",
      async () => {
        await store.register({ hostnames: ["app.localhost"], port: 4000, pid: process.pid });
        fs.chmodSync(tmpDir, 0o777);
        try {
          expect(() => store.loadTrustedRoutes()).toThrow("Cannot use state directory");
        } finally {
          fs.chmodSync(tmpDir, 0o755);
        }
        expect(store.loadTrustedRoutes()).toMatchObject([
          { hostname: "app.localhost", port: 4000 },
        ]);
      }
    );

    it.skipIf(process.platform === "win32")(
      "rejects a symlinked or world-writable routes file",
      () => {
        store.ensureDir();
        const target = path.join(tmpDir, "target.json");
        fs.writeFileSync(target, "[]");
        fs.symlinkSync(target, store.getRoutesPath());

        expect(() => store.loadTrustedRoutes()).toThrow("Refusing symlinked file");

        fs.rmSync(store.getRoutesPath());
        fs.writeFileSync(store.getRoutesPath(), "[]");
        fs.chmodSync(store.getRoutesPath(), 0o666);

        expect(() => store.loadTrustedRoutes()).toThrow("writable by others");
      }
    );

    it("returns empty array when routes file does not exist", () => {
      expect(store.loadRoutes()).toEqual([]);
    });

    it("throws for invalid JSON instead of returning an empty table", () => {
      store.ensureDir();
      fs.writeFileSync(store.getRoutesPath(), "not json");
      expect(() => store.loadRoutes()).toThrow(RoutesFileError);
      expect(() => store.loadRoutes()).toThrow(/invalid JSON/);
    });

    it("leaves a corrupt routes file in place", () => {
      store.ensureDir();
      fs.writeFileSync(store.getRoutesPath(), "not json");
      expect(() => store.loadRoutes()).toThrow(/invalid JSON/);
      expect(fs.readFileSync(store.getRoutesPath(), "utf-8")).toBe("not json");
    });

    it("throws when the routes file is not an array", () => {
      store.ensureDir();
      fs.writeFileSync(store.getRoutesPath(), JSON.stringify({ not: "array" }));
      expect(() => store.loadRoutes()).toThrow(/expected array/);
    });

    it("moves a corrupt routes file aside for a write path", () => {
      store.ensureDir();
      fs.writeFileSync(store.getRoutesPath(), "not json");
      expect(store.recoverCorruptRoutesFile()).toBe(true);
      expect(store.loadRoutes()).toEqual([]);
      const backup = fs.readdirSync(tmpDir).find((name) => name.startsWith("routes.json.corrupt-"));
      expect(backup).toBeDefined();
      expect(fs.readFileSync(path.join(tmpDir, backup!), "utf-8")).toBe("not json");
    });

    it("leaves a valid routes file alone when recovering", () => {
      store.ensureDir();
      fs.writeFileSync(store.getRoutesPath(), "[]");
      expect(store.recoverCorruptRoutesFile()).toBe(false);
      expect(store.loadRoutes()).toEqual([]);
    });

    it("filters out entries with invalid schema", () => {
      store.ensureDir();
      const routes = [
        { hostname: "valid.localhost", port: 4001, pid: process.pid },
        { hostname: "missing-port.localhost", pid: process.pid },
        { hostname: 123, port: 4002, pid: process.pid },
        "not an object",
        null,
      ];
      fs.writeFileSync(store.getRoutesPath(), JSON.stringify(routes));
      const loaded = store.loadRoutes();
      expect(loaded).toHaveLength(1);
      expect(loaded[0].hostname).toBe("valid.localhost");
    });

    it("rejects malformed or unknown upstream fields while retaining valid routes", () => {
      const valid = { hostname: "valid.localhost", port: 4001, pid: 0 };
      const upstreams = [
        null,
        [],
        "https",
        { tls: "true" },
        { host: 123 },
        { host: "" },
        { host: "api.internal:0" },
        { host: "api.internal:65536" },
        { host: "api.internal:000001" },
        { host: "256.1.1.1" },
        { host: "127.0.0" },
        { host: "127.00.0.1" },
        { host: "user@api.internal" },
        { host: "api.internal/path" },
        { host: "[not-ipv6]" },
        { tls: true, extra: 1 },
      ];
      const routes = [
        valid,
        { ...valid, hostname: "tls.localhost", upstream: { tls: true, host: "api.internal:8443" } },
        ...upstreams.map((upstream, index) => ({
          ...valid,
          hostname: `invalid${index}.localhost`,
          upstream,
        })),
      ];
      store.ensureDir();
      fs.writeFileSync(store.getRoutesPath(), JSON.stringify(routes));
      expect(store.loadRoutes()).toEqual(routes.slice(0, 2));
    });

    it("loads routes from file", () => {
      const routes = [{ hostname: "app.localhost", port: 4001, pid: process.pid }];
      store.ensureDir();
      fs.writeFileSync(store.getRoutesPath(), JSON.stringify(routes));
      const loaded = store.loadRoutes();
      expect(loaded).toHaveLength(1);
      expect(loaded[0].hostname).toBe("app.localhost");
      expect(loaded[0].port).toBe(4001);
    });

    it("lifts legacy tunnel fields into tunnels and strips the flat keys", () => {
      store.ensureDir();
      fs.writeFileSync(
        store.getRoutesPath(),
        JSON.stringify([
          {
            hostname: "legacy.localhost",
            port: 4001,
            pid: process.pid,
            ngrokUrl: "https://abc.ngrok.app",
            ngrokPid: 11,
            cloudflareUrl: "https://quick.trycloudflare.com",
            cloudflarePid: 22,
            netbirdUrl: "https://app.netbird.cloud",
            netbirdPid: 33,
          },
        ])
      );

      const [route] = store.loadRoutes();
      expect(route.tunnels).toEqual({
        ngrok: { url: "https://abc.ngrok.app", pid: 11 },
        cloudflare: { url: "https://quick.trycloudflare.com", pid: 22 },
        netbird: { url: "https://app.netbird.cloud", pid: 33 },
      });
      for (const key of [
        "ngrokUrl",
        "ngrokPid",
        "cloudflareUrl",
        "cloudflarePid",
        "netbirdUrl",
        "netbirdPid",
      ])
        expect(route).not.toHaveProperty(key);
    });

    it("saves lifted tunnel fields in the normalized shape", async () => {
      store.ensureDir();
      fs.writeFileSync(
        store.getRoutesPath(),
        JSON.stringify([
          {
            hostname: "legacy.localhost",
            port: 4001,
            pid: process.pid,
            ngrokUrl: "https://abc.ngrok.app",
            ngrokPid: 11,
          },
        ])
      );

      await store.register({ hostnames: ["other.localhost"], pid: process.pid, port: 4002 });

      const raw = JSON.parse(fs.readFileSync(store.getRoutesPath(), "utf-8")) as Array<
        Record<string, unknown>
      >;
      const legacy = raw.find((route) => route.hostname === "legacy.localhost");
      expect(legacy).toMatchObject({
        tunnels: { ngrok: { url: "https://abc.ngrok.app", pid: 11 } },
      });
      expect(legacy).not.toHaveProperty("ngrokUrl");
      expect(legacy).not.toHaveProperty("ngrokPid");
    });

    it("filters out routes with dead PIDs", () => {
      const deadPid = 999999;
      const routes = [
        { hostname: "alive.localhost", port: 4001, pid: process.pid },
        { hostname: "dead.localhost", port: 4002, pid: deadPid },
      ];
      store.ensureDir();
      fs.writeFileSync(store.getRoutesPath(), JSON.stringify(routes));
      const loaded = store.loadRoutes();
      expect(loaded).toHaveLength(1);
      expect(loaded[0].hostname).toBe("alive.localhost");
    });

    it("does not drop stale entries from disk when loading routes", () => {
      const deadPid = 999999;
      const routes = [
        { hostname: "alive.localhost", port: 4001, pid: process.pid },
        { hostname: "dead.localhost", port: 4002, pid: deadPid },
      ];
      store.ensureDir();
      fs.writeFileSync(store.getRoutesPath(), JSON.stringify(routes));
      store.loadRoutes();

      // Re-read the file directly; stale entries should still be on disk
      const raw = JSON.parse(fs.readFileSync(store.getRoutesPath(), "utf-8"));
      expect(raw).toHaveLength(2);
    });

    it("keeps routes whose process exists but cannot be signaled (EPERM)", async () => {
      const deniedPid = 999998;
      const realKill = process.kill.bind(process);
      const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (pid === deniedPid) {
          throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
        }
        return realKill(pid, signal);
      });
      try {
        const routes = [{ hostname: "denied.localhost", port: 4001, pid: deniedPid }];
        store.ensureDir();
        fs.writeFileSync(store.getRoutesPath(), JSON.stringify(routes));

        expect(store.loadRoutes().map((r) => r.hostname)).toEqual(["denied.localhost"]);
        const raw = JSON.parse(fs.readFileSync(store.getRoutesPath(), "utf-8"));
        expect(raw).toHaveLength(1);
        await expect(
          store.register({ hostnames: ["denied.localhost"], pid: process.pid, port: 4002 })
        ).rejects.toThrow(RouteConflictError);
      } finally {
        kill.mockRestore();
      }
    });
  });

  describe("unsupported stored routes", () => {
    const unsupported = {
      hostname: "future.localhost",
      port: 4001,
      pid: 0,
      upstream: { tls: true, futureOption: { value: 1 } },
      extra: "preserve",
    };
    const malformed = { hostname: "malformed.localhost", port: 4002, pid: 0, upstream: null };
    const incomplete = { hostname: "incomplete.localhost", upstream: { tls: true } };
    const alias = { hostname: "alias.localhost", port: 4003, pid: 0 };
    const owned = { hostname: "owned.localhost", port: 4004, pid: process.pid };
    const stale = { hostname: "stale.localhost", port: 4005, pid: 999999 };

    function seed(): void {
      fs.writeFileSync(
        store.getRoutesPath(),
        JSON.stringify([unsupported, malformed, incomplete, alias, owned, stale])
      );
    }

    function disk(): unknown[] {
      return JSON.parse(fs.readFileSync(store.getRoutesPath(), "utf-8"));
    }

    it("preserves skipped entries while adding, updating, transferring and removing valid routes", async () => {
      seed();
      expect(store.loadRoutes()).toEqual([alias, owned]);
      expect(store.loadRoutes({ includeStale: true })).toEqual([alias, owned, stale]);

      await store.register({
        hostnames: ["new.localhost"],
        pid: 0,
        port: 4006,
        upstream: { tls: true },
      });
      expect(disk()).toEqual(
        expect.arrayContaining([unsupported, malformed, incomplete, alias, owned])
      );
      expect(disk()).not.toContainEqual(stale);
      store.updateRoute("owned.localhost", {
        tunnels: { ngrok: { url: "https://example.test" } },
      });
      expect(disk()).toContainEqual({
        ...owned,
        tunnels: { ngrok: { url: "https://example.test" } },
      });
      expect(store.transferRoute("owned.localhost", process.pid, process.ppid)).toBe(true);
      store.remove(["alias.localhost"], 0);

      expect(disk()).toEqual(expect.arrayContaining([unsupported, malformed, incomplete]));
      expect(disk()).not.toContainEqual(alias);
      expect(store.loadRoutes()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ hostname: "new.localhost", upstream: { tls: true } }),
          expect.objectContaining({ hostname: "owned.localhost", pid: process.ppid }),
        ])
      );
      expect(store.loadRoutes().map((route) => route.hostname)).not.toContain("future.localhost");
    });

    it("prunes dead supported routes without removing skipped entries", () => {
      seed();
      const dead = store.findStaleRoutes();
      expect(dead).toEqual([stale]);
      expect(store.removeStaleRoute(dead[0]!.hostname, dead[0]!.pid)).toBe(true);
      expect(disk()).toEqual(
        expect.arrayContaining([unsupported, malformed, incomplete, alias, owned])
      );
      expect(disk()).not.toContainEqual(stale);
    });

    it.each([unsupported, malformed, incomplete])(
      "requires force to replace a skipped hostname",
      async (entry) => {
        seed();
        await expect(
          store.register({ hostnames: [entry.hostname], pid: 0, port: 4444 })
        ).rejects.toThrow("has an invalid or unsupported stored route. Use --force to replace it.");
        expect(disk()).toContainEqual(entry);
        await store.register({ hostnames: [entry.hostname], pid: 0, port: 4444, force: true });
        const matching = (disk() as { hostname?: string }[]).filter(
          (route) => route.hostname === entry.hostname
        );
        expect(matching).toHaveLength(1);
        expect(matching[0]).toMatchObject({ hostname: entry.hostname, port: 4444, pid: 0 });
        expect(matching[0]).not.toHaveProperty("upstream");
      }
    );

    it("continues to reject invalid new upstreams without changing the file", async () => {
      seed();
      await expect(
        store.register({
          hostnames: ["new.localhost"],
          pid: 0,
          port: 4444,
          upstream: { tls: "yes" } as never,
        })
      ).rejects.toThrow("Invalid upstream configuration");
      expect(disk()).toEqual([unsupported, malformed, incomplete, alias, owned, stale]);
    });
  });

  describe("sharing metadata and recovery", () => {
    const share = { kind: "tcp", port: 4242 } as const;
    const service = { kind: "service", serviceId: "svc:api", serviceName: "api" } as const;
    const stale = { hostname: "stale.localhost", port: 4001, pid: 999999, tailscaleShare: share };

    it("updates and clears metadata on the live route without changing stale recovery", async () => {
      await store.register({ hostnames: ["app.localhost"], pid: process.pid, port: 4000 });
      const routes = store.loadRoutes();
      routes.push({ ...stale, hostname: "app.localhost" });
      fs.writeFileSync(store.getRoutesPath(), JSON.stringify(routes));
      const metadata = {
        tailscaleShare: share,
        tailscaleHttpsPort: 8443,
        tunnels: { netbird: { url: "https://netbird.example", pid: 1234 } },
      };
      store.updateRoute("app.localhost", metadata);
      expect(store.loadRoutes()[0]).toMatchObject(metadata);
      store.updateRoute("app.localhost", {
        tailscaleShare: null,
        tailscaleHttpsPort: null,
        tunnels: { netbird: null },
      });
      const [live, recovery] = store.loadRoutes({ includeStale: true });
      for (const key of Object.keys(metadata)) expect(live).not.toHaveProperty(key);
      expect(recovery).toMatchObject({ tailscaleShare: share });
    });

    it("transfers a route and clears its sharing metadata", async () => {
      await store.register({ hostnames: ["app.localhost"], pid: process.pid, port: 4000 });
      store.updateRoute("app.localhost", {
        tailscaleShare: share,
        tailscaleSharePending: true,
        tailscaleHttpsPort: 8443,
        tailscaleFunnel: true,
        tunnels: { netbird: { url: "https://netbird.example", pid: 1234 } },
      });
      expect(store.loadRoutes()[0].tunnels).toEqual({
        netbird: { url: "https://netbird.example", pid: 1234 },
      });
      expect(store.transferRoute("app.localhost", process.pid, process.ppid)).toBe(true);
      const route = store.loadRoutes()[0];
      expect(route.pid).toBe(process.ppid);
      for (const key of [
        "tailscaleShare",
        "tailscaleSharePending",
        "tailscaleHttpsPort",
        "tailscaleFunnel",
        "tunnels",
      ])
        expect(route).not.toHaveProperty(key);
    });

    it.each([share, service])(
      "retains stale $kind recovery and reserves its backend",
      async (tailscaleShare) => {
        await store.register({ hostnames: ["live.localhost"], port: 4000, pid: process.pid });
        fs.writeFileSync(
          store.getRoutesPath(),
          JSON.stringify([
            store.loadRoutes()[0],
            { ...stale, tailscaleShare },
            { hostname: "gone.localhost", port: 4002, pid: 999999 },
          ])
        );
        store.updateRoute("live.localhost", { tunnels: { netbird: { pid: 1234 } } });
        expect(store.loadRoutes({ includeStale: true })).toEqual([
          expect.objectContaining({
            hostname: "live.localhost",
            tunnels: { netbird: { pid: 1234 } },
          }),
          expect.objectContaining({ ...stale, tailscaleShare, retired: true }),
        ]);
        await expect(
          store.register({ hostnames: ["new.localhost"], port: 4001, pid: process.pid })
        ).rejects.toThrow("Port 4001 is reserved by a Tailscale share");
      }
    );

    it.each([share, service])(
      "claims $kind and rejects a conflicting live route",
      async (record) => {
        await store.register({ hostnames: ["one.localhost"], port: 4000, pid: process.pid });
        await store.register({ hostnames: ["two.localhost"], port: 4001, pid: process.pid });
        expect(store.claimTailscaleShare("one.localhost", record)).toBeNull();
        expect(store.loadRoutes()[0]).toMatchObject({
          tailscaleShare: record,
          tailscaleSharePending: true,
        });
        expect(store.claimTailscaleShare("two.localhost", record)).toBe("one.localhost");
        expect(store.loadRoutes()[1].tailscaleShare).toBeUndefined();
      }
    );

    it.each([share, service])(
      "waits for a pending $kind claim before removing stale recovery",
      async (record) => {
        await store.register({ hostnames: ["live.localhost"], pid: process.pid, port: 4000 });
        expect(store.claimTailscaleShare("live.localhost", record)).toBeNull();
        fs.writeFileSync(
          store.getRoutesPath(),
          JSON.stringify([...store.loadRoutes(), { ...stale, tailscaleShare: record }])
        );
        const unshare = vi.fn();
        expect(store.removeStaleRouteWithShare(stale.hostname, stale.pid, unshare)).toEqual({
          removed: false,
          pendingClaim: true,
        });
        expect(store.findStaleRoutes()).toEqual([
          expect.objectContaining({ ...stale, tailscaleShare: record }),
        ]);
        expect(unshare).not.toHaveBeenCalled();
        store.updateRoute("live.localhost", { tailscaleSharePending: null });
        expect(store.removeStaleRouteWithShare(stale.hostname, stale.pid, unshare)).toEqual({
          removed: true,
        });
        expect(store.findStaleRoutes()).toEqual([]);
        expect(unshare).not.toHaveBeenCalled();
      }
    );

    it("keeps stale recovery when unshare fails", () => {
      store.ensureDir();
      fs.writeFileSync(store.getRoutesPath(), JSON.stringify([stale]));
      const result = store.removeStaleRouteWithShare(stale.hostname, stale.pid, () => {
        throw new Error("daemon unreachable");
      });
      expect(result.removed).toBe(false);
      expect(result.error?.message).toBe("daemon unreachable");
      expect(store.findStaleRoutes()).toEqual([stale]);
    });

    it.each(["owned", "takeover", "transfer"])(
      "retains failed unshare recovery after %s",
      async (mode) => {
        await store.register({ hostnames: ["app.localhost"], port: 4000, pid: process.pid });
        store.claimTailscaleShare("app.localhost", share);
        if (mode === "transfer")
          expect(store.transferRoute("app.localhost", process.pid, process.ppid)).toBe(true);
        if (mode === "takeover") {
          const realKill = process.kill.bind(process);
          const kill = vi
            .spyOn(process, "kill")
            .mockImplementation((pid, signal) =>
              pid === process.pid ? true : realKill(pid, signal)
            );
          try {
            await store.register({
              hostnames: ["app.localhost"],
              port: 4001,
              pid: process.ppid,
              force: true,
            });
          } finally {
            kill.mockRestore();
          }
          await expect(
            store.register({ hostnames: ["other.localhost"], port: 4000, pid: process.ppid })
          ).rejects.toThrow("Port 4000 is reserved by a Tailscale share");
        }
        const owner = mode === "owned" ? undefined : store.loadRoutes()[0];
        const unshare = vi.fn(() => {
          throw new Error("daemon unreachable");
        });
        const result = store.releaseOwnedTailscaleShare(
          "app.localhost",
          process.pid,
          ["app.localhost"],
          4000,
          share,
          "https://device.ts.net",
          unshare
        );
        expect(result.error?.message).toBe("daemon unreachable");
        expect(unshare).toHaveBeenCalledExactlyOnceWith(share);
        if (owner) expect(store.loadRoutes()[0]).toEqual(owner);
        const recovery = store.findStaleRoutes();
        expect(recovery).toEqual([
          expect.objectContaining({
            hostname: "app.localhost",
            port: 4000,
            pid: process.pid,
            retired: true,
            tailscaleShare: share,
            tailscaleUrl: "https://device.ts.net",
          }),
        ]);
        expect(recovery[0]).not.toHaveProperty("tailscaleSharePending");
      }
    );
  });

  describe("register", () => {
    it("creates the state directory if it does not exist", async () => {
      const nested = path.join(tmpDir, "nested");
      const s = new RouteStore(nested);
      await s.register({ hostnames: ["test.localhost"], pid: process.pid, port: 4001 });
      expect(fs.existsSync(s.getRoutesPath())).toBe(true);
    });

    it("never exposes a partially written routes file to readers", async () => {
      await store.register({ hostnames: ["app.localhost"], pid: process.pid, port: 4001 });
      const stable = fs.readFileSync(store.getRoutesPath(), "utf-8");
      const write = vi.mocked(fs.writeFileSync);
      const writeActual = write.getMockImplementation()!;
      let observedDuringWrite: string | undefined;
      write.mockImplementation((target, data, options) => {
        if (typeof target !== "number" || !String(data).includes('"hostname"')) {
          return writeActual(target, data, options);
        }
        const text = String(data);
        const half = Math.floor(text.length / 2);
        writeActual(target, text.slice(0, half), options);
        observedDuringWrite = fs.readFileSync(store.getRoutesPath(), "utf-8");
        writeActual(target, text.slice(half), options);
      });

      try {
        store.updateRoute("app.localhost", { childPgid: 4242 });
      } finally {
        write.mockImplementation(writeActual);
      }

      expect(observedDuringWrite).toBe(stable);
      expect(store.loadRoutes()[0].childPgid).toBe(4242);
    });

    it("persists and reloads upstream settings and clears them on replacement", async () => {
      const upstream = { tls: true, host: "api.internal:8443" };
      await store.register({ hostnames: ["api.localhost"], pid: 0, port: 4001, upstream });
      const saved = JSON.parse(fs.readFileSync(store.getRoutesPath(), "utf-8"));
      expect(saved[0].upstream).toEqual(upstream);
      expect(new RouteStore(tmpDir).loadRoutes()[0].upstream).toEqual(upstream);

      await store.register({ hostnames: ["api.localhost"], pid: 0, port: 4002, force: true });
      expect(new RouteStore(tmpDir).loadRoutes()[0].upstream).toBeUndefined();
    });

    it("persists and reloads the lazy start marker and clears it on replacement", async () => {
      const lazy = { controlPort: 43210, token: LAZY_TOKEN };
      await store.register({ hostnames: ["pdf.localhost"], pid: process.pid, port: 4001, lazy });
      expect(JSON.parse(fs.readFileSync(store.getRoutesPath(), "utf-8"))[0].lazy).toEqual(lazy);
      expect(new RouteStore(tmpDir).loadRoutes()[0].lazy).toEqual(lazy);

      await store.register({
        hostnames: ["pdf.localhost"],
        pid: process.pid,
        port: 4002,
        force: true,
      });
      expect(new RouteStore(tmpDir).loadRoutes()[0].lazy).toBeUndefined();
    });

    it("refuses an invalid lazy start marker", async () => {
      await expect(
        store.register({
          hostnames: ["pdf.localhost"],
          pid: process.pid,
          port: 4001,
          lazy: { controlPort: 0, token: LAZY_TOKEN },
        })
      ).rejects.toThrow("Invalid lazy configuration");
    });

    it("treats a stored route with an invalid lazy marker as unsupported", () => {
      fs.writeFileSync(
        store.getRoutesPath(),
        JSON.stringify([
          {
            hostname: "bad.localhost",
            port: 4001,
            pid: 0,
            lazy: { controlPort: "4200", token: LAZY_TOKEN },
          },
          {
            hostname: "extra.localhost",
            port: 4002,
            pid: 0,
            lazy: { controlPort: 4200, token: LAZY_TOKEN, x: 1 },
          },
          { hostname: "tokenless.localhost", port: 4005, pid: 0, lazy: { controlPort: 4200 } },
          {
            hostname: "short.localhost",
            port: 4006,
            pid: 0,
            lazy: { controlPort: 4200, token: "abc" },
          },
          { hostname: "portless.localhost", port: 4007, pid: 0, lazy: { token: LAZY_TOKEN } },
          { hostname: "flag.localhost", port: 4004, pid: 0, lazy: { booting: true } },
          {
            hostname: "good.localhost",
            port: 4003,
            pid: 0,
            lazy: { controlPort: 4200, token: LAZY_TOKEN },
          },
        ])
      );
      expect(store.loadRoutes().map((route) => route.hostname)).toEqual(["good.localhost"]);
    });

    it("retires the wake endpoint while keeping the marker, and clears it", async () => {
      await store.register({
        hostnames: ["pdf.localhost"],
        pid: process.pid,
        port: 4001,
        lazy: { controlPort: 43210, token: LAZY_TOKEN },
      });

      store.updateRoute("pdf.localhost", { lazy: {} });
      const booting = new RouteStore(tmpDir).loadRoutes()[0];
      expect(booting.lazy).toEqual({});

      store.updateRoute("pdf.localhost", { lazy: null });
      expect(new RouteStore(tmpDir).loadRoutes()[0].lazy).toBeUndefined();
    });

    it("keeps a lazy route that has not confirmed its app from a listener handoff", async () => {
      const { registeredAt } = await store.register({
        hostnames: ["pdf.localhost"],
        pid: process.pid,
        port: 4001,
        lazy: { controlPort: 43210, token: LAZY_TOKEN },
      });
      expect(store.transferRoute("pdf.localhost", process.pid, process.ppid)).toBe(false);
      expect(store.setLazyMarker(["pdf.localhost"], { pid: process.pid, registeredAt }, {})).toBe(
        true
      );
      expect(store.transferRoute("pdf.localhost", process.pid, process.ppid)).toBe(false);
      expect(new RouteStore(tmpDir).loadRoutes()[0]).toMatchObject({ pid: process.pid, lazy: {} });

      // Once the run confirms the started command, the route can be handed off.
      store.setLazyMarker(["pdf.localhost"], { pid: process.pid, registeredAt }, null);
      expect(store.transferRoute("pdf.localhost", process.pid, process.ppid)).toBe(true);
      expect(new RouteStore(tmpDir).loadRoutes()[0].pid).toBe(process.ppid);
    });

    it("writes run metadata only onto the registration that owns the route", async () => {
      const first = await store.register({
        hostnames: ["app.localhost"],
        pid: process.pid,
        port: 4001,
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
      // A forced takeover registers the hostname again.
      const second = await store.register({
        hostnames: ["app.localhost"],
        pid: process.pid,
        port: 4002,
        force: true,
      });

      // The run that was taken over writes nothing onto the new registration.
      const stale = { pid: process.pid, registeredAt: first.registeredAt };
      store.updateRoute("app.localhost", { tunnelPending: true }, stale);
      store.updateRoute("app.localhost", { childPgid: 4242, childStartTime: "x" }, stale);
      store.updateRoute(
        "app.localhost",
        { tunnelPending: true },
        { pid: process.ppid, registeredAt: second.registeredAt }
      );
      let route = new RouteStore(tmpDir).loadRoutes()[0];
      expect(route.port).toBe(4002);
      expect(route.tunnelPending).toBeUndefined();
      expect(route.childPgid).toBeUndefined();

      const current = { pid: process.pid, registeredAt: second.registeredAt };
      store.updateRoute("app.localhost", { tunnelPending: true }, current);
      store.updateRoute("app.localhost", { childPgid: 4242 }, current);
      route = new RouteStore(tmpDir).loadRoutes()[0];
      expect(route.tunnelPending).toBe(true);
      expect(route.childPgid).toBe(4242);
      store.updateRoute("app.localhost", { tunnelPending: null }, stale);
      expect(new RouteStore(tmpDir).loadRoutes()[0].tunnelPending).toBe(true);
    });

    it("changes the lazy marker only on the registration that set it", async () => {
      const first = await store.register({
        hostnames: ["pdf.localhost"],
        pid: process.pid,
        port: 4001,
        lazy: { controlPort: 43210, token: LAZY_TOKEN },
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
      const second = await store.register({
        hostnames: ["pdf.localhost"],
        pid: process.pid,
        port: 4002,
        force: true,
        lazy: { controlPort: 43211, token: LAZY_TOKEN },
      });
      expect(second.registeredAt).not.toBe(first.registeredAt);

      // A watcher from the earlier registration, or from another owner, finds nothing.
      expect(
        store.setLazyMarker(
          ["pdf.localhost"],
          { pid: process.pid, registeredAt: first.registeredAt },
          null
        )
      ).toBe(false);
      expect(
        store.setLazyMarker(
          ["pdf.localhost"],
          { pid: process.ppid, registeredAt: second.registeredAt },
          null
        )
      ).toBe(false);
      expect(new RouteStore(tmpDir).loadRoutes()[0].lazy).toEqual({
        controlPort: 43211,
        token: LAZY_TOKEN,
      });

      expect(
        store.setLazyMarker(
          ["pdf.localhost"],
          { pid: process.pid, registeredAt: second.registeredAt },
          null
        )
      ).toBe(true);
      expect(new RouteStore(tmpDir).loadRoutes()[0].lazy).toBeUndefined();
      // A route without a marker is never given one again.
      expect(
        store.setLazyMarker(
          ["pdf.localhost"],
          { pid: process.pid, registeredAt: second.registeredAt },
          {}
        )
      ).toBe(false);
    });

    it("refuses an occupied fixed port for a lazy route", async () => {
      const server = net.createServer();
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as net.AddressInfo).port;
      try {
        await expect(
          store.register({
            hostnames: ["pdf.localhost"],
            pid: process.pid,
            port,
            lazy: { controlPort: 43210, token: LAZY_TOKEN },
          })
        ).rejects.toThrow(`Port ${port} is already in use`);

        // A normal route keeps its existing behaviour: the app reports the bind error.
        await expect(
          store.register({ hostnames: ["plain.localhost"], pid: process.pid, port })
        ).resolves.toMatchObject({ port });
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("lets --force take over a fixed port held by the replaced route's app", async () => {
      const owner = spawn(
        process.execPath,
        [
          "-e",
          "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>console.log(s.address().port));",
        ],
        { stdio: ["ignore", "pipe", "ignore"] }
      );
      try {
        const port = await new Promise<number>((resolve, reject) => {
          owner.stdout!.once("data", (chunk: Buffer) => resolve(Number(chunk.toString().trim())));
          owner.once("error", reject);
        });
        await store.register({ hostnames: ["pdf.localhost"], pid: owner.pid!, port });

        await expect(
          store.register({
            hostnames: ["pdf.localhost"],
            pid: process.pid,
            port,
            lazy: { controlPort: 43210, token: LAZY_TOKEN },
          })
        ).rejects.toThrow(`Port ${port} is already in use`);

        const result = await store.register({
          hostnames: ["pdf.localhost"],
          pid: process.pid,
          port,
          force: true,
          lazy: { controlPort: 43210, token: LAZY_TOKEN },
        });
        expect(result).toMatchObject({ port, killedPids: [owner.pid] });
        expect(new RouteStore(tmpDir).findActiveRoute("pdf.localhost")).toMatchObject({
          port,
          pid: process.pid,
          lazy: { controlPort: 43210, token: LAZY_TOKEN },
        });
      } finally {
        owner.kill("SIGKILL");
      }
    });

    it("refuses a fixed port another live route already reserves for a lazy route", async () => {
      await store.register({
        hostnames: ["first.localhost"],
        pid: process.ppid,
        port: 4101,
        lazy: { controlPort: 43210, token: LAZY_TOKEN },
      });

      await expect(
        store.register({
          hostnames: ["second.localhost"],
          pid: process.pid,
          port: 4101,
          lazy: { controlPort: 43211, token: LAZY_TOKEN },
        })
      ).rejects.toThrow("Port 4101 is already reserved by first.localhost");
      await expect(
        store.register({ hostnames: ["plain.localhost"], pid: process.pid, port: 4101 })
      ).rejects.toThrow("Port 4101 is already reserved by first.localhost");
      expect(store.loadRoutes().map((route) => route.hostname)).toEqual(["first.localhost"]);

      await store.register({ hostnames: ["other.localhost"], pid: process.ppid, port: 4102 });
      await expect(
        store.register({
          hostnames: ["lazy.localhost"],
          pid: process.pid,
          port: 4102,
          lazy: { controlPort: 43212, token: LAZY_TOKEN },
        })
      ).rejects.toThrow("Port 4102 is already reserved by other.localhost");

      // Two eager routes on one fixed port keep their existing behaviour.
      await expect(
        store.register({ hostnames: ["eager.localhost"], pid: process.pid, port: 4102 })
      ).resolves.toMatchObject({ port: 4102 });
    });

    it("persists a loopback bind address and rejects any other one", async () => {
      await store.register({
        hostnames: ["extra.localhost"],
        pid: 0,
        port: 4001,
        bindHost: "127.0.0.2",
      });
      const saved = JSON.parse(fs.readFileSync(store.getRoutesPath(), "utf-8"));
      expect(saved[0].bindHost).toBe("127.0.0.2");
      expect(new RouteStore(tmpDir).loadRoutes()[0].bindHost).toBe("127.0.0.2");

      for (const bindHost of ["0.0.0.0", "localhost", "10.0.0.2", "[::1]"]) {
        await expect(
          store.register({ hostnames: ["other.localhost"], pid: 0, port: 4003, bindHost }),
          bindHost
        ).rejects.toThrow("Invalid bind address");
      }
    });

    it("adds a route to empty store", async () => {
      const before = Date.now();
      const { port } = await store.register({
        hostnames: ["myapp.localhost"],
        pid: process.pid,
        port: 4001,
      });
      const after = Date.now();
      expect(port).toBe(4001);
      const routes = store.loadRoutes();
      expect(routes).toHaveLength(1);
      expect(routes[0]).toEqual({
        hostname: "myapp.localhost",
        port: 4001,
        pid: process.pid,
        registeredAt: expect.any(Number),
      });
      expect(routes[0].registeredAt).toBeGreaterThanOrEqual(before);
      expect(routes[0].registeredAt).toBeLessThanOrEqual(after);
    });

    it("replaces existing route with same hostname", async () => {
      await store.register({ hostnames: ["myapp.localhost"], pid: process.pid, port: 4001 });
      await store.register({ hostnames: ["myapp.localhost"], pid: process.pid, port: 4002 });
      const routes = store.loadRoutes();
      expect(routes).toHaveLength(1);
      expect(routes[0].port).toBe(4002);
    });

    it("preserves other routes when adding", async () => {
      await store.register({ hostnames: ["app1.localhost"], pid: process.pid, port: 4001 });
      await store.register({ hostnames: ["app2.localhost"], pid: process.pid, port: 4002 });
      const routes = store.loadRoutes();
      expect(routes).toHaveLength(2);
      const hostnames = routes.map((r) => r.hostname).sort();
      expect(hostnames).toEqual(["app1.localhost", "app2.localhost"]);
    });
  });

  describe("register with force", () => {
    function spawnSleeper(): number {
      const child = spawn("node", ["-e", "setTimeout(()=>{},60000)"], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      return child.pid!;
    }

    function isAlive(pid: number): boolean {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }

    function stop(pid: number): void {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // already dead
      }
    }

    it("throws RouteConflictError without --force when route is owned by another live process", async () => {
      const otherPid = spawnSleeper();
      try {
        await store.register({ hostnames: ["app.localhost"], pid: otherPid, port: 4001 });
        await expect(
          store.register({ hostnames: ["app.localhost"], pid: process.pid, port: 4002 })
        ).rejects.toThrow(RouteConflictError);
      } finally {
        stop(otherPid);
      }
    });

    it.skipIf(process.platform === "win32")(
      "refuses a --force takeover recorded in a directory other users can write to",
      async () => {
        const otherPid = spawnSleeper();
        try {
          await store.register({ hostnames: ["app.localhost"], pid: otherPid, port: 4001 });
          fs.chmodSync(tmpDir, 0o777);
          await expect(
            store.register({
              hostnames: ["app.localhost"],
              pid: process.pid,
              port: 4002,
              force: true,
            })
          ).rejects.toThrow("Cannot use state directory");
          expect(isAlive(otherPid)).toBe(true);
          const saved = JSON.parse(fs.readFileSync(store.getRoutesPath(), "utf-8")) as {
            hostname: string;
            pid: number;
          }[];
          expect(saved.find((route) => route.hostname === "app.localhost")?.pid).toBe(otherPid);
        } finally {
          fs.chmodSync(tmpDir, 0o755);
          if (isAlive(otherPid)) process.kill(otherPid, "SIGTERM");
        }
      }
    );

    it("kills the existing process with --force and replaces its route", async () => {
      const otherPid = spawnSleeper();
      try {
        await store.register({ hostnames: ["app.localhost"], pid: otherPid, port: 4001 });
        const { killedPids } = await store.register({
          hostnames: ["app.localhost"],
          pid: process.pid,
          port: 4002,
          force: true,
        });
        expect(killedPids).toEqual([otherPid]);
        const routes = store.loadRoutes();
        expect(routes).toHaveLength(1);
        expect(routes[0].port).toBe(4002);
        expect(routes[0].pid).toBe(process.pid);
        await new Promise((r) => setTimeout(r, 200));
        expect(isAlive(otherPid)).toBe(false);
      } finally {
        stop(otherPid);
      }
    });

    it("refuses to replace a static alias without --force", async () => {
      await store.register({ hostnames: ["db.localhost"], pid: 0, port: 5432 });
      await expect(
        store.register({ hostnames: ["db.localhost"], pid: process.pid, port: 4002 })
      ).rejects.toThrow(
        '"db.localhost" is a static alias. Use --force to replace it; re-add the alias with "portless alias" afterwards.'
      );
    });

    it("replaces a static alias with --force without sending any signal", async () => {
      const realKill = process.kill.bind(process);
      const kill = vi
        .spyOn(process, "kill")
        .mockImplementation((pid, signal) => (signal ? true : realKill(pid, signal)));
      try {
        await store.register({ hostnames: ["db.localhost"], pid: 0, port: 5432 });
        const { killedPids } = await store.register({
          hostnames: ["db.localhost"],
          pid: process.pid,
          port: 4002,
          force: true,
        });
        expect(killedPids).toEqual([]);
        expect(kill.mock.calls.filter(([, signal]) => signal)).toEqual([]);
        const routes = store.loadRoutes();
        expect(routes).toHaveLength(1);
        expect(routes[0]).toMatchObject({ port: 4002, pid: process.pid });
      } finally {
        kill.mockRestore();
      }
    });

    function seedForgedRoutes(file: string, pid: number): void {
      fs.writeFileSync(
        file,
        JSON.stringify([{ hostname: "app.localhost", port: 4001, pid, registeredAt: Date.now() }])
      );
    }

    it.skipIf(process.platform === "win32")(
      "register --force refuses a symlinked routes file and spares the forged PID",
      async () => {
        const forgedPid = spawnSleeper();
        try {
          store.ensureDir();
          const target = path.join(tmpDir, "forged.json");
          seedForgedRoutes(target, forgedPid);
          fs.symlinkSync(target, store.getRoutesPath());
          await expect(
            store.register({
              hostnames: ["app.localhost"],
              pid: process.pid,
              port: 4002,
              force: true,
            })
          ).rejects.toThrow("Refusing symlinked file");
          expect(isAlive(forgedPid)).toBe(true);
        } finally {
          stop(forgedPid);
        }
      }
    );

    it.skipIf(process.platform === "win32")(
      "register --force refuses a world-writable routes file and spares the forged PID",
      async () => {
        const forgedPid = spawnSleeper();
        try {
          store.ensureDir();
          seedForgedRoutes(store.getRoutesPath(), forgedPid);
          fs.chmodSync(store.getRoutesPath(), 0o666);
          await expect(
            store.register({
              hostnames: ["app.localhost"],
              pid: process.pid,
              port: 4002,
              force: true,
            })
          ).rejects.toThrow("writable by others");
          expect(isAlive(forgedPid)).toBe(true);
        } finally {
          stop(forgedPid);
        }
      }
    );

    it.skipIf(process.platform === "win32")(
      "register --force refuses a routes file owned by another user and spares the forged PID",
      async () => {
        const forgedPid = spawnSleeper();
        const foreignUid = (process.getuid?.() ?? 0) + 4321;
        const fstat = vi.mocked(fs.fstatSync);
        const realFstat = fstat.getMockImplementation()!;
        try {
          store.ensureDir();
          seedForgedRoutes(store.getRoutesPath(), forgedPid);
          const routesIno = fs.statSync(store.getRoutesPath()).ino;
          fstat.mockImplementation(((fd: number) => {
            const stat = realFstat(fd) as fs.Stats;
            return stat.isFile() && stat.ino === routesIno
              ? Object.assign(stat, { uid: foreignUid })
              : stat;
          }) as unknown as typeof fs.fstatSync);
          await expect(
            store.register({
              hostnames: ["app.localhost"],
              pid: process.pid,
              port: 4002,
              force: true,
            })
          ).rejects.toThrow("Refusing file owned by another user");
          expect(isAlive(forgedPid)).toBe(true);
        } finally {
          fstat.mockImplementation(realFstat);
          stop(forgedPid);
        }
      }
    );

    it.skipIf(process.platform !== "linux")(
      "keeps register --force on the pinned directory when its path is swapped mid-lock",
      async () => {
        const victimDir = path.join(tmpDir, "victim");
        const movedDir = path.join(tmpDir, "victim-moved");
        const attackerDir = path.join(tmpDir, "attacker");
        const forgedPid = spawnSleeper();
        try {
          fs.mkdirSync(victimDir);
          fs.mkdirSync(attackerDir);
          seedForgedRoutes(path.join(attackerDir, "routes.json"), forgedPid);

          const mkdir = vi.mocked(fs.mkdirSync);
          const realMkdir = mkdir.getMockImplementation()!;
          mkdir.mockImplementationOnce((target, options) => {
            fs.renameSync(victimDir, movedDir);
            fs.renameSync(attackerDir, victimDir);
            return realMkdir(target, options);
          });
          try {
            const { killedPids } = await new RouteStore(victimDir).register({
              hostnames: ["app.localhost"],
              pid: process.pid,
              port: 4002,
              force: true,
            });
            expect(fs.existsSync(movedDir)).toBe(true);
            expect(killedPids).toEqual([]);
            expect(isAlive(forgedPid)).toBe(true);
            const victimRoutes = JSON.parse(
              fs.readFileSync(path.join(movedDir, "routes.json"), "utf-8")
            ) as { hostname: string; port: number; pid: number }[];
            expect(victimRoutes).toEqual([
              expect.objectContaining({ hostname: "app.localhost", port: 4002, pid: process.pid }),
            ]);
            const swapped = JSON.parse(
              fs.readFileSync(path.join(victimDir, "routes.json"), "utf-8")
            ) as { pid: number }[];
            expect(swapped[0].pid).toBe(forgedPid);
          } finally {
            mkdir.mockImplementation(realMkdir);
          }
        } finally {
          stop(forgedPid);
        }
      }
    );
  });

  describe("remove", () => {
    it("removes the given hostnames and leaves the rest", async () => {
      await store.register({ hostnames: ["app1.localhost"], pid: process.pid, port: 4001 });
      await store.register({ hostnames: ["app2.localhost"], pid: process.pid, port: 4002 });
      store.remove(["app1.localhost", "never-registered.localhost"]);
      const routes = store.loadRoutes();
      expect(routes).toHaveLength(1);
      expect(routes[0].hostname).toBe("app2.localhost");
    });

    it("does not remove a route the caller no longer owns (post --force takeover)", async () => {
      const newOwnerPid = process.ppid;
      await store.register({ hostnames: ["myapp.localhost"], pid: newOwnerPid, port: 4002 });
      store.remove(["myapp.localhost"], process.pid);
      expect(store.loadRoutes()[0].pid).toBe(newOwnerPid);
      store.remove(["myapp.localhost"], newOwnerPid);
      expect(store.loadRoutes()).toHaveLength(0);
    });
  });

  describe("stale recovery records", () => {
    const deadPid = 999999;
    const staleRoute = {
      hostname: "stale.localhost",
      port: 4310,
      pid: deadPid,
      childPgid: 4242,
      childStartTime: "leader-start",
      tailscaleHttpsPort: 8443,
      ngrokPid: 5151,
      registeredAt: Date.now() - 60_000,
    };
    const normalizedStaleRoute = {
      hostname: staleRoute.hostname,
      port: staleRoute.port,
      pid: staleRoute.pid,
      childPgid: staleRoute.childPgid,
      childStartTime: staleRoute.childStartTime,
      tailscaleHttpsPort: staleRoute.tailscaleHttpsPort,
      registeredAt: staleRoute.registeredAt,
      tunnels: { ngrok: { pid: 5151 } },
    };
    const retiredRoute = { ...normalizedStaleRoute, retired: true as const };

    async function freeAppPort(): Promise<number> {
      const [min, max] = DEFAULT_APP_PORT_RANGE;
      for (let port = min; port <= max; port++) {
        if (await isPortFree(port)) return port;
      }
      throw new Error(`No free port in ${min}-${max}`);
    }

    function randomForPort(port: number): number {
      const [min, max] = DEFAULT_APP_PORT_RANGE;
      return (port - min + 0.5) / (max - min + 1);
    }

    const writeRoutes = (routes: unknown[]) =>
      fs.writeFileSync(path.join(tmpDir, "routes.json"), JSON.stringify(routes));
    const readRaw = () =>
      JSON.parse(fs.readFileSync(path.join(tmpDir, "routes.json"), "utf-8")) as Array<{
        hostname: string;
        pid: number;
        port: number;
        orphanPid?: number;
        orphanStartTime?: string;
        tunnels?: Record<string, { url?: string; pid?: number }>;
      }>;

    it("keeps a stale record out of the active view", () => {
      store.ensureDir();
      writeRoutes([staleRoute]);

      expect(store.loadRoutes()).toEqual([]);
      expect(store.loadRoutes({ includeStale: true })).toEqual([normalizedStaleRoute]);
    });

    it.each([
      { pid: deadPid, retired: undefined, tailscaleFunnel: false },
      { pid: deadPid, retired: undefined, tailscaleFunnel: true },
      { pid: process.pid, retired: true as const, tailscaleFunnel: false },
      { pid: process.pid, retired: true as const, tailscaleFunnel: true },
    ])("does not auto-allocate a retained Tailscale backend port (%j)", async (metadata) => {
      store.ensureDir();
      const shared = { ...staleRoute, ...metadata };
      writeRoutes([shared]);
      const random = vi.spyOn(Math, "random").mockReturnValue(0.3105);
      try {
        // The first random candidate is the now-idle backend port, 4310.
        const { port } = await store.register({ hostnames: [shared.hostname], pid: process.pid });
        expect(port).not.toBe(shared.port);
        expect(store.loadRoutes()[0].port).toBe(port);
        expect(store.findStaleRoutes()).toContainEqual({
          ...normalizedStaleRoute,
          ...metadata,
          retired: true as const,
        });
      } finally {
        random.mockRestore();
      }
    });

    it("does not reuse a retained Tailscale port when the safe range is exhausted", async () => {
      store.ensureDir();
      const shared = { ...staleRoute, port: 4000 };
      const aliases = Array.from({ length: 999 }, (_, i) => ({
        hostname: `alias-${4001 + i}.localhost`,
        port: 4001 + i,
        pid: 0,
      }));
      writeRoutes([shared, ...aliases]);
      const random = vi.spyOn(Math, "random").mockReturnValue(0);
      try {
        await expect(
          store.register({ hostnames: ["private.localhost"], pid: process.pid })
        ).rejects.toThrow("No free port found");
        expect(readRaw()).toEqual([shared, ...aliases]);
      } finally {
        random.mockRestore();
      }
    }, 60_000);

    it.each([false, true])(
      "rejects a fixed retained Tailscale port with force=%s",
      async (force) => {
        store.ensureDir();
        writeRoutes([staleRoute]);
        await expect(
          store.register({
            hostnames: ["private.localhost"],
            pid: process.pid,
            port: staleRoute.port,
            force,
          })
        ).rejects.toThrow("portless prune");
        expect(store.loadRoutes()).toEqual([]);
        expect(readRaw()).toEqual([staleRoute]);
      }
    );

    it("can reuse a Tailscale backend port after its stale record is removed", async () => {
      store.ensureDir();
      const port = await freeAppPort();
      const stale = { ...staleRoute, port };
      writeRoutes([stale]);
      expect(store.removeStaleRoute(stale.hostname, deadPid)).toBe(true);
      const random = vi.spyOn(Math, "random").mockReturnValue(randomForPort(port));
      try {
        const { port: allocated } = await store.register({
          hostnames: ["private.localhost"],
          pid: process.pid,
        });
        expect(allocated).toBe(port);
      } finally {
        random.mockRestore();
      }
    });

    it("can auto-allocate a stale port without Tailscale forwarding", async () => {
      store.ensureDir();
      const port = await freeAppPort();
      const { tailscaleHttpsPort: _, ...unshared } = { ...staleRoute, port };
      writeRoutes([unshared]);
      const random = vi.spyOn(Math, "random").mockReturnValue(randomForPort(port));
      try {
        const { port: allocated } = await store.register({
          hostnames: ["private.localhost"],
          pid: process.pid,
        });
        expect(allocated).toBe(unshared.port);
      } finally {
        random.mockRestore();
      }
    });

    it("keeps the record through register, update, transfer and remove of other routes", async () => {
      store.ensureDir();
      writeRoutes([staleRoute]);

      await store.register({ hostnames: ["other.localhost"], pid: process.pid, port: 4001 });
      store.updateRoute("other.localhost", {
        tunnels: { ngrok: { url: "https://other.ngrok.app" } },
      });
      expect(store.transferRoute("other.localhost", process.pid, process.ppid)).toBe(true);
      store.remove(["other.localhost"], process.ppid);

      expect(readRaw()).toEqual([retiredRoute]);
      expect(store.loadRoutes()).toEqual([]);
    });

    it("keeps the record when the same hostname is registered again", async () => {
      store.ensureDir();
      writeRoutes([staleRoute]);

      await store.register({ hostnames: ["stale.localhost"], pid: process.pid, port: 4999 });

      expect(store.loadRoutes()).toHaveLength(1);
      expect(store.loadRoutes()[0]!.port).toBe(4999);
      expect(readRaw()).toHaveLength(2);
      expect(readRaw()[0]).toMatchObject({
        hostname: "stale.localhost",
        port: 4999,
        pid: process.pid,
      });
      expect(readRaw()[1]).toEqual(retiredRoute);
    });

    it("keeps a retained record inactive after its PID is reused", async () => {
      store.ensureDir();
      writeRoutes([staleRoute]);
      await store.register({ hostnames: ["stale.localhost"], port: 4999, pid: process.pid });

      writeRoutes(
        readRaw().map((route) => (route.pid === deadPid ? { ...route, pid: process.ppid } : route))
      );
      store.remove(["stale.localhost"], process.pid);

      expect(store.loadRoutes()).toEqual([]);
      expect(store.findStaleRoutes()).toHaveLength(1);
    });

    it("returns the active entry first for a legacy file with a stale record first", () => {
      store.ensureDir();
      const live = { hostname: "stale.localhost", port: 4999, pid: process.pid };
      writeRoutes([staleRoute, live]);

      const all = store.loadRoutes({ includeStale: true });
      expect(all).toEqual([live, normalizedStaleRoute]);
      expect(all.find((route) => route.hostname === "stale.localhost")).toEqual(live);
    });

    it("updates the live entry, not the stale record, for a shared hostname", () => {
      store.ensureDir();
      const live = { hostname: "stale.localhost", port: 4999, pid: process.pid };
      writeRoutes([staleRoute, live]);

      store.updateRoute("stale.localhost", {
        tunnels: { ngrok: { url: "https://live.ngrok.app" } },
      });

      const raw = readRaw();
      expect(raw[0]).toEqual({
        ...live,
        tunnels: { ngrok: { url: "https://live.ngrok.app" } },
      });
      expect(raw[1]).toEqual(retiredRoute);
    });

    it("records a verified member only on the matching stale record", () => {
      store.ensureDir();
      writeRoutes([staleRoute]);

      expect(store.recordStaleOrphan({ ...staleRoute, childStartTime: "other" }, 4343, "m")).toBe(
        false
      );
      expect(store.recordStaleOrphan(staleRoute, 4343, "member-start")).toBe(true);

      expect(readRaw()).toEqual([
        { ...retiredRoute, orphanPid: 4343, orphanStartTime: "member-start" },
      ]);
    });

    it("removes only the dead owner's record", () => {
      store.ensureDir();
      const second = { ...staleRoute, hostname: "second.localhost", port: 4311 };
      writeRoutes([staleRoute, second]);

      expect(store.removeStaleRoute("stale.localhost", 111111)).toBe(false);
      expect(store.removeStaleRoute("stale.localhost", deadPid)).toBe(true);
      expect(readRaw()).toEqual([
        { ...normalizedStaleRoute, hostname: "second.localhost", port: 4311, retired: true },
      ]);
    });

    it("drops stale entries without recovery data on the next write", async () => {
      store.ensureDir();
      const plain = { hostname: "plain.localhost", port: 4312, pid: deadPid, registeredAt: 1 };
      writeRoutes([plain]);

      await store.register({ hostnames: ["other.localhost"], pid: process.pid, port: 4001 });

      expect(readRaw().map((route) => route.hostname)).toEqual(["other.localhost"]);
    });

    it("keeps a stale record whose only recovery data is a legacy tunnel pid", async () => {
      store.ensureDir();
      const legacy = {
        hostname: "orphan.localhost",
        port: 4300,
        pid: deadPid,
        ngrokPid: 5252,
        registeredAt: Date.now() - 60_000,
      };
      writeRoutes([legacy]);

      expect(store.findStaleRoutes()).toEqual([
        {
          hostname: "orphan.localhost",
          port: 4300,
          pid: deadPid,
          registeredAt: legacy.registeredAt,
          tunnels: { ngrok: { pid: 5252 } },
        },
      ]);

      await store.register({ hostnames: ["other.localhost"], pid: process.pid, port: 4001 });

      const saved = readRaw().find((route) => route.hostname === "orphan.localhost");
      expect(saved).toEqual({
        hostname: "orphan.localhost",
        port: 4300,
        pid: deadPid,
        registeredAt: legacy.registeredAt,
        tunnels: { ngrok: { pid: 5252 } },
        retired: true,
      });
      expect(saved).not.toHaveProperty("ngrokPid");
    });
  });

  describe("transferRoute", () => {
    it("moves a route to another pid while the caller owns it", async () => {
      await store.register({ hostnames: ["myapp.localhost"], pid: process.pid, port: 4001 });
      expect(store.transferRoute("myapp.localhost", process.pid, process.ppid)).toBe(true);
      const routes = store.loadRoutes();
      expect(routes).toHaveLength(1);
      expect(routes[0].pid).toBe(process.ppid);
      expect(routes[0].port).toBe(4001);
    });

    it("drops sharing URLs, whose tunnels stop with the previous owner", async () => {
      await store.register({ hostnames: ["myapp.localhost"], pid: process.pid, port: 4001 });
      store.updateRoute("myapp.localhost", {
        tunnels: {
          ngrok: { url: "https://abc.ngrok.app", pid: 123 },
          cloudflare: { url: "https://abc.trycloudflare.com", pid: 456 },
        },
        tunnelPending: true,
        tailscaleUrl: "https://dev.tail1234.ts.net",
        tailscaleHttpsPort: 8443,
        tailscaleFunnel: true,
      });
      expect(store.loadRoutes()[0].tunnels).toEqual({
        ngrok: { url: "https://abc.ngrok.app", pid: 123 },
        cloudflare: { url: "https://abc.trycloudflare.com", pid: 456 },
      });
      store.transferRoute("myapp.localhost", process.pid, process.ppid);
      const route = store.loadRoutes()[0];
      expect(route).not.toHaveProperty("tunnels");
      expect(route.tunnelPending).toBeUndefined();
      expect(route.tailscaleUrl).toBeUndefined();
      expect(route.tailscaleHttpsPort).toBeUndefined();
      expect(route.tailscaleFunnel).toBeUndefined();
    });

    it("does not move a route owned by another pid", async () => {
      await store.register({ hostnames: ["myapp.localhost"], pid: process.ppid, port: 4001 });
      expect(store.transferRoute("myapp.localhost", process.pid, 1)).toBe(false);
      expect(store.loadRoutes()[0].pid).toBe(process.ppid);
    });
  });

  describe("concurrent register and lock ownership", () => {
    const lockPath = () => path.join(tmpDir, "routes.lock");
    const ownerPath = () => path.join(lockPath(), "owner");

    function writeLock(pid: number | undefined, ageMs = 0): void {
      fs.mkdirSync(lockPath(), { recursive: true });
      if (pid !== undefined) fs.writeFileSync(ownerPath(), JSON.stringify({ pid }));
      if (ageMs > 0) {
        const when = new Date(Date.now() - ageMs);
        fs.utimesSync(lockPath(), when, when);
      }
    }

    async function exitedPid(): Promise<number> {
      const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
      await new Promise((resolve) => child.on("exit", resolve));
      return child.pid!;
    }

    it.skipIf(process.platform === "win32")(
      "creates private lock and owner files under a group-writable umask",
      async () => {
        const prevUmask = process.umask(0o002);
        const write = vi.mocked(fs.writeFileSync);
        const originalWrite = write.getMockImplementation()!;
        let lockMode: number | undefined;
        let ownerMode: number | undefined;
        write.mockImplementation((target, data, options) => {
          if (typeof target === "number" && ownerMode === undefined && fs.existsSync(ownerPath())) {
            lockMode = fs.statSync(lockPath()).mode & 0o777;
            ownerMode = fs.statSync(ownerPath()).mode & 0o777;
          }
          return originalWrite(target, data, options);
        });
        try {
          await store.register({ hostnames: ["private.localhost"], pid: process.pid, port: 4001 });
          expect(lockMode).toBe(0o700);
          expect(ownerMode).toBe(0o600);
        } finally {
          write.mockImplementation(originalWrite);
          process.umask(prevUmask);
        }
      }
    );

    it.skipIf(process.platform === "win32")(
      "does not truncate a symlink planted as the lock owner",
      async () => {
        const target = path.join(tmpDir, "target");
        fs.writeFileSync(target, "keep");
        store.ensureDir();
        const mkdir = vi.mocked(fs.mkdirSync);
        const originalMkdir = mkdir.getMockImplementation()!;
        mkdir.mockImplementationOnce((directory, options) => {
          const result = originalMkdir(directory, options);
          fs.symlinkSync(target, ownerPath());
          return result;
        });
        try {
          await store.register({ hostnames: ["safe.localhost"], pid: process.pid, port: 4001 });
          expect(fs.readFileSync(target, "utf-8")).toBe("keep");
          expect(store.loadRoutes()[0]?.hostname).toBe("safe.localhost");
        } finally {
          mkdir.mockImplementation(originalMkdir);
        }
      }
    );

    it.skipIf(process.platform === "win32")("does not follow a stale owner symlink", async () => {
      const target = path.join(tmpDir, "target");
      fs.writeFileSync(target, JSON.stringify({ pid: process.pid }));
      writeLock(undefined);
      fs.symlinkSync(target, ownerPath());
      const when = new Date(Date.now() - 20_000);
      fs.utimesSync(lockPath(), when, when);
      await store.register({ hostnames: ["safe.localhost"], pid: process.pid, port: 4001 });
      expect(fs.readFileSync(target, "utf-8")).toBe(JSON.stringify({ pid: process.pid }));
      expect(store.loadRoutes()[0]?.hostname).toBe("safe.localhost");
    });

    it("gives each of 20 concurrent processes its own port", async () => {
      const count = 20;
      const scriptPath = path.join(tmpDir, "worker.mjs");
      const pkgDir = path.resolve(import.meta.dirname, "..");
      const importUrl = pathToFileURL(path.join(pkgDir, "dist", "index.js")).href;
      fs.writeFileSync(
        scriptPath,
        [
          `import { RouteStore } from ${JSON.stringify(importUrl)};`,
          `const [dir, hostname] = process.argv.slice(2);`,
          `const store = new RouteStore(dir);`,
          `try {`,
          `  const { port } = await store.register({ hostnames: [hostname], pid: process.pid });`,
          `  console.log("ok:" + port);`,
          `} catch (e) { console.log("error:" + e.message); process.exit(1); }`,
          `process.stdin.resume();`,
        ].join("\n")
      );

      const occupied: net.Server[] = [];
      try {
        for (let port = 4023; port <= 4999; port++) {
          const server = net.createServer();
          await new Promise<void>((resolve) => {
            server.once("error", () => resolve());
            server.listen(port, "127.0.0.1", () => {
              occupied.push(server);
              resolve();
            });
          });
        }

        const children = Array.from({ length: count }, (_, i) =>
          spawn(process.execPath, [scriptPath, tmpDir, `app${i}.localhost`], {
            stdio: ["pipe", "pipe", "pipe"],
          })
        );
        const outcomes = await Promise.all(
          children.map(
            (child) =>
              new Promise<string>((resolve) => {
                let out = "";
                child.stdout!.on("data", (data: Buffer) => {
                  out += data.toString();
                  if (out.includes("\n")) resolve(out.trim());
                });
                child.on("close", (code) => resolve(out.trim() || `exit:${code}`));
              })
          )
        );
        for (const child of children) child.stdin!.end();

        expect(outcomes.filter((outcome) => !outcome.startsWith("ok:"))).toEqual([]);
        const saved = JSON.parse(fs.readFileSync(store.getRoutesPath(), "utf-8")) as {
          port: number;
        }[];
        expect(saved).toHaveLength(count);
        expect(new Set(saved.map((route) => route.port)).size).toBe(count);
      } finally {
        for (const server of occupied) server.close();
      }
    }, 60_000);

    it.each([
      ["win32", "EPERM", true],
      ["linux", "EPERM", false],
      ["win32", "EACCES", false],
    ])("handles %s lock creation error %s", async (platform, code, retries) => {
      const mkdir = vi.mocked(fs.mkdirSync);
      const realMkdir = mkdir.getMockImplementation()!;
      const originalPlatform = process.platform;
      mkdir.mockImplementationOnce(() => {
        throw Object.assign(new Error("lock creation failed"), { code });
      });
      Object.defineProperty(process, "platform", { value: platform });
      const register = store.register({
        hostnames: ["retry.localhost"],
        pid: process.pid,
        port: 4001,
      });
      try {
        if (retries) {
          await expect(register).resolves.toMatchObject({ port: 4001, killedPids: [] });
          expect(store.loadRoutes()).toEqual([
            expect.objectContaining({ hostname: "retry.localhost", port: 4001 }),
          ]);
          expect(fs.existsSync(lockPath())).toBe(false);
        } else {
          await expect(register).rejects.toThrow("Failed to acquire route lock");
          expect(fs.existsSync(store.getRoutesPath())).toBe(false);
        }
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform });
        mkdir.mockReset();
        mkdir.mockImplementation(realMkdir);
      }
    });

    it("never allocates a port a live alias holds", async () => {
      const aliases = Array.from({ length: 999 }, (_, i) => ({
        hostname: `alias-${4001 + i}.localhost`,
        port: 4001 + i,
        pid: 0,
      }));
      store.ensureDir();
      fs.writeFileSync(store.getRoutesPath(), JSON.stringify(aliases));

      const { port } = await store.register({ hostnames: ["app.localhost"], pid: process.pid });
      expect(port).toBe(4000);
      expect(store.loadRoutes().find((route) => route.hostname === "app.localhost")?.port).toBe(
        4000
      );
    }, 60_000);

    it("does not reclaim a lock held by a live process", async () => {
      writeLock(process.pid, 20_000);
      await expect(
        store.register({ hostnames: ["waiting.localhost"], pid: process.pid, port: 4001 })
      ).rejects.toThrow("Failed to acquire route lock");
      expect(store.loadRoutes()).toEqual([]);
    }, 40_000);

    it("reclaims a lock whose holder is dead", async () => {
      writeLock(await exitedPid(), 20_000);
      const { port } = await store.register({
        hostnames: ["recovered.localhost"],
        pid: process.pid,
        port: 4001,
      });
      expect(port).toBe(4001);
      expect(store.loadRoutes().map((route) => route.hostname)).toEqual(["recovered.localhost"]);
    }, 30_000);

    it("reclaims a lock with no owner file", async () => {
      writeLock(undefined, 20_000);
      const { port } = await store.register({
        hostnames: ["recovered.localhost"],
        pid: process.pid,
        port: 4001,
      });
      expect(port).toBe(4001);
      expect(store.loadRoutes().map((route) => route.hostname)).toEqual(["recovered.localhost"]);
    }, 30_000);

    it("survives sustained lock contention that defeats a naive retry strategy", async () => {
      store.ensureDir();
      const holder = spawn(
        process.execPath,
        [
          "-e",
          [
            `const fs = require("fs");`,
            `const path = require("path");`,
            `const lockPath = ${JSON.stringify(lockPath())};`,
            `fs.mkdirSync(lockPath, { recursive: true });`,
            `fs.writeFileSync(path.join(lockPath, "owner"), JSON.stringify({ pid: process.pid }));`,
            `console.log("holding");`,
            `setTimeout(() => { try { fs.rmSync(lockPath, { recursive: true }); } catch {} }, 1500);`,
          ].join("\n"),
        ],
        { stdio: ["ignore", "pipe", "pipe"] }
      );
      await new Promise<void>((resolve) => {
        holder.stdout!.on("data", (data: Buffer) => {
          if (data.toString().includes("holding")) resolve();
        });
      });

      const { port } = await store.register({
        hostnames: ["contended.localhost"],
        pid: process.pid,
        port: 5000,
      });

      holder.kill("SIGTERM");
      expect(port).toBe(5000);
      expect(store.loadRoutes().map((route) => route.hostname)).toEqual(["contended.localhost"]);
    }, 10_000);
  });

  it("watches successive atomic route replacements", async () => {
    let notify: (() => void) | undefined;
    const stop = store.watch(() => notify?.());
    try {
      for (const port of [4001, 4002]) {
        const changed = new Promise<void>((resolve) => {
          notify = resolve;
        });
        await store.register({ hostnames: ["watch.localhost"], pid: process.pid, port });
        await changed;
        expect(store.loadRoutes()[0]?.port).toBe(port);
      }
    } finally {
      stop();
    }
  });

  describe("route metadata", () => {
    it("persists and loads tailscale fields via updateRoute", async () => {
      await store.register({ hostnames: ["myapp.localhost"], pid: process.pid, port: 4123 });
      store.updateRoute("myapp.localhost", {
        tailscaleUrl: "https://devbox.example.ts.net",
        tailscaleHttpsPort: 443,
      });
      const routes = store.loadRoutes();
      expect(routes).toHaveLength(1);
      expect(routes[0].tailscaleUrl).toBe("https://devbox.example.ts.net");
      expect(routes[0].tailscaleHttpsPort).toBe(443);
      expect(routes[0].tailscaleFunnel).toBeUndefined();
    });

    it("persists funnel flag via updateRoute", async () => {
      await store.register({ hostnames: ["api.localhost"], pid: process.pid, port: 4456 });
      store.updateRoute("api.localhost", {
        tailscaleUrl: "https://devbox.example.ts.net:8443",
        tailscaleHttpsPort: 8443,
        tailscaleFunnel: true,
      });
      const routes = store.loadRoutes();
      expect(routes).toHaveLength(1);
      expect(routes[0].tailscaleFunnel).toBe(true);
    });

    it("updateRoute keeps the original registeredAt", async () => {
      await store.register({ hostnames: ["myapp.localhost"], pid: process.pid, port: 4123 });
      const registeredAt = store.loadRoutes()[0].registeredAt;
      store.updateRoute("myapp.localhost", {
        tailscaleUrl: "https://devbox.example.ts.net",
      });
      const routes = store.loadRoutes();
      expect(routes[0].tailscaleUrl).toBe("https://devbox.example.ts.net");
      expect(routes[0].registeredAt).toBe(registeredAt);
    });

    it("loads routes with and without registeredAt unchanged (backward compat)", () => {
      const routes = [
        { hostname: "old.localhost", port: 4001, pid: process.pid },
        { hostname: "new.localhost", port: 4002, pid: process.pid, registeredAt: 1700000000000 },
        { hostname: "odd.localhost", port: 4003, pid: process.pid, registeredAt: "yesterday" },
      ];
      store.ensureDir();
      fs.writeFileSync(store.getRoutesPath(), JSON.stringify(routes));
      expect(store.loadRoutes()).toEqual(routes);
    });

    it("updateRoute is a no-op for nonexistent hostname", async () => {
      await store.register({ hostnames: ["myapp.localhost"], pid: process.pid, port: 4123 });
      store.updateRoute("noexist.localhost", {
        tailscaleUrl: "https://devbox.example.ts.net",
      });
      const routes = store.loadRoutes();
      expect(routes).toHaveLength(1);
      expect(routes[0].tailscaleUrl).toBeUndefined();
    });

    it("merges one tunnel without clobbering another", async () => {
      await store.register({ hostnames: ["myapp.localhost"], pid: process.pid, port: 4123 });
      store.updateRoute("myapp.localhost", {
        tunnels: {
          ngrok: { url: "https://abc123.ngrok.app", pid: 12345 },
          cloudflare: { url: "https://quick.trycloudflare.com", pid: 6789 },
        },
      });
      store.updateRoute("myapp.localhost", {
        tunnels: { ngrok: { url: "https://new.ngrok.app", pid: 23456 } },
      });

      const expected = {
        ngrok: { url: "https://new.ngrok.app", pid: 23456 },
        cloudflare: { url: "https://quick.trycloudflare.com", pid: 6789 },
      };
      expect(store.loadRoutes()[0].tunnels).toEqual(expected);
      const raw = JSON.parse(fs.readFileSync(store.getRoutesPath(), "utf-8")) as Array<
        Record<string, unknown>
      >;
      expect(raw[0].tunnels).toEqual(expected);
      expect(raw[0]).not.toHaveProperty("ngrokUrl");
      expect(raw[0]).not.toHaveProperty("cloudflarePid");
    });

    it("clears one tunnel, drops the map when the last one goes, and clears all at once", async () => {
      await store.register({ hostnames: ["myapp.localhost"], pid: process.pid, port: 4123 });
      store.updateRoute("myapp.localhost", {
        tunnels: {
          ngrok: { url: "https://abc123.ngrok.app", pid: 12345 },
          cloudflare: { url: "https://quick.trycloudflare.com", pid: 6789 },
        },
      });

      store.updateRoute("myapp.localhost", { tunnels: { ngrok: null } });
      expect(store.loadRoutes()[0].tunnels).toEqual({
        cloudflare: { url: "https://quick.trycloudflare.com", pid: 6789 },
      });

      store.updateRoute("myapp.localhost", { tunnels: { cloudflare: null } });
      expect(store.loadRoutes()[0]).not.toHaveProperty("tunnels");

      store.updateRoute("myapp.localhost", { tunnels: { ngrok: { pid: 1 }, netbird: { pid: 2 } } });
      store.updateRoute("myapp.localhost", { tunnels: null });
      expect(store.loadRoutes()[0]).not.toHaveProperty("tunnels");
    });
  });

  describe("route origin", () => {
    it("persists cwd, worktreeRoot and branch and omits absent ones", async () => {
      const appDir = path.join(tmpDir, "app");
      fs.mkdirSync(appDir);
      await store.register({
        hostnames: ["app.localhost"],
        pid: process.pid,
        port: 4001,
        cwd: appDir,
        worktreeRoot: tmpDir,
        branch: "feature/login",
      });
      await store.register({
        hostnames: ["bare.localhost"],
        pid: process.pid,
        port: 4002,
        branch: "",
      });

      if (process.platform !== "win32") {
        expect(fs.statSync(store.getRoutesPath()).mode & 0o777).toBe(0o600);
      }

      const raw = JSON.parse(fs.readFileSync(store.getRoutesPath(), "utf-8")) as Array<{
        hostname: string;
        [key: string]: unknown;
      }>;
      const app = raw.find((entry) => entry.hostname === "app.localhost");
      expect(app).toMatchObject({ cwd: appDir, worktreeRoot: tmpDir, branch: "feature/login" });
      const bare = raw.find((entry) => entry.hostname === "bare.localhost");
      expect(bare).toBeDefined();
      expect(bare).not.toHaveProperty("cwd");
      expect(bare).not.toHaveProperty("worktreeRoot");
      expect(bare).not.toHaveProperty("branch");
      expect(store.findActiveRoute("app.localhost")).toMatchObject({
        cwd: appDir,
        worktreeRoot: tmpDir,
        branch: "feature/login",
      });
    });

    it("skips stored entries with non-string or empty origin fields", () => {
      const valid = {
        hostname: "valid.localhost",
        port: 4001,
        pid: process.pid,
        cwd: tmpDir,
        worktreeRoot: tmpDir,
        branch: "main",
      };
      const plain = { hostname: "plain.localhost", port: 4002, pid: process.pid };
      const routes = [
        valid,
        plain,
        { ...valid, hostname: "cwd-number.localhost", cwd: 42 },
        { ...valid, hostname: "cwd-empty.localhost", cwd: "" },
        { ...valid, hostname: "worktree-empty.localhost", worktreeRoot: "" },
        { ...valid, hostname: "branch-number.localhost", branch: 7 },
      ];
      store.ensureDir();
      fs.writeFileSync(store.getRoutesPath(), JSON.stringify(routes));
      expect(store.loadRoutes()).toEqual([valid, plain]);
    });
  });

  describe("RouteConflictError", () => {
    const conflictFor = async (input: Parameters<RouteStore["register"]>[0]): Promise<unknown> => {
      try {
        await store.register(input);
        return undefined;
      } catch (err) {
        return err;
      }
    };

    it("carries the stored route and the state it was in", async () => {
      const appDir = path.join(tmpDir, "app");
      fs.mkdirSync(appDir);
      await store.register({
        hostnames: ["app.localhost"],
        pid: process.pid,
        port: 4001,
        cwd: appDir,
        worktreeRoot: tmpDir,
        branch: "main",
      });

      const active = await conflictFor({
        hostnames: ["app.localhost"],
        pid: process.ppid,
        port: 4002,
      });
      expect(active).toBeInstanceOf(RouteConflictError);
      expect((active as RouteConflictError).state).toBe("active");
      expect((active as RouteConflictError).route).toMatchObject({
        hostname: "app.localhost",
        port: 4001,
        pid: process.pid,
        cwd: appDir,
        worktreeRoot: tmpDir,
        branch: "main",
      });

      fs.rmSync(appDir, { recursive: true });
      const missing = await conflictFor({
        hostnames: ["app.localhost"],
        pid: process.ppid,
        port: 4002,
      });
      expect(missing).toBeInstanceOf(RouteConflictError);
      expect((missing as RouteConflictError).state).toBe("live-missing-dir");
      expect((missing as RouteConflictError).route.cwd).toBe(appDir);
    });
  });

  describe("findActiveRoute", () => {
    it("returns the live route for a hostname", async () => {
      await store.register({
        hostnames: ["app.localhost"],
        pid: process.pid,
        port: 4001,
        cwd: tmpDir,
      });

      expect(store.findActiveRoute("app.localhost")).toMatchObject({
        hostname: "app.localhost",
        port: 4001,
      });
      expect(store.findActiveRoute("missing.localhost")).toBeUndefined();
    });

    it("keeps a live route whose directory was deleted", async () => {
      const appDir = path.join(tmpDir, "app");
      fs.mkdirSync(appDir);
      await store.register({
        hostnames: ["app.localhost"],
        pid: process.pid,
        port: 4001,
        cwd: appDir,
      });
      fs.rmSync(appDir, { recursive: true });

      expect(store.findActiveRoute("app.localhost")).toMatchObject({
        hostname: "app.localhost",
        cwd: appDir,
      });
    });

    it("ignores dead and retired routes", () => {
      store.ensureDir();
      fs.writeFileSync(
        store.getRoutesPath(),
        JSON.stringify([
          { hostname: "dead.localhost", port: 4002, pid: 999999 },
          { hostname: "retired.localhost", port: 4003, pid: process.pid, retired: true },
        ])
      );
      expect(store.findActiveRoute("dead.localhost")).toBeUndefined();
      expect(store.findActiveRoute("retired.localhost")).toBeUndefined();
    });

    it("throws RoutesFileError for a corrupt routes file", () => {
      store.ensureDir();
      fs.writeFileSync(store.getRoutesPath(), "not json");
      expect(() => store.findActiveRoute("app.localhost")).toThrow(RoutesFileError);
      expect(fs.readFileSync(store.getRoutesPath(), "utf-8")).toBe("not json");
    });

    it("returns undefined when the state directory does not exist", () => {
      const missingStore = new RouteStore(path.join(tmpDir, "missing", "state"));
      expect(missingStore.findActiveRoute("app.localhost")).toBeUndefined();
    });

    it("throws when routes.json is not a regular file", () => {
      store.ensureDir();
      fs.mkdirSync(store.getRoutesPath());
      expect(() => store.findActiveRoute("app.localhost")).toThrow(
        /Refusing non-regular file|Could not read routes file/
      );
    });

    it.skipIf(process.platform === "win32")(
      "throws when the state directory cannot be trusted",
      async () => {
        await store.register({ hostnames: ["app.localhost"], pid: process.pid, port: 4001 });
        fs.chmodSync(tmpDir, 0o777);
        try {
          expect(() => store.findActiveRoute("app.localhost")).toThrow(
            /Cannot use state directory/
          );
        } finally {
          fs.chmodSync(tmpDir, 0o755);
        }
      }
    );
  });

  describe("inspectForPrune", () => {
    it("reports nothing for an empty table", () => {
      expect(store.inspectForPrune()).toEqual({ stale: [], missingDir: [] });
    });

    it("splits dead shares from live routes whose directory is gone", () => {
      const appDir = path.join(tmpDir, "app");
      fs.mkdirSync(appDir);
      store.ensureDir();
      const routes = [
        { hostname: "active.localhost", port: 4001, pid: process.pid, cwd: appDir },
        {
          hostname: "missing.localhost",
          port: 4002,
          pid: process.pid,
          cwd: path.join(tmpDir, "gone"),
        },
        { hostname: "dead.localhost", port: 4003, pid: 999999 },
        { hostname: "shared.localhost", port: 4004, pid: 999999, tailscaleHttpsPort: 8443 },
        {
          hostname: "retired.localhost",
          port: 4005,
          pid: process.pid,
          retired: true,
          tailscaleHttpsPort: 8444,
        },
      ];
      fs.writeFileSync(store.getRoutesPath(), JSON.stringify(routes));

      const { stale, missingDir } = store.inspectForPrune();
      expect(stale.map((route) => route.hostname)).toEqual([
        "dead.localhost",
        "shared.localhost",
        "retired.localhost",
      ]);
      expect(missingDir.map((route) => route.hostname)).toEqual(["missing.localhost"]);
      expect(JSON.parse(fs.readFileSync(store.getRoutesPath(), "utf-8"))).toEqual(routes);
    });
  });

  describe("app port strategies", () => {
    it("allocates from the bottom of the range and advances past held ports", async () => {
      const range: readonly [number, number] = [24345, 24346];
      const first = await store.register({
        hostnames: ["one.localhost"],
        pid: process.pid,
        strategy: "sequential",
        range,
      });
      const second = await store.register({
        hostnames: ["two.localhost"],
        pid: process.pid,
        strategy: "sequential",
        range,
      });
      expect(first.port).toBe(24345);
      expect(second.port).toBe(24346);
    });

    it("skips a port held by a bound socket", async () => {
      const server = net.createServer();
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const heldPort = (server.address() as net.AddressInfo).port;
      try {
        const { port } = await store.register({
          hostnames: ["app.localhost"],
          pid: process.pid,
          strategy: "sequential",
          range: [heldPort, heldPort + 5],
        });
        expect(port).toBeGreaterThan(heldPort);
        expect(port).toBeLessThanOrEqual(heldPort + 5);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("treats blocked ports as unavailable", async () => {
      await expect(
        store.register({
          hostnames: ["app.localhost"],
          pid: process.pid,
          strategy: "sequential",
          range: [6665, 6665],
        })
      ).rejects.toThrow("No free port found in range 6665-6665");
    });

    it("keeps a hostname on the same port across runs", async () => {
      const range: readonly [number, number] = [24400, 24450];
      const first = await store.register({
        hostnames: ["app.localhost"],
        pid: process.pid,
        strategy: "stable",
        range,
      });

      const raw = JSON.parse(fs.readFileSync(store.getRoutesPath(), "utf-8")) as Array<{
        pid: number;
      }>;
      fs.writeFileSync(
        store.getRoutesPath(),
        JSON.stringify(raw.map((entry) => ({ ...entry, pid: 999999 })))
      );

      const second = await store.register({
        hostnames: ["app.localhost"],
        pid: process.pid,
        strategy: "stable",
        range,
      });
      expect(second.port).toBe(first.port);
      expect(second.killedPids).toEqual([]);
    });

    it("moves a stable hostname off a port another route holds", async () => {
      const range: readonly [number, number] = [24400, 24450];
      const preferred = await store.register({
        hostnames: ["b.localhost"],
        pid: process.pid,
        strategy: "stable",
        range,
      });
      store.remove(["b.localhost"]);
      await store.register({ hostnames: ["held.localhost"], pid: 0, port: preferred.port });

      const moved = await store.register({
        hostnames: ["b.localhost"],
        pid: process.pid,
        strategy: "stable",
        range,
      });
      expect(moved.port).not.toBe(preferred.port);
      expect(moved.port).toBeGreaterThanOrEqual(range[0]);
      expect(moved.port).toBeLessThanOrEqual(range[1]);
    });

    it("gives distinct hostnames distinct ports in a shared stable range", async () => {
      const range: readonly [number, number] = [24400, 24450];
      const ports: number[] = [];
      for (const hostname of ["alpha.localhost", "beta.localhost", "gamma.localhost"]) {
        const { port } = await store.register({
          hostnames: [hostname],
          pid: process.pid,
          strategy: "stable",
          range,
        });
        ports.push(port);
      }
      expect(new Set(ports).size).toBe(3);
    });

    it("keeps random allocations inside a custom range", async () => {
      const { port } = await store.register({
        hostnames: ["app.localhost"],
        pid: process.pid,
        strategy: "random",
        range: [24500, 24505],
      });
      expect(port).toBeGreaterThanOrEqual(24500);
      expect(port).toBeLessThanOrEqual(24505);
    });

    it("reports the exhausted range and leaves storage untouched", async () => {
      store.ensureDir();
      const held = Array.from({ length: 6 }, (_, i) => ({
        hostname: `held-${i}.localhost`,
        port: 24500 + i,
        pid: 0,
      }));
      fs.writeFileSync(store.getRoutesPath(), JSON.stringify(held));

      await expect(
        store.register({
          hostnames: ["app.localhost"],
          pid: process.pid,
          strategy: "random",
          range: [24500, 24505],
        })
      ).rejects.toThrow("No free port found in range 24500-24505");
      expect(store.loadRoutes()).toEqual(held);
    });
  });

  describe("single-port range held by a live owner", () => {
    function isAlive(pid: number): boolean {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }

    async function spawnListener(
      options: { drainOnTerm?: boolean } = {}
    ): Promise<{ pid: number; port: number; stop: () => Promise<void> }> {
      const signalScript = options.drainOnTerm
        ? ['process.on("SIGTERM", () => server.close());', "setInterval(() => {}, 1000);"]
        : ['process.on("SIGTERM", () => server.close(() => process.exit(0)));'];
      const child = spawn(
        process.execPath,
        [
          "-e",
          [
            'const net = require("node:net");',
            "const server = net.createServer();",
            ...signalScript,
            'server.listen(0, "127.0.0.1", () => process.stdout.write(String(server.address().port)));',
          ].join("\n"),
        ],
        { stdio: ["ignore", "pipe", "ignore"] }
      );
      const port = await new Promise<number>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code) => reject(new Error(`listener exited with code ${code}`)));
        child.stdout!.once("data", (chunk: Buffer) => resolve(Number(chunk.toString("utf-8"))));
      });
      return {
        pid: child.pid!,
        port,
        stop: async () => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          child.kill(options.drainOnTerm ? "SIGKILL" : "SIGTERM");
          await new Promise<void>((resolve) => child.once("exit", () => resolve()));
        },
      };
    }

    async function spawnTunnel(): Promise<{ pid: number; stop: () => Promise<void> }> {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
        stdio: "ignore",
      });
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("spawn", () => resolve());
      });
      return {
        pid: child.pid!,
        stop: async () => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          child.kill("SIGTERM");
          await new Promise<void>((resolve) => child.once("exit", () => resolve()));
        },
      };
    }

    it("reports the hostname conflict instead of an exhausted range", async () => {
      const owner = await spawnListener();
      try {
        await store.register({ hostnames: ["app.localhost"], pid: owner.pid, port: owner.port });
        await expect(
          store.register({
            hostnames: ["app.localhost"],
            pid: process.pid,
            strategy: "sequential",
            range: [owner.port, owner.port],
          })
        ).rejects.toThrow(RouteConflictError);
        expect(store.loadRoutes()).toMatchObject([
          { hostname: "app.localhost", port: owner.port, pid: owner.pid },
        ]);
      } finally {
        await owner.stop();
      }
    });

    it("stops the owner and reclaims its port with force", async () => {
      const owner = await spawnListener();
      try {
        await store.register({ hostnames: ["app.localhost"], pid: owner.pid, port: owner.port });
        const taken = await store.register({
          hostnames: ["app.localhost"],
          pid: process.pid,
          strategy: "sequential",
          range: [owner.port, owner.port],
          force: true,
        });
        expect(taken.port).toBe(owner.port);
        expect(taken.killedPids).toContain(owner.pid);
        expect(store.loadRoutes()).toEqual([
          expect.objectContaining({
            hostname: "app.localhost",
            port: owner.port,
            pid: process.pid,
          }),
        ]);
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(isAlive(owner.pid)).toBe(false);
      } finally {
        await owner.stop();
      }
    });

    it.skipIf(process.platform === "win32")(
      "does not reuse a port while the signaled owner drains",
      async () => {
        const owner = await spawnListener({ drainOnTerm: true });
        try {
          await store.register({ hostnames: ["app.localhost"], pid: owner.pid, port: owner.port });
          await expect(
            store.register({
              hostnames: ["app.localhost"],
              pid: process.pid,
              strategy: "sequential",
              range: [owner.port, owner.port],
              force: true,
            })
          ).rejects.toThrow(`No free port found in range ${owner.port}-${owner.port}`);
          expect(isAlive(owner.pid)).toBe(true);
          expect(store.loadRoutes({ includeStale: true })).toEqual([
            expect.objectContaining({
              hostname: "app.localhost",
              port: owner.port,
              pid: owner.pid,
            }),
          ]);
        } finally {
          await owner.stop();
        }
      }
    );

    it("does not reuse the port while a recorded tunnel runs", async () => {
      const owner = await spawnListener();
      const tunnel = await spawnTunnel();
      try {
        await store.register({ hostnames: ["app.localhost"], pid: owner.pid, port: owner.port });
        store.updateRoute("app.localhost", { tunnels: { ngrok: { pid: tunnel.pid } } });
        await expect(
          store.register({
            hostnames: ["app.localhost"],
            pid: process.pid,
            strategy: "sequential",
            range: [owner.port, owner.port],
            force: true,
          })
        ).rejects.toThrow(`No free port found in range ${owner.port}-${owner.port}`);
        expect(isAlive(tunnel.pid)).toBe(true);
        expect(isAlive(owner.pid)).toBe(true);
        await tunnel.stop();
        await owner.stop();
        const taken = await store.register({
          hostnames: ["app.localhost"],
          pid: process.pid,
          strategy: "sequential",
          range: [owner.port, owner.port],
        });
        expect(taken.port).toBe(owner.port);
        expect(store.loadRoutes()).toEqual([
          expect.objectContaining({
            hostname: "app.localhost",
            port: owner.port,
            pid: process.pid,
          }),
        ]);
      } finally {
        await tunnel.stop();
        await owner.stop();
      }
    });

    it("leaves the owner running while its tunnel is only starting", async () => {
      const owner = await spawnListener();
      try {
        await store.register({ hostnames: ["app.localhost"], pid: owner.pid, port: owner.port });
        store.updateRoute("app.localhost", { tunnelPending: true });
        await expect(
          store.register({
            hostnames: ["app.localhost"],
            pid: process.pid,
            strategy: "sequential",
            range: [owner.port, owner.port],
            force: true,
          })
        ).rejects.toThrow(`No free port found in range ${owner.port}-${owner.port}`);
        expect(isAlive(owner.pid)).toBe(true);
        expect(store.loadRoutes({ includeStale: true })).toEqual([
          expect.objectContaining({
            hostname: "app.localhost",
            port: owner.port,
            pid: owner.pid,
            tunnelPending: true,
          }),
        ]);
        store.updateRoute("app.localhost", { tunnelPending: null });
        const taken = await store.register({
          hostnames: ["app.localhost"],
          pid: process.pid,
          strategy: "sequential",
          range: [owner.port, owner.port],
          force: true,
        });
        expect(taken.port).toBe(owner.port);
        expect(isAlive(owner.pid)).toBe(false);
      } finally {
        await owner.stop();
      }
    });

    it("keeps a removed port reserved until its recorded tunnel exits", async () => {
      const owner = await spawnListener();
      const tunnel = await spawnTunnel();
      try {
        await store.register({ hostnames: ["app.localhost"], pid: owner.pid, port: owner.port });
        store.updateRoute("app.localhost", { tunnels: { ngrok: { pid: tunnel.pid } } });
        store.remove(["app.localhost"], owner.pid);
        expect(store.loadRoutes()).toEqual([]);
        await owner.stop();
        await expect(
          store.register({
            hostnames: ["app.localhost"],
            pid: process.pid,
            strategy: "sequential",
            range: [owner.port, owner.port],
          })
        ).rejects.toThrow(`No free port found in range ${owner.port}-${owner.port}`);
        expect(isAlive(tunnel.pid)).toBe(true);
        await tunnel.stop();
        const taken = await store.register({
          hostnames: ["app.localhost"],
          pid: process.pid,
          strategy: "sequential",
          range: [owner.port, owner.port],
        });
        expect(taken.port).toBe(owner.port);
        expect(store.loadRoutes()).toEqual([
          expect.objectContaining({
            hostname: "app.localhost",
            port: owner.port,
            pid: process.pid,
          }),
        ]);
      } finally {
        await tunnel.stop();
        await owner.stop();
      }
    });
  });
});

describe("classifyRoute", () => {
  let workDir: string;

  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-classify-"));
  });

  afterEach(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  const route = (
    overrides: { pid?: number; cwd?: string; retired?: true; tailscaleHttpsPort?: number } = {}
  ): RouteMapping => {
    const entry: RouteMapping = {
      hostname: "app.localhost",
      port: 4000,
      pid: overrides.pid ?? process.pid,
    };
    if (overrides.cwd !== undefined) entry.cwd = overrides.cwd;
    if (overrides.retired !== undefined) entry.retired = overrides.retired;
    if (overrides.tailscaleHttpsPort !== undefined) {
      entry.tailscaleHttpsPort = overrides.tailscaleHttpsPort;
    }
    return entry;
  };

  it("returns active for a live route whose directory exists", () => {
    expect(classifyRoute(route({ cwd: workDir }))).toBe("active");
  });

  it("returns active for a live route with no recorded directory", () => {
    expect(classifyRoute(route())).toBe("active");
  });

  it("returns active for a static alias even when its directory is gone", () => {
    expect(classifyRoute(route({ pid: 0, cwd: path.join(workDir, "gone") }))).toBe("active");
  });

  it("returns live-missing-dir once the recorded directory is deleted", () => {
    const appDir = path.join(workDir, "app");
    fs.mkdirSync(appDir);
    expect(classifyRoute(route({ cwd: appDir }))).toBe("active");
    fs.rmSync(appDir, { recursive: true });
    expect(classifyRoute(route({ cwd: appDir }))).toBe("live-missing-dir");
  });

  it("returns live-missing-dir when the recorded path sits below a file", () => {
    const file = path.join(workDir, "file");
    fs.writeFileSync(file, "");
    expect(classifyRoute(route({ cwd: path.join(file, "app") }))).toBe("live-missing-dir");
  });

  it("returns live-missing-dir when a file replaces the recorded directory", () => {
    const appDir = path.join(workDir, "app");
    fs.mkdirSync(appDir);
    expect(classifyRoute(route({ cwd: appDir }))).toBe("active");
    fs.rmSync(appDir, { recursive: true });
    fs.writeFileSync(appDir, "");
    expect(classifyRoute(route({ cwd: appDir }))).toBe("live-missing-dir");
  });

  it("returns dead for a dead or retired owner without a share", () => {
    expect(classifyRoute(route({ pid: 999999 }))).toBe("dead");
    expect(classifyRoute(route({ retired: true, cwd: workDir }))).toBe("dead");
  });

  it("returns stale-with-share for a dead or retired owner with a share", () => {
    expect(classifyRoute(route({ pid: 999999, tailscaleHttpsPort: 8443 }))).toBe(
      "stale-with-share"
    );
    expect(classifyRoute(route({ retired: true, tailscaleHttpsPort: 8443 }))).toBe(
      "stale-with-share"
    );
  });
});

describe("portCandidates", () => {
  const range: readonly [number, number] = [4000, 4003];

  it("scans a sequential range from the bottom", () => {
    expect([...portCandidates("sequential", range, "app.localhost")]).toEqual([
      4000, 4001, 4002, 4003,
    ]);
  });

  it("yields every stable port exactly once in a repeatable order", () => {
    const ports = [...portCandidates("stable", range, "app.localhost")];
    expect([...ports].sort((a, b) => a - b)).toEqual([4000, 4001, 4002, 4003]);
    expect(ports).toEqual([...portCandidates("stable", range, "app.localhost")]);
  });

  it("keeps random candidates inside the range before scanning it linearly", () => {
    const ports = [...portCandidates("random", range, "app.localhost")];
    expect(ports.length).toBeGreaterThan(4);
    expect(ports.every((port) => port >= 4000 && port <= 4003)).toBe(true);
    expect(ports.slice(-4)).toEqual([4000, 4001, 4002, 4003]);
  });
});
