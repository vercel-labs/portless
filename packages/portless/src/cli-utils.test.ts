import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as utils from "./utils.js";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  augmentedPath,
  buildProxyStartConfig,
  canBindWithoutRoot,
  collectPortlessEnvArgs,
  FALLBACK_PROXY_PORT,
  INTERNAL_LAN_IP_FLAG,
  LEGACY_SYSTEM_STATE_DIR,
  PRIVILEGED_PORT_THRESHOLD,
  canBindProxyPort,
  RISKY_TLDS,
  USER_STATE_DIR,
  discoverState,
  getDefaultPort,
  getDefaultTld,
  getDefaultTlds,
  getProtocolPort,
  getRiskyTldReason,
  isHttpsEnvDisabled,
  isUnprivilegedEnvEnabled,
  appHostUnavailableHint,
  checkAppHostBindable,
  findSelfDaemonizedListener,
  isPortListening,
  isProxyRunning,
  probeBindAddress,
  proxySupportsLazyRoutes,
  proxySupportsRouteBindHost,
  inspectProxy,
  toProxyStatus,
  reportHostsSync,
  triggerHostsSync,
  syncHostsWithWarning,
  listenOnProxyInterface,
  inspectProcessCommand,
  matchWindowsCommandLine,
  resolveWindowsSpawn,
  parsePidFromNetstat,
  parseListenerPidsFromNetstat,
  parseBsdNetstatListeners,
  parseLsofListeners,
  judgeBsdListeners,
  portListenerOwner,
  resolveStateDir,
  ownedProcessIds,
  getProcessStartTime,
  stopProcessGroup,
  spawnCommand,
} from "./cli-utils.js";
import {
  IPV4_LAN_PROXY_HOST,
  IPV4_LOOPBACK_PROXY_HOST,
  IPV6_LAN_PROXY_HOST,
  IPV6_LOOPBACK_PROXY_HOST,
  getProxyBindTargets,
} from "./proxy-mode.js";
import { DEFAULT_TLD, ProxyState, STATE_FILE, parseTldList, validateTld } from "./proxy-state.js";
describe("proxy listener interface", () => {
  it("uses only IPv4 and IPv6 loopback in loopback mode", () => {
    expect(getProxyBindTargets("loopback")).toEqual([
      { host: IPV4_LOOPBACK_PROXY_HOST },
      { host: IPV6_LOOPBACK_PROXY_HOST, ipv6Only: true },
    ]);
  });

  it("uses IPv4 and IPv6 unspecified addresses in wildcard mode", () => {
    expect(getProxyBindTargets("wildcard")).toEqual([
      { host: IPV4_LAN_PROXY_HOST },
      { host: IPV6_LAN_PROXY_HOST, ipv6Only: true },
    ]);
  });

  it("binds IPv4 loopback outside LAN mode", async () => {
    const target = getProxyBindTargets("loopback")[0]!;

    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      listenOnProxyInterface(server, 0, target, resolve);
    });

    try {
      const address = server.address();
      expect(address && typeof address !== "string" ? address.address : null).toBe("127.0.0.1");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("binds IPv6 loopback outside LAN mode when available", async (ctx) => {
    const target = getProxyBindTargets("loopback")[1]!;

    const server = net.createServer();
    const ipv6Available = await new Promise<boolean>((resolve, reject) => {
      server.once("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "EAFNOSUPPORT" || err.code === "EADDRNOTAVAIL") {
          resolve(false);
        } else {
          reject(err);
        }
      });
      listenOnProxyInterface(server, 0, target, () => resolve(true));
    });
    if (!ipv6Available) return ctx.skip();

    try {
      const address = server.address();
      expect(address && typeof address !== "string" ? address.address : null).toBe("::1");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("binds the IPv4 unspecified address in LAN mode", async () => {
    const target = getProxyBindTargets("wildcard")[0]!;

    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      listenOnProxyInterface(server, 0, target, resolve);
    });

    try {
      const address = server.address();
      expect(address && typeof address !== "string" ? address.address : null).toBe("0.0.0.0");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("augmentedPath (issue #241)", () => {
  const nodeDir = path.dirname(process.execPath);
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-path-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("keeps the caller's PATH ahead of the running node's directory", () => {
    const userBin = path.join(tmpDir, "version-manager", "bin");
    const entries = augmentedPath({ PATH: userBin }, tmpDir).split(path.delimiter);
    expect(entries.indexOf(userBin)).toBeGreaterThanOrEqual(0);
    expect(entries.indexOf(userBin)).toBeLessThan(entries.lastIndexOf(nodeDir));
  });

  it("keeps project node_modules/.bin first and node's directory as a fallback", () => {
    const localBin = path.join(tmpDir, "node_modules", ".bin");
    fs.mkdirSync(localBin, { recursive: true });
    const entries = augmentedPath({ PATH: "" }, tmpDir).split(path.delimiter);
    expect(entries[0]).toBe(localBin);
    expect(entries.at(-1)).toBe(nodeDir);
    expect(entries).not.toContain("");
  });

  it("falls back to a Path entry when PATH is absent", () => {
    const userBin = path.join(tmpDir, "windows-style");
    const entries = augmentedPath({ Path: userBin }, tmpDir).split(path.delimiter);
    expect(entries).toContain(userBin);
  });
});

describe("isProxyRunning", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    for (const s of servers) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    servers.length = 0;
  });

  it("returns false when nothing is listening", async () => {
    const result = await isProxyRunning(19876);
    expect(result).toBe(false);
  });

  it("returns true when a portless proxy is listening", async () => {
    const server = http.createServer((_req, res) => {
      res.setHeader("X-Portless", "1");
      res.end("ok");
    });
    servers.push(server);

    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr !== "string") {
          resolve(addr.port);
        }
      });
    });

    const result = await isProxyRunning(port);
    expect(result).toBe(true);
  });

  it("returns false when a non-portless server is listening", async () => {
    const server = http.createServer((_req, res) => {
      res.end("not portless");
    });
    servers.push(server);

    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr !== "string") {
          resolve(addr.port);
        }
      });
    });

    const result = await isProxyRunning(port);
    expect(result).toBe(false);
  });
});

describe("isPortListening", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    for (const s of servers) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    servers.length = 0;
  });

  it("returns false when nothing is listening", async () => {
    expect(await isPortListening(19877)).toBe(false);
  });

  it("detects a server listening on IPv6 loopback only (issue #320)", async (ctx) => {
    const server = http.createServer((_req, res) => res.end("ok"));
    const ipv6Available = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(0, "::1", () => resolve(true));
    });
    if (!ipv6Available) return ctx.skip();
    servers.push(server);
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");

    expect(await isPortListening(addr.port)).toBe(true);
  });

  it("probes only the route's bind address when one is given", async (ctx) => {
    const server = http.createServer((_req, res) => res.end("ok"));
    const bound = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(0, "127.0.0.2", () => resolve(true));
    });
    // macOS runs without the 127.0.0.0/8 aliases configured until added.
    if (!bound) return ctx.skip();
    servers.push(server);
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");

    expect(await isPortListening(addr.port, "127.0.0.2")).toBe(true);
    expect(await isPortListening(addr.port, "127.0.0.1")).toBe(false);
    expect(await findSelfDaemonizedListener(addr.port, undefined, 200, true, "127.0.0.1")).toBe(
      null
    );
    expect(await findSelfDaemonizedListener(addr.port, undefined, 200, true, "127.0.0.2")).toBe(
      process.pid
    );
  });

  it("cancels an unfinished probe after its short deadline", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const connect = vi
      .spyOn(utils, "createLoopbackConnection")
      .mockImplementation((_port, callback) => {
        cancel.mockImplementation(() =>
          callback(Object.assign(new Error("Cancelled"), { code: "ABORT_ERR" }))
        );
        return cancel;
      });
    try {
      const result = isPortListening(19877);
      await vi.advanceTimersByTimeAsync(500);
      expect(await result).toBe(false);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      connect.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("proxySupportsRouteBindHost", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    for (const server of servers) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    servers.length = 0;
  });

  async function serve(handler: http.RequestListener): Promise<number> {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as net.AddressInfo).port;
  }

  it("accepts a proxy that names route-bind-host", async () => {
    const port = await serve((_req, res) => {
      res.setHeader("X-Portless", "1");
      res.setHeader("X-Portless-Capabilities", "route-bind-host");
      res.end();
    });
    expect(await proxySupportsRouteBindHost(port)).toBe(true);
  });

  it("rejects a proxy that predates the capability", async () => {
    const port = await serve((_req, res) => {
      res.setHeader("X-Portless", "1");
      res.end();
    });
    expect(await proxySupportsRouteBindHost(port)).toBe(false);
  });

  it("rejects a proxy that names other capabilities only", async () => {
    const port = await serve((_req, res) => {
      res.setHeader("X-Portless-Capabilities", "something-else");
      res.end();
    });
    expect(await proxySupportsRouteBindHost(port)).toBe(false);
  });

  it("reports no support when nothing answers", async () => {
    expect(await proxySupportsRouteBindHost(19877)).toBe(false);
  });
});

describe("probeBindAddress", () => {
  it("accepts an address this machine can bind", async () => {
    expect(await probeBindAddress("127.0.0.1")).toEqual({ ok: true });
  });

  it("reports an address the machine does not own", async () => {
    // 192.0.2.1 is TEST-NET-1: a bind fails with EADDRNOTAVAIL everywhere.
    const result = await probeBindAddress("192.0.2.1");
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ code: expect.stringMatching(/EADDRNOTAVAIL|EAFNOSUPPORT/) });
  });
});

