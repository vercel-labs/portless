import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  BIND_FILE,
  DEFAULT_HTTP_REDIRECT_PORT,
  DEFAULT_TLD,
  PID_FILE,
  PORT_FILE,
  ProxyState,
  REDIRECT_PORT_FILE,
  matchedTld,
  normalizeTlds,
  primaryTld,
  readProxyStateFile,
} from "./proxy-state.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, fchownSync: vi.fn(actual.fchownSync) };
});

const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");

describe("ProxyState", () => {
  let dir: string;
  let state: ProxyState;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-proxy-state-"));
    state = new ProxyState(dir);
    vi.mocked(fs.fchownSync).mockImplementation(actualFs.fchownSync);
    vi.mocked(fs.fchownSync).mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("hands all published state files back to the invoking sudo user via fchown", () => {
    const fchown = vi.mocked(fs.fchownSync);
    if (process.platform !== "win32") {
      const uid = process.getuid?.() ?? 1000;
      const gid = process.getgid?.() ?? uid;
      vi.spyOn(process, "getuid").mockReturnValue(0);
      vi.stubEnv("SUDO_UID", String(uid));
      vi.stubEnv("SUDO_GID", String(gid));
      fchown.mockImplementation(() => undefined);
    }
    state.publishListener(1234, 443, "start-time");
    state.publish({
      tls: true,
      customCert: true,
      unprivileged: true,
      lanIp: "192.168.1.42",
      tlds: ["localhost", "test"],
    });
    if (process.platform !== "win32") {
      const uid = Number(process.env.SUDO_UID);
      const gid = Number(process.env.SUDO_GID);
      expect(fchown.mock.calls.length).toBeGreaterThanOrEqual(9);
      for (const [, targetUid, targetGid] of fchown.mock.calls) {
        expect(targetUid).toBe(uid);
        expect(targetGid).toBe(gid);
      }
    }
    expect(fs.readFileSync(path.join(dir, "proxy.start"), "utf-8")).toBe("start-time");
    state.reset();
    expect(fs.existsSync(path.join(dir, "proxy.start"))).toBe(false);
  });

  it("reads defaults from an empty directory", () => {
    expect(state.read()).toEqual({
      pid: null,
      startTime: null,
      port: null,
      tls: false,
      customCert: false,
      unprivileged: false,
      bindAll: false,
      bind: "loopback",
      lanIp: null,
      tlds: [DEFAULT_TLD],
      httpRedirectPort: null,
    });
  });

  it("reads the port, and null when the port file is garbage", () => {
    fs.writeFileSync(path.join(dir, PORT_FILE), "1355");
    expect(state.read().port).toBe(1355);
    fs.writeFileSync(path.join(dir, PORT_FILE), "not-a-port");
    expect(state.read().port).toBeNull();
  });

  it("round-trips every published field", () => {
    state.publishListener(4321, 443, "start-time");
    state.publish({
      tls: true,
      customCert: true,
      unprivileged: true,
      bindAll: true,
      lanIp: "192.168.1.42",
      tlds: ["localhost", "test"],
      httpRedirectPort: 8080,
    });
    expect(state.read()).toEqual({
      pid: 4321,
      startTime: "start-time",
      port: 443,
      tls: true,
      customCert: true,
      unprivileged: true,
      bindAll: true,
      bind: "wildcard",
      lanIp: "192.168.1.42",
      tlds: ["localhost", "test"],
      httpRedirectPort: 8080,
    });
  });

  it("stores a custom cert only alongside TLS", () => {
    state.publish({
      tls: false,
      customCert: true,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
    });
    expect(state.read().customCert).toBe(false);
  });

  it("writes the tld files for a custom list and drops them for the default", () => {
    state.publish({
      tls: false,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: ["localhost", "test"],
    });
    expect(fs.readFileSync(path.join(dir, "proxy.tld"), "utf-8")).toBe("localhost");
    expect(fs.readFileSync(path.join(dir, "proxy.tlds"), "utf-8")).toBe("localhost\ntest\n");

    state.publish({
      tls: false,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
    });
    expect(fs.existsSync(path.join(dir, "proxy.tld"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "proxy.tlds"))).toBe(false);
    expect(state.read().tlds).toEqual([DEFAULT_TLD]);
  });

  it("falls back to the legacy proxy.tld file", () => {
    fs.writeFileSync(path.join(dir, "proxy.tld"), "local");
    expect(state.read()).toMatchObject({ tlds: ["local"], lanIp: null });
  });

  it("skips invalid persisted tld entries instead of dropping the list", () => {
    const sensitive = `private-${"a".repeat(70)}`;
    fs.writeFileSync(path.join(dir, "proxy.tlds"), JSON.stringify(["test", sensitive, "internal"]));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(state.read().tlds).toEqual(["test", "internal"]);
      expect(warn).toHaveBeenCalledWith("Warning: ignoring invalid TLD entry in proxy.tlds");
      expect(JSON.stringify(warn.mock.calls)).not.toContain(sensitive);
    } finally {
      warn.mockRestore();
    }
  });

  it("reads individual settings without parsing persisted TLDs", () => {
    fs.writeFileSync(path.join(dir, "proxy.tlds"), JSON.stringify(["invalid name"]));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(state.readPort()).toBeNull();
      expect(state.readTls()).toBe(false);
      expect(state.readCustomCert()).toBe(false);
      expect(state.readUnprivileged()).toBe(false);
      expect(state.readLanIp()).toBeNull();
      expect(warn).not.toHaveBeenCalled();
      expect(state.readTlds()).toEqual([DEFAULT_TLD]);
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  it.skipIf(process.platform === "win32")("ignores symlinked proxy state files", () => {
    const target = path.join(dir, "private-data");
    fs.writeFileSync(target, "sensitive.example");
    for (const name of [
      "proxy.tlds",
      "proxy.tld",
      "proxy.lan",
      "proxy.tls",
      "proxy.custom-cert",
      "proxy.port",
      "proxy.unprivileged",
      "proxy.pid",
      "proxy.start",
      "proxy.bind-all",
      "proxy.bind",
      "proxy.redirect-port",
    ]) {
      fs.symlinkSync(target, path.join(dir, name));
    }
    expect(state.read()).toEqual({
      pid: null,
      startTime: null,
      port: null,
      tls: false,
      customCert: false,
      unprivileged: false,
      bindAll: false,
      bind: "loopback",
      lanIp: null,
      tlds: [DEFAULT_TLD],
      httpRedirectPort: null,
    });
    expect(() => readProxyStateFile(path.join(dir, "proxy.port"))).toThrow(
      "Refusing symlinked file"
    );
    expect(() => state.readRawPort()).toThrow("Refusing symlinked file");
    expect(() => state.readRawPid()).toThrow("Refusing symlinked file");
    expect(() => state.readRawStartTime()).toThrow("Refusing symlinked file");
    expect(fs.readFileSync(target, "utf-8")).toBe("sensitive.example");
  });

  it.skipIf(process.platform === "win32")(
    "replaces planted state symlinks without modifying their target",
    () => {
      const target = path.join(dir, "private-data");
      fs.writeFileSync(target, "sensitive data");
      const files = [
        "proxy.pid",
        "proxy.port",
        "proxy.start",
        "proxy.tls",
        "proxy.custom-cert",
        "proxy.unprivileged",
        "proxy.bind-all",
        "proxy.bind",
        "proxy.redirect-port",
        "proxy.lan",
        "proxy.tld",
        "proxy.tlds",
      ];
      for (const name of files) fs.symlinkSync(target, path.join(dir, name));
      state.publishListener(1234, 443, "start-time");
      state.publish({
        tls: true,
        customCert: true,
        unprivileged: true,
        bindAll: true,
        lanIp: "192.168.1.42",
        tlds: ["localhost", "test"],
        httpRedirectPort: 8080,
      });
      expect(fs.readFileSync(target, "utf-8")).toBe("sensitive data");
      for (const name of files) expect(fs.lstatSync(path.join(dir, name)).isFile()).toBe(true);
      expect(state.read()).toEqual({
        pid: 1234,
        startTime: "start-time",
        port: 443,
        tls: true,
        customCert: true,
        unprivileged: true,
        bindAll: true,
        bind: "wildcard",
        lanIp: "192.168.1.42",
        tlds: ["localhost", "test"],
        httpRedirectPort: 8080,
      });
    }
  );

  it("ignores oversized and non-regular state files", () => {
    fs.writeFileSync(path.join(dir, "proxy.tlds"), Buffer.alloc(64 * 1024 + 1, "a"));
    fs.mkdirSync(path.join(dir, "proxy.port"));
    fs.mkdirSync(path.join(dir, "proxy.tls"));
    expect(state.readTlds()).toEqual([DEFAULT_TLD]);
    expect(state.readPort()).toBeNull();
    expect(state.readTls()).toBe(false);
  });

  it("removes temporary state files after a failed replacement", () => {
    fs.mkdirSync(path.join(dir, "proxy.lan"));
    expect(() => state.setLanIp("10.0.0.5")).toThrow();
    expect(fs.readdirSync(dir)).toEqual(["proxy.lan"]);
  });

  it("writes and clears the LAN marker", () => {
    state.setLanIp("10.0.0.5");
    expect(fs.readFileSync(path.join(dir, "proxy.lan"), "utf-8")).toBe("10.0.0.5");
    state.setLanIp(null);
    expect(state.read().lanIp).toBeNull();
  });

  it("reset keeps the TLS marker only while unprivileged mode is remembered", () => {
    state.publish({
      tls: true,
      customCert: true,
      unprivileged: true,
      bindAll: true,
      lanIp: "192.168.1.42",
      tlds: ["local"],
      httpRedirectPort: 8080,
    });
    state.reset();
    expect(state.read()).toEqual({
      pid: null,
      startTime: null,
      port: null,
      tls: true,
      customCert: false,
      unprivileged: true,
      bindAll: true,
      bind: "wildcard",
      lanIp: null,
      tlds: [DEFAULT_TLD],
      httpRedirectPort: 80,
    });
    expect(fs.existsSync(path.join(dir, "proxy.tld"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "proxy.tlds"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "proxy.redirect-port"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "proxy.bind-all"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "proxy.bind"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "proxy.unprivileged"))).toBe(true);

    state.publish({
      tls: true,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
    });
    state.reset();
    expect(state.read().tls).toBe(false);
  });

  it("exposes the listener paths it owns", () => {
    expect(state.pidPath).toBe(path.join(dir, "proxy.pid"));
    expect(state.portPath).toBe(path.join(dir, "proxy.port"));
    expect(state.startPath).toBe(path.join(dir, "proxy.start"));
  });

  it("reads only a strict positive integer pid", () => {
    fs.writeFileSync(path.join(dir, PID_FILE), "4321");
    expect(state.readPid()).toBe(4321);
    expect(state.readRawPid()).toBe("4321");
    for (const invalid of ["4321abc", "0", "-1", ""]) {
      fs.writeFileSync(path.join(dir, PID_FILE), invalid);
      expect(state.readPid()).toBeNull();
    }
  });

  it("tracks the bind-all and listener markers", () => {
    expect(state.readBindAll()).toBe(false);
    state.publish({
      tls: false,
      customCert: false,
      unprivileged: false,
      bindAll: true,
      lanIp: null,
      tlds: [DEFAULT_TLD],
    });
    expect(state.readBindAll()).toBe(true);
    expect(state.hasPidFile()).toBe(false);
    expect(state.hasPortFile()).toBe(false);
    state.publishListener(99, 80, "start-time");
    expect(state.hasPidFile()).toBe(true);
    expect(state.hasPortFile()).toBe(true);
    expect(state.readStartTime()).toBe("start-time");
    expect(state.readRawStartTime()).toBe("start-time");
    state.clearListener();
    expect(state.hasPidFile()).toBe(false);
    expect(state.hasPortFile()).toBe(false);
    expect(state.readStartTime()).toBeNull();
  });

  it("round-trips an explicit bind mode over the inferred one", () => {
    state.publish({
      tls: false,
      customCert: false,
      unprivileged: true,
      bind: "loopback",
      lanIp: null,
      tlds: [DEFAULT_TLD],
    });
    expect(fs.readFileSync(path.join(dir, BIND_FILE), "utf-8")).toBe("loopback");
    expect(state.read().bind).toBe("loopback");
    expect(state.readBind()).toBe("loopback");

    state.publish({
      tls: false,
      customCert: false,
      unprivileged: true,
      bind: "wildcard",
      lanIp: null,
      tlds: [DEFAULT_TLD],
    });
    expect(fs.readFileSync(path.join(dir, BIND_FILE), "utf-8")).toBe("wildcard");
    expect(state.read().bind).toBe("wildcard");
    expect(state.readBind()).toBe("wildcard");
  });

  it("infers the wildcard bind for state written before proxy.bind existed", () => {
    expect(state.read().bind).toBe("loopback");
    fs.writeFileSync(path.join(dir, "proxy.unprivileged"), "1");
    expect(fs.existsSync(path.join(dir, BIND_FILE))).toBe(false);
    expect(state.read().bind).toBe("wildcard");
    expect(state.readBind()).toBe("wildcard");
  });

  it("removes the pid and port files only while their values match", () => {
    expect(state.removePidIfMatches(4321)).toBe(true);
    expect(state.removePortIfMatches(443)).toBe(true);
    fs.writeFileSync(path.join(dir, PID_FILE), "4321");
    fs.writeFileSync(path.join(dir, PORT_FILE), "443");
    expect(state.removePidIfMatches(9999)).toBe(false);
    expect(state.readPid()).toBe(4321);
    expect(state.removePortIfMatches(9999)).toBe(false);
    expect(state.readPort()).toBe(443);
    expect(state.removePidIfMatches(4321)).toBe(true);
    expect(state.hasPidFile()).toBe(false);
    expect(state.removePortIfMatches(443)).toBe(true);
    expect(state.hasPortFile()).toBe(false);
    state.clearPid();
    state.clearPort();
    expect(state.hasPidFile()).toBe(false);
    expect(state.hasPortFile()).toBe(false);
  });

  it("resolves the HTTP redirect port from the persisted markers", () => {
    state.publish({
      tls: false,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
      httpRedirectPort: 8080,
    });
    expect(fs.existsSync(path.join(dir, REDIRECT_PORT_FILE))).toBe(false);
    expect(state.readHttpRedirectPort()).toBeNull();

    fs.writeFileSync(path.join(dir, PORT_FILE), "443");
    state.publish({
      tls: true,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
    });
    expect(state.readHttpRedirectPort()).toBe(DEFAULT_HTTP_REDIRECT_PORT);
    expect(state.readHttpRedirectPort(true, 80)).toBeNull();

    state.publish({
      tls: true,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
      httpRedirectPort: 8080,
    });
    expect(fs.readFileSync(path.join(dir, REDIRECT_PORT_FILE), "utf-8")).toBe("8080");
    expect(state.readHttpRedirectPort()).toBe(8080);
    expect(state.readHttpRedirectPort(true, 8080)).toBeNull();

    state.publish({
      tls: true,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
      httpRedirectPort: null,
    });
    expect(fs.readFileSync(path.join(dir, REDIRECT_PORT_FILE), "utf-8")).toBe("0");
    expect(state.readHttpRedirectPort()).toBeNull();

    state.publish({
      tls: true,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
      httpRedirectPort: 80,
    });
    expect(fs.existsSync(path.join(dir, REDIRECT_PORT_FILE))).toBe(false);

    fs.writeFileSync(path.join(dir, REDIRECT_PORT_FILE), "99999");
    expect(state.readHttpRedirectPort()).toBe(DEFAULT_HTTP_REDIRECT_PORT);
  });

  it("records an unavailable redirect listener as disabled", () => {
    fs.writeFileSync(path.join(dir, PORT_FILE), "443");

    state.setHttpRedirectPort(true, null);
    expect(fs.readFileSync(path.join(dir, REDIRECT_PORT_FILE), "utf-8")).toBe("0");
    expect(state.readHttpRedirectPort(true, 443)).toBeNull();

    state.setHttpRedirectPort(true, 8080);
    expect(state.readHttpRedirectPort(true, 443)).toBe(8080);

    state.setHttpRedirectPort(false, 8080);
    expect(fs.existsSync(path.join(dir, REDIRECT_PORT_FILE))).toBe(false);

    state.setHttpRedirectPort(true, DEFAULT_HTTP_REDIRECT_PORT);
    expect(fs.existsSync(path.join(dir, REDIRECT_PORT_FILE))).toBe(false);
  });
});

describe("TLD helpers", () => {
  it("normalizes a TLD list in order", () => {
    expect(normalizeTlds([])).toEqual([DEFAULT_TLD]);
    expect(normalizeTlds(["test", "localhost", "test"])).toEqual(["test", "localhost"]);
    expect(primaryTld([])).toBe(DEFAULT_TLD);
    expect(primaryTld(["test", "localhost"])).toBe("test");
  });

  it("matches the longest TLD the hostname sits under", () => {
    expect(matchedTld("app.localhost", ["localhost"])).toBe("localhost");
    expect(matchedTld("app.example.dev", ["dev", "example.dev"])).toBe("example.dev");
    expect(matchedTld("example.dev", ["dev"])).toBe("dev");
    expect(matchedTld("APP.LOCALHOST", ["localhost"])).toBe("localhost");
    expect(matchedTld("localhost", ["localhost"])).toBeNull();
    expect(matchedTld(".localhost", ["localhost"])).toBeNull();
    expect(matchedTld("app.localhost", ["local"])).toBeNull();
    expect(matchedTld("app.localhost", [])).toBeNull();
  });
});
