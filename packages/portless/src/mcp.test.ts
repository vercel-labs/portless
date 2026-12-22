import { describe, it, expect } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  TOOLS,
  PROFILES,
  IN_PROCESS_TOOLS,
  buildArgv,
  parseToolsFlag,
  toToolResult,
  createServer,
  type ToolDef,
} from "./mcp.js";
import { META_RELATED_TASK } from "./mcp-tasks.js";
import { classifyElicitation, type ElicitationCategory } from "./mcp-elicitation.js";
import { RouteStore } from "./routes.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../dist/cli.js");
const SKILLS_DIR = path.resolve(__dirname, "../../../skills");

type SkillEntry = {
  uri: string;
  frontmatter: { name: string; description: string; [key: string]: unknown };
  resources: { uri: string; digest: string; size: number }[];
};

type McpReply = {
  result: {
    tools: typeof TOOLS;
    content: { text: string }[];
    isError: boolean;
    structuredContent?: unknown;
    protocolVersion: string;
    serverInfo: { name: string };
    capabilities: unknown;
    resultType: string;
    supportedVersions: string[];
    instructions: string;
    ttlMs: number;
    cacheScope: string;
    _meta: Record<string, unknown>;
    skills: SkillEntry[];
    skill: SkillEntry;
    resources: { uri: string; name?: string; mimeType?: string; size?: number }[];
    resourceTemplates: { uriTemplate: string }[];
    contents: { uri: string; mimeType: string; text: string }[];
    taskId: string;
    status: string;
    task: { taskId: string; status: string; [key: string]: unknown };
    tasks: { taskId: string; status: string; [key: string]: unknown }[];
    execution?: { taskSupport: string };
    inputRequests?: Record<string, { method: string; params: Record<string, unknown> }>;
    requestState?: string;
    events?: Array<{
      name?: string;
      delivery?: string[];
      data?: Record<string, unknown>;
      [key: string]: unknown;
    }>;
    cursor?: string;
    truncated?: boolean;
    result?: { isError?: boolean; content?: { text: string }[]; _meta?: Record<string, unknown> };
  };
  error?: { code: number; message: string; data?: unknown };
};

type McpServer = ReturnType<typeof createServer>;

async function call(profiles: string[], method: string, params?: unknown): Promise<McpReply> {
  const res = await createServer(profiles).handleLine(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  );
  expect(res).not.toBeNull();
  return JSON.parse(res!) as McpReply;
}

async function request(
  server: McpServer,
  method: string,
  params?: unknown,
  id: string | number = 1
): Promise<McpReply | null> {
  const res = await server.handleLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  return res === null ? null : (JSON.parse(res) as McpReply);
}

async function waitUntil(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function withStateDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-mcp-task-"));
  const previous = {
    state: process.env.PORTLESS_STATE_DIR,
    port: process.env.PORTLESS_PORT,
    tld: process.env.PORTLESS_TLD,
  };
  process.env.PORTLESS_STATE_DIR = dir;
  delete process.env.PORTLESS_PORT;
  delete process.env.PORTLESS_TLD;
  try {
    await run(dir);
  } finally {
    if (previous.state === undefined) delete process.env.PORTLESS_STATE_DIR;
    else process.env.PORTLESS_STATE_DIR = previous.state;
    if (previous.port === undefined) delete process.env.PORTLESS_PORT;
    else process.env.PORTLESS_PORT = previous.port;
    if (previous.tld === undefined) delete process.env.PORTLESS_TLD;
    else process.env.PORTLESS_TLD = previous.tld;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as net.AddressInfo).port;
}

async function closeServer(server: net.Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    (server as net.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
  });
}

