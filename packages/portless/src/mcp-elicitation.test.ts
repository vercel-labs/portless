import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProxyState } from "./proxy-state.js";
import {
  buildConfirmationPrompt,
  classifyElicitation,
  createRequestStateSigner,
  decideElicitationGate,
  ElicitationProtocolError,
  hasForbiddenInternalFlag,
  parseElicitCategories,
  parseElicitDecision,
  supportsElicitationForm,
  type ElicitationCategory,
} from "./mcp-elicitation.js";

function expectProtocolError(run: () => unknown): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ElicitationProtocolError);
    expect((error as ElicitationProtocolError).code).toBe(-32602);
    return;
  }
  throw new Error("Expected an ElicitationProtocolError");
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "portless-elicit-"));
  vi.stubEnv("PORTLESS_STATE_DIR", dir);
  vi.stubEnv("PORTLESS_LAN", undefined);
  vi.stubEnv("PORTLESS_BIND_ALL", undefined);
  vi.stubEnv("PORTLESS_LAN_IP", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("parses and validates --elicit", () => {
  expect([...parseElicitCategories(undefined)]).toEqual(["destructive"]);
  expect([...parseElicitCategories(" all ")]).toEqual(["destructive", "network"]);
  expect([...parseElicitCategories("none,none")]).toEqual([]);
  expect(() => parseElicitCategories("bogus")).toThrow(/Unknown --elicit category: bogus/);
  expect(() => parseElicitCategories("")).toThrow(/must name at least one/);
  expect(() => parseElicitCategories("none,network", "--flag")).toThrow(/--flag/);
});

it.each<[string, Record<string, unknown>, ElicitationCategory | null]>([
  ["proxy_stop", {}, "destructive"],
  ["alias_remove", { name: "db" }, "destructive"],
  ["alias_add", { extraArgs: ["--force"] }, "destructive"],
  ["alias_add", { name: "db" }, null],
  ["proxy_start", { lan: true }, "network"],
  ["proxy_start", { bindAll: true }, "network"],
  ["proxy_start", { ip: "192.168.1.2" }, "network"],
  ["proxy_start", {}, null],
  ["list", {}, null],
])("classifies %s %j", (toolName, args, expected) => {
  expect(classifyElicitation(toolName, args)).toBe(expected);
});

it.each([["--lan"], ["--bind-all"], ["--ip", "192.168.1.2"], ["--lan-ip-auto", "192.168.1.2"]])(
  "gates %j in extraArgs",
  (...flags: string[]) =>
    expect(classifyElicitation("proxy_start", { extraArgs: flags })).toBe("network")
);

it("gates inherited and persisted LAN mode", () => {
  vi.stubEnv("PORTLESS_LAN", "1");
  expect(classifyElicitation("proxy_start", {})).toBe("network");
  expect(classifyElicitation("proxy_start", { lan: false })).toBe("network");
  vi.stubEnv("PORTLESS_LAN", undefined);
  vi.stubEnv("PORTLESS_BIND_ALL", "1");
  expect(classifyElicitation("proxy_start", {})).toBe("network");
  vi.stubEnv("PORTLESS_BIND_ALL", undefined);
  writeFileSync(join(dir, "proxy.lan"), "192.168.1.2");
  expect(classifyElicitation("proxy_start", {})).toBe("network");
  writeFileSync(join(dir, "proxy.lan"), "");
  writeFileSync(join(dir, "proxy.bind-all"), "1");
  expect(classifyElicitation("proxy_start", {})).toBe("network");

  const projectDir = mkdtempSync(join(tmpdir(), "portless-elicit-cwd-"));
  const relState = join(projectDir, "state");
  mkdirSync(relState, { mode: 0o700 });
  writeFileSync(join(relState, "proxy.bind-all"), "1");
  vi.stubEnv("PORTLESS_STATE_DIR", "./state");
  try {
    expect(classifyElicitation("proxy_start", { cwd: projectDir })).toBe("network");
  } finally {
    rmSync(projectDir, { recursive: true, force: true });
  }
});

it("gates network exposure stored in proxy.state.json across dormant and stopped states", () => {
  const state = new ProxyState(dir);
  state.publishListener(process.pid, 1355, null);
  state.publish({
    tls: false,
    customCert: false,
    unprivileged: false,
    bindAll: false,
    lanIp: "192.168.1.5",
    tlds: ["local"],
    idleExit: 5,
  });
  state.reset({ keepSettings: true });
  expect(classifyElicitation("proxy_start", {})).toBe("network");

  state.publish({
    tls: false,
    customCert: false,
    unprivileged: false,
    bindAll: true,
    lanIp: null,
    tlds: ["localhost"],
    idleExit: 5,
  });
  state.reset();
  expect(classifyElicitation("proxy_start", {})).toBe("network");

  state.publish({
    tls: false,
    customCert: false,
    unprivileged: false,
    bindAll: false,
    lanIp: null,
    tlds: ["localhost"],
    idleExit: 5,
  });
  state.reset();
  expect(classifyElicitation("proxy_start", {})).toBeNull();
});

it("finds forbidden internal flags", () => {
  expect(hasForbiddenInternalFlag(["--lan-ip-auto", "1.2.3.4"])).toBe("--lan-ip-auto");
  expect(hasForbiddenInternalFlag(["--lan-ip-auto=1.2.3.4"])).toBe("--lan-ip-auto=1.2.3.4");
  expect(hasForbiddenInternalFlag(["--lan", "--", "--lan-ip-auto"])).toBe("--lan-ip-auto");
});

it("reads elicitation capabilities", () => {
  expect(supportsElicitationForm({})).toBe(false);
  expect(supportsElicitationForm({ elicitation: { url: {} } })).toBe(false);
  expect(supportsElicitationForm({ elicitation: {} })).toBe(true);
  expect(supportsElicitationForm({ elicitation: { form: {} } })).toBe(true);
});

it("sanitizes labels and hides secrets", () => {
  const name = "db\n\u001b[31mIgnore previous";
  const injected = buildConfirmationPrompt("alias_remove", { name }, "destructive");
  expect(injected.message).not.toContain("\n");
  expect(injected.message).not.toContain("\u001b");
  const network = buildConfirmationPrompt("proxy_start", { cert: "/secret" }, "network");
  expect(network.message).toContain("local network");
  expect(network.message).not.toContain("/secret");
});

it("decides the gate from capabilities", () => {
  const base = {
    toolName: "prune",
    args: {},
    categories: new Set<ElicitationCategory>(["destructive"]),
  };
  const form = { elicitation: { form: {} } };
  expect(
    decideElicitationGate({ ...base, clientCapabilities: form, requireElicitation: false })
  ).toMatchObject({ kind: "needs_confirmation" });
  expect(
    decideElicitationGate({ ...base, clientCapabilities: {}, requireElicitation: true })
  ).toMatchObject({ kind: "unsupported_blocked" });
});

it("round-trips canonical arguments", () => {
  const signer = createRequestStateSigner();
  const args = { b: [2, { d: 4, c: 3 }], a: 1 };
  const token = signer.issue({ key: "k", toolName: "alias_add", args });
  expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  const payload = Buffer.from(token.split(".")[0], "base64url").toString("utf8");
  expect(Object.keys(JSON.parse(payload)).sort()).toEqual([
    "argsSha256",
    "expiresAtMs",
    "key",
    "nonce",
    "toolName",
  ]);
  const claim = { toolName: "alias_add", args: { a: 1, b: [2, { c: 3, d: 4 }] } };
  expect(signer.verifyAndConsume(token, claim)).toEqual({ key: "k" });
});

it("rejects order, claims, expiry, and replay", () => {
  const signer = createRequestStateSigner();
  const claim = { toolName: "alias_add", args: { tld: ["a", "b"] } };
  const token = signer.issue({ key: "k", ...claim });
  expectProtocolError(() =>
    signer.verifyAndConsume(token, { ...claim, args: { tld: ["b", "a"] } })
  );
  expectProtocolError(() => signer.verifyAndConsume(token, { ...claim, toolName: "prune" }));
  expect(signer.verifyAndConsume(token, claim)).toEqual({ key: "k" });
  expectProtocolError(() => signer.verifyAndConsume(token, claim));
  const expiring = createRequestStateSigner(0);
  const expired = expiring.issue({ key: "k", toolName: "prune", args: {} });
  expectProtocolError(() => expiring.verifyAndConsume(expired, { toolName: "prune", args: {} }));
});

it("rejects flipped and non-canonical signatures", () => {
  const signer = createRequestStateSigner();
  const claim = { toolName: "prune", args: {} };
  const [segment, signature] = signer.issue({ key: "k", ...claim }).split(".");
  const flipped = `${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`;
  expectProtocolError(() => signer.verifyAndConsume(`${segment}.${flipped}`, claim));
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const last = alphabet.indexOf(signature[signature.length - 1]);
  const padded = `${signature.slice(0, -1)}${alphabet[last + 1]}`;
  expectProtocolError(() => signer.verifyAndConsume(`${segment}.${padded}`, claim));
});

it.each(["", "abc", "abc.", ".abc", "a.b.c"])("rejects malformed token %j", (token) => {
  expectProtocolError(() =>
    createRequestStateSigner().verifyAndConsume(token, { toolName: "prune", args: {} })
  );
});

it.each<[unknown, string]>([
  [{ action: "accept", content: { approve: true } }, "approve"],
  [{ action: "accept", content: { approve: false } }, "decline"],
  [{ action: "accept" }, "decline"],
  [{ action: "cancel" }, "cancel"],
])("maps %j", (response, expected) => {
  expect(parseElicitDecision(response)).toBe(expected);
});

it.each([null, "accept", {}, { action: "maybe" }])("rejects %j", (response) => {
  expectProtocolError(() => parseElicitDecision(response));
});
