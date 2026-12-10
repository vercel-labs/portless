/**
 * Form-mode MCP elicitation: classifies tool calls that need user confirmation,
 * decides whether a call may proceed, and signs the `requestState` round trip.
 */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { INTERNAL_LAN_IP_FLAG, resolveStateDir } from "./cli-utils.js";
import { parseProxyEnvRequest, resolveProxyMode, type ProxyStartRequest } from "./proxy-mode.js";
import { defaultProxySettings, ProxyState, type ProxySettings } from "./proxy-state.js";
import { openTrustedStateDir } from "./state-dir.js";

type Json = Record<string, unknown>;

/** Category of an interactive tool call that can require confirmation. */
export type ElicitationCategory = "destructive" | "network";

/** Message text and form schema offered to the user for one gated call. */
export type ConfirmationPrompt = { message: string; requestedSchema: Json };

/** Decision for a tool call after applying the elicitation policy. */
export type ElicitationGateResult =
  | { kind: "not_required" }
  | { kind: "unsupported_allowed" }
  | { kind: "unsupported_blocked"; category: ElicitationCategory; message: string }
  | ({ kind: "needs_confirmation"; category: ElicitationCategory } & ConfirmationPrompt);

/** Categories that require confirmation when `--elicit` is omitted. */
export const DEFAULT_ELICIT_CATEGORIES: readonly ElicitationCategory[] = ["destructive"];

/** Accepted values for `--elicit`. */
export const ELICIT_CATEGORY_VALUES = "destructive, network, all, none";

/** Error raised when elicitation input or request state is malformed. */
export class ElicitationProtocolError extends Error {
  constructor(
    public code: number,
    message: string
  ) {
    super(message);
    this.name = "ElicitationProtocolError";
  }
}

/** Issues and consumes single-use, expiring request state tokens. */
export type RequestStateSigner = {
  issue(claim: { key: string; toolName: string; args: Json }): string;
  verifyAndConsume(token: string, claim: { toolName: string; args: Json }): { key: string };
};

function isPlainObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function flagAt(tokens: readonly string[], flag: string): number {
  const end = tokens.indexOf("--");
  return tokens.findIndex(
    (token, index) => (end < 0 || index < end) && (token === flag || token.startsWith(`${flag}=`))
  );
}

function flagValue(tokens: readonly string[], flag: string): string | undefined {
  const index = flagAt(tokens, flag);
  return tokens[index] === flag ? tokens[index + 1] : tokens[index]?.slice(flag.length + 1);
}

/** Return the internal-only flag found anywhere in `tokens`, so callers can refuse it. */
export function hasForbiddenInternalFlag(tokens: readonly string[]): string | null {
  const found = tokens.find(
    (token) => token === INTERNAL_LAN_IP_FLAG || token.startsWith(`${INTERNAL_LAN_IP_FLAG}=`)
  );
  return found ?? null;
}

function tokensFor(args: Json, argv?: readonly string[]): readonly string[] {
  if (argv) return argv;
  if (!Array.isArray(args.extraArgs)) return [];
  return args.extraArgs.filter((item): item is string => typeof item === "string");
}

/** Resolve the absolute state directory for a tool running in `cwd`. */
export function resolveEffectiveStateDir(cwd?: string): string {
  const raw = resolveStateDir();
  return path.isAbsolute(raw) ? raw : path.resolve(cwd ?? process.cwd(), raw);
}

function readProxySettings(dir: string): ProxySettings {
  const opened = openTrustedStateDir(dir);
  if (opened.status === "missing") return defaultProxySettings();
  if (opened.status !== "ok") throw new Error(`Cannot use state directory ${dir}: ${opened.error}`);
  opened.handle.close();
  return new ProxyState(dir).read();
}

function proxyStartExposesNetwork(args: Json, tokens: readonly string[]): boolean {
  try {
    const cwd = typeof args.cwd === "string" && args.cwd.length > 0 ? args.cwd : undefined;
    const persisted = readProxySettings(resolveEffectiveStateDir(cwd));
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.PORTLESS_IDLE_EXIT_AFTER;
    const request: ProxyStartRequest = { ...parseProxyEnvRequest(env) };
    if (args.lan === true) request.lanMode = true;
    if (args.bindAll === true) request.bindAll = true;
    if (flagAt(tokens, "--lan") >= 0) request.lanMode = true;
    if (flagAt(tokens, "--bind-all") >= 0) request.bindAll = true;
    const argsIp = typeof args.ip === "string" && args.ip.length > 0 ? args.ip : undefined;
    const ip = argsIp ?? flagValue(tokens, "--ip") ?? flagValue(tokens, INTERNAL_LAN_IP_FLAG);
    if (ip) Object.assign(request, { lanIp: ip, lanMode: true });
    if (hasForbiddenInternalFlag(tokens) !== null) request.lanMode = true;
    return resolveProxyMode(request, persisted).peers === "any";
  } catch {
    return true;
  }
}

