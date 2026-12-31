import * as fs from "node:fs";
import * as path from "node:path";
import { COMMAND_NAMES } from "./commands.js";
import { isYarnClassic, resolveScript, resolveScriptRaw } from "./config.js";
import { PROCESS_TUNNEL_VALUE_FLAGS } from "./tunnel.js";

const isWindows = process.platform === "win32";

type HostFlagSpec = {
  flag: string;
  aliases?: readonly string[];
  value?: string;
  skipInLan?: boolean;
};

type DefaultFlagSpec = {
  flag: string;
  value: string;
  aliases?: readonly string[];
  isConfigured?: (frameworkArgs: readonly string[], cwd: string) => boolean;
};

type FrameworkSpec = {
  strictPort: boolean;
  serverSubcommands: string[];
  nonServerSubcommands?: string[];
  defaultIsServer: boolean;
  positionalRootIsServer?: boolean;
  /** The CLI recognizes its subcommand only as the first argument. */
  subcommandFirst?: boolean;
  valueFlags?: string[];
  host?: HostFlagSpec;
  subcommandHost?: Record<string, HostFlagSpec>;
  defaultFlags?: readonly DefaultFlagSpec[];
};

const FRAMEWORKS_NEEDING_PORT: Record<string, FrameworkSpec> = {
  vite: {
    strictPort: true,
    serverSubcommands: ["dev", "serve", "preview"],
    nonServerSubcommands: ["build", "optimize"],
    defaultIsServer: true,
    positionalRootIsServer: true,
    valueFlags: [
      "--assetsDir",
      "--assetsInlineLimit",
      "--base",
      "--configLoader",
      "--host",
      "--manifest",
      "--minify",
      "--open",
      "--outDir",
      "--port",
      "--sourcemap",
      "--ssr",
      "--ssrManifest",
      "--target",
      "-c",
      "--config",
      "-d",
      "--debug",
      "-f",
      "--filter",
      "-l",
      "--logLevel",
      "-m",
      "--mode",
    ],
  },
  vitepress: {
    strictPort: true,
    serverSubcommands: ["dev", "serve", "preview"],
    nonServerSubcommands: ["build", "init"],
    defaultIsServer: true,
  },
  vp: { strictPort: true, serverSubcommands: ["dev"], defaultIsServer: false },
  "react-router": { strictPort: true, serverSubcommands: ["dev"], defaultIsServer: false },
  rsbuild: {
    strictPort: false,
    serverSubcommands: ["dev", "preview"],
    defaultIsServer: true,
    valueFlags: [
      "--base",
      "--config-loader",
      "--dist-path",
      "--env-dir",
      "--env-mode",
      "--environment",
      "--host",
      "--log-level",
      "--output",
      "--port",
      "-c",
      "--config",
      "-m",
      "--mode",
      "-o",
      "--open",
      "-r",
      "--root",
    ],
  },
  astro: {
    strictPort: false,
    serverSubcommands: ["dev", "preview"],
    defaultIsServer: false,
    valueFlags: [
      "--base",
      "--config",
      "--host",
      "--mode",
      "--open",
      "--outDir",
      "--port",
      "--root",
      "--site",
    ],
  },
  ng: { strictPort: false, serverSubcommands: ["serve", "dev", "s"], defaultIsServer: false },
  "react-native": { strictPort: false, serverSubcommands: ["start"], defaultIsServer: false },
  expo: {
    strictPort: false,
    serverSubcommands: ["start", "serve"],
    defaultIsServer: true,
    host: {
      flag: "--host",
      aliases: ["--localhost", "--lan", "--tunnel"],
      value: "localhost",
      skipInLan: true,
    },
  },
  vinext: {
    strictPort: false,
    serverSubcommands: ["dev", "start"],
    nonServerSubcommands: ["init", "build", "check", "lint"],
    defaultIsServer: false,
    subcommandHost: { start: { flag: "--hostname", aliases: ["-H", "--host"] } },
  },
  wrangler: {
    strictPort: false,
    serverSubcommands: ["dev"],
    defaultIsServer: false,
    host: { flag: "--ip" },
    valueFlags: [
      "-c",
      "--config",
      "-e",
      "--env",
      "--cwd",
      "--env-file",
      "--port",
      "--ip",
      "--inspector-port",
      "--inspectorPort",
    ],
    defaultFlags: [
      {
        flag: "--inspector-port",
        aliases: ["--inspectorPort"],
        value: "0",
        isConfigured: wranglerConfigSetsInspectorPort,
      },
    ],
  },
  // webpack-cli only runs its serve command when it is the first argument;
  // `webpack --mode development serve` builds instead and rejects `--port`.
  webpack: {
    strictPort: false,
    serverSubcommands: ["serve", "server", "s"],
    defaultIsServer: false,
    subcommandFirst: true,
  },
};

type RunnerOptionSpec = {
  valueFlags?: readonly string[];
  booleanFlags?: readonly string[];
  targetFlags?: readonly string[];
  scriptOnlyFlags?: readonly string[];
  cwdFlags?: readonly string[];
  attachedShortValues?: true;
};

type SkippedPrefix = {
  index: number;
  separator: boolean;
  unknownFlag: boolean;
  targetsOtherPackage: boolean;
  scriptOnly: boolean;
  bunNative: boolean;
  cwd?: string;
};

const NPM_VALUE_FLAGS = [
  "-C",
  "-L",
  "-c",
  "-m",
  "-w",
  "--_auth",
  "--access",
  "--allow-directory",
  "--allow-file",
  "--allow-git",
  "--allow-remote",
  "--allow-scripts",
  "--also",
  "--audit-level",
  "--auth-type",
  "--before",
  "--browser",
  "--ca",
  "--cache",
  "--cache-max",
  "--cache-min",
  "--cafile",
  "--call",
  "--cert",
  "--cidr",
  "--cpu",
  "--depth",
  "--diff",
  "--diff-dst-prefix",
  "--diff-src-prefix",
  "--diff-unified",
  "--editor",
  "--enjoy-by",
  "--expect-result-count",
  "--expires",
  "--fetch-retries",
  "--fetch-retry-factor",
  "--fetch-retry-maxtimeout",
  "--fetch-retry-mintimeout",
  "--fetch-timeout",
  "--git",
  "--globalconfig",
  "--heading",
  "--https-proxy",
  "--include",
  "--init-author-email",
  "--init-author-name",
  "--init-author-url",
  "--init-license",
  "--init-module",
  "--init-type",
  "--init-version",
  "--init.author.email",
  "--init.author.name",
  "--init.author.url",
  "--init.license",
  "--init.module",
  "--init.version",
  "--install-strategy",
  "--key",
  "--libc",
  "--local-address",
  "--location",
  "--lockfile-version",
  "--loglevel",
  "--logs-dir",
  "--logs-max",
  "--maxsockets",
  "--message",
  "--min-release-age",
  "--min-release-age-exclude",
  "--name",
  "--node-gyp",
  "--node-options",
  "--noproxy",
  "--omit",
  "--only",
  "--orgs",
  "--orgs-permission",
  "--os",
  "--otp",
  "--pack-destination",
  "--package",
  "--packages",
  "--packages-and-scopes-permission",
  "--password",
  "--prefix",
  "--preid",
  "--provenance-file",
  "--proxy",
  "--reg",
  "--registry",
  "--replace-registry-host",
  "--save-prefix",
  "--sbom-format",
  "--sbom-type",
  "--scope",
  "--scopes",
  "--script-shell",
  "--searchexclude",
  "--searchlimit",
  "--searchopts",
  "--searchstaleness",
  "--shell",
  "--tag",
  "--tag-version-prefix",
  "--token-description",
  "--umask",
  "--user-agent",
  "--userconfig",
  "--viewer",
  "--which",
  "--workspace",
] as const;

