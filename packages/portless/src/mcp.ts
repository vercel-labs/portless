/**
 * Stdio MCP server for portless: a thin translator that runs the portless CLI
 * for each tool call.
 *
 * Intentionally omitted: run, <name> <cmd>, --name, and zero-arg mode
 * (foreground dev servers with no detached form), sharing flags (--tailscale,
 * --tailscale-port, --tailscale-service, --funnel, --ngrok, --ngrok-url,
 * --cloudflare, --netbird, --netbird-password, --netbird-pin,
 * --netbird-groups, and --localtunnel) because shares only apply to long-lived apps,
 * compose (runs Docker Compose, often in the foreground), proxy start --foreground
 * (blocks), trust --device (serves the CA in the foreground), trust, clean,
 * hosts sync, hosts clean, and service (may prompt for sudo or need a TTY),
 * plus mcp and --help (the server itself and human help).
 */

declare const __VERSION__: string;

import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import colors from "./colors.js";
import { isWindows, killTree } from "./cli-utils.js";
import {
  buildElicitationDecisionRefusal,
  buildElicitationRefusal,
  buildModernInputRequiredResult,
  createRequestStateSigner,
  decideElicitationGate,
  DEFAULT_ELICIT_CATEGORIES,
  ELICIT_CATEGORY_VALUES,
  ElicitationProtocolError,
  hasForbiddenInternalFlag,
  missingElicitationCapabilityData,
  parseElicitCategories,
  parseElicitDecision,
  resolveEffectiveStateDir,
  type ConfirmationPrompt,
  type ElicitationCategory,
} from "./mcp-elicitation.js";
import {
  createEventManager,
  ERROR_EVENT_UNSUPPORTED,
  EVENTS_EXTENSION_CAPABILITY,
  EVENTS_EXTENSION_ID,
  EventProtocolError,
} from "./mcp-events.js";
import {
  createTaskManager,
  DEFAULT_TASK_GRACE_MS,
  ERROR_MISSING_CLIENT_CAPABILITY,
  META_RELATED_TASK,
  TASKS_EXTENSION_ID,
  TaskProtocolError,
} from "./mcp-tasks.js";
import { MAX_IDLE_EXIT_SECONDS } from "./proxy-state.js";
import { DEFAULT_WAIT_TIMEOUT_MS, waitForAppReadiness } from "./readiness.js";
import { formatProcessTunnelBinaries, formatProcessTunnelUrlFields } from "./tunnel.js";

const VERSION = typeof __VERSION__ === "string" ? __VERSION__ : "0.0.0";

const MODERN_PROTOCOL_VERSIONS = ["2026-07-28"] as const;
const LEGACY_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const ERROR_UNSUPPORTED_PROTOCOL_VERSION = -32022;
const DISCOVER_CACHE_TTL_MS = 3_600_000;
const TOOLS_CACHE_TTL_MS = 300_000;
const SERVER_INFO = { name: "portless", title: "Portless", version: VERSION };
const DEFAULT_TIMEOUT_MS = 120000;
const PAGE_SIZE = 64;

declare const __PORTLESS_SKILLS__: {
  frontmatter: { name: string; description: string; [key: string]: unknown };
  text: string;
}[];

const SKILLS_EXTENSION = { "io.modelcontextprotocol/skills": { directoryRead: true } };
const MODERN_EXTENSIONS = {
  ...SKILLS_EXTENSION,
  [TASKS_EXTENSION_ID]: {},
  [EVENTS_EXTENSION_ID]: EVENTS_EXTENSION_CAPABILITY,
};
const LEGACY_TASKS_CAPABILITY = {
  list: {},
  cancel: {},
  requests: { tools: { call: {} } },
};
const MAX_TASK_GRACE_MS = 60_000;
const PROGRESS_INTERVAL_MS = 500;
const DEFAULT_ELICITATION_TIMEOUT_MS = 60_000;
const MAX_QUEUED_CANCELLATIONS = 256;
const SHUTDOWN_DRAIN_TIMEOUT_MS = 2_000;

/** Tools handled in-process instead of spawning the CLI. */
export const IN_PROCESS_TOOLS = new Set(["tools_profiles", "wait_ready"]);

/** Tools that support MCP Task execution in 2026-07-28 and 2025-11-25. */
export const TASK_ELIGIBLE_TOOLS = new Set(["wait_ready", "proxy_start", "doctor", "prune"]);
function buildSkillCatalog() {
  return __PORTLESS_SKILLS__.map(({ frontmatter, text }) => {
    const directory = `skill://${frontmatter.name}`;
    const uri = `${directory}/SKILL.md`;
    const size = Buffer.byteLength(text);
    const digest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
    const resource = { uri, mimeType: "text/markdown", size };
    return {
      directory,
      manifest: { uri, frontmatter, resources: [{ uri, size, digest }] },
      resource: { ...resource, name: frontmatter.name, description: frontmatter.description },
      child: { ...resource, name: "SKILL.md" },
      contents: [{ uri, mimeType: resource.mimeType, text }],
    };
  });
}

const SHARED_PROPERTIES: Record<string, unknown> = {
  cwd: {
    type: "string",
    description:
      "Working directory for the command (decides the app name and worktree prefix). Defaults to the server's working directory.",
  },
  extraArgs: {
    type: "array",
    items: { type: "string" },
    description: "Arguments appended verbatim after the typed arguments.",
  },
  timeoutMs: {
    type: "integer",
    minimum: 1,
    maximum: 2147483647,
    default: DEFAULT_TIMEOUT_MS,
    description: "Timeout in milliseconds.",
  },
};

const SHARED_FIELDS = Object.keys(SHARED_PROPERTIES);

/** Join names into a sentence list, such as "a, b, and c". */
function formatEnglishList(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

const LIST_SHARING_FIELDS = [
  "tailscaleUrl",
  "tailscaleFunnel",
  "tailscaleService",
  ...formatProcessTunnelUrlFields(),
];

export class McpError extends Error {
  constructor(
    public code: number,
    message: string
  ) {
    super(message);
    this.name = "McpError";
  }
}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: false;
  };
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

function tool(
  name: string,
  title: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
  annotations: ToolDef["annotations"],
  inProcess = false
): ToolDef {
  const inputSchema: ToolDef["inputSchema"] = {
    type: "object",
    properties: inProcess ? { ...properties } : { ...properties, ...SHARED_PROPERTIES },
    additionalProperties: false,
  };
  if (required.length > 0) inputSchema.required = required;
  return {
    name,
    title,
    description,
    inputSchema,
    annotations,
  };
}

const NAME_PROPERTY = { type: "string", description: "App or alias name." };
const PORT_PROPERTY = {
  type: "integer",
  minimum: 1,
  maximum: 65535,
  description: "Port number.",
};
const TLD_PROPERTY = {
  type: "array",
  items: { type: "string" },
  minItems: 1,
  description: "One or more TLDs to serve. Invalid TLDs are usage errors (CLI exit code 2).",
};
const ALIAS_TLD_PROPERTY = {
  ...TLD_PROPERTY,
  description: "TLDs must already be configured; omit for all configured TLDs.",
};