async function waitForTask(
  server: McpServer,
  taskId: string,
  params: Record<string, unknown> = {}
): Promise<McpReply> {
  let last: McpReply | null = null;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    last = await request(server, "tasks/get", { ...params, taskId });
    if (last && ["completed", "failed", "cancelled"].includes(last.result.status)) return last;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Task ${taskId} did not finish: ${last?.result.status ?? "no response"}`);
}

async function withCliEntry<T>(run: () => Promise<T>): Promise<T> {
  const previousArgv = process.argv[1];
  const previousPnpm = process.env.PNPM_SCRIPT_SRC_DIR;
  const previousNpmCmd = process.env.npm_command;
  process.argv[1] = CLI_PATH;
  delete process.env.PNPM_SCRIPT_SRC_DIR;
  if (process.env.npm_command === "exec") delete process.env.npm_command;
  try {
    return await run();
  } finally {
    process.argv[1] = previousArgv;
    if (previousPnpm === undefined) delete process.env.PNPM_SCRIPT_SRC_DIR;
    else process.env.PNPM_SCRIPT_SRC_DIR = previousPnpm;
    if (previousNpmCmd === undefined) delete process.env.npm_command;
    else process.env.npm_command = previousNpmCmd;
  }
}

function tamperRequestState(state: string): string {
  const [payload, signature] = state.split(".");
  const first = signature[0] === "A" ? "B" : "A";
  return `${payload}.${first}${signature.slice(1)}`;
}

async function registerAlias(dir: string, name: string): Promise<void> {
  await new RouteStore(dir).register({
    hostnames: [`${name}.localhost`],
    pid: 0,
    port: 5432,
  });
}

function hasAlias(dir: string, name: string): boolean {
  return new RouteStore(dir).findActiveRoute(`${name}.localhost`) !== undefined;
}

/** Valid arguments built from a tool's schema: true, 1, ["sample"], or "Sample". */
function sampleArgs(tool: ToolDef, requiredOnly: boolean): Record<string, unknown> {
  const required = tool.inputSchema.required ?? [];
  const args: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(tool.inputSchema.properties)) {
    if (["cwd", "extraArgs", "timeoutMs"].includes(key)) continue;
    if (requiredOnly && !required.includes(key)) continue;
    const { type } = schema as { type: string };
    args[key] =
      type === "boolean" ? true : type === "integer" ? 1 : type === "array" ? ["sample"] : "Sample";
  }
  return args;
}

const CHILD_TOOLS = TOOLS.filter((t) => !IN_PROCESS_TOOLS.has(t.name));

describe("tool registry", () => {
  it("has unique names, each in a non-all profile, and buildArgv covers them", () => {
    const names = TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    const inProfile = new Set<string>();
    for (const [name, p] of Object.entries(PROFILES)) {
      if (name !== "all" && p.tools !== "all") p.tools.forEach((t) => inProfile.add(t));
    }
    for (const name of names) {
      expect(inProfile.has(name)).toBe(true);
      if (!IN_PROCESS_TOOLS.has(name)) {
        expect(() =>
          buildArgv(name, sampleArgs(TOOLS.find((t) => t.name === name)!, true))
        ).not.toThrow();
      }
    }
  });
});

describe("buildArgv", () => {
  it.each([
    ["get", { name: "backend", noWorktree: true }, ["get", "backend", "--no-worktree"]],
    ["get", { name: "backend", noWorktree: false }, ["get", "backend"]],
    ["get", { name: "backend", json: true }, ["get", "backend", "--json"]],
    ["get", { name: "backend", running: true }, ["get", "backend", "--running"]],
    ["get", { name: "backend", running: false }, ["get", "backend"]],
    [
      "get",
      { name: "backend", running: true, json: true },
      ["get", "backend", "--running", "--json"],
    ],
    ["env", {}, ["env"]],
    ["env", { targets: ["myapp"] }, ["env", "myapp"]],
    [
      "env",
      { targets: ["API_URL=api", "WEB_URL=web"], noWorktree: true, json: true },
      ["env", "API_URL=api", "WEB_URL=web", "--no-worktree", "--json"],
    ],
    ["env", { noWorktree: false, json: false }, ["env"]],
    ["list", { json: true }, ["list", "--json"]],
    ["alias_add", { name: "db", port: 5432, force: true }, ["alias", "db", "5432", "--force"]],
    [
      "alias_add",
      { name: "db", port: 5432, upstream: "https" },
      ["alias", "db", "5432", "--upstream", "https"],
    ],
    [
      "alias_add",
      { name: "db", port: 5432, upstream: "https://api.internal:8443", tld: ["test"] },
      ["alias", "db", "5432", "--upstream", "https://api.internal:8443", "--tld", "test"],
    ],
    [
      "alias_add",
      { name: "db", port: 5432, upstream: "http://api.internal" },
      ["alias", "db", "5432", "--upstream", "http://api.internal"],
    ],
    [
      "alias_add",
      { name: "db", port: 5432, tld: ["test", "localhost"], force: true },
      ["alias", "db", "5432", "--tld", "test", "--tld", "localhost", "--force"],
    ],
    ["alias_remove", { name: "db" }, ["alias", "--remove", "db"]],
    ["alias_remove", { name: "db", tld: ["test"] }, ["alias", "--remove", "db", "--tld", "test"]],
    [
      "proxy_start",
      { port: 1355, noTls: true, tld: ["test", "localhost"] },
      ["proxy", "start", "-p", "1355", "--no-tls", "--tld", "test", "--tld", "localhost"],
    ],
    ["proxy_start", { bindAll: true }, ["proxy", "start", "--bind-all"]],
    ["proxy_start", { noHttpRedirect: true }, ["proxy", "start", "--no-http-redirect"]],
    ["proxy_start", { redirectPort: 8080 }, ["proxy", "start", "--redirect-port", "8080"]],
    [
      "proxy_start",
      { port: 1355, idleExit: true, idleExitAfter: 30 },
      ["proxy", "start", "-p", "1355", "--idle-exit", "--idle-exit-after", "30"],
    ],
    ["proxy_start", { idleExit: false }, ["proxy", "start"]],
    ["version", {}, ["--version"]],
    ["list", { extraArgs: ["--x"], cwd: "/tmp", timeoutMs: 5 }, ["list", "--x"]],
    ["proxy_stop", { port: 1356 }, ["proxy", "stop", "-p", "1356"]],
    ["proxy_status", {}, ["proxy", "status"]],
    ["proxy_status", { json: true }, ["proxy", "status", "--json"]],
    ["prune", { force: true }, ["prune", "--force"]],
  ] as const)(
    "builds %s argv without cwd or timeoutMs and appends extraArgs last",
    (tool, args, argv) => {
      expect(buildArgv(tool, args)).toEqual(argv);
    }
  );

  it("rejects a flag-shaped name so it cannot become a CLI flag", () => {
    expect(() => buildArgv("alias_add", { name: "--remove", port: 5432 })).toThrow(
      expect.objectContaining({ code: -32602 })
    );
  });

  it.each(["--json", "-h", "", 123])("rejects invalid env target %j", (target) => {
    expect(() => buildArgv("env", { targets: [target] })).toThrow(
      expect.objectContaining({ code: -32602 })
    );
  });

  it("rejects non-array env targets", () => {
    expect(() => buildArgv("env", { targets: "myapp" })).toThrow(
      expect.objectContaining({ code: -32602 })
    );
  });

  it("rejects an empty tld list with -32602", () => {
    expect(() => buildArgv("alias_add", { name: "db", port: 5432, tld: [] })).toThrow(
      expect.objectContaining({ code: -32602 })
    );
  });

  it.each([null, 123])("rejects upstream %j before launching the CLI", async (upstream) => {
    expect(() => buildArgv("alias_add", { name: "db", port: 5432, upstream })).toThrow(
      expect.objectContaining({ code: -32602 })
    );
    const res = await call(["core"], "tools/call", {
      name: "alias_add",
      arguments: { name: "db", port: 5432, upstream, cwd: "/definitely/not/a/real/dir" },
    });
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain("upstream must be a string");
  });

  it("rejects --foreground for proxy start with -32602", () => {
    expect(() => buildArgv("proxy_start", { extraArgs: ["--foreground"] })).toThrow(
      expect.objectContaining({ code: -32602 })
    );
  });

  it("rejects noHttpRedirect with redirectPort with -32602", () => {
    expect(() => buildArgv("proxy_start", { noHttpRedirect: true, redirectPort: 8080 })).toThrow(
      expect.objectContaining({ code: -32602 })
    );
  });

  it.each([0, -1, 1.5, "60", 2_147_484])(
    "rejects idleExitAfter %j with -32602",
    (idleExitAfter) => {
      expect(() => buildArgv("proxy_start", { idleExit: true, idleExitAfter })).toThrow(
        expect.objectContaining({ code: -32602 })
      );
    }
  );
});

describe("profiles", () => {
  it("parses the tools flag", () => {
    expect(parseToolsFlag(" core, ,proxy ")).toEqual(["core", "proxy"]);
    expect(parseToolsFlag("full")).toEqual(["all"]);
    expect(parseToolsFlag("default")).toEqual(["core"]);
    expect(() => parseToolsFlag("nope")).toThrow(/core/);
    expect(() => parseToolsFlag(" , ")).toThrow();
  });

  it("exposes the read-only proxy_status tool in the proxy profile", () => {
    expect(TOOLS.map((t) => t.name)).toContain("proxy_status");
    expect(PROFILES.proxy.tools).toEqual(["proxy_start", "proxy_stop", "proxy_status"]);
    expect(TOOLS.find((t) => t.name === "proxy_status")?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
  });

  it("lists only enabled tools: default excludes proxy, core,proxy includes it", async () => {
    const names = async (p: string[]) =>
      (await call(p, "tools/list")).result.tools.map((t: { name: string }) => t.name);
    const core = await names(["core"]);
    expect(core).toContain("get");
    expect(core).toContain("env");
    expect(core).not.toContain("proxy_start");
    expect(await names(["core", "proxy"])).toContain("proxy_start");
    expect(await names(["all"])).toHaveLength(TOOLS.length);
  });

  it("returns an error result for a disabled tool", async () => {
    const res = await call(["core"], "tools/call", { name: "proxy_start", arguments: {} });
    expect(res.error).toBeUndefined();
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain("not enabled");
  });
});

describe("tools/call validation", () => {
  it("names sorted unknown keys and only the tool's own fields", async () => {
    const res = await call(["core"], "tools/call", {
      name: "get",
      arguments: { zeta: 1, alpha: 2, cwd: "/tmp", timeoutMs: 5, name: "x" },
    });
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain("alpha, zeta");
    expect(res.result.content[0].text).toContain("Tool arguments: name, noWorktree, running, json");
    expect(res.result.content[0].text).not.toMatch(/Unknown argument\(s\)[^.]*cwd/);

    const list = await call(["core"], "tools/call", {
      name: "list",
      arguments: { bogus: 1 },
    });
    expect(list.result.isError).toBe(true);
    expect(list.result.content[0].text).toContain("Tool arguments: json");
  });

  it("returns -32602 for an unknown tool and -32700 for a non-JSON line", async () => {
    const unknown = await call(["core"], "tools/call", {
      name: "nope",
      arguments: {},
    });
    expect(unknown.error?.code).toBe(-32602);

    const malformed = await createServer(["core"]).handleLine("not json");
    expect(malformed).not.toBeNull();
    const parsed = JSON.parse(malformed!);
    expect(parsed.id).toBeNull();
    expect(parsed.error.code).toBe(-32700);
  });

  it("returns an error result when the child cannot spawn", async () => {
    const cwd = "/definitely/not/a/real/dir-portless-mcp";
    const res = await call(["core"], "tools/call", {
      name: "list",
      arguments: { cwd },
    });
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain(cwd);
  });

  it("rejects timeoutMs above the 32-bit maximum", async () => {
    const res = await call(["core"], "tools/call", {
      name: "list",
      arguments: { timeoutMs: 2147483648 },
    });
    expect(res.result.isError).toBe(true);
  });
});

describe("wait_ready", () => {
  it("rejects an invalid path and expectedStatus without a path", async () => {
    const path = await call(["core"], "tools/call", {
      name: "wait_ready",
      arguments: { name: "app", path: "health" },
    });
    expect(path.result.isError).toBe(true);
    expect(path.result.content[0].text).toContain('path must start with "/"');

    const status = await call(["core"], "tools/call", {
      name: "wait_ready",
      arguments: { name: "app", expectedStatus: 200 },
    });
    expect(status.result.isError).toBe(true);
    expect(status.result.content[0].text).toContain("expectedStatus requires path");
  });

  it("returns the last observed state on timeout", async () => {
    await withStateDir(async () => {
      const res = await call(["core"], "tools/call", {
        name: "wait_ready",
        arguments: { name: "missing", noWorktree: true, timeoutMs: 40 },
      });
      expect(res.result.isError).toBe(true);
      expect(res.result.structuredContent).toMatchObject({
        ready: false,
        state: "waiting_for_route",
        timedOut: true,
      });
      expect(res.result.content[0].text).toContain("waiting_for_route");
    });
  });
});

describe("initialize and tools/list", () => {
  it("echoes a supported version and falls back to the latest", async () => {
    expect(
      (await call(["core"], "initialize", { protocolVersion: "2024-11-05" })).result.protocolVersion
    ).toBe("2024-11-05");
    const res = await call(["core"], "initialize", { protocolVersion: "1999-01-01" });
    expect(res.result.protocolVersion).toBe("2025-11-25");
    expect(res.result.serverInfo.name).toBe("portless");
    expect(res.result.capabilities).toEqual({
      tools: {},
      resources: {},
      tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
      extensions: { "io.modelcontextprotocol/skills": { directoryRead: true } },
    });
  });

  it("rejects a bad cursor with -32602", async () => {
    for (const cursor of ["abc", "-1", "9999", 3]) {
      const res = await call(["core"], "tools/list", { cursor });
      expect(res.error?.code).toBe(-32602);
      expect(res.error?.message).toContain("Invalid tools/list cursor");
    }
  });
});

describe("modern protocol", () => {
  const protocol = "io.modelcontextprotocol/protocolVersion";
  const capabilities = "io.modelcontextprotocol/clientCapabilities";
  const clientInfo = "io.modelcontextprotocol/clientInfo";
  const serverInfo = "io.modelcontextprotocol/serverInfo";
  const meta = { [protocol]: "2026-07-28", [capabilities]: {} };
  const server = { name: "portless", title: "Portless", version: expect.any(String) };

  it("discovers the server with shared instructions and public caching", async () => {
    const discovered = await call(["core"], "server/discover", { _meta: meta });
    expect(discovered.result).toMatchObject({
      resultType: "complete",
      supportedVersions: ["2026-07-28"],
      capabilities: {
        tools: {},
        resources: {},
        extensions: {
          "io.modelcontextprotocol/skills": { directoryRead: true },
          "io.modelcontextprotocol/tasks": {},
          "io.modelcontextprotocol/events": { listChanged: false },
        },
      },
      cacheScope: "public",
      _meta: { [serverInfo]: server },
    });
    expect(discovered.result.ttlMs).toBe(3_600_000);
    expect(discovered.result.instructions).toContain("Portless MCP server.");
    expect(discovered.result.instructions).toBe(
      (await call(["core"], "initialize")).result.instructions
    );
  });

  it("lists deterministic tools without initialization", async () => {
    const first = await call(["core"], "tools/list", { _meta: meta });
    const second = await call(["core"], "tools/list", { _meta: meta });
    const legacy = await call(["core"], "tools/list");
    expect(first.result).toMatchObject({
      resultType: "complete",
      cacheScope: "public",
      _meta: { [serverInfo]: server },
    });
    expect(first.result.ttlMs).toBe(300_000);
    expect(first.result.tools).toEqual(second.result.tools);
    expect(first.result.tools.map((tool) => tool.name)).toEqual(
      legacy.result.tools.map((tool) => tool.name)
    );
    expect(legacy.result).not.toHaveProperty("resultType");
    expect(legacy.result).not.toHaveProperty("ttlMs");
  });

  it("adds execution only to legacy task-eligible tools", async () => {
    const modern = await call(["all"], "tools/list", { _meta: meta });
    expect(modern.result.tools.every((tool) => !("execution" in tool))).toBe(true);

    const legacy = await call(["all"], "tools/list");
    const tools = legacy.result.tools as (ToolDef & {
      execution?: { taskSupport: string };
    })[];
    const executed = tools.filter((tool) => tool.execution !== undefined);
    expect(executed.map((tool) => tool.name).sort()).toEqual([
      "doctor",
      "proxy_start",
      "prune",
      "wait_ready",
    ]);
    for (const tool of executed) expect(tool.execution).toEqual({ taskSupport: "optional" });
  });

  it.each([
    [{ name: "tools_profiles" }, false, "Active profiles"],
    [{ name: "get", arguments: { bogus: 1 } }, true, "Unknown argument"],
    [{ name: "proxy_start" }, true, "not enabled"],
    [{ name: "get", arguments: {} }, true, "name"],
    [
      { name: "list", arguments: { cwd: "/definitely/not/a/real/dir-portless-mcp" } },
      true,
      "Failed to run",
    ],
  ])("formats a stateless tool call result", async (params, isError, text) => {
    const res = await call(["core"], "tools/call", { ...params, _meta: meta });
    expect(res.result).toMatchObject({
      resultType: "complete",
      isError,
      _meta: { [serverInfo]: server },
    });
    expect(res.result.content[0].text).toContain(text);
  });

  it.each(["2027-01-01", "2025-11-25"])(
    "reports unsupported version %s with -32022",
    async (requested) => {
      const res = await call(["core"], "tools/list", {
        _meta: { [protocol]: requested, [capabilities]: {} },
      });
      expect(res.error).toEqual({
        code: -32022,
        message: "Unsupported protocol version",
        data: { supported: ["2026-07-28"], requested },
      });
    }
  );

  it.each([
    [null, "params must be an object"],
    [{}, "protocolVersion"],
    [{ _meta: {} }, "protocolVersion"],
    [{ _meta: null }, "_meta must be an object"],
    [{ _meta: [] }, "_meta must be an object"],
    [{ _meta: { [capabilities]: {} } }, "protocolVersion"],
    [{ _meta: { [protocol]: "", [capabilities]: {} } }, "protocolVersion"],
    [{ _meta: { [protocol]: 1, [capabilities]: {} } }, "protocolVersion"],
    [{ _meta: { [protocol]: "2026-07-28" } }, "clientCapabilities"],
    [{ _meta: { [protocol]: "2027-01-01" } }, "clientCapabilities"],
    [{ _meta: { [protocol]: "2026-07-28", [capabilities]: [] } }, "clientCapabilities"],
    [{ _meta: { ...meta, [clientInfo]: "bad" } }, "clientInfo"],
    [{ _meta: { ...meta, [clientInfo]: { name: "only-name" } } }, "clientInfo"],
  ])("rejects invalid modern parameters", async (params, message) => {
    const res = await call(["core"], "server/discover", params);
    expect(res.error?.code).toBe(-32602);
    expect(res.error?.message).toContain(message);
  });

  it("rejects modern requests without jsonrpc 2.0 and modern JSON-RPC batches", async () => {
    const serverInstance = createServer(["core"]);
    const badJsonRpc = await serverInstance.handleLine(
      JSON.stringify({ jsonrpc: "1.0", id: 1, method: "server/discover", params: { _meta: meta } })
    );
    expect(JSON.parse(badJsonRpc!).error.code).toBe(-32600);

    const modernBatch = await serverInstance.handleLine(
      JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "shutdown" },
        { jsonrpc: "2.0", id: 2, method: "server/discover", params: { _meta: meta } },
      ])
    );
    expect(JSON.parse(modernBatch!)).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "JSON-RPC batches are not supported in MCP 2026-07-28" },
    });
    expect(serverInstance.shutdown).toBe(false);
  });

  it.each([null, 1.5, true])("rejects invalid modern request IDs", async (id) => {
    const reply = await createServer(["core"]).handleLine(
      JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list", params: { _meta: meta } })
    );
    expect(JSON.parse(reply!)).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request: id must be a string or integer" },
    });
  });

  it.each(["initialize", "ping"])("rejects removed modern method %s", async (method) => {
    const res = await call(["core"], method, { _meta: meta });
    expect(res.error).toEqual({ code: -32601, message: `Method not found: ${method}` });
  });

  it("keeps modern notifications silent", async () => {
    const instance = createServer(["core"]);
    expect(
      await instance.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { _meta: meta },
        })
      )
    ).toBeNull();
    expect(
      await instance.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: "non-object",
        })
      )
    ).toBeNull();
  });

  it("formats shutdown and changes server state", async () => {
    const instance = createServer(["core"]);
    const reply = await instance.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "shutdown",
        method: "shutdown",
        params: { _meta: meta },
      })
    );
    expect(JSON.parse(reply!).result).toEqual({
      resultType: "complete",
      _meta: { [serverInfo]: server },
    });
    expect(instance.shutdown).toBe(true);
  });
});

describe("MCP tasks", () => {
  const modernMeta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const tasksMeta = {
    ...modernMeta,
    "io.modelcontextprotocol/clientCapabilities": {
      extensions: { "io.modelcontextprotocol/tasks": {} },
    },
  };

  it("returns a task after the grace window and completes with the tool error", async () => {
    await withStateDir(async () => {
      const server = createServer(["core"], { taskGraceMs: 0 });
      const created = await request(server, "tools/call", {
        _meta: tasksMeta,
        name: "wait_ready",
        arguments: { name: "missing", noWorktree: true, timeoutMs: 200 },
      });
      expect(created!.result).toMatchObject({ resultType: "task", status: "working" });
      const taskId = created!.result.taskId;
      const working = await request(server, "tasks/get", { _meta: tasksMeta, taskId });
      expect(working!.result.status).toBe("working");

      const done = await waitForTask(server, taskId, { _meta: tasksMeta });
      expect(done.result).toMatchObject({
        status: "completed",
        result: { resultType: "complete", isError: true },
      });
      expect(done.result.result?.content?.[0].text).toContain("waiting_for_route");
    });
  });

  it("requires the tasks client capability for modern task methods", async () => {
    const res = await request(createServer(["core"]), "tasks/get", {
      _meta: modernMeta,
      taskId: "missing",
    });
    expect(res!.error?.code).toBe(-32021);
  });

  it("cancels cooperatively and rejects modern tasks/result and tasks/list", async () => {
    await withStateDir(async () => {
      const server = createServer(["core"], { taskGraceMs: 0 });
      const created = await request(server, "tools/call", {
        _meta: tasksMeta,
        name: "wait_ready",
        arguments: { name: "missing", noWorktree: true, timeoutMs: 5_000 },
      });
      const taskId = created!.result.taskId;

      const cancelled = await request(server, "tasks/cancel", { _meta: tasksMeta, taskId });
      expect(cancelled!.result).toMatchObject({ resultType: "complete" });
      const again = await request(server, "tasks/cancel", { _meta: tasksMeta, taskId });
      expect(again!.result).toMatchObject({ resultType: "complete" });
      const cancelledTask = await request(server, "tasks/get", { _meta: tasksMeta, taskId });
      expect(cancelledTask!.result.status).toBe("cancelled");

      for (const method of ["tasks/result", "tasks/list"]) {
        const res = await request(server, method, { _meta: tasksMeta, taskId });
        expect(res!.error?.code).toBe(-32601);
      }
    });
  });

  it("acknowledges subscriptions and emits task notifications", async () => {
    await withStateDir(async () => {
      const emitted: Record<string, unknown>[] = [];
      const server = createServer(["core"], { taskGraceMs: 0, emit: (m) => emitted.push(m) });
      const created = await request(server, "tools/call", {
        _meta: tasksMeta,
        name: "wait_ready",
        arguments: { name: "missing", noWorktree: true, timeoutMs: 100 },
      });
      const taskId = created!.result.taskId;

      const subscription = await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 42,
          method: "subscriptions/listen",
          params: { _meta: tasksMeta, notifications: { taskIds: [taskId] } },
        })
      );
      expect(subscription).toBeNull();
      const acknowledged = emitted.find(
        (m) => m.method === "notifications/subscriptions/acknowledged"
      );
      expect(acknowledged).toMatchObject({
        params: {
          _meta: { "io.modelcontextprotocol/subscriptionId": 42 },
          notifications: { taskIds: [taskId] },
        },
      });
      await waitUntil(() => emitted.some((m) => m.method === "notifications/tasks"));
      expect(emitted.find((m) => m.method === "notifications/tasks")).toMatchObject({
        params: {
          taskId,
          status: "completed",
          _meta: { "io.modelcontextprotocol/subscriptionId": 42 },
        },
      });
    });
  });

  it("unsubscribes and cancels grace tasks without leaking tasks", async () => {
    await withStateDir(async () => {
      const server = createServer(["core"], { taskGraceMs: 1_000 });
      const pending = server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: {
            _meta: tasksMeta,
            name: "wait_ready",
            arguments: { name: "missing", noWorktree: true, timeoutMs: 5_000 },
          },
        })
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 7 },
        })
      );
      expect(await pending).toBeNull();
      expect((await request(server, "tasks/list", {}))!.result.tasks).toEqual([]);

      const emitted: Record<string, unknown>[] = [];
      const subscribed = createServer(["core"], { taskGraceMs: 0, emit: (m) => emitted.push(m) });
      const created = await request(subscribed, "tools/call", {
        _meta: tasksMeta,
        name: "wait_ready",
        arguments: { name: "missing", noWorktree: true, timeoutMs: 1_000 },
      });
      const taskId = created!.result.taskId;
      await subscribed.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 88,
          method: "subscriptions/listen",
          params: { _meta: tasksMeta, notifications: { taskIds: [taskId] } },
        })
      );
      await subscribed.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 88 },
        })
      );
      await waitForTask(subscribed, taskId, { _meta: tasksMeta });
      expect(emitted.some((m) => m.method === "notifications/tasks")).toBe(false);
    });
  });

  it("supports legacy task creation, results, failure, and terminal cancel", async () => {
    await withStateDir(async (dir) => {
      const backend = net.createServer();
      const port = await listen(backend);
      try {
        await new RouteStore(dir).register({
          hostnames: ["app.localhost"],
          pid: process.pid,
          port,
        });
        const server = createServer(["core"]);
        await request(server, "initialize", { protocolVersion: "2025-11-25" });

        const created = await request(server, "tools/call", {
          name: "wait_ready",
          arguments: { name: "app", noWorktree: true, timeoutMs: 2_000 },
          task: { ttl: 5_000 },
        });
        expect(created!.result).toMatchObject({ task: { status: "working" } });
        const taskId = created!.result.task.taskId;
        const listed = await request(server, "tasks/list", {});
        expect(listed!.result.tasks.map((t) => t.taskId)).toContain(taskId);

        const result = await request(server, "tasks/result", { taskId });
        expect(result!.result).toMatchObject({ _meta: { [META_RELATED_TASK]: { taskId } } });
        expect((await request(server, "tasks/cancel", { taskId }))!.error?.code).toBe(-32602);

        const rejected = await request(server, "tools/call", {
          name: "get",
          arguments: { name: "app" },
          task: {},
        });
        expect(rejected!.error?.code).toBe(-32601);

        const failing = await request(server, "tools/call", {
          name: "wait_ready",
          arguments: { name: "missing", noWorktree: true, timeoutMs: 80 },
          task: { ttl: 5_000 },
        });
        const failed = await waitForTask(server, failing!.result.task.taskId);
        expect(failed.result.status).toBe("failed");
        const failedResult = await request(server, "tasks/result", {
          taskId: failed.result.taskId,
        });
        expect(failedResult!.result).toMatchObject({
          isError: true,
          structuredContent: { ready: false, state: "waiting_for_route", timedOut: true },
          _meta: { [META_RELATED_TASK]: { taskId: failed.result.taskId } },
        });

        const older = createServer(["core"]);
        await request(older, "initialize", { protocolVersion: "2025-06-18" });
        const olderTools = (await request(older, "tools/list", {}))!.result.tools as Array<{
          execution?: unknown;
        }>;
        expect(olderTools.every((tool) => tool.execution === undefined)).toBe(true);
        expect((await request(older, "tasks/list", {}))!.error?.code).toBe(-32601);
      } finally {
        await closeServer(backend);
      }
    });
  });
});

describe("elicitation over MCP", () => {
  const modernElicitMeta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {
      elicitation: { form: {} },
    },
  };
  const modernPlainMeta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const legacyCapabilities = { elicitation: { form: {} } };

  function confirmation(reply: McpReply) {
    const entries = Object.entries(reply.result.inputRequests ?? {});
    expect(entries).toHaveLength(1);
    return { key: entries[0][0], request: entries[0][1], state: reply.result.requestState! };
  }

  it("round-trips MRTR state and only applies an accepted alias_remove", async () => {
    await withStateDir(async (dir) => {
      await registerAlias(dir, "db");
      const server = createServer(["core"]);
      const invoke = (extra: Record<string, unknown> = {}) =>
        request(server, "tools/call", {
          _meta: modernElicitMeta,
          name: "alias_remove",
          arguments: { name: "db" },
          ...extra,
        });

      const initial = await invoke();
      expect(initial!.result.resultType).toBe("input_required");
      const first = confirmation(initial!);
      expect(first.request.method).toBe("elicitation/create");
      expect(first.request.params).toMatchObject({ mode: "form" });
      expect(first.state).toEqual(expect.any(String));
      expect(hasAlias(dir, "db")).toBe(true);

      const tampered = await invoke({ requestState: tamperRequestState(first.state) });
      expect(tampered!.error?.code).toBe(-32602);

      const refreshed = await invoke({ requestState: first.state });
      const second = confirmation(refreshed!);
      expect(second.state).not.toBe(first.state);
      expect(hasAlias(dir, "db")).toBe(true);

      const declined = await invoke({
        requestState: second.state,
        inputResponses: { [second.key]: { action: "decline" } },
      });
      expect(declined!.result).toMatchObject({
        isError: true,
        structuredContent: { elicitation: { decision: "decline" } },
      });
      expect(hasAlias(dir, "db")).toBe(true);

      const replay = await invoke({
        requestState: second.state,
        inputResponses: { [second.key]: { action: "accept", content: { approve: true } } },
      });
      expect(replay!.error?.code).toBe(-32602);

      const cancelStart = confirmation((await invoke())!);
      const cancelled = await invoke({
        requestState: cancelStart.state,
        inputResponses: { [cancelStart.key]: { action: "cancel" } },
      });
      expect(cancelled!.result).toMatchObject({
        isError: true,
        structuredContent: { elicitation: { decision: "cancel" } },
      });
      expect(hasAlias(dir, "db")).toBe(true);

      const acceptStart = confirmation((await invoke())!);
      const accepted = await withCliEntry(() =>
        invoke({
          requestState: acceptStart.state,
          inputResponses: {
            [acceptStart.key]: { action: "accept", content: { approve: true } },
          },
        })
      );
      expect(accepted!.result.resultType).toBe("complete");
      expect(accepted!.result.isError).toBe(false);
      expect(hasAlias(dir, "db")).toBe(false);
    });
  });

  it("requires elicitation when configured", async () => {
    const modern = createServer(["core"], { requireElicitation: true });
    const modernRes = await request(modern, "tools/call", {
      _meta: modernPlainMeta,
      name: "alias_remove",
      arguments: { name: "db" },
    });
    expect(modernRes!.error).toMatchObject({
      code: -32021,
      data: { requiredCapabilities: { elicitation: { form: {} } } },
    });

    const legacy = createServer(["core"], { requireElicitation: true });
    await request(legacy, "initialize", { protocolVersion: "2025-11-25" });
    const legacyRes = await request(legacy, "tools/call", {
      name: "alias_remove",
      arguments: { name: "db" },
    });
    expect(legacyRes!.result).toMatchObject({
      isError: true,
      structuredContent: { elicitation: { decision: "unsupported" } },
    });

    const prevLan = process.env.PORTLESS_LAN;
    process.env.PORTLESS_LAN = "1";
    try {
      const netModern = createServer(["proxy"], {
        elicitCategories: new Set<ElicitationCategory>(["network"]),
        requireElicitation: true,
      });
      const inheritedModern = await request(netModern, "tools/call", {
        _meta: modernPlainMeta,
        name: "proxy_start",
        arguments: {},
      });
      expect(inheritedModern!.error?.code).toBe(-32021);

      const netLegacy = createServer(["proxy"], {
        elicitCategories: new Set<ElicitationCategory>(["network"]),
        requireElicitation: true,
      });
      await request(netLegacy, "initialize", { protocolVersion: "2025-11-25" });
      const inheritedLegacy = await request(netLegacy, "tools/call", {
        name: "proxy_start",
        arguments: {},
      });
      expect(inheritedLegacy!.result).toMatchObject({
        isError: true,
        structuredContent: { elicitation: { decision: "unsupported" } },
      });

      const forbidden = await request(netModern, "tools/call", {
        _meta: modernElicitMeta,
        name: "proxy_start",
        arguments: { extraArgs: ["--", "--lan-ip-auto", "192.168.1.5"] },
      });
      expect(forbidden!.result.isError).toBe(true);
      expect(forbidden!.result.content[0].text).toContain("--lan-ip-auto");

      const portOverride = await request(netModern, "tools/call", {
        _meta: modernElicitMeta,
        name: "proxy_stop",
        arguments: { port: 9999, extraArgs: ["--port", "1355"] },
      });
      expect(portOverride!.result.isError).toBe(true);
      expect(portOverride!.result.content[0].text).toContain("--port");
    } finally {
      if (prevLan === undefined) delete process.env.PORTLESS_LAN;
      else process.env.PORTLESS_LAN = prevLan;
    }
  });

  it("does not classify idle exit as network exposure", async () => {
    await withStateDir(async () => {
      const keys = [
        "PORTLESS_IDLE_EXIT",
        "PORTLESS_IDLE_EXIT_AFTER",
        "PORTLESS_LAN",
        "PORTLESS_LAN_IP",
        "PORTLESS_BIND_ALL",
      ] as const;
      const previous = keys.map((key) => process.env[key]);
      for (const key of keys) delete process.env[key];
      process.env.PORTLESS_IDLE_EXIT_AFTER = "30";
      try {
        expect(classifyElicitation("proxy_start", { idleExit: true })).toBeNull();
      } finally {
        keys.forEach((key, index) => {
          const value = previous[index];
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        });
      }
    });
  });

  it("answers legacy elicitation/create over stdio for decline and accept", async () => {
    await withStateDir(async (dir) => {
      await registerAlias(dir, "db");
      const emitted: Record<string, unknown>[] = [];
      const server = createServer(["core"], { emit: (message) => emitted.push(message) });
      await request(server, "initialize", {
        protocolVersion: "2025-11-25",
        capabilities: legacyCapabilities,
      });

      const pending = server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "alias_remove", arguments: { name: "db" } },
        })
      );
      await waitUntil(() => emitted.some((message) => message.method === "elicitation/create"));
      const ask = emitted.find((message) => message.method === "elicitation/create") as {
        id: string;
        params: { message: string };
      };
      expect(ask.params.message).toContain('the alias "db"');
      await server.handleLine(
        JSON.stringify({ jsonrpc: "2.0", id: ask.id, result: { action: "decline" } })
      );
      const declined = JSON.parse((await pending)!) as McpReply;
      expect(declined.result).toMatchObject({
        isError: true,
        structuredContent: { elicitation: { decision: "decline" } },
      });
      expect(hasAlias(dir, "db")).toBe(true);

      const before = emitted.length;
      const accepted = await withCliEntry(async () => {
        const nextPending = server.handleLine(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "alias_remove", arguments: { name: "db" } },
          })
        );
        await waitUntil(() =>
          emitted.slice(before).some((message) => message.method === "elicitation/create")
        );
        const nextAsk = emitted
          .slice(before)
          .find((message) => message.method === "elicitation/create") as { id: string };
        await server.handleLine(
          JSON.stringify({
            jsonrpc: "2.0",
            id: nextAsk.id,
            result: { action: "accept", content: { approve: true } },
          })
        );
        return JSON.parse((await nextPending)!) as McpReply;
      });
      expect(accepted.result.isError).toBe(false);
      expect(hasAlias(dir, "db")).toBe(false);
    });
  });

  it("links legacy task elicitation to its task", async () => {
    await withStateDir(async () => {
      const emitted: Record<string, unknown>[] = [];
      const server = createServer(["all"], { emit: (message) => emitted.push(message) });
      await request(server, "initialize", {
        protocolVersion: "2025-11-25",
        capabilities: legacyCapabilities,
      });
      const created = await request(server, "tools/call", {
        name: "prune",
        arguments: {},
        task: { ttl: 5_000 },
      });
      const taskId = created!.result.task.taskId;
      await waitUntil(() => emitted.some((message) => message.method === "elicitation/create"));
      const ask = emitted.find((message) => message.method === "elicitation/create") as {
        id: string;
        params: { _meta?: Record<string, { taskId?: string }> };
      };
      expect(ask.params._meta?.[META_RELATED_TASK]).toEqual({ taskId });
      await server.handleLine(
        JSON.stringify({ jsonrpc: "2.0", id: ask.id, result: { action: "decline" } })
      );
      const failed = await waitForTask(server, taskId);
      expect(failed.result.status).toBe("failed");
    });
  });

  it("cancels pending elicitation/create immediately on notifications/cancelled", async () => {
    await withStateDir(async (dir) => {
      await new RouteStore(dir).register({ hostnames: ["db.localhost"], port: 5432, pid: 0 });
      const emitted: Record<string, unknown>[] = [];
      const server = createServer(["all"], {
        elicitationTimeoutMs: 30_000,
        emit: (message) => emitted.push(message),
      });
      await request(server, "initialize", {
        protocolVersion: "2025-11-25",
        capabilities: legacyCapabilities,
      });

      const startedAt = Date.now();
      const pendingCall = request(server, "tools/call", {
        name: "alias_remove",
        arguments: { name: "db" },
      });
      await waitUntil(() => emitted.some((message) => message.method === "elicitation/create"));
      const directAsk = emitted.find((message) => message.method === "elicitation/create") as {
        id: string;
      };
      await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: directAsk.id },
        })
      );
      const cancelledDirect = await pendingCall;
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(cancelledDirect!.result).toMatchObject({
        isError: true,
        structuredContent: { elicitation: { decision: "cancel" } },
      });
      expect(hasAlias(dir, "db")).toBe(true);

      emitted.length = 0;
      const taskStartedAt = Date.now();
      const created = await request(server, "tools/call", {
        name: "prune",
        arguments: {},
        task: { ttl: 30_000 },
      });
      const taskId = created!.result.task.taskId;
      await waitUntil(() => emitted.some((message) => message.method === "elicitation/create"));
      const taskAsk = emitted.find((message) => message.method === "elicitation/create") as {
        id: string;
      };
      await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: taskAsk.id },
        })
      );
      const taskDone = await waitForTask(server, taskId);
      expect(Date.now() - taskStartedAt).toBeLessThan(2_000);
      expect(taskDone.result.status).toBe("failed");
      const taskResult = await request(server, "tasks/result", { taskId });
      expect(taskResult!.result).toMatchObject({
        isError: true,
        structuredContent: { elicitation: { decision: "cancel" } },
      });
    });
  });

  it("does not elicit non-gated calls or empty categories", async () => {
    await withStateDir(async (dir) => {
      await withCliEntry(async () => {
        const server = createServer(["core"]);
        const added = await request(server, "tools/call", {
          _meta: modernElicitMeta,
          name: "alias_add",
          arguments: { name: "db", port: 5432 },
        });
        expect(added!.result.inputRequests).toBeUndefined();
        expect(added!.result.isError).toBe(false);
        expect(hasAlias(dir, "db")).toBe(true);

        const listed = await request(server, "tools/call", {
          _meta: modernElicitMeta,
          name: "list",
          arguments: {},
        });
        expect(listed!.result.inputRequests).toBeUndefined();

        const bypass = createServer(["core"], { elicitCategories: new Set<ElicitationCategory>() });
        const removed = await request(bypass, "tools/call", {
          _meta: modernElicitMeta,
          name: "alias_remove",
          arguments: { name: "db" },
        });
        expect(removed!.result.inputRequests).toBeUndefined();
        expect(removed!.result.isError).toBe(false);
      });
      expect(hasAlias(dir, "db")).toBe(false);
    });
  });
});

describe("events over MCP", () => {
  const modern = {
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  };

  it("lists route and readiness events with poll and push delivery", async () => {
    const listed = await call(["core"], "events/list", modern);
    expect(listed.result.resultType).toBe("complete");
    const events = listed.result.events as Array<{ name: string; delivery: string[] }>;
    expect(events.map((event) => event.name)).toEqual(["route_changed", "app_readiness_changed"]);
    for (const event of events) expect(event.delivery).toEqual(["poll", "push"]);
  });

  it("polls real route additions and removals and truncates unknown cursors", async () => {
    await withStateDir(async (dir) => {
      const server = createServer(["core"]);
      const first = await request(server, "events/poll", {
        ...modern,
        name: "route_changed",
      });
      expect(first!.result).toMatchObject({
        resultType: "complete",
        events: [],
        truncated: false,
      });
      const start = first!.result.cursor!;

      await new RouteStore(dir).register({
        hostnames: ["app.localhost"],
        pid: process.pid,
        port: 3000,
      });
      const added = await request(server, "events/poll", {
        ...modern,
        name: "route_changed",
        cursor: start,
      });
      expect(added!.result.events).toContainEqual(
        expect.objectContaining({
          name: "route_changed",
          data: expect.objectContaining({ change: "added", hostname: "app.localhost" }),
        })
      );
      const addedCursor = added!.result.cursor!;

      new RouteStore(dir).remove(["app.localhost"], process.pid);
      const removed = await request(server, "events/poll", {
        ...modern,
        name: "route_changed",
        cursor: addedCursor,
      });
      expect(removed!.result.events).toContainEqual(
        expect.objectContaining({
          name: "route_changed",
          data: expect.objectContaining({ change: "removed", hostname: "app.localhost" }),
        })
      );

      const unknown = await request(server, "events/poll", {
        ...modern,
        name: "route_changed",
        cursor: "evt_999",
      });
      expect(unknown!.result).toMatchObject({ resultType: "complete", truncated: true });
    });
  });

  it("streams route events and stops on cancellation", async () => {
    await withStateDir(async (dir) => {
      const emitted: Record<string, unknown>[] = [];
      const server = createServer(["core"], { emit: (message) => emitted.push(message) });
      const reply = await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 9,
          method: "events/stream",
          params: { ...modern, name: "route_changed", cursor: null },
        })
      );
      expect(reply).toBeNull();
      const active = emitted.find((message) => message.method === "notifications/events/active") as
        | { params: { cursor: string } }
        | undefined;
      expect(active).toMatchObject({
        params: {
          cursor: expect.any(String),
          _meta: { "io.modelcontextprotocol/subscriptionId": 9 },
        },
      });
      const initialCursor = active!.params.cursor;

      await new RouteStore(dir).register({
        hostnames: ["app.localhost"],
        pid: process.pid,
        port: 3000,
      });
      await waitUntil(() =>
        emitted.some((message) => message.method === "notifications/events/event")
      );
      expect(
        emitted.find((message) => message.method === "notifications/events/event")
      ).toMatchObject({
        params: {
          name: "route_changed",
          data: { change: "added", hostname: "app.localhost" },
          _meta: { "io.modelcontextprotocol/subscriptionId": 9 },
        },
      });

      const before = emitted.length;
      await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 9 },
        })
      );
      new RouteStore(dir).remove(["app.localhost"], process.pid);
      const after = await request(server, "events/poll", {
        ...modern,
        name: "route_changed",
        cursor: initialCursor,
      });
      expect(after!.result.events).toContainEqual(
        expect.objectContaining({
          name: "route_changed",
          data: expect.objectContaining({ change: "removed", hostname: "app.localhost" }),
        })
      );
      expect(emitted.length).toBe(before);
    });
  });

  it("rejects unsupported, unknown, and legacy event requests", async () => {
    const server = createServer(["core"]);
    for (const method of ["events/subscribe", "events/unsubscribe"]) {
      const res = await request(server, method, modern);
      expect(res!.error?.code).toBe(-32026);
    }
    const unknown = await request(server, "events/poll", {
      ...modern,
      name: "unknown",
    });
    expect(unknown!.error?.code).toBe(-32023);

    const legacy = createServer(["core"]);
    const initialized = await request(legacy, "initialize", { protocolVersion: "2025-11-25" });
    const extensions = (
      initialized!.result.capabilities as { extensions?: Record<string, unknown> }
    ).extensions;
    expect(extensions?.["io.modelcontextprotocol/events"]).toBeUndefined();
    const legacyList = await request(legacy, "events/list", {});
    expect(legacyList!.error?.code).toBe(-32601);
  });
});

describe("skills over MCP", () => {
  const SKILL_NAMES = ["oauth", "portless"] as const;
  const skillsExtension = { "io.modelcontextprotocol/skills": { directoryRead: true } };
  const modern = {
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  };
  const skillUri = (name: string) => `skill://${name}/SKILL.md`;
  function checkout(name: string) {
    const text = fs.readFileSync(path.join(SKILLS_DIR, name, "SKILL.md"), "utf8");
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    const frontmatter = parseYaml(match![1]) as {
      name: string;
      description: string;
    };
    return { text, frontmatter, uri: skillUri(name) };
  }
  it("advertises skills on modern discovery and 2025-11-25 initialize only", async () => {
    const legacyCapabilities = {
      tools: {},
      resources: {},
      tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
      extensions: skillsExtension,
    };
    const modernCapabilities = {
      tools: {},
      resources: {},
      extensions: {
        ...skillsExtension,
        "io.modelcontextprotocol/tasks": {},
        "io.modelcontextprotocol/events": { listChanged: false },
      },
    };
    expect((await call(["core"], "server/discover", modern)).result.capabilities).toEqual(
      modernCapabilities
    );
    expect(
      (await call(["core"], "initialize", { protocolVersion: "2025-11-25" })).result.capabilities
    ).toEqual(legacyCapabilities);
    expect(
      (await call(["core"], "initialize", { protocolVersion: "2025-06-18" })).result.capabilities
    ).toEqual({ tools: {}, resources: {} });
    expect((await call(["core"], "skills/list")).result).toMatchObject({
      resultType: "complete",
      cacheScope: "public",
      ttlMs: expect.any(Number),
    });
  });
  it("round-trips manifests and exact checkout bytes", async () => {
    const listed = await call(["core"], "skills/list", modern);
    expect(listed.result.skills.map((skill) => skill.uri).sort()).toEqual(
      SKILL_NAMES.map(skillUri).sort()
    );
    for (const name of SKILL_NAMES) {
      const { text, frontmatter, uri } = checkout(name);
      const digest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
      const resources = [{ uri, digest, size: Buffer.byteLength(text) }];
      const entry = { uri, frontmatter, resources };
      expect(listed.result.skills.find((skill) => skill.uri === uri)).toEqual(entry);
      expect((await call(["core"], "skills/get", { ...modern, uri })).result.skill).toEqual(entry);
      expect((await call(["core"], "resources/read", { ...modern, uri })).result.contents).toEqual([
        { uri, mimeType: "text/markdown", text },
      ]);
    }
    const resources = await call(["diagnostics"], "resources/list");
    const resourceUris = resources.result.resources.map(({ uri }) => uri).sort();
    expect(resourceUris).toEqual(SKILL_NAMES.map(skillUri));
    const legacyRead = await call(["core"], "resources/read", { uri: skillUri("oauth") });
    expect(legacyRead.result).not.toHaveProperty("resultType");
  });
  it("reads skill directories and returns no resource templates", async () => {
    expect(
      (await call(["core"], "resources/directory/read", { ...modern, uri: "skill://oauth" })).result
    ).toMatchObject({
      resultType: "complete",
      resources: [{ uri: skillUri("oauth"), name: "SKILL.md", mimeType: "text/markdown" }],
    });
    expect((await call(["core"], "resources/templates/list", modern)).result).toMatchObject({
      resultType: "complete",
      resourceTemplates: [],
    });
  });
  it.each([
    ["skills/get", { uri: "skill://missing/SKILL.md" }],
    ["skills/get", { uri: "skill://oauth/../portless/SKILL.md" }],
    ["resources/read", { uri: "skill://missing/SKILL.md" }],
    ["resources/directory/read", { uri: skillUri("oauth") }],
    ["resources/directory/read", { uri: "skill://missing" }],
    ["skills/list", { cursor: "abc" }],
    ["skills/list", { cursor: 3 }],
  ])("rejects invalid %s input %j", async (method, params) => {
    expect((await call(["core"], method, { ...modern, ...params })).error?.code).toBe(-32602);
  });
});