const NPX_VALUE_FLAGS = [...NPM_VALUE_FLAGS, "-p"] as const;

const PNPM_VALUE_FLAGS = [
  "-F",
  "--filter",
  "--filter-prod",
  "-C",
  "--dir",
  "--env-file",
  "--store-dir",
  "--state-dir",
  "--npmrc-auth-file",
  "--userconfig",
  "--workspace-packages",
  "--registry",
  "--https-proxy",
  "--http-proxy",
  "--no-proxy",
  "--reporter",
  "--loglevel",
  "--workspace-concurrency",
  "--test-pattern",
  "--changed-files-ignore-pattern",
] as const;

const PNPM_DLX_VALUE_FLAGS = [
  "-p",
  "--package",
  "--allow-build",
  "--cpu",
  "--os",
  "--libc",
] as const;

const PNPM_BOOLEAN_FLAGS = [
  "-s",
  "--sequential",
  "--silent",
  "--if-present",
  "--dry-run",
  "--json",
  "-y",
  "--yes",
  "--ignore-workspace",
  "--color",
  "--no-color",
  "--no-progress",
  "--stream",
  "--aggregate-output",
  "--use-stderr",
  "-r",
  "--recursive",
  "-w",
  "--workspace-root",
  "--fail-if-no-match",
  "--no-fail-if-no-match",
  "--include-workspace-root",
  "--no-include-workspace-root",
  "--sort",
  "--no-sort",
  "--reverse",
  "--parallel",
  "--offline",
  "--prefer-offline",
] as const;

const YARN_CLASSIC_VALUE_FLAGS = [
  "--cwd",
  "--cache-folder",
  "--global-folder",
  "--https-proxy",
  "--link-folder",
  "--modules-folder",
  "--mutex",
  "--network-concurrency",
  "--network-timeout",
  "--otp",
  "--preferred-cache-folder",
  "--proxy",
  "--registry",
  "--use-yarnrc",
] as const;

const YARN_DLX_VALUE_FLAGS = ["-p", "--package"] as const;

const YARN_CLASSIC_BOOLEAN_FLAGS = [
  "-s",
  "--silent",
  "--verbose",
  "--offline",
  "--prefer-offline",
  "--enable-pnp",
  "--pnp",
  "--disable-pnp",
  "--strict-semver",
  "--json",
  "--ignore-scripts",
  "--har",
  "--ignore-platform",
  "--ignore-engines",
  "--ignore-optional",
  "--force",
  "--skip-integrity-check",
  "--check-files",
  "--no-bin-links",
  "--flat",
  "--no-lockfile",
  "--pure-lockfile",
  "--frozen-lockfile",
  "--update-checksums",
  "--link-duplicates",
  "--no-progress",
  "--non-interactive",
  "--no-node-version-check",
  "--focus",
  "--no-default-rc",
] as const;

const BUN_VALUE_FLAGS = [
  "--cwd",
  "--env-file",
  "-r",
  "--preload",
  "--require",
  "--import",
  "--install",
  "-e",
  "--eval",
  "-p",
  "--print",
  "--port",
  "--conditions",
  "--fetch-preconnect",
  "--max-http-header-size",
  "--dns-result-order",
  "--redirect-warnings",
  "--disable-warning",
  "--title",
  "--unhandled-rejections",
  "--console-depth",
  "--user-agent",
  "--cron-title",
  "--cron-period",
  "--main-fields",
  "--extension-order",
  "--tsconfig-override",
  "-d",
  "--define",
  "--drop",
  "--feature",
  "-l",
  "--loader",
  "--jsx-factory",
  "--jsx-fragment",
  "--jsx-import-source",
  "--jsx-runtime",
  "--cpu-prof-name",
  "--cpu-prof-dir",
  "--cpu-prof-interval",
  "--heap-prof-name",
  "--heap-prof-dir",
  "--heap-prof-interval",
  "--watch-kill-signal",
] as const;

const BUN_BOOLEAN_FLAGS = [
  "-b",
  "--bun",
  "-c",
  "--config",
  "--inspect",
  "--inspect-wait",
  "--inspect-brk",
  "--silent",
  "--watch",
  "--hot",
  "--check",
  "--smol",
  "--interactive",
  "--if-present",
  "-i",
  "--prefer-offline",
  "--prefer-latest",
  "--cpu-prof",
  "--cpu-prof-md",
  "--heap-prof",
  "--heap-prof-md",
  "--experimental-http2-fetch",
  "--experimental-http3-fetch",
  "--insecure-http-parser",
  "--experimental-stream-iter",
  "--expose-gc",
  "--throw-deprecation",
  "--trace-warnings",
  "--trace-deprecation",
  "--pending-deprecation",
  "--zero-fill-buffers",
  "--use-system-ca",
  "--use-openssl-ca",
  "--use-bundled-ca",
  "--tls-min-v1.0",
  "--tls-min-v1.1",
  "--tls-min-v1.2",
  "--tls-min-v1.3",
  "--tls-max-v1.2",
  "--tls-max-v1.3",
  "--redis-preconnect",
  "--sql-preconnect",
  "--preserve-symlinks",
  "--preserve-symlinks-main",
  "--jsx-side-effects",
  "--ignore-dce-annotations",
  "--no-clear-screen",
  "--no-install",
  "--no-deprecation",
  "--no-warnings",
  "--no-addons",
  "--no-ffi-cc",
  "--no-macros",
  "--no-env-file",
] as const;

const BUN_X_VALUE_FLAGS = [
  "-p",
  "--package",
  "--cwd",
  "--env-file",
  "--minimum-release-age",
  "--registry",
  "--ca",
  "--cafile",
  "-r",
  "--preload",
  "--require",
  "--import",
] as const;

const BUN_X_BOOLEAN_FLAGS = [
  "-b",
  "--bun",
  "-c",
  "--config",
  "--silent",
  "--verbose",
  "--trust",
  "--ignore-scripts",
  "--no-install",
  "--smol",
  "--hot",
  "--watch",
  "--prefer-offline",
  "--prefer-latest",
] as const;

function optionName(token: string): string {
  const eq = token.indexOf("=");
  return eq === -1 ? token : token.slice(0, eq);
}

function optionInlineValue(token: string): string | undefined {
  const eq = token.indexOf("=");
  return eq === -1 ? undefined : token.slice(eq + 1);
}

function mergeFlagList(
  first?: readonly string[],
  second?: readonly string[]
): readonly string[] | undefined {
  if (!first) return second;
  if (!second) return first;
  return [...first, ...second];
}

function mergeRunnerOptions(base: RunnerOptionSpec, sub?: RunnerOptionSpec): RunnerOptionSpec {
  if (!sub) return base;
  return {
    valueFlags: mergeFlagList(base.valueFlags, sub.valueFlags),
    booleanFlags: mergeFlagList(base.booleanFlags, sub.booleanFlags),
    targetFlags: mergeFlagList(base.targetFlags, sub.targetFlags),
    scriptOnlyFlags: mergeFlagList(base.scriptOnlyFlags, sub.scriptOnlyFlags),
    cwdFlags: mergeFlagList(base.cwdFlags, sub.cwdFlags),
    attachedShortValues: base.attachedShortValues || sub.attachedShortValues,
  };
}

function hasTrailingTargetFlag(
  args: readonly string[],
  start: number,
  targetFlags: readonly string[],
  attachedShortValues?: true
): boolean {
  for (let i = start; i < args.length; i++) {
    const token = args[i];
    if (token === "--") break;
    if (
      token.startsWith("-") &&
      (targetFlags.includes(optionName(token)) ||
        (attachedShortValues && token[1] !== "-" && targetFlags.includes(token.slice(0, 2))))
    )
      return true;
  }
  return false;
}

