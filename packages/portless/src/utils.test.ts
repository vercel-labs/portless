import net from "node:net";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, afterEach, beforeEach, vi, type MockInstance } from "vitest";
import {
  createLoopbackConnection,
  escapeHtml,
  explainUnsafeStateDir,
  findStateDirProblem,
  formatUptime,
  formatUrl,
  isErrnoException,
  isProcessAlive,
  parseHostname,
  parseLoopbackAddress,
  parseHostnames,
  parsePort,
  resolveUserHome,
} from "./utils.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: vi.fn(actual.lstatSync),
    readFileSync: vi.fn(actual.readFileSync),
    readlinkSync: vi.fn(actual.readlinkSync),
  };
});

const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("resolveUserHome", () => {
  it("uses the invoking user's home under sudo", () => {
    expect(
      resolveUserHome({
        platform: "linux",
        env: { SUDO_USER: "alice", HOME: "/root" },
        homedir: "/root",
        passwdHome: () => "/home/alice",
      })
    ).toBe("/home/alice");
  });

  it("keeps a preserved non-root home under sudo", () => {
    expect(
      resolveUserHome({
        platform: "darwin",
        env: { SUDO_USER: "alice", HOME: "/Users/alice" },
        homedir: "/var/root",
      })
    ).toBe("/Users/alice");
  });

  it("uses the effective user's home without sudo", () => {
    expect(
      resolveUserHome({
        platform: "linux",
        env: { HOME: "/root" },
        homedir: "/root",
      })
    ).toBe("/root");
  });

  it("falls back to the platform convention when passwd lookup fails", () => {
    expect(
      resolveUserHome({
        platform: "linux",
        env: { SUDO_USER: "alice", HOME: "/root" },
        homedir: "/root",
        passwdHome: () => null,
      })
    ).toBe("/home/alice");
  });
});

