import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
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
  STATE_FILE,
  matchedTld,
  normalizeTlds,
  parseIdleExitSeconds,
  primaryTld,
  type ProxySettings,
} from "./proxy-state.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, fchownSync: vi.fn(actual.fchownSync) };
});

const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");

type PublishOptions = Parameters<ProxyState["publish"]>[0];

const defaultSettings: ProxySettings = {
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
};

const legacyFiles = [
  PORT_FILE,
  IDLE_PORT_FILE,
  "proxy.tls",
  "proxy.custom-cert",
  "proxy.unprivileged",
  "proxy.bind-all",
  "proxy.bind",
  REDIRECT_PORT_FILE,
  IDLE_EXIT_FILE,
  "proxy.tld",
  "proxy.tlds",
  "proxy.lan",
];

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

const bindCases: Array<[string, Partial<PublishOptions> | null, string]> = [
  ["no recorded state", null, "loopback"],
  ["an unprivileged run", { unprivileged: true }, "wildcard"],
  ["a LAN address", { lanIp: "192.168.1.42" }, "wildcard"],
  ["an explicit loopback bind", { unprivileged: true, bind: "loopback" }, "loopback"],
  ["an explicit wildcard bind", { bind: "wildcard" }, "wildcard"],
];

const redirectCases: Array<{
  name: string;
  publish: Partial<PublishOptions>;
  port?: number;
  set?: [boolean, number | null];
  expected: number | null;
}> = [
  { name: "TLS off", publish: { tls: false, httpRedirectPort: 8080 }, expected: null },
  { name: "the default HTTPS port", publish: {}, port: 443, expected: DEFAULT_HTTP_REDIRECT_PORT },
  {
    name: "a custom redirect port",
    publish: { httpRedirectPort: 8080 },
    port: 443,
    expected: 8080,
  },
  { name: "a disabled listener", publish: { httpRedirectPort: null }, port: 443, expected: null },
  {
    name: "an explicit port 80",
    publish: { httpRedirectPort: DEFAULT_HTTP_REDIRECT_PORT },
    port: 443,
    expected: DEFAULT_HTTP_REDIRECT_PORT,
  },
  {
    name: "a redirect that collides with the proxy port",
    publish: { httpRedirectPort: 8080 },
    port: 8080,
    expected: null,
  },
  {
    name: "a listener disabled directly",
    publish: {},
    port: 443,
    set: [true, null],
    expected: null,
  },
  {
    name: "a redirect port set directly",
    publish: {},
    port: 443,
    set: [true, 8080],
    expected: 8080,
  },
  {
    name: "a listener turned off despite TLS",
    publish: {},
    port: 443,
    set: [false, 8080],
    expected: null,
  },
];