describe("JSON-RPC batches", () => {
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
  const notification = { jsonrpc: "2.0", method: "notifications/initialized" };

  it("answers requests in order", async () => {
    const reply = await createServer(["core"]).handleLine(JSON.stringify([ping, list]));
    expect(reply).not.toBeNull();
    const responses = JSON.parse(reply!);
    expect(responses.map((response: { id: number }) => response.id)).toEqual([1, 2]);
    expect(responses[0].result).toEqual({});
    expect(responses[1].result.tools.map((tool: ToolDef) => tool.name)).toContain("get");
  });

  it("wraps a single response in an array", async () => {
    const reply = await createServer(["core"]).handleLine(JSON.stringify([ping]));
    expect(reply).not.toBeNull();
    expect(JSON.parse(reply!)).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }]);
  });

  it("omits notifications from responses", async () => {
    const reply = await createServer(["core"]).handleLine(
      JSON.stringify([notification, ping, notification])
    );
    expect(reply).not.toBeNull();
    expect(JSON.parse(reply!)).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }]);
  });

  it("returns null for a notification-only batch", async () => {
    expect(await createServer(["core"]).handleLine(JSON.stringify([notification]))).toBeNull();
  });

  it("rejects an empty batch with one error object", async () => {
    const reply = await createServer(["core"]).handleLine("[]");
    expect(reply).not.toBeNull();
    expect(JSON.parse(reply!)).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    });
  });

  it("reports invalid entries and answers following requests", async () => {
    const reply = await createServer(["core"]).handleLine(JSON.stringify([null, {}, ping]));
    expect(reply).not.toBeNull();
    expect(JSON.parse(reply!)).toEqual([
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
      { jsonrpc: "2.0", id: 1, result: {} },
    ]);
  });
});