/** Parse an `--elicit` value; undefined keeps the destructive default. */
export function parseElicitCategories(value: string | undefined, source = "--elicit") {
  if (value === undefined) return new Set(DEFAULT_ELICIT_CATEGORIES);
  const tokens = [
    ...new Set(
      value
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean)
    ),
  ];
  if (tokens.length === 0) {
    throw new Error(`${source} must name at least one of: ${ELICIT_CATEGORY_VALUES}.`);
  }
  if (tokens.includes("none") && tokens.length > 1) {
    throw new Error(`${source} cannot combine "none" with other categories.`);
  }
  const categories = new Set<ElicitationCategory>();
  for (const token of tokens) {
    if (token === "none") continue;
    if (token === "all") {
      categories.add("destructive").add("network");
    } else if (token === "destructive" || token === "network") {
      categories.add(token);
    } else {
      throw new Error(
        `Unknown ${source} category: ${token}. Valid values: ${ELICIT_CATEGORY_VALUES}.`
      );
    }
  }
  return categories;
}

/** Return the category of a tool call that needs confirmation, or null when it needs none. */
export function classifyElicitation(toolName: string, args: Json, argv?: readonly string[]) {
  const tokens = tokensFor(args, argv);
  if (toolName === "proxy_stop" || toolName === "alias_remove" || toolName === "prune") {
    return "destructive";
  }
  if (toolName === "alias_add") {
    return args.force === true || flagAt(tokens, "--force") >= 0 ? "destructive" : null;
  }
  if (toolName === "proxy_start") return proxyStartExposesNetwork(args, tokens) ? "network" : null;
  return null;
}

/** Return whether client capabilities declare form-mode elicitation. */
export function supportsElicitationForm(clientCapabilities: Json): boolean {
  const elicitation = clientCapabilities.elicitation;
  if (!isPlainObject(elicitation)) return false;
  return Object.keys(elicitation).length === 0 || isPlainObject(elicitation.form);
}

/** JSON-RPC error data naming the client capability a call required. */
export function missingElicitationCapabilityData(): Json {
  return { requiredCapabilities: { elicitation: { form: {} } } };
}

function sanitizePromptLabel(raw: string): string {
  const cleaned = Array.from(stripVTControlCharacters(raw), (char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127 ? " " : char;
  })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 64 ? `${cleaned.slice(0, 61)}...` : cleaned;
}

function describeAction(toolName: string, args: Json): string {
  const name = typeof args.name === "string" ? sanitizePromptLabel(args.name) : "";
  const port = typeof args.port === "number" ? args.port : undefined;
  if (toolName === "alias_remove") return name ? `remove the alias "${name}"` : "remove this alias";
  if (toolName === "alias_add") {
    return name ? `replace the route for "${name}" and stop its app` : "replace this route";
  }
  if (toolName === "proxy_stop") {
    return port !== undefined ? `stop the proxy on port ${port}` : "stop the Portless proxy";
  }
  if (toolName === "prune") return "prune stale Portless routes";
  if (toolName === "proxy_start") return "start the Portless proxy on your network";
  return "run this Portless action";
}

/** Build the confirmation message and approve-or-not form schema for a gated tool call. */
export function buildConfirmationPrompt(
  toolName: string,
  args: Json,
  category: ElicitationCategory
): ConfirmationPrompt {
  const action = describeAction(toolName, args);
  const message =
    category === "network"
      ? "Start the Portless proxy so other devices on your local network can reach it? This changes network exposure, not just the route table."
      : `${action.charAt(0).toUpperCase()}${action.slice(1)}? This changes Portless state.`;
  return {
    message,
    requestedSchema: {
      type: "object",
      properties: {
        approve: {
          type: "boolean",
          title: "Approve action",
          description: "Allow this Portless action to proceed.",
          default: false,
        },
      },
      required: ["approve"],
    },
  };
}

/** Build the tool result that refuses a declined, cancelled, or unsupported elicitation. */
export function buildElicitationRefusal(
  decision: "decline" | "cancel" | "unsupported",
  reason: string
) {
  return {
    content: [{ type: "text", text: reason }],
    structuredContent: { elicitation: { decision, reason } },
    isError: true as const,
  };
}

/** Build the tool result for a user decline or cancel decision against a confirmation prompt. */
export function buildElicitationDecisionRefusal(decision: "decline" | "cancel", message: string) {
  const verb = decision === "decline" ? "declined" : "cancelled";
  return buildElicitationRefusal(decision, `User ${verb} action: ${message}`);
}