/** Scan runner options without mistaking their values for commands or script names. */
function skipRunnerPrefix(
  commandArgs: readonly string[],
  start: number,
  runner: RunnerOptionSpec
): SkippedPrefix {
  let index = start;
  let separator = false;
  let unknownFlag = false;
  let targetsOtherPackage = false;
  let scriptOnly = false;
  let bunNative = false;
  let cwd: string | undefined;

  while (index < commandArgs.length && commandArgs[index].startsWith("-")) {
    const token = commandArgs[index];
    if (token === "--") {
      index++;
      separator = true;
      break;
    }

    let name = optionName(token);
    let hasInlineValue = token.length !== name.length;
    let inlineValue = hasInlineValue ? optionInlineValue(token) : undefined;
    if (
      !hasInlineValue &&
      runner.attachedShortValues &&
      token.length > 2 &&
      token[1] !== "-" &&
      runner.valueFlags?.includes(token.slice(0, 2))
    ) {
      name = token.slice(0, 2);
      hasInlineValue = true;
      inlineValue = token.slice(2);
    }

    const isValueFlag = runner.valueFlags?.includes(name) === true;
    const isBooleanFlag = runner.booleanFlags?.includes(name) === true;

    if (!hasInlineValue && !isValueFlag && runner.booleanFlags && !isBooleanFlag) {
      unknownFlag = true;
      break;
    }

    if (runner.targetFlags?.includes(name)) targetsOtherPackage = true;
    if (runner.scriptOnlyFlags?.includes(name)) scriptOnly = true;
    if (isBooleanFlag && !isValueFlag && (name === "--bun" || name === "-b")) bunNative = true;

    index++;
    if (isValueFlag) {
      const value = hasInlineValue ? inlineValue : commandArgs[index];
      if (!hasInlineValue) index++;
      if (runner.cwdFlags?.includes(name) && value !== undefined) {
        cwd = value;
      }
    }
  }

  return { index, separator, unknownFlag, targetsOtherPackage, scriptOnly, bunNative, cwd };
}

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

function commandBasename(token: string): string {
  const name = path.basename(token);
  return isWindows ? name.toLowerCase().replace(/\.(cmd|exe|bat|com)$/, "") : name;
}

function isTurboCommand(token: string, packageSpec: boolean): boolean {
  const name = commandBasename(token);
  return name === "turbo" || (packageSpec && !token.startsWith("@") && /^turbo@[^/]+$/.test(name));
}

function mentionsTurbo(commandArgs: string[]): boolean {
  return commandArgs.some((arg) => {
    const name = commandBasename(arg);
    return name === "turbo" || /^turbo@[^/]+$/.test(name);
  });
}

type Wrapped = RunnerOptionSpec & {
  consumes?: "always" | "unless separated";
  packageSpec?: true;
  script?: "always" | "maybe";
};

type WrapperSpec = Wrapped & {
  subcommands?: Record<string, Wrapped>;
  parsesTrailingFlags?: true;
  builtins?: readonly string[];
  scriptAliases?: Record<string, string>;
};

const NPM_EXEC: Wrapped = { consumes: "unless separated", packageSpec: true };
const NPM_RUN: Wrapped = { consumes: "unless separated", script: "always" };
const PNPM_RUN: Wrapped = { script: "always" };

const COMMAND_WRAPPERS = {
  env: {
    valueFlags: ["-u", "--unset", "-C", "--chdir", "-S", "--split-string"],
    booleanFlags: ["-", "-i", "--ignore-environment", "-0", "--null", "-v", "--debug"],
    targetFlags: ["-C", "--chdir"],
    cwdFlags: ["-C", "--chdir"],
    attachedShortValues: true,
  },
  "cross-env": {},
  dotenv: {
    valueFlags: ["-e", "-v", "-p"],
    booleanFlags: ["-o", "--override", "--debug", "-x", "--expand"],
    attachedShortValues: true,
    consumes: "unless separated",
  },
  npx: {
    valueFlags: NPX_VALUE_FLAGS,
    packageSpec: true,
  },
  bunx: {
    valueFlags: BUN_X_VALUE_FLAGS,
    booleanFlags: BUN_X_BOOLEAN_FLAGS,
    attachedShortValues: true,
    packageSpec: true,
  },
  pnpx: {
    valueFlags: [...PNPM_VALUE_FLAGS, ...PNPM_DLX_VALUE_FLAGS],
    booleanFlags: [...PNPM_BOOLEAN_FLAGS, "-c", "--shell-mode"],
    attachedShortValues: true,
    packageSpec: true,
  },
  npm: {
    valueFlags: NPM_VALUE_FLAGS,
    targetFlags: ["-w", "--workspace", "--workspaces", "--ws", "-C", "--prefix"],
    parsesTrailingFlags: true,
    subcommands: {
      exec: NPM_EXEC,
      x: NPM_EXEC,
      run: NPM_RUN,
      "run-script": NPM_RUN,
    },
  },
  pnpm: {
    script: "maybe",
    scriptAliases: { t: "test", tst: "test" },
    builtins: [
      "install",
      "i",
      "add",
      "remove",
      "rm",
      "uninstall",
      "update",
      "up",
      "pack",
      "publish",
      "init",
      "create",
      "link",
      "unlink",
      "prune",
      "rebuild",
      "store",
      "env",
      "config",
      "patch",
      "audit",
      "outdated",
      "why",
      "list",
      "ls",
      "licenses",
      "deploy",
      "fetch",
      "setup",
      "server",
      "doctor",
      "self-update",
    ],
    valueFlags: PNPM_VALUE_FLAGS,
    booleanFlags: PNPM_BOOLEAN_FLAGS,
    attachedShortValues: true,
    targetFlags: [
      "-F",
      "--filter",
      "--filter-prod",
      "-C",
      "--dir",
      "-r",
      "--recursive",
      "-w",
      "--workspace-root",
      "--workspace-packages",
    ],
    subcommands: {
      exec: { booleanFlags: ["-c", "--shell-mode"] },
      dlx: {
        packageSpec: true,
        valueFlags: PNPM_DLX_VALUE_FLAGS,
        booleanFlags: ["-c", "--shell-mode"],
      },
      run: PNPM_RUN,
      "run-script": PNPM_RUN,
    },
  },
  bun: {
    consumes: "always",
    script: "maybe",
    builtins: [
      "test",
      "build",
      "install",
      "i",
      "add",
      "a",
      "remove",
      "rm",
      "update",
      "link",
      "unlink",
      "pm",
      "init",
      "create",
      "upgrade",
      "completions",
      "repl",
      "patch",
      "outdated",
      "publish",
      "info",
      "audit",
      "why",
    ],
    valueFlags: BUN_VALUE_FLAGS,
    booleanFlags: BUN_BOOLEAN_FLAGS,
    attachedShortValues: true,
    cwdFlags: ["--cwd"],
    targetFlags: ["--cwd"],
    subcommands: {
      x: {
        packageSpec: true,
        valueFlags: BUN_X_VALUE_FLAGS,
        booleanFlags: BUN_X_BOOLEAN_FLAGS,
      },
      run: {
        consumes: "always",
        script: "always",
        valueFlags: ["-F", "--filter", "--shell", "--elide-lines"],
        booleanFlags: [
          "--workspaces",
          "--parallel",
          "--sequential",
          "--no-orphans",
          "--no-exit-on-error",
        ],
        targetFlags: ["-F", "--filter", "--workspaces"],
        scriptOnlyFlags: ["-F", "--filter", "--workspaces"],
      },
    },
  },
} satisfies Record<string, WrapperSpec>;