describe("toToolResult", () => {
  it("appends stderr, flags non-zero exit, and fills empty output", () => {
    const ok = toToolResult({ exitCode: 0, stdout: "hi\n", stderr: "" });
    expect(ok.content[0].text).toBe("hi");
    expect(ok.isError).toBe(false);

    const bad = toToolResult({ exitCode: 1, stdout: "out", stderr: "boom\n" });
    expect(bad.content[0].text).toBe("out\n\nstderr:\nboom");
    expect(bad.isError).toBe(true);
    expect(bad.structuredContent.exitCode).toBe(1);

    expect(toToolResult({ exitCode: 0, stdout: "", stderr: "" }).content[0].text).toBe(
      "(no output)"
    );
  });
});

/** Commands in `portless --help` that deliberately have no MCP tool. */
const OMITTED_COMMANDS: Record<string, string> = {
  portless: "zero-arg and named mode run foreground dev servers",
  "portless run": "runs a foreground dev server",
  "portless compose up": "runs Docker Compose, often in the foreground",
  "portless completion": "generates shell setup scripts",
  "portless mcp": "the MCP server itself",
  "portless service install": "may prompt for sudo",
  "portless trust": "may prompt for sudo",
  "portless trust --device": "serves the CA in the foreground for ten minutes",
  "portless clean": "may prompt for sudo",
  "portless hosts sync": "may prompt for sudo",
  "portless hosts clean": "may prompt for sudo",
};

