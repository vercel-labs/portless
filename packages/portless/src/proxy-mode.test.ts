import { describe, expect, it } from "vitest";
import { DEFAULT_HTTP_REDIRECT_PORT, DEFAULT_TLD, type ProxySettings } from "./proxy-state.js";
import {
  DEFAULT_HTTP_PORT,
  DEFAULT_HTTPS_PORT,
  IPV4_LAN_PROXY_HOST,
  IPV4_LOOPBACK_PROXY_HOST,
  IPV6_LAN_PROXY_HOST,
  IPV6_LOOPBACK_PROXY_HOST,
  LOOPBACK_BIND_TARGETS,
  WILDCARD_BIND_TARGETS,
  getProxyBindTargets,
  isMdnsAnnouncedHostname,
  needsLoopbackPeerGuard,
  parseProxyEnvRequest,
  resolveProxyMode,
  selectAppTlds,
} from "./proxy-mode.js";

const persistedDefaults: ProxySettings = {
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
};

function persisted(overrides: Partial<ProxySettings> = {}): ProxySettings {
  return { ...persistedDefaults, ...overrides };
}

describe("getProxyBindTargets", () => {
  it("returns fresh loopback targets", () => {
    const targets = getProxyBindTargets("loopback");
    expect(targets).toEqual([
      { host: IPV4_LOOPBACK_PROXY_HOST },
      { host: IPV6_LOOPBACK_PROXY_HOST, ipv6Only: true },
    ]);
    targets[0]!.host = "192.0.2.1";
    expect(LOOPBACK_BIND_TARGETS[0]!.host).toBe(IPV4_LOOPBACK_PROXY_HOST);
  });

  it("returns fresh wildcard targets", () => {
    const targets = getProxyBindTargets("wildcard");
    expect(targets).toEqual([
      { host: IPV4_LAN_PROXY_HOST },
      { host: IPV6_LAN_PROXY_HOST, ipv6Only: true },
    ]);
    targets.pop();
    expect(WILDCARD_BIND_TARGETS).toHaveLength(2);
    expect(getProxyBindTargets("wildcard")).toEqual(WILDCARD_BIND_TARGETS);
  });
});

describe("needsLoopbackPeerGuard", () => {
  it("guards only a wildcard bind that serves loopback peers", () => {
    expect(needsLoopbackPeerGuard({ bind: "wildcard", peers: "loopback" })).toBe(true);
    expect(needsLoopbackPeerGuard({ bind: "wildcard", peers: "any" })).toBe(false);
    expect(needsLoopbackPeerGuard({ bind: "loopback", peers: "loopback" })).toBe(false);
  });
});

describe("isMdnsAnnouncedHostname", () => {
  it("matches only the local suffix the proxy serves", () => {
    expect(isMdnsAnnouncedHostname("app.local", ["local"])).toBe(true);
    expect(isMdnsAnnouncedHostname("app.local", ["localhost", "local"])).toBe(true);
    expect(isMdnsAnnouncedHostname("app.localhost", ["localhost", "local"])).toBe(false);
    expect(isMdnsAnnouncedHostname("app.dev.local", ["local"])).toBe(true);
    expect(isMdnsAnnouncedHostname("app.dev.local", ["dev.local"])).toBe(false);
    expect(isMdnsAnnouncedHostname("local", ["local"])).toBe(false);
  });
});

describe("selectAppTlds", () => {
  it("keeps proxy order when the app requests nothing", () => {
    expect(selectAppTlds(["localhost", "test"], undefined)).toEqual(["localhost", "test"]);
    expect(selectAppTlds(["localhost", "test"], [])).toEqual(["localhost", "test"]);
  });

  it("leads with the requested TLDs the proxy serves", () => {
    expect(selectAppTlds(["localhost", "test", "dev"], ["dev"])).toEqual([
      "dev",
      "localhost",
      "test",
    ]);
    expect(selectAppTlds(["localhost", "test", "dev"], ["test", "dev"])).toEqual([
      "test",
      "dev",
      "localhost",
    ]);
  });

  it("ignores requested TLDs the proxy does not serve and repeats", () => {
    expect(selectAppTlds(["localhost", "test"], ["example.dev", "test", "test"])).toEqual([
      "test",
      "localhost",
    ]);
  });

  it("returns a copy of the proxy list", () => {
    const proxyTlds = ["localhost", "test"];
    const selected = selectAppTlds(proxyTlds);
    selected.push("dev");
    expect(proxyTlds).toEqual(["localhost", "test"]);
  });
});

