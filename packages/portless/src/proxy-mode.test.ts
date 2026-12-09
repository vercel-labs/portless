import { describe, expect, it } from "vitest";
import {
  DEFAULT_HTTP_REDIRECT_PORT,
  DEFAULT_IDLE_EXIT_SECONDS,
  DEFAULT_TLD,
  MAX_IDLE_EXIT_SECONDS,
  defaultProxySettings,
  type ProxySettings,
} from "./proxy-state.js";
import {
  DEFAULT_HTTP_PORT,
  DEFAULT_HTTPS_PORT,
  IPV4_LAN_PROXY_HOST,
  IPV4_LOOPBACK_PROXY_HOST,
  IPV6_LAN_PROXY_HOST,
  IPV6_LOOPBACK_PROXY_HOST,
  getProxyBindTargets,
  isMdnsAnnouncedHostname,
  needsLoopbackPeerGuard,
  needsManagedCaTrust,
  parseProxyEnvRequest,
  resolveProxyMode,
  selectAppTlds,
  stickyDisableEnv,
  usesManagedCa,
  type ProxyBindMode,
  type ProxyBindTarget,
  type ProxyStartRequest,
  type ResolveProxyModeOptions,
  type ResolvedProxyMode,
} from "./proxy-mode.js";

function persisted(overrides: Partial<ProxySettings> = {}): ProxySettings {
  return defaultProxySettings(overrides);
}

const recover = { recoverCrashedState: true };
const httpsOn443 = { tls: true, port: DEFAULT_HTTPS_PORT };
const crashedHttp = { tls: false, port: 80, httpRedirectPort: null };
const crashedHttpsOn80 = { tls: true, port: 80, httpRedirectPort: null };

type ModeCase = [ProxyStartRequest, Partial<ProxySettings>, Partial<ResolvedProxyMode>];
type OptionCase = [
  ProxyStartRequest,
  Partial<ProxySettings>,
  ResolveProxyModeOptions,
  Partial<ResolvedProxyMode>,
];

const modeCases: ModeCase[] = [
  [{ tls: false }, {}, { port: DEFAULT_HTTP_PORT, tls: false, httpRedirectPort: null }],
  [{}, { port: 8080 }, { port: DEFAULT_HTTPS_PORT }],
  [{ port: 4443 }, {}, { port: 4443 }],
  [{ unprivileged: true }, {}, { unprivileged: true, tls: false, port: 80, elevation: "never" }],
  [{}, { unprivileged: true, tls: true, port: 443 }, { unprivileged: true, tls: true }],
  [{ lanMode: true }, {}, { tlds: ["local"], tld: "local", peers: "any", lanIpExplicit: false }],
  [{ lanMode: true }, {}, { lanMode: true, announceMdns: true }],
  [{ lanIp: "10.0.0.2" }, {}, { lanMode: true, lanIpExplicit: true }],
  [{ lanMode: false, lanIp: "10.0.0.2" }, {}, { lanMode: true }],
  [{}, { lanIp: "10.0.0.3" }, { lanMode: true, lanIp: null }],
  [{ bindAll: true }, {}, { bindAll: true, peers: "any", bind: "wildcard" }],
  [{ lanMode: true, tlds: ["test"] }, {}, { tlds: ["test", "local"] }],
  [{ lanMode: true, tlds: ["local", "test"] }, {}, { tlds: ["local", "test"] }],
  [{ lanMode: true, tlds: ["local", "local"] }, {}, { tlds: ["local"] }],
  [{ tlds: ["test", "localhost", "test"] }, {}, { tld: "test" }],
  [{}, { tlds: ["test"] }, { tlds: [DEFAULT_TLD] }],
  [{}, {}, { httpRedirectPort: DEFAULT_HTTP_REDIRECT_PORT }],
  [{ port: DEFAULT_HTTP_REDIRECT_PORT }, {}, { httpRedirectPort: null }],
  [{ httpRedirect: null }, {}, { httpRedirectPort: null }],
  [{ httpRedirect: 8080 }, {}, { httpRedirectPort: 8080 }],
  [{ httpRedirect: DEFAULT_HTTPS_PORT }, {}, { httpRedirectPort: null }],
  [{ httpRedirect: "default" }, {}, { httpRedirectPort: DEFAULT_HTTP_REDIRECT_PORT }],
  [{ httpRedirect: "default", port: DEFAULT_HTTP_REDIRECT_PORT }, {}, { httpRedirectPort: null }],
  [{}, { ...httpsOn443, httpRedirectPort: 8080 }, { httpRedirectPort: DEFAULT_HTTP_REDIRECT_PORT }],
];