/** Leading command words and flags of a help line or argv, e.g. "alias --remove". */
function commandWords(tokens: string[]): string[] {
  const words: string[] = [];
  for (const token of tokens) {
    if (!/^(--)?[a-z][a-z-]*$/.test(token)) break;
    words.push(token);
  }
  return words;
}

function commandOf(tool: ToolDef): string[] {
  return commandWords(buildArgv(tool.name, sampleArgs(tool, true)));
}

/** Tokens from setting each typed option on its own, so exclusive options never combine. */
function emittedTokens(owner: ToolDef): string[] {
  const required = sampleArgs(owner, true);
  const full = sampleArgs(owner, false);
  const tokens: string[] = [];
  for (const key of Object.keys(owner.inputSchema.properties)) {
    if (["cwd", "extraArgs", "timeoutMs"].includes(key)) continue;
    tokens.push(...buildArgv(owner.name, { ...required, [key]: full[key] }));
  }
  return tokens;
}

function cliHelp(...args: string[]): string[] {
  const env: Record<string, string | undefined> = { ...process.env, NO_COLOR: "1" };
  delete env.PNPM_SCRIPT_SRC_DIR;
  if (env.npm_command === "exec") delete env.npm_command;
  const res = spawnSync(process.execPath, [CLI_PATH, ...args, "--help"], {
    encoding: "utf-8",
    timeout: 10_000,
    env,
  });
  return res.stdout.split("\n").map((line) => line.trim());
}