describe("checkAppHostBindable", () => {
  it("returns null for an address this machine can bind", async () => {
    expect(await checkAppHostBindable("127.0.0.1")).toBeNull();
  });

  it("returns the macOS alias lines for an address the machine does not own", async () => {
    // 192.0.2.1 is TEST-NET-1: a bind fails with EADDRNOTAVAIL everywhere.
    const problem = await checkAppHostBindable("192.0.2.1", "darwin");
    expect(problem).toMatchObject({
      code: expect.stringMatching(/EADDRNOTAVAIL|EAFNOSUPPORT/),
      lines: [
        "Add 192.0.2.1 to the loopback interface, then run the command again:",
        "  sudo ifconfig lo0 alias 192.0.2.1 up",
      ],
    });
  });

  it("returns the generic line on other platforms", async () => {
    const problem = await checkAppHostBindable("192.0.2.1", "linux");
    expect(problem).toMatchObject({
      lines: ["Choose a loopback address this machine can bind, such as 127.0.0.1."],
    });
  });
});

describe("appHostUnavailableHint", () => {
  it("names the loopback alias command on macOS", () => {
    expect(appHostUnavailableHint("127.0.0.2", "darwin")).toEqual([
      "Add 127.0.0.2 to the loopback interface, then run the command again:",
      "  sudo ifconfig lo0 alias 127.0.0.2 up",
    ]);
  });

  it("suggests 127.0.0.1 where no alias is needed", () => {
    expect(appHostUnavailableHint("127.0.0.2", "linux")).toEqual([
      "Choose a loopback address this machine can bind, such as 127.0.0.1.",
    ]);
    expect(appHostUnavailableHint("::1", "darwin")).toEqual([
      "Choose a loopback address this machine can bind, such as 127.0.0.1.",
    ]);
  });
});

describe("resolveStateDir", () => {
  it("returns the user dir", () => {
    expect(resolveStateDir()).toBe(USER_STATE_DIR);
  });

  it.skipIf(process.platform === "win32")(
    "uses the invoking user's home when loaded under sudo",
    async () => {
      const originalHome = process.env.HOME;
      const originalSudoUser = process.env.SUDO_USER;
      const expectedHome = process.platform === "darwin" ? "/Users/alice" : "/home/alice";

      try {
        process.env.HOME = process.platform === "darwin" ? "/var/root" : "/root";
        process.env.SUDO_USER = "alice";
        vi.resetModules();

        const sudoModule = await import("./cli-utils.js");
        expect(sudoModule.USER_STATE_DIR).toBe(path.join(expectedHome, ".portless"));
        expect(sudoModule.resolveStateDir()).toBe(path.join(expectedHome, ".portless"));
      } finally {
        if (originalHome === undefined) delete process.env.HOME;
        else process.env.HOME = originalHome;
        if (originalSudoUser === undefined) delete process.env.SUDO_USER;
        else process.env.SUDO_USER = originalSudoUser;
        vi.resetModules();
      }
    }
  );
});

describe("constants", () => {
  it("FALLBACK_PROXY_PORT is 1355", () => {
    expect(FALLBACK_PROXY_PORT).toBe(1355);
  });

  it("PRIVILEGED_PORT_THRESHOLD is 1024", () => {
    expect(PRIVILEGED_PORT_THRESHOLD).toBe(1024);
  });

  it("LEGACY_SYSTEM_STATE_DIR is /tmp/portless on Unix, os.tmpdir() on Windows", () => {
    if (process.platform === "win32") {
      expect(LEGACY_SYSTEM_STATE_DIR).toBe(path.join(os.tmpdir(), "portless"));
    } else {
      expect(LEGACY_SYSTEM_STATE_DIR).toBe("/tmp/portless");
    }
  });

  it("USER_STATE_DIR is in home directory", () => {
    expect(USER_STATE_DIR).toBe(path.join(os.homedir(), ".portless"));
  });
});

describe("parseListenerPidsFromNetstat", () => {
  it("lists every IPv4 and IPv6 listener on the port and nothing else", () => {
    const output = [
      "  Proto  Local Address          Foreign Address        State           PID",
      "  TCP    127.0.0.1:1355         0.0.0.0:0              LISTENING       9876",
      "  TCP    [::1]:1355             [::]:0                 LISTENING       4444",
      "  TCP    [::1]:1355             [::]:0                 LISTENING       4444",
      "  TCP    127.0.0.1:1355         127.0.0.1:52000        ESTABLISHED     5500",
      "  TCP    0.0.0.0:13550          0.0.0.0:0              LISTENING       3200",
      "  UDP    127.0.0.1:1355         *:*                                    7777",
    ].join("\r\n");
    expect(parseListenerPidsFromNetstat(output, 1355)).toEqual([9876, 4444]);
    expect(parseListenerPidsFromNetstat(output, 9999)).toEqual([]);
  });

  it("finds listeners whatever language the state column is in", () => {
    const german = [
      "Aktive Verbindungen",
      "",
      "  Proto  Lokale Adresse         Remoteadresse          Status           PID",
      "  TCP    127.0.0.1:1355         0.0.0.0:0              ABHÖREN          9876",
      "  TCP    [::1]:1355             [::]:0                 ABHÖREN          4444",
      "  TCP    127.0.0.1:1355         127.0.0.1:52000        HERGESTELLT      5500",
      "  TCP    127.0.0.1:52000        127.0.0.1:1355         HERGESTELLT      5501",
    ].join("\r\n");
    const french = [
      "Connexions actives",
      "",
      "  Proto  Adresse locale         Adresse distante       État             PID",
      "  TCP    127.0.0.1:1355         0.0.0.0:0              À l'écoute       9876",
      "  TCP    [::]:1355              [::]:0                 À l'écoute       4444",
      "  TCP    127.0.0.1:1355         127.0.0.1:52000        ÉTABLIE          5500",
      "  TCP    127.0.0.1:1355         127.0.0.1:52001        TIME_WAIT        0",
    ].join("\r\n");
    expect(parseListenerPidsFromNetstat(german, 1355)).toEqual([9876, 4444]);
    expect(parseListenerPidsFromNetstat(french, 1355)).toEqual([9876, 4444]);
    expect(parseListenerPidsFromNetstat(german, 52000)).toEqual([]);
  });
});

describe("macOS listener inventory", () => {
  const NETSTAT = [
    "Active Internet connections (including servers)",
    "Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)",
    "tcp4       0      0  127.0.0.1.3000         *.*                    LISTEN",
    "tcp6       0      0  ::1.3000               *.*                    LISTEN",
    "tcp46      0      0  *.3000                 *.*                    LISTEN",
    "tcp4       0      0  *.30000                *.*                    LISTEN",
    "tcp4       0      0  127.0.0.1.3000         127.0.0.1.52000        ESTABLISHED",
    "udp4       0      0  127.0.0.1.3000         *.*",
  ].join("\n");
  const LSOF = [
    "p100",
    "f20",
    "tIPv4",
    "n127.0.0.1:3000",
    "f21",
    "tIPv6",
    "n[::1]:3000",
    "p101",
    "f9",
    "tIPv6",
    "n*:3000",
  ].join("\n");

  it("lists every IPv4, IPv6 and wildcard listener on the port", () => {
    expect(parseBsdNetstatListeners(NETSTAT, 3000)).toEqual(["4 127.0.0.1", "6 ::1", "6 *"]);
    expect(parseBsdNetstatListeners(NETSTAT, 3001)).toEqual([]);
  });

  it("reads lsof listeners with their pids", () => {
    expect(parseLsofListeners(LSOF, 3000)).toEqual([
      { pid: 100, key: "4 127.0.0.1" },
      { pid: 100, key: "6 ::1" },
      { pid: 101, key: "6 *" },
    ]);
  });

  it("reports started only when every listed socket is the command's", () => {
    const netstat = parseBsdNetstatListeners(NETSTAT, 3000);
    expect(judgeBsdListeners(netstat, parseLsofListeners(LSOF, 3000), [100, 101])).toBe("started");
  });

  it("reports other when lsof attributes a listener outside the command", () => {
    const netstat = parseBsdNetstatListeners(NETSTAT, 3000);
    expect(judgeBsdListeners(netstat, parseLsofListeners(LSOF, 3000), [100])).toBe("other");
  });

  it("reports unknown when a listed socket has no visible owner", () => {
    // Another user's socket on ::1 shows in netstat but not in lsof.
    const visible = [
      { pid: 100, key: "4 127.0.0.1" },
      { pid: 100, key: "6 *" },
    ];
    expect(judgeBsdListeners(["4 127.0.0.1", "6 ::1", "6 *"], visible, [100])).toBe("unknown");
    expect(judgeBsdListeners(["4 *"], [{ pid: 100, key: "4 127.0.0.1" }], [100])).toBe("unknown");
    expect(judgeBsdListeners([], [], [100])).toBe("unknown");
  });

  it("treats a netstat table that changed while it was read as incomplete", () => {
    for (const notice of [
      "Some tcp sockets may have been created or deleted.",
      "Some tcp sockets may have been created/deleted.",
      "some TCP sockets may have been deleted",
    ]) {
      for (const output of [`${NETSTAT}\n${notice}\n`, `${notice}\n${NETSTAT}`]) {
        const keys = parseBsdNetstatListeners(output, 3000);
        expect(keys).toBeNull();
        expect(judgeBsdListeners(keys, parseLsofListeners(LSOF, 3000), [100, 101])).toBe("unknown");
      }
    }
  });

  it("reports unknown when two sockets share an address", () => {
    expect(
      judgeBsdListeners(["4 127.0.0.1", "4 127.0.0.1"], [{ pid: 100, key: "4 127.0.0.1" }], [100])
    ).toBe("unknown");
  });
});