/** Every tool, in tools/list order. */
export const TOOLS: ToolDef[] = [
  tool(
    "list",
    "List routes",
    `List active routes with their URLs, ports, bindHost (when bound to a non-default loopback address), PIDs, uptime, and upstream settings. Sharing fields appear per route when set: ${formatEnglishList(LIST_SHARING_FIELDS)}. Route origin (cwd, worktreeRoot, branch) and a missing-directory state (state: "live-missing-dir" in JSON, a warning line in text) appear per route when set.`,
    {
      json: { type: "boolean", description: "Return routes as JSON, including upstream settings." },
    },
    [],
    {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }
  ),
  tool(
    "get",
    "Get app URL",
    'Print the URL for an app name using PORTLESS_PREFIX, worktree config, and git worktree detection. In each project directory, config is read from portless.json, then .config/portless.json, then the package.json portless key. Worktree options come from the current directory and workspace root defaults, not the named app; use cwd to select a package. Invalid config fails instead of returning a guessed URL. The hostname layout uses a template, flat name, matching base suffix, or default prefix, in that order. Template and flat labels over 63 characters are shortened with a stable hash. In a linked worktree, worktree.prefix "directory" uses the worktree directory name as the label. The app does not need to be running, unless running is true, which requires an active route and fails with an error and no stdout when nothing serves the resolved hostname. Under running, a live route whose recorded directory is gone still counts as active, so check state in the JSON result when the checkout matters. Unreadable or corrupt routes, an untrusted state directory, or an invalid config or hostname fail with the read error (CLI exit 3) instead of reporting a miss. With json, an active route also reports the port and the recorded cwd, worktreeRoot, and branch, plus state "live-missing-dir" when that directory is missing.',
    {
      name: NAME_PROPERTY,
      noWorktree: {
        type: "boolean",
        description:
          "Skip config loading and worktree naming, including PORTLESS_PREFIX and git worktree detection, so the URL has no worktree label.",
      },
      running: {
        type: "boolean",
        description:
          "Require an active route; fail with no stdout when nothing serves the resolved hostname (CLI exit 1). A live route whose recorded directory is gone still counts as active (check state in the JSON result when that matters). Unreadable or corrupt routes or an untrusted state directory fail with the read error (CLI exit 3) instead of reporting a miss.",
      },
      json: {
        type: "boolean",
        description:
          "Return the name, hostname, and URL as JSON, including the port and recorded origin (cwd, worktreeRoot, branch, and state when the directory is missing) when the route is active.",
      },
    },
    ["name"],
    {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }
  ),
  tool(
    "env",
    "Get sibling env",
    "Print environment variables for sibling processes such as test runners or scripts outside portless run. Includes NODE_EXTRA_CA_CERTS, PORTLESS_LAN when LAN mode is active, and optional PORTLESS_URL or VAR=name service URLs. URLs use worktree naming; --no-worktree skips it and --json returns JSON. With HTTPS and an existing NODE_EXTRA_CA_CERTS, this may write a cached merged CA bundle.",
    {
      targets: {
        type: "array",
        items: { type: "string" },
        description:
          'Optional service name or VAR=name mappings to resolve as URLs (for example ["myapp"] or ["API_URL=api", "WEB_URL=web"]).',
      },
      noWorktree: {
        type: "boolean",
        description:
          "Skip config loading and worktree naming, including PORTLESS_PREFIX and git worktree detection.",
      },
      json: {
        type: "boolean",
        description: "Return environment variables as JSON instead of shell export lines.",
      },
    },
    [],
    {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }
  ),
  tool(
    "alias_add",
    "Add alias",
    "Register a static route for a service portless does not run, such as a database. The optional upstream accepts https, https://<host>[:<port>], or http://<host>[:<port>]. The alias's positional port always dials loopback; an upstream authority overrides Host and supplies HTTPS SNI for DNS hostnames only, without the port. IP addresses are not sent as SNI. Upstream TLS supports HTTP/1.1 only and disables certificate verification, so it does not authenticate backend identity, including through an SSH tunnel, and does not change client-facing proxy TLS. Restart the proxy daemon after upgrading. Registers it for every configured TLD unless tld selects specific ones. A state directory that another user owns or can write to is refused.",
    {
      name: NAME_PROPERTY,
      port: PORT_PROPERTY,
      upstream: {
        type: "string",
        description:
          'Use "https" for loopback TLS without changing Host, "https://<host>[:<port>]" for TLS with Host override and SNI set to a DNS hostname without its port (IP addresses are not sent as SNI), or "http://<host>[:<port>]" for cleartext with Host override. Host uses the full supplied authority, including its optional port. The authority accepts only a hostname or IP address with an optional port, without credentials, path, query, fragment, or whitespace.',
      },
      tld: ALIAS_TLD_PROPERTY,
      force: {
        type: "boolean",
        description:
          "Take over a route owned by a running app and stop that app, whose routes on other TLDs can also disappear. An existing alias is replaced without force.",
      },
    },
    ["name", "port"],
    {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    }
  ),
  tool(
    "alias_remove",
    "Remove alias",
    "Remove a static route registered with alias add. Removes only routes with PID 0, including detached Compose routes; process-owned routes are preserved. Removes it from every configured TLD and from TLDs the proxy no longer serves, taking the last label of such a hostname as its TLD, unless tld selects specific ones.",
    {
      name: NAME_PROPERTY,
      tld: { ...TLD_PROPERTY, description: "Only these TLDs, configured or not; omit for all." },
    },
    ["name"],
    {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    }
  ),
  tool(
    "wait_ready",
    "Wait for app readiness",
    "Wait until a named Portless app is listening, or until an optional HTTP health path responds through the Portless proxy. Evaluates an explicit readiness state machine (waiting_for_route, waiting_for_listener, waiting_for_proxy, waiting_for_http, listening, ready), wakes on route table updates, and reports the last observed state on timeout without stopping or modifying the app. A --lazy route that has not started gets one request through the proxy so its command starts.",
    {
      name: NAME_PROPERTY,
      noWorktree: {
        type: "boolean",
        description:
          "Skip config loading and worktree naming, including PORTLESS_PREFIX and git worktree detection.",
      },
      path: {
        type: "string",
        description:
          'Optional HTTP path to probe through the Portless proxy (must start with "/", for example "/health"). Omit to wait for an active route and listening TCP port.',
      },
      expectedStatus: {
        type: "integer",
        minimum: 100,
        maximum: 599,
        description:
          "Expected HTTP status code when path is set. Defaults to any 2xx or 3xx response.",
      },
      cwd: SHARED_PROPERTIES.cwd,
      timeoutMs: {
        type: "integer",
        minimum: 1,
        maximum: 2147483647,
        default: DEFAULT_WAIT_TIMEOUT_MS,
        description: "Maximum time to wait in milliseconds.",
      },
    },
    ["name"],
    {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    true
  ),
  tool(
    "tools_profiles",
    "Show tool profiles",
    "Show the active tool profiles and other profiles you can enable.",
    {},
    [],
    {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    true
  ),
  tool(
    "proxy_start",
    "Start proxy",
    "Start the shared portless proxy as a background daemon. Without port, HTTPS uses 443 which may need sudo; MCP cannot answer a sudo prompt, so pass unprivileged for a port below 1024 without sudo, or port (for example 1355). HTTPS may show an OS dialog to trust the local CA; pass skipTrust to skip it. Pass idleExit to stop the proxy when no apps remain, and idleExitAfter to set the wait in seconds. Newly generated local CAs carry critical X.509 Name Constraints that limit certificates to localhost, local, and configured TLDs in browsers and TLS clients that enforce trust-anchor constraints. Portless replaces a constrained CA when you add a TLD it does not cover. The proxy connects to IPv4 and IPv6 loopback in parallel and uses the first successful connection. A backend listening on both families may accept an extra connection that closes without an HTTP request. Connection failures in the proxy log include each loopback address and error code. A state directory that another user owns or can write to is refused.",
    {
      port: PORT_PROPERTY,
      noTls: { type: "boolean", description: "Serve plain HTTP instead of HTTPS." },
      lan: {
        type: "boolean",
        description:
          "Expose the proxy on the local network and announce .local names over mDNS. Serves any tld values alongside .local.",
      },
      tld: TLD_PROPERTY,
      wildcard: {
        type: "boolean",
        description:
          "Allow unregistered subdomains to fall back to their parent route. Local only in LAN mode because mDNS does not resolve wildcard subdomains.",
      },
      unprivileged: {
        type: "boolean",
        description:
          "Take a port below 1024 without sudo. Binds loopback when permitted, falling back to the wildcard address with loopback-only peers only when loopback requires root (such as macOS below 1024). Serves plain HTTP on port 80 unless HTTPS is requested, and turns off hosts sync.",
      },
      bindAll: {
        type: "boolean",
        description:
          "Listen on all network interfaces (0.0.0.0 and ::) and accept non-loopback peers without LAN mode or mDNS. Every route becomes reachable by any machine that can reach this host.",
      },
      idleExit: {
        type: "boolean",
        description:
          "Set true to stop the proxy after its last app exits, using idleExitAfter, a remembered wait, or 5 seconds by default. Remembered for auto-start; set PORTLESS_IDLE_EXIT=0 to turn it off.",
      },
      idleExitAfter: {
        type: "integer",
        minimum: 1,
        maximum: MAX_IDLE_EXIT_SECONDS,
        description:
          "Seconds to wait with no apps before an idle exit. Requires idleExit or a remembered idle exit.",
      },
      https: {
        type: "boolean",
        description:
          "Serve HTTPS even with unprivileged or PORTLESS_HTTPS=0. Do not combine with noTls.",
      },
      noHttpRedirect: {
        type: "boolean",
        description:
          "Disable the companion HTTP-to-HTTPS redirect listener. Do not combine with redirectPort.",
      },
      redirectPort: {
        ...PORT_PROPERTY,
        description:
          "Port for the companion HTTP-to-HTTPS redirect listener instead of 80. Do not combine with noHttpRedirect.",
      },
      skipTrust: {
        type: "boolean",
        description: "Do not add the local CA to the system trust store.",
      },
      cert: { type: "string", description: "Custom TLS certificate path; requires key." },
      key: { type: "string", description: "Custom TLS private key path; requires cert." },
      ip: { type: "string", description: "LAN IP to pin; use with lan." },
    },
    [],
    {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    }
  ),
  tool(
    "proxy_stop",
    "Stop proxy",
    "Stop the shared portless proxy. Pass port when the proxy runs on a non-default port. A recorded process that cannot be verified as the proxy is reported and left running, never signaled. A state directory that another user owns or can write to is refused.",
    { port: PORT_PROPERTY },
    [],
    {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    }
  ),
  tool(
    "proxy_status",
    "Proxy status",
    "Report whether the shared portless proxy is running, its pid, port, intendedPort, TLS mode, TLDs, LAN mode, unprivileged mode, bind-all mode, bind mode (loopback or wildcard), idle exit delay in seconds, HTTP redirect port, state directory, and any port occupant: a non-portless process, or another portless proxy from a different state directory. Read-only; exits 0 whether running or stopped.",
    {
      json: {
        type: "boolean",
        description: "Return one line of JSON with every field always present.",
      },
    },
    [],
    {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }
  ),
  tool(
    "doctor",
    "Run doctor",
    "Check local portless health, including the proxy, certificates, and routes.",
    {
      json: { type: "boolean", description: "Return the report as JSON." },
      lan: {
        type: "boolean",
        description: "Check LAN mode prerequisites even if the proxy is not in LAN mode.",
      },
      ip: { type: "string", description: "Same as lan; must be a valid IP address." },
    },
    [],
    {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }
  ),
  tool(
    "prune",
    "Prune servers",
    `Remove stale routes and shares, and stop matching recorded process groups. App ports in stale Tailscale Serve or Funnel records stay reserved after the server stops: automatic assignment skips them, and fixed-port registration refuses them even with --force. Prune stale shares before reusing their ports. A group keeps its route and shares while any member is still running, even after it closes its port, and the surviving member is recorded for a retry. A group that cannot be verified is reported and kept, never signaled. A port holder that cannot be proven part of the recorded group is reported and kept, never killed. Live routes whose recorded directory no longer exists are reported and kept, never signaled. A stale Tailscale share whose unshare fails is kept, so a later prune retries it. Stop recorded ${formatProcessTunnelBinaries()} tunnels only when their executable names match, including on Windows. Windows process groups and unrelated port holders are not killed. Refuses a state directory that another user owns or can write to, and signals nothing.`,
    {
      force: {
        type: "boolean",
        description: "Send SIGKILL instead of SIGTERM.",
      },
    },
    [],
    {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    }
  ),
  tool("version", "Print version", "Print the portless version.", {}, [], {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  }),
];

/** Profile name -> description and tool names. `all` has tools: "all". Aliases are not keys here. */
export const PROFILES: Record<string, { description: string; tools: string[] | "all" }> = {
  core: {
    description: "Everyday route lookup, readiness waits, and static aliases.",
    tools: ["list", "get", "wait_ready", "env", "alias_add", "alias_remove", "tools_profiles"],
  },
  proxy: {
    description: "Start, stop, and inspect the shared portless proxy.",
    tools: ["proxy_start", "proxy_stop", "proxy_status"],
  },
  diagnostics: {
    description: "Health checks, cleanup, and version information.",
    tools: ["doctor", "prune", "version"],
  },
  all: {
    description: "Every available tool.",
    tools: "all",
  },
};

const PROFILE_ALIASES: Record<string, string> = { default: "core", full: "all" };

const VALID_PROFILES = "core, proxy, diagnostics, all (aliases: default = core, full = all)";

/** Parse a --tools value into canonical profile names (aliases resolved). */
export function parseToolsFlag(value: string): string[] {
  const requested = value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (requested.length === 0) {
    throw new Error(`No tools profiles given. Valid profiles: ${VALID_PROFILES}.`);
  }
  const resolved: string[] = [];
  const unknown: string[] = [];
  for (const name of requested) {
    const canonical = PROFILE_ALIASES[name] ?? name;
    if (!(canonical in PROFILES)) {
      unknown.push(name);
      continue;
    }
    if (!resolved.includes(canonical)) resolved.push(canonical);
  }
  if (unknown.length > 0) {
    throw new Error(
      `Unknown tools profile: ${unknown.join(", ")}. Valid profiles: ${VALID_PROFILES}.`
    );
  }
  return resolved;
}

/** Parse a non-negative integer task grace window in milliseconds. */
export function parseTaskGraceMs(value: string, source = "--task-grace-ms"): number {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${source} must be an integer between 0 and ${MAX_TASK_GRACE_MS}.`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_TASK_GRACE_MS) {
    throw new Error(`${source} must be an integer between 0 and ${MAX_TASK_GRACE_MS}.`);
  }
  return parsed;
}

function fail(message: string): never {
  throw new McpError(-32602, message);
}

function readString(
  args: Record<string, unknown>,
  key: string,
  required: boolean
): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    if (required) fail(`${key} is required`);
    return undefined;
  }
  if (typeof value !== "string") fail(`${key} must be a string`);
  return value;
}

function readRequiredName(args: Record<string, unknown>, key: string): string {
  const value = readString(args, key, true);
  if (value === undefined || value.length === 0) fail(`${key} must not be empty`);
  if (value.startsWith("-")) fail(`${key} must not start with "-"`);
  return value;
}

function readBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") fail(`${key} must be a boolean`);
  return value;
}

function readPort(
  args: Record<string, unknown>,
  key: string,
  required: boolean
): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    if (required) fail(`${key} is required`);
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    fail(`${key} must be an integer between 1 and 65535`);
  }
  return value;
}

function readStringArray(
  args: Record<string, unknown>,
  key: "extraArgs" | "tld" | "targets"
): string[] {
  const value = args[key];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || (key === "tld" && value.length === 0)) {
    fail(key === "tld" ? "tld must not be empty" : `${key} must be an array`);
  }
  return value.map((item, index) => {
    if (typeof item !== "string") fail(`${key}[${index}] must be a string`);
    return item;
  });
}

function validateShared(args: Record<string, unknown>): string[] {
  const cwd = readString(args, "cwd", false);
  if (cwd !== undefined && cwd.length === 0) fail("cwd must not be empty");
  const extraArgs = readStringArray(args, "extraArgs");
  const timeout = args.timeoutMs;
  if (timeout !== undefined && timeout !== null) {
    if (
      typeof timeout !== "number" ||
      !Number.isInteger(timeout) ||
      timeout < 1 ||
      timeout > 2147483647
    ) {
      fail("timeoutMs must be a positive integer up to 2147483647");
    }
  }
  return extraArgs;
}

/** Build the CLI argv (without node/script path, without cwd/timeoutMs) for a child-run tool. */
export function buildArgv(toolName: string, args: Record<string, unknown>): string[] {
  const extraArgs = validateShared(args);
  const forbiddenFlag = hasForbiddenInternalFlag(extraArgs);
  if (forbiddenFlag) {
    fail(`extraArgs must not include internal CLI flag ${forbiddenFlag}`);
  }
  const argv: string[] = [];

  switch (toolName) {
    case "list":
      argv.push("list");
      if (readBoolean(args, "json") === true) argv.push("--json");
      break;
    case "get": {
      const name = readRequiredName(args, "name");
      argv.push("get", name);
      if (readBoolean(args, "noWorktree") === true) argv.push("--no-worktree");
      if (readBoolean(args, "running") === true) argv.push("--running");
      if (readBoolean(args, "json") === true) argv.push("--json");
      break;
    }
    case "env":
      argv.push("env");
      for (const target of readStringArray(args, "targets")) {
        if (target.length === 0) fail("targets must not contain an empty string");
        if (target.startsWith("-")) fail('targets must not start with "-"');
        argv.push(target);
      }
      if (readBoolean(args, "noWorktree") === true) argv.push("--no-worktree");
      if (readBoolean(args, "json") === true) argv.push("--json");
      break;
    case "alias_add": {
      const name = readRequiredName(args, "name");
      const port = readPort(args, "port", true);
      if (args.upstream === null) fail("upstream must be a string");
      const upstream = readString(args, "upstream", false);
      argv.push("alias", name, String(port));
      if (upstream !== undefined) argv.push("--upstream", upstream);
      for (const tld of readStringArray(args, "tld")) argv.push("--tld", tld);
      if (readBoolean(args, "force") === true) argv.push("--force");
      break;
    }
    case "alias_remove": {
      const name = readRequiredName(args, "name");
      argv.push("alias", "--remove", name);
      for (const tld of readStringArray(args, "tld")) argv.push("--tld", tld);
      break;
    }
    case "tools_profiles":
      break;
    case "proxy_start": {
      const port = readPort(args, "port", false);
      if (extraArgs.includes("--foreground")) {
        fail(
          "extraArgs must not include --foreground because the foreground proxy would block the call"
        );
      }
      const bindAll = readBoolean(args, "bindAll") === true;
      const noHttpRedirect = readBoolean(args, "noHttpRedirect") === true;
      const redirectPort = readPort(args, "redirectPort", false);
      if (noHttpRedirect && redirectPort !== undefined) {
        fail("noHttpRedirect and redirectPort cannot be used together");
      }
      argv.push("proxy", "start");
      if (port !== undefined) argv.push("-p", String(port));
      if (readBoolean(args, "noTls") === true) argv.push("--no-tls");
      if (readBoolean(args, "lan") === true) argv.push("--lan");
      for (const tld of readStringArray(args, "tld")) argv.push("--tld", tld);
      if (readBoolean(args, "wildcard") === true) argv.push("--wildcard");
      if (readBoolean(args, "unprivileged") === true) argv.push("--unprivileged");
      if (bindAll) argv.push("--bind-all");
      if (readBoolean(args, "idleExit") === true) argv.push("--idle-exit");
      if (args.idleExitAfter !== undefined && args.idleExitAfter !== null) {
        const idleExitAfter = args.idleExitAfter;
        if (
          typeof idleExitAfter !== "number" ||
          !Number.isSafeInteger(idleExitAfter) ||
          idleExitAfter < 1 ||
          idleExitAfter > MAX_IDLE_EXIT_SECONDS
        ) {
          fail(`idleExitAfter must be an integer from 1 to ${MAX_IDLE_EXIT_SECONDS}`);
        }
        argv.push("--idle-exit-after", String(idleExitAfter));
      }
      if (readBoolean(args, "https") === true) argv.push("--https");
      if (noHttpRedirect) argv.push("--no-http-redirect");
      if (redirectPort !== undefined) argv.push("--redirect-port", String(redirectPort));
      if (readBoolean(args, "skipTrust") === true) argv.push("--skip-trust");
      for (const flag of ["cert", "key", "ip"] as const) {
        const value = readString(args, flag, false);
        if (value !== undefined) argv.push(`--${flag}`, value);
      }
      break;
    }
    case "proxy_stop": {
      if (
        extraArgs.some(
          (token) =>
            token === "--port" ||
            token === "-p" ||
            token.startsWith("--port=") ||
            token.startsWith("-p=")
        )
      ) {
        fail("extraArgs must not include --port or -p; pass the port argument instead");
      }
      const port = readPort(args, "port", false);
      argv.push("proxy", "stop");
      if (port !== undefined) argv.push("-p", String(port));
      break;
    }
    case "proxy_status": {
      argv.push("proxy", "status");
      if (readBoolean(args, "json") === true) argv.push("--json");
      break;
    }
    case "doctor": {
      argv.push("doctor");
      if (readBoolean(args, "json") === true) argv.push("--json");
      if (readBoolean(args, "lan") === true) argv.push("--lan");
      const ip = readString(args, "ip", false);
      if (ip !== undefined) argv.push("--ip", ip);
      break;
    }
    case "prune":
      argv.push("prune");
      if (readBoolean(args, "force") === true) argv.push("--force");
      break;
    case "version":
      argv.push("--version");
      break;
    default:
      fail(`Unknown tool: ${toolName}`);
  }

  argv.push(...extraArgs);
  return argv;
}

export function toToolResult(run: { exitCode: number | null; stdout: string; stderr: string }): {
  content: { type: "text"; text: string }[];
  structuredContent: { exitCode: number | null; stdout: string; stderr: string };
  isError: boolean;
} {
  const stdout = run.stdout.trim();
  const stderr = run.stderr.trim();
  let text = stdout;
  if (stderr.length > 0)
    text = text.length > 0 ? `${text}\n\nstderr:\n${stderr}` : `stderr:\n${stderr}`;
  if (text.length === 0) text = "(no output)";
  return {
    content: [{ type: "text", text }],
    structuredContent: { exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr },
    isError: run.exitCode !== 0,
  };
}

function readOptionalIntInRange(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max: number
): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    fail(`${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseWaitReadyArgs(args: Record<string, unknown>): {
  name: string;
  noWorktree: boolean;
  path?: string;
  expectedStatus?: number;
  cwd?: string;
  timeoutMs: number;
} {
  const name = readRequiredName(args, "name");
  const noWorktree = readBoolean(args, "noWorktree") === true;
  const probePath = readString(args, "path", false);
  if (probePath !== undefined) {
    if (!probePath.startsWith("/") || /[\s\r\n\0]/.test(probePath)) {
      fail('path must start with "/" and contain no whitespace');
    }
  }
  const expectedStatus = readOptionalIntInRange(args, "expectedStatus", 100, 599);
  if (expectedStatus !== undefined && probePath === undefined) {
    fail("expectedStatus requires path");
  }
  const cwd = readString(args, "cwd", false);
  if (cwd !== undefined && cwd.length === 0) fail("cwd must not be empty");
  const timeoutMs =
    readOptionalIntInRange(args, "timeoutMs", 1, 2147483647) ?? DEFAULT_WAIT_TIMEOUT_MS;
  return { name, noWorktree, path: probePath, expectedStatus, cwd, timeoutMs };
}

function runChild(
  argv: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<
  | { exitCode: number | null; stdout: string; stderr: string }
  | { spawnError: string }
  | { cancelled: true }
> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ cancelled: true });
      return;
    }

    const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1" };
    if (process.env.PORTLESS_STATE_DIR) {
      env.PORTLESS_STATE_DIR = resolveEffectiveStateDir(cwd);
    }
    delete env.FORCE_COLOR;
    delete env.PORTLESS;

    const child = spawn(process.execPath, [process.argv[1], ...argv], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: !isWindows,
      windowsHide: true,
    });

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    let timedOut = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      killTree(child, "SIGKILL");
      resolve({ cancelled: true });
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, "SIGKILL");
      finish(null);
    }, timeoutMs);

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = stripVTControlCharacters(Buffer.concat(out).toString("utf8"));
      let stderr = stripVTControlCharacters(Buffer.concat(err).toString("utf8"));
      if (timedOut) {
        const note = `portless command timed out after ${timeoutMs}ms`;
        stderr = stderr.trim().length > 0 ? `${stderr.trimEnd()}\n${note}` : note;
      }
      resolve({ exitCode: timedOut ? null : code, stdout, stderr });
    };

    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ spawnError: error.message });
    });
    child.on("close", finish);
  });
}

