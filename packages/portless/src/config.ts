import * as fs from "node:fs";
import * as path from "node:path";
import { isReservedEnvVarName, isValidEnvVarName } from "./child-env.js";
import { findWorkspaceRoot } from "./workspace.js";

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigValidationError";
  }
}

/** Prefix styles used to name a linked git work tree. */
export const WORKTREE_PREFIX_STYLES = ["last-segment", "branch", "directory"] as const;

export type WorktreePrefixStyle = (typeof WORKTREE_PREFIX_STYLES)[number];

export interface WorktreeConfig {
  prefix?: WorktreePrefixStyle;
  hostnameTemplate?: string;
  flat?: boolean;
  base?: string;
}

/** Port strategies used to pick an app port when none is fixed. */
export const APP_PORT_STRATEGIES = ["random", "stable", "sequential"] as const;

export type AppPortStrategy = (typeof APP_PORT_STRATEGIES)[number];

/** Default port range searched by the random and sequential app port strategies. */
export const DEFAULT_APP_PORT_RANGE: readonly [number, number] = [4000, 4999];

export interface AppConfig {
  name?: string;
  script?: string;
  appPort?: number;
  appPortStrategy?: AppPortStrategy;
  appPortRange?: [number, number];
  proxy?: boolean;
  portVar?: string;
  hostVar?: string;
  worktree?: WorktreeConfig;
}

/**
 * Proxy settings a project can pin. Each key is the camelCase form of the
 * `PORTLESS_*` variable it stands in for, and is applied as that variable's
 * default: an exported variable or a flag still wins.
 */
export interface ProxySettings {
  /** `PORTLESS_HTTPS`: `false` serves plain HTTP (same as `--no-tls`). */
  https?: boolean;
  /** `PORTLESS_PORT`: the proxy port. */
  port?: number;
  /** `PORTLESS_TLD`: one TLD or several. */
  tld?: string | string[];
  /** `PORTLESS_WILDCARD`: route unregistered subdomains to the most specific parent. */
  wildcard?: boolean;
  /** `PORTLESS_SYNC_HOSTS`: `false` turns automatic hosts-file sync off. */
  syncHosts?: boolean;
  /** `PORTLESS_UNPRIVILEGED`: take a port below 1024 without sudo. */
  unprivileged?: boolean;
}

export interface PortlessConfig extends AppConfig, ProxySettings {
  apps?: Record<string, AppConfig>;
  turbo?: boolean;
}

export interface LoadedConfig {
  config: PortlessConfig;
  configDir: string;
  source: "portless.json" | ".config/portless.json" | "package.json";
  /** Where the config came from, as shown in messages: the file, or the `package.json` key. */
  location: string;
}

export interface EffectiveAppConfig extends AppConfig {
  source: LoadedConfig["source"];
}

/**
 * Load effective app config for `cwd`, inheriting worktree and app port
 * defaults from the workspace root when present.
 */
export function loadEffectiveAppConfig(cwd: string = process.cwd()): EffectiveAppConfig | null {
  const loaded = loadConfig(cwd);
  const root = findWorkspaceRoot(cwd);
  const rootConfig = root && root !== cwd ? loadConfig(root) : null;
  const rootApp = rootConfig
    ? resolveAppConfig(rootConfig.config, rootConfig.configDir, cwd)
    : null;
  const rootWorktree = mergeWorktreeConfig(rootApp?.worktree);
  const rootStrategy = rootApp?.appPortStrategy;
  const rootRange = rootApp?.appPortRange;
  if (!loaded) {
    if (!rootConfig) return null;
    const inherited: AppConfig = {
      ...(rootWorktree ? { worktree: rootWorktree } : {}),
      ...(rootStrategy === undefined ? {} : { appPortStrategy: rootStrategy }),
      ...(rootRange === undefined ? {} : { appPortRange: rootRange }),
    };
    return Object.keys(inherited).length > 0 ? { ...inherited, source: rootConfig.source } : null;
  }
  const local = resolveAppConfig(loaded.config, loaded.configDir, cwd);
  const merged: AppConfig = { ...local };
  const mergedWorktree = mergeWorktreeConfig(rootWorktree, local.worktree);
  if (mergedWorktree) merged.worktree = mergedWorktree;
  if (local.appPort === undefined && local.appPortStrategy === undefined && rootStrategy) {
    merged.appPortStrategy = rootStrategy;
  }
  if (local.appPortRange === undefined && rootRange !== undefined) {
    merged.appPortRange = rootRange;
  }
  return { ...merged, source: loaded.source };
}