const optionCases: OptionCase[] = [
  [{ lanMode: true }, {}, { mdnsSupported: false }, { announceMdns: false }],
  [{ unprivileged: true }, {}, { canBindLoopback: false }, { bind: "wildcard" }],
  [{}, { tls: false, port: 1355 }, recover, { port: 1355 }],
  [{}, httpsOn443, recover, { port: DEFAULT_HTTPS_PORT }],
  [{}, { tlds: ["test"] }, recover, { tlds: ["test"] }],
  [{ lanMode: true }, { tlds: ["local", "test"] }, recover, { tlds: ["local", "test"] }],
  [{ lanMode: false }, { lanIp: "10.0.0.4" }, recover, { tlds: [DEFAULT_TLD] }],
  [{}, { ...httpsOn443, httpRedirectPort: 8080 }, recover, { httpRedirectPort: 8080 }],
  [{}, { ...httpsOn443, httpRedirectPort: 443 }, recover, { httpRedirectPort: null }],
  [{ tls: true }, crashedHttp, recover, { httpRedirectPort: 80 }],
  [{ port: 443 }, crashedHttpsOn80, recover, { httpRedirectPort: 80 }],
  [{}, { tls: true, port: 1355, httpRedirectPort: null }, recover, { httpRedirectPort: null }],
];

describe("getProxyBindTargets", () => {
  const cases: Array<[ProxyBindMode, ProxyBindTarget[]]> = [
    [
      "loopback",
      [{ host: IPV4_LOOPBACK_PROXY_HOST }, { host: IPV6_LOOPBACK_PROXY_HOST, ipv6Only: true }],
    ],
    ["wildcard", [{ host: IPV4_LAN_PROXY_HOST }, { host: IPV6_LAN_PROXY_HOST, ipv6Only: true }]],
  ];

  it.each(cases)("returns fresh %s targets", (bind, expected) => {
    const targets = getProxyBindTargets(bind);
    expect(targets).toEqual(expected);
    targets[0]!.host = "192.0.2.1";
    expect(getProxyBindTargets(bind)[0]!.host).toBe(expected[0]!.host);
  });
});

describe("proxy mode helpers", () => {
  it("guards only a wildcard bind that serves loopback peers", () => {
    expect(needsLoopbackPeerGuard({ bind: "wildcard", peers: "loopback" })).toBe(true);
    expect(needsLoopbackPeerGuard({ bind: "wildcard", peers: "any" })).toBe(false);
    expect(needsLoopbackPeerGuard({ bind: "loopback", peers: "loopback" })).toBe(false);
  });

  it.each([
    ["app.local", ["local"], true],
    ["app.local", ["localhost", "local"], true],
    ["app.localhost", ["localhost", "local"], false],
    ["app.dev.local", ["local"], true],
    ["app.dev.local", ["dev.local"], false],
    ["local", ["local"], false],
  ] as Array<[string, string[], boolean]>)("matches mDNS hosts %s under %j", (host, tlds, want) => {
    expect(isMdnsAnnouncedHostname(host, tlds)).toBe(want);
  });

  it.each([
    [["localhost", "test"], undefined, ["localhost", "test"]],
    [["localhost", "test"], [], ["localhost", "test"]],
    [["localhost", "test", "dev"], ["dev"], ["dev", "localhost", "test"]],
    [
      ["localhost", "test", "dev"],
      ["test", "dev"],
      ["test", "dev", "localhost"],
    ],
    [
      ["localhost", "test"],
      ["example.dev", "test", "test"],
      ["test", "localhost"],
    ],
  ] as Array<[string[], string[] | undefined, string[]]>)(
    "leads app TLDs for %j %j",
    (served, requested, want) => {
      expect(selectAppTlds(served, requested)).toEqual(want);
    }
  );
});