describe.skipIf(process.platform === "win32")("portListenerOwner", () => {
  const children: ChildProcess[] = [];
  const servers: net.Server[] = [];

  afterEach(async () => {
    for (const child of children.splice(0)) {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    await Promise.all(
      servers
        .splice(0)
        .map((server) => new Promise<void>((resolve) => server.close(() => resolve())))
    );
  });

  async function freePort(): Promise<number> {
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
  }

  /** Start a command in its own process group that listens on 127.0.0.1:port. */
  async function startCommand(port: number): Promise<number> {
    const child = spawn(
      process.execPath,
      [
        "-e",
        `require("node:net").createServer().listen(${port}, "127.0.0.1", () => console.log("up"))`,
      ],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] }
    );
    children.push(child);
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once("data", () => resolve());
      child.once("exit", () => reject(new Error("command exited before listening")));
    });
    return child.pid!;
  }

  it("reports unknown when nothing listens", async () => {
    const port = await freePort();
    expect(portListenerOwner(port, process.pid)).toBe("unknown");
  });

  it("reports started when only the command's group listens", async () => {
    const port = await freePort();
    const groupId = await startCommand(port);
    expect(portListenerOwner(port, groupId)).toBe("started");
    expect(portListenerOwner(port, undefined)).toBe("unknown");
  });

  it("reports other when a listener outside the command's group holds the port", async () => {
    const port = await freePort();
    const other = net.createServer();
    servers.push(other);
    await new Promise<void>((resolve) => other.listen(port, "127.0.0.1", resolve));
    const idle = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    children.push(idle);
    expect(portListenerOwner(port, idle.pid!)).toBe("other");
  });

  it("reports other when another listener shares the port on IPv6 loopback", async (ctx) => {
    const port = await freePort();
    const other = net.createServer();
    const bound = await new Promise<boolean>((resolve) => {
      other.once("error", () => resolve(false));
      other.listen({ port, host: "::1", ipv6Only: true }, () => resolve(true));
    });
    if (!bound) ctx.skip();
    servers.push(other);
    const groupId = await startCommand(port);
    expect(portListenerOwner(port, groupId)).toBe("other");
  });
});

describe("parsePidFromNetstat", () => {
  const SAMPLE_OUTPUT = [
    "Active Connections",
    "",
    "  Proto  Local Address          Foreign Address        State           PID",
    "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1104",
    "  TCP    0.0.0.0:1355           0.0.0.0:0              LISTENING       9876",
    "  TCP    0.0.0.0:5432           0.0.0.0:0              LISTENING       3200",
    "  TCP    [::]:1355              [::]:0                  LISTENING       9876",
    "  TCP    127.0.0.1:1355         127.0.0.1:52000        ESTABLISHED     9876",
    "  TCP    192.168.1.10:13550     10.0.0.1:443           ESTABLISHED     5500",
  ].join("\r\n");

  it("finds PID for a matching LISTENING port", () => {
    expect(parsePidFromNetstat(SAMPLE_OUTPUT, 1355)).toBe(9876);
  });

  it("returns null when port is not listening", () => {
    expect(parsePidFromNetstat(SAMPLE_OUTPUT, 9999)).toBeNull();
  });

  it("does not match ESTABLISHED connections", () => {
    expect(parsePidFromNetstat(SAMPLE_OUTPUT, 1355)).toBe(9876);
  });

  it("does not false-match on port prefix (13550 vs 1355)", () => {
    expect(parsePidFromNetstat(SAMPLE_OUTPUT, 13550)).toBeNull();
  });

  it("matches IPv6 addresses ([::]:port)", () => {
    const ipv6Only = [
      "  Proto  Local Address          Foreign Address        State           PID",
      "  TCP    [::]:1355              [::]:0                  LISTENING       4444",
    ].join("\r\n");
    expect(parsePidFromNetstat(ipv6Only, 1355)).toBe(4444);
  });

  it("matches 127.0.0.1 bound addresses", () => {
    const loopback = [
      "  Proto  Local Address          Foreign Address        State           PID",
      "  TCP    127.0.0.1:8080         0.0.0.0:0              LISTENING       7777",
    ].join("\r\n");
    expect(parsePidFromNetstat(loopback, 8080)).toBe(7777);
  });

  it("returns null for empty output", () => {
    expect(parsePidFromNetstat("", 1355)).toBeNull();
  });

  it("handles Unix-style line endings", () => {
    const unixOutput = [
      "  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       1234",
    ].join("\n");
    expect(parsePidFromNetstat(unixOutput, 3000)).toBe(1234);
  });
});

describe("getProtocolPort", () => {
  it("returns 443 for TLS", () => {
    expect(getProtocolPort(true)).toBe(443);
  });

  it("returns 80 for plain HTTP", () => {
    expect(getProtocolPort(false)).toBe(80);
  });
});

describe("getDefaultPort", () => {
  let originalEnv: string | undefined;

  beforeEach(() => {
    originalEnv = process.env.PORTLESS_PORT;
  });

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.PORTLESS_PORT;
    } else {
      process.env.PORTLESS_PORT = originalEnv;
    }
  });

  it("returns FALLBACK_PROXY_PORT when called without tls argument", () => {
    delete process.env.PORTLESS_PORT;
    expect(getDefaultPort()).toBe(FALLBACK_PROXY_PORT);
  });

  it("returns 443 when tls is true", () => {
    delete process.env.PORTLESS_PORT;
    expect(getDefaultPort(true)).toBe(443);
  });

  it("returns 80 when tls is false", () => {
    delete process.env.PORTLESS_PORT;
    expect(getDefaultPort(false)).toBe(80);
  });

  it("returns PORTLESS_PORT when set, regardless of tls argument", () => {
    process.env.PORTLESS_PORT = "8080";
    expect(getDefaultPort()).toBe(8080);
    expect(getDefaultPort(true)).toBe(8080);
    expect(getDefaultPort(false)).toBe(8080);
  });

  it("returns protocol default when PORTLESS_PORT is invalid", () => {
    process.env.PORTLESS_PORT = "not-a-number";
    expect(getDefaultPort()).toBe(FALLBACK_PROXY_PORT);
    expect(getDefaultPort(true)).toBe(443);
    expect(getDefaultPort(false)).toBe(80);
  });

  it("returns protocol default when PORTLESS_PORT is out of range", () => {
    process.env.PORTLESS_PORT = "0";
    expect(getDefaultPort(true)).toBe(443);

    process.env.PORTLESS_PORT = "70000";
    expect(getDefaultPort(false)).toBe(80);
  });

  it("returns FALLBACK_PROXY_PORT when PORTLESS_PORT is empty and tls is undefined", () => {
    process.env.PORTLESS_PORT = "";
    expect(getDefaultPort()).toBe(FALLBACK_PROXY_PORT);
  });
});

describe("isHttpsEnvDisabled", () => {
  let originalEnv: string | undefined;

  beforeEach(() => {
    originalEnv = process.env.PORTLESS_HTTPS;
  });

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.PORTLESS_HTTPS;
    } else {
      process.env.PORTLESS_HTTPS = originalEnv;
    }
  });

  it("returns true when PORTLESS_HTTPS is '0'", () => {
    process.env.PORTLESS_HTTPS = "0";
    expect(isHttpsEnvDisabled()).toBe(true);
  });

  it("returns true when PORTLESS_HTTPS is 'false'", () => {
    process.env.PORTLESS_HTTPS = "false";
    expect(isHttpsEnvDisabled()).toBe(true);
  });

  it("returns false when PORTLESS_HTTPS is '1'", () => {
    process.env.PORTLESS_HTTPS = "1";
    expect(isHttpsEnvDisabled()).toBe(false);
  });

  it("returns false when PORTLESS_HTTPS is unset", () => {
    delete process.env.PORTLESS_HTTPS;
    expect(isHttpsEnvDisabled()).toBe(false);
  });
});

describe("DEFAULT_TLD", () => {
  it("is localhost", () => {
    expect(DEFAULT_TLD).toBe("localhost");
  });
});

describe("getDefaultTld", () => {
  let originalEnv: string | undefined;

  beforeEach(() => {
    originalEnv = process.env.PORTLESS_TLD;
  });

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.PORTLESS_TLD;
    } else {
      process.env.PORTLESS_TLD = originalEnv;
    }
  });

  it("returns DEFAULT_TLD when PORTLESS_TLD is not set", () => {
    delete process.env.PORTLESS_TLD;
    expect(getDefaultTld()).toBe(DEFAULT_TLD);
  });

  it("returns PORTLESS_TLD when set", () => {
    process.env.PORTLESS_TLD = "test";
    expect(getDefaultTld()).toBe("test");
  });

  it("lowercases the value", () => {
    process.env.PORTLESS_TLD = "TEST";
    expect(getDefaultTld()).toBe("test");
  });

  it("trims whitespace", () => {
    process.env.PORTLESS_TLD = "  test  ";
    expect(getDefaultTld()).toBe("test");
  });

  it("returns DEFAULT_TLD when PORTLESS_TLD is empty", () => {
    process.env.PORTLESS_TLD = "";
    expect(getDefaultTld()).toBe(DEFAULT_TLD);
  });

  it("returns the first TLD when PORTLESS_TLD contains a list", () => {
    process.env.PORTLESS_TLD = "localhost,test";
    expect(getDefaultTld()).toBe("localhost");
  });
});