describe("ProxyState", () => {
  let dir: string;
  let state: ProxyState;

  function expectNoLegacyFiles(): void {
    for (const name of legacyFiles) expect(fs.existsSync(path.join(dir, name))).toBe(false);
  }

  function readStateFile(): Record<string, unknown> {
    const content = fs.readFileSync(path.join(dir, STATE_FILE), "utf-8");
    return JSON.parse(content) as Record<string, unknown>;
  }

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
      expect(fchown.mock.calls.length).toBeGreaterThanOrEqual(4);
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
    expect(state.read()).toEqual(defaultSettings);
    expect(state.readLifecycle()).toEqual({
      state: "stopped",
      sticky: { unprivileged: false, unprivilegedTls: false, bindAll: false, idleExit: 0 },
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
    expect(state.readRawPort()).toBe("443");
    expect(readStateFile()).toMatchObject({ version: 1, state: "running", port: 443 });
    expectNoLegacyFiles();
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
    expect(state.read()).toMatchObject({
      customCert: true,
      customCertPath: "/c.pem",
      customKeyPath: "/k.pem",
    });
    expect(state.readLifecycle()).toMatchObject({
      session: { customCert: true, customCertPath: "/c.pem", customKeyPath: "/k.pem" },
    });
    expectNoLegacyFiles();
  });

  it("reads a legacy custom cert marker without file paths", () => {
    fs.writeFileSync(path.join(dir, "proxy.custom-cert"), "1");
    expect(state.read()).toMatchObject({
      customCert: true,
      customCertPath: null,
      customKeyPath: null,
    });
  });

  it("keeps the tld list in the state file and drops it for the default", () => {
    state.publish({
      tls: false,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: ["localhost", "test"],
    });
    expect(state.readLifecycle()).toMatchObject({ session: { tlds: ["localhost", "test"] } });
    expect(state.read().tlds).toEqual(["localhost", "test"]);
    expectNoLegacyFiles();

    state.publish({
      tls: false,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
    });
    expect(state.readLifecycle()).toMatchObject({ session: { tlds: [DEFAULT_TLD] } });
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

  it.skipIf(process.platform === "win32")("ignores symlinked proxy state files", () => {
    const target = path.join(dir, "private-data");
    fs.writeFileSync(target, "sensitive.example");
    for (const name of [...legacyFiles, STATE_FILE, PID_FILE, "proxy.start"]) {
      fs.symlinkSync(target, path.join(dir, name));
    }
    expect(state.read()).toEqual(defaultSettings);
    expect(() => state.readRawPort()).toThrow("Refusing symlinked file");
    expect(() => state.readRawPid()).toThrow("Refusing symlinked file");
    expect(fs.readFileSync(target, "utf-8")).toBe("sensitive.example");
  });

  it.skipIf(process.platform === "win32")(
    "replaces planted state symlinks without modifying their target",
    () => {
      const target = path.join(dir, "private-data");
      fs.writeFileSync(target, "sensitive data");
      const files = [...legacyFiles, STATE_FILE, PID_FILE, "proxy.start"];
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
      expect(fs.readdirSync(dir).sort()).toEqual(
        [STATE_FILE, PID_FILE, "proxy.start", "private-data"].sort()
      );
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
    expect(state.read()).toEqual(defaultSettings);
    expect(state.readPort()).toBeNull();
  });

  it("removes temporary state files after a failed replacement", () => {
    fs.mkdirSync(path.join(dir, STATE_FILE));
    expect(() => state.setLanIp("10.0.0.5")).toThrow();
    expect(fs.readdirSync(dir)).toEqual([STATE_FILE]);
  });

  it("writes and clears the LAN IP in the state file", () => {
    state.setLanIp("10.0.0.5");
    expect(state.read().lanIp).toBe("10.0.0.5");
    expect(state.readLifecycle()).toMatchObject({
      state: "running",
      port: null,
      session: { lanIp: "10.0.0.5" },
    });
    expectNoLegacyFiles();
    state.setLanIp(null);
    expect(state.read().lanIp).toBeNull();
  });

  it("reset keeps TLS only while unprivileged mode is remembered", () => {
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
    expect(state.readLifecycle()).toEqual({
      state: "stopped",
      sticky: { unprivileged: true, unprivilegedTls: true, bindAll: true, idleExit: 0 },
    });
    expectNoLegacyFiles();

    state.publish({
      tls: true,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
    });
    state.reset();
    expect(state.read().tls).toBe(false);
    expect(fs.existsSync(path.join(dir, STATE_FILE))).toBe(false);
  });

  it.each(bindCases)("resolves the bind mode from %s", (_name, published, expected) => {
    if (published) {
      state.publish({
        tls: false,
        customCert: false,
        unprivileged: false,
        lanIp: null,
        tlds: [DEFAULT_TLD],
        ...published,
      });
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
    const { publish, port, set, expected } = testCase;
    if (port !== undefined) state.publishListener(4321, port, null);
    state.publish({
      tls: true,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
      ...publish,
    });
    if (set) state.setHttpRedirectPort(...set);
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
    expect(state.readLifecycle()).toMatchObject({ sticky: { idleExit: 12 } });
    expect(state.read().idleExit).toBe(12);
    expect(fs.existsSync(path.join(dir, IDLE_EXIT_FILE))).toBe(false);

    state.publish({
      tls: false,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
      idleExit: 0,
    });
    expect(state.readLifecycle()).toMatchObject({ sticky: { idleExit: 0 } });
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

  it("keeps the idle exit period across a plain reset", () => {
    state.publish({
      tls: false,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
      idleExit: 15,
    });
    state.reset();
    expect(state.readLifecycle()).toEqual({
      state: "stopped",
      sticky: { unprivileged: false, unprivilegedTls: false, bindAll: false, idleExit: 15 },
    });
    expect(state.read().idleExit).toBe(15);
    expect(fs.existsSync(path.join(dir, IDLE_EXIT_FILE))).toBe(false);
  });

  it("keeps every setting across a reset that keeps settings", () => {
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
    expect(state.readLifecycle()).toMatchObject({
      state: "dormant",
      reason: "idle",
      port: 443,
      session: { tls: true, customCert: true, lanIp: "192.168.1.42", tlds: ["local"] },
      sticky: { unprivileged: true, bindAll: true, idleExit: 9 },
    });
    expect(readStateFile()).toMatchObject({ version: 1, state: "dormant", reason: "idle" });
    expectNoLegacyFiles();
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

  it("reads the lifecycle from legacy marker files", () => {
    fs.writeFileSync(path.join(dir, PORT_FILE), "1355");
    fs.writeFileSync(path.join(dir, "proxy.tls"), "1");
    fs.writeFileSync(path.join(dir, "proxy.unprivileged"), "1");
    fs.writeFileSync(path.join(dir, IDLE_EXIT_FILE), "12");
    expect(state.readLifecycle()).toEqual({
      state: "running",
      port: 1355,
      session: {
        tls: true,
        customCert: false,
        customCertPath: null,
        customKeyPath: null,
        bind: "wildcard",
        lanIp: null,
        tlds: [DEFAULT_TLD],
        httpRedirectPort: DEFAULT_HTTP_REDIRECT_PORT,
      },
      sticky: { unprivileged: true, unprivilegedTls: true, bindAll: false, idleExit: 12 },
    });
    expect(state.read()).toMatchObject({ port: 1355, tls: true, unprivileged: true });
  });

  it("migrates legacy marker files to the state file on write", () => {
    fs.writeFileSync(path.join(dir, PORT_FILE), "1355");
    fs.writeFileSync(path.join(dir, "proxy.tls"), "1");
    fs.writeFileSync(path.join(dir, "proxy.unprivileged"), "1");
    state.publishListener(4321, 1355, null);
    expect(fs.existsSync(path.join(dir, STATE_FILE))).toBe(true);
    expectNoLegacyFiles();
    expect(state.readLifecycle()).toMatchObject({
      state: "running",
      port: 1355,
      session: { tls: true },
      sticky: { unprivileged: true, unprivilegedTls: true },
    });
    expect(state.read()).toMatchObject({ pid: 4321, port: 1355, tls: true, unprivileged: true });
  });

  it("prefers the state file over legacy markers", () => {
    state.publishListener(4321, 443, null);
    fs.writeFileSync(path.join(dir, PORT_FILE), "9999");
    fs.writeFileSync(path.join(dir, "proxy.tls"), "1");
    expect(state.read()).toMatchObject({ port: 443, tls: false });
    expect(state.read().idlePort).toBeNull();
  });

  it("records the HTTP redirect port in the state file", () => {
    state.publishListener(4321, 443, null);
    state.publish({
      tls: true,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
      httpRedirectPort: 8080,
    });
    expect(state.readLifecycle()).toMatchObject({ session: { httpRedirectPort: 8080 } });
    state.setHttpRedirectPort(true, null);
    expect(state.readLifecycle()).toMatchObject({ session: { httpRedirectPort: null } });
    expect(state.read().httpRedirectPort).toBeNull();
    expectNoLegacyFiles();
  });

  it("removes the state file when a stopped proxy has nothing to remember", () => {
    state.publishListener(4321, 443, null);
    state.publish({
      tls: false,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds: [DEFAULT_TLD],
    });
    expect(fs.existsSync(path.join(dir, STATE_FILE))).toBe(true);
    state.clearPid();
    state.reset();
    expect(fs.existsSync(path.join(dir, STATE_FILE))).toBe(false);
    expect(state.read()).toEqual(defaultSettings);
  });

  it.each([
    ["invalid JSON", "not json"],
    ["a JSON array", "[]"],
    ["an unknown version", JSON.stringify({ version: 2, state: "running", port: 443 })],
    ["an unknown state", JSON.stringify({ version: 1, state: "half" })],
    ["a string port", JSON.stringify({ version: 1, state: "running", port: "443" })],
    [
      "a dormant state without a port",
      JSON.stringify({ version: 1, state: "dormant", reason: "idle" }),
    ],
  ])("falls back to a stopped proxy for %s", (_name, content) => {
    fs.writeFileSync(path.join(dir, STATE_FILE), content);
    expect(state.read()).toEqual(defaultSettings);
  });

  it("sanitizes every stored field", () => {
    fs.writeFileSync(
      path.join(dir, STATE_FILE),
      JSON.stringify({
        version: 1,
        state: "running",
        port: 8443,
        session: {
          tls: "yes",
          customCert: true,
          customCertPath: 7,
          customKeyPath: "/k.pem",
          bind: "everywhere",
          lanIp: 42,
          tlds: ["test", "invalid tld", 7, "internal"],
          httpRedirectPort: 0,
        },
        sticky: { unprivileged: 1, unprivilegedTls: "yes", bindAll: "true", idleExit: -3 },
      })
    );
    expect(state.read()).toEqual({ ...defaultSettings, port: 8443, tlds: ["test", "internal"] });
  });

  it("keeps legacy markers intact when migrating to the state file fails", () => {
    fs.writeFileSync(path.join(dir, PORT_FILE), "1355");
    fs.writeFileSync(path.join(dir, "proxy.tls"), "1");
    fs.writeFileSync(path.join(dir, "proxy.tlds"), "test\n");
    fs.mkdirSync(path.join(dir, STATE_FILE));
    expect(() => state.setLanIp("192.168.1.42")).toThrow();
    expect(fs.readFileSync(path.join(dir, PORT_FILE), "utf-8")).toBe("1355");
    expect(fs.existsSync(path.join(dir, "proxy.tls"))).toBe(true);
    expect(fs.readFileSync(path.join(dir, "proxy.tlds"), "utf-8")).toBe("test\n");
  });

  it("keeps the pid file when writing dormant state fails during idle reset", () => {
    fs.writeFileSync(path.join(dir, PID_FILE), "4321");
    fs.writeFileSync(path.join(dir, PORT_FILE), "1355");
    fs.mkdirSync(path.join(dir, STATE_FILE));
    expect(() => state.reset({ keepSettings: true })).toThrow();
    expect(fs.readFileSync(path.join(dir, PID_FILE), "utf-8")).toBe("4321");
    expect(fs.readFileSync(path.join(dir, PORT_FILE), "utf-8")).toBe("1355");
  });

  it("round-trips 1,000 long TLDs through the JSON state file", () => {
    const tlds = Array.from(
      { length: 1000 },
      (_, index) => `t${String(index).padStart(4, "0")}${"a".repeat(58)}`
    );
    state.publishListener(4321, 1355, "start");
    state.publish({
      tls: true,
      customCert: false,
      unprivileged: false,
      lanIp: null,
      tlds,
      idleExit: 5,
    });
    const settings = state.read();
    expect(settings.port).toBe(1355);
    expect(settings.tlds).toEqual(tlds);
    expect(settings.idleExit).toBe(5);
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