const YARN_BUILTINS = [
  "install",
  "add",
  "remove",
  "upgrade",
  "init",
  "create",
  "link",
  "unlink",
  "pack",
  "publish",
  "info",
  "why",
  "list",
  "audit",
  "cache",
  "config",
  "global",
  "workspaces",
  "workspace",
  "node",
  "set",
  "up",
  "npm",
] as const;

const YARN_CLASSIC_WRAPPER = {
  builtins: YARN_BUILTINS,
  consumes: "unless separated",
  script: "maybe",
  valueFlags: YARN_CLASSIC_VALUE_FLAGS,
  booleanFlags: YARN_CLASSIC_BOOLEAN_FLAGS,
  targetFlags: ["--cwd"],
  parsesTrailingFlags: true,
  subcommands: {
    exec: { consumes: "unless separated" },
    dlx: { packageSpec: true, valueFlags: YARN_DLX_VALUE_FLAGS, booleanFlags: ["-q", "--quiet"] },
    run: {
      consumes: "unless separated",
      script: "always",
    },
  },
} satisfies WrapperSpec;

const YARN_BERRY_WRAPPER = {
  builtins: YARN_BUILTINS,
  script: "maybe",
  valueFlags: ["--cwd"],
  booleanFlags: [],
  targetFlags: ["--cwd"],
  subcommands: {
    exec: {},
    dlx: { packageSpec: true, valueFlags: YARN_DLX_VALUE_FLAGS, booleanFlags: ["-q", "--quiet"] },
    run: {
      script: "always",
      valueFlags: ["--require"],
      booleanFlags: ["-T", "--top-level", "-B", "--binaries-only", "--inspect", "--inspect-brk"],
      targetFlags: ["-T", "--top-level"],
    },
  },
} satisfies WrapperSpec;

type PackageRunnerSpec = WrapperSpec & { separatorRequired?: true; subcommandRequired?: true };

function yarnBinaryRunner(
  wrapper: typeof YARN_CLASSIC_WRAPPER | typeof YARN_BERRY_WRAPPER
): PackageRunnerSpec {
  const { exec, dlx } = wrapper.subcommands;
  return { ...wrapper, subcommands: { exec, dlx } };
}

const YARN_BERRY_RUNNER = yarnBinaryRunner(YARN_BERRY_WRAPPER);

const PACKAGE_RUNNERS: Record<string, PackageRunnerSpec> = {
  npx: COMMAND_WRAPPERS.npx,
  pnpx: COMMAND_WRAPPERS.pnpx,
  bunx: COMMAND_WRAPPERS.bunx,
  bun: COMMAND_WRAPPERS.bun,
  yarn: yarnBinaryRunner(YARN_CLASSIC_WRAPPER),
  pnpm: {
    ...COMMAND_WRAPPERS.pnpm,
    subcommandRequired: true,
    subcommands: {
      exec: COMMAND_WRAPPERS.pnpm.subcommands.exec,
      dlx: COMMAND_WRAPPERS.pnpm.subcommands.dlx,
    },
  },
  npm: {
    ...COMMAND_WRAPPERS.npm,
    subcommandRequired: true,
    subcommands: { exec: NPM_EXEC, x: NPM_EXEC },
    separatorRequired: true,
  },
};

function commandWrapper(name: string, packageDir: string): WrapperSpec | undefined {
  if (name === "yarn") {
    return isYarnClassic(packageDir) ? YARN_CLASSIC_WRAPPER : YARN_BERRY_WRAPPER;
  }
  return Object.hasOwn(COMMAND_WRAPPERS, name)
    ? (COMMAND_WRAPPERS as Record<string, WrapperSpec>)[name]
    : undefined;
}

type RunnerInvocation = {
  prefix: SkippedPrefix;
  wrapped: Wrapped;
  subcommand?: string;
  targetsTrailingPackage: boolean;
};

function scanRunner(command: readonly string[], spec: WrapperSpec): RunnerInvocation | null {
  const pre = skipRunnerPrefix(command, 1, spec);
  if (pre.unknownFlag) return null;
  const candidate = command[pre.index];
  const subcommand =
    !pre.separator && spec.subcommands && Object.hasOwn(spec.subcommands, candidate)
      ? candidate
      : undefined;
  const wrapped = subcommand === undefined ? spec : spec.subcommands![subcommand];
  const effectiveOptions = mergeRunnerOptions(spec, subcommand === undefined ? undefined : wrapped);
  let prefix = pre;
  if (subcommand !== undefined) {
    const post = skipRunnerPrefix(command, pre.index + 1, effectiveOptions);
    prefix = {
      ...post,
      targetsOtherPackage: pre.targetsOtherPackage || post.targetsOtherPackage,
      scriptOnly: pre.scriptOnly || post.scriptOnly,
      bunNative: pre.bunNative || post.bunNative,
      cwd: post.cwd ?? pre.cwd,
    };
  }
  const targetsTrailingPackage = Boolean(
    !prefix.separator &&
    spec.parsesTrailingFlags &&
    effectiveOptions.targetFlags &&
    hasTrailingTargetFlag(
      command,
      prefix.index + 1,
      effectiveOptions.targetFlags,
      effectiveOptions.attachedShortValues
    )
  );
  return { prefix, wrapped, subcommand, targetsTrailingPackage };
}

function canRunLocalScript({ wrapped }: RunnerInvocation): boolean {
  return wrapped.script === "always";
}

type FrameworkInvocation = {
  basename: string;
  framework: FrameworkSpec;
  frameworkIndex: number;
  frameworkArgs: string[] | null;
  originalFrameworkArgs: string[];
  insertionIndex: number;
  separator?: string;
};

function parseFrameworkInvocation(
  commandArgs: readonly string[],
  packageDir: string,
  originalArgs: readonly string[] = commandArgs
): FrameworkInvocation | null {
  if (commandArgs.length === 0) return null;

  const first = commandBasename(commandArgs[0]);
  let frameworkIndex = 0;
  let needsSeparator = false;
  if (!Object.hasOwn(FRAMEWORKS_NEEDING_PORT, first)) {
    if (!Object.hasOwn(PACKAGE_RUNNERS, first)) return null;
    const runner =
      first === "yarn" && !isYarnClassic(packageDir) ? YARN_BERRY_RUNNER : PACKAGE_RUNNERS[first];
    const options = scanRunner(commandArgs, runner);
    if (!options || options.prefix.unknownFlag) return null;
    if (runner.subcommandRequired && options.subcommand === undefined) return null;
    if (
      canRunLocalScript(options) &&
      (options.prefix.targetsOtherPackage || options.targetsTrailingPackage)
    ) {
      return null;
    }
    frameworkIndex = options.prefix.index;
    const mayRunScript =
      (options.subcommand === undefined && (first === "bun" || first === "yarn")) ||
      (first === "bun" && options.subcommand === "run");
    const target = commandArgs[frameworkIndex];
    if (
      target !== undefined &&
      mayRunScript &&
      !options.prefix.separator &&
      resolveScript(target, packageDir)
    ) {
      return null;
    }
    needsSeparator = Boolean(runner.separatorRequired) && !options.prefix.separator;
  }

  if (frameworkIndex >= commandArgs.length) return null;
  const basename = commandBasename(commandArgs[frameworkIndex]);
  if (!Object.hasOwn(FRAMEWORKS_NEEDING_PORT, basename)) return null;
  const framework = FRAMEWORKS_NEEDING_PORT[basename];
  const start = frameworkIndex + 1;
  const optionEnd = commandArgs.indexOf("--", start);
  const end = optionEnd === -1 ? commandArgs.length : optionEnd;
  const beforeSeparator = commandArgs.slice(start, end);
  const npmMayConsumeValue =
    needsSeparator &&
    beforeSeparator.some(
      (arg, i) =>
        arg.startsWith("-") &&
        !arg.includes("=") &&
        i + 1 < beforeSeparator.length &&
        !beforeSeparator[i + 1].startsWith("-")
    );
  const forwardedStart = optionEnd === -1 ? commandArgs.length : optionEnd + 1;
  const forwardedEnd = commandArgs.indexOf("--", forwardedStart);
  const insertionIndex = needsSeparator
    ? forwardedEnd === -1
      ? commandArgs.length
      : forwardedEnd
    : end;
  const selectFrameworkArgs = (args: readonly string[]) =>
    needsSeparator
      ? [
          ...args.slice(start, end).filter((_, i) => !beforeSeparator[i].startsWith("-")),
          ...args.slice(forwardedStart, insertionIndex),
        ]
      : args.slice(start, end);

  return {
    basename,
    framework,
    frameworkIndex,
    frameworkArgs: npmMayConsumeValue ? null : selectFrameworkArgs(commandArgs),
    originalFrameworkArgs: selectFrameworkArgs(originalArgs),
    insertionIndex,
    ...(needsSeparator && optionEnd === -1 ? { separator: "--" } : {}),
  };
}