describe("getDefaultTlds", () => {
  let originalEnv: string | undefined;

  beforeEach(() => {
    originalEnv = process.env.PORTLESS_TLD;
  });

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.PORTLESS_TLD;
    } else {
      process.env.PORTLESS_TLD = originalEnv;
    }
  });

  it("returns DEFAULT_TLD when PORTLESS_TLD is not set", () => {
    delete process.env.PORTLESS_TLD;
    expect(getDefaultTlds()).toEqual([DEFAULT_TLD]);
  });

  it("parses comma separated values", () => {
    process.env.PORTLESS_TLD = "localhost, test";
    expect(getDefaultTlds()).toEqual(["localhost", "test"]);
  });

  it("deduplicates values in order", () => {
    process.env.PORTLESS_TLD = "test,localhost,test";
    expect(getDefaultTlds()).toEqual(["test", "localhost"]);
  });
});

describe("parseTldList", () => {
  it("parses and normalizes values", () => {
    expect(parseTldList(" TEST,localhost ")).toEqual(["test", "localhost"]);
  });

  it("rejects empty list entries", () => {
    expect(() => parseTldList("test,")).toThrow("TLD cannot be empty");
  });

  it("accepts a mix of single- and multi-segment TLDs", () => {
    expect(parseTldList("localhost,dev.example.com")).toEqual(["localhost", "dev.example.com"]);
  });
});

describe("buildProxyStartConfig", () => {
  it("keeps explicit TLDs in LAN mode and appends .local", () => {
    expect(
      buildProxyStartConfig({
        useHttps: true,
        lanMode: true,
        lanIp: "192.168.1.42",
        lanIpExplicit: true,
        tld: "test",
        useWildcard: true,
        foreground: true,
        includePort: true,
        proxyPort: 8080,
      })
    ).toEqual({
      effectiveTld: "test",
      effectiveTlds: ["test", "local"],
      args: [
        "--foreground",
        "--port",
        "8080",
        "--https",
        "--lan",
        "--ip",
        "192.168.1.42",
        "--tld",
        "test",
        "--tld",
        "local",
        "--wildcard",
      ],
    });
  });

  it("leaves a bare local TLD in LAN mode without --tld flags", () => {
    expect(
      buildProxyStartConfig({
        useHttps: false,
        lanMode: true,
        tld: "localhost",
      })
    ).toEqual({
      effectiveTld: "local",
      effectiveTlds: ["local"],
      args: ["--no-tls", "--lan"],
    });
  });

  it("emits --unprivileged only when requested", () => {
    const base = { useHttps: false, lanMode: false, tld: "localhost" };
    expect(buildProxyStartConfig({ ...base, unprivileged: true }).args).toEqual([
      "--no-tls",
      "--unprivileged",
    ]);
    expect(buildProxyStartConfig(base).args).toEqual(["--no-tls"]);
  });

  it("always passes the idle exit period explicitly", () => {
    expect(
      buildProxyStartConfig({ useHttps: false, lanMode: false, tld: "localhost", idleExit: 60 })
        .args
    ).toEqual(["--no-tls", "--idle-exit", "--idle-exit-after", "60"]);
    expect(
      buildProxyStartConfig({ useHttps: false, lanMode: false, tld: "localhost", idleExit: 0 }).args
    ).toEqual(["--no-tls"]);
  });

  it("passes auto-detected LAN IP through an internal flag", () => {
    expect(
      buildProxyStartConfig({
        useHttps: false,
        lanMode: true,
        lanIp: "192.168.1.42",
        lanIpExplicit: false,
        tld: "localhost",
      })
    ).toEqual({
      effectiveTld: "local",
      effectiveTlds: ["local"],
      args: ["--no-tls", "--lan", INTERNAL_LAN_IP_FLAG, "192.168.1.42"],
    });
  });

  it("keeps custom TLDs outside LAN mode", () => {
    expect(
      buildProxyStartConfig({
        useHttps: false,
        lanMode: false,
        tld: "test",
      })
    ).toEqual({
      effectiveTld: "test",
      effectiveTlds: ["test"],
      args: ["--no-tls", "--tld", "test"],
    });
  });

  it("emits each TLD outside LAN mode", () => {
    expect(
      buildProxyStartConfig({
        useHttps: true,
        lanMode: false,
        tld: "localhost",
        tlds: ["localhost", "test"],
      })
    ).toEqual({
      effectiveTld: "localhost",
      effectiveTlds: ["localhost", "test"],
      args: ["--https", "--tld", "localhost", "--tld", "test"],
    });
  });

  it("passes --bind-all when requested", () => {
    expect(
      buildProxyStartConfig({
        useHttps: false,
        lanMode: false,
        tld: "localhost",
        bindAll: true,
      })
    ).toEqual({
      effectiveTld: "localhost",
      effectiveTlds: ["localhost"],
      args: ["--no-tls", "--bind-all"],
    });
  });

  it.each([
    {
      name: "--no-http-redirect",
      overrides: { httpRedirectPort: null },
      args: ["--https", "--no-http-redirect"],
    },
    {
      name: "a proxy that itself serves HTTP",
      overrides: { includePort: true, proxyPort: 80, httpRedirectPort: null },
      args: ["--port", "80", "--https"],
    },
    {
      name: "a custom --redirect-port",
      overrides: { httpRedirectPort: 8080 },
      args: ["--https", "--redirect-port", "8080"],
    },
    {
      name: "the default redirect port",
      overrides: { httpRedirectPort: 80 },
      args: ["--https"],
    },
    {
      name: "a redirect port that collides with the proxy port",
      overrides: { includePort: true, proxyPort: 8443, httpRedirectPort: 8443 },
      args: ["--port", "8443", "--https"],
    },
    {
      name: "no TLS",
      overrides: { useHttps: false, httpRedirectPort: null },
      args: ["--no-tls"],
    },
  ])("emits the redirect flags for $name", ({ overrides, args }) => {
    const options = { useHttps: true, lanMode: false, tld: "localhost", ...overrides };
    expect(buildProxyStartConfig(options).args).toEqual(args);
  });
});

describe("discoverState LAN mode", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-lan-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("uses the LAN marker to remember LAN mode when the proxy is stopped", async () => {
    const prevStateDir = process.env.PORTLESS_STATE_DIR;
    try {
      fs.writeFileSync(path.join(tmpDir, "proxy.port"), "1355");
      new ProxyState(tmpDir).publish({
        tls: false,
        customCert: false,
        unprivileged: false,
        lanIp: "192.168.1.42",
        tlds: ["local"],
      });
      process.env.PORTLESS_STATE_DIR = tmpDir;

      await expect(discoverState()).resolves.toMatchObject({
        dir: tmpDir,
        port: 1355,
        tld: "local",
        lanMode: true,
        lanIp: null,
      });
    } finally {
      if (prevStateDir === undefined) {
        delete process.env.PORTLESS_STATE_DIR;
      } else {
        process.env.PORTLESS_STATE_DIR = prevStateDir;
      }
    }
  });
});

