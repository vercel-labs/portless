import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import {
  loadConfig,
  resolveAppConfig,
  resolveAppAllocation,
  resolveAppHost,
  resolveScript,
  resolveScriptCommand,
  scriptRunCommand,
  isYarnClassic,
  packageManagerExec,
  detectPackageManager,
  hasScript,
  splitCommand,
  isServerCommand,
  ConfigValidationError,
} from "./config.js";
import type { PortlessConfig } from "./config.js";

function createTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "portless-config-test-"));
}

function cleanupDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

describe("splitCommand", () => {
  it("splits on whitespace", () => {
    expect(splitCommand("next dev")).toEqual(["next", "dev"]);
  });

  it("handles multiple spaces", () => {
    expect(splitCommand("next   dev")).toEqual(["next", "dev"]);
  });

  it("trims leading/trailing whitespace", () => {
    expect(splitCommand("  next dev  ")).toEqual(["next", "dev"]);
  });

  it("handles single-word command", () => {
    expect(splitCommand("vitest")).toEqual(["vitest"]);
  });

  it("returns empty array for empty string", () => {
    expect(splitCommand("")).toEqual([]);
  });

  it("preserves single-quoted arguments", () => {
    expect(splitCommand("NODE_OPTIONS='--max-old-space-size=4096' next dev")).toEqual([
      "NODE_OPTIONS=--max-old-space-size=4096",
      "next",
      "dev",
    ]);
  });

  it("preserves double-quoted arguments", () => {
    expect(splitCommand('echo "hello world"')).toEqual(["echo", "hello world"]);
  });

  it("handles mixed quotes", () => {
    expect(splitCommand(`KEY='val with spaces' CMD="another arg"`)).toEqual([
      "KEY=val with spaces",
      "CMD=another arg",
    ]);
  });

  it("handles quotes within a token", () => {
    expect(splitCommand("--flag='some value'")).toEqual(["--flag=some value"]);
  });

  it("handles backslash-escaped double quotes", () => {
    expect(splitCommand('echo \\"hello\\"')).toEqual(["echo", '"hello"']);
  });

  it("handles backslash-escaped single quotes", () => {
    expect(splitCommand("echo \\'hello\\'")).toEqual(["echo", "'hello'"]);
  });

  it("handles escaped backslash", () => {
    expect(splitCommand("echo \\\\path")).toEqual(["echo", "\\path"]);
  });

  it("handles backslash-escaped spaces", () => {
    expect(splitCommand("path\\ with\\ spaces arg")).toEqual(["path with spaces", "arg"]);
  });

  it("preserves backslash inside single quotes (POSIX behavior)", () => {
    expect(splitCommand("echo 'hello\\nworld'")).toEqual(["echo", "hello\\nworld"]);
  });
});

