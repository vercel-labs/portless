import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnChild } from "./cli-utils.js";

const originalPlatform = process.platform;
const pathDelimiter = path.delimiter;

class FakeChild extends EventEmitter {
  readonly pid: number;
  killCalls = 0;
  unrefCalls = 0;

  constructor(pid: number) {
    super();
    this.pid = pid;
  }

  kill(): boolean {
    this.killCalls += 1;
    return true;
  }

  unref(): void {
    this.unrefCalls += 1;
  }
}

type SpawnOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  detached?: boolean;
  stdio?: unknown;
  windowsVerbatimArguments?: boolean;
  windowsHide?: boolean;
};

type SpawnCall = {
  command: string;
  args: string[];
  options: SpawnOptions | undefined;
  child: FakeChild;
};

function writeFile(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "");
}

function launchedCalls(calls: readonly SpawnCall[]): SpawnCall[] {
  return calls.filter((call) => call.args[0] !== "-e");
}

function watcherCalls(calls: readonly SpawnCall[]): SpawnCall[] {
  return calls.filter((call) => call.args[0] === "-e");
}

/**
 * Read the executable token out of a cmd.exe command line, dropping the outer
 * quote pair that `cmd.exe /s /c` strips before running the command.
 */
function firstCommandToken(commandLine: string): string {
  let rest = commandLine;
  if (rest.startsWith('"') && rest.endsWith('"')) rest = rest.slice(1, -1);
  if (rest.startsWith('"')) {
    const end = rest.indexOf('"', 1);
    return end === -1 ? rest.slice(1) : rest.slice(1, end);
  }
  return rest.split(" ")[0];
}

describe.skipIf(process.platform === "win32")("spawnChild on POSIX", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-spawn-posix-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("runs a node_modules/.bin command without shell expansion", async () => {
    const binDir = path.join(tmpDir, "node_modules", ".bin");
    const printer = path.join(binDir, "arg-printer");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(
      printer,
      [
        "#!/bin/sh",
        'out="$1"',
        "shift",
        ': > "$out"',
        'for arg in "$@"; do printf \'%s\\000\' "$arg" >> "$out"; done',
        "",
      ].join("\n")
    );
    fs.chmodSync(printer, 0o755);

    const outFile = path.join(tmpDir, "args.bin");
    const args = ["hello world", 'said "hi"', "$PORTLESS_SPAWN_TEST", "", "a;b", "back\\slash"];
    const child = spawnChild(["arg-printer", outFile, ...args], {
      cwd: tmpDir,
      env: { ...process.env, PORTLESS_SPAWN_TEST: "expanded" },
      stdio: "ignore",
    });

    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (exitCode) => resolve(exitCode));
    });

    expect(code).toBe(0);
    const written = fs.readFileSync(outFile, "utf8").split("\0").slice(0, -1);
    expect(written).toEqual(args);
  });

  it("reports the PID of the command instead of the shell", async () => {
    const child = spawnChild(
      [process.execPath, "-e", "process.stdout.write(String(process.pid))"],
      {
        cwd: tmpDir,
        stdio: ["ignore", "pipe", "ignore"],
      }
    );
    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });

    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (exitCode) => resolve(exitCode));
    });

    expect(code).toBe(0);
    expect(stdout).toBe(String(child.pid));
  });

  it("keeps a failed spawn from crashing when no caller listens for errors", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    spawnChild(["echo", "hi"], { cwd: path.join(tmpDir, "missing") });
    await vi.waitFor(() => {
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Failed to run echo"));
    });
  });
});