describe("inspectProxy", () => {
  let tmpDir: string;
  const servers: http.Server[] = [];

  const portlessHandler: http.RequestListener = (_req, res) => {
    res.setHeader("X-Portless", "1");
    res.end("ok");
  };

  async function listen(handler: http.RequestListener): Promise<number> {
    const server = http.createServer(handler);
    servers.push(server);
    return new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(new Error("no address"));
          return;
        }
        resolve(address.port);
      });
    });
  }

  async function freePort(): Promise<number> {
    const server = net.createServer();
    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port));
    });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
  }

  async function ambientProxyPort(): Promise<number | null> {
    const legacyPort =
      utils.findStateDirProblem(LEGACY_SYSTEM_STATE_DIR) === null
        ? new ProxyState(LEGACY_SYSTEM_STATE_DIR).readPort()
        : null;
    const candidates = new Set([
      443,
      80,
      FALLBACK_PROXY_PORT,
      new ProxyState(USER_STATE_DIR).readPort(),
      legacyPort,
    ]);
    for (const candidate of candidates) {
      if (candidate !== null && (await isProxyRunning(candidate))) return candidate;
    }
    return null;
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-inspect-"));
  });

  afterEach(async () => {
    for (const server of servers) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    servers.length = 0;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("reports a free port as stopped with the intended port", async () => {
    const port = await freePort();
    const inspection = await inspectProxy({
      port,
      env: { PORTLESS_STATE_DIR: tmpDir },
    });

    expect(inspection).toMatchObject({
      running: false,
      pid: null,
      port,
      intendedPort: port,
      stateDir: tmpDir,
      occupantPid: null,
      occupantIsPortless: null,
    });
    expect(toProxyStatus(inspection)).toEqual({
      running: false,
      pid: null,
      port,
      intendedPort: port,
      tls: null,
      tlds: null,
      lan: null,
      unprivileged: null,
      bindAll: null,
      bind: null,
      httpRedirectPort: null,
      idleExit: null,
      stateDir: tmpDir,
      occupantPid: null,
      occupantIsPortless: null,
    });
  });

  it.each([
    ["an invalid value", "soon"],
    ["a value without idle exit", "30"],
  ])("still inspects with PORTLESS_IDLE_EXIT_AFTER set to %s", async (_name, value) => {
    const port = await freePort();
    const inspection = await inspectProxy({
      port,
      env: { PORTLESS_STATE_DIR: tmpDir, PORTLESS_IDLE_EXIT_AFTER: value },
    });

    expect(inspection).toMatchObject({
      running: false,
      port,
      intendedPort: port,
      stateDir: tmpDir,
    });
  });

  it("inspects a request that sets idle exit timing without enabling it", async () => {
    const port = await freePort();
    const inspection = await inspectProxy({
      port,
      env: { PORTLESS_STATE_DIR: tmpDir },
      request: { idleExitAfter: 30 },
    });

    expect(inspection).toMatchObject({ running: false, port, intendedPort: port });
  });

  it("does not attach to a foreign HTTP server on the configured port", async () => {
    const port = await listen((_req, res) => res.end("not portless"));
    fs.writeFileSync(path.join(tmpDir, "proxy.port"), String(port));

    const inspection = await inspectProxy({ env: { PORTLESS_STATE_DIR: tmpDir } });

    expect(inspection).toMatchObject({
      running: false,
      pid: null,
      port,
      intendedPort: port,
      occupantIsPortless: false,
    });
  });

  it("reports a running proxy with its persisted settings", async () => {
    const port = await listen(portlessHandler);
    const state = new ProxyState(tmpDir);
    state.publishListener(process.pid, port, null);
    state.publish({
      tls: true,
      customCert: false,
      unprivileged: true,
      bindAll: true,
      lanIp: "192.0.2.10",
      tlds: ["test"],
      httpRedirectPort: 8080,
    });

    const status = toProxyStatus(await inspectProxy({ env: { PORTLESS_STATE_DIR: tmpDir } }));

    expect(status).toEqual({
      running: true,
      pid: process.pid,
      port,
      intendedPort: port,
      tls: true,
      tlds: ["test"],
      lan: true,
      unprivileged: true,
      bindAll: true,
      bind: "wildcard",
      httpRedirectPort: 8080,
      idleExit: null,
      stateDir: tmpDir,
      occupantPid: process.pid,
      occupantIsPortless: true,
    });
  });

  it("reports the idle exit period while running and null when it is off", async () => {
    const port = await listen(portlessHandler);
    const state = new ProxyState(tmpDir);
    state.publishListener(process.pid, port, null);
    const baseSettings = {
      tls: false,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: ["localhost"],
    };

    state.publish({ ...baseSettings, idleExit: 10 });
    expect(
      toProxyStatus(await inspectProxy({ env: { PORTLESS_STATE_DIR: tmpDir } })).idleExit
    ).toBe(10);

    state.publish({ ...baseSettings, idleExit: 0 });
    expect(
      toProxyStatus(await inspectProxy({ env: { PORTLESS_STATE_DIR: tmpDir } })).idleExit
    ).toBeNull();
  });

  it.each(["missing", "unreadable"])(
    "treats a %s pid marker as this state directory's proxy",
    async (kind) => {
      const port = await listen(portlessHandler);
      fs.writeFileSync(path.join(tmpDir, "proxy.port"), String(port));
      if (kind === "unreadable") {
        fs.mkdirSync(path.join(tmpDir, "proxy.pid"));
      }

      const inspection = await inspectProxy({ env: { PORTLESS_STATE_DIR: tmpDir } });

      expect(inspection).toMatchObject({
        running: true,
        pid: null,
        port,
        occupantIsPortless: true,
      });
    }
  );

  it("reads a dead recorded pid as another proxy's occupant", async () => {
    const port = await listen(portlessHandler);
    fs.writeFileSync(path.join(tmpDir, "proxy.port"), String(port));
    fs.writeFileSync(path.join(tmpDir, "proxy.pid"), "2147483646");

    const inspection = await inspectProxy({ env: { PORTLESS_STATE_DIR: tmpDir } });

    expect(inspection).toMatchObject({
      running: false,
      pid: null,
      port,
      intendedPort: port,
      stateDir: tmpDir,
      occupantIsPortless: true,
    });
  });

  it("reports another proxy on the idle port as an occupant after an idle exit", async () => {
    const port = await listen(portlessHandler);
    const state = new ProxyState(tmpDir);
    state.publishListener(process.pid, port, null);
    state.publish({
      tls: false,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: ["localhost"],
      idleExit: 5,
    });
    state.reset({ keepSettings: true });

    expect(fs.existsSync(path.join(tmpDir, "proxy.port"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, STATE_FILE))).toBe(true);
    expect(state.read()).toMatchObject({ port: null, idlePort: port });
    expect(state.readLifecycle()).toMatchObject({ state: "dormant", port });
    expect(fs.existsSync(path.join(tmpDir, "proxy.pid"))).toBe(false);

    const inspection = await inspectProxy({ env: { PORTLESS_STATE_DIR: tmpDir } });

    expect(inspection).toMatchObject({
      running: false,
      pid: null,
      port,
      intendedPort: port,
      stateDir: tmpDir,
      occupantIsPortless: true,
    });
  });

  it.skipIf(process.platform === "win32")(
    "does not trust a recycled pid whose start time changed",
    async () => {
      const port = await listen(portlessHandler);
      const state = new ProxyState(tmpDir);
      state.publishListener(process.pid, port, "1999-01-01 00:00:00");

      const inspection = await inspectProxy({ env: { PORTLESS_STATE_DIR: tmpDir } });

      expect(inspection).toMatchObject({
        running: false,
        pid: null,
        port,
        intendedPort: port,
        occupantIsPortless: true,
      });
      expect(toProxyStatus(inspection)).toMatchObject({
        running: false,
        tls: null,
        bind: null,
        occupantIsPortless: true,
      });
    }
  );

  it("does not attribute an unowned proxy to the user state dir", async (ctx) => {
    if ((await ambientProxyPort()) !== null) return ctx.skip();

    const port = await listen(portlessHandler);
    const inspection = await inspectProxy({ env: {}, request: { port } });

    expect(inspection).toMatchObject({
      running: true,
      port,
      intendedPort: port,
      stateDir: null,
      occupantIsPortless: true,
    });
    expect(inspection.settings.tls).toBe(false);
    expect(inspection.settings.tlds).toEqual([DEFAULT_TLD]);
  });

  it.each<[string, http.RequestListener, () => void, NodeJS.ProcessEnv]>([
    ["an empty state directory", portlessHandler, () => undefined, {}],
    [
      "a stopped unprivileged state directory",
      (_req: http.IncomingMessage, res: http.ServerResponse) => {
        res.writeHead(302, { Location: "https://example.test/", "X-Portless": "1" });
        res.end();
      },
      () => fs.writeFileSync(path.join(tmpDir, "proxy.unprivileged"), "1"),
      { PORTLESS_UNPRIVILEGED: "1" },
    ],
  ])("does not attribute a foreign proxy to %s", async (_name, handler, prepare, env) => {
    const port = await listen(handler);
    prepare();

    const inspection = await inspectProxy({ port, env: { PORTLESS_STATE_DIR: tmpDir, ...env } });

    expect(toProxyStatus(inspection)).toMatchObject({
      running: false,
      pid: null,
      port,
      intendedPort: port,
      tls: null,
      bind: null,
      stateDir: tmpDir,
      occupantIsPortless: true,
    });
  });

  it.each(["loopback", "wildcard"] as const)(
    "reports the %s bind a running unprivileged proxy recorded",
    async (bind) => {
      const port = await listen(portlessHandler);
      const state = new ProxyState(tmpDir);
      state.publishListener(process.pid, port, null);
      state.publish({
        tls: false,
        customCert: false,
        unprivileged: true,
        bind,
        lanIp: null,
        tlds: [DEFAULT_TLD],
      });

      const status = toProxyStatus(await inspectProxy({ env: { PORTLESS_STATE_DIR: tmpDir } }));

      expect(status.running).toBe(true);
      expect(status.bind).toBe(bind);
    }
  );

  it("infers the bind mode for a proxy that recorded no bind file", async () => {
    const port = await listen(portlessHandler);
    fs.writeFileSync(path.join(tmpDir, "proxy.port"), String(port));
    fs.writeFileSync(path.join(tmpDir, "proxy.unprivileged"), "1");

    expect(toProxyStatus(await inspectProxy({ env: { PORTLESS_STATE_DIR: tmpDir } })).bind).toBe(
      "wildcard"
    );

    fs.rmSync(path.join(tmpDir, "proxy.unprivileged"));

    expect(toProxyStatus(await inspectProxy({ env: { PORTLESS_STATE_DIR: tmpDir } })).bind).toBe(
      "loopback"
    );
  });
});

describe("getRiskyTldReason", () => {
  it("matches exact risky TLDs", () => {
    expect(getRiskyTldReason("dev")).toMatch(/HSTS/);
    expect(getRiskyTldReason("app")).toMatch(/HSTS/);
    expect(getRiskyTldReason("com")).toMatch(/public TLD/);
  });

  it("matches multi-segment TLDs under tree-wide risky suffixes", () => {
    expect(getRiskyTldReason("example.dev")).toMatch(/HSTS/);
    expect(getRiskyTldReason("myapp.app")).toMatch(/HSTS/);
    expect(getRiskyTldReason("foo.local")).toMatch(/mDNS/);
  });

  it("does not suffix-match ownership-class TLDs", () => {
    expect(getRiskyTldReason("dev.example.com")).toBeUndefined();
    expect(getRiskyTldReason("internal.example.org")).toBeUndefined();
  });

  it("returns undefined for safe TLDs", () => {
    expect(getRiskyTldReason("test")).toBeUndefined();
    expect(getRiskyTldReason("dev.internal")).toBeUndefined();
    expect(getRiskyTldReason("devx")).toBeUndefined();
  });
});

