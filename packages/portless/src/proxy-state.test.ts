import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  BIND_FILE,
  DEFAULT_HTTP_REDIRECT_PORT,
  DEFAULT_IDLE_EXIT_SECONDS,
  DEFAULT_TLD,
  IDLE_EXIT_FILE,
  IDLE_PORT_FILE,
  MAX_IDLE_EXIT_SECONDS,
  PID_FILE,
  PORT_FILE,
  ProxyState,
  REDIRECT_PORT_FILE,
  matchedTld,
  normalizeTlds,
  parseIdleExitSeconds,
  primaryTld,
  readProxyStateFile,
  type ProxySettings,
} from "./proxy-state.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, fchownSync: vi.fn(actual.fchownSync) };
});

const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");

type PublishOptions = Parameters<ProxyState["publish"]>[0];

const scalarCases: Array<
  [string, string, string, (settings: ProxySettings) => number | null, number | null]
> = [
  ["a valid port", PORT_FILE, "1355", (settings) => settings.port, 1355],
  ["a garbage port", PORT_FILE, "not-a-port", (settings) => settings.port, null],
  ["a valid pid", PID_FILE, "4321", (settings) => settings.pid, 4321],
  ["a pid with trailing text", PID_FILE, "4321abc", (settings) => settings.pid, null],
  ["a zero pid", PID_FILE, "0", (settings) => settings.pid, null],
  ["a negative pid", PID_FILE, "-1", (settings) => settings.pid, null],
  ["an empty pid", PID_FILE, "", (settings) => settings.pid, null],
];

const bindCases: Array<[string, Partial<PublishOptions> | null, boolean, string]> = [
  ["no recorded state", null, false, "loopback"],
  ["a legacy unprivileged marker", { unprivileged: true }, true, "wildcard"],
  ["a legacy LAN marker", { lanIp: "192.168.1.42" }, true, "wildcard"],
  ["an explicit loopback bind", { unprivileged: true, bind: "loopback" }, false, "loopback"],
  ["an explicit wildcard bind", { bind: "wildcard" }, false, "wildcard"],
];