describe("parseProxyEnvRequest", () => {
  it("returns an empty request for an empty environment", () => {
    expect(parseProxyEnvRequest({})).toEqual({});
  });

  it("parses a valid port and rejects invalid ones", () => {
    expect(parseProxyEnvRequest({ PORTLESS_PORT: "8080" })).toEqual({ port: 8080 });
    expect(parseProxyEnvRequest({ PORTLESS_PORT: "  " })).toEqual({});
    expect(() => parseProxyEnvRequest({ PORTLESS_PORT: "eighty" })).toThrow(
      'Invalid PORTLESS_PORT "eighty": expected an integer from 1 to 65535.'
    );
    expect(() => parseProxyEnvRequest({ PORTLESS_PORT: "70000" })).toThrow("PORTLESS_PORT");
  });

  it("parses the HTTPS flag", () => {
    expect(parseProxyEnvRequest({ PORTLESS_HTTPS: "0" })).toEqual({ tls: false });
    expect(parseProxyEnvRequest({ PORTLESS_HTTPS: "false" })).toEqual({ tls: false });
    expect(parseProxyEnvRequest({ PORTLESS_HTTPS: "1" })).toEqual({ tls: true });
    expect(parseProxyEnvRequest({ PORTLESS_HTTPS: "true" })).toEqual({ tls: true });
    expect(parseProxyEnvRequest({ PORTLESS_HTTPS: "yes" })).toEqual({ tls: true });
    expect(parseProxyEnvRequest({ PORTLESS_HTTPS: "  " })).toEqual({});
  });

  it("parses LAN mode and an explicit LAN IP", () => {
    expect(parseProxyEnvRequest({ PORTLESS_LAN: "1" })).toEqual({ lanMode: true });
    expect(parseProxyEnvRequest({ PORTLESS_LAN: "0" })).toEqual({ lanMode: false });
    expect(parseProxyEnvRequest({ PORTLESS_LAN_IP: "192.168.1.9" })).toEqual({
      lanIp: "192.168.1.9",
      lanMode: true,
    });
    expect(parseProxyEnvRequest({ PORTLESS_LAN_IP: "  " })).toEqual({});
  });

  it("parses the TLD list", () => {
    expect(parseProxyEnvRequest({ PORTLESS_TLD: "test, localhost" })).toEqual({
      tlds: ["test", "localhost"],
    });
    expect(() => parseProxyEnvRequest({ PORTLESS_TLD: "bad tld" })).toThrow("PORTLESS_TLD");
  });

  it("parses the remaining boolean flags", () => {
    expect(
      parseProxyEnvRequest({
        PORTLESS_WILDCARD: "1",
        PORTLESS_UNPRIVILEGED: "true",
        PORTLESS_BIND_ALL: "1",
      })
    ).toEqual({ useWildcard: true, unprivileged: true, bindAll: true });
    expect(
      parseProxyEnvRequest({
        PORTLESS_WILDCARD: "0",
        PORTLESS_UNPRIVILEGED: "false",
        PORTLESS_BIND_ALL: "0",
      })
    ).toEqual({ useWildcard: false, unprivileged: false, bindAll: false });
  });

  it("parses the HTTP redirect choice", () => {
    expect(parseProxyEnvRequest({ PORTLESS_HTTP_REDIRECT: "0" })).toEqual({ httpRedirect: null });
    expect(parseProxyEnvRequest({ PORTLESS_HTTP_REDIRECT: "true" })).toEqual({
      httpRedirect: "default",
    });
    expect(parseProxyEnvRequest({ PORTLESS_REDIRECT_PORT: "8080" })).toEqual({
      httpRedirect: 8080,
    });
    expect(() => parseProxyEnvRequest({ PORTLESS_REDIRECT_PORT: "bad" })).toThrow(
      'Invalid PORTLESS_REDIRECT_PORT "bad": expected an integer from 1 to 65535.'
    );
    expect(() =>
      parseProxyEnvRequest({ PORTLESS_HTTP_REDIRECT: "0", PORTLESS_REDIRECT_PORT: "8080" })
    ).toThrow("PORTLESS_HTTP_REDIRECT=0 cannot be combined with PORTLESS_REDIRECT_PORT.");
  });

  it("leaves the environment untouched", () => {
    const env = { PORTLESS_PORT: "8080", PORTLESS_TLD: "test", PORTLESS_LAN_IP: "10.0.0.2" };
    const snapshot = { ...env };
    parseProxyEnvRequest(env);
    expect(env).toEqual(snapshot);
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
    });
  });

  it("uses HTTP on 80 without TLS and drops the redirect listener", () => {
    const mode = resolveProxyMode({ tls: false }, persisted());
    expect(mode.port).toBe(DEFAULT_HTTP_PORT);
    expect(mode.httpRedirectPort).toBeNull();
  });

  it("uses a custom certificate only while TLS is on", () => {
    const mode = resolveProxyMode(
      { tls: false, customCertPath: "/tmp/cert.pem", customKeyPath: "/tmp/key.pem" },
      persisted()
    );
    expect(mode.tls).toBe(true);
    expect(mode.customCertPath).toBe("/tmp/cert.pem");
    expect(mode.customKeyPath).toBe("/tmp/key.pem");

    const withoutTls = resolveProxyMode({ tls: false }, persisted({ customCert: true }));
    expect(withoutTls.customCertPath).toBeNull();
    expect(withoutTls.customKeyPath).toBeNull();
  });

  it("binds loopback for unprivileged ports when the loopback address is available", () => {
    const mode = resolveProxyMode({ unprivileged: true }, persisted());
    expect(mode.unprivileged).toBe(true);
    expect(mode.tls).toBe(false);
    expect(mode.elevation).toBe("never");
    expect(mode.peers).toBe("loopback");
    expect(mode.bind).toBe("loopback");
    expect(needsLoopbackPeerGuard(mode)).toBe(false);
  });

  it("falls back to a guarded wildcard bind when loopback cannot be bound", () => {
    const mode = resolveProxyMode({ unprivileged: true }, persisted(), { canBindLoopback: false });
    expect(mode.bind).toBe("wildcard");
    expect(mode.peers).toBe("loopback");
    expect(needsLoopbackPeerGuard(mode)).toBe(true);
  });

  it("keeps the persisted TLS choice for a remembered unprivileged proxy", () => {
    const mode = resolveProxyMode({}, persisted({ unprivileged: true, tls: true, port: 443 }));
    expect(mode.unprivileged).toBe(true);
    expect(mode.tls).toBe(true);
    expect(mode.port).toBe(DEFAULT_HTTPS_PORT);
  });

  it("turns LAN mode into a wildcard bind that serves any peer", () => {
    const mode = resolveProxyMode({ lanMode: true }, persisted());
    expect(mode.lanMode).toBe(true);
    expect(mode.lanIp).toBeNull();
    expect(mode.lanIpExplicit).toBe(false);
    expect(mode.tlds).toEqual(["local"]);
    expect(mode.tld).toBe("local");
    expect(mode.peers).toBe("any");
    expect(mode.bind).toBe("wildcard");
    expect(mode.announceMdns).toBe(true);
  });

  it("skips mDNS announcements when the host has no mDNS support", () => {
    const mode = resolveProxyMode({ lanMode: true }, persisted(), { mdnsSupported: false });
    expect(mode.lanMode).toBe(true);
    expect(mode.announceMdns).toBe(false);
  });

  it("keeps LAN mode on when the request carries a LAN IP", () => {
    const mode = resolveProxyMode({ lanIp: "192.168.1.20" }, persisted());
    expect(mode.lanMode).toBe(true);
    expect(mode.lanIp).toBe("192.168.1.20");
    expect(mode.lanIpExplicit).toBe(true);
  });

  it("drops a requested LAN IP outside LAN mode", () => {
    const mode = resolveProxyMode({ lanMode: false, lanIp: "192.168.1.20" }, persisted());
    expect(mode.lanMode).toBe(true);
    expect(mode.lanIp).toBe("192.168.1.20");

    const persistedOnly = resolveProxyMode({}, persisted({ lanIp: "192.168.1.30" }));
    expect(persistedOnly.lanMode).toBe(true);
    expect(persistedOnly.lanIp).toBeNull();
  });

  it("treats an explicit bind-all as serving any peer without LAN TLDs", () => {
    const mode = resolveProxyMode({ bindAll: true }, persisted());
    expect(mode.bindAll).toBe(true);
    expect(mode.lanMode).toBe(false);
    expect(mode.tlds).toEqual([DEFAULT_TLD]);
    expect(mode.peers).toBe("any");
    expect(mode.bind).toBe("wildcard");
    expect(needsLoopbackPeerGuard(mode)).toBe(false);
  });

  it("appends local to requested LAN TLDs and keeps their order", () => {
    expect(resolveProxyMode({ lanMode: true, tlds: ["test"] }, persisted()).tlds).toEqual([
      "test",
      "local",
    ]);
    expect(resolveProxyMode({ lanMode: true, tlds: ["local", "test"] }, persisted()).tlds).toEqual([
      "local",
      "test",
    ]);
    expect(resolveProxyMode({ lanMode: true, tlds: ["local", "local"] }, persisted()).tlds).toEqual(
      ["local"]
    );
  });

  it("normalizes requested TLDs outside LAN mode", () => {
    const mode = resolveProxyMode({ tlds: ["test", "localhost", "test"] }, persisted());
    expect(mode.tlds).toEqual(["test", "localhost"]);
    expect(mode.tld).toBe("test");
  });

  it("reuses persisted TLDs only when recovering crashed state", () => {
    const stored = persisted({ tlds: ["test"] });
    expect(resolveProxyMode({}, stored).tlds).toEqual([DEFAULT_TLD]);
    expect(resolveProxyMode({}, stored, { recoverCrashedState: true }).tlds).toEqual(["test"]);
    expect(
      resolveProxyMode({ lanMode: true }, persisted({ tlds: ["local", "test"] }), {
        recoverCrashedState: true,
      }).tlds
    ).toEqual(["local", "test"]);
  });

  it("does not reuse LAN TLDs after an explicit LAN opt-out", () => {
    const mode = resolveProxyMode({ lanMode: false }, persisted({ lanIp: "192.168.1.4" }), {
      recoverCrashedState: true,
    });
    expect(mode.tlds).toEqual([DEFAULT_TLD]);
  });

  it("resolves the port from the request, the recovered state, or the protocol", () => {
    expect(resolveProxyMode({ port: 4443 }, persisted()).port).toBe(4443);
    expect(
      resolveProxyMode({}, persisted({ tls: false, port: 1355 }), { recoverCrashedState: true })
        .port
    ).toBe(1355);
    expect(
      resolveProxyMode({}, persisted({ tls: true, port: 443 }), { recoverCrashedState: true }).port
    ).toBe(DEFAULT_HTTPS_PORT);
    expect(resolveProxyMode({}, persisted({ port: 8080 })).port).toBe(DEFAULT_HTTPS_PORT);
  });

  it("resolves the HTTP redirect port for every request shape", () => {
    expect(resolveProxyMode({}, persisted()).httpRedirectPort).toBe(DEFAULT_HTTP_REDIRECT_PORT);
    expect(resolveProxyMode({ port: 80 }, persisted()).httpRedirectPort).toBeNull();
    expect(resolveProxyMode({ httpRedirect: null }, persisted()).httpRedirectPort).toBeNull();
    expect(resolveProxyMode({ httpRedirect: 8080 }, persisted()).httpRedirectPort).toBe(8080);
    expect(resolveProxyMode({ httpRedirect: 443 }, persisted()).httpRedirectPort).toBeNull();
    expect(resolveProxyMode({ httpRedirect: "default" }, persisted()).httpRedirectPort).toBe(
      DEFAULT_HTTP_REDIRECT_PORT
    );
    expect(
      resolveProxyMode({ httpRedirect: "default", port: 80 }, persisted()).httpRedirectPort
    ).toBeNull();
  });

  it("reuses the persisted redirect port only when recovering crashed state", () => {
    const stored = persisted({ tls: true, port: 443, httpRedirectPort: 8080 });
    expect(resolveProxyMode({}, stored).httpRedirectPort).toBe(DEFAULT_HTTP_REDIRECT_PORT);
    expect(resolveProxyMode({}, stored, { recoverCrashedState: true }).httpRedirectPort).toBe(8080);
    expect(
      resolveProxyMode({}, persisted({ tls: true, port: 443, httpRedirectPort: 443 }), {
        recoverCrashedState: true,
      }).httpRedirectPort
    ).toBeNull();
  });

  it("does not reuse a null redirect port from a crashed proxy on another port", () => {
    const crashedHttp = persisted({ tls: false, port: DEFAULT_HTTP_PORT, httpRedirectPort: null });
    expect(
      resolveProxyMode({ tls: true }, crashedHttp, { recoverCrashedState: true }).httpRedirectPort
    ).toBe(DEFAULT_HTTP_REDIRECT_PORT);

    const crashedHttpsOn80 = persisted({
      tls: true,
      port: DEFAULT_HTTP_PORT,
      httpRedirectPort: null,
    });
    expect(
      resolveProxyMode({ port: DEFAULT_HTTPS_PORT }, crashedHttpsOn80, {
        recoverCrashedState: true,
      }).httpRedirectPort
    ).toBe(DEFAULT_HTTP_REDIRECT_PORT);

    const crashedNoRedirect = persisted({ tls: true, port: 1355, httpRedirectPort: null });
    expect(
      resolveProxyMode({}, crashedNoRedirect, { recoverCrashedState: true }).httpRedirectPort
    ).toBeNull();
  });

  it("carries the wildcard fallback flag through", () => {
    expect(resolveProxyMode({}, persisted()).useWildcard).toBe(false);
    expect(resolveProxyMode({ useWildcard: true }, persisted()).useWildcard).toBe(true);
  });
});