describe("validateTld", () => {
  it("returns null for valid TLDs", () => {
    expect(validateTld("localhost")).toBeNull();
    expect(validateTld("test")).toBeNull();
    expect(validateTld("internal")).toBeNull();
  });

  it("rejects empty string", () => {
    expect(validateTld("")).toMatch(/cannot be empty/);
  });

  it("rejects TLDs with invalid characters", () => {
    expect(validateTld("MY_TLD")).toMatch(/must contain only/);
    expect(validateTld("tld!")).toMatch(/must contain only/);
    expect(validateTld("my tld")).toMatch(/must contain only/);
  });

  it("accepts multi-segment TLDs", () => {
    expect(validateTld("dev.example.com")).toBeNull();
    expect(validateTld("local.example.dev")).toBeNull();
    expect(validateTld("a.b.c.d.e")).toBeNull();
  });

  it("accepts hyphens inside labels", () => {
    expect(validateTld("my-tld")).toBeNull();
    expect(validateTld("dev.my-network.com")).toBeNull();
  });

  it("rejects empty labels", () => {
    expect(validateTld(".example.com")).toMatch(/labels cannot be empty/);
    expect(validateTld("example.com.")).toMatch(/labels cannot be empty/);
    expect(validateTld("example..com")).toMatch(/labels cannot be empty/);
  });

  it("rejects hyphens at label edges", () => {
    expect(validateTld("-bad.example.com")).toMatch(/must contain only/);
    expect(validateTld("bad-.example.com")).toMatch(/must contain only/);
  });

  it("rejects labels over 63 characters", () => {
    expect(validateTld(`${"a".repeat(64)}.example.com`)).toMatch(/63-character/);
  });

  it("rejects TLDs over 253 characters", () => {
    const label = "a".repeat(63);
    const long = [label, label, label, label, "example"].join(".");
    expect(validateTld(long)).toMatch(/253-character/);
  });

  it("allows public TLDs (they produce warnings elsewhere)", () => {
    for (const tld of ["com", "org", "net", "io", "app"]) {
      expect(validateTld(tld)).toBeNull();
      expect(RISKY_TLDS.has(tld)).toBe(true);
    }
  });

  it("allows risky TLDs (they produce warnings elsewhere)", () => {
    for (const tld of ["local", "dev"]) {
      expect(validateTld(tld)).toBeNull();
      expect(RISKY_TLDS.has(tld)).toBe(true);
    }
  });
});