describe("escapeHtml", () => {
  it("escapes angle brackets", () => {
    expect(escapeHtml("<script>alert(1)</script>")).toBe("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("escapes ampersands", () => {
    expect(escapeHtml("foo & bar")).toBe("foo &amp; bar");
  });

  it("escapes quotes", () => {
    expect(escapeHtml("\"hello\" & 'world'")).toBe("&quot;hello&quot; &amp; &#39;world&#39;");
  });

  it("returns empty string unchanged", () => {
    expect(escapeHtml("")).toBe("");
  });

  it("leaves safe text unchanged", () => {
    expect(escapeHtml("hello world")).toBe("hello world");
  });
});

describe("isErrnoException", () => {
  it("returns true for a Node.js system error", () => {
    const err = new Error("fail") as NodeJS.ErrnoException;
    err.code = "ENOENT";
    expect(isErrnoException(err)).toBe(true);
  });

  it("returns false for a plain Error without code", () => {
    expect(isErrnoException(new Error("plain"))).toBe(false);
  });

  it("returns false for a string", () => {
    expect(isErrnoException("something")).toBe(false);
  });

  it("returns false for null", () => {
    expect(isErrnoException(null)).toBe(false);
  });

  it("returns false for undefined", () => {
    expect(isErrnoException(undefined)).toBe(false);
  });

  it("returns false for a plain object with code", () => {
    expect(isErrnoException({ code: "ENOENT", message: "fail" })).toBe(false);
  });

  it("returns false for an Error with a non-string code", () => {
    const err = new Error("fail");
    (err as unknown as Record<string, unknown>).code = 42;
    expect(isErrnoException(err)).toBe(false);
  });
});

describe("isProcessAlive", () => {
  it("returns true when signal 0 succeeds", () => {
    vi.spyOn(process, "kill").mockImplementation(() => true);

    expect(isProcessAlive(123)).toBe(true);
  });

  it("treats EPERM as an alive process", () => {
    const err = new Error("permission denied") as NodeJS.ErrnoException;
    err.code = "EPERM";
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw err;
    });

    expect(isProcessAlive(123)).toBe(true);
  });

  it("returns false when the process does not exist", () => {
    const err = new Error("missing") as NodeJS.ErrnoException;
    err.code = "ESRCH";
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw err;
    });

    expect(isProcessAlive(123)).toBe(false);
  });

  it("returns false for non-positive PIDs", () => {
    const spy = vi.spyOn(process, "kill");

    expect(isProcessAlive(0)).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("formatUrl", () => {
  it("omits port for standard HTTP port (80)", () => {
    expect(formatUrl("myapp.localhost", 80)).toBe("http://myapp.localhost");
  });

  it("includes port for non-standard ports", () => {
    expect(formatUrl("myapp.localhost", 1355)).toBe("http://myapp.localhost:1355");
    expect(formatUrl("myapp.localhost", 8080)).toBe("http://myapp.localhost:8080");
    expect(formatUrl("myapp.localhost", 3000)).toBe("http://myapp.localhost:3000");
  });
});

describe("formatUptime", () => {
  const NOW = 1_700_000_000_000;

  it.each([
    [59_000, "59s"],
    [60_000, "1m"],
    [59 * 60_000, "59m"],
    [60 * 60_000, "1h"],
    [119 * 60_000, "1h"],
    [23 * 60 * 60_000, "23h"],
    [24 * 60 * 60_000, "1d"],
    [400 * 24 * 60 * 60_000, "400d"],
  ])("a route registered %d ms ago shows %s", (ageMs, expected) => {
    expect(formatUptime(NOW - ageMs, NOW)).toBe(expected);
  });

  it("shows 0s for a registration time 30 seconds in the future", () => {
    expect(formatUptime(NOW + 30_000, NOW)).toBe("0s");
  });

  it("shows nothing for a registration time 2 minutes in the future", () => {
    expect(formatUptime(NOW + 120_000, NOW)).toBeNull();
  });

  it.each([undefined, 0, -1000, NaN, "1700000000000"])(
    "shows nothing for an invalid registration time %s",
    (registeredAt) => {
      expect(formatUptime(registeredAt, NOW)).toBeNull();
    }
  );
});

describe("parseHostname", () => {
  it("appends .localhost to simple name", () => {
    expect(parseHostname("myapp")).toBe("myapp.localhost");
  });

  it("preserves existing .localhost suffix", () => {
    expect(parseHostname("myapp.localhost")).toBe("myapp.localhost");
  });

  it("strips http:// protocol", () => {
    expect(parseHostname("http://myapp")).toBe("myapp.localhost");
  });

  it("strips https:// protocol", () => {
    expect(parseHostname("https://myapp")).toBe("myapp.localhost");
  });

  it("strips an uppercase or mixed-case protocol", () => {
    expect(parseHostname("HTTP://myapp.localhost")).toBe("myapp.localhost");
    expect(parseHostname("HTTPS://myapp")).toBe("myapp.localhost");
    expect(parseHostname("Https://MyApp/path")).toBe("myapp.localhost");
  });

  it("strips path after hostname", () => {
    expect(parseHostname("myapp/some/path")).toBe("myapp.localhost");
  });

  it("strips protocol and path", () => {
    expect(parseHostname("http://myapp.localhost/path")).toBe("myapp.localhost");
  });

  it("converts to lowercase", () => {
    expect(parseHostname("MyApp")).toBe("myapp.localhost");
  });

  it("handles subdomain-style names", () => {
    expect(parseHostname("api.myapp")).toBe("api.myapp.localhost");
  });

  it("handles hyphens", () => {
    expect(parseHostname("my-app")).toBe("my-app.localhost");
  });

  it("throws on empty input", () => {
    expect(() => parseHostname("")).toThrow("Hostname cannot be empty");
  });

  it("throws on whitespace-only input", () => {
    expect(() => parseHostname("   ")).toThrow("Hostname cannot be empty");
  });

  it("throws on invalid characters", () => {
    expect(() => parseHostname("my app")).toThrow("Invalid hostname");
  });

  it("throws on hostname starting with hyphen", () => {
    expect(() => parseHostname("-myapp")).toThrow("Invalid hostname");
  });

  it("throws on hostname ending with hyphen", () => {
    expect(() => parseHostname("myapp-")).toThrow("Invalid hostname");
  });

  it("throws on special characters", () => {
    expect(() => parseHostname("my@app")).toThrow("Invalid hostname");
  });

  it("throws on consecutive dots", () => {
    expect(() => parseHostname("my..app")).toThrow("consecutive dots are not allowed");
  });

  it("accepts numeric hostnames", () => {
    expect(parseHostname("123")).toBe("123.localhost");
  });

  it("handles protocol with .localhost already present", () => {
    expect(parseHostname("https://test.localhost")).toBe("test.localhost");
  });

  it("throws on label exceeding 63 characters", () => {
    const longLabel = "a".repeat(64);
    expect(() => parseHostname(longLabel)).toThrow("exceeds 63-character DNS limit");
  });

  it("accepts label at exactly 63 characters", () => {
    const label63 = "a".repeat(63);
    expect(parseHostname(label63)).toBe(`${label63}.localhost`);
  });

  it("throws when any label in multi-part hostname exceeds 63 characters", () => {
    const longLabel = "a".repeat(64);
    expect(() => parseHostname(`prefix.${longLabel}`)).toThrow("exceeds 63-character DNS limit");
  });

  describe("custom TLD", () => {
    it("appends custom TLD suffix", () => {
      expect(parseHostname("myapp", "test")).toBe("myapp.test");
    });

    it("preserves existing custom TLD suffix", () => {
      expect(parseHostname("myapp.test", "test")).toBe("myapp.test");
    });

    it("strips .localhost suffix when using a different TLD", () => {
      expect(parseHostname("myapp.localhost", "test")).toBe("myapp.test");
    });

    it("strips .localhost subdomain suffix when using a different TLD", () => {
      expect(parseHostname("api.myapp.localhost", "test")).toBe("api.myapp.test");
    });

    it("handles subdomain with custom TLD", () => {
      expect(parseHostname("api.myapp", "test")).toBe("api.myapp.test");
    });

    it("handles multi-segment custom TLDs", () => {
      expect(parseHostname("myapp", "local.example.dev")).toBe("myapp.local.example.dev");
      expect(parseHostname("api.myapp", "local.example.dev")).toBe("api.myapp.local.example.dev");
      expect(parseHostname("myapp.local.example.dev", "local.example.dev")).toBe(
        "myapp.local.example.dev"
      );
    });

    it("rejects a final hostname over 253 characters", () => {
      const label = "a".repeat(63);
      const tld = [label, label, label, "b".repeat(60)].join(".");
      expect(() => parseHostname("myapp", tld)).toThrow("exceeds 253-character DNS limit");
    });

    it("throws on empty input with custom TLD", () => {
      expect(() => parseHostname("", "test")).toThrow("Hostname cannot be empty");
    });

    it("throws on bare TLD suffix", () => {
      expect(() => parseHostname(".test", "test")).toThrow("Hostname cannot be empty");
    });

    it("validates characters with custom TLD", () => {
      expect(() => parseHostname("my app", "test")).toThrow("Invalid hostname");
    });

    it("works with dev TLD", () => {
      expect(parseHostname("myapp", "dev")).toBe("myapp.dev");
    });
  });
});

describe("parseHostnames", () => {
  it("builds one hostname per TLD", () => {
    expect(parseHostnames("myapp", ["localhost", "test"])).toEqual([
      "myapp.localhost",
      "myapp.test",
    ]);
  });

  it("strips an active TLD before building all hostnames", () => {
    expect(parseHostnames("api.myapp.test", ["localhost", "test"])).toEqual([
      "api.myapp.localhost",
      "api.myapp.test",
    ]);
  });

  it("strips a configured TLD before expanding only the selected TLDs", () => {
    expect(parseHostnames("api.myapp.test", ["localhost", "test"], ["localhost"])).toEqual([
      "api.myapp.localhost",
    ]);
    expect(() => parseHostnames("api.myapp.test", ["localhost", "test"], ["dev"])).toThrow(Error);
  });

  it("strips the longest matching TLD when configured TLDs overlap", () => {
    expect(parseHostnames("app.dev.example.com", ["example.com", "dev.example.com"])).toEqual([
      "app.example.com",
      "app.dev.example.com",
    ]);
  });

  it("strips an uppercase protocol before building hostnames", () => {
    expect(parseHostnames("HTTPS://myapp.test", ["localhost", "test"])).toEqual([
      "myapp.localhost",
      "myapp.test",
    ]);
  });

  it("deduplicates TLDs", () => {
    expect(parseHostnames("myapp", ["test", "test"])).toEqual(["myapp.test"]);
  });

  it("skips a TLD that pushes the hostname past 253 chars and keeps the rest", () => {
    const label = "a".repeat(62);
    const longTld = [label, label, label, label].join("."); // 251 chars, valid TLD
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(parseHostnames("myapp", ["localhost", longTld])).toEqual(["myapp.localhost"]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(longTld));
    } finally {
      warn.mockRestore();
    }
  });

  it("still throws when no TLD survives", () => {
    expect(() => parseHostnames("my..app", ["localhost", "test"])).toThrow(/consecutive dots/);
  });
});

describe("parsePort", () => {
  it("accepts whole numbers from 1 to 65535", () => {
    expect(parsePort("1")).toBe(1);
    expect(parsePort("8123")).toBe(8123);
    expect(parsePort("65535")).toBe(65535);
    expect(parsePort(" 3000 ")).toBe(3000);
  });

  it("rejects out of range and malformed values", () => {
    for (const value of [
      "",
      "0",
      "65536",
      "192.168.1.1:8123",
      "8123abc",
      "81.23",
      "1e3",
      "30 00",
      "3000abc",
      "-1",
    ]) {
      expect(parsePort(value)).toBeNull();
    }
  });
});

describe("parseLoopbackAddress", () => {
  it.each(["127.0.0.1", "127.0.0.2", "127.1.2.3", "127.255.255.254", "::1"])(
    "accepts the loopback address %s",
    (address) => {
      expect(parseLoopbackAddress(address)).toBe(address);
    }
  );

  it.each([
    "",
    "localhost",
    "0.0.0.0",
    "128.0.0.1",
    "10.0.0.2",
    "192.168.1.5",
    "::",
    "fe80::1",
    "::ffff:127.0.0.1",
    "127.0.0",
    "127.0.0.2/8",
    "127.0.0.2:3000",
  ])("rejects %s", (value) => {
    expect(parseLoopbackAddress(value)).toBeNull();
  });

  it("trims surrounding whitespace and IPv6 brackets", () => {
    expect(parseLoopbackAddress(" 127.0.0.2 ")).toBe("127.0.0.2");
    expect(parseLoopbackAddress("[::1]")).toBe("::1");
  });
});

describe("createLoopbackConnection", () => {
  afterEach(() => vi.useRealTimers());

  function mockAttempts() {
    const sockets = [new net.Socket(), new net.Socket()];
    const connect = vi
      .spyOn(net, "connect")
      .mockReturnValueOnce(sockets[0])
      .mockReturnValueOnce(sockets[1]);
    return { sockets, connect };
  }

  it("waits for pending IPv4 despite refused IPv6 and elapsed time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { sockets, connect } = mockAttempts();
    const callback = vi.fn();
    const cancel = createLoopbackConnection(1234, callback);
    expect(connect).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(connect.mock.calls).toEqual([
      [{ host: "127.0.0.1", port: 1234, family: 4 }],
      [{ host: "::1", port: 1234, family: 6 }],
    ]);
    sockets[1].emit("error", Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
    vi.advanceTimersByTime(2_147_483_647);
    expect(callback).not.toHaveBeenCalled();
    expect(sockets[0].destroyed).toBe(false);
    sockets[0].emit("connect");
    expect(callback).toHaveBeenCalledExactlyOnceWith(null, sockets[0]);
    expect(sockets[1].destroyed).toBe(true);
    cancel();
    expect(sockets[0].destroyed).toBe(false);
    sockets[0].destroy();
  });

  it("dials only the given loopback address and reports its failure alone", async () => {
    const socket = new net.Socket();
    const connect = vi.spyOn(net, "connect").mockReturnValue(socket);
    const callback = vi.fn();
    createLoopbackConnection(1234, callback, "127.0.0.2");
    await Promise.resolve();
    expect(connect.mock.calls).toEqual([[{ host: "127.0.0.2", port: 1234, family: 4 }]]);
    const refused = Object.assign(new Error("refused"), {
      code: "ECONNREFUSED",
      address: "127.0.0.2",
      port: 1234,
      syscall: "connect",
    });
    socket.emit("error", refused);
    expect(callback).toHaveBeenCalledTimes(1);
    const error = callback.mock.calls[0][0];
    expect(error.code).toBe("ECONNREFUSED");
    expect(error.message).toBe("Connection to 127.0.0.2 failed");
    expect(error.errors).toEqual([refused]);
  });

  it("refuses a non-loopback address instead of dialing it", async () => {
    const connect = vi.spyOn(net, "connect");
    const callback = vi.fn();
    createLoopbackConnection(1234, callback, "10.0.0.2");
    expect(connect).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(connect).not.toHaveBeenCalled();
    expect(callback).toHaveBeenCalledTimes(1);
    const error = callback.mock.calls[0][0];
    expect(error.code).toBe("EINVAL");
    expect(error.address).toBe("10.0.0.2");
    expect(error.port).toBe(1234);
    expect(error.message).toContain("non-loopback");
  });

  it("normalizes a bracketed loopback address before dialing", async () => {
    const socket = new net.Socket();
    const connect = vi.spyOn(net, "connect").mockReturnValue(socket);
    createLoopbackConnection(1234, vi.fn(), "[::1]");
    await Promise.resolve();
    expect(connect.mock.calls).toEqual([[{ host: "::1", port: 1234, family: 6 }]]);
    socket.destroy();
  });

  it("stays silent when a malformed address is cancelled first", async () => {
    const callback = vi.fn();
    const cancel = createLoopbackConnection(1234, callback, "localhost");
    cancel();
    await Promise.resolve();
    expect(callback).not.toHaveBeenCalled();
  });

  it("preserves both family failures in an AggregateError", async () => {
    const { sockets } = mockAttempts();
    const callback = vi.fn();
    createLoopbackConnection(1234, callback);
    await Promise.resolve();
    const errors = ["127.0.0.1", "::1"].map((address) =>
      Object.assign(new Error("refused"), {
        code: "ECONNREFUSED",
        address,
        port: 1234,
        syscall: "connect",
      })
    );
    sockets[1].emit("error", errors[1]);
    expect(callback).not.toHaveBeenCalled();
    sockets[0].emit("error", errors[0]);
    expect(callback).toHaveBeenCalledTimes(1);
    const error = callback.mock.calls[0][0];
    expect(error).toBeInstanceOf(AggregateError);
    expect(error.errors).toEqual(errors);
    expect(error.code).toBe("ECONNREFUSED");
    expect(sockets.every((socket) => socket.destroyed)).toBe(true);
    sockets[0].emit("error", errors[0]);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it.each([0, 1])(
    "hands off winner %s synchronously and ignores late loser events",
    async (winner) => {
      const { sockets } = mockAttempts();
      const callback = vi.fn();
      createLoopbackConnection(1234, callback);
      await Promise.resolve();
      const loser = sockets[1 - winner];
      sockets[winner].emit("connect");
      expect(callback).toHaveBeenCalledExactlyOnceWith(null, sockets[winner]);
      expect(loser.destroyed).toBe(true);
      expect(loser.listenerCount("connect")).toBe(0);
      expect(sockets[winner].listenerCount("error")).toBe(0);
      loser.emit("connect");
      loser.emit("error", new Error("late failure"));
      expect(callback).toHaveBeenCalledTimes(1);
      await new Promise<void>((resolve) => loser.once("close", resolve));
      expect(loser.listenerCount("error")).toBe(0);
      sockets[winner].destroy();
    }
  );

  it("counts a close before connect as a family failure", async () => {
    const { sockets } = mockAttempts();
    const callback = vi.fn();
    createLoopbackConnection(1234, callback);
    await Promise.resolve();
    sockets[0].emit("close");
    expect(callback).not.toHaveBeenCalled();
    expect(sockets[0].listenerCount("error")).toBe(0);
    const refused = Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
    sockets[1].emit("error", refused);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0][0].errors).toEqual([
      expect.objectContaining({ code: "ECONNRESET", address: "127.0.0.1", port: 1234 }),
      refused,
    ]);
  });

  it("cancels before startup without launching sockets", async () => {
    const { connect } = mockAttempts();
    const callback = vi.fn();
    const cancel = createLoopbackConnection(1234, callback);
    cancel();
    cancel();
    await Promise.resolve();
    expect(connect).not.toHaveBeenCalled();
    expect(callback).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ code: "ABORT_ERR" }),
      undefined
    );
  });

  it("cancels both pending attempts and ignores late events", async () => {
    const { sockets } = mockAttempts();
    const callback = vi.fn();
    const cancel = createLoopbackConnection(1234, callback);
    await Promise.resolve();
    cancel();
    cancel();
    expect(sockets.every((socket) => socket.destroyed)).toBe(true);
    for (const socket of sockets) {
      socket.emit("error", new Error("late failure"));
      socket.emit("connect");
    }
    expect(callback).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ code: "ABORT_ERR" }),
      undefined
    );
  });

  it.for(["127.0.0.1", "::1"])(
    "connects to %s despite a 2.6-second event-loop stall",
    async (host, ctx) => {
      const server = net.createServer((socket) => {
        socket.on("error", () => {});
        socket.end("connected");
      });
      const listening = await new Promise<boolean>((resolve, reject) => {
        server.once("error", (error) => (host === "::1" ? resolve(false) : reject(error)));
        server.listen(0, host, () => resolve(true));
      });
      if (!listening) {
        ctx.skip();
        return;
      }
      const port = (server.address() as net.AddressInfo).port;
      let socket: net.Socket | undefined;
      let cancel = () => {};
      try {
        const result = new Promise<string>((resolve, reject) => {
          cancel = createLoopbackConnection(port, (error, connected) => {
            if (error) return reject(error);
            socket = connected!;
            let data = "";
            socket.on("data", (chunk) => (data += chunk));
            socket.once("end", () => resolve(data));
            socket.once("error", reject);
          });
        });
        await Promise.resolve();
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2600);
        await expect(result).resolves.toBe("connected");
      } finally {
        cancel();
        socket?.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  );
});