/** Load config from cwd in order: `portless.json`, `.config/portless.json`, then `package.json`'s `portless` key. Does not walk up. */
export function loadConfig(cwd: string = process.cwd()): LoadedConfig | null {
  for (const source of ["portless.json", ".config/portless.json"] as const) {
    const configPath = path.join(cwd, source);
    let raw: string;
    try {
      raw = fs.readFileSync(configPath, "utf-8");
    } catch (err) {
      if (isErrnoException(err) && (err.code === "ENOENT" || err.code === "ENOTDIR")) continue;
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      if (err instanceof SyntaxError) {
        throw new ConfigValidationError(`Invalid JSON in ${configPath}`);
      }
      throw err;
    }
    validateConfig(parsed, configPath);
    return { config: parsed, configDir: cwd, source, location: configPath };
  }
  return loadConfigFromPackageJson(cwd);
}

/** Normalize the raw `"portless"` value: a string is shorthand for `{ name }`. */
function normalizePortlessValue(value: unknown): unknown {
  if (typeof value === "string") {
    return value.trim() ? { name: value.trim() } : null;
  }
  return value;
}

function loadConfigFromPackageJson(dir: string): LoadedConfig | null {
  const pkgPath = path.join(dir, "package.json");
  try {
    const raw = fs.readFileSync(pkgPath, "utf-8");
    const pkg = JSON.parse(raw);
    if (pkg && typeof pkg === "object" && "portless" in pkg) {
      const config = normalizePortlessValue(pkg.portless);
      if (config === null) return null;
      const location = `${pkgPath} "portless"`;
      validateConfig(config, location);
      return { config: config as PortlessConfig, configDir: dir, source: "package.json", location };
    }
  } catch (err) {
    if (isErrnoException(err) && err.code === "ENOENT") return null;
    if (err instanceof SyntaxError) return null;
    throw err;
  }
  return null;
}