describe("loadConfig", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = createTmpDir();
  });

  afterEach(() => {
    cleanupDir(tmpDir);
  });

  it("returns null when no portless.json exists", () => {
    expect(loadConfig(tmpDir)).toBeNull();
  });

  it("loads portless.json from cwd", () => {
    fs.writeFileSync(path.join(tmpDir, "portless.json"), JSON.stringify({ name: "myapp" }));
    const result = loadConfig(tmpDir);
    expect(result).not.toBeNull();
    expect(result!.config.name).toBe("myapp");
    expect(result!.configDir).toBe(tmpDir);
    expect(result!.source).toBe("portless.json");
  });

  it("uses the first available config and resolves apps from the project root", () => {
    const configDir = path.join(tmpDir, ".config");
    fs.mkdirSync(configDir);
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ portless: { name: "pkg" } })
    );
    fs.writeFileSync(
      path.join(configDir, "portless.json"),
      JSON.stringify({ apps: { "apps/web": { name: "nested" } } })
    );
    fs.writeFileSync(path.join(tmpDir, "portless.json"), JSON.stringify({ name: "root" }));

    expect(loadConfig(tmpDir)).toEqual({
      config: { name: "root" },
      configDir: tmpDir,
      source: "portless.json",
    });
    fs.unlinkSync(path.join(tmpDir, "portless.json"));
    const nested = loadConfig(tmpDir)!;
    expect(nested.source).toBe(".config/portless.json");
    expect(nested.configDir).toBe(tmpDir);
    expect(
      resolveAppConfig(nested.config, nested.configDir, path.join(tmpDir, "apps/web"))
    ).toEqual({
      name: "nested",
    });
    fs.unlinkSync(path.join(configDir, "portless.json"));
    expect(loadConfig(tmpDir)).toEqual({
      config: { name: "pkg" },
      configDir: tmpDir,
      source: "package.json",
    });
  });

  it("falls back to package.json when .config is a file", () => {
    fs.writeFileSync(path.join(tmpDir, ".config"), "not a directory");
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ portless: "pkg" }));
    expect(loadConfig(tmpDir)).toEqual({
      config: { name: "pkg" },
      configDir: tmpDir,
      source: "package.json",
    });
  });

  it("does not fall through invalid or unreadable standalone configs", () => {
    const nestedDir = path.join(tmpDir, ".config");
    fs.mkdirSync(nestedDir);
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ portless: { name: "pkg" } })
    );
    const root = path.join(tmpDir, "portless.json");
    const nested = path.join(nestedDir, "portless.json");
    fs.writeFileSync(nested, JSON.stringify({ name: "nested" }));
    fs.writeFileSync(root, "{");
    expect(() => loadConfig(tmpDir)).toThrow(`Invalid JSON in ${root}`);
    fs.writeFileSync(root, "[]");
    expect(() => loadConfig(tmpDir)).toThrow(ConfigValidationError);
    fs.unlinkSync(root);
    fs.writeFileSync(nested, "{");
    expect(() => loadConfig(tmpDir)).toThrow(`Invalid JSON in ${nested}`);
    fs.unlinkSync(nested);
    fs.mkdirSync(nested);
    expect(() => loadConfig(tmpDir)).toThrow();
  });

  it("does not walk up from a subdirectory", () => {
    fs.writeFileSync(path.join(tmpDir, "portless.json"), JSON.stringify({ name: "myapp" }));
    const subDir = path.join(tmpDir, "src", "components");
    fs.mkdirSync(subDir, { recursive: true });
    expect(loadConfig(subDir)).toBeNull();
  });

  it("loads config with all fields", () => {
    const config = { name: "myapp", script: "start", appPort: 3000 };
    fs.writeFileSync(path.join(tmpDir, "portless.json"), JSON.stringify(config));
    const result = loadConfig(tmpDir);
    expect(result!.config).toEqual(config);
  });

  it("loads config with proxy field", () => {
    fs.writeFileSync(
      path.join(tmpDir, "portless.json"),
      JSON.stringify({ name: "myapp", proxy: false })
    );
    const result = loadConfig(tmpDir);
    expect(result!.config.proxy).toBe(false);
  });

  it("loads config with apps map", () => {
    const config = {
      apps: {
        "apps/web": { name: "web" },
        "apps/api": { name: "api", script: "start" },
      },
    };
    fs.writeFileSync(path.join(tmpDir, "portless.json"), JSON.stringify(config));
    const result = loadConfig(tmpDir);
    expect(result!.config.apps).toBeDefined();
    expect(Object.keys(result!.config.apps!)).toHaveLength(2);
  });

  it("loads empty object config", () => {
    fs.writeFileSync(path.join(tmpDir, "portless.json"), "{}");
    const result = loadConfig(tmpDir);
    expect(result).not.toBeNull();
    expect(result!.config).toEqual({});
  });

  it("loads config from package.json portless key", () => {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "test", portless: { name: "myapp", script: "dev" } })
    );
    const result = loadConfig(tmpDir);
    expect(result).not.toBeNull();
    expect(result!.config.name).toBe("myapp");
    expect(result!.config.script).toBe("dev");
    expect(result!.configDir).toBe(tmpDir);
    expect(result!.source).toBe("package.json");
  });

  it("loads string shorthand from package.json portless key", () => {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "test", portless: "myapp" })
    );
    const result = loadConfig(tmpDir);
    expect(result).not.toBeNull();
    expect(result!.config.name).toBe("myapp");
  });

  it("ignores empty string portless key", () => {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "test", portless: "" })
    );
    expect(loadConfig(tmpDir)).toBeNull();
  });

  it("prefers portless.json over package.json portless key", () => {
    fs.writeFileSync(path.join(tmpDir, "portless.json"), JSON.stringify({ name: "from-file" }));
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "test", portless: { name: "from-pkg" } })
    );
    const result = loadConfig(tmpDir);
    expect(result!.config.name).toBe("from-file");
  });

  it("ignores package.json without portless key", () => {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "test", scripts: { dev: "next dev" } })
    );
    expect(loadConfig(tmpDir)).toBeNull();
  });

  it("does not walk up to find package.json portless key", () => {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "test", portless: { name: "root-app" } })
    );
    const subDir = path.join(tmpDir, "packages", "web");
    fs.mkdirSync(subDir, { recursive: true });
    expect(loadConfig(subDir)).toBeNull();
  });
});