describe("parseProxyEnvRequest", () => {
  it("parses every variable into one start request", () => {
    expect(
      parseProxyEnvRequest({
        PORTLESS_PORT: "8080",
        PORTLESS_HTTPS: "0",
        PORTLESS_LAN: "1",
        PORTLESS_TLD: "test, localhost",
        PORTLESS_WILDCARD: "1",
        PORTLESS_UNPRIVILEGED: "true",
        PORTLESS_BIND_ALL: "1",
        PORTLESS_REDIRECT_PORT: "8443",
      })
    ).toEqual({
      port: 8080,
      tls: false,
      lanMode: true,
      tlds: ["test", "localhost"],
      useWildcard: true,
      unprivileged: true,
      bindAll: true,
      httpRedirect: 8443,
    });
  });

  it("reads the HTTPS flag, the redirect choice, a LAN IP, and blanks", () => {
    expect(parseProxyEnvRequest({ PORTLESS_HTTPS: "0" }).tls).toBe(false);
    expect(parseProxyEnvRequest({ PORTLESS_HTTPS: "false" }).tls).toBe(false);
    expect(parseProxyEnvRequest({ PORTLESS_HTTPS: "1" }).tls).toBe(true);
    expect(parseProxyEnvRequest({ PORTLESS_HTTPS: "yes" }).tls).toBe(true);
    expect(parseProxyEnvRequest({ PORTLESS_HTTPS: "  " }).tls).toBeUndefined();
    expect(parseProxyEnvRequest({ PORTLESS_HTTP_REDIRECT: "0" }).httpRedirect).toBeNull();
    expect(parseProxyEnvRequest({ PORTLESS_HTTP_REDIRECT: "true" }).httpRedirect).toBe("default");
    expect(parseProxyEnvRequest({ PORTLESS_LAN_IP: "10.0.0.9" }).lanMode).toBe(true);
    expect(parseProxyEnvRequest({ PORTLESS_PORT: "  ", PORTLESS_TLD: "  " })).toEqual({});
  });

  it.each([
    [{ PORTLESS_PORT: "eighty" }, 'Invalid PORTLESS_PORT "eighty": expected an integer'],
    [{ PORTLESS_PORT: "70000" }, "PORTLESS_PORT"],
    [{ PORTLESS_TLD: "bad tld" }, "PORTLESS_TLD"],
    [{ PORTLESS_REDIRECT_PORT: "bad" }, 'Invalid PORTLESS_REDIRECT_PORT "bad": expected'],
    [
      { PORTLESS_HTTP_REDIRECT: "0", PORTLESS_REDIRECT_PORT: "8080" },
      "PORTLESS_HTTP_REDIRECT=0 cannot be combined with PORTLESS_REDIRECT_PORT.",
    ],
  ] as Array<[NodeJS.ProcessEnv, string]>)("rejects %j", (env, message) => {
    expect(() => parseProxyEnvRequest(env)).toThrow(message);
  });

  it("parses the idle exit flag and period", () => {
    expect(parseProxyEnvRequest({ PORTLESS_IDLE_EXIT: "1" })).toEqual({ idleExit: true });
    expect(parseProxyEnvRequest({ PORTLESS_IDLE_EXIT: "0" })).toEqual({ idleExit: false });
    expect(
      parseProxyEnvRequest({ PORTLESS_IDLE_EXIT: "0", PORTLESS_IDLE_EXIT_AFTER: "30" })
    ).toEqual({ idleExit: false });
    expect(parseProxyEnvRequest({ PORTLESS_IDLE_EXIT_AFTER: " 45 " })).toEqual({
      idleExitAfter: 45,
    });
    expect(parseProxyEnvRequest({ PORTLESS_IDLE_EXIT_AFTER: "   " })).toEqual({});
  });

  it.each([
    ["0", "0"],
    ["abc", "abc"],
    ["1.5", "1.5"],
    [String(MAX_IDLE_EXIT_SECONDS + 1), String(MAX_IDLE_EXIT_SECONDS + 1)],
  ])("rejects PORTLESS_IDLE_EXIT_AFTER=%j", (envValue, shown) => {
    expect(() => parseProxyEnvRequest({ PORTLESS_IDLE_EXIT_AFTER: envValue })).toThrow(
      `Invalid PORTLESS_IDLE_EXIT_AFTER "${shown}". Use a whole number of seconds from 1 to ${MAX_IDLE_EXIT_SECONDS}.`
    );
  });
});