// Issue #364: the automatic sync ignored its result, so an unprivileged run
// registered a route, skipped the hosts block and said nothing. The sync runs in
// the detached daemon whose stdio goes to proxy.log, so the answer has to cross a
// process boundary. It crosses on the request that asked for it, which is what
// lets the outcome carry no timestamp, no owner and no schema version: a response
// cannot be stale, cannot belong to another caller, and cannot be left behind by
// a previous daemon.
describe("reportHostsSync", () => {
  const warnings: string[] = [];
  const onWarn = (m: string) => warnings.push(m);
  const acted = async (): Promise<"acted"> => "acted";
  const mute = async (): Promise<"mute"> => "mute";
  const absent = async (): Promise<"absent"> => "absent";
  const disabled = async (): Promise<"disabled"> => "disabled";

  beforeEach(() => {
    warnings.length = 0;
  });

  it("says nothing when the hostname already resolves", async () => {
    await reportHostsSync(["a.localhost"], 1, false, false, onWarn, acted, async () => true);
    expect(warnings).toEqual([]);
  });

  it("does not warn when the system resolver selects IPv6 loopback", async () => {
    await reportHostsSync(["::1"], 1, false, false, onWarn, acted);
    expect(warnings).toEqual([]);
  });

  it("warns when the system resolver selects non-loopback IPv6", async () => {
    await reportHostsSync(["2001:db8::1"], 1, false, false, onWarn, acted);
    expect(warnings).toEqual(["2001:db8::1 will not resolve. Run: portless hosts sync"]);
  });

  it("warns naming only the hostnames that do not resolve", async () => {
    await reportHostsSync(
      ["good.test", "bad.test"],
      1,
      false,
      false,
      onWarn,
      acted,
      async (hostname) => hostname === "good.test",
      50
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("bad.test");
    expect(warnings[0]).not.toContain("good.test");
  });

  it("gives an older daemon its watcher window", async () => {
    let reads = 0;
    await reportHostsSync(
      ["a.test"],
      1,
      false,
      false,
      onWarn,
      mute,
      async () => true,
      2000,
      () => (++reads >= 3 ? ["a.test"] : [])
    );
    expect(reads).toBeGreaterThan(1);
    expect(warnings).toEqual([]);
  });

  it("warns at the ceiling when an older daemon never syncs", async () => {
    const started = Date.now();
    await reportHostsSync(
      ["a.test"],
      1,
      false,
      false,
      onWarn,
      mute,
      async () => false,
      150,
      () => []
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    expect(warnings).toHaveLength(1);
  });

  it("does not wait when no producer exists", async () => {
    const started = Date.now();
    await reportHostsSync(["a.test"], 1, false, false, onWarn, absent, async () => false, 3000);
    expect(Date.now() - started).toBeLessThan(200);
    expect(warnings).toHaveLength(1);
  });

  it("does not wait when hosts sync is disabled", async () => {
    const started = Date.now();
    await reportHostsSync(["a.test"], 1, false, false, onWarn, disabled, async () => false, 3000);
    expect(Date.now() - started).toBeLessThan(200);
    expect(warnings).toHaveLength(1);
  });

  it("checks custom .local names outside LAN mode", async () => {
    let asked = 0;
    await reportHostsSync(["app.local"], 1, false, false, onWarn, acted, async () => {
      asked += 1;
      return false;
    });
    expect(asked).toBe(1);
    expect(warnings).toHaveLength(1);
  });

  it("skips .local names in active LAN mode", async () => {
    let triggered = false;
    await reportHostsSync(["app.local"], 1, false, true, onWarn, async () => {
      triggered = true;
      return "acted";
    });
    expect(triggered).toBe(true);
    expect(warnings).toEqual([]);
  });
});

describe("triggerHostsSync", () => {
  it("reports absent when nothing is listening", async () => {
    expect(await triggerHostsSync(19899)).toBe("absent");
  });
});

describe("syncHostsWithWarning", () => {
  // This latch bounds the daemon's own proxy.log on repeated route reloads. It
  // never bounds what users are told: delivery is per request, so each
  // registering CLI gets its own answer even while this is latched.
  const fail = () => ({ action: "failed", block: "ok", changed: false }) as const;
  const succeed = () => ({ action: "synced", block: "ok", changed: true }) as const;

  it("warns once and stays quiet while the sync keeps failing", () => {
    let warns = 0;
    let latched = syncHostsWithWarning(["a.localhost"], false, () => warns++, fail);
    expect(warns).toBe(1);
    latched = syncHostsWithWarning(["a.localhost"], latched, () => warns++, fail);
    expect(warns).toBe(1);
    expect(latched).toBe(true);
  });

  it("re-arms after a success so a later failure warns again", () => {
    let warns = 0;
    const latched = syncHostsWithWarning(["a.localhost"], true, () => warns++, succeed);
    expect(latched).toBe(false);
    syncHostsWithWarning(["a.localhost"], latched, () => warns++, fail);
    expect(warns).toBe(1);
  });

  // The startup warm-up runs with no routes. If its failure spent the latch, the
  // first real route's failure would find it already gone and log nothing.
  it("does not let an empty warm-up sync consume the latch", () => {
    let warns = 0;
    const latched = syncHostsWithWarning([], false, () => warns++, fail);
    expect(warns).toBe(0);
    expect(latched).toBe(false);
  });
});

describe("ownedProcessIds", () => {
  const started = 1_000;

  it("collects the root and its descendants in creation order", () => {
    const rows = [
      [10, 1, 900],
      [11, 10, 950],
      [12, 11, 1_200],
      [20, 1, 960],
    ] as const;
    expect(ownedProcessIds(rows, 10, started).sort()).toEqual([10, 11, 12]);
  });

  it("leaves a reused root pid and anything it spawned alone", () => {
    const rows = [
      [10, 1, 1_500],
      [11, 10, 950],
      [12, 10, 1_600],
    ] as const;
    expect(ownedProcessIds(rows, 10, started, 800)).toEqual([11]);
  });

  it("still finds orphaned children once the root exited", () => {
    const rows = [
      [11, 10, 950],
      [12, 11, 1_100],
    ] as const;
    expect(ownedProcessIds(rows, 10, started, 800).sort()).toEqual([11, 12]);
  });

  it("rejects an older orphan whose stale parent pid now belongs to the root", () => {
    const rows = [
      [10, 1, 900],
      [11, 10, 950],
      [30, 10, 500],
      [31, 30, 600],
    ] as const;
    expect(ownedProcessIds(rows, 10, started).sort()).toEqual([10, 11]);
  });

  it("rejects an older orphan whose stale parent pid matches a descendant", () => {
    const rows = [
      [10, 1, 900],
      [11, 10, 950],
      [30, 11, 920],
    ] as const;
    expect(ownedProcessIds(rows, 10, started).sort()).toEqual([10, 11]);
  });

  it("rejects children created before the lower bound once the root is gone", () => {
    const rows = [
      [11, 10, 950],
      [30, 10, 500],
    ] as const;
    expect(ownedProcessIds(rows, 10, started, 800)).toEqual([11]);
  });

  it("owns nothing when the root creation time is unknown", () => {
    expect(ownedProcessIds([[11, 10, 950]], 10, started)).toEqual([]);
    expect(ownedProcessIds([[11, 10, 950]], 10, started, Number.NaN)).toEqual([]);
    expect(
      ownedProcessIds(
        [
          [10, 1, Number.NaN],
          [11, 10, 950],
        ],
        10,
        started
      )
    ).toEqual([]);
  });

  it("skips rows with a missing creation time", () => {
    const rows = [
      [10, 1, 900],
      [11, 10, Number.NaN],
      [12, 10, 0],
      [13, 10, 950],
    ] as const;
    expect(ownedProcessIds(rows, 10, started).sort()).toEqual([10, 13]);
  });

  it("works when evaluated standalone, as the watcher script embeds it", () => {
    const standalone = new Function(
      `return (${ownedProcessIds.toString()});`
    )() as typeof ownedProcessIds;
    const rows = [
      [10, 1, 900],
      [11, 10, 950],
      [30, 10, 500],
    ] as const;
    expect(standalone(rows, 10, started).sort()).toEqual([10, 11]);
    expect(standalone([[11, 10, 950]], 10, started, 800)).toEqual([11]);
    expect(standalone([[11, 10, 950]], 10, started)).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("stopProcessGroup", () => {
  let orphanPid: number | undefined;

  // A detached grandchild leads its own group and outlives its parent, like
  // an orphaned dev server.
  function spawnUnrelatedOrphan(): number {
    const script = `
      const { spawn } = require("node:child_process");
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      process.stdout.write(String(child.pid));
    `;
    return Number(execFileSync(process.execPath, ["-e", script], { encoding: "utf-8" }));
  }

  /**
   * Whether the process is still running. A killed orphan can linger as an
   * unreaped zombie for a moment, which `kill(pid, 0)` still reports, so the
   * process state is read as well.
   */
  function isAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
    } catch {
      return false;
    }
    try {
      const stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf-8" });
      return stat.trim() !== "" && !stat.trim().startsWith("Z");
    } catch {
      return false;
    }
  }

  afterEach(() => {
    if (orphanPid && isAlive(orphanPid)) process.kill(orphanPid, "SIGKILL");
    orphanPid = undefined;
  });

  it("does not signal a group whose recorded leader start time was not recorded or differs", async () => {
    orphanPid = spawnUnrelatedOrphan();

    await expect(stopProcessGroup(orphanPid, [], [], "SIGKILL")).resolves.toEqual({
      state: "unverified",
      signaled: false,
    });
    await expect(
      stopProcessGroup(orphanPid, ["Thu Jan  1 00:00:00 1970"], [], "SIGKILL")
    ).resolves.toEqual({ state: "unverified", signaled: false });
    expect(isAlive(orphanPid)).toBe(true);
  });

  it("reports a group stopped only after every member exits", async () => {
    orphanPid = spawnUnrelatedOrphan();
    const startTime = getProcessStartTime(orphanPid);
    expect(startTime).toBeTruthy();

    await expect(stopProcessGroup(orphanPid, [startTime!], [], "SIGKILL")).resolves.toEqual({
      state: "stopped",
      signaled: true,
    });
    expect(isAlive(orphanPid)).toBe(false);
  });

  it("signals a group that only one of its recorded identities matches", async () => {
    orphanPid = spawnUnrelatedOrphan();
    const startTime = getProcessStartTime(orphanPid);
    expect(startTime).toBeTruthy();

    await expect(
      stopProcessGroup(
        orphanPid,
        ["Thu Jan  1 00:00:00 1970", undefined, startTime!],
        [],
        "SIGKILL"
      )
    ).resolves.toEqual({ state: "stopped", signaled: true });
    expect(isAlive(orphanPid)).toBe(false);
  });

  it("reports a leader that ignores the signal and names a surviving member", async () => {
    const ready = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "portless-group-")), "ready");
    const leader = spawn(
      process.execPath,
      [
        "-e",
        `const fs = require("node:fs");` +
          `const { spawn } = require("node:child_process");` +
          `const ready = process.argv[1];` +
          `const child = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(process.argv[1], "ready"); setInterval(() => {}, 1000);', ready], { stdio: "ignore" });` +
          `process.on("SIGTERM", () => {});` +
          `const timer = setInterval(() => {` +
          `if (!fs.existsSync(ready)) return;` +
          `clearInterval(timer);` +
          `process.stdout.write(String(child.pid) + "\\n");` +
          `}, 20);` +
          `setInterval(() => {}, 1000);`,
        ready,
      ],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] }
    );
    orphanPid = leader.pid!;
    const childPid = await new Promise<number>((resolve, reject) => {
      leader.once("error", reject);
      leader.stdout!.once("data", (data) => resolve(Number(data.toString().trim())));
    });
    const startTime = getProcessStartTime(orphanPid);
    expect(startTime).toBeTruthy();

    try {
      const stop = await stopProcessGroup(orphanPid, [startTime!], [], "SIGTERM", {
        timeoutMs: 500,
      });
      expect(stop).toEqual({ state: "survived", signaled: true, survivor: expect.anything() });
      expect(stop.survivor?.pid).toBe(childPid);
      expect(isAlive(childPid)).toBe(true);
    } finally {
      process.kill(-orphanPid, "SIGKILL");
      fs.rmSync(path.dirname(ready), { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === "win32")("inspectProcessCommand", () => {
  const children: ChildProcess[] = [];
  let dir: string | undefined;

  afterEach(() => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function startScript(name: string, subdirectory?: string): Promise<number> {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-command-"));
    const scriptDir = subdirectory === undefined ? dir : path.join(dir, subdirectory);
    if (subdirectory !== undefined) fs.mkdirSync(scriptDir, { recursive: true });
    const script = path.join(scriptDir, name);
    fs.writeFileSync(
      script,
      '#!/usr/bin/env node\nconsole.log("ready");\nsetInterval(() => {}, 1000);\n'
    );
    fs.chmodSync(script, 0o755);
    const child = spawn(script, [], { stdio: ["ignore", "pipe", "ignore"] });
    children.push(child);
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.stdout!.once("data", () => resolve());
    });
    return child.pid!;
  }

  it("matches a CLI that runs through its script interpreter", async () => {
    const pid = await startScript("lt");

    expect(inspectProcessCommand(pid, "lt")).toBe("match");
    expect(inspectProcessCommand(pid, "ngrok")).toBe("mismatch");
  });

  it("matches a JS script by its binary name and extension", async () => {
    const pid = await startScript("lt.js");

    expect(inspectProcessCommand(pid, "lt")).toBe("match");
  });

  it("matches a script installed under a directory with spaces", async () => {
    const pid = await startScript("lt", "my tools dir");

    expect(inspectProcessCommand(pid, "lt")).toBe("match");
    expect(inspectProcessCommand(pid, "ngrok")).toBe("mismatch");
  });

  it("does not match inline code run by the interpreter", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    children.push(child);
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", () => resolve());
    });

    expect(inspectProcessCommand(child.pid!, "lt")).toBe("mismatch");
    expect(inspectProcessCommand(child.pid!, "ngrok")).toBe("mismatch");
  });

  it("reports a pid whose command line cannot be read as unreadable", () => {
    expect(inspectProcessCommand(999999, "lt")).toBe("unreadable");
  });
});

describe("matchWindowsCommandLine", () => {
  const cmdWrapper = String.raw`cmd.exe /d /v:off /s /c ""C:\Users\Jane Doe\AppData\Roaming\npm\lt.cmd" --port 4123"`;
  const cmdWrapperNoSpaces = String.raw`cmd.exe /d /v:off /s /c "C:\npm\lt.cmd --port 4123"`;
  const quotedShim = String.raw`cmd.exe /c "C:\Users\Jane Doe\lt.cmd"`;
  const unquotedShim = String.raw`cmd.exe /c C:\npm\lt.cmd --port 4123`;
  const unrelatedCmd = String.raw`cmd.exe /d /s /c "echo lt"`;
  const nodeScript = String.raw`"C:\Program Files\nodejs\node.exe" "C:\Users\Jane Doe\AppData\Roaming\npm\node_modules\localtunnel\bin\lt.js" --port 4123`;
  const nodeInline = String.raw`"C:\Program Files\nodejs\node.exe" -e "console.log('lt')"`;

  it("treats the cmd.exe wrapper from resolveWindowsSpawn as the shim's process tree", () => {
    expect(matchWindowsCommandLine("cmd", cmdWrapper, "lt")).toBe("match-tree");
    expect(matchWindowsCommandLine("cmd", cmdWrapper, "ngrok")).toBe("mismatch");
    expect(matchWindowsCommandLine("cmd", cmdWrapperNoSpaces, "lt")).toBe("match-tree");
    expect(matchWindowsCommandLine("cmd", cmdWrapperNoSpaces, "ngrok")).toBe("mismatch");
  });

  it("treats a quoted cmd.exe shim as a process tree", () => {
    expect(matchWindowsCommandLine("cmd", quotedShim, "lt")).toBe("match-tree");
  });

  it("treats an unquoted cmd.exe shim as a process tree", () => {
    expect(matchWindowsCommandLine("cmd", unquotedShim, "lt")).toBe("match-tree");
  });

  it("does not match an unrelated cmd.exe command that mentions the binary", () => {
    expect(matchWindowsCommandLine("cmd", unrelatedCmd, "lt")).toBe("mismatch");
  });

  it("matches a node process running a script named after the binary", () => {
    expect(matchWindowsCommandLine("node", nodeScript, "lt")).toBe("match");
    expect(matchWindowsCommandLine("node", nodeScript, "ngrok")).toBe("mismatch");
  });

  it("does not match inline node code that mentions the binary", () => {
    expect(matchWindowsCommandLine("node", nodeInline, "lt")).toBe("mismatch");
  });
});

describe("resolveWindowsSpawn", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-windows-spawn-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function asWindows<T>(run: () => T): T {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
    try {
      return run();
    } finally {
      Object.defineProperty(process, "platform", descriptor);
    }
  }

  const pathEnv = (): NodeJS.ProcessEnv => ({ PATH: dir, Path: dir });

  it("wraps a batch shim through cmd.exe", () => {
    const shim = path.resolve(dir, "lt.cmd");
    fs.writeFileSync(shim, "@echo off\r\n");

    const resolved = asWindows(() => resolveWindowsSpawn("lt", ["--port", "4123"], pathEnv()));

    expect(resolved.command.toLowerCase()).toMatch(/cmd\.exe$/);
    expect(resolved.args.slice(0, 4)).toEqual(["/d", "/v:off", "/s", "/c"]);
    expect(resolved.windowsVerbatimArguments).toBe(true);
    const commandLine = resolved.args.slice(4).join(" ");
    expect(commandLine).toContain(shim);
    expect(commandLine).toContain("--port 4123");
  });

  it("runs a native executable in PATH directly", () => {
    const executable = path.resolve(dir, "ngrok.exe");
    fs.writeFileSync(executable, "");

    const resolved = asWindows(() => resolveWindowsSpawn("ngrok", ["version"], pathEnv()));

    expect({ command: resolved.command, args: resolved.args }).toEqual({
      command: executable,
      args: ["version"],
    });
    expect(resolved.windowsVerbatimArguments).not.toBe(true);
  });

  it("leaves a binary that is not in PATH unchanged so the caller sees ENOENT", () => {
    const resolved = asWindows(() => resolveWindowsSpawn("lt", ["--version"], pathEnv()));

    expect({ command: resolved.command, args: resolved.args }).toEqual({
      command: "lt",
      args: ["--version"],
    });
    expect(resolved.windowsVerbatimArguments).not.toBe(true);
  });
});