describe("CLI coverage", () => {
  it("documents the lazy start 503 in portless mcp --help", () => {
    const help = cliHelp("mcp").join(" ");
    expect(help).toContain("--lazy route answers 503 with error starting and Retry-After: 1");
  });

  it("maps every command in portless --help to a tool or an omission", () => {
    const help = cliHelp();
    const start = help.indexOf("Usage:");
    const tools = new Set(CHILD_TOOLS.map((t) => ["portless", ...commandOf(t)].join(" ")));
    for (const line of help.slice(start + 1, help.indexOf("", start))) {
      const command = ["portless", ...commandWords(line.split(/\s+/).slice(1))].join(" ");
      expect(
        tools.has(command) || command in OMITTED_COMMANDS,
        `"${command}" is in --help but has no MCP tool. Add one in mcp.ts or list it as omitted.`
      ).toBe(true);
    }
  });

  it("types or deliberately rejects every flag a tool's --help lists", () => {
    const pages = new Map<string, ToolDef[]>();
    for (const tool of CHILD_TOOLS) {
      const [page] = commandOf(tool);
      if (!page.startsWith("-")) pages.set(page, [...(pages.get(page) ?? []), tool]);
    }
    for (const [page, tools] of pages) {
      for (const line of cliHelp(page)) {
        const words = line.startsWith("portless ") ? commandWords(line.split(/\s+/).slice(1)) : [];
        const owner = line.startsWith("-")
          ? tools.length === 1
            ? tools[0]
            : undefined
          : tools
              .filter((t) => commandOf(t).every((word, i) => words[i] === word))
              .sort((a, b) => commandOf(b).length - commandOf(a).length)[0];
        if (!owner) continue;
        const emitted = emittedTokens(owner);
        for (const flag of line.match(/(?<=^|\s)(-p|--[a-z][a-z-]*)\b/g) ?? []) {
          const portAlias = flag === "-p" ? "--port" : flag === "--port" ? "-p" : undefined;
          if (
            flag === "--help" ||
            emitted.includes(flag) ||
            (portAlias && emitted.includes(portAlias))
          )
            continue;
          expect(
            () => buildArgv(owner.name, { ...sampleArgs(owner, true), extraArgs: [flag] }),
            `"${flag}" is in "portless ${page} --help" but the ${owner.name} tool does not handle it. Type it in mcp.ts or reject it.`
          ).toThrow();
        }
      }
    }
  });
});