export function mergeWorktreeConfig(
  ...configs: (WorktreeConfig | undefined)[]
): WorktreeConfig | undefined {
  const merged: WorktreeConfig = Object.assign({}, ...configs);
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * Resolve the effective AppConfig for a specific package directory.
 * If the config has an `apps` map, match the package dir by walking
 * the relative path upward. Otherwise return the top-level fields.
 */
export function resolveAppConfig(
  config: PortlessConfig,
  configDir: string,
  packageDir: string
): AppConfig {
  if (config.apps) {
    const rel = normalizePath(path.relative(configDir, packageDir));
    if (rel && !rel.startsWith("..")) {
      let candidate = rel;
      while (candidate) {
        if (config.apps[candidate]) {
          const app = config.apps[candidate];
          const worktree = mergeWorktreeConfig(config.worktree, app.worktree);
          const inheritedStrategy =
            app.appPort === undefined && app.appPortStrategy === undefined
              ? config.appPortStrategy
              : undefined;
          const inheritedRange = app.appPortRange === undefined ? config.appPortRange : undefined;
          return {
            ...app,
            ...(worktree ? { worktree } : {}),
            ...(inheritedStrategy !== undefined ? { appPortStrategy: inheritedStrategy } : {}),
            ...(inheritedRange !== undefined ? { appPortRange: inheritedRange } : {}),
          };
        }
        const parent = path.dirname(candidate);
        if (parent === "." || parent === candidate) break;
        candidate = normalizePath(parent);
      }
    }
    const worktree = mergeWorktreeConfig(config.worktree);
    const strategy = config.appPortStrategy;
    const range = config.appPortRange;
    return {
      ...(worktree ? { worktree } : {}),
      ...(strategy !== undefined ? { appPortStrategy: strategy } : {}),
      ...(range !== undefined ? { appPortRange: range } : {}),
    };
  }
  return {
    name: config.name,
    script: config.script,
    appPort: config.appPort,
    appPortStrategy: config.appPortStrategy,
    appPortRange: config.appPortRange,
    proxy: config.proxy,
    portVar: config.portVar,
    hostVar: config.hostVar,
    worktree: config.worktree,
  };
}

/** Port, strategy, and range an app should use after environment overrides are applied. */
export interface AppPortAllocation {
  port?: number;
  strategy: AppPortStrategy;
  range: readonly [number, number];
}

const APP_PORT_STRATEGY_SET = new Set<string>(APP_PORT_STRATEGIES);

function parseValidPort(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const port = Number(trimmed);
  return port >= 1 && port <= 65535 ? port : null;
}

/**
 * Resolve the port, strategy, and range for an app, with PORTLESS_APP_PORT,
 * PORTLESS_APP_PORT_STRATEGY, and PORTLESS_APP_PORT_RANGE overriding config.
 * A fixed port wins over any strategy.
 */
export function resolveAppAllocation(
  config?: Pick<AppConfig, "appPort" | "appPortStrategy" | "appPortRange"> | null,
  env: NodeJS.ProcessEnv = process.env
): AppPortAllocation {
  let envPort: number | undefined;
  const rawPort = env.PORTLESS_APP_PORT;
  if (typeof rawPort === "string" && rawPort.length > 0) {
    const parsed = parseValidPort(rawPort);
    if (parsed === null) {
      throw new Error(`Invalid PORTLESS_APP_PORT="${rawPort}". Must be 1-65535.`);
    }
    envPort = parsed;
  }

  let envStrategy: AppPortStrategy | undefined;
  const rawStrategy = env.PORTLESS_APP_PORT_STRATEGY;
  if (typeof rawStrategy === "string" && rawStrategy.length > 0) {
    const normalized = rawStrategy.trim().toLowerCase();
    if (!APP_PORT_STRATEGY_SET.has(normalized)) {
      throw new Error(
        `Invalid PORTLESS_APP_PORT_STRATEGY="${rawStrategy}". Must be one of: random, stable, sequential.`
      );
    }
    envStrategy = normalized as AppPortStrategy;
  }

  let envRange: [number, number] | undefined;
  const rawRange = env.PORTLESS_APP_PORT_RANGE;
  if (typeof rawRange === "string" && rawRange.length > 0) {
    const match = rawRange.trim().match(/^(\d+)\s*-\s*(\d+)$/);
    const min = match ? parseValidPort(match[1]) : null;
    const max = match ? parseValidPort(match[2]) : null;
    if (min === null || max === null || min > max) {
      throw new Error(
        `Invalid PORTLESS_APP_PORT_RANGE="${rawRange}". Must be min-max with ports between 1 and 65535, e.g. 4200-4999.`
      );
    }
    envRange = [min, max];
  }

  const range = envRange ?? config?.appPortRange ?? DEFAULT_APP_PORT_RANGE;
  const allocation: AppPortAllocation = {
    strategy: envStrategy ?? config?.appPortStrategy ?? "random",
    range: [range[0], range[1]],
  };
  const port = envPort ?? config?.appPort;
  if (port !== undefined) allocation.port = port;
  return allocation;
}

/**
 * Read a named script from the package.json in `packageDir` and split
 * it into an args array. Returns null if the script doesn't exist.
 */
export function resolveScript(scriptName: string, packageDir: string): string[] | null {
  const pkgPath = path.join(packageDir, "package.json");
  try {
    const raw = fs.readFileSync(pkgPath, "utf-8");
    const pkg = JSON.parse(raw);
    const scriptValue = pkg?.scripts?.[scriptName];
    if (typeof scriptValue !== "string" || !scriptValue.trim()) {
      return null;
    }
    return splitCommand(scriptValue);
  } catch {
    return null;
  }
}

/**
 * Return the raw (untokenized) script string for `scriptName`, or null when it
 * is missing or empty. Unlike resolveScript, this preserves whitespace and
 * command separators (newlines, operators) that splitCommand discards, so
 * callers can detect compound scripts the tokenizer would flatten.
 */
export function resolveScriptRaw(scriptName: string, packageDir: string): string | null {
  const pkgPath = path.join(packageDir, "package.json");
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
    const scriptValue = pkg?.scripts?.[scriptName];
    return typeof scriptValue === "string" && scriptValue.trim() ? scriptValue : null;
  } catch {
    return null;
  }
}