describe("canBindProxyPort", () => {
  it("returns true for a free unprivileged port", async () => {
    const server = net.createServer();
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port));
    });
    await new Promise((resolve) => server.close(resolve));
    await expect(canBindProxyPort(port, getProxyBindTargets("loopback"))).resolves.toBe(true);
  });

  it("leaves EADDRINUSE to the real listen", async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;
    try {
      await expect(canBindProxyPort(port, [{ host: "127.0.0.1" }])).resolves.toBe(true);
    } finally {
      server.close();
    }
  });

  it.runIf(process.platform === "darwin" && process.getuid?.() !== 0)(
    "reports EACCES for a privileged loopback bind and allows the wildcard on macOS",
    async () => {
      await expect(canBindProxyPort(81, getProxyBindTargets("loopback"))).resolves.toBe(false);
      await expect(canBindProxyPort(81, getProxyBindTargets("wildcard"))).resolves.toBe(true);
    }
  );
});

describe("canBindWithoutRoot", () => {
  const unreadable = () => {
    throw new Error("ENOENT");
  };

  it("allows any port at or above the privileged threshold on every platform", () => {
    expect(canBindWithoutRoot(PRIVILEGED_PORT_THRESHOLD, "freebsd", unreadable)).toEqual({
      ok: true,
    });
    expect(canBindWithoutRoot(8080, "linux", unreadable)).toEqual({ ok: true });
  });

  it("allows a privileged port on macOS and Windows without consulting a sysctl", () => {
    expect(canBindWithoutRoot(80, "darwin", unreadable)).toEqual({ ok: true });
    expect(canBindWithoutRoot(443, "win32", unreadable)).toEqual({ ok: true });
  });

  it("follows net.ipv4.ip_unprivileged_port_start on Linux", () => {
    expect(canBindWithoutRoot(80, "linux", () => "80\n")).toEqual({ ok: true });
    expect(canBindWithoutRoot(443, "linux", () => "80\n")).toEqual({ ok: true });
    expect(canBindWithoutRoot(79, "linux", () => "80\n")).toEqual({
      ok: false,
      reason: "Port 79 is below net.ipv4.ip_unprivileged_port_start (80).",
    });
    expect(canBindWithoutRoot(80, "linux", () => "1024\n")).toMatchObject({ ok: false });
  });

  it("reports an unreadable sysctl instead of guessing", () => {
    expect(canBindWithoutRoot(80, "linux", unreadable)).toEqual({
      ok: false,
      reason: "Could not read net.ipv4.ip_unprivileged_port_start.",
    });
  });

  it("refuses a privileged port on platforms it does not know", () => {
    expect(canBindWithoutRoot(80, "freebsd", unreadable)).toMatchObject({ ok: false });
  });
});

describe("isUnprivilegedEnvEnabled", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["1", "true"])("is on for PORTLESS_UNPRIVILEGED=%s", (value) => {
    vi.stubEnv("PORTLESS_UNPRIVILEGED", value);
    expect(isUnprivilegedEnvEnabled()).toBe(true);
  });

  it.each(["0", "false", "yes", ""])("is off for PORTLESS_UNPRIVILEGED=%s", (value) => {
    vi.stubEnv("PORTLESS_UNPRIVILEGED", value);
    expect(isUnprivilegedEnvEnabled()).toBe(false);
  });

  it("is off when unset", () => {
    vi.stubEnv("PORTLESS_UNPRIVILEGED", undefined);
    expect(isUnprivilegedEnvEnabled()).toBe(false);
  });
});

describe("collectPortlessEnvArgs", () => {
  it("forwards allowlisted proxy vars and excludes sharing credentials", () => {
    const args = collectPortlessEnvArgs(
      {
        PORTLESS_STATE_DIR: "/tmp/portless-state",
        PORTLESS_PORT: "443",
        PORTLESS_HTTPS: "1",
        PORTLESS_TLD: "localhost",
        PORTLESS_BIND_ALL: "1",
        PORTLESS_HTTP_REDIRECT: "0",
        PORTLESS_REDIRECT_PORT: "8080",
        PORTLESS_IDLE_EXIT: "0",
        PORTLESS_IDLE_EXIT_AFTER: "30",
        PORTLESS_SYNC_HOSTS: "0",
        PORTLESS_NETBIRD: "1",
        PORTLESS_NETBIRD_PASSWORD: "top-secret-password",
        PORTLESS_NETBIRD_PIN: "654321",
        PORTLESS_NETBIRD_GROUPS: "eng,ops",
        PORTLESS_NGROK: "1",
        PORTLESS_NGROK_CUSTOM_URL: "https://app.ngrok.dev",
        PORTLESS_TAILSCALE: "1",
        PORTLESS_TAILSCALE_PORT: "8443",
        PORTLESS_TAILSCALE_SERVICE: "api",
        PORTLESS_FUNNEL: "1",
        PORTLESS_CLOUDFLARE: "1",
        PORTLESS_UNKNOWN_SECRET: "nope",
        OTHER_ENV: "ignored",
      },
      new Set(["PORTLESS_STATE_DIR"])
    );

    expect(args).toEqual([
      "PORTLESS_PORT=443",
      "PORTLESS_HTTPS=1",
      "PORTLESS_TLD=localhost",
      "PORTLESS_BIND_ALL=1",
      "PORTLESS_HTTP_REDIRECT=0",
      "PORTLESS_REDIRECT_PORT=8080",
      "PORTLESS_IDLE_EXIT=0",
      "PORTLESS_IDLE_EXIT_AFTER=30",
      "PORTLESS_SYNC_HOSTS=0",
    ]);
  });
});

describe("spawnCommand", () => {
  it("exits with the child's code when an async cleanup hook never settles", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const exitCodes: Array<number | undefined> = [];
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exitCodes.push(code);
      return undefined as never;
    }) as typeof process.exit);
    try {
      let reportExit!: () => void;
      const childExited = new Promise<void>((resolve) => {
        reportExit = resolve;
      });
      spawnCommand([process.execPath, "-e", "process.exit(7)"], {
        onCleanup: () => new Promise<void>(() => {}),
        onExit: async () => {
          reportExit();
        },
      });

      // Wait for the real child to exit, then let finish() start cleanup and
      // arm the cleanup timeout, which is the only fake timer.
      await childExited;
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);

      // The race must not finish while the hook is still pending.
      await vi.advanceTimersByTimeAsync(4999);
      expect(exitSpy).not.toHaveBeenCalled();

      // The timeout releases the wait, so the CLI exits instead of hanging.
      await vi.advanceTimersByTimeAsync(1);
      expect(exitCodes).toEqual([7]);
    } finally {
      exitSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("proxySupportsLazyRoutes", () => {
  const servers: net.Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            (server as http.Server).closeAllConnections?.();
            server.close(() => resolve());
          })
      )
    );
  });

  async function listen(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
  ): Promise<number> {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as net.AddressInfo).port;
  }

  it("returns true when the proxy answers the current capability version", async () => {
    const port = await listen((_req, res) => {
      res.writeHead(204, { "X-Portless-Lazy": "2" });
      res.end();
    });
    await expect(proxySupportsLazyRoutes(port)).resolves.toBe(true);
  });

  it("returns false for a proxy that answers an earlier capability version", async () => {
    // Version 1 proxies forwarded a lazy route while its command booted.
    const port = await listen((_req, res) => {
      res.writeHead(204, { "X-Portless-Lazy": "1" });
      res.end();
    });
    await expect(proxySupportsLazyRoutes(port)).resolves.toBe(false);
  });

  it("returns false for a proxy without lazy support", async () => {
    const port = await listen((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    await expect(proxySupportsLazyRoutes(port)).resolves.toBe(false);
  });

  it("returns false when nothing listens", async () => {
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    await expect(proxySupportsLazyRoutes(port)).resolves.toBe(false);
  });
});