describe.runIf(process.platform === "win32")("spawnChild on native Windows", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless spawn native "));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function runWithLongPath(argv: readonly string[], binDir: string) {
    const system32 = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
    const filler = `${path.join(tmpDir, "missing")}${pathDelimiter}`;
    const padding = filler.repeat(Math.ceil(8192 / filler.length));
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === "PATH") delete env[key];
    }
    env.Path = `${padding}${binDir}${pathDelimiter}${system32}`;
    env.PATHEXT = ".COM;.EXE;.BAT;.CMD";

    const child = spawnChild(argv, { cwd: tmpDir, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });

    expect(code, stderr).toBe(0);
    return { stdout, pid: child.pid };
  }

  it("preserves arguments through a .cmd shim on a long PATH", async () => {
    const binDir = path.join(tmpDir, "shim bin");
    const scriptPath = path.join(tmpDir, "print-args.cjs");
    fs.mkdirSync(binDir);
    fs.writeFileSync(scriptPath, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
    fs.writeFileSync(
      path.join(binDir, "print-args.cmd"),
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`
    );
    const args = [
      "plain",
      "hello world",
      "a&b",
      'a"b',
      'a\\"b',
      '{"path":"C:\\\\foo\\\\"}',
      "C:\\dir with space\\",
      "after-slash",
      "",
    ];

    const { stdout } = await runWithLongPath(["print-args", ...args], binDir);

    expect(JSON.parse(stdout)).toEqual(args);
  });

  it("spawns node directly from a long mixed-case Path", async () => {
    const node = path.basename(process.execPath, ".exe");
    const { stdout, pid } = await runWithLongPath(
      [node, "-e", "process.stdout.write(String(process.pid))"],
      path.dirname(process.execPath)
    );

    expect(stdout).toBe(String(pid));
  });
});

describe("spawnChild on Windows", () => {
  let tmpDir: string;
  let calls: SpawnCall[];
  let cliUtils: typeof import("./cli-utils.js");
  let nextPid: number;

  beforeAll(() => {
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  });

  afterAll(() => {
    Object.defineProperty(process, "platform", { configurable: true, value: originalPlatform });
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  beforeEach(async () => {
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
    vi.resetModules();
    calls = [];
    nextPid = 7000;
    const spawn = vi.fn((command: string, args: readonly string[] = [], options?: SpawnOptions) => {
      const child = new FakeChild(nextPid++);
      calls.push({ command, args: [...args], options, child });
      return child;
    });
    vi.doMock("node:child_process", async () => {
      const actual =
        await vi.importActual<typeof import("node:child_process")>("node:child_process");
      return { ...actual, spawn };
    });
    cliUtils = await import("./cli-utils.js");
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-spawn-win-"));
  });

  afterEach(() => {
    for (const call of calls) {
      if (call.args[0] === "-e") continue;
      call.child.emit("exit", 0, null);
      call.child.removeAllListeners();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.doUnmock("node:child_process");
    vi.restoreAllMocks();
  });

  it("spawns .exe and .com binaries directly, bypassing cmd.exe", () => {
    const binDir = path.join(tmpDir, "bin");
    writeFile(path.join(binDir, "direct.exe"));
    writeFile(path.join(binDir, "legacy.com"));
    const env = { PATH: binDir, PATHEXT: ".EXE;.COM" };

    cliUtils.spawnChild(["direct", "--flag"], { env, cwd: tmpDir });
    cliUtils.spawnChild(["legacy", "arg"], { env, cwd: tmpDir });

    const launches = launchedCalls(calls);
    expect(launches).toHaveLength(2);
    expect(launches[0].command).toBe(path.resolve(binDir, "direct.exe"));
    expect(launches[0].args).toEqual(["--flag"]);
    expect(launches[0].options?.windowsVerbatimArguments).toBeUndefined();
    expect(launches[0].options?.detached).toBeUndefined();
    expect(launches[1].command).toBe(path.resolve(binDir, "legacy.com"));
  });

  it("resolves executables from a PATH longer than the cmd.exe limit", () => {
    const binDir = path.join(tmpDir, "bin");
    writeFile(path.join(binDir, "longpath.exe"));
    const env = { PATH: `${"x".repeat(8200)}${pathDelimiter}${binDir}`, PATHEXT: ".EXE" };

    cliUtils.spawnChild(["longpath"], { env, cwd: tmpDir });

    const [launch] = launchedCalls(calls);
    expect(launch.command).toBe(path.resolve(binDir, "longpath.exe"));
    expect(launch.options?.env?.PATH?.length).toBeGreaterThan(8191);
  });

  it("strips quotes around PATH entries", () => {
    const binDir = path.join(tmpDir, "quoted dir");
    writeFile(path.join(binDir, "quoted.exe"));

    cliUtils.spawnChild(["quoted"], {
      env: { PATH: `"${binDir}"`, PATHEXT: ".EXE" },
      cwd: tmpDir,
    });

    expect(launchedCalls(calls)[0].command).toBe(path.resolve(binDir, "quoted.exe"));
  });

  it("resolves relative PATH entries from the child working directory", () => {
    const binDir = path.join(tmpDir, "relative-bin");
    writeFile(path.join(binDir, "tool.exe"));

    cliUtils.spawnChild(["tool"], {
      env: { PATH: "relative-bin", PATHEXT: ".EXE" },
      cwd: tmpDir,
    });

    expect(launchedCalls(calls)[0].command).toBe(path.join(binDir, "tool.exe"));
  });

  it("routes .cmd and .bat shims through ComSpec with verbatim arguments", () => {
    const binDir = path.join(tmpDir, "space dir");
    const cmdPath = path.join(binDir, "run tool.cmd");
    const batPath = path.join(binDir, "build.bat");
    writeFile(cmdPath);
    writeFile(batPath);
    const env = { PATH: binDir, PATHEXT: ".CMD;.BAT", COMSPEC: "/fake/cmd" };

    cliUtils.spawnChild(["run tool", "hello world"], { env, cwd: tmpDir });
    cliUtils.spawnChild(["build"], { env, cwd: tmpDir });

    const launches = launchedCalls(calls);
    expect(launches).toHaveLength(2);
    for (const launch of launches) {
      expect(launch.command).toBe("/fake/cmd");
      expect(launch.args.slice(0, 4)).toEqual(["/d", "/v:off", "/s", "/c"]);
      expect(launch.args).toHaveLength(5);
      expect(launch.options?.windowsVerbatimArguments).toBe(true);
    }
    expect(firstCommandToken(launches[0].args[4])).toBe(path.resolve(cmdPath));
    expect(firstCommandToken(launches[1].args[4])).toBe(path.resolve(batPath));
  });

  it("falls back to cmd.exe when ComSpec is not set", () => {
    const binDir = path.join(tmpDir, "bin");
    writeFile(path.join(binDir, "tool.cmd"));

    cliUtils.spawnChild(["tool"], { env: { PATH: binDir, PATHEXT: ".CMD" }, cwd: tmpDir });

    expect(launchedCalls(calls)[0].command).toBe("cmd.exe");
  });

  it("routes .cmd shims from a PATH longer than the cmd.exe limit", () => {
    const binDir = path.join(tmpDir, "bin");
    writeFile(path.join(binDir, "longcmd.cmd"));
    const env = { PATH: `${"y".repeat(8200)}${pathDelimiter}${binDir}`, PATHEXT: ".CMD" };

    cliUtils.spawnChild(["longcmd"], { env, cwd: tmpDir });

    const [launch] = launchedCalls(calls);
    expect(launch.command).toBe("cmd.exe");
    expect(launch.options?.windowsVerbatimArguments).toBe(true);
    expect(firstCommandToken(launch.args[4])).toBe(path.resolve(binDir, "longcmd.cmd"));
  });

  it("uses a single cmd.exe quoting dialect that keeps arguments intact", () => {
    const binDir = path.join(tmpDir, "bin");
    const shim = path.join(binDir, "tool.cmd");
    writeFile(shim);
    const trailingPath = "C:\\dir with space\\";
    const args = [
      "plain",
      "hello world",
      "a&b",
      "a|b",
      "a^b",
      "a(b)",
      "100%",
      'a"b',
      'a\\"b',
      '{"path":"C:\\\\foo\\\\"}',
      "",
      trailingPath,
    ];

    cliUtils.spawnChild(["tool", ...args], {
      env: { PATH: binDir, PATHEXT: ".CMD" },
      cwd: tmpDir,
    });

    const commandLine = launchedCalls(calls)[0].args[4];
    const resolvedShim = path.resolve(shim);
    const quotedShim = /[\s"&|<>^()%!]/.test(resolvedShim)
      ? `"${resolvedShim.replace(/"/g, '""')}"`
      : resolvedShim;
    const quotedTrailingPath = '"C:\\dir with space\\\\"';
    const expected = `"${[
      quotedShim,
      "plain",
      '"hello world"',
      '"a&b"',
      '"a|b"',
      '"a^b"',
      '"a(b)"',
      '"100%"',
      '"a""b"',
      '"a\\\\""b"',
      '"{""path"":""C:\\\\foo\\\\\\\\""}"',
      '""',
      quotedTrailingPath,
    ].join(" ")}"`;

    expect(commandLine).toBe(expected);
    expect(commandLine).not.toMatch(/(?<!\\)\\"/);
  });

  it("prefers a .cmd shim over an extensionless POSIX shim", () => {
    const binDir = path.join(tmpDir, "node_modules", ".bin");
    writeFile(path.join(binDir, "pnpm"));
    writeFile(path.join(binDir, "pnpm.cmd"));

    cliUtils.spawnChild(["pnpm", "install"], {
      env: { PATH: "", PATHEXT: ".CMD" },
      cwd: tmpDir,
    });

    const launches = launchedCalls(calls);
    expect(launches).toHaveLength(1);
    expect(launches[0].command).toBe("cmd.exe");
    expect(firstCommandToken(launches[0].args[4])).toBe(path.resolve(binDir, "pnpm.cmd"));
  });

  it("never executes an extensionless shim directly", () => {
    const binDir = path.join(tmpDir, "bin");
    writeFile(path.join(binDir, "shim"));

    cliUtils.spawnChild(["shim"], { env: { PATH: binDir, PATHEXT: ".CMD" }, cwd: tmpDir });

    const [launch] = launchedCalls(calls);
    expect(launch.command).toBe("cmd.exe");
    expect(firstCommandToken(launch.args[4])).toBe("shim");
  });

  it("never resolves a directory as the executable", () => {
    const binDir = path.join(tmpDir, "bin");
    fs.mkdirSync(path.join(binDir, "tool"), { recursive: true });
    fs.mkdirSync(path.join(binDir, "tool.exe"), { recursive: true });

    cliUtils.spawnChild(["tool"], { env: { PATH: binDir, PATHEXT: ".EXE" }, cwd: tmpDir });

    const [launch] = launchedCalls(calls);
    expect(launch.command).toBe("cmd.exe");
    expect(launch.options?.windowsVerbatimArguments).toBe(true);
  });

  it("honors PATHEXT order before falling back to the default list", () => {
    const binDir = path.join(tmpDir, "ordered");
    writeFile(path.join(binDir, "tool.exe"));
    writeFile(path.join(binDir, "tool.cmd"));

    cliUtils.spawnChild(["tool"], {
      env: { PATH: binDir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      cwd: tmpDir,
    });
    cliUtils.spawnChild(["tool"], {
      env: { PATH: binDir, PATHEXT: ".CMD;.EXE" },
      cwd: tmpDir,
    });

    const launches = launchedCalls(calls);
    expect(launches[0].command).toBe(path.resolve(binDir, "tool.exe"));
    expect(launches[1].command).toBe("cmd.exe");
    expect(firstCommandToken(launches[1].args[4])).toBe(path.resolve(binDir, "tool.cmd"));
  });

  it("uses the default extension order when PATHEXT is missing or empty", () => {
    const binDir = path.join(tmpDir, "bin");
    writeFile(path.join(binDir, "tool.exe"));
    writeFile(path.join(binDir, "tool.bat"));
    const envs = [
      { PATH: binDir },
      { PATH: binDir, PATHEXT: "" },
      { PATH: binDir, PATHEXT: ";;;" },
    ];

    for (const env of envs) cliUtils.spawnChild(["tool"], { env, cwd: tmpDir });

    const launches = launchedCalls(calls);
    expect(launches).toHaveLength(3);
    for (const launch of launches) {
      expect(launch.command).toBe(path.resolve(binDir, "tool.exe"));
    }
  });

  it("resolves path-like commands against the provided cwd", () => {
    const appDir = path.join(tmpDir, "app");
    writeFile(path.join(appDir, "sub", "tool.exe"));
    writeFile(path.join(appDir, "sub", "runner.cmd"));
    const env = { PATH: "", PATHEXT: ".EXE;.CMD" };

    cliUtils.spawnChild(["./sub/tool"], { env, cwd: appDir });
    cliUtils.spawnChild([path.join(appDir, "sub", "runner.cmd")], { env, cwd: appDir });

    const launches = launchedCalls(calls);
    expect(launches[0].command).toBe(path.resolve(appDir, "sub", "tool.exe"));
    expect(launches[1].command).toBe("cmd.exe");
    expect(firstCommandToken(launches[1].args[4])).toBe(path.resolve(appDir, "sub", "runner.cmd"));
  });

  it("prefers an existing explicit .exe over an appended PATHEXT extension", () => {
    const executable = path.join(tmpDir, "tool.exe");
    writeFile(executable);
    writeFile(path.join(tmpDir, "tool.exe.cmd"));

    cliUtils.spawnChild(["./tool.exe"], { env: { PATH: "", PATHEXT: ".CMD" }, cwd: tmpDir });

    expect(launchedCalls(calls)[0].command).toBe(executable);
  });

  it("routes an explicit non-PATHEXT extension through cmd.exe", () => {
    const binDir = path.join(tmpDir, "bin");
    writeFile(path.join(binDir, "script.py"));

    cliUtils.spawnChild(["./bin/script.py"], {
      env: { PATH: "", PATHEXT: ".EXE;.CMD" },
      cwd: tmpDir,
    });

    const [launch] = launchedCalls(calls);
    expect(launch.command).toBe("cmd.exe");
    expect(firstCommandToken(launch.args[4])).toBe(path.resolve(binDir, "script.py"));
  });

  it("routes unresolved commands such as builtins through cmd.exe", () => {
    const emptyDir = path.join(tmpDir, "empty");
    fs.mkdirSync(emptyDir, { recursive: true });

    cliUtils.spawnChild(["echo", "hello world"], {
      env: { PATH: emptyDir, PATHEXT: ".EXE" },
      cwd: tmpDir,
    });

    const [launch] = launchedCalls(calls);
    expect(launch.command).toBe("cmd.exe");
    expect(launch.args[4]).toBe('"echo "hello world""');
  });

  it("normalizes Path and path casing into one PATH without mutating caller env", () => {
    const projectDir = path.join(tmpDir, "project");
    const binDir = path.join(projectDir, "node_modules", ".bin");
    fs.mkdirSync(binDir, { recursive: true });
    const withPath = { Path: "/case-check" };
    const withLower = { path: "/lower-check" };

    cliUtils.spawnChild(["tool"], { env: withPath, cwd: projectDir });
    cliUtils.spawnChild(["tool"], { env: withLower, cwd: projectDir });

    const launches = launchedCalls(calls);
    for (const launch of launches) {
      const env = launch.options?.env ?? {};
      expect(Object.keys(env).filter((key) => key.toUpperCase() === "PATH")).toEqual(["PATH"]);
      expect(env.PATH?.split(pathDelimiter)[0]).toBe(binDir);
    }
    expect(launches[0].options?.env?.PATH).toContain("/case-check");
    expect(launches[1].options?.env?.PATH).toContain("/lower-check");
    expect(withPath).toEqual({ Path: "/case-check" });
    expect(withLower).toEqual({ path: "/lower-check" });
  });

  it("registers one orphan watcher per child and clears it on exit or error", () => {
    const binDir = path.join(tmpDir, "bin");
    writeFile(path.join(binDir, "tool.exe"));
    const env = { PATH: binDir, PATHEXT: ".EXE" };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const baseline = process.listenerCount("exit");

    const first = cliUtils.spawnChild(["tool"], { env, cwd: tmpDir });
    const second = cliUtils.spawnChild(["tool"], { env, cwd: tmpDir });

    expect(watcherCalls(calls)).toHaveLength(2);
    expect(watcherCalls(calls)[0].child.unrefCalls).toBe(1);
    expect(process.listenerCount("exit")).toBe(baseline + 1);

    first.emit("exit", 0, null);
    expect(watcherCalls(calls)[0].child.killCalls).toBe(1);
    expect(process.listenerCount("exit")).toBe(baseline + 1);

    second.emit("error", new Error("boom"));
    expect(watcherCalls(calls)[1].child.killCalls).toBe(1);
    expect(process.listenerCount("exit")).toBe(baseline);
  });

  it("ignores an asynchronous watcher launch error", () => {
    cliUtils.spawnChild(["echo"], { env: { PATH: "" }, cwd: tmpDir });

    const [watcher] = watcherCalls(calls);
    expect(() => watcher.child.emit("error", new Error("watcher launch failed"))).not.toThrow();
  });

  it("stops remaining orphan watchers when an earlier watcher kill throws", () => {
    const baseline = new Set(process.rawListeners("exit"));
    const options = { env: { PATH: "" }, cwd: tmpDir };
    cliUtils.spawnChild(["echo"], options);
    cliUtils.spawnChild(["echo"], options);

    const [first, second] = watcherCalls(calls);
    const failKill = vi.spyOn(first.child, "kill").mockImplementationOnce(() => {
      throw new Error("watcher kill failed");
    });
    const [stop] = process.rawListeners("exit").filter((listener) => !baseline.has(listener));

    expect(stop).toBeDefined();
    expect(() => stop.call(process, 0)).not.toThrow();
    expect(failKill).toHaveBeenCalledTimes(1);
    expect(second.child.killCalls).toBe(1);
  });

  it("adds only one process exit listener for many concurrent children", () => {
    const binDir = path.join(tmpDir, "bin");
    writeFile(path.join(binDir, "tool.exe"));
    const env = { PATH: binDir, PATHEXT: ".EXE" };
    const baseline = process.listenerCount("exit");

    const children = Array.from({ length: 12 }, () =>
      cliUtils.spawnChild(["tool"], { env, cwd: tmpDir })
    );

    expect(watcherCalls(calls)).toHaveLength(12);
    expect(process.listenerCount("exit")).toBe(baseline + 1);

    for (const child of children) child.emit("exit", 0, null);
    expect(process.listenerCount("exit")).toBe(baseline);
  });

  it("guarantees error handling without duplicating caller diagnostics", () => {
    const binDir = path.join(tmpDir, "bin");
    writeFile(path.join(binDir, "tool.exe"));
    const env = { PATH: binDir, PATHEXT: ".EXE" };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const unguarded = cliUtils.spawnChild(["tool"], { env, cwd: tmpDir });
    expect(() => unguarded.emit("error", new Error("spawn failed"))).not.toThrow();
    expect(errorSpy).toHaveBeenCalledWith("Failed to run tool: spawn failed");

    errorSpy.mockClear();

    const guarded = cliUtils.spawnChild(["tool"], { env, cwd: tmpDir });
    const caller = vi.fn();
    guarded.on("error", caller);
    guarded.emit("error", new Error("caller handled"));

    expect(caller).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();

    guarded.off("error", caller);
    guarded.emit("error", new Error("caller removed"));
    expect(errorSpy).toHaveBeenCalledWith("Failed to run tool: caller removed");

    for (const method of ["once", "prependOnceListener"] as const) {
      errorSpy.mockClear();
      const child = cliUtils.spawnChild(["tool"], { env, cwd: tmpDir });
      const onceCaller = vi.fn();
      child[method]("error", onceCaller);
      child.emit("error", new Error("once handled"));

      expect(onceCaller).toHaveBeenCalledTimes(1);
      expect(errorSpy).not.toHaveBeenCalled();

      child.emit("error", new Error("second error"));
      expect(onceCaller).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith("Failed to run tool: second error");
    }
  });

  it("rejects an empty argv", () => {
    expect(() => cliUtils.spawnChild([])).toThrow(/non-empty/);
    expect(calls).toHaveLength(0);
  });
});