function toolErrorResult(message: string): {
  content: { type: "text"; text: string }[];
  isError: true;
} {
  return { content: [{ type: "text", text: message }], isError: true };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorResponse(
  id: unknown,
  code: number,
  message: string,
  data?: unknown
): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

function resultResponse(id: unknown, result: Record<string, unknown>): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

type RequestEra =
  | { kind: "modern"; version: string; clientCapabilities: Record<string, unknown> }
  | { kind: "legacy"; clientCapabilities: Record<string, unknown> }
  | { kind: "error"; response: Record<string, unknown> };

type ValidRequestEra = Exclude<RequestEra, { kind: "error" }>;

function isModernMessage(message: Record<string, unknown>): boolean {
  if (message.method === "server/discover") return true;
  const params = message.params;
  if (!isObject(params)) return false;
  const meta = params._meta;
  if (!isObject(meta)) return false;
  return (
    Object.prototype.hasOwnProperty.call(meta, META_PROTOCOL_VERSION) ||
    Object.prototype.hasOwnProperty.call(meta, META_CLIENT_CAPABILITIES)
  );
}

function isRequestId(value: unknown): value is string | number {
  return typeof value === "string" || (typeof value === "number" && Number.isInteger(value));
}

function requestIdKey(id: string | number): string {
  return `${typeof id}:${String(id)}`;
}

function resolveRequestEra(
  message: Record<string, unknown>,
  _method: string,
  id: unknown,
  params: unknown,
  legacyClientCapabilities: Record<string, unknown>
): RequestEra {
  if (params !== undefined && !isObject(params)) {
    return { kind: "error", response: errorResponse(id, -32602, "params must be an object") };
  }
  const meta = params?._meta;
  if (meta !== undefined && !isObject(meta)) {
    return { kind: "error", response: errorResponse(id, -32602, "_meta must be an object") };
  }
  if (isModernMessage(message)) {
    if (message.jsonrpc !== "2.0") {
      return {
        kind: "error",
        response: errorResponse(null, -32600, 'Invalid Request: jsonrpc must be "2.0"'),
      };
    }
    if (!isRequestId(id)) {
      return {
        kind: "error",
        response: errorResponse(null, -32600, "Invalid Request: id must be a string or integer"),
      };
    }
    const requested = meta?.[META_PROTOCOL_VERSION];
    if (typeof requested !== "string" || requested.length === 0) {
      return {
        kind: "error",
        response: errorResponse(
          id,
          -32602,
          "Missing or invalid _meta['io.modelcontextprotocol/protocolVersion']"
        ),
      };
    }
    if (!isObject(meta?.[META_CLIENT_CAPABILITIES])) {
      return {
        kind: "error",
        response: errorResponse(
          id,
          -32602,
          "Missing or invalid _meta['io.modelcontextprotocol/clientCapabilities']"
        ),
      };
    }
    const clientInfo = meta?.[META_CLIENT_INFO];
    if (
      clientInfo !== undefined &&
      (!isObject(clientInfo) ||
        typeof clientInfo.name !== "string" ||
        typeof clientInfo.version !== "string")
    ) {
      return {
        kind: "error",
        response: errorResponse(id, -32602, "Invalid _meta['io.modelcontextprotocol/clientInfo']"),
      };
    }
    if (!(MODERN_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
      return {
        kind: "error",
        response: errorResponse(
          id,
          ERROR_UNSUPPORTED_PROTOCOL_VERSION,
          "Unsupported protocol version",
          {
            supported: [...MODERN_PROTOCOL_VERSIONS],
            requested,
          }
        ),
      };
    }
    return {
      kind: "modern",
      version: requested,
      clientCapabilities: meta[META_CLIENT_CAPABILITIES] as Record<string, unknown>,
    };
  }
  return { kind: "legacy", clientCapabilities: legacyClientCapabilities };
}

function clientSupportsModernTasks(era: ValidRequestEra): boolean {
  if (era.kind !== "modern") return false;
  const extensions = era.clientCapabilities.extensions;
  return isObject(extensions) && isObject(extensions[TASKS_EXTENSION_ID]);
}

function missingTasksCapabilityError(id: unknown): Record<string, unknown> {
  return errorResponse(id, ERROR_MISSING_CLIENT_CAPABILITY, "Missing required client capability", {
    requiredCapabilities: {
      extensions: {
        [TASKS_EXTENSION_ID]: {},
      },
    },
  });
}

function readProgressToken(
  params: Record<string, unknown> | undefined
): string | number | undefined {
  if (!params || !isObject(params._meta)) return undefined;
  const token = params._meta.progressToken;
  return isRequestId(token) ? token : undefined;
}

function formatResult(
  era: ValidRequestEra,
  payload: Record<string, unknown>
): Record<string, unknown> {
  if (era.kind !== "modern") return payload;
  const existingMeta = isObject(payload._meta) ? payload._meta : {};
  return {
    resultType: "complete",
    ...payload,
    _meta: { ...existingMeta, [META_SERVER_INFO]: SERVER_INFO },
  };
}

function buildInstructions(profiles: string[], enabled: Set<string>): string {
  const lookup: string[] = [];
  if (enabled.has("get")) lookup.push("the get tool to find an app's URL");
  if (enabled.has("list")) lookup.push("the list tool to see active routes");
  if (enabled.has("wait_ready")) lookup.push("the wait_ready tool to wait for an app to be ready");
  return [
    `Portless MCP server. Active profiles: ${profiles.join(", ")}.`,
    lookup.length > 0 ? `Use ${lookup.join(", ")}.` : "",
    "Read the bundled portless and oauth skills for setup guidance.",
    "Start dev servers with `portless run <cmd>` in a shell; value flags accept `--flag <value>` or `--flag=<value>`. MCP does not run them.",
    enabled.has("tools_profiles") ? "Call the tools_profiles tool to see other tool profiles." : "",
  ]
    .filter((part) => part.length > 0)
    .join(" ");
}

/** Options for configuring an MCP server instance. */
export interface CreateServerOptions {
  taskGraceMs?: number;
  elicitCategories?: ReadonlySet<ElicitationCategory>;
  requireElicitation?: boolean;
  elicitationTimeoutMs?: number;
  emit?: (message: Record<string, unknown>) => void;
}

/** A server for the given canonical profile names. */
export function createServer(
  profiles: string[],
  options: CreateServerOptions = {}
): {
  handleLine(line: string): Promise<string | null>;
  close(): void;
  readonly shutdown: boolean;
} {
  const skills = buildSkillCatalog();
  const emit = options.emit ?? (() => {});
  const taskGraceMs = options.taskGraceMs ?? DEFAULT_TASK_GRACE_MS;
  const elicitCategories = options.elicitCategories ?? new Set(DEFAULT_ELICIT_CATEGORIES);
  const requireElicitation = options.requireElicitation === true;
  const elicitationTimeoutMs = options.elicitationTimeoutMs ?? DEFAULT_ELICITATION_TIMEOUT_MS;
  const requestStateSigner = createRequestStateSigner(elicitationTimeoutMs);
  const tasks = createTaskManager({ emit });
  const events = createEventManager({ emit });
  const inFlight = new Map<string, AbortController>();
  const cancelledQueued = new Set<string>();
  const pendingClientRequests = new Map<
    string,
    {
      resolve: (message: Record<string, unknown>) => void;
      cancel: () => void;
      reject: (error: Error) => void;
    }
  >();
  let nextServerRequestId = 0;
  let legacyClientCapabilities: Record<string, unknown> = {};
  let legacyProtocolVersion: string = LEGACY_PROTOCOL_VERSIONS[0];
  let shutdown = false;

  async function requestLegacyElicitation(
    prompt: ConfirmationPrompt,
    context: { taskId?: string; signal?: AbortSignal } = {}
  ): Promise<"approve" | "decline" | "cancel" | "aborted"> {
    if (context.signal?.aborted) return "aborted";
    const srvId = `srv-${++nextServerRequestId}`;
    const key = requestIdKey(srvId);
    if (context.taskId) {
      tasks.setLegacyInputRequired(context.taskId, true, prompt.message);
    }
    try {
      const response = await new Promise<
        Record<string, unknown> | "timeout" | "cancelled" | "aborted"
      >((resolve) => {
        let settled = false;
        const finish = (value: Record<string, unknown> | "timeout" | "cancelled" | "aborted") => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          pendingClientRequests.delete(key);
          context.signal?.removeEventListener("abort", onAbort);
          resolve(value);
        };
        const onAbort = () => finish("aborted");
        context.signal?.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(() => finish("timeout"), elicitationTimeoutMs);
        timer.unref?.();
        pendingClientRequests.set(key, {
          resolve: (message) => finish(message),
          cancel: () => finish("cancelled"),
          reject: () => finish("aborted"),
        });
        emit({
          jsonrpc: "2.0",
          id: srvId,
          method: "elicitation/create",
          params: {
            ...(legacyProtocolVersion === "2025-11-25" ? { mode: "form" } : {}),
            message: prompt.message,
            requestedSchema: prompt.requestedSchema,
            ...(context.taskId
              ? { _meta: { [META_RELATED_TASK]: { taskId: context.taskId } } }
              : {}),
          },
        });
      });
      if (response === "aborted") return "aborted";
      if (
        response === "cancelled" ||
        response === "timeout" ||
        "error" in response ||
        !isObject(response.result)
      ) {
        return "cancel";
      }
      try {
        return parseElicitDecision(response.result);
      } catch {
        return "cancel";
      }
    } finally {
      if (context.taskId) {
        tasks.setLegacyInputRequired(context.taskId, false);
      }
    }
  }
  const enabled = new Set<string>();
  for (const profileName of profiles) {
    const profile = PROFILES[profileName];
    if (!profile) continue;
    if (profile.tools === "all") {
      for (const def of TOOLS) enabled.add(def.name);
    } else {
      for (const name of profile.tools) enabled.add(name);
    }
  }

  async function executeTool(
    toolName: string,
    args: Record<string, unknown>,
    execution: {
      signal?: AbortSignal;
      onStatus?: (message: string) => void;
    } = {}
  ): Promise<{ result: Record<string, unknown> } | { cancelled: true }> {
    if (toolName === "tools_profiles") {
      const summaries = Object.entries(PROFILES).map(([name, profile]) => ({
        name,
        description: profile.description,
        toolCount: profile.tools === "all" ? TOOLS.length : profile.tools.length,
        usage: `portless mcp --tools ${name}`,
      }));
      const text = [
        `Active profiles: ${profiles.join(", ")}`,
        ...summaries.map(
          (profile) =>
            `${profile.name}: ${profile.description} (${profile.toolCount} tools), ${profile.usage}`
        ),
      ].join("\n");
      return {
        result: {
          content: [{ type: "text", text }],
          structuredContent: { activeProfiles: profiles, profiles: summaries },
          isError: false,
        },
      };
    }

    if (toolName === "wait_ready") {
      const parsed = parseWaitReadyArgs(args);
      try {
        const outcome = await waitForAppReadiness({
          ...parsed,
          signal: execution.signal,
          onStateChange: (snapshot) => {
            if (!snapshot.ready) {
              execution.onStatus?.(`${snapshot.phase}: ${snapshot.detail}`);
            }
          },
        });
        const summary = outcome.timedOut
          ? `Timed out after ${outcome.elapsedMs}ms in state ${outcome.phase}: ${outcome.detail}`
          : `${outcome.phase}: ${outcome.detail}`;
        return {
          result: {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              ready: outcome.ready,
              state: outcome.phase,
              name: outcome.name,
              hostname: outcome.hostname,
              url: outcome.url,
              ...(outcome.port !== undefined ? { port: outcome.port } : {}),
              ...(outcome.pid !== undefined ? { pid: outcome.pid } : {}),
              ...(outcome.routeState !== undefined ? { routeState: outcome.routeState } : {}),
              ...(outcome.httpStatus !== undefined ? { httpStatus: outcome.httpStatus } : {}),
              detail: outcome.detail,
              elapsedMs: outcome.elapsedMs,
              timedOut: outcome.timedOut,
            },
            isError: !outcome.ready,
          },
        };
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
          return { cancelled: true };
        }
        return {
          result: toolErrorResult(error instanceof Error ? error.message : String(error)),
        };
      }
    }

    const argv = buildArgv(toolName, args);
    const cwd = typeof args.cwd === "string" ? args.cwd : process.cwd();
    const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : DEFAULT_TIMEOUT_MS;
    const run = await runChild(argv, cwd, timeoutMs, execution.signal);
    if ("cancelled" in run) return { cancelled: true };
    if ("spawnError" in run) {
      return {
        result: toolErrorResult(`Failed to run portless in ${cwd}: ${run.spawnError}`),
      };
    }
    return { result: toToolResult(run) };
  }

  function formatToolEntry(def: ToolDef, era: ValidRequestEra): Record<string, unknown> {
    if (
      era.kind === "legacy" &&
      legacyProtocolVersion === "2025-11-25" &&
      TASK_ELIGIBLE_TOOLS.has(def.name)
    ) {
      return { ...def, execution: { taskSupport: "optional" } };
    }
    return { ...def };
  }

  function handleCancelledNotification(params: unknown): void {
    if (!isObject(params) || !isRequestId(params.requestId)) return;
    const targetId = params.requestId;
    const key = requestIdKey(targetId);
    const pendingClient = pendingClientRequests.get(key);
    if (pendingClient) {
      pendingClient.cancel();
      return;
    }
    const controller = inFlight.get(key);
    if (controller) {
      controller.abort();
      return;
    }
    if (tasks.unsubscribe(targetId, { sendComplete: false })) return;
    if (events.cancelStream(targetId, { sendComplete: false })) return;
    if (cancelledQueued.size >= MAX_QUEUED_CANCELLATIONS) {
      const oldest = cancelledQueued.values().next().value;
      if (oldest !== undefined) cancelledQueued.delete(oldest);
    }
    cancelledQueued.add(key);
  }

  async function handleRequest(
    message: Record<string, unknown>
  ): Promise<Record<string, unknown> | null> {
    const id = message.id;
    const hasId = Object.prototype.hasOwnProperty.call(message, "id");
    const method = message.method;
    if (typeof method !== "string") {
      return errorResponse(hasId ? id : null, -32600, "Invalid Request");
    }
    if (!hasId) {
      if (method === "notifications/cancelled") {
        handleCancelledNotification(message.params);
      }
      return null;
    }
    const params = message.params;
    const era = resolveRequestEra(message, method, id, params, legacyClientCapabilities);
    if (era.kind === "error") return era.response;
    const objectParams = isObject(params) ? params : undefined;

    const catalogResult = (payload: Record<string, unknown>) => {
      const extensionMethod =
        method === "skills/list" ||
        method === "skills/get" ||
        method === "resources/directory/read";
      const cacheable = era.kind === "modern" || extensionMethod;
      return resultResponse(
        id,
        formatResult(era, {
          ...payload,
          ...(cacheable
            ? { resultType: "complete", ttlMs: TOOLS_CACHE_TTL_MS, cacheScope: "public" }
            : {}),
        })
      );
    };

    function listResult(key: string, items: unknown[]) {
      const cursor = objectParams?.cursor;
      if (
        cursor != null &&
        (typeof cursor !== "string" || !/^\d+$/.test(cursor) || Number(cursor) > items.length)
      ) {
        return errorResponse(id, -32602, `Invalid ${method} cursor`);
      }
      const start = Number(cursor ?? 0);
      const end = start + PAGE_SIZE;
      return catalogResult({
        [key]: items.slice(start, end),
        ...(end < items.length ? { nextCursor: String(end) } : {}),
      });
    }

    const reqKey = isRequestId(id) ? requestIdKey(id) : null;
    if (reqKey && cancelledQueued.delete(reqKey)) {
      return null;
    }
    const requestController = reqKey ? new AbortController() : undefined;
    if (reqKey && requestController) inFlight.set(reqKey, requestController);

    try {
      switch (method) {
        case "server/discover":
          return resultResponse(
            id,
            formatResult(era, {
              supportedVersions: [...MODERN_PROTOCOL_VERSIONS],
              capabilities: { tools: {}, resources: {}, extensions: MODERN_EXTENSIONS },
              instructions: buildInstructions(profiles, enabled),
              ttlMs: DISCOVER_CACHE_TTL_MS,
              cacheScope: "public",
            })
          );
        case "initialize": {
          if (era.kind === "modern")
            return errorResponse(id, -32601, "Method not found: initialize");
          const requested = objectParams?.protocolVersion;
          if (requested !== undefined && typeof requested !== "string") {
            return errorResponse(id, -32602, "protocolVersion must be a string");
          }
          legacyClientCapabilities = isObject(objectParams?.capabilities)
            ? objectParams.capabilities
            : {};
          const version =
            typeof requested === "string" &&
            (LEGACY_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
              ? requested
              : LEGACY_PROTOCOL_VERSIONS[0];
          legacyProtocolVersion = version;
          return resultResponse(id, {
            protocolVersion: version,
            capabilities: {
              tools: {},
              resources: {},
              ...(version === "2025-11-25"
                ? { tasks: LEGACY_TASKS_CAPABILITY, extensions: SKILLS_EXTENSION }
                : {}),
            },
            serverInfo: SERVER_INFO,
            instructions: buildInstructions(profiles, enabled),
          });
        }
        case "ping":
          return era.kind === "modern"
            ? errorResponse(id, -32601, "Method not found: ping")
            : resultResponse(id, {});
        case "skills/get":
        case "resources/read": {
          const uri = objectParams?.uri;
          if (typeof uri !== "string") return errorResponse(id, -32602, `${method} requires a URI`);
          const skill = skills.find((entry) => entry.manifest.uri === uri);
          if (!skill) return errorResponse(id, -32602, `Unknown URI: ${uri}`);
          return catalogResult(
            method === "skills/get" ? { skill: skill.manifest } : { contents: skill.contents }
          );
        }
        case "skills/list":
          return listResult(
            "skills",
            skills.map((entry) => entry.manifest)
          );
        case "resources/list":
          return listResult(
            "resources",
            skills.map((entry) => entry.resource)
          );
        case "resources/templates/list":
          return listResult("resourceTemplates", []);
        case "resources/directory/read": {
          const skill = skills.find((entry) => entry.directory === objectParams?.uri);
          if (!skill) return errorResponse(id, -32602, "Unknown skill directory URI");
          return listResult("resources", [skill.child]);
        }
        case "tools/list":
          return listResult(
            "tools",
            TOOLS.filter((def) => enabled.has(def.name)).map((def) => formatToolEntry(def, era))
          );
        case "tasks/get": {
          if (era.kind === "legacy" && legacyProtocolVersion !== "2025-11-25") {
            return errorResponse(id, -32601, "Method not found: tasks/get");
          }
          if (era.kind === "modern" && !clientSupportsModernTasks(era)) {
            return missingTasksCapabilityError(id);
          }
          const taskId = objectParams?.taskId;
          if (typeof taskId !== "string" || taskId.length === 0) {
            return errorResponse(id, -32602, "tasks/get requires string params.taskId");
          }
          return resultResponse(id, formatResult(era, tasks.getTask(taskId, era.kind)));
        }
        case "tasks/update": {
          if (era.kind !== "modern") {
            return errorResponse(id, -32601, "Method not found: tasks/update");
          }
          if (!clientSupportsModernTasks(era)) return missingTasksCapabilityError(id);
          const taskId = objectParams?.taskId;
          if (typeof taskId !== "string" || taskId.length === 0) {
            return errorResponse(id, -32602, "tasks/update requires string params.taskId");
          }
          const inputResponses = objectParams?.inputResponses;
          if (!isObject(inputResponses)) {
            return errorResponse(id, -32602, "tasks/update requires object params.inputResponses");
          }
          return resultResponse(id, formatResult(era, tasks.updateTask(taskId, inputResponses)));
        }
        case "tasks/cancel": {
          if (era.kind === "legacy" && legacyProtocolVersion !== "2025-11-25") {
            return errorResponse(id, -32601, "Method not found: tasks/cancel");
          }
          if (era.kind === "modern" && !clientSupportsModernTasks(era)) {
            return missingTasksCapabilityError(id);
          }
          const taskId = objectParams?.taskId;
          if (typeof taskId !== "string" || taskId.length === 0) {
            return errorResponse(id, -32602, "tasks/cancel requires string params.taskId");
          }
          return resultResponse(id, formatResult(era, tasks.cancelTask(taskId, era.kind)));
        }
        case "tasks/result": {
          if (era.kind === "modern" || legacyProtocolVersion !== "2025-11-25") {
            return errorResponse(id, -32601, "Method not found: tasks/result");
          }
          const taskId = objectParams?.taskId;
          if (typeof taskId !== "string" || taskId.length === 0) {
            return errorResponse(id, -32602, "tasks/result requires string params.taskId");
          }
          const taskResult = await tasks.waitForTaskResult(taskId, requestController?.signal);
          if (requestController?.signal.aborted) return null;
          return resultResponse(id, taskResult);
        }
        case "tasks/list": {
          if (era.kind === "modern" || legacyProtocolVersion !== "2025-11-25") {
            return errorResponse(id, -32601, "Method not found: tasks/list");
          }
          return resultResponse(id, tasks.listTasks(objectParams?.cursor));
        }
        case "subscriptions/listen": {
          if (era.kind !== "modern") {
            return errorResponse(id, -32601, "Method not found: subscriptions/listen");
          }
          if (!isRequestId(id)) {
            return errorResponse(id, -32600, "Invalid Request: id must be a string or integer");
          }
          const notifications = objectParams?.notifications;
          if (!isObject(notifications)) {
            return errorResponse(
              id,
              -32602,
              "subscriptions/listen requires object params.notifications"
            );
          }
          let taskIds: string[] = [];
          if (notifications.taskIds !== undefined) {
            if (
              !Array.isArray(notifications.taskIds) ||
              !notifications.taskIds.every((item) => typeof item === "string")
            ) {
              return errorResponse(
                id,
                -32602,
                "subscriptions/listen params.notifications.taskIds must be a string array"
              );
            }
            if (!clientSupportsModernTasks(era)) return missingTasksCapabilityError(id);
            taskIds = notifications.taskIds;
          }
          tasks.subscribe(id, taskIds);
          return null;
        }
        case "events/list": {
          if (era.kind !== "modern") {
            return errorResponse(id, -32601, "Method not found: events/list");
          }
          return resultResponse(id, formatResult(era, events.listEvents(objectParams?.cursor)));
        }
        case "events/poll": {
          if (era.kind !== "modern") {
            return errorResponse(id, -32601, "Method not found: events/poll");
          }
          const polled = await events.pollEvents(objectParams);
          return resultResponse(id, formatResult(era, polled));
        }
        case "events/stream": {
          if (era.kind !== "modern") {
            return errorResponse(id, -32601, "Method not found: events/stream");
          }
          if (!isRequestId(id)) {
            return errorResponse(id, -32600, "Invalid Request: id must be a string or integer");
          }
          await events.streamEvents(id, objectParams, requestController?.signal);
          return null;
        }
        case "events/subscribe":
        case "events/unsubscribe": {
          if (era.kind !== "modern") {
            return errorResponse(id, -32601, `Method not found: ${method}`);
          }
          return errorResponse(
            id,
            ERROR_EVENT_UNSUPPORTED,
            "Webhook delivery is not supported over stdio; use poll or push delivery",
            { deliveryMode: "webhook" }
          );
        }
        case "tools/call": {
          if (!isObject(params)) {
            return errorResponse(id, -32602, "params must be an object");
          }
          if (typeof params.name !== "string") {
            return errorResponse(id, -32602, "params.name must be a string");
          }
          const toolName = params.name;
          const rawArgs = params.arguments;
          if (rawArgs !== undefined && rawArgs !== null && !isObject(rawArgs)) {
            return errorResponse(id, -32602, "tool arguments must be an object");
          }
          const args = rawArgs ?? {};
          const def = TOOLS.find((toolDef) => toolDef.name === toolName);
          if (!def) return errorResponse(id, -32602, `Unknown tool: ${toolName}`);
          if (!enabled.has(toolName)) {
            return resultResponse(
              id,
              formatResult(
                era,
                toolErrorResult(
                  `Tool ${toolName} is not enabled. Restart with portless mcp --tools all or add a profile that includes it.`
                )
              )
            );
          }

          const accepted = Object.keys(def.inputSchema.properties);
          const unknown = Object.keys(args)
            .filter((key) => !accepted.includes(key))
            .sort();
          if (unknown.length > 0) {
            const own = accepted.filter((key) => !SHARED_FIELDS.includes(key)).join(", ") || "none";
            return resultResponse(
              id,
              formatResult(
                era,
                toolErrorResult(
                  `Unknown argument(s) for ${toolName}: ${unknown.join(", ")}. Tool arguments: ${own}.`
                )
              )
            );
          }

          const validateToolInputs = (): string[] | undefined => {
            if (toolName === "wait_ready") {
              parseWaitReadyArgs(args);
              return undefined;
            }
            if (toolName !== "tools_profiles") {
              return buildArgv(toolName, args);
            }
            return undefined;
          };

          const effectiveClientCapabilities =
            era.kind === "legacy" &&
            legacyProtocolVersion !== "2025-11-25" &&
            legacyProtocolVersion !== "2025-06-18"
              ? {}
              : era.clientCapabilities;

          const legacyTaskRequest =
            era.kind === "legacy" &&
            legacyProtocolVersion === "2025-11-25" &&
            params.task !== undefined;
          let legacyTaskTtl: number | undefined;
          if (legacyTaskRequest) {
            if (!isObject(params.task)) {
              return errorResponse(id, -32602, "params.task must be an object");
            }
            const rawTtl = params.task.ttl;
            if (
              rawTtl !== undefined &&
              (typeof rawTtl !== "number" || !Number.isInteger(rawTtl) || rawTtl < 1)
            ) {
              return errorResponse(id, -32602, "params.task.ttl must be a positive integer");
            }
            if (!TASK_ELIGIBLE_TOOLS.has(toolName)) {
              return errorResponse(
                id,
                -32601,
                `Task execution not supported for tool: ${toolName}`
              );
            }
            legacyTaskTtl = rawTtl;
          }

          const validatedArgv = validateToolInputs();

          const gate = decideElicitationGate({
            toolName,
            args,
            argv: validatedArgv,
            categories: elicitCategories,
            clientCapabilities: effectiveClientCapabilities,
            requireElicitation,
          });

          if (gate.kind === "unsupported_blocked") {
            if (era.kind === "modern") {
              return errorResponse(
                id,
                ERROR_MISSING_CLIENT_CAPABILITY,
                "Missing required client capability",
                missingElicitationCapabilityData()
              );
            }
            return resultResponse(id, buildElicitationRefusal("unsupported", gate.message));
          }

          let legacyPrompt: ConfirmationPrompt | undefined;
          if (gate.kind === "needs_confirmation") {
            if (era.kind === "modern") {
              if (params.requestState !== undefined) {
                if (typeof params.requestState !== "string") {
                  return errorResponse(id, -32602, "params.requestState must be a string");
                }
                const { key } = requestStateSigner.verifyAndConsume(params.requestState, {
                  toolName,
                  args,
                });
                const inputResponses = params.inputResponses;
                if (!isObject(inputResponses) || !(key in inputResponses)) {
                  const freshKey = `confirm_${randomUUID()}`;
                  const freshState = requestStateSigner.issue({ key: freshKey, toolName, args });
                  return resultResponse(
                    id,
                    formatResult(era, buildModernInputRequiredResult(freshKey, gate, freshState))
                  );
                }
                const decision = parseElicitDecision(inputResponses[key]);
                if (decision === "decline" || decision === "cancel") {
                  return resultResponse(
                    id,
                    formatResult(era, buildElicitationDecisionRefusal(decision, gate.message))
                  );
                }
              } else {
                const key = `confirm_${randomUUID()}`;
                const requestState = requestStateSigner.issue({ key, toolName, args });
                return resultResponse(
                  id,
                  formatResult(era, buildModernInputRequiredResult(key, gate, requestState))
                );
              }
            } else {
              legacyPrompt = gate;
            }
          }

          const modernTaskRequest =
            era.kind === "modern" &&
            clientSupportsModernTasks(era) &&
            TASK_ELIGIBLE_TOOLS.has(toolName);

          if (legacyTaskRequest || modernTaskRequest) {
            const taskOutcome = await tasks.runToolTask({
              era: era.kind,
              ttlMs: legacyTaskTtl,
              graceMs: taskGraceMs,
              signal: requestController?.signal,
              statusMessage: `Running ${toolName}`,
              formatModernResult: (result) => formatResult(era, result),
              run: async (ctx) => {
                if (legacyPrompt) {
                  await Promise.resolve();
                  const decision = await requestLegacyElicitation(legacyPrompt, {
                    taskId: ctx.taskId,
                    signal: ctx.signal,
                  });
                  if (decision === "aborted") return {};
                  if (decision === "decline" || decision === "cancel") {
                    return buildElicitationDecisionRefusal(decision, legacyPrompt.message);
                  }
                }
                try {
                  const outcome = await executeTool(toolName, args, ctx);
                  return "cancelled" in outcome ? {} : outcome.result;
                } catch (error) {
                  if (error instanceof McpError && error.code === -32602) {
                    return toolErrorResult(error.message);
                  }
                  if (error instanceof McpError) {
                    throw new TaskProtocolError(error.code, error.message);
                  }
                  throw error;
                }
              },
            });
            if (!taskOutcome) return null;
            if (taskOutcome.kind === "task") {
              return resultResponse(id, formatResult(era, taskOutcome.payload));
            }
            if (taskOutcome.kind === "result") return resultResponse(id, taskOutcome.result);
            return errorResponse(
              id,
              taskOutcome.error.code,
              taskOutcome.error.message,
              taskOutcome.error.data
            );
          }

          if (legacyPrompt) {
            const decision = await requestLegacyElicitation(legacyPrompt, {
              signal: requestController?.signal,
            });
            if (decision === "aborted" || requestController?.signal.aborted) return null;
            if (decision === "decline" || decision === "cancel") {
              return resultResponse(
                id,
                buildElicitationDecisionRefusal(decision, legacyPrompt.message)
              );
            }
          }

          const progressToken = readProgressToken(objectParams);
          let progressStep = 0;
          const emitProgress = (progressMessage: string) => {
            if (progressToken === undefined) return;
            progressStep += 1;
            emit({
              jsonrpc: "2.0",
              method: "notifications/progress",
              params: {
                progressToken,
                progress: progressStep,
                message: progressMessage,
              },
            });
          };

          const progressTimer =
            progressToken !== undefined && !IN_PROCESS_TOOLS.has(toolName)
              ? setInterval(() => {
                  emitProgress(`Running ${toolName}`);
                }, PROGRESS_INTERVAL_MS)
              : null;

          try {
            const outcome = await executeTool(toolName, args, {
              signal: requestController?.signal,
              onStatus: emitProgress,
            });
            if ("cancelled" in outcome || requestController?.signal.aborted) return null;
            return resultResponse(id, formatResult(era, outcome.result));
          } finally {
            if (progressTimer) clearInterval(progressTimer);
          }
        }
        case "shutdown": {
          shutdown = true;
          for (const pending of pendingClientRequests.values()) {
            pending.reject(new Error("Server shutting down"));
          }
          pendingClientRequests.clear();
          events.shutdown();
          tasks.shutdown();
          return resultResponse(id, formatResult(era, {}));
        }
        default:
          return errorResponse(id, -32601, `Method not found: ${method}`);
      }
    } catch (error) {
      if (requestController?.signal.aborted) return null;
      if (error instanceof ElicitationProtocolError) {
        return errorResponse(id, error.code, error.message);
      }
      if (error instanceof EventProtocolError) {
        return errorResponse(id, error.code, error.message, error.data);
      }
      if (error instanceof TaskProtocolError) {
        return errorResponse(id, error.code, error.message, error.data);
      }
      if (error instanceof McpError && error.code === -32602 && method === "tools/call") {
        return resultResponse(id, formatResult(era, toolErrorResult(error.message)));
      }
      if (error instanceof McpError) {
        return errorResponse(id, error.code, error.message);
      }
      return errorResponse(id, -32603, `Failed to run portless: ${(error as Error).message}`);
    } finally {
      if (reqKey) inFlight.delete(reqKey);
    }
  }

  return {
    async handleLine(line: string): Promise<string | null> {
      if (line.trim().length === 0) return null;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch (error) {
        return JSON.stringify(
          errorResponse(null, -32700, `Parse error: ${(error as Error).message}`)
        );
      }
      if (Array.isArray(message)) {
        if (message.length === 0)
          return JSON.stringify(errorResponse(null, -32600, "Invalid Request"));
        if (message.some((item) => isObject(item) && isModernMessage(item))) {
          return JSON.stringify(
            errorResponse(null, -32600, "JSON-RPC batches are not supported in MCP 2026-07-28")
          );
        }
        const responses: Record<string, unknown>[] = [];
        for (const item of message) {
          if (!isObject(item)) {
            responses.push(errorResponse(null, -32600, "Invalid Request"));
          } else {
            const response = await handleRequest(item);
            if (response !== null) responses.push(response);
          }
        }
        return responses.length > 0 ? JSON.stringify(responses) : null;
      }
      if (!isObject(message)) return null;
      if (
        Object.prototype.hasOwnProperty.call(message, "id") &&
        !Object.prototype.hasOwnProperty.call(message, "method") &&
        ("result" in message || "error" in message)
      ) {
        if (isRequestId(message.id)) {
          const pending = pendingClientRequests.get(requestIdKey(message.id));
          if (pending) pending.resolve(message);
        }
        return null;
      }
      const response = await handleRequest(message);
      return response === null ? null : JSON.stringify(response);
    },
    close(): void {
      for (const pending of pendingClientRequests.values()) {
        pending.reject(new Error("Server closed"));
      }
      pendingClientRequests.clear();
      for (const controller of inFlight.values()) controller.abort();
      inFlight.clear();
      events.shutdown();
      tasks.shutdown();
    },
    get shutdown() {
      return shutdown;
    },
  };
}

