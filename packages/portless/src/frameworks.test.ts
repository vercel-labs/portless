import { describe, it, expect, afterEach, beforeEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  bindHostFor,
  prepareCommandForPort,
  resolveCommandRuntime,
  resolveFrameworkBasename,
  resolveScriptArgForwarding,
  resolveTurboRootForwarding,
  scriptUsesPortless,
  type PrepareCommandOptions,
} from "./frameworks.js";

function prepare(argv: string[], options: PrepareCommandOptions) {
  const snapshot = [...argv];
  const prepared = prepareCommandForPort(argv, options);
  expect(argv).toEqual(snapshot);
  return prepared;
}

function prepareArgs(argv: string[], port = 4567, packageDir?: string): string[] {
  return prepare(argv, { port, ...(packageDir === undefined ? {} : { packageDir }) }).args;
}

function temporaryDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

describe("prepareCommandForPort framework flags", () => {
  let emptyDir: string;

  beforeEach(() => {
    emptyDir = temporaryDir("portless-fw-flags-");
  });

  afterEach(() => {
    removeDir(emptyDir);
  });

  const argsFor = (command: string[], port = 4567) => prepareArgs(command, port, emptyDir);

  it("injects --port, --strictPort, and --host for vite command", () => {
    expect(argsFor(["vite", "dev"])).toEqual([
      "vite",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects flags for absolute/relative vite paths", () => {
    expect(argsFor(["./node_modules/.bin/vite", "dev"], 4000)).toEqual([
      "./node_modules/.bin/vite",
      "dev",
      "--port",
      "4000",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("skips --port injection when --port is already present", () => {
    expect(argsFor(["vite", "dev", "--port", "3000"])).toEqual([
      "vite",
      "dev",
      "--port",
      "3000",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("skips injection when flags use the --flag=value form", () => {
    expect(argsFor(["vite", "dev", "--port=3000", "--host=0.0.0.0"])).toEqual([
      "vite",
      "dev",
      "--port=3000",
      "--host=0.0.0.0",
    ]);
  });

  it("skips --host injection when --host is already present", () => {
    expect(argsFor(["vite", "dev", "--host", "0.0.0.0"])).toEqual([
      "vite",
      "dev",
      "--host",
      "0.0.0.0",
      "--port",
      "4567",
      "--strictPort",
    ]);
  });

  it("skips all injection when both --port and --host are present", () => {
    expect(argsFor(["vite", "dev", "--port", "3000", "--host", "0.0.0.0"])).toEqual([
      "vite",
      "dev",
      "--port",
      "3000",
      "--host",
      "0.0.0.0",
    ]);
  });

  it("injects --port, --strictPort, and --host for vp (viteplus) command", () => {
    expect(argsFor(["vp", "dev"])).toEqual([
      "vp",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects for react-router with --strictPort", () => {
    expect(argsFor(["react-router", "dev"])).toEqual([
      "react-router",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects for vitepress dev but not build", () => {
    expect(argsFor(["vitepress", "dev", "docs"])).toEqual([
      "vitepress",
      "dev",
      "docs",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
    expect(argsFor(["vitepress", "build"])).toEqual(["vitepress", "build"]);
  });

  it("injects for rsbuild without --strictPort", () => {
    expect(argsFor(["rsbuild", "dev"])).toEqual([
      "rsbuild",
      "dev",
      "--port",
      "4567",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects for astro without --strictPort", () => {
    expect(argsFor(["astro", "dev"])).toEqual([
      "astro",
      "dev",
      "--port",
      "4567",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects for astro when a global flag precedes the subcommand", () => {
    expect(argsFor(["astro", "--root", "apps/web", "dev"])).toEqual([
      "astro",
      "--root",
      "apps/web",
      "dev",
      "--port",
      "4567",
      "--host",
      "127.0.0.1",
    ]);
    expect(argsFor(["astro", "--config", "astro.config.mjs", "preview"])).toEqual([
      "astro",
      "--config",
      "astro.config.mjs",
      "preview",
      "--port",
      "4567",
      "--host",
      "127.0.0.1",
    ]);
  });

  it.each([[["--host", "0.0.0.0"]], [["--host=0.0.0.0"]]])(
    "preserves an explicit astro host choice before the subcommand: %j",
    (hostArgs) => {
      const command = ["astro", "--root", "apps/web", ...hostArgs, "dev"];
      expect(argsFor(command)).toEqual([...command, "--port", "4567"]);
    }
  );

  it("injects astro flags before -- without treating trailing host data as an option", () => {
    expect(argsFor(["astro", "--root", "apps/web", "dev", "--", "--host=0.0.0.0"])).toEqual([
      "astro",
      "--root",
      "apps/web",
      "dev",
      "--port",
      "4567",
      "--host",
      "127.0.0.1",
      "--",
      "--host=0.0.0.0",
    ]);
  });

  it.each([
    ["--root", "dev"],
    ["--root", "preview"],
    ["--config", "dev"],
    ["--config", "preview"],
  ])("does not mistake astro %s %s for a server subcommand", (flag, value) => {
    const command = ["astro", flag, value, "build"];
    expect(prepare(command, { port: 4567, packageDir: emptyDir })).toEqual({
      args: command,
      injected: [],
    });
  });

  it.each([
    ["--root", "dev"],
    ["--root", "preview"],
    ["--config", "dev"],
    ["--config", "preview"],
  ])("recognizes astro dev after the consumed value %s %s", (flag, value) => {
    const command = ["astro", flag, value, "dev"];
    expect(argsFor(command)).toEqual([...command, "--port", "4567", "--host", "127.0.0.1"]);
  });

  it("injects for ng without --strictPort", () => {
    expect(argsFor(["ng", "serve"])).toEqual([
      "ng",
      "serve",
      "--port",
      "4567",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects for react-native without --strictPort", () => {
    expect(argsFor(["react-native", "start"])).toEqual([
      "react-native",
      "start",
      "--port",
      "4567",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects for expo without --strictPort (defaults to localhost)", () => {
    expect(argsFor(["expo", "start"])).toEqual([
      "expo",
      "start",
      "--port",
      "4567",
      "--host",
      "localhost",
    ]);
  });

  it("injects --port and --ip for wrangler dev", () => {
    expect(argsFor(["wrangler", "dev"])).toEqual([
      "wrangler",
      "dev",
      "--port",
      "4567",
      "--ip",
      "127.0.0.1",
      "--inspector-port",
      "0",
    ]);
  });

  it("skips --ip injection for wrangler when --ip is already present", () => {
    expect(argsFor(["wrangler", "dev", "--ip", "0.0.0.0"])).toEqual([
      "wrangler",
      "dev",
      "--ip",
      "0.0.0.0",
      "--port",
      "4567",
      "--inspector-port",
      "0",
    ]);
  });

  it("skips --ip injection for wrangler when --ip=value is present", () => {
    expect(argsFor(["wrangler", "dev", "--ip=0.0.0.0"])).toEqual([
      "wrangler",
      "dev",
      "--ip=0.0.0.0",
      "--port",
      "4567",
      "--inspector-port",
      "0",
    ]);
  });

  it.each([["serve"], ["server"], ["s"]])("injects --port and --host for webpack %s", (sub) => {
    expect(argsFor(["webpack", sub, "--mode", "development"])).toEqual([
      "webpack",
      sub,
      "--mode",
      "development",
      "--port",
      "4567",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("keeps an explicit --port or --host for webpack serve", () => {
    expect(argsFor(["webpack", "serve", "--port", "8080"])).toEqual([
      "webpack",
      "serve",
      "--port",
      "8080",
      "--host",
      "127.0.0.1",
    ]);
    expect(argsFor(["webpack", "serve", "--host=0.0.0.0"])).toEqual([
      "webpack",
      "serve",
      "--host=0.0.0.0",
      "--port",
      "4567",
    ]);
  });

  it.each([
    [["--mode", "development"]],
    [["--mode=development"]],
    [["-c", "webpack.dev.js"]],
    [["--help=verbose"]],
  ])("leaves webpack alone when %j comes before serve", (flags) => {
    // webpack-cli builds here instead of serving, and would reject --port.
    const command = ["webpack", ...flags, "serve"];
    expect(argsFor(command)).toEqual(command);
  });

  it("injects for webpack serve through a package script", () => {
    fs.writeFileSync(
      path.join(emptyDir, "package.json"),
      JSON.stringify({ name: "app", scripts: { dev: "webpack serve --mode development" } })
    );
    expect(argsFor(["pnpm", "run", "dev"])).toEqual([
      "pnpm",
      "run",
      "dev",
      "--port",
      "4567",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("skips --host for expo in LAN mode (Metro defaults to LAN)", () => {
    const prev = process.env.PORTLESS_LAN;
    process.env.PORTLESS_LAN = "1";
    try {
      expect(argsFor(["expo", "start"])).toEqual(["expo", "start", "--port", "4567"]);
    } finally {
      if (prev === undefined) delete process.env.PORTLESS_LAN;
      else process.env.PORTLESS_LAN = prev;
    }
  });

  it("does not inject for frameworks that read PORT", () => {
    for (const command of [
      ["next", "dev"],
      ["nuxt", "dev"],
      ["node", "server.js"],
    ]) {
      expect(argsFor(command)).toEqual(command);
    }
  });

  it("does nothing for empty args", () => {
    expect(prepare([], { port: 4567, packageDir: emptyDir })).toEqual({ args: [], injected: [] });
  });

  it.each([
    ["vite", "build"],
    ["vite", "optimize"],
    ["vp", "test"],
    ["vp", "build"],
    ["astro", "check"],
    ["expo", "export"],
    ["ng", "generate"],
    ["react-router", "typegen"],
    ["rsbuild", "inspect"],
    ["react-native", "bundle"],
    ["wrangler", "deploy"],
    ["webpack", "build"],
    ["webpack", "watch"],
    ["webpack", "./src/index.js"],
  ])("does not inject into %s %s", (framework, subcommand) => {
    expect(argsFor([framework, subcommand])).toEqual([framework, subcommand]);
  });

  it("does not inject into a runner-wrapped non-server subcommand", () => {
    expect(argsFor(["bunx", "--bun", "vite", "optimize"])).toEqual([
      "bunx",
      "--bun",
      "vite",
      "optimize",
    ]);
  });

  it.each([
    [["vite", "--mode", "production", "build"]],
    [["vite", "--mode", "dev", "build"]],
    [["vite", "--mode", "preview", "build"]],
    [["vite", "-m", "dev", "optimize"]],
    [["vite", "--mode=dev", "build"]],
    [["vite", "--logLevel", "dev", "optimize"]],
    [["rsbuild", "--mode", "dev", "build"]],
    [["rsbuild", "--env-mode", "dev", "build"]],
    [["bunx", "--bun", "vite", "--mode", "dev", "build"]],
  ])("does not inject when a flag value precedes %j", (command) => {
    expect(argsFor(command)).toEqual(command);
  });

  it("injects for a bare rsbuild dev server behind a consumed flag value", () => {
    expect(argsFor(["rsbuild", "--env-mode", "production"])).toEqual([
      "rsbuild",
      "--env-mode",
      "production",
      "--port",
      "4567",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects for expo serve, which serves the export on a port", () => {
    expect(argsFor(["expo", "serve"])).toEqual([
      "expo",
      "serve",
      "--port",
      "4567",
      "--host",
      "localhost",
    ]);
  });

  it("does not inject when the flag grammar of the CLI is unknown", () => {
    expect(argsFor(["vp", "--mode", "dev", "build"])).toEqual(["vp", "--mode", "dev", "build"]);
  });

  it("injects when a flag follows the server subcommand of an unlisted grammar", () => {
    expect(argsFor(["astro", "dev", "--config", "x.ts"])).toEqual([
      "astro",
      "dev",
      "--config",
      "x.ts",
      "--port",
      "4567",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects for preview, which serves the built output on a port", () => {
    expect(argsFor(["vite", "preview"])).toEqual([
      "vite",
      "preview",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects for a bare invocation whose default command is the dev server", () => {
    expect(argsFor(["vite"])).toEqual([
      "vite",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
    expect(argsFor(["expo"])).toEqual(["expo", "--port", "4567", "--host", "localhost"]);
  });

  it("does not inject for a bare invocation that only prints help", () => {
    expect(argsFor(["astro"])).toEqual(["astro"]);
  });

  it("injects past a root positional that follows a server subcommand", () => {
    expect(argsFor(["vite", "dev", "./app"])).toEqual([
      "vite",
      "dev",
      "./app",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("treats a Vite positional root as the default server command", () => {
    expect(argsFor(["vite", "./app"])).toEqual([
      "vite",
      "./app",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects when only a consumed flag value precedes the default command", () => {
    expect(argsFor(["vite", "--config", "./cfg.ts"])).toEqual([
      "vite",
      "--config",
      "./cfg.ts",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects when a consumed flag value precedes the server subcommand", () => {
    expect(argsFor(["vite", "--logLevel", "info", "dev"])).toEqual([
      "vite",
      "--logLevel",
      "info",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("places flags before a bare -- so the framework parses them as options", () => {
    expect(argsFor(["vite", "dev", "--", "--mode", "build"])).toEqual([
      "vite",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
      "--",
      "--mode",
      "build",
    ]);
  });

  it("returns the flags it added", () => {
    expect(prepare(["vite", "dev"], { port: 4567, packageDir: emptyDir }).injected).toEqual([
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
    expect(prepare(["vite", "optimize"], { port: 4567, packageDir: emptyDir }).injected).toEqual(
      []
    );
    expect(prepare(["node", "server.js"], { port: 4567, packageDir: emptyDir }).injected).toEqual(
      []
    );
  });

  it("injects flags for bunx vite dev", () => {
    expect(argsFor(["bunx", "vite", "dev"])).toEqual([
      "bunx",
      "vite",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects flags for bunx --bun vite dev", () => {
    expect(argsFor(["bunx", "--bun", "vite", "dev"])).toEqual([
      "bunx",
      "--bun",
      "vite",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects flags for npx vite dev", () => {
    expect(argsFor(["npx", "vite", "dev"])).toEqual([
      "npx",
      "vite",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects flags for npx with flags before framework", () => {
    expect(argsFor(["npx", "--yes", "vite", "dev"])).toEqual([
      "npx",
      "--yes",
      "vite",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("keeps an npx option separator before the framework command", () => {
    expect(argsFor(["npx", "--", "vite", "dev"])).toEqual([
      "npx",
      "--",
      "vite",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects flags for pnpx vite dev", () => {
    expect(argsFor(["pnpx", "vite", "dev"])).toEqual([
      "pnpx",
      "vite",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects flags for yarn dlx vite dev", () => {
    expect(argsFor(["yarn", "dlx", "vite", "dev"])).toEqual([
      "yarn",
      "dlx",
      "vite",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects flags for yarn exec vite dev", () => {
    expect(argsFor(["yarn", "exec", "vite", "dev"])).toEqual([
      "yarn",
      "exec",
      "vite",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects flags for pnpm dlx vite dev", () => {
    expect(argsFor(["pnpm", "dlx", "vite", "dev"])).toEqual([
      "pnpm",
      "dlx",
      "vite",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects flags for pnpm dlx --package vite vite dev", () => {
    expect(argsFor(["pnpm", "dlx", "--package", "vite", "vite", "dev"])).toEqual([
      "pnpm",
      "dlx",
      "--package",
      "vite",
      "vite",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects flags for pnpm exec astro dev", () => {
    expect(argsFor(["pnpm", "exec", "astro", "dev"])).toEqual([
      "pnpm",
      "exec",
      "astro",
      "dev",
      "--port",
      "4567",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects flags for npm exec astro dev with a separator", () => {
    expect(argsFor(["npm", "exec", "astro", "dev"])).toEqual([
      "npm",
      "exec",
      "astro",
      "dev",
      "--",
      "--port",
      "4567",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects flags for npm exec -- astro dev without an extra separator", () => {
    expect(argsFor(["npm", "exec", "--", "astro", "dev"])).toEqual([
      "npm",
      "exec",
      "--",
      "astro",
      "dev",
      "--port",
      "4567",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects flags for npm x astro dev with a separator", () => {
    expect(argsFor(["npm", "x", "astro", "dev"])).toEqual([
      "npm",
      "x",
      "astro",
      "dev",
      "--",
      "--port",
      "4567",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects flags for npm exec --package astro -- astro dev", () => {
    expect(argsFor(["npm", "exec", "--package", "astro", "--", "astro", "dev"])).toEqual([
      "npm",
      "exec",
      "--package",
      "astro",
      "--",
      "astro",
      "dev",
      "--port",
      "4567",
      "--host",
      "127.0.0.1",
    ]);
    expect(argsFor(["npm", "--prefix", "./app", "exec", "--", "vite", "dev"])).toEqual([
      "npm",
      "--prefix",
      "./app",
      "exec",
      "--",
      "vite",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("appends only missing flags after a separator for npm exec astro dev -- --port 3000", () => {
    expect(argsFor(["npm", "exec", "astro", "dev", "--", "--port", "3000"])).toEqual([
      "npm",
      "exec",
      "astro",
      "dev",
      "--",
      "--port",
      "3000",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects past an option npm consumes for npm exec vite dev --port=3000", () => {
    expect(argsFor(["npm", "exec", "vite", "dev", "--port=3000"])).toEqual([
      "npm",
      "exec",
      "vite",
      "dev",
      "--port=3000",
      "--",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("does not inject when npm may consume an option value for npm exec vite --loglevel info build", () => {
    const command = ["npm", "exec", "vite", "--loglevel", "info", "build"];
    expect(prepare(command, { port: 4567, packageDir: emptyDir })).toEqual({
      args: command,
      injected: [],
    });
  });

  it("injects flags for npx rsbuild dev", () => {
    expect(argsFor(["npx", "rsbuild", "dev"])).toEqual([
      "npx",
      "rsbuild",
      "dev",
      "--port",
      "4567",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects flags for yarn vite (implicit bin)", () => {
    expect(argsFor(["yarn", "vite", "dev"])).toEqual([
      "yarn",
      "vite",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("skips multiple runner flags before framework", () => {
    expect(argsFor(["npx", "--yes", "--quiet", "vite", "dev"])).toEqual([
      "npx",
      "--yes",
      "--quiet",
      "vite",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("skips --port when already present via runner", () => {
    const args = argsFor(["bunx", "vite", "dev", "--port", "3000"]);
    expect(args).toContain("3000");
    expect(args).not.toContain("4567");
  });

  it("skips --host when already present via runner", () => {
    expect(argsFor(["npx", "vite", "dev", "--host", "0.0.0.0"])).toEqual([
      "npx",
      "vite",
      "dev",
      "--host",
      "0.0.0.0",
      "--port",
      "4567",
      "--strictPort",
    ]);
  });

  it("skips all injection when both --port and --host present via runner", () => {
    expect(
      argsFor(["bunx", "--bun", "vite", "dev", "--port", "3000", "--host", "0.0.0.0"])
    ).toEqual(["bunx", "--bun", "vite", "dev", "--port", "3000", "--host", "0.0.0.0"]);
  });

  it("does not treat runner options as framework options", () => {
    expect(argsFor(["npx", "--package=host-tool", "--", "vite", "dev"])).toEqual([
      "npx",
      "--package=host-tool",
      "--",
      "vite",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("consumes separate runner option values before the framework command", () => {
    expect(argsFor(["npx", "--package", "vite", "--", "vite", "dev"])).toEqual([
      "npx",
      "--package",
      "vite",
      "--",
      "vite",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it.each(["--localhost", "--lan", "--tunnel"])(
    "preserves Expo connection mode %s while still injecting the port",
    (mode) => {
      expect(argsFor(["expo", "start", mode])).toEqual(["expo", "start", mode, "--port", "4567"]);
    }
  );

  it("does not inject for bunx with non-framework command", () => {
    expect(argsFor(["bunx", "--bun", "next", "dev"])).toEqual(["bunx", "--bun", "next", "dev"]);
  });

  it("does not inject for npx with non-framework command", () => {
    expect(argsFor(["npx", "next", "dev"])).toEqual(["npx", "next", "dev"]);
  });

  it("does not inject for yarn with unrecognized subcommand", () => {
    expect(argsFor(["yarn", "run", "next", "dev"])).toEqual(["yarn", "run", "next", "dev"]);
  });

  it("does not inject for pnpm with unrecognized subcommand", () => {
    expect(argsFor(["pnpm", "run", "vite", "dev"])).toEqual(["pnpm", "run", "vite", "dev"]);
  });

  it.each([[["pnpm", "--filter", "web", "vite", "dev"]], [["pnpm", "vite", "dev"]]])(
    "does not inject for a pnpm invocation without exec or dlx: %j",
    (command) => {
      expect(argsFor(command)).toEqual(command);
    }
  );

  it("does not inject when runner has only flags and no command", () => {
    expect(argsFor(["bunx", "--bun"])).toEqual(["bunx", "--bun"]);
  });

  it("does not inject for runner alone with no arguments", () => {
    expect(argsFor(["npx"])).toEqual(["npx"]);
  });

  it("does not inject for yarn subcommand with no further arguments", () => {
    expect(argsFor(["yarn", "dlx"])).toEqual(["yarn", "dlx"]);
  });

  it("does not inject for yarn with only flags and no subcommand", () => {
    expect(argsFor(["yarn", "--silent"])).toEqual(["yarn", "--silent"]);
  });
});

describe("prepareCommandForPort package scripts", () => {
  let pkgDir: string;

  beforeEach(() => {
    pkgDir = temporaryDir("portless-pkg-script-");
  });

  afterEach(() => {
    removeDir(pkgDir);
  });

  function writeScripts(scripts: Record<string, string>) {
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "test-app", scripts })
    );
  }

  const scriptArgs = (args: string[], port = 4567) => prepareArgs(args, port, pkgDir);

  it("forwards vite flags through bun run <script>", () => {
    writeScripts({ dev: "vite dev --host 127.0.0.1" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual([
      "bun",
      "run",
      "dev",
      "--port",
      "4567",
      "--strictPort",
    ]);
  });

  it("inserts -- before forwarded flags for npm run <script>", () => {
    writeScripts({ dev: "vite dev --host 127.0.0.1" });
    expect(scriptArgs(["npm", "run", "dev"])).toEqual([
      "npm",
      "run",
      "dev",
      "--",
      "--port",
      "4567",
      "--strictPort",
    ]);
  });

  it("forwards flags directly for pnpm run <script>", () => {
    writeScripts({ dev: "vite dev --host 127.0.0.1" });
    expect(scriptArgs(["pnpm", "run", "dev"])).toEqual([
      "pnpm",
      "run",
      "dev",
      "--port",
      "4567",
      "--strictPort",
    ]);
  });

  it("forwards flags directly for yarn run <script>", () => {
    writeScripts({ dev: "vite dev --host 127.0.0.1" });
    expect(scriptArgs(["yarn", "run", "dev"])).toEqual([
      "yarn",
      "run",
      "dev",
      "--port",
      "4567",
      "--strictPort",
    ]);
  });

  it("forwards --host too when the script does not set it", () => {
    writeScripts({ dev: "vite dev" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual([
      "bun",
      "run",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("does not forward when the script already sets --port", () => {
    writeScripts({ dev: "vite dev --port 5000 --host 127.0.0.1" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual(["bun", "run", "dev"]);
  });

  it("does not duplicate --port supplied by user trailing args", () => {
    writeScripts({ dev: "vite dev --host 127.0.0.1" });
    expect(scriptArgs(["npm", "run", "dev", "--", "--port", "3000"])).toEqual([
      "npm",
      "run",
      "dev",
      "--",
      "--port",
      "3000",
    ]);
  });

  it("does not duplicate --port=<number> supplied by the script or user", () => {
    writeScripts({ dev: "vite dev --port=5000 --host=127.0.0.1" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual(["bun", "run", "dev"]);

    writeScripts({ dev: "vite dev --host=127.0.0.1" });
    expect(scriptArgs(["bun", "run", "dev", "--port=3000"])).toEqual([
      "bun",
      "run",
      "dev",
      "--port=3000",
    ]);
  });

  it("does not forward flags to compound scripts", () => {
    writeScripts({ dev: "vite dev && node second.js" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual(["bun", "run", "dev"]);
  });

  it("does not forward flags to compound scripts with glued operators", () => {
    writeScripts({ dev: "vite dev&&node second.js" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual(["bun", "run", "dev"]);
  });

  it("does not forward flags to compound scripts separated by a newline", () => {
    writeScripts({ dev: "vite dev\nnode second.js" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual(["bun", "run", "dev"]);
  });

  it("does not forward flags to compound scripts piped between commands", () => {
    writeScripts({ dev: "vite dev | tee log.txt" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual(["bun", "run", "dev"]);
  });

  it("still forwards flags when a shell metacharacter is inside quotes (single command)", () => {
    writeScripts({ dev: "vite dev --open '/foo&bar'" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual([
      "bun",
      "run",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("still forwards flags when the script redirects output (single command)", () => {
    writeScripts({ dev: "vite dev >vite.log 2>&1" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual([
      "bun",
      "run",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects the missing --host even when --port is already present in the script", () => {
    writeScripts({ dev: "expo start --port 4567" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual(["bun", "run", "dev", "--host", "localhost"]);
  });

  it.each(["--localhost", "--lan", "--tunnel"])(
    "preserves Expo connection mode %s through a package script",
    (mode) => {
      writeScripts({ dev: `expo start ${mode}` });
      expect(scriptArgs(["pnpm", "run", "dev"])).toEqual(["pnpm", "run", "dev", "--port", "4567"]);
    }
  );

  it("injects the missing --port even when --host is already present in the script", () => {
    writeScripts({ dev: "vite dev --host 127.0.0.1" });
    expect(scriptArgs(["bun", "run", "dev", "--", "--host", "0.0.0.0"])).toEqual([
      "bun",
      "run",
      "dev",
      "--",
      "--host",
      "0.0.0.0",
      "--port",
      "4567",
      "--strictPort",
    ]);
  });

  it("does not forward server flags to framework build commands", () => {
    writeScripts({ build: "vite build" });
    expect(scriptArgs(["bun", "run", "build"])).toEqual(["bun", "run", "build"]);
  });

  it("does not forward server flags to runner-wrapped build commands", () => {
    writeScripts({ build: "bunx vite build" });
    expect(scriptArgs(["bun", "run", "build"])).toEqual(["bun", "run", "build"]);
  });

  it("does not forward server flags when a flag value precedes the build subcommand", () => {
    writeScripts({ build: "vite --mode production build" });
    expect(scriptArgs(["bun", "run", "build"])).toEqual(["bun", "run", "build"]);
  });

  it("does not forward server flags to non-server subcommands beyond build", () => {
    writeScripts({
      optimize: "vite optimize",
      test: "vp test",
      export: "expo export",
      check: "astro check",
    });
    for (const script of ["optimize", "test", "export", "check"]) {
      expect(scriptArgs(["bun", "run", script])).toEqual(["bun", "run", script]);
    }
  });

  it("does not forward into a script that ends its own option list", () => {
    writeScripts({ dev: "vite dev -- --extra" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual(["bun", "run", "dev"]);
  });

  it("forwards server flags to preview, the other server subcommand", () => {
    writeScripts({ preview: "vite preview" });
    expect(scriptArgs(["bun", "run", "preview"])).toEqual([
      "bun",
      "run",
      "preview",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("does not forward for non-framework scripts", () => {
    writeScripts({ dev: "node server.js" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual(["bun", "run", "dev"]);
  });

  it("resolves package runners inside the script (bunx vite dev)", () => {
    writeScripts({ dev: "bunx vite dev --host 127.0.0.1" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual([
      "bun",
      "run",
      "dev",
      "--port",
      "4567",
      "--strictPort",
    ]);
  });

  it("forwards flags through a script that uses npm exec with a separator", () => {
    writeScripts({ dev: "npm exec -- vite dev" });
    expect(scriptArgs(["npm", "run", "dev"])).toEqual([
      "npm",
      "run",
      "dev",
      "--",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("ignores commands that are not <pm> run <script>", () => {
    writeScripts({ dev: "vite dev" });
    for (const command of [
      ["bun", "dev"],
      ["bun", "run", "--bun"],
      ["cargo", "run", "dev"],
    ]) {
      expect(prepare(command, { port: 4567, packageDir: pkgDir })).toEqual({
        args: command,
        injected: [],
      });
    }
  });

  it("ignores scripts that do not exist in package.json", () => {
    writeScripts({ start: "vite dev" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual(["bun", "run", "dev"]);
  });

  it("resolves the runner through an absolute path", () => {
    writeScripts({ dev: "vite dev --host 127.0.0.1" });
    expect(scriptArgs(["/usr/local/bin/bun", "run", "dev"])).toEqual([
      "/usr/local/bin/bun",
      "run",
      "dev",
      "--port",
      "4567",
      "--strictPort",
    ]);
  });

  it("skips a script ending in a shell comment", () => {
    writeScripts({ dev: "vite dev # keep this note" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual(["bun", "run", "dev"]);
  });

  it("skips a script with a comment after the framework flags", () => {
    writeScripts({ dev: "vite dev --open  # opens a browser" });
    expect(scriptArgs(["npm", "run", "dev"])).toEqual(["npm", "run", "dev"]);
  });

  it("skips a subshell script", () => {
    writeScripts({ dev: "(vite dev)" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual(["bun", "run", "dev"]);
  });

  it("still injects when # is inside a word or quoted", () => {
    writeScripts({ dev: "vite dev --tag v1#2" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual([
      "bun",
      "run",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("skips a script whose comment follows a line continuation", () => {
    writeScripts({ dev: "vite dev \\\n# note" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual(["bun", "run", "dev"]);
  });

  it("still injects when an escaped space precedes a #", () => {
    writeScripts({ dev: "vite dev --open /foo\\ #bar" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual([
      "bun",
      "run",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("still injects when a script substitutes a command mid-word", () => {
    writeScripts({ dev: "vite dev --define SHA=$(git rev-parse HEAD)" });
    expect(scriptArgs(["bun", "run", "dev"])).toEqual([
      "bun",
      "run",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("does not add a second separator when npm run already has one", () => {
    writeScripts({ dev: "vite dev" });
    expect(scriptArgs(["npm", "run", "--", "dev"])).toEqual([
      "npm",
      "run",
      "--",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it.each([
    [["npm", "run", "dev", "--", "--", "data"]],
    [["bun", "run", "dev", "--", "--", "data"]],
  ])("injects before a child separator for %j", (command) => {
    writeScripts({ dev: "vite dev" });
    expect(scriptArgs(command)).toEqual([
      ...command.slice(0, 3),
      "--",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
      "--",
      "data",
    ]);
  });

  it.each([
    ["pnpm", ["pnpm", "run", "dev", "--", "--port", "4567", "--strictPort", "--host", "127.0.0.1"]],
    [
      "npm",
      ["npm", "run", "dev", "--", "--", "--port", "4567", "--strictPort", "--host", "127.0.0.1"],
    ],
  ])("keeps the inner npm exec separator through %s run dev", (runner, expected) => {
    writeScripts({ dev: "npm exec vite dev" });
    expect(scriptArgs([runner, "run", "dev"])).toEqual(expected);
  });
});

describe("wrangler default flags (#643)", () => {
  let configDir: string;

  beforeEach(() => {
    configDir = temporaryDir("portless-wrangler-");
  });

  afterEach(() => {
    removeDir(configDir);
  });

  const wranglerArgs = (command: string[], packageDir = configDir) =>
    prepareArgs(command, 4567, packageDir);

  const flagsWithoutInspector = ["--port", "4567", "--ip", "127.0.0.1"];

  it("adds a zero inspector port to wrangler dev", () => {
    expect(prepare(["wrangler", "dev"], { port: 4567, packageDir: configDir })).toEqual({
      args: ["wrangler", "dev", ...flagsWithoutInspector, "--inspector-port", "0"],
      injected: [...flagsWithoutInspector, "--inspector-port", "0"],
    });
  });

  it.each([
    [["--inspector-port", "9231"]],
    [["--inspector-port=9231"]],
    [["--inspectorPort", "9231"]],
    [["--inspectorPort=9231"]],
  ])("keeps an explicit inspector port %j", (flagArgs) => {
    const command = ["wrangler", "dev", ...flagArgs];
    expect(wranglerArgs(command)).toEqual([...command, ...flagsWithoutInspector]);
  });

  it.each([
    ["wrangler.json", JSON.stringify({ dev: { inspector_port: 9231 } })],
    ["wrangler.jsonc", `{ "dev": { "inspector_port": 9231 } }`],
    ["wrangler.toml", "[dev]\ninspector_port = 9231\n"],
  ])("respects inspector_port in %s", (name, content) => {
    fs.writeFileSync(path.join(configDir, name), content);
    expect(wranglerArgs(["wrangler", "dev"])).toEqual([
      "wrangler",
      "dev",
      ...flagsWithoutInspector,
    ]);
  });

  it("finds inspector_port in a config in a parent directory", () => {
    const appDir = path.join(configDir, "app");
    fs.mkdirSync(appDir);
    fs.writeFileSync(path.join(configDir, "wrangler.toml"), "[dev]\ninspector_port = 9231\n");
    expect(wranglerArgs(["wrangler", "dev"], appDir)).toEqual([
      "wrangler",
      "dev",
      ...flagsWithoutInspector,
    ]);
  });

  it.each([["-c"], ["--config"], ["--config=cfgs/wrangler.json"]])(
    "honors an explicit config option %s",
    (configOption) => {
      fs.mkdirSync(path.join(configDir, "cfgs"));
      fs.writeFileSync(
        path.join(configDir, "cfgs", "wrangler.json"),
        JSON.stringify({ dev: { inspector_port: 9231 } })
      );
      const command =
        configOption === "-c" || configOption === "--config"
          ? ["wrangler", "dev", configOption, "cfgs/wrangler.json"]
          : ["wrangler", "dev", configOption];
      expect(wranglerArgs(command)).toEqual([...command, ...flagsWithoutInspector]);
    }
  );

  it("ignores inspector_port in a parent config when the nearest config lacks it", () => {
    fs.writeFileSync(
      path.join(configDir, "wrangler.json"),
      JSON.stringify({ dev: { inspector_port: 9231 } })
    );
    const appDir = path.join(configDir, "app");
    fs.mkdirSync(appDir);
    fs.writeFileSync(path.join(appDir, "wrangler.toml"), "[dev]\nport = 8787\n");
    expect(wranglerArgs(["wrangler", "dev"], appDir)).toEqual([
      "wrangler",
      "dev",
      ...flagsWithoutInspector,
      "--inspector-port",
      "0",
    ]);
  });

  it("adds the inspector port when the config has other dev keys only", () => {
    fs.writeFileSync(path.join(configDir, "wrangler.toml"), '[dev]\nip = "0.0.0.0"\n');
    expect(wranglerArgs(["wrangler", "dev"])).toEqual([
      "wrangler",
      "dev",
      ...flagsWithoutInspector,
      "--inspector-port",
      "0",
    ]);
  });

  it("respects the config for a wrangler package script", () => {
    fs.writeFileSync(
      path.join(configDir, "wrangler.json"),
      JSON.stringify({ dev: { inspector_port: 9231 } })
    );
    fs.writeFileSync(
      path.join(configDir, "package.json"),
      JSON.stringify({ name: "worker", scripts: { dev: "wrangler dev" } })
    );
    expect(prepare(["pnpm", "run", "dev"], { port: 4567, packageDir: configDir }).args).toEqual([
      "pnpm",
      "run",
      "dev",
      ...flagsWithoutInspector,
    ]);
  });

  it("keeps an explicit inspector port through a wrangler package script", () => {
    fs.writeFileSync(
      path.join(configDir, "package.json"),
      JSON.stringify({ name: "worker", scripts: { dev: "wrangler dev" } })
    );
    expect(
      prepare(["pnpm", "run", "dev", "--inspector-port", "9000"], {
        port: 4567,
        packageDir: configDir,
      }).args
    ).toEqual(["pnpm", "run", "dev", "--inspector-port", "9000", ...flagsWithoutInspector]);
  });

  it("leaves wrangler deploy alone", () => {
    expect(prepare(["wrangler", "deploy"], { port: 4567, packageDir: configDir })).toEqual({
      args: ["wrangler", "deploy"],
      injected: [],
    });
  });

  it("uses --cwd to locate the config", () => {
    const worker = path.join(configDir, "worker");
    fs.mkdirSync(worker);
    fs.writeFileSync(path.join(worker, "wrangler.toml"), "[dev]\ninspector_port = 9231\n");
    expect(wranglerArgs(["wrangler", "dev", "--cwd", "./worker"])).toEqual([
      "wrangler",
      "dev",
      "--cwd",
      "./worker",
      ...flagsWithoutInspector,
    ]);
  });

  it.each([
    ["wrangler.toml", "[dev]\n# inspector_port = 9231\n"],
    ["wrangler.jsonc", '{\n  // "inspector_port": 9231\n  "dev": {}\n}\n'],
    ["wrangler.toml", '[vars]\ninspector_port = "9231"\n'],
  ])("ignores an inspector_port outside the active dev section in %s", (name, content) => {
    fs.writeFileSync(path.join(configDir, name), content);
    expect(wranglerArgs(["wrangler", "dev"])).toEqual([
      "wrangler",
      "dev",
      ...flagsWithoutInspector,
      "--inspector-port",
      "0",
    ]);
  });

  it.each([["[dev]\ninspector_port = 9231\n"], ["dev = { inspector_port = 9231 }\n"]])(
    "respects inspector_port in a top-level TOML dev config %j",
    (content) => {
      fs.writeFileSync(path.join(configDir, "wrangler.toml"), content);
      expect(wranglerArgs(["wrangler", "dev"])).toEqual([
        "wrangler",
        "dev",
        ...flagsWithoutInspector,
      ]);
    }
  );

  it.each([
    ["wrangler.toml", "[env.staging.dev]\ninspector_port = 9231\n"],
    ["wrangler.toml", "[env.staging]\ndev.inspector_port = 9231\n"],
    ["wrangler.jsonc", '{ "env": { "staging": { "dev": { "inspector_port": 9231 } } } }\n'],
  ])("ignores env-nested dev.inspector_port in %s", (filename, content) => {
    fs.writeFileSync(path.join(configDir, filename), content);
    expect(wranglerArgs(["wrangler", "dev", "--env", "staging"])).toEqual([
      "wrangler",
      "dev",
      "--env",
      "staging",
      ...flagsWithoutInspector,
      "--inspector-port",
      "0",
    ]);
    expect(wranglerArgs(["wrangler", "dev"])).toEqual([
      "wrangler",
      "dev",
      ...flagsWithoutInspector,
      "--inspector-port",
      "0",
    ]);
  });
});

describe("vinext host flags (#284/#515)", () => {
  let emptyDir: string;

  beforeEach(() => {
    emptyDir = temporaryDir("portless-vinext-");
  });

  afterEach(() => {
    removeDir(emptyDir);
  });

  const vinextArgs = (command: string[]) => prepareArgs(command, 4567, emptyDir);

  it("uses --host for vinext dev", () => {
    expect(vinextArgs(["vinext", "dev"])).toEqual([
      "vinext",
      "dev",
      "--port",
      "4567",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("uses --hostname for vinext start", () => {
    expect(vinextArgs(["vinext", "start"])).toEqual([
      "vinext",
      "start",
      "--port",
      "4567",
      "--hostname",
      "127.0.0.1",
    ]);
  });

  it("preserves attached short -H host flag on vinext start", () => {
    expect(vinextArgs(["vinext", "start", "-H0.0.0.0"])).toEqual([
      "vinext",
      "start",
      "-H0.0.0.0",
      "--port",
      "4567",
    ]);
  });

  it.each([[["--hostname", "0.0.0.0"]], [["-H", "0.0.0.0"]], [["--host", "0.0.0.0"]]])(
    "keeps an explicit vinext start host %j",
    (hostArgs) => {
      const command = ["vinext", "start", ...hostArgs];
      expect(vinextArgs(command)).toEqual([...command, "--port", "4567"]);
    }
  );

  it.each(["build", "init", "check", "lint", ""])(
    "does not inject into vinext %j",
    (subcommand) => {
      const command = subcommand === "" ? ["vinext"] : ["vinext", subcommand];
      expect(prepare(command, { port: 4567, packageDir: emptyDir })).toEqual({
        args: command,
        injected: [],
      });
    }
  );

  it.each([
    ["dev", ["--port", "4567", "--host", "127.0.0.1"]],
    ["start", ["--port", "4567", "--hostname", "127.0.0.1"]],
  ])("uses the matching host flag for a vinext %s package script", (script, flags) => {
    fs.writeFileSync(
      path.join(emptyDir, "package.json"),
      JSON.stringify({ name: "vinext-app", scripts: { [script]: `vinext ${script}` } })
    );
    expect(vinextArgs(["pnpm", "run", script])).toEqual(["pnpm", "run", script, ...flags]);
  });
});

describe("placeholder expansion (#167)", () => {
  let emptyDir: string;
  const url = "http://app.localhost:1355";

  beforeEach(() => {
    emptyDir = temporaryDir("portless-placeholders-");
  });

  afterEach(() => {
    removeDir(emptyDir);
  });

  it("expands placeholders in standalone and embedded args", () => {
    const { args, injected } = prepare(
      [
        "node",
        "server.js",
        "--port",
        "{PORT}",
        "--host",
        "{HOST}",
        "--url",
        "{PORTLESS_URL}",
        "--port={PORT}",
        "--addr",
        "{HOST}:{PORT}",
        "--callback",
        "{PORTLESS_URL}/callback",
      ],
      { port: 4567, host: "127.0.0.1", url }
    );
    expect(injected).toEqual([]);
    expect(args).toEqual([
      "node",
      "server.js",
      "--port",
      "4567",
      "--host",
      "127.0.0.1",
      "--url",
      url,
      "--port=4567",
      "--addr",
      "127.0.0.1:4567",
      "--callback",
      `${url}/callback`,
    ]);
  });

  it("leaves lowercase, unknown, and omitted URL placeholders alone", () => {
    expect(
      prepareArgs(["node", "server.js", "{port}", "{FOO}", "{PORTLESS_URL}"], 4567, emptyDir)
    ).toEqual(["node", "server.js", "{port}", "{FOO}", "{PORTLESS_URL}"]);
  });

  it("leaves argv[0] untouched", () => {
    expect(prepareArgs(["{PORT}", "server.js", "{PORT}"], 4567, emptyDir)).toEqual([
      "{PORT}",
      "server.js",
      "4567",
    ]);
  });

  it.each([["--port", "{PORT}"], ["--port={PORT}"]])(
    "keeps strictPort when the port comes from a placeholder: %j",
    (...flagArgs) => {
      const expanded = flagArgs.map((arg) => arg.replace("{PORT}", "4567"));
      const { args, injected } = prepare(["vite", "dev", ...flagArgs], {
        port: 4567,
        packageDir: emptyDir,
      });
      expect(args).toEqual(["vite", "dev", ...expanded, "--strictPort", "--host", "127.0.0.1"]);
      expect(injected).toEqual(["--strictPort", "--host", "127.0.0.1"]);
    }
  );

  it("skips strictPort when the port is hardcoded", () => {
    expect(
      prepare(["vite", "dev", "--port", "3000"], { port: 4567, packageDir: emptyDir })
    ).toEqual({
      args: ["vite", "dev", "--port", "3000", "--host", "127.0.0.1"],
      injected: ["--host", "127.0.0.1"],
    });
  });

  it("expands PORTLESS_URL in --open and still injects the port", () => {
    const { args, injected } = prepare(["vite", "dev", "--open", "{PORTLESS_URL}"], {
      port: 4567,
      url,
      packageDir: emptyDir,
    });
    expect(args).toEqual([
      "vite",
      "dev",
      "--open",
      url,
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
    expect(injected).toEqual(["--port", "4567", "--strictPort", "--host", "127.0.0.1"]);
  });

  it("expands forwarded placeholders inside a package script and adds missing flags", () => {
    fs.writeFileSync(
      path.join(emptyDir, "package.json"),
      JSON.stringify({ name: "placeholder-app", scripts: { dev: "vite dev" } })
    );
    const { args, injected } = prepare(
      ["pnpm", "run", "dev", "--port", "{PORT}", "--host", "{HOST}", "--url", "{PORTLESS_URL}"],
      { port: 4567, host: "127.0.0.1", url, packageDir: emptyDir }
    );
    expect(args).toEqual([
      "pnpm",
      "run",
      "dev",
      "--port",
      "4567",
      "--host",
      "127.0.0.1",
      "--url",
      url,
      "--strictPort",
    ]);
    expect(injected).toEqual(["--strictPort"]);
  });
});

describe("bun runner and command runtime (#64/#238/#588)", () => {
  let pkgDir: string;

  beforeEach(() => {
    pkgDir = temporaryDir("portless-bun-");
  });

  afterEach(() => {
    removeDir(pkgDir);
  });

  function writeScripts(scripts: Record<string, string>) {
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "test-app", scripts })
    );
  }

  const bunArgs = (command: string[]) => prepareArgs(command, 4567, pkgDir);

  it.each([
    [["bun", "vite", "dev"]],
    [["bun", "--bun", "vite", "dev"]],
    [["bun", "-b", "vite", "dev"]],
    [["bun", "run", "vite", "dev"]],
    [["bun", "run", "--bun", "vite", "dev"]],
    [["bun", "x", "vite", "dev"]],
    [["bun", "--cwd", "./app", "vite", "dev"]],
  ])("injects Vite flags for %j", (command) => {
    expect(bunArgs(command)).toEqual([
      ...command,
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it("injects Vite flags for bun run --bun dev", () => {
    writeScripts({ dev: "vite dev" });
    expect(bunArgs(["bun", "run", "--bun", "dev"])).toEqual([
      "bun",
      "run",
      "--bun",
      "dev",
      "--port",
      "4567",
      "--strictPort",
      "--host",
      "127.0.0.1",
    ]);
  });

  it.each([[["bun", "run", "-F", "web", "dev"]], [["bun", "run", "--unknown-flag", "dev"]]])(
    "fails closed for %j",
    (command) => {
      writeScripts({ dev: "vite dev", web: "vite dev" });
      expect(prepare(command, { port: 4567, packageDir: pkgDir })).toEqual({
        args: command,
        injected: [],
      });
    }
  );

  it("does not inject for bun dev or a yarn script that is not local", () => {
    writeScripts({ dev: "vite dev" });
    for (const command of [
      ["bun", "dev"],
      ["yarn", "run", "vite", "dev"],
    ]) {
      expect(prepare(command, { port: 4567, packageDir: pkgDir })).toEqual({
        args: command,
        injected: [],
      });
    }
  });

  it("injects no flags for bun --bun next dev", () => {
    expect(prepare(["bun", "--bun", "next", "dev"], { port: 4567, packageDir: pkgDir })).toEqual({
      args: ["bun", "--bun", "next", "dev"],
      injected: [],
    });
  });

  it.each([
    [["bun", "--bun", "next", "dev"], "bun-native"],
    [["bun", "-b", "next", "dev"], "bun-native"],
    [["bun", "run", "--bun", "dev"], "bun-native"],
    [["bunx", "--bun", "next", "dev"], "bun-native"],
    [["bun", "x", "--bun", "next", "dev"], "bun-native"],
    [["bun", "vite", "dev"], "default"],
    [["bun", "--env-file", "--bun", "next", "dev"], "default"],
  ])("reports %j as %s", (command, runtime) => {
    expect(resolveCommandRuntime(command, pkgDir)).toBe(runtime);
  });

  it("looks through one level of package script indirection", () => {
    writeScripts({ dev: "bun --bun next dev" });
    expect(resolveCommandRuntime(["pnpm", "run", "dev"], pkgDir)).toBe("bun-native");
  });

  it("ignores --bun after the separator", () => {
    writeScripts({ dev: "vite dev" });
    expect(resolveCommandRuntime(["bun", "run", "dev", "--", "--bun"], pkgDir)).toBe("default");
  });

  it("binds the host unless the runtime is Bun native", () => {
    expect(
      bindHostFor({ framework: "next", runtime: "bun-native", lanMode: false })
    ).toBeUndefined();
    expect(bindHostFor({ framework: "expo", runtime: "default", lanMode: true })).toBeUndefined();
    expect(bindHostFor({ framework: "next", runtime: "default", lanMode: false })).toBe(
      "127.0.0.1"
    );
    expect(bindHostFor({ framework: "expo", runtime: "default", lanMode: false })).toBe(
      "127.0.0.1"
    );
    expect(bindHostFor({ framework: null, runtime: "default", lanMode: true })).toBe("127.0.0.1");
  });

  it("lets an explicit app host replace the default bind address", () => {
    expect(
      bindHostFor({ framework: "next", runtime: "default", lanMode: false, appHost: "127.0.0.2" })
    ).toBe("127.0.0.2");
    // The address also reaches frameworks whose bind host portless normally leaves alone.
    expect(
      bindHostFor({
        framework: "next",
        runtime: "bun-native",
        lanMode: false,
        appHost: "127.0.0.3",
      })
    ).toBe("127.0.0.3");
    expect(
      bindHostFor({ framework: "expo", runtime: "default", lanMode: true, appHost: "::1" })
    ).toBe("::1");
  });

  it.each([["bun"], ["yarn"]])("prefers a local vite script over the %s binary", (runner) => {
    writeScripts({ vite: "node server.cjs" });
    const command = [runner, "vite", "dev"];
    expect(prepare(command, { port: 4567, packageDir: pkgDir })).toEqual({
      args: command,
      injected: [],
    });
  });
});

describe("scriptUsesPortless (#332)", () => {
  let pkgDir: string;

  beforeEach(() => {
    pkgDir = temporaryDir("portless-portless-script-");
  });

  afterEach(() => {
    removeDir(pkgDir);
  });

  function writeScripts(scripts: Record<string, string>) {
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "test-app", scripts })
    );
  }

  it.each([
    ["portless"],
    ["npx portless"],
    ["pnpm exec portless"],
    ["PORTLESS_HTTPS=0 portless"],
    ["npx portless@1"],
    ["echo hi && portless"],
  ])("detects portless in %s", (script) => {
    writeScripts({ dev: script });
    expect(scriptUsesPortless("dev", pkgDir)).toBe(true);
  });

  it("follows script delegation", () => {
    writeScripts({ dev: "pnpm run dev:portless", "dev:portless": "portless" });
    expect(scriptUsesPortless("dev", pkgDir)).toBe(true);
  });

  it.each([
    ["turbo run dev"],
    ["turbo run dev # portless"],
    ["npx @org/portless@1"],
    ["npm run dev"],
  ])("does not detect portless in %s", (script) => {
    writeScripts({ dev: script });
    expect(scriptUsesPortless("dev", pkgDir)).toBe(false);
  });

  it("returns false for missing scripts", () => {
    writeScripts({ dev: "portless" });
    expect(scriptUsesPortless("dev:missing", pkgDir)).toBe(false);
  });

  it.each([["bun portless"], ["bun --bun portless"]])(
    "detects the shorthand Bun launch %s",
    (script) => {
      writeScripts({ dev: script });
      expect(scriptUsesPortless("dev", pkgDir)).toBe(true);
    }
  );

  it.each([["bun"], ["pnpm"]])("follows shorthand %s script delegation", (runner) => {
    writeScripts({ dev: `${runner} dev:proxy`, "dev:proxy": "portless" });
    expect(scriptUsesPortless("dev", pkgDir)).toBe(true);
  });

  it.each([
    ["yarn start", { start: "portless" }],
    ["yarn test", { test: "portless" }],
    ["pnpm start", { start: "portless" }],
    ["pnpm test", { test: "portless" }],
    ["pnpm t", { test: "portless" }],
    ["pnpm tst", { test: "portless" }],
    ["bun start", { start: "portless" }],
  ])("follows lifecycle shorthand %s", (script, extra) => {
    writeScripts({ dev: script, ...extra });
    expect(scriptUsesPortless("dev", pkgDir)).toBe(true);
  });

  it.each([
    ["npx portless list && node server.cjs"],
    ["portless list && turbo run dev --filter web"],
    ["portless get api && next dev"],
    ["portless env"],
    ["portless proxy start && next dev"],
    ["portless --version"],
  ])("ignores a non-launch portless command in %s", (script) => {
    writeScripts({ dev: script });
    expect(scriptUsesPortless("dev", pkgDir)).toBe(false);
  });

  it.each([
    ["portless --name list next dev"],
    ["portless run next dev"],
    ["portless --script start"],
  ])("detects the launch form %s", (script) => {
    writeScripts({ dev: script });
    expect(scriptUsesPortless("dev", pkgDir)).toBe(true);
  });

  it("ignores a here-doc body", () => {
    writeScripts({ dev: "cat <<EOF\nportless\nEOF\nturbo run dev --filter web" });
    expect(scriptUsesPortless("dev", pkgDir)).toBe(false);
  });

  it("does not treat an arithmetic shift as a here-doc", () => {
    writeScripts({ dev: "echo $((1 << 2))\nportless" });
    expect(scriptUsesPortless("dev", pkgDir)).toBe(true);
  });

  it("prefers the built-in bun test over a test script", () => {
    writeScripts({ dev: "bun test && bunx turbo run dev --filter web", test: "portless" });
    expect(scriptUsesPortless("dev", pkgDir)).toBe(false);
  });

  it.each([["portless run --help && turbo run dev --filter web"], ["portless myapp --help"]])(
    "ignores help for portless itself in %s",
    (script) => {
      writeScripts({ dev: script });
      expect(scriptUsesPortless("dev", pkgDir)).toBe(false);
    }
  );

  it.each([["portless run --app-host 127.0.0.2 --help"], ["portless --app-host=127.0.0.2 --help"]])(
    "ignores help that follows an app host value in %s",
    (script) => {
      writeScripts({ dev: script });
      expect(scriptUsesPortless("dev", pkgDir)).toBe(false);
    }
  );

  it("still sees a launch after an app host value", () => {
    writeScripts({ dev: "portless run --app-host 127.0.0.2 vite dev" });
    expect(scriptUsesPortless("dev", pkgDir)).toBe(true);
  });

  it("treats help after run as belonging to the child command", () => {
    writeScripts({ dev: "portless run next --help" });
    expect(scriptUsesPortless("dev", pkgDir)).toBe(true);
  });
});

describe("resolveFrameworkBasename", () => {
  let pkgDir: string;

  beforeEach(() => {
    pkgDir = temporaryDir("portless-fw-resolve-");
  });

  afterEach(() => {
    removeDir(pkgDir);
  });

  function writeScripts(scripts: Record<string, string>) {
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "test-app", scripts })
    );
  }

  it("resolves a direct invocation", () => {
    expect(resolveFrameworkBasename(["vite", "dev"], pkgDir)).toBe("vite");
  });

  it("resolves through a package runner", () => {
    expect(resolveFrameworkBasename(["bunx", "--bun", "vite", "dev"], pkgDir)).toBe("vite");
  });

  it("resolves expo through a package script", () => {
    writeScripts({ dev: "expo start" });
    expect(resolveFrameworkBasename(["bun", "run", "dev"], pkgDir)).toBe("expo");
  });

  it("still identifies expo in a script portless will not append to", () => {
    writeScripts({ dev: "expo start --port 4567 # note" });
    expect(resolveFrameworkBasename(["bun", "run", "dev"], pkgDir)).toBe("expo");
    expect(prepare(["bun", "run", "dev"], { port: 4567, packageDir: pkgDir }).injected).toEqual([]);
  });

  it("still identifies expo in a build script", () => {
    writeScripts({ dev: "expo build" });
    expect(resolveFrameworkBasename(["bun", "run", "dev"], pkgDir)).toBe("expo");
  });

  it("returns null when no known framework is reached", () => {
    writeScripts({ dev: "node server.js" });
    expect(resolveFrameworkBasename(["bun", "run", "dev"], pkgDir)).toBeNull();
    expect(resolveFrameworkBasename(["node", "server.js"], pkgDir)).toBeNull();
  });
});

describe("resolveTurboRootForwarding", () => {
  let pkgDir: string;

  beforeEach(() => {
    pkgDir = temporaryDir("portless-turbo-root-");
  });

  afterEach(() => {
    removeDir(pkgDir);
  });

  function writePackage(scripts: Record<string, string>, packageManager?: string) {
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        name: "test-root",
        ...(packageManager ? { packageManager } : {}),
        scripts,
      })
    );
  }

  function resolve(
    dev: string,
    extraScripts: Record<string, string> = {},
    packageManager?: string
  ) {
    writePackage({ dev, ...extraScripts }, packageManager);
    return resolveTurboRootForwarding("dev", pkgDir);
  }

  it.each([
    ["turbo dev", 1],
    ["./node_modules/.bin/turbo dev", 1],
    ["/opt/tools/turbo run dev --filter web", 1],
    ["npx turbo dev", 1],
    ["npx --yes -p turbo turbo dev", 1],
    ["npx turbo@2 dev", 1],
    ["npm exec turbo dev", 2],
    ["npm --package turbo exec turbo dev", 2],
    ["npm exec -- turbo dev", 1],
    ["npm exec turbo dev --", 1],
    ["npm exec turbo@2 dev", 2],
    ["env npm exec turbo dev", 2],
    ["pnpm exec turbo dev", 1],
    ["pnpm dlx turbo dev", 1],
    ["pnpm dlx turbo@2 dev", 1],
    ["bunx turbo dev", 1],
    ["yarn turbo dev", 2],
    ["yarn exec turbo dev", 2],
    ["yarn exec -- turbo dev", 1],
    ["yarn dlx turbo@2 dev", 1],
    ["FOO=bar turbo dev", 1],
    ["env FOO=bar turbo dev", 1],
    ["env -i turbo dev", 1],
    ["env --ignore-environment turbo dev", 1],
    ["env -i FOO=bar turbo dev", 1],
    ["env -u FOO turbo dev", 1],
    ["env --unset FOO turbo dev", 1],
    ["env --unset=FOO turbo dev", 1],
    ["env -u FOO npm exec turbo dev", 2],
    ["env --ignore-environment -- turbo dev", 1],
    ["cross-env NODE_ENV=test turbo dev", 1],
    ["cross-env NODE_ENV=test npx turbo dev", 1],
    ["dotenv -- turbo dev", 1],
    ["dotenv -e .env.local -- turbo dev", 1],
    ["dotenv turbo dev", 2],
    ["dotenv turbo dev --", 1],
    ["bun x turbo dev", 1],
    ["bun --bun x turbo@2 dev", 1],
    ["bun run turbo dev", 1],
    ["turbo dev --", 0],
    ["turbo dev -- --inspect", 0],
    ["npx turbo dev --", 0],
  ])("resolves %s with %i separator(s)", (script, separators) => {
    expect(resolve(script)).toEqual({ kind: "forward", separators });
  });

  it.each([
    ["yarn turbo dev", 1],
    ["yarn exec turbo dev", 1],
  ])("resolves Yarn Berry %s with %i separator(s)", (script, separators) => {
    expect(resolve(script, {}, "yarn@4.0.0")).toEqual({ kind: "forward", separators });
  });

  it.each([
    ["turbo dev && node mark.cjs", true],
    ["turbo dev || exit 1", true],
    ["turbo dev; node mark.cjs", true],
    ["turbo dev | tee turbo.log", true],
    ["turbo dev # note", true],
    ["node mark.cjs && node mark.cjs", false],
  ])("reports an unsafe %s", (script, turbo) => {
    expect(resolve(script)).toEqual({ kind: "unsafe", turbo });
  });

  it.each([
    "node mark.cjs",
    "npx next dev",
    "env node mark.cjs",
    "pnpm exec next dev",
    "npm run dev",
    "npm run missing",
    "turbo@2 dev",
    "pnpm exec turbo@2 dev",
    "yarn turbo@2 dev",
    "env -u",
    "env -u FOO",
  ])("returns none for %s", (script) => {
    expect(resolve(script)).toEqual({ kind: "none" });
  });

  it.each([
    ["npm@10.0.0", "npm run turbo-dev", "turbo dev", 2],
    ["npm@10.0.0", "npm run turbo-dev --", "turbo dev", 1],
    ["npm@10.0.0", "npm run turbo-dev", "turbo dev -- --fixed", 1],
    ["npm@10.0.0", "npm run turbo-dev --", "turbo dev -- --fixed", 0],
    ["pnpm@11.1.3", "pnpm run turbo-dev", "turbo dev", 1],
    ["pnpm@11.1.3", "pnpm run turbo-dev --", "turbo dev", 0],
    ["pnpm@11.1.3", "pnpm run turbo-dev", "turbo dev -- --fixed", 0],
    ["pnpm@11.1.3", "pnpm run turbo-dev --", "turbo dev -- --fixed", 0],
    ["bun@1.4.4", "bun run turbo-dev", "turbo dev", 2],
    ["bun@1.4.4", "bun run turbo-dev --", "turbo dev", 1],
    ["bun@1.4.4", "bun run turbo-dev", "turbo dev -- --fixed", 1],
    ["bun@1.4.4", "bun run turbo-dev --", "turbo dev -- --fixed", 0],
    ["yarn@1.22.19", "yarn run turbo-dev", "turbo dev", 2],
    ["yarn@1.22.19", "yarn run turbo-dev --", "turbo dev", 1],
    ["yarn@4.0.0", "yarn run turbo-dev", "turbo dev", 1],
    ["yarn@4.0.0", "yarn run turbo-dev --", "turbo dev", 0],
    ["yarn@1.22.19", "yarn turbo-dev", "turbo dev", 2],
    ["yarn@1.22.19", "yarn turbo-dev --", "turbo dev", 1],
    ["yarn@4.0.0", "yarn turbo-dev", "turbo dev", 1],
    ["yarn@4.0.0", "yarn turbo-dev --", "turbo dev", 0],
    ["npm@10.0.0", "FOO=1 npm run turbo-dev", "turbo dev", 2],
    ["npm@10.0.0", "FOO=1 npm run turbo-dev --", "turbo dev", 1],
    ["npm@10.0.0", "FOO=1 npm run turbo-dev", "turbo dev -- --fixed", 1],
    ["npm@10.0.0", "env FOO=1 npm run turbo-dev", "turbo dev", 2],
    ["npm@10.0.0", "env -u FOO npm run turbo-dev", "turbo dev", 2],
    ["npm@10.0.0", "env --unset=FOO npm run turbo-dev", "turbo dev", 2],
    ["npm@10.0.0", "cross-env NODE_ENV=test npm run turbo-dev", "turbo dev", 2],
    ["pnpm@11.1.3", "FOO=1 pnpm run turbo-dev", "turbo dev", 1],
    ["bun@1.4.4", "FOO=1 bun run turbo-dev", "turbo dev", 2],
    ["yarn@1.22.19", "FOO=1 yarn run turbo-dev", "turbo dev", 2],
    ["yarn@4.0.0", "FOO=1 yarn run turbo-dev", "turbo dev", 1],
    ["npm@10.0.0", "npm run turbo-dev", "npx turbo@2 dev", 2],
    ["npm@10.0.0", "npm --force run turbo-dev", "turbo dev", 2],
    ["npm@10.0.0", "npm run --script-shell sh turbo-dev", "turbo dev", 2],
  ])("normalizes %s one level through %s", (packageManager, dev, nested, separators) => {
    expect(resolve(dev, { "turbo-dev": nested, sh: "node mark.cjs" }, packageManager)).toEqual({
      kind: "forward",
      separators,
    });
  });

  it("ignores local scripts when a workspace filter targets another package", () => {
    expect(
      resolve(
        "pnpm run --filter web start",
        { web: "turbo dev", start: "turbo dev" },
        "pnpm@11.1.3"
      )
    ).toEqual({ kind: "none" });
    expect(resolve("pnpm --filter web exec turbo dev", {}, "pnpm@11.1.3")).toEqual({
      kind: "forward",
      separators: 1,
    });
  });

  it.each([
    ["yarn@1.22.19", "yarn start", { start: "turbo dev" }, 2],
    ["yarn@4.0.0", "yarn start", { start: "turbo dev" }, 1],
    ["pnpm@11.1.3", "pnpm start", { start: "turbo dev" }, 1],
    ["pnpm@11.1.3", "pnpm test", { test: "turbo dev" }, 1],
    ["pnpm@11.1.3", "pnpm t", { test: "turbo dev" }, 1],
    ["bun@1.4.4", "bun start", { start: "turbo dev" }, 2],
  ])(
    "forwards Turbo arguments through lifecycle shorthand %s (%s)",
    (packageManager, dev, extra, separators) => {
      expect(resolve(dev, extra, packageManager)).toEqual({
        kind: "forward",
        separators,
      });
    }
  );

  it("reports an unsafe nested Turbo script", () => {
    expect(
      resolve("npm run turbo-dev", { "turbo-dev": "turbo dev && node mark.cjs" }, "npm@10.0.0")
    ).toEqual({ kind: "unsafe", turbo: true });
  });

  it("returns none for a one-level non-Turbo script", () => {
    expect(resolve("npm run turbo-dev", { "turbo-dev": "node mark.cjs" }, "npm@10.0.0")).toEqual({
      kind: "none",
    });
  });

  it("follows delegation through several scripts and stops at a cycle", () => {
    const nested = { "turbo-dev": "npm run deeper", deeper: "turbo dev" };
    expect(resolve("npm run turbo-dev", nested, "npm@10.0.0")).toEqual({
      kind: "forward",
      separators: 3,
    });
    expect(resolve("npm run other", { other: "npm run dev" }, "npm@10.0.0")).toEqual({
      kind: "none",
    });
  });

  it("reports when Turbo delegation exceeds the depth limit", () => {
    const nested = {
      one: "npm run two",
      two: "npm run three",
      three: "npm run four",
      four: "npm run five",
      five: "npm run six",
      six: "turbo dev",
    };
    expect(resolve("npm run one", nested, "npm@10.0.0")).toEqual({ kind: "too-deep" });
  });

  it("returns none when the script is missing", () => {
    writePackage({});
    expect(resolveTurboRootForwarding("dev", pkgDir)).toEqual({ kind: "none" });
  });

  it("follows shorthand pnpm script delegation to Turbo", () => {
    expect(resolve("pnpm dev:turbo", { "dev:turbo": "turbo run dev" })).toEqual({
      kind: "forward",
      separators: 1,
    });
  });

  it.runIf(process.platform === "win32")("recognizes a turbo.cmd shim", () => {
    expect(resolve("turbo.cmd dev")).toEqual({ kind: "forward", separators: 1 });
  });
});

describe("resolveScriptArgForwarding", () => {
  let pkgDir: string;

  beforeEach(() => {
    pkgDir = temporaryDir("portless-script-forward-");
  });

  afterEach(() => {
    removeDir(pkgDir);
  });

  function resolve(
    dev: string,
    extraScripts: Record<string, string> = {},
    packageManager?: string
  ) {
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        name: "test-app",
        ...(packageManager ? { packageManager } : {}),
        scripts: { dev, ...extraScripts },
      })
    );
    return resolveScriptArgForwarding("dev", pkgDir);
  }

  it.each([
    ["node server.js", {}, undefined, 0],
    ["npm run start", { start: "node server.js" }, "npm@10.0.0", 1],
    ["npm run --silent start", { start: "node server.js" }, "npm@10.0.0", 1],
    ["npm run-script --silent start", { start: "node server.js" }, "npm@10.0.0", 1],
    ["npm run -- start", { start: "node server.js" }, "npm@10.0.0", 0],
    [
      "npm run --script-shell sh start",
      { sh: "npm run inner", start: "node server.js", inner: "node server.js" },
      "npm@10.0.0",
      1,
    ],
    [
      "npm run --script-shell sh start",
      { sh: "node x.js", start: "npm run inner", inner: "node server.js" },
      "npm@10.0.0",
      2,
    ],
    [
      "npm run --omit dev start",
      { start: "npm run inner", inner: "node server.js" },
      "npm@10.0.0",
      2,
    ],
    [
      "npm run --include dev start",
      { start: "npm run inner", inner: "node server.js" },
      "npm@10.0.0",
      2,
    ],
    ["npm run -m dev start", { start: "npm run inner", inner: "node server.js" }, "npm@10.0.0", 2],
    [
      "npm run --unknown-flag foo start",
      { foo: "npm run inner", start: "node server.js", inner: "node server.js" },
      "npm@10.0.0",
      2,
    ],
    ["npm run start -w web", { start: "npm run inner", inner: "node server.js" }, "npm@10.0.0", 1],
    ["npm run start --", { start: "node server.js" }, "npm@10.0.0", 0],
    ["npm run mid", { mid: "npm run start", start: "node server.js" }, "npm@10.0.0", 2],
    ["pnpm run start", { start: "node server.js" }, "pnpm@11.1.3", 0],
    [
      "pnpm run --filter web start",
      { web: "npm run inner", start: "npm run inner", inner: "node server.js" },
      "pnpm@11.1.3",
      0,
    ],
    [
      "pnpm --filter web run start",
      { web: "npm run inner", start: "npm run inner", inner: "node server.js" },
      "pnpm@11.1.3",
      0,
    ],
    [
      "pnpm -Fweb run start",
      { web: "npm run inner", start: "npm run inner", inner: "node server.js" },
      "pnpm@11.1.3",
      0,
    ],
    [
      "pnpm run --unknown-flag foo start",
      { foo: "npm run inner", inner: "node server.js" },
      "pnpm@11.1.3",
      0,
    ],
    ["bun run start", { start: "node server.js" }, "bun@1.4.4", 1],
    [
      "bun run --inspect start",
      { start: "npm run inner", inner: "node server.js" },
      "bun@1.4.4",
      2,
    ],
    [
      "bun run -Fweb start",
      { web: "npm run inner", start: "npm run inner", inner: "node server.js" },
      "bun@1.4.4",
      1,
    ],
    [
      "bun run --filter web start",
      { web: "npm run inner", inner: "node server.js" },
      "bun@1.4.4",
      1,
    ],
    [
      "bun run --filter web start",
      { web: "npm run inner", start: "npm run inner", inner: "node server.js" },
      "bun@1.4.4",
      1,
    ],
    ["yarn run start", { start: "node server.js" }, "yarn@1.22.19", 1],
    ["yarn run start", { start: "node server.js" }, "yarn@4.0.0", 0],
    [
      "yarn run --silent start",
      { start: "npm run inner", inner: "node server.js" },
      "yarn@1.22.22",
      2,
    ],
    ["yarn run --inspect start", { start: "node server.js" }, "yarn@1.22.22", 0],
    [
      "yarn run --inspect start",
      { start: "npm run inner", inner: "node server.js" },
      "yarn@4.0.0",
      1,
    ],
    ["yarn run --no-foo start", { start: "node server.js" }, "yarn@1.22.22", 0],
    ["yarn run --production start", { start: "node server.js" }, "yarn@1.22.22", 0],
    [
      "yarn --cwd apps/web run start",
      { "apps/web": "npm run inner", start: "npm run inner", inner: "node server.js" },
      "yarn@1.22.19",
      1,
    ],
    [
      "yarn --cwd apps/web run start",
      { "apps/web": "npm run inner", start: "npm run inner", inner: "node server.js" },
      "yarn@4.0.0",
      0,
    ],
    ["yarn start", { start: "node server.js" }, "yarn@1.22.19", 1],
    ["yarn start", { start: "node server.js" }, "yarn@4.0.0", 0],
    ["npm exec vite", {}, "npm@10.0.0", 1],
    ["npm exec -- vite", {}, "npm@10.0.0", 0],
  ])("resolves %s with %i separator(s)", (dev, extra, pm, separators) => {
    expect(resolve(dev, extra, pm)).toEqual({ kind: "forward", separators });
  });

  it("keeps a parent separator when the leaf has a literal separator", () => {
    expect(resolve("npm run start", { start: "node a.cjs -- --a" }, "npm@10.0.0")).toEqual({
      kind: "forward",
      separators: 1,
    });
  });

  it("stops delegation when a workspace target loops to the current script", () => {
    expect(resolve("npm run dev -w web", {}, "npm@10.0.0")).toEqual({
      kind: "forward",
      separators: 1,
    });
  });

  it("reports unsafe nested scripts and treats delegation cycles as leaves", () => {
    expect(resolve("npm run start", { start: "node a.js && node b.js" }, "npm@10.0.0")).toEqual({
      kind: "unsafe",
      scriptName: "start",
    });
    expect(resolve("npm run start", { start: "npm run dev" }, "npm@10.0.0")).toEqual({
      kind: "forward",
      separators: 2,
    });
  });
});