const redirectCases: Array<{
  name: string;
  publish: Partial<PublishOptions>;
  portFile?: string;
  redirectFile?: string;
  set?: [boolean, number | null];
  file?: string | null;
  expected: number | null;
}> = [
  { name: "TLS off", publish: { tls: false, httpRedirectPort: 8080 }, file: null, expected: null },
  {
    name: "the default HTTPS port",
    publish: {},
    portFile: "443",
    file: null,
    expected: DEFAULT_HTTP_REDIRECT_PORT,
  },
  {
    name: "a custom redirect port",
    publish: { httpRedirectPort: 8080 },
    portFile: "443",
    file: "8080",
    expected: 8080,
  },
  {
    name: "a disabled listener",
    publish: { httpRedirectPort: null },
    portFile: "443",
    file: "0",
    expected: null,
  },
  {
    name: "an explicit port 80",
    publish: { httpRedirectPort: DEFAULT_HTTP_REDIRECT_PORT },
    portFile: "443",
    file: null,
    expected: DEFAULT_HTTP_REDIRECT_PORT,
  },
  {
    name: "a redirect that collides with the proxy port",
    publish: { httpRedirectPort: 8080 },
    portFile: "8080",
    file: "8080",
    expected: null,
  },
  {
    name: "a corrupt redirect file",
    publish: {},
    portFile: "443",
    redirectFile: "99999",
    expected: DEFAULT_HTTP_REDIRECT_PORT,
  },
  {
    name: "a listener disabled directly",
    publish: {},
    portFile: "443",
    set: [true, null],
    file: "0",
    expected: null,
  },
  {
    name: "a redirect port set directly",
    publish: {},
    portFile: "443",
    set: [true, 8080],
    file: "8080",
    expected: 8080,
  },
  {
    name: "a listener turned off directly",
    publish: {},
    portFile: "443",
    set: [false, 8080],
    file: null,
    expected: DEFAULT_HTTP_REDIRECT_PORT,
  },
];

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
      idlePort: null,
      tls: false,
      customCert: false,
      customCertPath: null,
      customKeyPath: null,
      unprivileged: false,
      bindAll: false,
      bind: "loopback",
      lanIp: null,
      tlds: [DEFAULT_TLD],
      httpRedirectPort: null,
      idleExit: 0,
    });
  });

  it.each(scalarCases)("reads %s through read()", (_name, file, content, field, expected) => {
    fs.writeFileSync(path.join(dir, file), content);
    expect(field(state.read())).toBe(expected);
  });

  it("round-trips every published field", () => {
    state.publishListener(4321, 443, "start-time");
    state.publish({
      tls: true,
      customCert: true,
      customCertPath: "/etc/portless/cert.pem",
      customKeyPath: "/etc/portless/key.pem",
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
      idlePort: null,
      tls: true,
      customCert: true,
      customCertPath: "/etc/portless/cert.pem",
      customKeyPath: "/etc/portless/key.pem",
      unprivileged: true,
      bindAll: true,
      bind: "wildcard",
      lanIp: "192.168.1.42",
      tlds: ["localhost", "test"],
      httpRedirectPort: 8080,
      idleExit: 0,
    });
    expect(state.readRawPid()).toBe("4321");
  });

  it("stores a custom cert only alongside TLS", () => {
    state.publish({
      tls: false,
      customCert: true,
      customCertPath: "/c.pem",
      customKeyPath: "/k.pem",
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
    });
    expect(state.read().customCert).toBe(false);

    state.publish({
      tls: true,
      customCert: true,
      customCertPath: "/c.pem",
      customKeyPath: "/k.pem",
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
    });
    expect(fs.readFileSync(path.join(dir, "proxy.custom-cert"), "utf-8")).toBe(
      '{"cert":"/c.pem","key":"/k.pem"}'
    );
    expect(state.read()).toMatchObject({
      customCert: true,
      customCertPath: "/c.pem",
      customKeyPath: "/k.pem",
    });
  });

  it("reads a legacy custom cert marker without file paths", () => {
    fs.writeFileSync(path.join(dir, "proxy.custom-cert"), "1");
    expect(state.read()).toMatchObject({
      customCert: true,
      customCertPath: null,
      customKeyPath: null,
    });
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
      idlePort: null,
      tls: false,
      customCert: false,
      customCertPath: null,
      customKeyPath: null,
      unprivileged: false,
      bindAll: false,
      bind: "loopback",
      lanIp: null,
      tlds: [DEFAULT_TLD],
      httpRedirectPort: null,
      idleExit: 0,
    });
    expect(() => readProxyStateFile(path.join(dir, "proxy.port"))).toThrow(
      "Refusing symlinked file"
    );
    expect(() => state.readRawPort()).toThrow("Refusing symlinked file");
    expect(() => state.readRawPid()).toThrow("Refusing symlinked file");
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
        customCertPath: "/etc/portless/cert.pem",
        customKeyPath: "/etc/portless/key.pem",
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
        idlePort: null,
        tls: true,
        customCert: true,
        customCertPath: "/etc/portless/cert.pem",
        customKeyPath: "/etc/portless/key.pem",
        unprivileged: true,
        bindAll: true,
        bind: "wildcard",
        lanIp: "192.168.1.42",
        tlds: ["localhost", "test"],
        httpRedirectPort: 8080,
        idleExit: 0,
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
      customCertPath: "/c.pem",
      customKeyPath: "/k.pem",
      unprivileged: true,
      bindAll: true,
      lanIp: "192.168.1.42",
      tlds: ["local"],
      httpRedirectPort: 8080,
    });
    fs.writeFileSync(path.join(dir, IDLE_PORT_FILE), "8080");
    state.reset();
    expect(state.read()).toEqual({
      pid: null,
      startTime: null,
      port: null,
      idlePort: null,
      tls: true,
      customCert: false,
      customCertPath: null,
      customKeyPath: null,
      unprivileged: true,
      bindAll: true,
      bind: "wildcard",
      lanIp: null,
      tlds: [DEFAULT_TLD],
      httpRedirectPort: DEFAULT_HTTP_REDIRECT_PORT,
      idleExit: 0,
    });
    expect(fs.existsSync(path.join(dir, "proxy.tld"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "proxy.tlds"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "proxy.redirect-port"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "proxy.bind-all"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "proxy.bind"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "proxy.unprivileged"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "proxy.custom-cert"))).toBe(false);
    expect(fs.existsSync(path.join(dir, IDLE_PORT_FILE))).toBe(false);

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

  it.each(bindCases)("resolves the bind mode from %s", (_name, published, legacy, expected) => {
    if (published) {
      state.publish({
        tls: false,
        customCert: false,
        unprivileged: false,
        lanIp: null,
        tlds: [DEFAULT_TLD],
        ...published,
      });
      if (legacy) fs.rmSync(path.join(dir, BIND_FILE));
      else expect(fs.readFileSync(path.join(dir, BIND_FILE), "utf-8")).toBe(expected);
    }
    expect(state.read().bind).toBe(expected);
  });

  it("removes the pid and port files only while their values match", () => {
    expect(state.removePidIfMatches(4321)).toBe(true);
    expect(state.removePortIfMatches(443)).toBe(true);
    state.publishListener(4321, 443, null);
    expect(state.removePidIfMatches(9999)).toBe(false);
    expect(state.removePortIfMatches(9999)).toBe(false);
    expect(state.read()).toMatchObject({ pid: 4321, port: 443 });
    expect(state.removePidIfMatches(4321)).toBe(true);
    expect(state.removePortIfMatches(443)).toBe(true);
    expect(state.read()).toMatchObject({ pid: null, port: null });
    expect(state.hasPidFile()).toBe(false);
    state.publishListener(4321, 443, null);
    state.clearPid();
    state.clearPort();
    expect(state.hasPidFile()).toBe(false);
    expect(state.read()).toMatchObject({ pid: null, port: null });
  });

  it.each(redirectCases)("resolves the HTTP redirect port for $name", (testCase) => {
    const { publish, portFile, redirectFile, set, file, expected } = testCase;
    state.publish({
      tls: true,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
      ...publish,
    });
    if (portFile) fs.writeFileSync(path.join(dir, PORT_FILE), portFile);
    if (redirectFile) fs.writeFileSync(path.join(dir, REDIRECT_PORT_FILE), redirectFile);
    if (set) state.setHttpRedirectPort(...set);
    if (file !== undefined) {
      expect(fs.existsSync(path.join(dir, REDIRECT_PORT_FILE))).toBe(file !== null);
      if (file !== null) {
        expect(fs.readFileSync(path.join(dir, REDIRECT_PORT_FILE), "utf-8")).toBe(file);
      }
    }
    expect(state.read().httpRedirectPort).toBe(expected);
  });

  it("round-trips the idle exit period and clears it when off", () => {
    state.publish({
      tls: false,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
      idleExit: 12,
    });
    expect(fs.readFileSync(path.join(dir, IDLE_EXIT_FILE), "utf-8")).toBe("12");
    expect(state.read().idleExit).toBe(12);

    state.publish({
      tls: false,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
      idleExit: 0,
    });
    expect(fs.existsSync(path.join(dir, IDLE_EXIT_FILE))).toBe(false);
    expect(state.read().idleExit).toBe(0);
  });

  it("keeps a recorded idle exit period when publish omits it", () => {
    state.publish({
      tls: false,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
      idleExit: 7,
    });
    state.publish({
      tls: false,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
    });
    expect(state.read().idleExit).toBe(7);
  });

  it("reads an invalid idle exit file as off", () => {
    for (const content of ["0", "7200abc", String(MAX_IDLE_EXIT_SECONDS + 1)]) {
      fs.writeFileSync(path.join(dir, IDLE_EXIT_FILE), content);
      expect(state.read().idleExit).toBe(0);
    }
  });

  it("keeps the idle exit marker across a plain reset", () => {
    state.publish({
      tls: false,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
      idleExit: 15,
    });
    state.reset();
    expect(fs.existsSync(path.join(dir, IDLE_EXIT_FILE))).toBe(true);
    expect(state.read().idleExit).toBe(15);
  });

  it("keeps every settings file across a reset that keeps settings", () => {
    state.publishListener(4321, 443, "start-time");
    state.publish({
      tls: true,
      customCert: true,
      customCertPath: "/c.pem",
      customKeyPath: "/k.pem",
      unprivileged: true,
      bindAll: true,
      lanIp: "192.168.1.42",
      tlds: ["local"],
      httpRedirectPort: 8080,
      idleExit: 9,
    });
    state.reset({ keepSettings: true });
    expect(fs.existsSync(path.join(dir, "proxy.start"))).toBe(false);
    expect(fs.existsSync(path.join(dir, PID_FILE))).toBe(false);
    expect(fs.existsSync(path.join(dir, PORT_FILE))).toBe(false);
    expect(fs.readFileSync(path.join(dir, IDLE_PORT_FILE), "utf-8")).toBe("443");
    expect(state.read()).toEqual({
      pid: null,
      startTime: null,
      port: null,
      idlePort: 443,
      tls: true,
      customCert: true,
      customCertPath: "/c.pem",
      customKeyPath: "/k.pem",
      unprivileged: true,
      bindAll: true,
      bind: "wildcard",
      lanIp: "192.168.1.42",
      tlds: ["local"],
      httpRedirectPort: 8080,
      idleExit: 9,
    });
  });

  it("clears a remembered idle port once a live listener publishes", () => {
    fs.writeFileSync(path.join(dir, IDLE_PORT_FILE), "8080");
    expect(state.read().idlePort).toBe(8080);
    state.publishListener(4321, 443, null);
    expect(fs.existsSync(path.join(dir, IDLE_PORT_FILE))).toBe(false);
    expect(state.read().idlePort).toBeNull();
  });
});

describe("parseIdleExitSeconds", () => {
  it.each([
    ["1", 1],
    [" 30 ", 30],
    [String(DEFAULT_IDLE_EXIT_SECONDS), DEFAULT_IDLE_EXIT_SECONDS],
    [String(MAX_IDLE_EXIT_SECONDS), MAX_IDLE_EXIT_SECONDS],
  ])("parses %j", (value, expected) => {
    expect(parseIdleExitSeconds(value)).toBe(expected);
  });

  it.each([
    "",
    "   ",
    "0",
    "-1",
    "1.5",
    "12abc",
    "1e3",
    "0x10",
    String(MAX_IDLE_EXIT_SECONDS + 1),
    "9007199254740993",
  ])("rejects %j", (value) => {
    expect(parseIdleExitSeconds(value)).toBeNull();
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