export function printMcpHelp(): void {
  process.stdout.write(
    [
      "Usage: portless mcp [--tools <profiles>] [--task-grace-ms <ms>] [--elicit <categories>] [--require-elicitation]",
      "",
      "Start a Model Context Protocol server over stdio. The client launches this",
      "process and exchanges newline-delimited JSON-RPC messages on stdin/stdout;",
      "stdout carries only protocol messages and diagnostics go to stderr.",
      "Supports MCP 2026-07-28 (server/discover, per-request _meta, Tasks, Skills,",
      "Events, MRTR form elicitation, and subscriptions/listen) as well as legacy",
      "initialize revisions 2025-11-25 through 2024-11-05 (including 2025-03-26",
      "batches, 2025-11-25 tasks, and 2025-11-25/2025-06-18 form elicitation).",
      "",
      "Every profile serves the portless and oauth skills over MCP.",
      "Long-running tools (wait_ready, proxy_start, doctor, prune) support MCP Tasks.",
      "Destructive tools ask for form confirmation when the client supports elicitation.",
      "MCP Events exposes route_changed and app_readiness_changed over poll and push.",
      "",
      "Options:",
      "  --tools <profiles>      Comma separated tool profiles (default: core).",
      `  --task-grace-ms <ms>    Wait up to <ms> before returning a 2026-07-28 task (default: ${DEFAULT_TASK_GRACE_MS}).`,
      `  --elicit <categories>   Confirmation categories: ${ELICIT_CATEGORY_VALUES} (default: destructive).`,
      "  --require-elicitation   Refuse gated tools when the client lacks form elicitation.",
      "",
      "Profiles:",
      ...Object.entries(PROFILES).map(
        ([name, profile]) => `  ${name.padEnd(13)}${profile.description}`
      ),
      "",
      "Common tools:",
      "  list            List active routes (json: true for JSON, origin and live-missing-dir per route).",
      "  get             Print an app URL (json: true adds port and origin; running: true requires an active route; a live route with a missing directory counts, read errors exit 3).",
      "  wait_ready      Wait for an app route, TCP listener, and optional HTTP health path through the proxy.",
      "  env             Print environment variables for sibling processes.",
      "  alias_add       Register a static route with an optional HTTP or HTTPS upstream.",
      "  tools_profiles  Show active and available profiles.",
      "",
      "Config lookup in each project directory: portless.json, .config/portless.json, then the package.json portless key.",
      "Worktree options inherit from the workspace root into package directories; local values override.",
      "Hostname layout: template, flat, matching base suffix, then default prefix. Long template and flat labels are shortened.",
      "The get tool's noWorktree option skips config loading and worktree naming.",
      "",
      "Pass --tools with a comma separated list of profiles. The default is core.",
      "Aliases: default = core, full = all. Use the extraArgs argument on any tool",
      "to append CLI flags that are not typed into the tool schema.",
      "Zero-arg run is CLI-only; Turbo mode exits 2 for forwarded arguments through a root script with shell operators or a comment.",
      "Command arguments accept {PORT}, {HOST}, and {PORTLESS_URL} placeholders; they expand",
      "in single-app and direct-spawn multi-app runs, not Turbo mode. In Turbo mode, read PORT,",
      "HOST, and PORTLESS_URL from the task environment instead.",
      "In Turbo mode, when the root script itself invokes portless, portless runs turbo run <script> directly instead of that script.",
      "",
      "Proxy-generated 408 (request_timeout, request body stalled over 15s), 503",
      "(service_unavailable, queue full or wait over 30s), and 504 (gateway_timeout,",
      "no upstream headers within 120s after upload) return portless JSON (error,",
      "upstream, message) for non-HTML clients; app errors pass through unchanged.",
      "A --lazy route answers 503 with error starting and Retry-After: 1 while its",
      "command starts on the first request; retry after the delay.",
      "",
      "Environment:",
      "  PORTLESS_STATE_DIR          Directory for portless state.",
      "  PORTLESS_PORT               Default proxy port.",
      "  PORTLESS_TLD                Default TLD or comma separated TLD list.",
      "  PORTLESS_PREFIX             Override the worktree label (empty disables it).",
      "  PORTLESS_BIND_ALL           Listen on every interface and accept non-loopback peers (1 enables, 0 disables).",
      "  PORTLESS_HTTP_REDIRECT      Serve the HTTP-to-HTTPS redirect listener (1 enables, 0 disables).",
      "  PORTLESS_REDIRECT_PORT      Port for the HTTP-to-HTTPS redirect listener instead of 80.",
      `  PORTLESS_MCP_TASK_GRACE_MS         Default value for --task-grace-ms (default: ${DEFAULT_TASK_GRACE_MS}).`,
      "  PORTLESS_MCP_ELICIT                Default value for --elicit (default: destructive).",
      "  PORTLESS_MCP_REQUIRE_ELICITATION   Refuse gated tools without form elicitation (1 enables, 0 disables).",
      "",
      "Client config:",
      '  {"mcpServers":{"portless":{"command":"portless","args":["mcp"]}}}',
      '  {"mcpServers":{"portless":{"command":"portless","args":["mcp","--tools","all"]}}}',
      "",
    ].join("\n")
  );
}

