/**
 * Form-mode MCP elicitation for Portless: classifies tool calls that need user
 * confirmation, decides whether a call may proceed, and signs the MRTR
 * `requestState` round-trip token.
 */

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { stripVTControlCharacters } from "node:util";

/** Category of an interactive tool call that can require confirmation. */
export type ElicitationCategory = "destructive" | "network";

/** Decision for a tool call after applying the elicitation policy. */
export type ElicitationGateResult =
  | { kind: "not_required" }
  | { kind: "unsupported_allowed" }
  | { kind: "unsupported_blocked"; category: ElicitationCategory; message: string }
  | {
      kind: "needs_confirmation";
      category: ElicitationCategory;
      message: string;
      requestedSchema: Record<string, unknown>;
    };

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

/** Message text and form schema offered to the user for one gated call. */
export interface ConfirmationPrompt {
  message: string;
  requestedSchema: Record<string, unknown>;
}

/** Claim bound into a signed request state token. */
export interface RequestStateClaim {
  key: string;
  toolName: string;
  args: Record<string, unknown>;
}

/** Result of verifying a signed request state token. */
export interface VerifiedRequestState {
  key: string;
}

/** Issues and consumes single-use, expiring request state tokens. */
export interface RequestStateSigner {
  issue(claim: RequestStateClaim): string;
  verifyAndConsume(token: string, claim: Omit<RequestStateClaim, "key">): VerifiedRequestState;
}