/** Decide whether a tool call needs confirmation, may proceed unconfirmed, or is refused. */
export function decideElicitationGate(input: {
  toolName: string;
  args: Json;
  argv?: readonly string[];
  categories: ReadonlySet<ElicitationCategory>;
  clientCapabilities: Json;
  requireElicitation: boolean;
}): ElicitationGateResult {
  const category = classifyElicitation(input.toolName, input.args, input.argv);
  if (category === null || !input.categories.has(category)) return { kind: "not_required" };
  if (supportsElicitationForm(input.clientCapabilities)) {
    const prompt = buildConfirmationPrompt(input.toolName, input.args, category);
    return { kind: "needs_confirmation", category, ...prompt };
  }
  if (!input.requireElicitation) return { kind: "unsupported_allowed" };
  const action = describeAction(input.toolName, input.args);
  return {
    kind: "unsupported_blocked",
    category,
    message: `Refusing to ${action} because the MCP client does not support form elicitation and --require-elicitation is enabled.`,
  };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (!isPlainObject(value)) return JSON.stringify(value) ?? "null";
  const entries = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  return `{${entries.join(",")}}`;
}

function hashArgs(args: Json): string {
  return createHash("sha256").update(canonicalJson(args)).digest("hex");
}

function decodeRequestState(segment: string): Json {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  } catch {
    parsed = null;
  }
  if (!isPlainObject(parsed)) {
    throw new ElicitationProtocolError(-32602, "Invalid requestState payload");
  }
  return parsed;
}

/** Create a request state signer with a random per-process HMAC key and a short lifetime. */
export function createRequestStateSigner(ttlMs = 60_000): RequestStateSigner {
  const secret = randomBytes(32);
  const consumed = new Map<string, number>();
  const sign = (segment: string): string =>
    createHmac("sha256", secret).update(segment).digest("base64url");
  function fail(message: string): never {
    throw new ElicitationProtocolError(-32602, message);
  }
  const prune = (nowMs: number): void =>
    consumed.forEach((expiresAtMs, nonce) => nowMs >= expiresAtMs && consumed.delete(nonce));

  return {
    issue(claim) {
      const nowMs = Date.now();
      prune(nowMs);
      const payload = {
        key: claim.key,
        toolName: claim.toolName,
        argsSha256: hashArgs(claim.args),
        expiresAtMs: nowMs + ttlMs,
        nonce: randomUUID(),
      };
      const segment = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
      return `${segment}.${sign(segment)}`;
    },
    verifyAndConsume(token, claim) {
      const nowMs = Date.now();
      prune(nowMs);
      const [segment, signature, ...extra] = token.split(".");
      if (!segment || !signature || extra.length > 0) fail("Invalid requestState");
      const expected = Buffer.from(sign(segment), "utf8");
      const actual = Buffer.from(signature, "utf8");
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
        fail("Invalid requestState signature");
      }
      const { key, toolName, argsSha256, expiresAtMs, nonce } = decodeRequestState(segment);
      if (
        typeof key !== "string" ||
        typeof toolName !== "string" ||
        typeof argsSha256 !== "string" ||
        typeof nonce !== "string" ||
        typeof expiresAtMs !== "number"
      ) {
        fail("Invalid requestState payload");
      }
      if (nowMs >= expiresAtMs) fail("requestState has expired");
      if (toolName !== claim.toolName) fail("requestState does not match this tool");
      if (argsSha256 !== hashArgs(claim.args)) fail("requestState does not match these arguments");
      if (consumed.has(nonce)) fail("requestState was already used");
      consumed.set(nonce, expiresAtMs);
      return { key };
    },
  };
}

/** Reduce an elicitation response to approve, decline, or cancel. */
export function parseElicitDecision(response: unknown) {
  if (!isPlainObject(response)) {
    throw new ElicitationProtocolError(-32602, "Elicitation response must be an object");
  }
  if (response.action === "cancel") return "cancel";
  if (response.action === "decline") return "decline";
  if (response.action === "accept") {
    const content = response.content;
    return isPlainObject(content) && content.approve === true ? "approve" : "decline";
  }
  throw new ElicitationProtocolError(
    -32602,
    `Unknown elicitation action: ${String(response.action)}`
  );
}

/** Build a 2026-07-28 `InputRequiredResult` carrying one form elicitation request. */
export function buildModernInputRequiredResult(
  key: string,
  prompt: ConfirmationPrompt,
  state: string
) {
  return {
    resultType: "input_required",
    inputRequests: {
      [key]: {
        method: "elicitation/create",
        params: { mode: "form", message: prompt.message, requestedSchema: prompt.requestedSchema },
      },
    },
    requestState: state,
  };
}