type FakeEntry = { uid: number; mode: number; type?: "dir" | "link" };

const CURRENT_UID = 1000;
const OVERFLOW_UID = 65534;
const STATE_DIR = "/home/agent/.portless";
const TMP_STATE_DIR = "/tmp/agent/.portless";
const NAMESPACE_UID_MAP = "      1000          0          1\n";

function fakeStat(entry: FakeEntry): fs.Stats {
  return {
    uid: entry.uid,
    mode: entry.mode,
    isDirectory: () => (entry.type ?? "dir") === "dir",
    isSymbolicLink: () => entry.type === "link",
  } as unknown as fs.Stats;
}

function missing(target: string): Error {
  return Object.assign(new Error(`ENOENT: no such file or directory, lstat '${target}'`), {
    code: "ENOENT",
  });
}

function installFs(entries: Record<string, FakeEntry>): void {
  vi.mocked(fs.lstatSync).mockImplementation(((target: fs.PathLike) => {
    const entry = entries[String(target)];
    if (!entry) throw missing(String(target));
    return fakeStat(entry);
  }) as typeof fs.lstatSync);
}

function installProc(files: Record<string, string | null>): void {
  vi.mocked(fs.readFileSync).mockImplementation(((target: fs.PathLike) => {
    const content = files[String(target)];
    if (content === undefined || content === null) throw missing(String(target));
    return content;
  }) as typeof fs.readFileSync);
}