/**
 * Check if a package.json in `dir` has a specific script defined.
 */
export function hasScript(scriptName: string, dir: string): boolean {
  const pkgPath = path.join(dir, "package.json");
  try {
    const raw = fs.readFileSync(pkgPath, "utf-8");
    const pkg = JSON.parse(raw);
    return typeof pkg?.scripts?.[scriptName] === "string";
  } catch {
    return false;
  }
}

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

const LOCK_FILES: [string, PackageManager][] = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lockb", "bun"],
  ["bun.lock", "bun"],
  ["package-lock.json", "npm"],
];

/**
 * Detect the package manager for a project by walking up from `cwd`.
 * Checks `packageManager` field in package.json first, then lock files.
 * Defaults to `npm` if nothing is found.
 */
export function detectPackageManager(cwd: string): PackageManager {
  let dir = cwd;
  for (;;) {
    const pkgPath = path.join(dir, "package.json");
    try {
      const raw = fs.readFileSync(pkgPath, "utf-8");
      const pkg = JSON.parse(raw);
      if (typeof pkg.packageManager === "string") {
        const name = pkg.packageManager.split("@")[0] as string;
        if (name === "pnpm" || name === "yarn" || name === "bun" || name === "npm") {
          return name;
        }
      }
    } catch {
      // no package.json here
    }

    for (const [file, pm] of LOCK_FILES) {
      try {
        fs.accessSync(path.join(dir, file), fs.constants.F_OK);
        return pm;
      } catch {
        // not found
      }
    }

    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return "npm";
}

function readPackageManager(dir: string): string | undefined {
  try {
    const raw = fs.readFileSync(path.join(dir, "package.json"), "utf-8");
    const value = JSON.parse(raw)?.packageManager;
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

function readTextFile(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch {
    return null;
  }
}

/** Return whether a Yarn project uses Yarn Classic, from its packageManager field, lockfile, or Berry config. */
export function isYarnClassic(packageDir: string): boolean {
  let dir = packageDir;
  for (;;) {
    const manager = readPackageManager(dir);
    if (manager?.startsWith("yarn@")) {
      return manager.slice("yarn@".length).startsWith("1.");
    }
    const lock = readTextFile(path.join(dir, "yarn.lock"));
    if (lock?.includes("# yarn lockfile v1")) return true;
    if (lock?.includes("__metadata:")) return false;
    if (fs.existsSync(path.join(dir, ".yarnrc.yml"))) return false;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return true;
}

/**
 * Build the package-manager command that runs a script with extra arguments.
 * npm needs a `--` separator. bun and Yarn Classic consume a leading `--`, so
 * they get an extra one when the arguments start with `--`.
 */
export function scriptRunCommand(
  pm: PackageManager,
  scriptName: string,
  packageDir: string,
  extraArgs: readonly string[] = []
): string[] {
  if (extraArgs.length === 0) return [pm, "run", scriptName];
  const consumesLeadingSeparator = pm === "bun" || (pm === "yarn" && isYarnClassic(packageDir));
  const separator =
    pm === "npm" || (consumesLeadingSeparator && extraArgs[0] === "--") ? ["--"] : [];
  return [pm, "run", scriptName, ...separator, ...extraArgs];
}

/** Build the package-manager command that runs an executable, keeping Yarn's arguments after its own separator. */
export function packageManagerExec(pm: PackageManager, commandArgs: readonly string[]): string[] {
  if (pm === "npm") return ["npx", ...commandArgs];
  if (pm === "bun") return ["bunx", ...commandArgs];
  if (pm === "yarn") return ["yarn", "exec", "--", ...commandArgs];
  return [pm, "exec", ...commandArgs];
}

/**
 * Resolve a named script to a package-manager-delegated command.
 * Returns e.g. `["pnpm", "run", "dev"]` instead of parsing the script contents,
 * with any extra arguments appended for the script.
 * Returns null if the script doesn't exist.
 */
export function resolveScriptCommand(
  scriptName: string,
  packageDir: string,
  extraArgs: readonly string[] = []
): string[] | null {
  if (!hasScript(scriptName, packageDir)) return null;
  return scriptRunCommand(detectPackageManager(packageDir), scriptName, packageDir, extraArgs);
}

/** Split a command string on whitespace, respecting quotes and backslash escapes. */
export function splitCommand(command: string): string[] {
  const args: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (const ch of command) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (/\s/.test(ch) && !inSingle && !inDouble) {
      if (current) {
        args.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) args.push(current);
  return args;
}

/**
 * Commands that are build tools / watchers and never start an HTTP server.
 * Used to auto-detect packages that should run without a proxy route.
 */
const BUILD_ONLY_COMMANDS = new Set([
  "tsup",
  "tsc",
  "esbuild",
  "rollup",
  "babel",
  "swc",
  "unbuild",
  "pkgroll",
  "ncc",
  "microbundle",
]);

/**
 * Returns true if the command looks like it starts an HTTP server
 * (and should be proxied), false if it's a known build-only tool.
 *
 * Uses a denylist: unknown commands are assumed to be servers. This is
 * intentionally permissive so we proxy by default rather than silently
 * skipping a real server. Use `proxy: false` in config to override.
 */
export function isServerCommand(args: string[]): boolean {
  if (args.length === 0) return false;
  const bin = path.basename(args[0]);
  return !BUILD_ONLY_COMMANDS.has(bin);
}

/** Normalize path separators to forward slashes for cross-platform matching. */
function normalizePath(p: string): string {
  return p.replace(/\\/g, "/");
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

/** Keys of `ProxySettings`, in the order they are reported. */
export const PROXY_SETTING_KEYS = [
  "https",
  "port",
  "tld",
  "wildcard",
  "syncHosts",
  "unprivileged",
] as const satisfies readonly (keyof ProxySettings)[];

const APP_KEYS = [
  "name",
  "script",
  "appPort",
  "appPortStrategy",
  "appPortRange",
  "proxy",
  "portVar",
  "hostVar",
  "worktree",
] as const;
const KNOWN_APP_KEYS = new Set<string>(APP_KEYS);
const KNOWN_TOP_KEYS = new Set<string>([...APP_KEYS, "apps", "turbo", ...PROXY_SETTING_KEYS]);
const KNOWN_WORKTREE_KEYS = new Set(["prefix", "hostnameTemplate", "flat", "base"]);

function validateConfig(config: unknown, configPath: string): asserts config is PortlessConfig {
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new ConfigValidationError(`${configPath} must be a JSON object.`);
  }

  const obj = config as Record<string, unknown>;

  if (obj.name !== undefined) {
    if (typeof obj.name !== "string" || !obj.name.trim()) {
      throw new ConfigValidationError(`"name" in ${configPath} must be a non-empty string.`);
    }
  }

  if (obj.script !== undefined) {
    if (typeof obj.script !== "string" || !obj.script.trim()) {
      throw new ConfigValidationError(`"script" in ${configPath} must be a non-empty string.`);
    }
  }

  if (obj.appPort !== undefined) {
    if (
      typeof obj.appPort !== "number" ||
      !Number.isInteger(obj.appPort) ||
      obj.appPort < 1 ||
      obj.appPort > 65535
    ) {
      throw new ConfigValidationError(
        `"appPort" in ${configPath} must be an integer between 1 and 65535.`
      );
    }
  }

  if (obj.proxy !== undefined) {
    if (typeof obj.proxy !== "boolean") {
      throw new ConfigValidationError(`"proxy" in ${configPath} must be a boolean.`);
    }
  }

  if (obj.turbo !== undefined) {
    if (typeof obj.turbo !== "boolean") {
      throw new ConfigValidationError(`"turbo" in ${configPath} must be a boolean.`);
    }
  }

  validateEnvVarFields(obj, undefined, configPath);
  validateAppPortKeys(obj, "", configPath);

  if (obj.worktree !== undefined) validateWorktreeConfig(obj.worktree, "worktree", configPath);

  validateProxySettings(obj, configPath);

  if (obj.apps !== undefined) {
    if (typeof obj.apps !== "object" || obj.apps === null || Array.isArray(obj.apps)) {
      throw new ConfigValidationError(`"apps" in ${configPath} must be an object.`);
    }
    for (const [key, value] of Object.entries(obj.apps as Record<string, unknown>)) {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new ConfigValidationError(`"apps.${key}" in ${configPath} must be an object.`);
      }
      validateAppConfig(value as Record<string, unknown>, `apps.${key}`, configPath);
    }
  }

  warnUnknownKeys(obj, KNOWN_TOP_KEYS, configPath);
}

function validateAppConfig(obj: Record<string, unknown>, prefix: string, configPath: string): void {
  if (obj.name !== undefined) {
    if (typeof obj.name !== "string" || !obj.name.trim()) {
      throw new ConfigValidationError(
        `"${prefix}.name" in ${configPath} must be a non-empty string.`
      );
    }
  }
  if (obj.script !== undefined) {
    if (typeof obj.script !== "string" || !obj.script.trim()) {
      throw new ConfigValidationError(
        `"${prefix}.script" in ${configPath} must be a non-empty string.`
      );
    }
  }
  if (obj.appPort !== undefined) {
    if (
      typeof obj.appPort !== "number" ||
      !Number.isInteger(obj.appPort) ||
      obj.appPort < 1 ||
      obj.appPort > 65535
    ) {
      throw new ConfigValidationError(
        `"${prefix}.appPort" in ${configPath} must be an integer between 1 and 65535.`
      );
    }
  }
  if (obj.proxy !== undefined) {
    if (typeof obj.proxy !== "boolean") {
      throw new ConfigValidationError(`"${prefix}.proxy" in ${configPath} must be a boolean.`);
    }
  }

  validateEnvVarFields(obj, prefix, configPath);
  validateAppPortKeys(obj, `${prefix}.`, configPath);

  if (obj.worktree !== undefined) {
    validateWorktreeConfig(obj.worktree, `${prefix}.worktree`, configPath);
  }

  warnUnknownKeys(obj, KNOWN_APP_KEYS, configPath, prefix);
}

/**
 * Validate the app port strategy and range fields, and reject a fixed
 * `appPort` combined with `appPortStrategy`.
 */
function validateAppPortKeys(
  obj: Record<string, unknown>,
  prefix: string,
  configPath: string
): void {
  const label = (key: string) => `${prefix}${key}`;

  if (obj.appPortStrategy !== undefined) {
    if (
      typeof obj.appPortStrategy !== "string" ||
      !APP_PORT_STRATEGY_SET.has(obj.appPortStrategy)
    ) {
      throw new ConfigValidationError(
        `"${label("appPortStrategy")}" in ${configPath} must be one of: "random", "stable", "sequential".`
      );
    }
  }

  if (obj.appPortStrategy !== undefined && obj.appPort !== undefined) {
    throw new ConfigValidationError(
      `"${label("appPort")}" fixes the port, so "${label("appPortStrategy")}" has nothing to decide; set one of them in ${configPath}.`
    );
  }

  if (obj.appPortRange !== undefined) {
    const range = obj.appPortRange;
    const isPort = (value: unknown): boolean =>
      typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
    if (!Array.isArray(range) || range.length !== 2 || !range.every(isPort)) {
      throw new ConfigValidationError(
        `"${label("appPortRange")}" in ${configPath} must be [min, max] with integers between 1 and 65535.`
      );
    }
    if (range[0] > range[1]) {
      throw new ConfigValidationError(
        `"${label("appPortRange")}" in ${configPath} must have min <= max.`
      );
    }
  }
}

function validateEnvVarFields(
  obj: Record<string, unknown>,
  prefix: string | undefined,
  configPath: string
): void {
  const label = (key: string) => (prefix ? `${prefix}.${key}` : key);
  for (const key of ["portVar", "hostVar"] as const) {
    const value = obj[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !isValidEnvVarName(value)) {
      throw new ConfigValidationError(
        `"${label(key)}" in ${configPath} must be a valid environment variable name.`
      );
    }
    if (isReservedEnvVarName(value)) {
      throw new ConfigValidationError(
        `"${label(key)}" in ${configPath} must not be a reserved environment variable name ("${value}").`
      );
    }
  }
  if (obj.portVar !== undefined && obj.portVar === obj.hostVar) {
    throw new ConfigValidationError(
      `"${label("portVar")}" and "${label("hostVar")}" in ${configPath} must not use the same name.`
    );
  }
}

function validateWorktreeConfig(value: unknown, prefix: string, configPath: string): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigValidationError(`"${prefix}" in ${configPath} must be an object.`);
  }
  const obj = value as Record<string, unknown>;

  if (
    obj.prefix !== undefined &&
    !WORKTREE_PREFIX_STYLES.includes(obj.prefix as WorktreePrefixStyle)
  ) {
    throw new ConfigValidationError(
      `"${prefix}.prefix" in ${configPath} must be "last-segment", "branch", or "directory".`
    );
  }

  if (
    obj.hostnameTemplate !== undefined &&
    (typeof obj.hostnameTemplate !== "string" || !obj.hostnameTemplate.includes("{worktree}"))
  ) {
    throw new ConfigValidationError(
      `"${prefix}.hostnameTemplate" in ${configPath} must be a string containing {worktree}.`
    );
  }

  if (typeof obj.hostnameTemplate === "string") {
    const labels = obj.hostnameTemplate
      .replaceAll("{worktree}", "worktree")
      .replaceAll("{name}", "name")
      .split(".");
    if (!labels.every((label) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/i.test(label))) {
      throw new ConfigValidationError(
        `"${prefix}.hostnameTemplate" in ${configPath} must render to valid hostname labels: "${obj.hostnameTemplate}".`
      );
    }
  }

  if (obj.flat !== undefined && typeof obj.flat !== "boolean") {
    throw new ConfigValidationError(`"${prefix}.flat" in ${configPath} must be a boolean.`);
  }

  if (
    obj.base !== undefined &&
    (typeof obj.base !== "string" ||
      obj.base.length > 253 ||
      !obj.base
        .split(".")
        .every((label) => label.length <= 63 && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/i.test(label)))
  ) {
    throw new ConfigValidationError(
      `"${prefix}.base" in ${configPath} must be a DNS hostname suffix.`
    );
  }

  warnUnknownKeys(obj, KNOWN_WORKTREE_KEYS, configPath, prefix);
}

/**
 * Type-check the proxy settings and reject the one combination that can
 * never work: writing the hosts file needs root, which unprivileged mode
 * never has. TLD grammar is checked where the value is applied, with the
 * same validator the `--tld` flag uses.
 */
function validateProxySettings(obj: Record<string, unknown>, configPath: string): void {
  for (const key of ["https", "wildcard", "syncHosts", "unprivileged"] as const) {
    if (obj[key] !== undefined && typeof obj[key] !== "boolean") {
      throw new ConfigValidationError(`"${key}" in ${configPath} must be a boolean.`);
    }
  }

  if (obj.port !== undefined) {
    if (
      typeof obj.port !== "number" ||
      !Number.isInteger(obj.port) ||
      obj.port < 1 ||
      obj.port > 65535
    ) {
      throw new ConfigValidationError(
        `"port" in ${configPath} must be an integer between 1 and 65535.`
      );
    }
  }

  if (obj.tld !== undefined) {
    const tlds = Array.isArray(obj.tld) ? obj.tld : [obj.tld];
    const valid =
      tlds.length > 0 && tlds.every((tld) => typeof tld === "string" && tld.trim().length > 0);
    if (!valid) {
      throw new ConfigValidationError(
        `"tld" in ${configPath} must be a non-empty string or an array of them.`
      );
    }
  }

  if (obj.unprivileged === true && obj.syncHosts === true) {
    throw new ConfigValidationError(
      `"syncHosts": true cannot be combined with "unprivileged": true in ${configPath}: writing the hosts file needs root, which unprivileged mode never asks for.`
    );
  }
}

function warnUnknownKeys(
  obj: Record<string, unknown>,
  known: Set<string>,
  configPath: string,
  prefix?: string
): void {
  for (const key of Object.keys(obj)) {
    if (!known.has(key)) {
      const label = prefix ? `"${prefix}.${key}"` : `"${key}"`;
      console.warn(
        `Warning: Unknown key ${label} in ${configPath}. Known keys: ${[...known].join(", ")}`
      );
    }
  }
}
