import { describe, expect, it } from "vitest";
import {
  DEFAULT_HTTP_REDIRECT_PORT,
  DEFAULT_TLD,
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
  parseProxyEnvRequest,
  resolveProxyMode,
  selectAppTlds,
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
      elevation: "allow",
      idleExit: 0,
    });
  });

  it("keeps the remembered idle exit unless one is asked for", () => {
    expect(resolveProxyMode({}, persisted({ idleExit: 30 })).idleExit).toBe(30);
    expect(resolveProxyMode({ idleExit: 0 }, persisted({ idleExit: 30 })).idleExit).toBe(0);
    expect(resolveProxyMode({ idleExit: 5 }, persisted()).idleExit).toBe(5);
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

  it.each(modeCases)("resolves %j with persisted %j", (request, state, expected) => {
    expect(resolveProxyMode(request, persisted(state))).toMatchObject(expected);
  });

  it.each(optionCases)(
    "resolves %j with persisted %j from host facts",
    (request, state, opts, want) => {
      expect(resolveProxyMode(request, persisted(state), opts)).toMatchObject(want);
    }
  );
});