function findFrameworkBasename(commandArgs: readonly string[], packageDir: string): string | null {
  return parseFrameworkInvocation(commandArgs, packageDir)?.basename ?? null;
}

type Unwrapped = {
  command: string[];
  consumed: number;
  packageSpec: boolean;
  script: Wrapped["script"] | "opaque";
};

function unwrapCommand(tokens: string[], packageDir: string): Unwrapped | null {
  let command = tokens;
  let consumed = 0;
  let packageSpec = false;
  let script: Unwrapped["script"];
  let inOtherDir = false;
  let currentDir = packageDir;
  for (;;) {
    const first = command[0];
    if (first === undefined) return null;
    if (ENV_ASSIGNMENT.test(first)) {
      command = command.slice(1);
      continue;
    }
    const name = commandBasename(first);
    const spec = commandWrapper(name, currentDir);
    if (!spec) return { command, consumed, packageSpec, script };

    const options = scanRunner(command, spec);
    if (!options) return { command, consumed, packageSpec, script };
    const { prefix } = options;
    let { wrapped } = options;
    const target = command[prefix.index];
    if (prefix.unknownFlag) {
      return {
        command: command.slice(prefix.index),
        consumed,
        packageSpec: false,
        script: wrapped.script ? "opaque" : undefined,
      };
    }
    const targetsOtherPackage: boolean =
      inOtherDir || prefix.targetsOtherPackage || options.targetsTrailingPackage;
    const resolvedDir = prefix.cwd ? path.resolve(currentDir, prefix.cwd) : currentDir;

    if (wrapped.script === "always") {
      if (target === undefined || (!prefix.separator && target.startsWith("-"))) return null;
      if (name === "bun" && !prefix.scriptOnly && !resolveScript(target, resolvedDir)) {
        wrapped = {};
      }
    }

    if (wrapped.consumes && (wrapped.consumes === "always" || !prefix.separator)) {
      consumed++;
    }

    if (wrapped.script === "maybe" && target !== undefined && spec.builtins?.includes(target)) {
      return {
        command: command.slice(prefix.index),
        consumed,
        packageSpec: false,
        script: undefined,
      };
    }

    packageSpec = wrapped.packageSpec === true;
    const aliasedScript =
      wrapped.script === "maybe" &&
      target !== undefined &&
      !targetsOtherPackage &&
      spec.scriptAliases &&
      Object.hasOwn(spec.scriptAliases, target) &&
      !resolveScript(target, resolvedDir)
        ? spec.scriptAliases[target]
        : undefined;
    command = aliasedScript
      ? [aliasedScript, ...command.slice(prefix.index + 1)]
      : command.slice(prefix.index);
    inOtherDir = targetsOtherPackage;
    currentDir = resolvedDir;

    if (wrapped.script && targetsOtherPackage) {
      return {
        command,
        consumed,
        packageSpec: false,
        script: wrapped.script === "always" ? "opaque" : undefined,
      };
    }

    script = wrapped.script;
    if (script === "always") return { command, consumed, packageSpec, script };
  }
}

function frameworkPositionals(args: readonly string[], framework: FrameworkSpec): string[] | null {
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") break;
    if (!arg.startsWith("-")) {
      positionals.push(arg);
      continue;
    }
    if (arg.includes("=")) continue;
    if (framework.valueFlags?.includes(arg)) {
      i++;
      continue;
    }
    if (!framework.valueFlags && positionals.length === 0) return null;
  }

  return positionals;
}

type ServerSubcommand = { isServer: false } | { isServer: true; subcommand?: string };

function resolveServerSubcommand(
  frameworkArgs: readonly string[],
  framework: FrameworkSpec
): ServerSubcommand {
  if (framework.subcommandFirst && frameworkArgs[0]?.startsWith("-")) return { isServer: false };
  const positionals = frameworkPositionals(frameworkArgs, framework);
  if (positionals === null) return { isServer: false };

  const [subcommand] = positionals;
  if (subcommand === undefined)
    return framework.defaultIsServer ? { isServer: true } : { isServer: false };
  if (framework.serverSubcommands.includes(subcommand)) return { isServer: true, subcommand };
  if (framework.nonServerSubcommands?.includes(subcommand)) return { isServer: false };
  return framework.positionalRootIsServer ? { isServer: true } : { isServer: false };
}

function hasCliOption(args: readonly string[], option: string): boolean {
  const isShort = option.length === 2 && option[0] === "-" && option[1] !== "-";
  return args.some((arg) => optionName(arg) === option || (isShort && arg.startsWith(option)));
}

function hasFlagChoice(
  args: readonly string[],
  { flag, aliases }: Pick<HostFlagSpec, "flag" | "aliases">
): boolean {
  return hasCliOption(args, flag) || (aliases?.some((alias) => hasCliOption(args, alias)) ?? false);
}