function classifyStdioLine(line: string): "tool" | "detached" | "shutdown" | "inline" {
  try {
    const parsed: unknown = JSON.parse(line);
    if (Array.isArray(parsed)) {
      if (parsed.some((item) => isObject(item) && item.method === "tools/call")) return "tool";
      return "inline";
    }
    if (!isObject(parsed)) return "inline";
    if (
      !Object.prototype.hasOwnProperty.call(parsed, "method") &&
      Object.prototype.hasOwnProperty.call(parsed, "id") &&
      ("result" in parsed || "error" in parsed)
    ) {
      return "detached";
    }
    if (typeof parsed.method !== "string") return "inline";
    if (parsed.method === "tools/call") return "tool";
    if (
      parsed.method === "tasks/result" ||
      parsed.method === "events/poll" ||
      parsed.method === "events/stream" ||
      parsed.method === "notifications/cancelled"
    ) {
      return "detached";
    }
    if (parsed.method === "shutdown") return "shutdown";
    return "inline";
  } catch {
    return "inline";
  }
}

export async function runMcp(args: string[]): Promise<void> {
  let toolsValue: string | undefined;
  let taskGraceValue: string | undefined;
  let elicitValue: string | undefined;
  let requireElicitationFlag = false;

  const usageError = (message: string): void => {
    console.error(colors.red(`Error: ${message}`));
    console.error(
      "Usage: portless mcp [--tools <profiles>] [--task-grace-ms <ms>] [--elicit <categories>] [--require-elicitation]"
    );
    process.exit(2);
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") {
      printMcpHelp();
      return;
    }
    if (arg === "--tools") {
      if (index + 1 >= args.length) usageError("--tools requires a value");
      toolsValue = args[index + 1];
      index += 1;
      continue;
    }
    if (arg.startsWith("--tools=")) {
      toolsValue = arg.slice("--tools=".length);
      continue;
    }
    if (arg === "--task-grace-ms") {
      if (index + 1 >= args.length) usageError("--task-grace-ms requires a value");
      taskGraceValue = args[index + 1];
      index += 1;
      continue;
    }
    if (arg.startsWith("--task-grace-ms=")) {
      taskGraceValue = arg.slice("--task-grace-ms=".length);
      continue;
    }
    if (arg === "--elicit") {
      if (index + 1 >= args.length) usageError("--elicit requires a value");
      elicitValue = args[index + 1];
      index += 1;
      continue;
    }
    if (arg.startsWith("--elicit=")) {
      elicitValue = arg.slice("--elicit=".length);
      continue;
    }
    if (arg === "--require-elicitation") {
      requireElicitationFlag = true;
      continue;
    }
    usageError(`Unknown argument: ${arg}`);
  }

  let profiles: string[];
  let taskGraceMs: number;
  let elicitCategories: Set<ElicitationCategory>;
  try {
    profiles = toolsValue === undefined ? ["core"] : parseToolsFlag(toolsValue);
    const envGrace = process.env.PORTLESS_MCP_TASK_GRACE_MS;
    taskGraceMs =
      taskGraceValue !== undefined
        ? parseTaskGraceMs(taskGraceValue, "--task-grace-ms")
        : envGrace !== undefined && envGrace.trim().length > 0
          ? parseTaskGraceMs(envGrace, "PORTLESS_MCP_TASK_GRACE_MS")
          : DEFAULT_TASK_GRACE_MS;
    const envElicit = process.env.PORTLESS_MCP_ELICIT;
    elicitCategories =
      elicitValue !== undefined
        ? parseElicitCategories(elicitValue, "--elicit")
        : envElicit !== undefined && envElicit.trim().length > 0
          ? parseElicitCategories(envElicit, "PORTLESS_MCP_ELICIT")
          : parseElicitCategories(undefined);
  } catch (error) {
    usageError((error as Error).message);
    return;
  }

  const rawRequireEnv = process.env.PORTLESS_MCP_REQUIRE_ELICITATION?.trim().toLowerCase();
  const requireElicitation =
    requireElicitationFlag || rawRequireEnv === "1" || rawRequireEnv === "true";

  let streamClosed = false;
  const writeSerialized = (text: string): void => {
    if (streamClosed) return;
    try {
      process.stdout.write(`${text}\n`);
    } catch {
      streamClosed = true;
    }
  };

  const server = createServer(profiles, {
    taskGraceMs,
    elicitCategories,
    requireElicitation,
    emit: (message) => writeSerialized(JSON.stringify(message)),
  });
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const onStreamError = (): void => {
    streamClosed = true;
    rl.close();
  };
  process.stdout.on("error", onStreamError);

  let inlineQueue: Promise<void> = Promise.resolve();
  let toolQueue: Promise<void> = Promise.resolve();
  const active = new Set<Promise<void>>();

  const track = (work: Promise<void>): void => {
    const safe = work.catch(() => {});
    active.add(safe);
    void safe.finally(() => active.delete(safe));
  };

  const runLine = async (line: string): Promise<void> => {
    const reply = await server.handleLine(line);
    if (reply !== null) writeSerialized(reply);
    if (server.shutdown) rl.close();
  };

  await new Promise<void>((resolve) => {
    rl.on("line", (line) => {
      if (server.shutdown) return;
      const lane = classifyStdioLine(line);
      if (lane === "tool") {
        const next = toolQueue.then(() => runLine(line));
        toolQueue = next.catch(() => {});
        track(next);
        return;
      }
      if (lane === "shutdown") {
        const next = Promise.all([inlineQueue, toolQueue]).then(() => runLine(line));
        toolQueue = next.catch(() => {});
        inlineQueue = toolQueue;
        track(next);
        return;
      }
      if (lane === "detached") {
        track(runLine(line));
        return;
      }
      const next = inlineQueue.then(() => runLine(line));
      inlineQueue = next.catch(() => {});
      track(next);
    });
    rl.on("close", () => resolve());
  });

  const raceDrain = (drain: Promise<unknown>, ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
      void drain.finally(() => {
        clearTimeout(timer);
        resolve();
      });
    });

  const drain = Promise.allSettled([...active]);
  if (server.shutdown) {
    await raceDrain(drain, SHUTDOWN_DRAIN_TIMEOUT_MS);
    server.close();
  } else {
    await raceDrain(drain, SHUTDOWN_DRAIN_TIMEOUT_MS);
    server.close();
    await raceDrain(drain, 250);
  }
  rl.close();
  process.stdout.off("error", onStreamError);
}