function installReadlink(links: Record<string, string>): void {
  vi.mocked(fs.readlinkSync).mockImplementation(((target: fs.PathLike) => {
    const link = links[String(target)];
    if (link === undefined) throw missing(String(target));
    return link;
  }) as typeof fs.readlinkSync);
}

function installNamespace(
  uidMap: string | null = NAMESPACE_UID_MAP,
  overflowUid: string | null = "65534\n"
): void {
  installProc({ "/proc/self/uid_map": uidMap, "/proc/sys/kernel/overflowuid": overflowUid });
}

function pathTree(
  stateDir: string,
  owners: Record<string, FakeEntry> = {}
): Record<string, FakeEntry> {
  const entries: Record<string, FakeEntry> = { "/": { uid: 0, mode: 0o755 } };
  for (let current = path.dirname(stateDir); current !== "/"; current = path.dirname(current)) {
    entries[current] = { uid: CURRENT_UID, mode: 0o755 };
  }
  entries[stateDir] = { uid: CURRENT_UID, mode: 0o755 };
  return { ...entries, ...owners };
}

describe("state directory trust", () => {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  const previousSudoUid = process.env.SUDO_UID;
  let getuidSpy: MockInstance<() => number> | undefined;

  function setPlatform(platform: NodeJS.Platform): void {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
  }

  beforeEach(() => {
    setPlatform("linux");
    getuidSpy = process.getuid
      ? vi.spyOn(process, "getuid").mockReturnValue(CURRENT_UID)
      : undefined;
  });

  afterEach(() => {
    vi.mocked(fs.lstatSync).mockImplementation(actualFs.lstatSync);
    vi.mocked(fs.readFileSync).mockImplementation(actualFs.readFileSync);
    vi.mocked(fs.readlinkSync).mockImplementation(actualFs.readlinkSync);
    Object.defineProperty(process, "platform", platformDescriptor);
    getuidSpy?.mockRestore();
    getuidSpy = undefined;
    if (previousSudoUid === undefined) delete process.env.SUDO_UID;
    else process.env.SUDO_UID = previousSudoUid;
  });

  it.skipIf(process.platform === "win32").each([
    ["home directory ancestors", STATE_DIR, { "/home": { uid: OVERFLOW_UID, mode: 0o755 } }],
    ["root ancestors", STATE_DIR, { "/": { uid: OVERFLOW_UID, mode: 0o755 } }],
    ["sticky shared ancestors", TMP_STATE_DIR, { "/tmp": { uid: OVERFLOW_UID, mode: 0o1777 } }],
  ] as Array<[string, string, Record<string, FakeEntry>]>)(
    "trusts an unmapped overflow UID on %s inside a Linux user namespace",
    (_label, stateDir, owners) => {
      installNamespace();
      installFs(pathTree(stateDir, owners));
      expect(findStateDirProblem(stateDir)).toBeNull();
    }
  );

  it.skipIf(process.platform === "win32")(
    "honors a custom overflow UID from /proc when it is unmapped",
    () => {
      installNamespace(NAMESPACE_UID_MAP, "65535\n");
      installFs(
        pathTree(STATE_DIR, {
          "/home": { uid: 65535, mode: 0o755 },
          "/home/agent": { uid: 65535, mode: 0o755 },
        })
      );
      expect(findStateDirProblem(STATE_DIR)).toBeNull();
      installFs(pathTree(STATE_DIR, { "/home": { uid: OVERFLOW_UID, mode: 0o755 } }));
      expect(findStateDirProblem(STATE_DIR)).toEqual({ reason: "unsafe-parent", path: "/home" });
    }
  );

  it.skipIf(process.platform === "win32")(
    "falls back to 65534 when /proc/sys/kernel/overflowuid is unreadable",
    () => {
      installNamespace(NAMESPACE_UID_MAP, null);
      installFs(pathTree(STATE_DIR, { "/home": { uid: OVERFLOW_UID, mode: 0o755 } }));
      expect(findStateDirProblem(STATE_DIR)).toBeNull();
    }
  );

  it.skipIf(process.platform === "win32")(
    "falls back to 65534 when /proc/sys/kernel/overflowuid is out of range",
    () => {
      installNamespace(NAMESPACE_UID_MAP, "70000\n");
      installFs(pathTree(STATE_DIR, { "/home": { uid: OVERFLOW_UID, mode: 0o755 } }));
      expect(findStateDirProblem(STATE_DIR)).toBeNull();
    }
  );

  it.skipIf(process.platform === "win32")(
    "rejects a state directory owned by the overflow UID inside a Linux user namespace",
    () => {
      installNamespace();
      installFs({ ...pathTree(STATE_DIR), [STATE_DIR]: { uid: OVERFLOW_UID, mode: 0o755 } });
      expect(findStateDirProblem(STATE_DIR)).toEqual({ reason: "foreign-owner", path: STATE_DIR });
    }
  );

  it.skipIf(process.platform === "win32")("rejects a world-writable state directory", () => {
    installNamespace();
    installFs({ ...pathTree(STATE_DIR), [STATE_DIR]: { uid: CURRENT_UID, mode: 0o777 } });
    expect(findStateDirProblem(STATE_DIR)).toEqual({
      reason: "writable-by-others",
      path: STATE_DIR,
    });
  });

  it.skipIf(process.platform === "win32")(
    "rejects a non-sticky world-writable overflow-owned ancestor",
    () => {
      installNamespace();
      installFs(pathTree(STATE_DIR, { "/home": { uid: OVERFLOW_UID, mode: 0o777 } }));
      expect(findStateDirProblem(STATE_DIR)).toEqual({ reason: "unsafe-parent", path: "/home" });
    }
  );

  it.skipIf(process.platform === "win32")(
    "accepts a caller-owned symlink under overflow-owned ancestors",
    () => {
      const link = "/home/agent/current";
      installNamespace();
      installFs({
        "/": { uid: 0, mode: 0o755 },
        "/home": { uid: OVERFLOW_UID, mode: 0o755 },
        "/home/agent": { uid: OVERFLOW_UID, mode: 0o755 },
        [link]: { uid: CURRENT_UID, mode: 0o777, type: "link" },
        [STATE_DIR]: { uid: CURRENT_UID, mode: 0o755 },
      });
      installReadlink({ [link]: STATE_DIR });
      expect(explainUnsafeStateDir(link)).toBeNull();
    }
  );

  it.skipIf(process.platform === "win32")("rejects a symlink owned by the overflow UID", () => {
    const link = "/home/agent/current";
    installNamespace();
    installFs({
      "/": { uid: 0, mode: 0o755 },
      "/home": { uid: OVERFLOW_UID, mode: 0o755 },
      "/home/agent": { uid: OVERFLOW_UID, mode: 0o755 },
      [link]: { uid: OVERFLOW_UID, mode: 0o777, type: "link" },
    });
    expect(explainUnsafeStateDir(link)).toBe(`other users can redirect it through ${link}`);
  });

  it.skipIf(process.platform === "win32")(
    "trusts root but not the sudo overflow UID as a state directory owner",
    () => {
      getuidSpy?.mockReturnValue(0);
      process.env.SUDO_UID = "65534";
      installNamespace("0 1000 1\n");
      installFs({
        ...pathTree(STATE_DIR, {
          "/": { uid: OVERFLOW_UID, mode: 0o755 },
          "/home": { uid: OVERFLOW_UID, mode: 0o755 },
          "/home/agent": { uid: OVERFLOW_UID, mode: 0o755 },
        }),
        [STATE_DIR]: { uid: 0, mode: 0o755 },
      });
      expect(findStateDirProblem(STATE_DIR)).toBeNull();
    }
  );

  it.skipIf(process.platform === "win32")(
    "rejects a state directory owned by the sudo overflow UID",
    () => {
      getuidSpy?.mockReturnValue(0);
      process.env.SUDO_UID = "65534";
      installNamespace("0 1000 1\n");
      installFs({ ...pathTree(STATE_DIR), [STATE_DIR]: { uid: OVERFLOW_UID, mode: 0o755 } });
      expect(findStateDirProblem(STATE_DIR)).toEqual({ reason: "foreign-owner", path: STATE_DIR });
    }
  );

  it.skipIf(process.platform === "win32")(
    "rejects a symlink owned by the sudo overflow UID",
    () => {
      const link = "/home/agent/current";
      getuidSpy?.mockReturnValue(0);
      process.env.SUDO_UID = "65534";
      installNamespace("0 1000 1\n");
      installFs({
        "/": { uid: OVERFLOW_UID, mode: 0o755 },
        "/home": { uid: OVERFLOW_UID, mode: 0o755 },
        "/home/agent": { uid: OVERFLOW_UID, mode: 0o755 },
        [link]: { uid: OVERFLOW_UID, mode: 0o777, type: "link" },
      });
      expect(explainUnsafeStateDir(link)).toBe(`other users can redirect it through ${link}`);
    }
  );

  it.skipIf(process.platform === "win32")(
    "trusts a caller-owned state directory under root-owned ancestors when 0 is the overflow UID",
    () => {
      installNamespace("1000 1000 1\n", "0\n");
      installFs(
        pathTree(STATE_DIR, {
          "/home": { uid: 0, mode: 0o755 },
          "/home/agent": { uid: 0, mode: 0o755 },
        })
      );
      expect(findStateDirProblem(STATE_DIR)).toBeNull();
    }
  );

  it.skipIf(process.platform === "win32")(
    "rejects a state directory owned by the unmapped overflow UID 0",
    () => {
      installNamespace("1000 1000 1\n", "0\n");
      installFs({ ...pathTree(STATE_DIR), [STATE_DIR]: { uid: 0, mode: 0o755 } });
      expect(findStateDirProblem(STATE_DIR)).toEqual({ reason: "foreign-owner", path: STATE_DIR });
    }
  );

  it.skipIf(process.platform === "win32").each([
    ["a standard Linux host", "linux", "         0          0 4294967295\n"],
    ["a user namespace that maps the overflow UID", "linux", "0 1000 1\n1 100000 65536\n"],
    ["an unreadable uid map", "linux", null],
    ["an empty uid map", "linux", ""],
    ["an out-of-range uid map", "linux", "1000 4294967294 2\n"],
    ["a malformed uid map line", "linux", "0 1000 1\n0 1000\n"],
    ["a darwin host", "darwin", NAMESPACE_UID_MAP],
  ] as Array<[string, NodeJS.Platform, string | null]>)(
    "rejects a 65534-owned ancestor on %s",
    (_label, platform, uidMap) => {
      setPlatform(platform);
      installNamespace(uidMap);
      installFs(pathTree(STATE_DIR, { "/home": { uid: OVERFLOW_UID, mode: 0o755 } }));
      expect(findStateDirProblem(STATE_DIR)).toEqual({ reason: "unsafe-parent", path: "/home" });
    }
  );

  it("skips ownership checks on win32", () => {
    setPlatform("win32");
    installFs({ "/state": { uid: OVERFLOW_UID, mode: 0o777 } });
    expect(findStateDirProblem("/state")).toBeNull();
  });
});