describe("loadConfig validation", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = createTmpDir();
  });

  afterEach(() => {
    cleanupDir(tmpDir);
  });

  it("throws on invalid JSON", () => {
    fs.writeFileSync(path.join(tmpDir, "portless.json"), "not json");
    expect(() => loadConfig(tmpDir)).toThrow(ConfigValidationError);
  });

  it("throws when config is an array", () => {
    fs.writeFileSync(path.join(tmpDir, "portless.json"), "[]");
    expect(() => loadConfig(tmpDir)).toThrow(ConfigValidationError);
  });

  it("throws when name is a number", () => {
    fs.writeFileSync(path.join(tmpDir, "portless.json"), JSON.stringify({ name: 42 }));
    expect(() => loadConfig(tmpDir)).toThrow(ConfigValidationError);
  });

  it("throws when name is empty string", () => {
    fs.writeFileSync(path.join(tmpDir, "portless.json"), JSON.stringify({ name: "" }));
    expect(() => loadConfig(tmpDir)).toThrow(ConfigValidationError);
  });

  it("throws when appPort is out of range", () => {
    fs.writeFileSync(path.join(tmpDir, "portless.json"), JSON.stringify({ appPort: 99999 }));
    expect(() => loadConfig(tmpDir)).toThrow(ConfigValidationError);
  });

  it("throws when appPort is a string", () => {
    fs.writeFileSync(path.join(tmpDir, "portless.json"), JSON.stringify({ appPort: "3000" }));
    expect(() => loadConfig(tmpDir)).toThrow(ConfigValidationError);
  });

  it("accepts a loopback appHost and rejects any other address", () => {
    fs.writeFileSync(path.join(tmpDir, "portless.json"), JSON.stringify({ appHost: "127.0.0.2" }));
    expect(loadConfig(tmpDir)?.config.appHost).toBe("127.0.0.2");

    for (const appHost of ["0.0.0.0", "localhost", "192.168.1.4", "", "::2"]) {
      fs.writeFileSync(path.join(tmpDir, "portless.json"), JSON.stringify({ appHost }));
      expect(() => loadConfig(tmpDir), appHost).toThrow(ConfigValidationError);
    }
  });

  it("rejects a non-loopback appHost in an apps entry", () => {
    fs.writeFileSync(
      path.join(tmpDir, "portless.json"),
      JSON.stringify({ apps: { "packages/web": { appHost: "10.0.0.2" } } })
    );
    expect(() => loadConfig(tmpDir)).toThrow(/"apps\.packages\/web\.appHost"/);
  });

  it("throws when apps entry is not an object", () => {
    fs.writeFileSync(
      path.join(tmpDir, "portless.json"),
      JSON.stringify({ apps: { "apps/web": "bad" } })
    );
    expect(() => loadConfig(tmpDir)).toThrow(ConfigValidationError);
  });

  it("rejects invalid worktree options", () => {
    const cases: [unknown, RegExp][] = [
      ["branch", /must be an object/],
      [{ prefix: "full" }, /"last-segment", "branch", or "directory"/],
      [{ hostnameTemplate: "tenant.{name}" }, /\{worktree\}/],
      [{ hostnameTemplate: "" }, /hostnameTemplate/],
      [{ flat: "true" }, /worktree.flat/],
      ...[
        "",
        ".example",
        "example.",
        "a..example",
        "-bad.example",
        "bad_.example",
        "a".repeat(64),
      ].map((base): [unknown, RegExp] => [{ base }, /worktree.base/]),
      [{ base: 42 }, /worktree.base/],
    ];
    for (const [worktree, message] of cases) {
      fs.writeFileSync(path.join(tmpDir, "portless.json"), JSON.stringify({ worktree }));
      expect(() => loadConfig(tmpDir)).toThrow(message);
    }
  });

  it("validates worktree layout fields in top-level and app configs", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const configFile = path.join(tmpDir, "portless.json");
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        worktree: { flat: false, base: "Example.COM" },
        apps: { "apps/web": { worktree: { flat: true, base: "local" } } },
      })
    );
    expect(loadConfig(tmpDir)?.config.worktree).toEqual({ flat: false, base: "Example.COM" });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    fs.writeFileSync(
      configFile,
      JSON.stringify({ apps: { "apps/web": { worktree: { base: "bad." } } } })
    );
    expect(() => loadConfig(tmpDir)).toThrow(/apps\.apps\/web\.worktree\.base/);
  });

  it("validates rendered hostnameTemplate labels in every config location", () => {
    const valid = [
      "tenant.{worktree}",
      "{worktree}-{name}",
      "a.b.{worktree}",
      "UPPER-CASE.{worktree}",
      `${"a".repeat(70)}.{worktree}`,
    ];
    const invalid = [
      ".{worktree}",
      "tenant_{worktree}",
      "tenant.-{worktree}",
      "{worktree}.{tenant}",
      "a..{worktree}",
      "{worktree}.",
    ];
    const places: [string, (t: string) => unknown, string][] = [
      [
        "portless.json",
        (t) => ({ worktree: { hostnameTemplate: t } }),
        '"worktree.hostnameTemplate"',
      ],
      [
        "portless.json",
        (t) => ({ apps: { "apps/web": { worktree: { hostnameTemplate: t } } } }),
        '"apps.apps/web.worktree.hostnameTemplate"',
      ],
      [
        "package.json",
        (t) => ({ portless: { worktree: { hostnameTemplate: t } } }),
        '"worktree.hostnameTemplate"',
      ],
    ];

    for (const [file, wrap, key] of places) {
      const write = (t: string) =>
        fs.writeFileSync(path.join(tmpDir, file), JSON.stringify(wrap(t)));
      for (const t of valid) {
        write(t);
        expect(() => loadConfig(tmpDir), t).not.toThrow();
      }
      for (const t of invalid) {
        write(t);
        expect(() => loadConfig(tmpDir), t).toThrow(`${key} in ${path.join(tmpDir, file)}`);
      }
      fs.rmSync(path.join(tmpDir, file), { force: true });
    }
  });

  it("throws when proxy is not a boolean", () => {
    fs.writeFileSync(path.join(tmpDir, "portless.json"), JSON.stringify({ proxy: "false" }));
    expect(() => loadConfig(tmpDir)).toThrow(ConfigValidationError);
  });

  it("accepts turbo as a boolean", () => {
    fs.writeFileSync(
      path.join(tmpDir, "portless.json"),
      JSON.stringify({ name: "test", turbo: false })
    );
    const result = loadConfig(tmpDir);
    expect(result?.config.turbo).toBe(false);
  });

  it("throws when turbo is not a boolean", () => {
    fs.writeFileSync(path.join(tmpDir, "portless.json"), JSON.stringify({ turbo: "yes" }));
    expect(() => loadConfig(tmpDir)).toThrow(ConfigValidationError);
  });

  it("accepts portVar and hostVar at top level and in apps without warnings", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    fs.writeFileSync(
      path.join(tmpDir, "portless.json"),
      JSON.stringify({
        portVar: "APP_PORT",
        hostVar: "APP_HOST",
        apps: { "apps/web": { portVar: "WEB_PORT", hostVar: "WEB_HOST" } },
      })
    );
    const result = loadConfig(tmpDir);
    expect(result?.config.portVar).toBe("APP_PORT");
    expect(result?.config.hostVar).toBe("APP_HOST");
    expect(result?.config.apps?.["apps/web"]).toEqual({ portVar: "WEB_PORT", hostVar: "WEB_HOST" });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("rejects invalid portVar and hostVar names at top level and in apps", () => {
    const names: unknown[] = ["", "1PORT", "MY-PORT", "PORT NAME", "PORT=1", 42];
    for (const name of names) {
      fs.writeFileSync(path.join(tmpDir, "portless.json"), JSON.stringify({ portVar: name }));
      expect(() => loadConfig(tmpDir), String(name)).toThrow(
        /"portVar" in .* must be a valid environment variable name/
      );

      fs.writeFileSync(
        path.join(tmpDir, "portless.json"),
        JSON.stringify({ apps: { "apps/web": { hostVar: name } } })
      );
      expect(() => loadConfig(tmpDir), String(name)).toThrow(
        /"apps\.apps\/web\.hostVar" in .* must be a valid environment variable name/
      );
    }
  });

  it("rejects portVar and hostVar set to the same name at top level and in apps", () => {
    fs.writeFileSync(
      path.join(tmpDir, "portless.json"),
      JSON.stringify({ portVar: "PORT", hostVar: "PORT" })
    );
    expect(() => loadConfig(tmpDir)).toThrow(/must not use the same name/);

    fs.writeFileSync(
      path.join(tmpDir, "portless.json"),
      JSON.stringify({ apps: { "apps/web": { portVar: "HOST", hostVar: "HOST" } } })
    );
    expect(() => loadConfig(tmpDir)).toThrow(
      /"apps\.apps\/web\.portVar" and "apps\.apps\/web\.hostVar" in .* must not use the same name/
    );
  });

  it("rejects reserved portVar and hostVar names at top level and in apps", () => {
    const names = [
      "PORTLESS_URL",
      "PORTLESS_TAILSCALE_URL",
      "NODE_EXTRA_CA_CERTS",
      "PORTLESS_URL_API",
    ];
    for (const name of names) {
      fs.writeFileSync(path.join(tmpDir, "portless.json"), JSON.stringify({ hostVar: name }));
      expect(() => loadConfig(tmpDir), name).toThrow(
        /"hostVar" in .* must not be a reserved environment variable name/
      );

      fs.writeFileSync(
        path.join(tmpDir, "portless.json"),
        JSON.stringify({ apps: { "apps/web": { portVar: name } } })
      );
      expect(() => loadConfig(tmpDir), name).toThrow(
        /"apps\.apps\/web\.portVar" in .* must not be a reserved environment variable name/
      );
    }
  });

  it("warns on unknown top-level keys", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    fs.writeFileSync(
      path.join(tmpDir, "portless.json"),
      JSON.stringify({ name: "myapp", typo: true })
    );
    loadConfig(tmpDir);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('"typo"'));
    spy.mockRestore();
  });

  it("warns on unknown keys in apps entries", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    fs.writeFileSync(
      path.join(tmpDir, "portless.json"),
      JSON.stringify({ apps: { "apps/web": { name: "web", port: 3000 } } })
    );
    loadConfig(tmpDir);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('"apps.apps/web.port"'));
    spy.mockRestore();
  });

  it("accepts the directory worktree prefix style", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    fs.writeFileSync(
      path.join(tmpDir, "portless.json"),
      JSON.stringify({ worktree: { prefix: "directory" } })
    );
    expect(loadConfig(tmpDir)?.config.worktree).toEqual({ prefix: "directory" });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("accepts every app port strategy and range at top level and in apps", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const configFile = path.join(tmpDir, "portless.json");
    for (const strategy of ["random", "stable", "sequential"] as const) {
      fs.writeFileSync(configFile, JSON.stringify({ appPortStrategy: strategy }));
      expect(loadConfig(tmpDir)?.config.appPortStrategy, strategy).toBe(strategy);

      fs.writeFileSync(
        configFile,
        JSON.stringify({ apps: { "apps/web": { appPortStrategy: strategy } } })
      );
      expect(loadConfig(tmpDir)?.config.apps?.["apps/web"].appPortStrategy).toBe(strategy);
    }

    fs.writeFileSync(configFile, JSON.stringify({ appPortRange: [4200, 4999] }));
    expect(loadConfig(tmpDir)?.config.appPortRange).toEqual([4200, 4999]);

    fs.writeFileSync(
      configFile,
      JSON.stringify({ apps: { "apps/web": { appPortRange: [5000, 5000] } } })
    );
    expect(loadConfig(tmpDir)?.config.apps?.["apps/web"].appPortRange).toEqual([5000, 5000]);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("rejects invalid app port strategies, ranges, and fixed ports", () => {
    const configFile = path.join(tmpDir, "portless.json");
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ appPortStrategy: "fixed" }, /"appPortStrategy" in .* must be one of/],
      [{ appPortStrategy: "Random" }, /"appPortStrategy" in .* must be one of/],
      [{ appPort: 4000, appPortStrategy: "random" }, /fixes the port/],
      [{ appPortRange: [4200] }, /"appPortRange" in .* must be \[min, max\]/],
      [{ appPortRange: [4200, 4300, 4400] }, /"appPortRange" in .* must be \[min, max\]/],
      [{ appPortRange: ["4200", "4300"] }, /"appPortRange" in .* must be \[min, max\]/],
      [{ appPortRange: [0, 4300] }, /"appPortRange" in .* must be \[min, max\]/],
      [{ appPortRange: [5000, 4200] }, /"appPortRange" in .* must have min <= max/],
      [{ apps: { "apps/web": { appPortStrategy: "nope" } } }, /"apps\.apps\/web\.appPortStrategy"/],
      [{ apps: { "apps/web": { appPort: 3000, appPortStrategy: "stable" } } }, /fixes the port/],
      [{ apps: { "apps/web": { appPortRange: [5000, 4200] } } }, /min <= max/],
    ];
    for (const [config, message] of cases) {
      fs.writeFileSync(configFile, JSON.stringify(config));
      expect(() => loadConfig(tmpDir), JSON.stringify(config)).toThrow(message);
    }
  });

  it("allows a top-level app port strategy with per-app fixed ports", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    fs.writeFileSync(
      path.join(tmpDir, "portless.json"),
      JSON.stringify({ appPortStrategy: "stable", apps: { "apps/api": { appPort: 4100 } } })
    );
    const loaded = loadConfig(tmpDir);
    expect(loaded?.config.appPortStrategy).toBe("stable");
    expect(loaded?.config.apps?.["apps/api"].appPort).toBe(4100);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("resolveAppConfig", () => {
  it("returns top-level fields when no apps key", () => {
    const config = { name: "myapp", script: "dev" };
    const result = resolveAppConfig(config, "/repo", "/repo");
    expect(result).toEqual({ name: "myapp", script: "dev", appPort: undefined, proxy: undefined });
  });

  it("returns portVar and hostVar from top-level config when no apps key", () => {
    const config = { portVar: "APP_PORT", hostVar: "APP_HOST" };
    const result = resolveAppConfig(config, "/repo", "/repo");
    expect(result.portVar).toBe("APP_PORT");
    expect(result.hostVar).toBe("APP_HOST");
  });

  it("returns proxy field from top-level config", () => {
    const config = { name: "myapp", proxy: false };
    const result = resolveAppConfig(config, "/repo", "/repo");
    expect(result.proxy).toBe(false);
  });

  it("returns proxy field from apps entry", () => {
    const config = {
      apps: {
        "apps/gen": { name: "gen", proxy: false },
      },
    };
    const result = resolveAppConfig(config, "/repo", "/repo/apps/gen");
    expect(result.proxy).toBe(false);
  });

  it("matches exact path in apps map", () => {
    const config = {
      apps: {
        "apps/web": { name: "web" },
        "apps/api": { name: "api" },
      },
    };
    const result = resolveAppConfig(config, "/repo", "/repo/apps/web");
    expect(result).toEqual({ name: "web" });
  });

  it("matches subdirectory to parent app entry", () => {
    const config = {
      apps: {
        "apps/web": { name: "web" },
      },
    };
    const result = resolveAppConfig(config, "/repo", "/repo/apps/web/src/components");
    expect(result).toEqual({ name: "web" });
  });

  it("returns empty object when no apps key matches", () => {
    const config = {
      apps: {
        "apps/web": { name: "web" },
      },
    };
    const result = resolveAppConfig(config, "/repo", "/repo/packages/shared");
    expect(result).toEqual({});
  });

  it("applies root worktree options and merges app overrides by key", () => {
    const config = {
      proxy: false,
      worktree: { prefix: "branch", hostnameTemplate: "tenant.{worktree}-{name}" },
      apps: { "apps/api": { worktree: { prefix: "last-segment" } } },
    } as const;
    const root = { prefix: "branch", hostnameTemplate: "tenant.{worktree}-{name}" };
    expect(resolveAppConfig(config, "/repo", "/repo/apps/web")).toEqual({ worktree: root });
    expect(resolveAppConfig(config, "/repo", "/repo/apps/api")).toEqual({
      worktree: { ...root, prefix: "last-segment" },
    });
  });

  it("ignores top-level fields when apps is present", () => {
    const config = {
      name: "top-level",
      apps: {
        "apps/web": { name: "web" },
      },
    };
    const result = resolveAppConfig(config, "/repo", "/repo/packages/other");
    expect(result).toEqual({});
  });

  it("handles Windows-style backslash paths", () => {
    const config = {
      apps: {
        "apps/web": { name: "web" },
      },
    };
    // path.relative on Windows returns backslashes
    const result = resolveAppConfig(config, "/repo", "/repo/apps/web");
    expect(result).toEqual({ name: "web" });
  });

  it("inherits root port strategy and range into matched and unmatched packages", () => {
    const config: PortlessConfig = {
      appPortStrategy: "stable",
      appPortRange: [4200, 4299],
      apps: {
        "apps/web": { name: "web" },
        "apps/api": { name: "api", appPort: 4100 },
        "apps/strategy-only": { name: "strategy-only", appPortStrategy: "sequential" },
        "apps/range-only": { name: "range-only", appPortRange: [4600, 4699] },
        "apps/pinned": {
          name: "pinned",
          appPortStrategy: "sequential",
          appPortRange: [4500, 4599],
        },
      },
    };

    expect(resolveAppConfig(config, "/repo", "/repo/apps/web")).toEqual({
      name: "web",
      appPortStrategy: "stable",
      appPortRange: [4200, 4299],
    });
    expect(resolveAppConfig(config, "/repo", "/repo/apps/web/src/routes")).toEqual({
      name: "web",
      appPortStrategy: "stable",
      appPortRange: [4200, 4299],
    });
    expect(resolveAppConfig(config, "/repo", "/repo/packages/shared")).toEqual({
      appPortStrategy: "stable",
      appPortRange: [4200, 4299],
    });
    expect(resolveAppConfig(config, "/repo", "/repo/apps/api")).toEqual({
      name: "api",
      appPort: 4100,
      appPortRange: [4200, 4299],
    });
    expect(resolveAppConfig(config, "/repo", "/repo/apps/strategy-only")).toEqual({
      name: "strategy-only",
      appPortStrategy: "sequential",
      appPortRange: [4200, 4299],
    });
    expect(resolveAppConfig(config, "/repo", "/repo/apps/range-only")).toEqual({
      name: "range-only",
      appPortStrategy: "stable",
      appPortRange: [4600, 4699],
    });
    expect(resolveAppConfig(config, "/repo", "/repo/apps/pinned")).toEqual({
      name: "pinned",
      appPortStrategy: "sequential",
      appPortRange: [4500, 4599],
    });
  });

  it("passes appHost through in single-app mode and per apps entry", () => {
    const single: PortlessConfig = { name: "myapp", appHost: "127.0.0.2" };
    expect(resolveAppConfig(single, "/repo", "/repo").appHost).toBe("127.0.0.2");
    expect(resolveAppConfig({ name: "myapp" }, "/repo", "/repo").appHost).toBeUndefined();

    const monorepo: PortlessConfig = { apps: { "apps/api": { appHost: "127.0.0.5" } } };
    expect(resolveAppConfig(monorepo, "/repo", "/repo/apps/api").appHost).toBe("127.0.0.5");
    // A top-level appHost is single-app only, like name and appPort.
    expect(resolveAppConfig(monorepo, "/repo", "/repo/apps/web").appHost).toBeUndefined();
  });

  it("keeps strategy and range keys out when nothing sets them", () => {
    const config: PortlessConfig = { apps: { "apps/web": { name: "web" } } };
    expect(resolveAppConfig(config, "/repo", "/repo/apps/web")).toStrictEqual({ name: "web" });
    expect(resolveAppConfig(config, "/repo", "/repo/packages/shared")).toStrictEqual({});
  });

  it("returns top-level strategy and range in single-app mode", () => {
    const config: PortlessConfig = {
      name: "myapp",
      appPortStrategy: "sequential",
      appPortRange: [4300, 4399],
    };
    const result = resolveAppConfig(config, "/repo", "/repo");
    expect(result.appPortStrategy).toBe("sequential");
    expect(result.appPortRange).toEqual([4300, 4399]);
  });
});

describe("resolveAppAllocation", () => {
  const noEnv: NodeJS.ProcessEnv = {};

  it("defaults to a random port in the 4000-4999 range", () => {
    expect(resolveAppAllocation(undefined, noEnv)).toEqual({
      strategy: "random",
      range: [4000, 4999],
    });
  });

  it("uses config values and lets a fixed port win", () => {
    expect(
      resolveAppAllocation({ appPortStrategy: "stable", appPortRange: [4200, 4299] }, noEnv)
    ).toEqual({ strategy: "stable", range: [4200, 4299] });

    expect(resolveAppAllocation({ appPort: 4100, appPortStrategy: "stable" }, noEnv)).toEqual({
      port: 4100,
      strategy: "stable",
      range: [4000, 4999],
    });
  });

  it("lets environment variables override config", () => {
    const env = {
      PORTLESS_APP_PORT: " 4300 ",
      PORTLESS_APP_PORT_STRATEGY: " Sequential ",
      PORTLESS_APP_PORT_RANGE: "  4400 - 4500 ",
    };
    expect(
      resolveAppAllocation({ appPort: 4100, appPortStrategy: "stable", appPortRange: [1, 2] }, env)
    ).toEqual({ port: 4300, strategy: "sequential", range: [4400, 4500] });
  });

  it("treats empty environment values as unset", () => {
    const env = {
      PORTLESS_APP_PORT: "",
      PORTLESS_APP_PORT_STRATEGY: "",
      PORTLESS_APP_PORT_RANGE: "",
    };
    expect(resolveAppAllocation({ appPortStrategy: "stable" }, env)).toEqual({
      strategy: "stable",
      range: [4000, 4999],
    });
  });

  it("rejects invalid and whitespace-only environment values", () => {
    const cases: [NodeJS.ProcessEnv, RegExp][] = [
      [{ PORTLESS_APP_PORT: "0" }, /Invalid PORTLESS_APP_PORT=/],
      [{ PORTLESS_APP_PORT: "70000" }, /Invalid PORTLESS_APP_PORT=/],
      [{ PORTLESS_APP_PORT: "   " }, /Invalid PORTLESS_APP_PORT=/],
      [{ PORTLESS_APP_PORT_STRATEGY: "fixed" }, /Invalid PORTLESS_APP_PORT_STRATEGY=/],
      [{ PORTLESS_APP_PORT_STRATEGY: "   " }, /Invalid PORTLESS_APP_PORT_STRATEGY=/],
      [{ PORTLESS_APP_PORT: "4300", PORTLESS_APP_PORT_STRATEGY: "nope" }, /STRATEGY/],
      [{ PORTLESS_APP_PORT_RANGE: "4200" }, /Invalid PORTLESS_APP_PORT_RANGE=/],
      [{ PORTLESS_APP_PORT_RANGE: "5000-4200" }, /Invalid PORTLESS_APP_PORT_RANGE=/],
      [{ PORTLESS_APP_PORT_RANGE: "4300-4400-4500" }, /Invalid PORTLESS_APP_PORT_RANGE=/],
      [{ PORTLESS_APP_PORT_RANGE: "0-4300" }, /Invalid PORTLESS_APP_PORT_RANGE=/],
      [{ PORTLESS_APP_PORT_RANGE: "   " }, /Invalid PORTLESS_APP_PORT_RANGE=/],
    ];
    for (const [env, message] of cases) {
      expect(() => resolveAppAllocation(undefined, env), JSON.stringify(env)).toThrow(message);
    }
  });
});

describe("resolveAppHost", () => {
  const noEnv: NodeJS.ProcessEnv = {};

  it("returns undefined when nothing sets a bind address", () => {
    expect(resolveAppHost(undefined, undefined, noEnv)).toBeUndefined();
    expect(resolveAppHost(undefined, {}, noEnv)).toBeUndefined();
    expect(resolveAppHost(undefined, undefined, { PORTLESS_APP_HOST: "   " })).toBeUndefined();
  });

  it("prefers the flag, then the environment, then config", () => {
    const config = { appHost: "127.0.0.3" };
    expect(resolveAppHost("127.0.0.2", config, { PORTLESS_APP_HOST: "127.0.0.4" })).toBe(
      "127.0.0.2"
    );
    expect(resolveAppHost(undefined, config, { PORTLESS_APP_HOST: " 127.0.0.4 " })).toBe(
      "127.0.0.4"
    );
    expect(resolveAppHost(undefined, config, noEnv)).toBe("127.0.0.3");
    expect(resolveAppHost(undefined, undefined, { PORTLESS_APP_HOST: "::1" })).toBe("::1");
  });

  it("names the source of an invalid address", () => {
    expect(() => resolveAppHost("0.0.0.0", undefined, noEnv)).toThrow(
      /Invalid app host .*--app-host/
    );
    expect(() => resolveAppHost(undefined, undefined, { PORTLESS_APP_HOST: "localhost" })).toThrow(
      /Invalid app host .*PORTLESS_APP_HOST/
    );
    expect(() => resolveAppHost(undefined, { appHost: "10.0.0.2" }, noEnv)).toThrow(
      /Invalid app host .*appHost/
    );
  });
});

describe("resolveScript", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = createTmpDir();
  });

  afterEach(() => {
    cleanupDir(tmpDir);
  });

  it("reads script from package.json", () => {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ scripts: { dev: "next dev" } })
    );
    const result = resolveScript("dev", tmpDir);
    expect(result).toEqual(["next", "dev"]);
  });

  it("returns null for missing script", () => {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ scripts: { build: "next build" } })
    );
    expect(resolveScript("dev", tmpDir)).toBeNull();
  });

  it("returns null for missing package.json", () => {
    expect(resolveScript("dev", tmpDir)).toBeNull();
  });

  it("returns null for empty script value", () => {
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ scripts: { dev: "" } }));
    expect(resolveScript("dev", tmpDir)).toBeNull();
  });

  it("splits multi-word script into args", () => {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ scripts: { dev: "NODE_ENV=development next dev --turbo" } })
    );
    const result = resolveScript("dev", tmpDir);
    expect(result).toEqual(["NODE_ENV=development", "next", "dev", "--turbo"]);
  });
});