describe("portless mcp end to end", () => {
  it.each(["2026-07-28", "2025-11-25", "2025-03-26"])(
    "runs the %s protocol over stdio",
    async (version) => {
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-mcp-era-"));
      const env: Record<string, string | undefined> = {
        ...process.env,
        PORTLESS_STATE_DIR: stateDir,
        PORTLESS: "0",
        NO_COLOR: "1",
      };
      delete env.PNPM_SCRIPT_SRC_DIR;
      if (env.npm_command === "exec") delete env.npm_command;
      const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const closed = new Promise<number | null>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", resolve);
      });
      const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      const iterator = lines[Symbol.asyncIterator]();
      let id = 0;
      const request = async (method: string, params: Record<string, unknown>) => {
        const requestId = ++id;
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
        const line = await iterator.next();
        expect(line.done, stderr).toBeFalsy();
        const response = JSON.parse(line.value!);
        expect(response.id).toBe(requestId);
        expect(response.error).toBeUndefined();
        return response.result;
      };
      const modern = version === "2026-07-28";
      const meta = {
        "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientCapabilities": {},
      };
      const params = modern ? { _meta: meta } : {};
      try {
        const first = await request(
          modern ? "server/discover" : "initialize",
          modern ? params : { protocolVersion: version }
        );
        if (modern) {
          expect(first.resultType).toBe("complete");
          expect(first.supportedVersions).toEqual([version]);
        } else {
          expect(first.protocolVersion).toBe(version);
          expect(first).not.toHaveProperty("resultType");
        }
        const listed = await request("tools/list", params);
        expect(listed.tools.map((tool: ToolDef) => tool.name)).toContain("get");
        const result = await request("tools/call", {
          ...params,
          name: "get",
          arguments: { name: "backend", noWorktree: true, json: true },
        });
        expect(result.isError).toBe(false);
        expect(JSON.parse(result.content[0].text)).toMatchObject({
          name: "backend",
          hostname: "backend.localhost",
          url: expect.stringContaining("backend.localhost"),
        });
        if (modern) {
          for (const response of [first, listed, result]) {
            expect(response.resultType).toBe("complete");
            expect(response._meta["io.modelcontextprotocol/serverInfo"]).toMatchObject({
              name: "portless",
              title: "Portless",
              version: expect.any(String),
            });
          }
        } else {
          expect(listed).not.toHaveProperty("resultType");
          expect(result).not.toHaveProperty("resultType");
        }
        await request("shutdown", params);
        expect(await closed, stderr).toBe(0);
        expect(stderr).toBe("");
      } finally {
        clearTimeout(timer);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        lines.close();
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    },
    30_000
  );

  it("preserves batch and single response framing over stdio", () => {
    const lines = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
      [
        { jsonrpc: "2.0", id: 2, method: "ping" },
        { jsonrpc: "2.0", id: 3, method: "tools/list" },
      ],
      { jsonrpc: "2.0", id: 4, method: "ping" },
    ];
    const env: Record<string, string | undefined> = {
      ...process.env,
      PORTLESS: "0",
      NO_COLOR: "1",
    };
    delete env.PNPM_SCRIPT_SRC_DIR;
    if (env.npm_command === "exec") delete env.npm_command;
    const out = spawnSync(process.execPath, [CLI_PATH, "mcp"], {
      input: lines.map((line) => JSON.stringify(line)).join("\n") + "\n",
      encoding: "utf-8",
      timeout: 10_000,
      env,
    });
    expect(out.status).toBe(0);
    const responses = out.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(responses).toHaveLength(3);
    expect(responses[0].id).toBe(1);
    expect(responses[0].result.protocolVersion).toBe("2025-03-26");
    expect(responses[1]).toHaveLength(2);
    expect(responses[1][0]).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
    expect(responses[1][1].id).toBe(3);
    expect(responses[1][1].result.tools.map((tool: ToolDef) => tool.name)).toContain("get");
    expect(responses[2]).toEqual({ jsonrpc: "2.0", id: 4, result: {} });
  });

  it("answers over stdio and matches the CLI output", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-mcp-"));
    const env: Record<string, string | undefined> = {
      ...process.env,
      PORTLESS_STATE_DIR: stateDir,
      NO_COLOR: "1",
    };
    delete env.PNPM_SCRIPT_SRC_DIR;
    if (env.npm_command === "exec") delete env.npm_command;

    try {
      const cli = spawnSync(process.execPath, [CLI_PATH, "get", "backend", "--no-worktree"], {
        encoding: "utf-8",
        timeout: 10_000,
        env,
      });
      const expected = cli.stdout.trim();
      expect(expected).not.toBe("");

      const lines = [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "get", arguments: { name: "backend", noWorktree: true } },
        },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "get", arguments: { name: "backend", bogus: 1 } },
        },
        { jsonrpc: "2.0", id: 4, method: "shutdown" },
      ];

      const out = await new Promise<{ stdout: string; code: number | null }>((resolve, reject) => {
        const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
          env: { ...env, PORTLESS: "0" },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("mcp server did not exit"));
        }, 20_000);
        child.stdout.on("data", (d) => (stdout += d));
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ stdout, code });
        });
        child.stdin.write(lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
      });

      const responses = out.stdout
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l));
      expect(responses.map((r) => r.id)).toEqual([1, 2, 3, 4]);
      expect(responses[1].result.content[0].text).toBe(expected);
      expect(responses[2].error).toBeUndefined();
      expect(responses[2].result.isError).toBe(true);
      expect(responses[2].result.content[0].text).toContain("bogus");
      expect(out.code).toBe(0);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }, 40_000);

  it("answers inline methods while a slow wait_ready runs", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-mcp-concurrent-"));
    const env: Record<string, string | undefined> = {
      ...process.env,
      PORTLESS_STATE_DIR: stateDir,
      PORTLESS: "0",
      NO_COLOR: "1",
    };
    delete env.PNPM_SCRIPT_SRC_DIR;
    if (env.npm_command === "exec") delete env.npm_command;
    const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const closed = new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const iterator = lines[Symbol.asyncIterator]();
    const send = (message: Record<string, unknown>) => {
      child.stdin.write(JSON.stringify(message) + "\n");
    };
    const next = async () => {
      const line = await iterator.next();
      expect(line.done, stderr).toBeFalsy();
      return JSON.parse(line.value!);
    };
    try {
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25" },
      });
      expect((await next()).id).toBe(1);

      send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "wait_ready",
          arguments: { name: "missing", noWorktree: true, timeoutMs: 1_500 },
        },
      });
      send({ jsonrpc: "2.0", id: 3, method: "ping" });
      send({ jsonrpc: "2.0", id: 4, method: "tools/list" });
      send({ jsonrpc: "2.0", id: 5, method: "tasks/get", params: { taskId: "missing" } });

      const inline = [await next(), await next(), await next()];
      expect(inline.map((response) => response.id).sort()).toEqual([3, 4, 5]);
      expect(inline.find((response) => response.id === 5).error.code).toBe(-32602);

      const slow = await next();
      expect(slow.id).toBe(2);
      expect(slow.result.structuredContent).toMatchObject({
        ready: false,
        state: "waiting_for_route",
        timedOut: true,
      });

      send({ jsonrpc: "2.0", id: 6, method: "shutdown" });
      expect((await next()).id).toBe(6);
      expect(await closed, stderr).toBe(0);
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      lines.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }, 30_000);
});