function findWranglerConfig(cwd: string): string | undefined {
  let dir = path.resolve(cwd);
  for (;;) {
    for (const name of ["wrangler.json", "wrangler.jsonc", "wrangler.toml"]) {
      const config = path.join(dir, name);
      if (fs.existsSync(config)) return config;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

type WranglerConfig = {
  dev?: { inspector_port?: unknown };
};

function jsonSetsInspectorPort(content: string): boolean {
  const withoutComments = content.replace(
    /"(?:\\[\s\S]|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)/g,
    (token) => (token.startsWith('"') ? token : " ")
  );
  const json = withoutComments.replace(/"(?:\\[\s\S]|[^"\\])*"|,(?=\s*[}\]])/g, (token) =>
    token === "," ? "" : token
  );
  try {
    const config = JSON.parse(json) as WranglerConfig | null;
    return config?.dev?.inspector_port !== undefined;
  } catch {
    return /(?:^|[\s{,"'.])inspector_port["']?\s*[:=]/m.test(withoutComments);
  }
}

const TOML_KEY_PART = String.raw`(?:[\w-]+|"(?:\\.|[^"\\])*"|'[^']*')`;
const TOML_KEY_PATH = String.raw`${TOML_KEY_PART}(?:\s*\.\s*${TOML_KEY_PART})*`;
const TOML_SECTION = new RegExp(String.raw`^\[\s*(${TOML_KEY_PATH})\s*\]$`);
const TOML_ASSIGNMENT = new RegExp(String.raw`^(${TOML_KEY_PATH})\s*=`);

function tomlKeyParts(key: string): string[] {
  return Array.from(key.matchAll(new RegExp(TOML_KEY_PART, "g")), ([part]) =>
    part.startsWith('"') || part.startsWith("'") ? part.slice(1, -1) : part
  );
}

function isWranglerDevPath(parts: readonly string[]): boolean {
  return parts.length === 1 && parts[0] === "dev";
}

function inlineDevTableSetsInspectorPort(value: string): boolean {
  if (!value.startsWith("{")) return false;
  let depth = 0;
  for (const match of value.matchAll(/"(?:\\.|[^"\\])*"|'[^']*'|[{},[\]]/g)) {
    const token = match[0];
    if (token === "{" || token === "[") depth++;
    if (token === "}" || token === "]") depth--;
    if (depth === 0) break;
    if (depth !== 1 || (token !== "{" && token !== ",")) continue;
    const key = TOML_ASSIGNMENT.exec(value.slice(match.index + 1).trimStart())?.[1];
    if (key !== undefined && tomlKeyParts(key).join(".") === "inspector_port") return true;
  }
  return false;
}

function tomlSetsInspectorPort(content: string): boolean {
  const source = content.replace(
    /"""(?:\\[\s\S]|(?!""")[^\\])*(?:"""|$)|'{3}(?:(?!'{3})[\s\S])*(?:'{3}|$)|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*/g,
    (token) =>
      token.startsWith("#") ? "" : token.includes("\n") ? token.replace(/[^\r\n]+/g, "?") : token
  );
  let section: string[] | null = [];
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      const header = TOML_SECTION.exec(line)?.[1];
      section = header === undefined ? null : tomlKeyParts(header);
      continue;
    }
    if (!section) continue;
    const assignment = TOML_ASSIGNMENT.exec(line);
    if (!assignment) continue;
    const parts = [...section, ...tomlKeyParts(assignment[1])];
    if (parts.at(-1) === "inspector_port" && isWranglerDevPath(parts.slice(0, -1))) return true;
    if (
      isWranglerDevPath(parts) &&
      inlineDevTableSetsInspectorPort(line.slice(assignment[0].length).trimStart())
    )
      return true;
  }
  return false;
}

function wranglerConfigSetsInspectorPort(frameworkArgs: readonly string[], cwd: string): boolean {
  let explicitConfig = false;
  let configPath: string | undefined;
  let wranglerCwd: string | undefined;
  for (let i = 0; i < frameworkArgs.length; i++) {
    const token = frameworkArgs[i];
    const option = optionName(token);
    if (option !== "-c" && option !== "--config" && option !== "--cwd") continue;
    let value = optionInlineValue(token);
    if (
      value === undefined &&
      frameworkArgs[i + 1] !== undefined &&
      !frameworkArgs[i + 1].startsWith("-")
    ) {
      value = frameworkArgs[++i];
    }
    if (option === "--cwd") {
      wranglerCwd = value;
    } else {
      explicitConfig = true;
      configPath = value;
    }
  }

  const effectiveCwd = wranglerCwd ? path.resolve(cwd, wranglerCwd) : cwd;
  const config = explicitConfig
    ? configPath
      ? path.resolve(effectiveCwd, configPath)
      : undefined
    : findWranglerConfig(effectiveCwd);
  if (!config) return false;
  try {
    const content = fs.readFileSync(config, "utf8");
    const ext = path.extname(config).toLowerCase();
    return ext === ".json" || ext === ".jsonc"
      ? jsonSetsInspectorPort(content)
      : tomlSetsInspectorPort(content);
  } catch {
    return false;
  }
}

function isLanEnvEnabled(): boolean {
  const value = process.env.PORTLESS_LAN;
  return value === "1" || value === "true";
}

type PackageScriptInvocation = {
  scriptName: string;
  scriptIndex: number;
  rawScript: string[];
  hasSeparator: boolean;
  consumes?: Wrapped["consumes"];
};

function resolvePackageScriptInvocation(
  args: readonly string[],
  packageDir: string
): PackageScriptInvocation | null {
  if (args.length < 2) return null;
  const runner = commandBasename(args[0]);
  if (runner !== "npm" && runner !== "pnpm" && runner !== "yarn" && runner !== "bun") return null;

  const spec = commandWrapper(runner, packageDir)!;
  const options = scanRunner(args, spec);
  if (!options) return null;
  const { prefix, targetsTrailingPackage } = options;
  if (prefix.unknownFlag || prefix.targetsOtherPackage || targetsTrailingPackage) return null;
  if (!canRunLocalScript(options)) return null;
  const scriptName = args[prefix.index];
  if (scriptName === undefined || (!prefix.separator && scriptName.startsWith("-"))) return null;
  const rawScript = resolveScript(scriptName, packageDir);
  return rawScript
    ? {
        scriptName,
        scriptIndex: prefix.index,
        rawScript,
        hasSeparator: prefix.separator,
        consumes: options.wrapped.consumes,
      }
    : null;
}

function isSafeToInjectIntoScript(
  scriptName: string,
  rawScript: string[],
  packageDir: string
): boolean {
  const source = resolveScriptRaw(scriptName, packageDir);
  if (source && isUnsafeToAppendArgs(source)) return false;
  const invocation = parseFrameworkInvocation(rawScript, packageDir);
  return !invocation || !rawScript.includes("--", invocation.frameworkIndex + 1);
}

export interface PrepareCommandOptions {
  port: number;
  host?: string;
  url?: string;
  packageDir?: string;
  lanMode?: boolean;
}

export interface PreparedCommand {
  args: string[];
  injected: string[];
}

function buildFrameworkFlags(
  invocation: FrameworkInvocation | null,
  { port, host, packageDir, lanMode }: Required<Omit<PrepareCommandOptions, "url">>
): string[] {
  if (!invocation?.frameworkArgs) return [];
  const { framework, frameworkArgs, originalFrameworkArgs } = invocation;
  const server = resolveServerSubcommand(frameworkArgs, framework);
  if (!server.isServer) return [];

  const flags: string[] = [];
  const hasPort = hasCliOption(frameworkArgs, "--port");
  if (!hasPort) flags.push("--port", String(port));
  const portPlaceholderInPortFlag = originalFrameworkArgs.some((arg, i) => {
    if (optionName(arg) !== "--port") return false;
    const inline = optionInlineValue(arg);
    const next = originalFrameworkArgs[i + 1];
    return (
      inline?.includes("{PORT}") ??
      (next !== undefined && !next.startsWith("-") && next.includes("{PORT}"))
    );
  });
  if (
    framework.strictPort &&
    (!hasPort || portPlaceholderInPortFlag) &&
    !hasCliOption(frameworkArgs, "--strictPort")
  ) {
    flags.push("--strictPort");
  }

  const hostSpec = (server.subcommand
    ? framework.subcommandHost?.[server.subcommand]
    : undefined) ??
    framework.host ?? { flag: "--host" };
  if (!hasFlagChoice(frameworkArgs, hostSpec) && !(hostSpec.skipInLan && lanMode)) {
    flags.push(hostSpec.flag, hostSpec.value ?? host);
  }
  for (const entry of framework.defaultFlags ?? []) {
    if (!hasFlagChoice(frameworkArgs, entry) && !entry.isConfigured?.(frameworkArgs, packageDir)) {
      flags.push(entry.flag, entry.value);
    }
  }
  return flags;
}

/** Expand argument placeholders and add any missing server flags without changing argv. */
export function prepareCommandForPort(
  argv: readonly string[],
  options: PrepareCommandOptions
): PreparedCommand {
  const args = [...argv];
  const { port, url } = options;
  const host = options.host ?? "127.0.0.1";
  const packageDir = options.packageDir ?? process.cwd();
  const lanMode = options.lanMode ?? isLanEnvEnabled();
  for (let i = 1; i < args.length; i++) {
    args[i] = args[i].replace(/\{(?:PORT|HOST|PORTLESS_URL)\}/g, (placeholder) => {
      if (placeholder === "{PORT}") return String(port);
      if (placeholder === "{HOST}") return host;
      return url ?? placeholder;
    });
  }

  const flagOptions = { port, host, packageDir, lanMode };
  const script = resolvePackageScriptInvocation(args, packageDir);
  if (script) {
    const { scriptName, scriptIndex, rawScript } = script;
    if (!isSafeToInjectIntoScript(scriptName, rawScript, packageDir)) return { args, injected: [] };
    const runner = commandBasename(args[0]);
    const afterScriptStart = scriptIndex + 1;
    const consumesSeparator =
      script.consumes === "always" ||
      (script.consumes === "unless separated" && !script.hasSeparator);
    const firstSeparator = args.indexOf("--", afterScriptStart);
    const runnerSeparator =
      consumesSeparator && (runner === "npm" || firstSeparator === afterScriptStart)
        ? firstSeparator
        : -1;
    const childOptionEnd = args.indexOf(
      "--",
      runnerSeparator === -1 ? afterScriptStart : runnerSeparator + 1
    );
    const insertionIndex = childOptionEnd === -1 ? args.length : childOptionEnd;
    const childOptions = (tokens: readonly string[]) =>
      tokens
        .slice(afterScriptStart, insertionIndex)
        .filter((_, i) => afterScriptStart + i !== runnerSeparator);
    const invocation = parseFrameworkInvocation([...rawScript, ...childOptions(args)], packageDir, [
      ...rawScript,
      ...childOptions(argv),
    ]);
    const flags = buildFrameworkFlags(invocation, flagOptions);
    const innerFlags =
      invocation?.separator && flags.length > 0 ? [invocation.separator, ...flags] : flags;
    const needsSeparator =
      runnerSeparator === -1 &&
      consumesSeparator &&
      (runner === "npm" || (insertionIndex === afterScriptStart && innerFlags[0] === "--"));
    const injected = needsSeparator && innerFlags.length > 0 ? ["--", ...innerFlags] : innerFlags;
    args.splice(insertionIndex, 0, ...injected);
    return { args, injected };
  }

  const invocation = parseFrameworkInvocation(args, packageDir, argv);
  if (!invocation) return { args, injected: [] };
  const flags = buildFrameworkFlags(invocation, flagOptions);
  const injected =
    invocation.separator && flags.length > 0 ? [invocation.separator, ...flags] : flags;
  args.splice(invocation.insertionIndex, 0, ...injected);
  return { args, injected };
}

export type CommandRuntime = "bun-native" | "default";

/** Address an app binds to when portless controls its host and the user names none. */
export const DEFAULT_APP_HOST = "127.0.0.1";

export interface BindHostInput {
  framework: string | null;
  runtime: CommandRuntime;
  lanMode: boolean;
  /** Loopback address the app should bind to instead of the default 127.0.0.1. */
  appHost?: string;
}

export function bindHostFor({
  framework,
  runtime,
  lanMode,
  appHost,
}: BindHostInput): string | undefined {
  if (appHost !== undefined) return appHost;
  if (runtime === "bun-native") return undefined;
  if (framework === "expo" && lanMode) return undefined;
  return DEFAULT_APP_HOST;
}

function usesBunNative(argv: readonly string[]): boolean {
  if (argv.length === 0) return false;
  const runner = commandBasename(argv[0]);
  if (runner !== "bun" && runner !== "bunx") return false;
  const prefix = scanRunner(argv, PACKAGE_RUNNERS[runner])?.prefix;
  return !!prefix && !prefix.unknownFlag && prefix.index < argv.length && prefix.bunNative;
}

export function resolveCommandRuntime(
  argv: readonly string[],
  packageDir: string = process.cwd()
): CommandRuntime {
  if (usesBunNative(argv)) return "bun-native";
  const script = resolvePackageScriptInvocation(argv, packageDir);
  return script && usesBunNative(script.rawScript) ? "bun-native" : "default";
}

/** Identify the framework behind a runner or one level of package script indirection. */
export function resolveFrameworkBasename(
  argv: readonly string[],
  packageDir: string = process.cwd()
): string | null {
  const script = resolvePackageScriptInvocation(argv, packageDir);
  return findFrameworkBasename(script?.rawScript ?? argv, packageDir);
}

type ScriptSegment = { args: string[]; terminated: boolean };

type HereDocument = { delimiter: string; stripTabs: boolean };

function readHereDocument(command: string, start: number): (HereDocument & { end: number }) | null {
  const stripTabs = command[start] === "-";
  let end = start + Number(stripTabs);
  while (command[end] === " " || command[end] === "\t") end++;
  const first = end;
  if (command[first] === "#") return null;

  let delimiter = "";
  let quote: "'" | '"' | undefined;
  for (; end < command.length; end++) {
    const ch = command[end];
    if (ch === "\n" || ch === "\r") break;
    if (ch === quote) {
      quote = undefined;
    } else if (ch === "\\" && quote !== "'" && end + 1 < command.length) {
      const next = command[end + 1];
      if (next === "\r" || next === "\n") return null;
      if (!quote || '$`"\\'.includes(next)) {
        delimiter += next;
        end++;
      } else {
        delimiter += ch;
      }
    } else if (!quote && (ch === "'" || ch === '"')) {
      quote = ch;
    } else if (!quote && /[\s;&|<>()]/.test(ch)) {
      break;
    } else {
      delimiter += ch;
    }
  }
  return end === first || quote ? null : { delimiter, stripTabs, end };
}

function skipHereDocuments(
  command: string,
  start: number,
  documents: readonly HereDocument[]
): number {
  let cursor = start;
  for (const { delimiter, stripTabs } of documents) {
    while (cursor < command.length) {
      const newline = command.indexOf("\n", cursor);
      const end = newline === -1 ? command.length : newline;
      const line = command.slice(cursor, end).replace(/\r$/, "");
      cursor = newline === -1 ? command.length : newline + 1;
      if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
    }
  }
  return cursor;
}

function* scanScript(command: string): Generator<ScriptSegment> {
  let args: string[] = [];
  let token = "";
  let atWordStart = true;
  const documents: HereDocument[] = [];
  let arithmeticDepth = 0;
  let quote: "'" | '"' | undefined;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "\\" && quote !== "'") {
      const next = command[++i];
      if (next === "\n" || next === "\r" || next === undefined) continue;
      token += next;
      atWordStart = false;
      continue;
    }
    if (ch === quote) {
      quote = undefined;
      continue;
    }
    if (quote) {
      token += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      atWordStart = false;
      continue;
    }

    if (ch === "$" && command.startsWith("$((", i)) {
      arithmeticDepth += 2;
      token += "$((";
      atWordStart = false;
      i += 2;
      continue;
    }
    if (arithmeticDepth > 0) {
      if (ch === "(") arithmeticDepth++;
      if (ch === ")") arithmeticDepth--;
      token += ch;
      continue;
    }

    if (ch === "<" && command[i - 1] !== "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
      const document = readHereDocument(command, i + 2);
      if (document) {
        if (!atWordStart && !/^\d+$/.test(token)) args.push(token);
        token = "";
        atWordStart = true;
        documents.push(document);
        i = document.end - 1;
        continue;
      }
    }

    const comment = ch === "#" && atWordStart;
    const fdDuplication =
      ch === "&" && command[i - 1] === ">" && /[0-9-]/.test(command[i + 1] ?? "");
    const operator =
      ch === ";" || ch === "|" || ch === "\n" || ch === "\r" || (ch === "&" && !fdDuplication);
    if (comment || operator || /\s/.test(ch)) {
      if (!atWordStart) args.push(token);
      token = "";
      atWordStart = true;
      if (comment || operator) {
        yield { args, terminated: true };
        args = [];
        if (comment) {
          while (i + 1 < command.length && command[i + 1] !== "\r" && command[i + 1] !== "\n") i++;
        } else if ((ch === "\n" || ch === "\r") && documents.length > 0) {
          const newlineEnd = ch === "\r" && command[i + 1] === "\n" ? i + 2 : i + 1;
          i = skipHereDocuments(command, newlineEnd, documents) - 1;
          documents.length = 0;
        }
      }
    } else {
      token += ch;
      atWordStart = false;
    }
  }

  if (!atWordStart) args.push(token);
  yield { args, terminated: false };
}

function isUnsafeToAppendArgs(command: string): boolean {
  return scanScript(command).next().value?.terminated === true;
}

type ScriptDelegation =
  | { kind: "leaf" }
  | { kind: "cycle" }
  | { kind: "too-deep" }
  | { kind: "script"; name: string };

function resolveScriptDelegation(
  { command, script }: Unwrapped,
  packageDir: string,
  chain: readonly string[]
): ScriptDelegation {
  const name = command[0];
  if (!script || script === "opaque" || name === undefined) return { kind: "leaf" };
  if (chain.includes(name)) return { kind: "cycle" };
  if (!resolveScript(name, packageDir)) return { kind: "leaf" };
  return chain.length - 1 >= MAX_SCRIPT_DELEGATION_DEPTH
    ? { kind: "too-deep" }
    : { kind: "script", name };
}

const PORTLESS_NON_LAUNCH_COMMANDS = new Set<string>(
  COMMAND_NAMES.filter((name) => name !== "run")
);

const PORTLESS_VALUE_FLAGS = new Set([
  "--name",
  "--script",
  "--ip",
  "--port-var",
  "--host-var",
  "--app-port",
  "--app-host",
  "--tailscale-port",
  ...PROCESS_TUNNEL_VALUE_FLAGS,
]);

function skipPortlessFlagValue(
  args: readonly string[],
  index: number,
  takesValue: boolean
): number {
  const next = args[index + 1];
  return takesValue &&
    optionInlineValue(args[index]) === undefined &&
    next !== undefined &&
    !next.startsWith("-")
    ? index + 1
    : index;
}

function hasLaunchHelp(args: readonly string[], start: number, isRun: boolean): boolean {
  for (let i = start; i < args.length; i++) {
    const token = args[i];
    if (token === "--" || !token.startsWith("-")) return false;
    const option = optionName(token);
    if (option === "--help" || option === "-h") return true;
    i = skipPortlessFlagValue(
      args,
      i,
      PORTLESS_VALUE_FLAGS.has(option) || (isRun && option === "--prefix")
    );
  }
  return false;
}

function launchesPortless(args: readonly string[]): boolean {
  let explicitName = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "--") return true;
    if (!token.startsWith("-")) {
      if (explicitName) return true;
      return (
        !PORTLESS_NON_LAUNCH_COMMANDS.has(token) && !hasLaunchHelp(args, i + 1, token === "run")
      );
    }
    const option = optionName(token);
    if (option === "--help" || option === "-h" || option === "--version" || option === "-v")
      return false;
    if (option === "--name") explicitName = true;
    i = skipPortlessFlagValue(args, i, PORTLESS_VALUE_FLAGS.has(option));
  }
  return true;
}

function walkPortlessScript(scriptName: string, packageDir: string, chain: string[]): boolean {
  const raw = resolveScriptRaw(scriptName, packageDir);
  if (!raw) return false;
  for (const { args } of scanScript(raw)) {
    const unwrapped = unwrapCommand(args, packageDir);
    if (!unwrapped || unwrapped.command.length === 0) continue;
    const delegation = resolveScriptDelegation(unwrapped, packageDir, chain);
    if (delegation.kind === "script") {
      if (walkPortlessScript(delegation.name, packageDir, [...chain, delegation.name])) return true;
    } else if (
      delegation.kind === "leaf" &&
      unwrapped.script !== "always" &&
      unwrapped.script !== "opaque"
    ) {
      const token = unwrapped.command[0];
      const name = commandBasename(token);
      const isPortless =
        name === "portless" ||
        (unwrapped.packageSpec && !token.startsWith("@") && /^portless@[^/]+$/.test(name));
      if (isPortless && launchesPortless(unwrapped.command.slice(1))) {
        return true;
      }
    }
  }
  return false;
}

/** Check whether any command in a script, including a delegated local script, invokes portless. */
export function scriptUsesPortless(scriptName: string, packageDir: string): boolean {
  return walkPortlessScript(scriptName, packageDir, [scriptName]);
}

export type TurboRootForwarding =
  | { kind: "none" }
  | { kind: "forward"; separators: number }
  | { kind: "unsafe"; turbo: boolean }
  | { kind: "too-deep" };

const MAX_SCRIPT_DELEGATION_DEPTH = 5;

type ScriptWalkResult =
  | { kind: "missing" }
  | { kind: "unsafe"; scriptName: string; turbo: boolean }
  | { kind: "too-deep" }
  | { kind: "leaf"; separators: number; turbo: boolean };

function walkScript(scriptName: string, packageDir: string, chain: string[]): ScriptWalkResult {
  const raw = resolveScriptRaw(scriptName, packageDir);
  const tokens = resolveScript(scriptName, packageDir);
  if (!raw || !tokens) return { kind: "missing" };
  if (isUnsafeToAppendArgs(raw)) {
    return { kind: "unsafe", scriptName, turbo: mentionsTurbo(tokens) };
  }
  const unwrapped = unwrapCommand(tokens, packageDir);
  if (!unwrapped) return { kind: "leaf", separators: 0, turbo: false };
  const { command, packageSpec, script } = unwrapped;
  const literalSeparators = command.slice(1).filter((arg) => arg === "--").length;
  const turbo =
    script !== "always" && script !== "opaque" && isTurboCommand(command[0], packageSpec);
  if (turbo) {
    return {
      kind: "leaf",
      separators: Math.max(0, unwrapped.consumed + 1 - literalSeparators),
      turbo: true,
    };
  }
  const delegation = resolveScriptDelegation(unwrapped, packageDir, chain);
  if (delegation.kind === "leaf" || delegation.kind === "cycle") {
    return {
      kind: "leaf",
      separators: Math.max(0, unwrapped.consumed - literalSeparators),
      turbo: false,
    };
  }
  if (delegation.kind === "too-deep") return delegation;
  const child = walkScript(delegation.name, packageDir, [...chain, delegation.name]);
  if (child.kind === "too-deep" || child.kind === "unsafe") return child;
  const childSeparators = child.kind === "leaf" ? child.separators : 0;
  const childTurbo = child.kind === "leaf" && child.turbo;
  return {
    kind: "leaf",
    separators: Math.max(0, unwrapped.consumed + childSeparators - literalSeparators),
    turbo: childTurbo,
  };
}

export function resolveTurboRootForwarding(
  scriptName: string,
  packageDir: string
): TurboRootForwarding {
  const result = walkScript(scriptName, packageDir, [scriptName]);
  if (result.kind === "unsafe") return { kind: "unsafe", turbo: result.turbo };
  if (result.kind === "too-deep") return result;
  if (result.kind === "leaf" && result.turbo) {
    return { kind: "forward", separators: result.separators };
  }
  return { kind: "none" };
}

export type ScriptArgForwarding =
  | { kind: "missing" }
  | { kind: "forward"; separators: number }
  | { kind: "unsafe"; scriptName: string }
  | { kind: "too-deep" };

/** Count the separators needed to forward arguments through a package script. */
export function resolveScriptArgForwarding(
  scriptName: string,
  packageDir: string
): ScriptArgForwarding {
  const result = walkScript(scriptName, packageDir, [scriptName]);
  if (result.kind === "missing") return result;
  if (result.kind === "unsafe") return { kind: "unsafe", scriptName: result.scriptName };
  if (result.kind === "too-deep") return result;
  return { kind: "forward", separators: result.separators };
}