describe("hasScript", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = createTmpDir();
  });

  afterEach(() => {
    cleanupDir(tmpDir);
  });

  it("returns true when script exists", () => {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ scripts: { dev: "next dev" } })
    );
    expect(hasScript("dev", tmpDir)).toBe(true);
  });

  it("returns false when script is missing", () => {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ scripts: { build: "next build" } })
    );
    expect(hasScript("dev", tmpDir)).toBe(false);
  });

  it("returns false when package.json is missing", () => {
    expect(hasScript("dev", tmpDir)).toBe(false);
  });

  it("returns false when scripts object is missing", () => {
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ name: "test" }));
    expect(hasScript("dev", tmpDir)).toBe(false);
  });
});

describe("isServerCommand", () => {
  it("returns true for web server commands", () => {
    expect(isServerCommand(["next", "dev"])).toBe(true);
    expect(isServerCommand(["vite"])).toBe(true);
    expect(isServerCommand(["node", "server.js"])).toBe(true);
    expect(isServerCommand(["remix", "dev"])).toBe(true);
  });

  it("returns false for build-only commands", () => {
    expect(isServerCommand(["tsup", "--watch"])).toBe(false);
    expect(isServerCommand(["tsc", "--watch"])).toBe(false);
    expect(isServerCommand(["esbuild", "src/index.ts"])).toBe(false);
    expect(isServerCommand(["rollup", "-c", "-w"])).toBe(false);
    expect(isServerCommand(["swc", "src", "-d", "dist", "-w"])).toBe(false);
    expect(isServerCommand(["unbuild"])).toBe(false);
  });

  it("returns false for empty args", () => {
    expect(isServerCommand([])).toBe(false);
  });
});