describe("resolveProxyMode", () => {
  it("defaults to HTTPS on 443 over loopback", () => {
    expect(resolveProxyMode({}, persisted())).toEqual({
      port: DEFAULT_HTTPS_PORT,
      tls: true,
      customCertPath: null,
      customKeyPath: null,
      tlds: [DEFAULT_TLD],
      tld: DEFAULT_TLD,
      lanMode: false,
      lanIp: null,
      lanIpExplicit: false,
      useWildcard: false,
      unprivileged: false,
      bindAll: false,
      bind: "loopback",
      peers: "loopback",
      announceMdns: false,
      httpRedirectPort: DEFAULT_HTTP_REDIRECT_PORT,
      idleExit: 0,
      elevation: "allow",
    });
  });

  it("keeps a custom certificate only while TLS is on", () => {
    const cert = { customCertPath: "/c.pem", customKeyPath: "/k.pem" };
    expect(resolveProxyMode(cert, persisted())).toMatchObject({
      tls: true,
      customCertPath: "/c.pem",
      customKeyPath: "/k.pem",
      port: DEFAULT_HTTPS_PORT,
    });
    expect(resolveProxyMode({ tls: false }, persisted({ customCert: true }))).toMatchObject({
      tls: false,
      customCertPath: null,
      customKeyPath: null,
    });
  });

  it("recovers an idle port and custom certificate files from a crashed proxy", () => {
    const state = persisted({
      tls: true,
      port: null,
      idlePort: 1355,
      customCert: true,
      customCertPath: "/c.pem",
      customKeyPath: "/k.pem",
    });
    expect(resolveProxyMode({}, state, recover)).toMatchObject({
      port: 1355,
      tls: true,
      customCertPath: "/c.pem",
      customKeyPath: "/k.pem",
    });
    expect(resolveProxyMode({ tls: false }, state, recover)).toMatchObject({
      tls: false,
      customCertPath: null,
      customKeyPath: null,
    });
    expect(resolveProxyMode({}, state)).toMatchObject({
      port: DEFAULT_HTTPS_PORT,
      customCertPath: null,
      customKeyPath: null,
    });
  });

  it.each(modeCases)("resolves %j with persisted %j", (request, state, expected) => {
    expect(resolveProxyMode(request, persisted(state))).toMatchObject(expected);
  });

  it.each(optionCases)(
    "resolves %j with persisted %j from host facts",
    (request, state, opts, want) => {
      expect(resolveProxyMode(request, persisted(state), opts)).toMatchObject(want);
    }
  );

  it.each([
    ["off by default", {}, {}, 0],
    ["enabled with the default period", { idleExit: true }, {}, DEFAULT_IDLE_EXIT_SECONDS],
    ["enabled with an explicit period", { idleExit: true, idleExitAfter: 30 }, {}, 30],
    ["resumed from persisted settings", {}, { idleExit: 10 }, 10],
    ["resumed with a new period", { idleExitAfter: 45 }, { idleExit: 10 }, 45],
    ["disabled from persisted settings", { idleExit: false }, { idleExit: 10 }, 0],
  ] as Array<[string, ProxyStartRequest, Partial<ProxySettings>, number]>)(
    "resolves idle exit %s",
    (_name, request, state, want) => {
      expect(resolveProxyMode(request, persisted(state)).idleExit).toBe(want);
    }
  );

  it("rejects an idle exit period without idle exit on", () => {
    expect(() => resolveProxyMode({ idleExitAfter: 10 }, persisted())).toThrow(
      "PORTLESS_IDLE_EXIT_AFTER or --idle-exit-after only applies with idle exit on."
    );
    expect(() =>
      resolveProxyMode({ idleExit: false, idleExitAfter: 10 }, persisted({ idleExit: 10 }))
    ).toThrow("only applies with idle exit on");
  });

  it("turns idle exit off when the flag is 0 even with a period set", () => {
    const request = parseProxyEnvRequest({
      PORTLESS_IDLE_EXIT: "0",
      PORTLESS_IDLE_EXIT_AFTER: "30",
    });
    expect(resolveProxyMode(request, persisted({ idleExit: 10 })).idleExit).toBe(0);
  });

  it("identifies managed CA usage and trust requirements in one place", () => {
    expect(usesManagedCa({ tls: false })).toBe(false);
    expect(usesManagedCa({ tls: true })).toBe(true);
    expect(usesManagedCa({ tls: true, customCert: true })).toBe(false);
    expect(usesManagedCa({ tls: true, customCertPath: "/c.pem", customKeyPath: "/k.pem" })).toBe(
      false
    );
    expect(needsManagedCaTrust({ tls: true, unprivileged: false, customCert: false })).toBe(true);
    expect(needsManagedCaTrust({ tls: true, unprivileged: true, customCert: false })).toBe(false);
    expect(needsManagedCaTrust({ tls: true, unprivileged: false, customCert: true })).toBe(false);
  });

  it("lists only sticky env overrides that turn off remembered sticky settings", () => {
    const desired = { unprivileged: false, bindAll: false, idleExit: 0 };
    expect(stickyDisableEnv(desired, null)).toEqual([]);
    expect(stickyDisableEnv(desired, { unprivileged: true, bindAll: true, idleExit: 30 })).toEqual([
      "PORTLESS_UNPRIVILEGED=0",
      "PORTLESS_BIND_ALL=0",
      "PORTLESS_IDLE_EXIT=0",
    ]);
    expect(
      stickyDisableEnv(
        { unprivileged: true, bindAll: false, idleExit: 5 },
        { unprivileged: true, bindAll: true, idleExit: 30 }
      )
    ).toEqual(["PORTLESS_BIND_ALL=0"]);
  });
});