/** Inputs that decide whether a tool call may run without confirmation. */
export interface ElicitationGateInput {
  toolName: string;
  args: Record<string, unknown>;
  argv?: readonly string[];
  categories: ReadonlySet<ElicitationCategory>;
  clientCapabilities: Record<string, unknown>;
  requireElicitation: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function createConfirmationSchema(): Record<string, unknown> {
  return {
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
  };
}

/** Parse an `--elicit` value; undefined keeps the destructive default. */
export function parseElicitCategories(
  value: string | undefined,
  source = "--elicit"
): Set<ElicitationCategory> {
  if (value === undefined) return new Set(DEFAULT_ELICIT_CATEGORIES);
  const tokens = [
    ...new Set(
      value
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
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
      categories.add("destructive");
      categories.add("network");
      continue;
    }
    if (token !== "destructive" && token !== "network") {
      throw new Error(
        `Unknown ${source} category: ${token}. Valid values: ${ELICIT_CATEGORY_VALUES}.`
      );
    }
    categories.add(token);
  }
  return categories;
}

function hasCliFlag(tokens: readonly string[], flags: readonly string[]): boolean {
  for (const token of tokens) {
    if (token === "--") break;
    for (const flag of flags) {
      if (token === flag || token.startsWith(`${flag}=`)) return true;
    }
  }
  return false;
}

function extraArgsTokens(
  args: Record<string, unknown>,
  argv?: readonly string[]
): readonly string[] {
  if (argv) return argv;
  return Array.isArray(args.extraArgs)
    ? args.extraArgs.filter((item): item is string => typeof item === "string")
    : [];
}

/** Return the category of a tool call that needs confirmation, or null when it needs none. */
export function classifyElicitation(
  toolName: string,
  args: Record<string, unknown>,
  argv?: readonly string[]
): ElicitationCategory | null {
  const tokens = extraArgsTokens(args, argv);
  switch (toolName) {
    case "proxy_stop":
    case "alias_remove":
    case "prune":
      return "destructive";
    case "alias_add":
      return args.force === true || hasCliFlag(tokens, ["--force", "-f"]) ? "destructive" : null;
    case "proxy_start":
      return args.lan === true ||
        args.bindAll === true ||
        (typeof args.ip === "string" && args.ip.length > 0) ||
        hasCliFlag(tokens, ["--lan", "--bind-all", "--ip"])
        ? "network"
        : null;
    default:
      return null;
  }
}

/** Return whether client capabilities declare form-mode elicitation. */
export function supportsElicitationForm(clientCapabilities: Record<string, unknown>): boolean {
  const elicitation = clientCapabilities.elicitation;
  if (!isPlainObject(elicitation)) return false;
  if (Object.keys(elicitation).length === 0) return true;
  return isPlainObject(elicitation.form);
}

/** JSON-RPC error data naming the client capability a call required. */
export function missingElicitationCapabilityData(): Record<string, unknown> {
  return { requiredCapabilities: { elicitation: { form: {} } } };
}

function sanitizePromptLabel(raw: string): string {
  const cleaned = Array.from(stripVTControlCharacters(raw), (ch) => {
    const code = ch.charCodeAt(0);
    return code < 32 || code === 127 ? " " : ch;
  })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 64 ? `${cleaned.slice(0, 61)}...` : cleaned;
}

/** Describe a gated call using only non-secret arguments. */
function describeAction(toolName: string, args: Record<string, unknown>): string {
  const rawName = typeof args.name === "string" ? sanitizePromptLabel(args.name) : undefined;
  const name = rawName && rawName.length > 0 ? rawName : undefined;
  const port = typeof args.port === "number" ? args.port : undefined;
  switch (toolName) {
    case "alias_remove":
      return name ? `remove the alias "${name}"` : "remove this alias";
    case "alias_add":
      return name ? `replace the route for "${name}" and stop its app` : "replace this route";
    case "proxy_stop":
      return port !== undefined ? `stop the proxy on port ${port}` : "stop the Portless proxy";
    case "prune":
      return "prune stale Portless routes";
    case "proxy_start":
      return "start the Portless proxy on your network";
    default:
      return "run this Portless action";
  }
}

/** Build the confirmation message and approve-or-not form schema for a gated tool call. */
export function buildConfirmationPrompt(
  toolName: string,
  args: Record<string, unknown>,
  category: ElicitationCategory
): ConfirmationPrompt {
  const action = describeAction(toolName, args);
  const message =
    category === "network"
      ? `Start the Portless proxy so other devices on your local network can reach it? This changes network exposure, not just the route table.`
      : `${action.charAt(0).toUpperCase()}${action.slice(1)}? This changes Portless state.`;
  return { message, requestedSchema: createConfirmationSchema() };
}

/** Build the tool result that refuses a declined, cancelled, or unsupported elicitation. */
export function buildElicitationRefusal(
  decision: "decline" | "cancel" | "unsupported",
  reason: string
): {
  content: { type: "text"; text: string }[];
  structuredContent: { elicitation: { decision: string; reason: string } };
  isError: true;
} {
  return {
    content: [{ type: "text", text: reason }],
    structuredContent: { elicitation: { decision, reason } },
    isError: true,
  };
}

/** Build the tool result for a user decline or cancel decision against a confirmation prompt. */
export function buildElicitationDecisionRefusal(
  decision: "decline" | "cancel",
  promptMessage: string
): ReturnType<typeof buildElicitationRefusal> {
  const reason =
    decision === "decline"
      ? `User declined action: ${promptMessage}`
      : `User cancelled action: ${promptMessage}`;
  return buildElicitationRefusal(decision, reason);
}

/** Decide whether a tool call needs confirmation, may proceed unconfirmed, or is refused. */
export function decideElicitationGate(input: ElicitationGateInput): ElicitationGateResult {
  const category = classifyElicitation(input.toolName, input.args, input.argv);
  if (category === null || !input.categories.has(category)) return { kind: "not_required" };
  if (supportsElicitationForm(input.clientCapabilities)) {
    const prompt = buildConfirmationPrompt(input.toolName, input.args, category);
    return {
      kind: "needs_confirmation",
      category,
      message: prompt.message,
      requestedSchema: prompt.requestedSchema,
    };
  }
  if (input.requireElicitation) {
    return {
      kind: "unsupported_blocked",
      category,
      message: `Refusing to ${describeAction(input.toolName, input.args)} because the MCP client does not support form elicitation and --require-elicitation is enabled.`,
    };
  }
  return { kind: "unsupported_allowed" };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (isPlainObject(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function hashArgs(args: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalJson(args)).digest("hex");
}

/** Create a request state signer with a random per-process HMAC key and a short lifetime. */
export function createRequestStateSigner(ttlMs = 60_000): RequestStateSigner {
  const secret = randomBytes(32);
  const consumed = new Map<string, number>();

  function prune(nowMs: number): void {
    for (const [nonce, expiresAtMs] of consumed) {
      if (nowMs >= expiresAtMs) consumed.delete(nonce);
    }
  }

  function sign(segment: string): string {
    return createHmac("sha256", secret).update(segment).digest("base64url");
  }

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
      const parts = token.split(".");
      if (parts.length !== 2 || parts[0].length === 0 || parts[1].length === 0) {
        throw new ElicitationProtocolError(-32602, "Invalid requestState");
      }
      const expected = Buffer.from(sign(parts[0]), "base64url");
      const actual = Buffer.from(parts[1], "base64url");
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
        throw new ElicitationProtocolError(-32602, "Invalid requestState signature");
      }
      let payload: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
        if (!isPlainObject(parsed)) throw new Error("payload must be an object");
        payload = parsed;
      } catch {
        throw new ElicitationProtocolError(-32602, "Invalid requestState payload");
      }
      const { key, toolName, argsSha256, expiresAtMs, nonce } = payload;
      if (
        typeof key !== "string" ||
        typeof toolName !== "string" ||
        typeof argsSha256 !== "string" ||
        typeof nonce !== "string" ||
        typeof expiresAtMs !== "number"
      ) {
        throw new ElicitationProtocolError(-32602, "Invalid requestState payload");
      }
      if (nowMs >= expiresAtMs) {
        throw new ElicitationProtocolError(-32602, "requestState has expired");
      }
      if (toolName !== claim.toolName) {
        throw new ElicitationProtocolError(-32602, "requestState does not match this tool");
      }
      if (argsSha256 !== hashArgs(claim.args)) {
        throw new ElicitationProtocolError(-32602, "requestState does not match these arguments");
      }
      if (consumed.has(nonce)) {
        throw new ElicitationProtocolError(-32602, "requestState was already used");
      }
      consumed.set(nonce, expiresAtMs);
      return { key };
    },
  };
}

/** Reduce an elicitation response to approve, decline, or cancel. */
export function parseElicitDecision(response: unknown): "approve" | "decline" | "cancel" {
  if (!isPlainObject(response)) {
    throw new ElicitationProtocolError(-32602, "Elicitation response must be an object");
  }
  const action = response.action;
  if (action === "cancel") return "cancel";
  if (action === "decline") return "decline";
  if (action === "accept") {
    return isPlainObject(response.content) && response.content.approve === true
      ? "approve"
      : "decline";
  }
  throw new ElicitationProtocolError(-32602, `Unknown elicitation action: ${String(action)}`);
}

/** Build a 2026-07-28 `InputRequiredResult` carrying one form elicitation request. */
export function buildModernInputRequiredResult(
  key: string,
  prompt: ConfirmationPrompt,
  requestState: string
): Record<string, unknown> {
  return {
    resultType: "input_required",
    inputRequests: {
      [key]: {
        method: "elicitation/create",
        params: {
          mode: "form",
          message: prompt.message,
          requestedSchema: prompt.requestedSchema,
        },
      },
    },
    requestState,
  };
}