describe("detectPackageManager", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = createTmpDir();
  });

  afterEach(() => {
    cleanupDir(tmpDir);
  });

  it("detects pnpm from pnpm-lock.yaml", () => {
    fs.writeFileSync(path.join(tmpDir, "pnpm-lock.yaml"), "");
    expect(detectPackageManager(tmpDir)).toBe("pnpm");
  });

  it("detects yarn from yarn.lock", () => {
    fs.writeFileSync(path.join(tmpDir, "yarn.lock"), "");
    expect(detectPackageManager(tmpDir)).toBe("yarn");
  });

  it("detects bun from bun.lockb", () => {
    fs.writeFileSync(path.join(tmpDir, "bun.lockb"), "");
    expect(detectPackageManager(tmpDir)).toBe("bun");
  });

  it("detects npm from package-lock.json", () => {
    fs.writeFileSync(path.join(tmpDir, "package-lock.json"), "{}");
    expect(detectPackageManager(tmpDir)).toBe("npm");
  });

  it("reads packageManager field from package.json", () => {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "test", packageManager: "pnpm@11.1.3" })
    );
    expect(detectPackageManager(tmpDir)).toBe("pnpm");
  });

  it("prefers packageManager field over lock file", () => {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "test", packageManager: "yarn@4.0.0" })
    );
    fs.writeFileSync(path.join(tmpDir, "pnpm-lock.yaml"), "");
    expect(detectPackageManager(tmpDir)).toBe("yarn");
  });

  it("walks up to find lock file in parent", () => {
    fs.writeFileSync(path.join(tmpDir, "pnpm-lock.yaml"), "");
    const subDir = path.join(tmpDir, "packages", "web");
    fs.mkdirSync(subDir, { recursive: true });
    expect(detectPackageManager(subDir)).toBe("pnpm");
  });

  it("defaults to npm when nothing found", () => {
    expect(detectPackageManager(tmpDir)).toBe("npm");
  });
});

describe("resolveScriptCommand", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = createTmpDir();
  });

  afterEach(() => {
    cleanupDir(tmpDir);
  });

  it("returns PM-delegated command when script exists", () => {
    fs.writeFileSync(path.join(tmpDir, "pnpm-lock.yaml"), "");
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ scripts: { dev: "next dev" } })
    );
    expect(resolveScriptCommand("dev", tmpDir)).toEqual(["pnpm", "run", "dev"]);
  });

  it("returns null when script is missing", () => {
    fs.writeFileSync(path.join(tmpDir, "pnpm-lock.yaml"), "");
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ scripts: { build: "next build" } })
    );
    expect(resolveScriptCommand("dev", tmpDir)).toBeNull();
  });

  it("returns null when package.json is missing", () => {
    expect(resolveScriptCommand("dev", tmpDir)).toBeNull();
  });

  it("uses detected package manager", () => {
    fs.writeFileSync(path.join(tmpDir, "yarn.lock"), "");
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ scripts: { dev: "next dev" } })
    );
    expect(resolveScriptCommand("dev", tmpDir)).toEqual(["yarn", "run", "dev"]);
  });
});

describe("scriptRunCommand", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = createTmpDir();
  });

  afterEach(() => {
    cleanupDir(tmpDir);
  });

  it("keeps a leading literal -- for npm, pnpm, and bun", () => {
    expect(scriptRunCommand("npm", "dev", tmpDir, ["--", "--inspect"])).toEqual([
      "npm",
      "run",
      "dev",
      "--",
      "--",
      "--inspect",
    ]);
    expect(scriptRunCommand("pnpm", "dev", tmpDir, ["--", "--inspect"])).toEqual([
      "pnpm",
      "run",
      "dev",
      "--",
      "--inspect",
    ]);
    expect(scriptRunCommand("bun", "dev", tmpDir, ["--", "--inspect"])).toEqual([
      "bun",
      "run",
      "dev",
      "--",
      "--",
      "--inspect",
    ]);
  });

  it("adds a separator for Yarn Classic but not Berry", () => {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ packageManager: "yarn@1.22.22" })
    );
    expect(scriptRunCommand("yarn", "dev", tmpDir, ["--", "--inspect"])).toEqual([
      "yarn",
      "run",
      "dev",
      "--",
      "--",
      "--inspect",
    ]);

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ packageManager: "yarn@4.18.1" })
    );
    expect(scriptRunCommand("yarn", "dev", tmpDir, ["--", "--inspect"])).toEqual([
      "yarn",
      "run",
      "dev",
      "--",
      "--inspect",
    ]);
  });

  it("keeps Yarn exec arguments after its own separator", () => {
    expect(packageManagerExec("yarn", ["turbo", "run", "dev", "--", "--inspect"])).toEqual([
      "yarn",
      "exec",
      "--",
      "turbo",
      "run",
      "dev",
      "--",
      "--inspect",
    ]);
    expect(packageManagerExec("pnpm", ["turbo", "run", "dev", "--", "--inspect"])).toEqual([
      "pnpm",
      "exec",
      "turbo",
      "run",
      "dev",
      "--",
      "--inspect",
    ]);
  });
});

describe("isYarnClassic", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = createTmpDir();
  });

  afterEach(() => {
    cleanupDir(tmpDir);
  });

  it("reads the packageManager field and lockfile format", () => {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ packageManager: "yarn@4.18.1" })
    );
    expect(isYarnClassic(tmpDir)).toBe(false);

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ packageManager: "yarn@1.22.22" })
    );
    expect(isYarnClassic(tmpDir)).toBe(true);

    fs.writeFileSync(path.join(tmpDir, "package.json"), "{}");
    fs.writeFileSync(
      path.join(tmpDir, "yarn.lock"),
      "# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.\n# yarn lockfile v1\n"
    );
    expect(isYarnClassic(tmpDir)).toBe(true);

    fs.writeFileSync(path.join(tmpDir, "yarn.lock"), "__metadata:\n  version: 8\n");
    expect(isYarnClassic(tmpDir)).toBe(false);
  });

  it("walks up from a workspace package to the root metadata", () => {
    const packageDir = path.join(tmpDir, "packages", "web");
    fs.mkdirSync(packageDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ packageManager: "yarn@1.22.22" })
    );
    expect(isYarnClassic(packageDir)).toBe(true);
  });
});
