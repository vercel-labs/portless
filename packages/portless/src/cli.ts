#!/usr/bin/env node

declare const __VERSION__: string;

import colors, { colorFor } from "./colors.js";
import {
  ChildEnvError,
  childEnv,
  formatShellExports,
  formatViteAllowedHosts,
  isReservedEnvVarName,
  isValidEnvVarName,
  resolveEnvVarNaming,
  type EnvVarNaming,
  type EnvVarOverrides,
  type PeerApp,
} from "./child-env.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isIP } from "node:net";
import { createSecureContext } from "node:tls";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import {
  type ComposeContainers,
  type ComposeModel,
  allocatePorts,
  buildUpArgs,
  composeGlobalError,
  explicitProject,
  isDetachedUp,
  isGlobalFlagSet,
  parseContainers,
  planCompose,
  projectLabel,
  readsComposeFromStdin,
  routePort,
  splitComposeArgs,
  staleAliases,
} from "./compose.js";
import {
  CertIssuer,
  caNameConstraints,
  ensureCerts,
  ensureTrust,
  hasRemainingCATrust,
  inspectTrust,
  replaceCA,
  untrustCA,
} from "./certs.js";
import { getPlatformCapabilities, SUPPORTED_PLATFORMS } from "./capabilities.js";
import { createHttpRedirectServer, createProxyServer } from "./proxy.js";
import {
  describeMdnsDiscovery,
  getLocalNetworkIp,
  getMdnsDaemonProblem,
  isMdnsSupported,
  reconcileMdns,
  serveDeviceTrust,
  startLanIpMonitor,
} from "./lan.js";
import {
  generateHostsSyncToken,
  removeHostsSyncToken,
  writeHostsSyncToken,
} from "./hosts-sync-auth.js";
import {
  ensureStateDir,
  explainUnsafeStateDir,
  isCleanableStateDir,
  formatUptime,
  formatUrl,
  isErrnoException,
  isProcessAlive as isPidAlive,
  parseHostnames,
  parseLoopbackAddress,
  parsePort,
  stripTld,
} from "./utils.js";
import {
  checkHostResolution,
  getManagedHostnames,
  syncHostsFile,
  cleanHostsFile,
  shouldAutoSyncHosts,
  type HostsResult,
} from "./hosts.js";
import {
  FILE_MODE,
  RouteConflictError,
  RouteStore,
  classifyRoute,
  lazyRouteState,
  type LazyRouteState,
  isPortFree,
  isValidUpstream,
  type RouteMapping,
} from "./routes.js";
import type { RouteInfo } from "./types.js";
import {
  createLazyStarter,
  holdLazyPort,
  watchLazyBoot,
  type LazyPortHold,
  type LazyStarter,
} from "./lazy.js";
import {
  describeTailscaleShare,
  ensureTailscaleReady,
  inferServiceName,
  normalizeServiceName,
  share,
  tailscaleShareFromRoute,
  unshare,
  type TailscaleReady,
  type TailscaleShareRecord,
  type TailscaleShareRequest,
} from "./tailscale.js";
import {
  PROCESS_TUNNELS,
  PROCESS_TUNNEL_ENV_VARS,
  PROCESS_TUNNEL_FLAG_SPEC,
  applyProcessTunnelFlag,
  ensureTunnelAvailable,
  formatProcessTunnelBinaries,
  formatProcessTunnelHelpLines,
  formatTunnelHint,
  resolveRequestedTunnels,
  stopTunnelPid,
  stopTunnelProcess,
  type ProcessTunnelId,
  type ProcessTunnelSpec,
  type ResolvedTunnelRequest,
  type StartedTunnel,
} from "./tunnel.js";
import {
  inferProjectName,
  resolveWorktreeIdentity,
  resolveWorktreeNaming,
  routeOriginFromIdentity,
  composeHostname,
  sanitizeForHostname,
  type RouteOrigin,
  type WorktreeIdentity,
  type WorktreeNaming,
} from "./auto.js";
import {
  buildProxyStartConfig,
  canBindProxyPort,
  FALLBACK_PROXY_PORT,
  INTERNAL_LAN_IP_ENV,
  INTERNAL_LAN_IP_FLAG,
  PRIVILEGED_PORT_THRESHOLD,
  WAIT_FOR_PROXY_INTERVAL_MS,
  WAIT_FOR_PROXY_MAX_ATTEMPTS,
  discoverState,
  findPidOnPort,
  findPidsOnPort,
  findSelfDaemonizedListener,
  stopProcessGroup,
  type ProcessGroupStop,
  getProcessGroupId,
  getProcessStartTime,
  inspectProcessCommand,
  getDefaultPort,
  getDefaultTlds,
  inspectProxy,
  toProxyStatus,
  canBindWithoutRoot,
  collectPortlessEnvArgs,
  getRiskyTldReason,
  isHttpsEnvDisabled,
  isPortListening,
  portListenerOwner,
  isLanEnvEnabled,
  isProxyRunning,
  isWindows,
  deleteEnvVar,
  killTree,
  listProcessGroupMembers,
  listenOnProxyInterface,
  checkAppHostBindable,
  prompt,
  proxySupportsRouteBindHost,
  resolveStateDir,
  spawnChild,
  spawnCommand,
  type CommandRun,
  SIGNAL_CODES,
  proxySupportsLazyRoutes,
  reportHostsSync,
  syncHostsWithWarning,
  waitForProxy,
  type HostsSyncTrigger,
  type ProxyInspection,
} from "./cli-utils.js";
import {
  DEFAULT_APP_HOST,
  bindHostFor,
  prepareCommandForPort,
  resolveCommandRuntime,
  resolveFrameworkBasename,
  resolveScriptArgForwarding,
  resolveTurboRootForwarding,
  scriptUsesPortless,
} from "./frameworks.js";
import {
  DEFAULT_HTTP_REDIRECT_PORT,
  DEFAULT_TLD,
  MAX_IDLE_EXIT_SECONDS,
  PID_FILE,
  ProxyState,
  START_FILE,
  hasRecoverableSession,
  matchedTld,
  normalizeTlds,
  parseIdleExitSeconds,
  parseTldList,
  type ProxySettings,
} from "./proxy-state.js";
import {
  LOOPBACK_BIND_TARGETS,
  getProxyBindTargets,
  isMdnsAnnouncedHostname,
  needsLoopbackPeerGuard,
  needsManagedCaTrust,
  parseProxyEnvRequest,
  resolveProxyMode,
  requestedTldsFromEnv,
  selectAppTlds,
  stickyDisableEnv,
  usesManagedCa,
  type ProxyStartRequest,
  type ResolvedProxyMode,
} from "./proxy-mode.js";
import {
  MAX_LEASES,
  acquireProxyLease,
  createIdleExitTracker,
  leaseTargetOf,
  type ProxyLeaseTarget,
} from "./idle-exit.js";
import { openTrustedStateDir, type TrustedStateDir, withEnsuredStateDir } from "./state-dir.js";
import {
  attemptCATrustRemovalForCleanup,
  collectStateDirsForCleanupWithFailures,
  removePortlessStateFiles,
  type CATrustRemovalResult,
} from "./clean-utils.js";
import {
  DEFAULT_APP_PORT_RANGE,
  loadConfig,
  loadEffectiveAppConfig,
  resolveAppAllocation,
  resolveAppConfig,
  resolveAppHost,
  resolveScriptCommand,
  scriptRunCommand,
  packageManagerExec,
  hasScript,
  isServerCommand,
  splitCommand,
  detectPackageManager,
  mergeWorktreeConfig,
  ConfigValidationError,
} from "./config.js";
import type { AppConfig, AppPortAllocation, LoadedConfig } from "./config.js";
import { findWorkspaceRoot, discoverWorkspacePackages } from "./workspace.js";
import type { WorkspacePackage } from "./workspace.js";
import { EnvPublication, buildNodeOptions, hasTurboConfig } from "./turbo.js";
import type { ManifestEntry } from "./turbo.js";
import {
  buildServiceUninstallSudoArgs,
  handleService,
  printServiceHelp,
  tryUninstallService,
} from "./service.js";
import { printMcpHelp, runMcp } from "./mcp.js";
import {
  COMMAND_NAMES,
  hasHelpFlag,
  isCommandName,
  suggestCommand,
  type CommandName,
} from "./commands.js";
import {
  COMPLETION_SHELLS,
  generateCompletionScript,
  isCompletionShell,
  type CompletionSpec,
} from "./completion.js";
import {
  parseCommandArgs,
  visitLeadingFlags,
  UsageError,
  type FlagKind,
  type ParsedArgs,
} from "./args.js";

const chalk = colors;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Display-friendly hosts file path. */
const HOSTS_DISPLAY = isWindows ? "hosts file" : "/etc/hosts";

function malformedHostsMessage(): string {
  return `Malformed portless block in ${HOSTS_DISPLAY} (missing or unmatched # portless-start / # portless-end markers). Remove the incomplete block manually.`;
}

/** Grace period (ms) for connections to drain before force-exiting the proxy. */
const EXIT_TIMEOUT_MS = 2000;

/** Timeout (ms) for the sudo spawn when auto-starting the proxy. */
const SUDO_SPAWN_TIMEOUT_MS = 30_000;

const PROXY_STOP_TIMEOUT_MS = 5000;
const PROXY_STOP_POLL_MS = 50;
const CLEAN_ELEVATED_STEPS_ENV = "PORTLESS_INTERNAL_CLEAN_STEPS";
const CLEAN_ELEVATED_DIRS_ENV = "PORTLESS_INTERNAL_CLEAN_DIRS";
const CLEAN_ELEVATED_PRESERVE_PROXY_ENV = "PORTLESS_INTERNAL_CLEAN_PRESERVE_PROXY";
const CLEAN_ELEVATED_PRESERVE_ROUTES_ENV = "PORTLESS_INTERNAL_CLEAN_PRESERVE_ROUTES";

/** Cleanup steps that may be retried with elevation. */
type CleanupStep = "ca" | "files" | "hosts";

const CLEANUP_STEP_ORDER: readonly CleanupStep[] = ["ca", "files", "hosts"];

function formatTldList(tlds: readonly string[]): string {
  return tlds.map((tld) => `.${tld}`).join(", ");
}

function tldsMismatch(
  desired: readonly string[],
  running: readonly string[],
  allowSubset: boolean
): boolean {
  if (allowSubset) return desired.some((tld) => !running.includes(tld));
  return desired.length !== running.length || desired.some((tld, index) => tld !== running[index]);
}

/**
 * Explain why the running proxy cannot serve `request`. Only settings the
 * caller asked for explicitly are compared, so a bare start never conflicts.
 */
function getProxyConfigMismatchMessages(
  desiredMode: ResolvedProxyMode,
  runningSettings: ProxySettings,
  request: ProxyStartRequest,
  options: { allowSubsetTlds?: boolean; checkIdleExit?: boolean } = {}
): string[] {
  const messages: string[] = [];
  const runningLanMode = runningSettings.lanIp !== null;

  if (request.lanMode !== undefined && desiredMode.lanMode !== runningLanMode) {
    messages.push(
      desiredMode.lanMode
        ? "requested LAN mode, but the running proxy is not using LAN mode"
        : "requested non-LAN mode, but the running proxy is using LAN mode"
    );
  }

  if (request.lanIp && desiredMode.lanIp !== runningSettings.lanIp) {
    messages.push(
      `requested LAN IP ${desiredMode.lanIp}, but the running proxy is using ${runningSettings.lanIp ?? "auto-detected LAN mode"}`
    );
  }

  const wantsTls = request.customCertPath !== undefined || request.customKeyPath !== undefined;
  if ((request.tls !== undefined || wantsTls) && desiredMode.tls !== runningSettings.tls) {
    messages.push(
      desiredMode.tls
        ? "requested HTTPS, but the running proxy is using HTTP"
        : "requested HTTP, but the running proxy is using HTTPS"
    );
  }

  if (
    request.unprivileged !== undefined &&
    desiredMode.unprivileged !== runningSettings.unprivileged
  ) {
    messages.push(
      desiredMode.unprivileged
        ? "requested unprivileged mode, but the running proxy was started with elevation"
        : "requested elevated mode, but the running proxy is unprivileged"
    );
  }

  if (request.bindAll !== undefined && desiredMode.bindAll !== runningSettings.bindAll) {
    messages.push(
      desiredMode.bindAll
        ? "requested bind-all mode, but the running proxy was not started with it"
        : "requested loopback-only binding, but the running proxy was started with bind-all mode"
    );
  }

  if (
    request.httpRedirect !== undefined &&
    desiredMode.httpRedirectPort !== runningSettings.httpRedirectPort
  ) {
    if (desiredMode.httpRedirectPort === null) {
      messages.push(
        `requested HTTP redirect disabled, but the running proxy redirects on port ${runningSettings.httpRedirectPort}`
      );
    } else if (runningSettings.httpRedirectPort === null) {
      messages.push(
        `requested HTTP redirect on port ${desiredMode.httpRedirectPort}, but the running proxy has HTTP redirect disabled`
      );
    } else {
      messages.push(
        `requested HTTP redirect on port ${desiredMode.httpRedirectPort}, but the running proxy redirects on port ${runningSettings.httpRedirectPort}`
      );
    }
  }

  if (
    request.tlds !== undefined &&
    tldsMismatch(desiredMode.tlds, runningSettings.tlds, options.allowSubsetTlds === true)
  ) {
    messages.push(
      `requested ${formatTldList(desiredMode.tlds)}, but the running proxy is using ${formatTldList(runningSettings.tlds)}`
    );
  }

  if (
    options.checkIdleExit &&
    (request.idleExit !== undefined || request.idleExitAfter !== undefined) &&
    desiredMode.idleExit !== runningSettings.idleExit
  ) {
    if (desiredMode.idleExit > 0 && runningSettings.idleExit === 0) {
      messages.push(
        `requested idle exit after ${desiredMode.idleExit}s, but the running proxy has idle exit disabled`
      );
    } else if (desiredMode.idleExit === 0 && runningSettings.idleExit > 0) {
      messages.push(
        `requested idle exit disabled, but the running proxy stops after ${runningSettings.idleExit}s idle`
      );
    } else {
      messages.push(
        `requested idle exit after ${desiredMode.idleExit}s, but the running proxy stops after ${runningSettings.idleExit}s idle`
      );
    }
  }

  return messages;
}

function printProxyConfigMismatch(
  runningPort: number,
  desiredMode: ResolvedProxyMode,
  messages: string[],
  persisted?: Pick<ProxySettings, "unprivileged" | "bindAll" | "idleExit">
): never {
  const needsSudo =
    desiredMode.elevation !== "never" && !isWindows && runningPort < PRIVILEGED_PORT_THRESHOLD;
  const portFlag = runningPort !== getDefaultPort(desiredMode.tls) ? ` -p ${runningPort}` : "";
  console.error(
    chalk.yellow(`Proxy is already running on port ${runningPort} with a different config.`)
  );
  for (const message of messages) {
    console.error(chalk.yellow(`- ${message}`));
  }
  console.error(chalk.blue("Stop it first, then restart with the desired settings:"));
  console.error(chalk.cyan(`  ${needsSudo ? "sudo " : ""}portless proxy stop${portFlag}`));
  console.error(chalk.cyan(`  ${formatProxyStartCommand(desiredMode, persisted)}`));
  process.exit(1);
}

/**
 * Whether starting the proxy needs sudo. The probe binds the same addresses the
 * proxy will bind, so a Linux `ip_unprivileged_port_start` sysctl or a wildcard
 * bind on macOS skips the prompt.
 */
async function proxyPortNeedsElevation(
  mode: Pick<ResolvedProxyMode, "port" | "bind" | "elevation">
): Promise<boolean> {
  if (
    mode.elevation === "never" ||
    isWindows ||
    mode.port >= PRIVILEGED_PORT_THRESHOLD ||
    (process.getuid?.() ?? -1) === 0
  ) {
    return false;
  }
  return !(await canBindProxyPort(mode.port, getProxyBindTargets(mode.bind)));
}

/** The `proxy start` flags that reproduce `mode`, plus any caller-specific overrides. */
function modeStartArgs(
  mode: ResolvedProxyMode,
  overrides: {
    foreground?: boolean;
    includePort?: boolean;
    proxyPort?: number;
    skipTrust?: boolean;
  } = {}
): string[] {
  return buildProxyStartConfig({
    useHttps: mode.tls,
    customCertPath: mode.customCertPath,
    customKeyPath: mode.customKeyPath,
    lanMode: mode.lanMode,
    lanIp: mode.lanIpExplicit ? mode.lanIp : null,
    lanIpExplicit: mode.lanIpExplicit,
    tld: mode.tld,
    tlds: mode.tlds,
    useWildcard: mode.useWildcard,
    unprivileged: mode.unprivileged,
    bindAll: mode.bindAll,
    httpRedirectPort: mode.httpRedirectPort,
    idleExit: mode.idleExit,
    ...overrides,
  }).args;
}

/** The command that starts the proxy exactly as `mode` decided, for copy and paste. */
function formatProxyStartCommand(
  mode: ResolvedProxyMode,
  persisted?: Pick<ProxySettings, "unprivileged" | "bindAll" | "idleExit">
): string {
  const needsSudo =
    mode.elevation !== "never" && !isWindows && mode.port < PRIVILEGED_PORT_THRESHOLD;
  const envOverrides = stickyDisableEnv(mode, persisted);
  const args = modeStartArgs(mode, {
    includePort: mode.port !== getDefaultPort(mode.tls),
    proxyPort: mode.port,
  });
  const baseCommand = `portless proxy start${args.length > 0 ? ` ${args.join(" ")}` : ""}`;
  if (envOverrides.length === 0) return `${needsSudo ? "sudo " : ""}${baseCommand}`;
  if (isWindows) {
    return `${envOverrides.map((entry) => `$env:${entry}`).join("; ")}; ${baseCommand}`;
  }
  return `${needsSudo ? "sudo env " : ""}${envOverrides.join(" ")} ${baseCommand}`;
}

/**
 * Stop without touching anything when another program or another state
 * directory's portless proxy owns the proxy port.
 */
function printPortOccupied(
  port: number,
  occupantPid: number | null,
  occupantIsPortless: boolean
): never {
  if (occupantIsPortless) {
    console.error(
      colors.red(
        `Error: Port ${port} is already in use by another portless proxy${occupantPid !== null ? ` (PID ${occupantPid})` : ""} from a different state directory.`
      )
    );
    console.error(colors.blue("Stop that proxy, or start this one on another port:"));
    console.error(colors.cyan(`  portless proxy start -p ${FALLBACK_PROXY_PORT}`));
  } else {
    console.error(
      colors.red(
        `Error: Port ${port} is already in use by another process${occupantPid !== null ? ` (PID ${occupantPid})` : ""}, not a portless proxy.`
      )
    );
    console.error(colors.blue("Stop that process, or start portless on another port:"));
    console.error(colors.cyan(`  portless proxy start -p ${FALLBACK_PROXY_PORT}`));
  }
  if (!occupantIsPortless || occupantPid === null) {
    console.error(colors.blue("Check what is using the port:"));
    console.error(
      colors.cyan(isWindows ? `  netstat -ano | findstr :${port}` : `  lsof -ti tcp:${port}`)
    );
  }
  process.exit(1);
}

/**
 * Return the path to the portless entry script. Guards against the
 * (unlikely) case where process.argv[1] is undefined.
 */
function getEntryScript(): string {
  const script = process.argv[1];
  if (!script) {
    throw new Error("Cannot determine portless entry script (process.argv[1] is undefined)");
  }
  return script;
}

/**
 * Check whether portless is installed as a project dependency by walking
 * up from cwd looking for node_modules/portless. Used to distinguish a
 * local `npx portless` (allowed) from a one-off download (blocked).
 */
function isLocallyInstalled(): boolean {
  let dir = process.cwd();
  for (;;) {
    if (fs.existsSync(path.join(dir, "node_modules", "portless", "package.json"))) {
      return true;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

/**
 * Re-run `portless proxy stop` under sudo. Returns true if sudo succeeded.
 */
function sudoStop(port: number): boolean {
  const stopArgs = [process.execPath, getEntryScript(), "proxy", "stop", "-p", String(port)];
  console.log(colors.yellow("Proxy is running as root. Elevating with sudo to stop it..."));
  const result = spawnSync("sudo", ["env", ...collectPortlessEnvArgs(), ...stopArgs], {
    stdio: "inherit",
    timeout: SUDO_SPAWN_TIMEOUT_MS,
  });
  return result.status === 0;
}

/** Re-run `portless hosts clean` under sudo and report whether it succeeded. */
function runHostsCleanWithSudo(): boolean {
  console.log(
    colors.yellow(`Writing to ${HOSTS_DISPLAY} requires elevated privileges. Requesting sudo...`)
  );
  const result = spawnSync(
    "sudo",
    ["env", ...collectPortlessEnvArgs(), process.execPath, getEntryScript(), "hosts", "clean"],
    { stdio: "inherit", timeout: SUDO_SPAWN_TIMEOUT_MS }
  );
  return result.status === 0;
}

function runServiceUninstallWithSudo(reason: string): boolean {
  console.log(colors.yellow(`${reason} Requesting sudo...`));
  const result = spawnSync("sudo", buildServiceUninstallSudoArgs(getEntryScript()), {
    stdio: "inherit",
    timeout: SUDO_SPAWN_TIMEOUT_MS,
  });
  return result.status === 0;
}

function isEnabledEnv(value: string | undefined): boolean {
  return value === "1" || value === "true";
}

function isDisabledEnv(value: string | undefined): boolean {
  const v = value?.trim().toLowerCase();
  return v === "0" || v === "false";
}

function formatProcessExitSuffix(code: number | null, signal: NodeJS.Signals | null): string {
  if (signal) return ` (signal ${signal})`;
  if (code !== null) return ` (exit ${code})`;
  return "";
}

interface WorktreeHostnameInput {
  baseName: string;
  naming: WorktreeNaming | null;
}

function buildHostnames(
  input: string | WorktreeHostnameInput,
  tlds: readonly string[],
  targetTlds?: readonly string[]
): string[] {
  const normalizedTlds = normalizeTlds(tlds);
  const name =
    typeof input === "string"
      ? input
      : composeHostname(stripTld(input.baseName, [...normalizedTlds, DEFAULT_TLD]), input.naming);
  return parseHostnames(name, normalizedTlds, targetTlds);
}

function buildAppHostnames(
  inputs: readonly WorktreeHostnameInput[],
  tlds: readonly string[],
  labels?: readonly string[]
): string[] {
  const owners = new Map<string, number>();
  const hostnames: string[] = [];
  for (const [index, input] of inputs.entries()) {
    for (const hostname of buildHostnames(input, tlds)) {
      const owner = owners.get(hostname);
      if (owner !== undefined && owner !== index) {
        throw new Error(
          `Names "${labels?.[owner] ?? inputs[owner]!.baseName}" and "${labels?.[index] ?? input.baseName}" both resolve to "${hostname}". Use distinct names; if using worktree.hostnameTemplate, include {name}.`
        );
      }
      if (owner === undefined) {
        owners.set(hostname, index);
        hostnames.push(hostname);
      }
    }
  }
  return hostnames;
}

/**
 * The TLD a route hostname was registered with: the longest of `tlds` the
 * hostname ends with, else its last label.
 */
function aliasRouteTld(hostname: string, tlds: readonly string[]): string {
  return matchedTld(hostname, tlds) ?? hostname.slice(hostname.lastIndexOf(".") + 1);
}

function formatUrls(hostnames: readonly string[], proxyPort: number, tls: boolean): string[] {
  return hostnames.map((hostname) => formatUrl(hostname, proxyPort, tls));
}

function formatBindEndpoint(host: string, port: number): string {
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

type AliasUpstream = NonNullable<RouteInfo["upstream"]>;

function parseAliasUpstream(value: string): AliasUpstream {
  const usage = 'Use "https", "https://<host>[:<port>]", or "http://<host>[:<port>]".';
  let upstream: AliasUpstream;
  if (value === "https") {
    upstream = { tls: true };
  } else {
    const match = /^(https?):\/\/(.+)$/.exec(value);
    if (!match || match[0] !== value) throw new Error(usage);
    upstream = { tls: match[1] === "https", host: match[2]! };
  }

  if (!isValidUpstream(upstream)) {
    throw new Error(`${usage} The authority must be a hostname or IP with an optional port.`);
  }
  return upstream;
}

function isUnavailableIpv6Bind(err: NodeJS.ErrnoException, host: string): boolean {
  return host.includes(":") && (err.code === "EAFNOSUPPORT" || err.code === "EADDRNOTAVAIL");
}

/**
 * Try to stop every recorded process group once, keyed by group id. Routes that
 * share a group share one outcome and contribute all of their recorded
 * identities, so a stale record cannot hide a valid one. Groups are stopped in
 * parallel so one surviving group does not delay the others.
 */
async function stopRecordedGroups(
  routes: RouteMapping[],
  signal: NodeJS.Signals
): Promise<Map<number, ProcessGroupStop>> {
  const groups = new Map<number, RouteMapping[]>();
  for (const route of routes) {
    if (route.childPgid === undefined) continue;
    const group = groups.get(route.childPgid);
    if (group) group.push(route);
    else groups.set(route.childPgid, [route]);
  }
  const stopped = await Promise.all(
    [...groups].map(async ([pgid, group]) => {
      const stop = await stopProcessGroup(
        pgid,
        group.map((route) => route.childStartTime),
        group.flatMap((route) =>
          route.orphanPid === undefined
            ? []
            : [{ pid: route.orphanPid, startTime: route.orphanStartTime }]
        ),
        signal,
        { port: group[0]!.port }
      );
      return [pgid, stop] as const;
    })
  );
  return new Map(stopped);
}

/**
 * Whether a stale record still has recovery work that startup cannot finish: a
 * Tailscale share is unregistered by prune or clean, so its record must stay.
 */
function keepsStaleRecordAfterRecovery(route: RouteMapping): boolean {
  return tailscaleShareFromRoute(route) !== undefined;
}

/**
 * Stop dev servers left running by portless sessions that died without
 * cleanup (SIGKILL, crash). Their routes are about to be dropped as stale, and
 * the stored process group is the only remaining link to the orphaned tree.
 * Shares stay while the group is still running, and a member that outlived
 * SIGTERM is recorded so `prune --force` can retry it. A record whose group is
 * verified gone and whose tunnels are all accounted for is removed, so later
 * runs do not signal the same tunnel PIDs again.
 */
async function stopOrphanedProcessGroups(store: RouteStore): Promise<void> {
  if (store.untrustedReason()) return;
  const orphaned = store.findStaleRoutes();
  const stops = await stopRecordedGroups(orphaned, "SIGTERM");
  for (const route of orphaned) {
    const pgid = route.childPgid;
    const stop = pgid === undefined ? undefined : stops.get(pgid);
    if (stop?.survivor) store.recordStaleOrphan(route, stop.survivor.pid, stop.survivor.startTime);
    if (stop !== undefined && stop.state !== "gone" && stop.state !== "stopped") {
      console.error(
        colors.yellow(
          stop.state === "survived"
            ? `Orphaned dev server (process group ${pgid}) did not exit. Run: portless prune --force`
            : `Orphaned process group ${pgid} could not be verified; nothing was stopped. Run: portless prune`
        )
      );
      continue;
    }
    if (stop?.state === "stopped") {
      console.error(
        colors.yellow(`Stopped orphaned dev server from a previous session (process group ${pgid})`)
      );
    }
    const inspected = inspectRecordedTunnels(route);
    for (const { spec, pid, tree } of inspected.matched) {
      stopTunnelPid(pid, { tree });
      console.error(
        colors.yellow(`Stopped orphaned ${spec.label} tunnel from a previous session (pid ${pid})`)
      );
    }
    for (const { spec, pid } of inspected.unverified) {
      console.error(
        colors.yellow(
          `Orphaned ${spec.label} tunnel (pid ${pid}) could not be verified; nothing was stopped. Run: portless prune`
        )
      );
    }
    if (inspected.unverified.length === 0 && !keepsStaleRecordAfterRecovery(route)) {
      store.removeStaleRoute(route.hostname, route.pid);
    }
  }
}

interface RecordedTunnelTarget {
  spec: ProcessTunnelSpec;
  pid: number;
  tree: boolean;
}

interface InspectedRecordedTunnels {
  matched: RecordedTunnelTarget[];
  unverified: RecordedTunnelTarget[];
}

/**
 * Inspect each tunnel PID on a route once, separating confirmed matches from
 * live PIDs whose command cannot be read.
 */
function inspectRecordedTunnels(route: RouteMapping): InspectedRecordedTunnels {
  const matched: RecordedTunnelTarget[] = [];
  const unverified: RecordedTunnelTarget[] = [];
  for (const spec of PROCESS_TUNNELS) {
    const pid = route.tunnels?.[spec.id]?.pid;
    if (!pid) continue;
    const verdict = inspectProcessCommand(pid, spec.binary);
    if (verdict === "match" || verdict === "match-tree") {
      matched.push({ spec, pid, tree: verdict === "match-tree" });
    } else if (verdict === "unreadable" && isPidAlive(pid)) {
      unverified.push({ spec, pid, tree: false });
    }
  }
  return { matched, unverified };
}

/** Print the install or auth hint that matches a tunnel error message. */
function printTunnelHint(t: ProcessTunnelSpec, message: string): void {
  const lines = formatTunnelHint(t, message);
  if (lines?.length) {
    console.error(colors.blue(lines[0]));
    for (const line of lines.slice(1)) console.error(colors.cyan(line));
  }
}

/**
 * Keep routes served when the command self-daemonized: its launcher exited
 * but a listener is still on the assigned port. The routes move to that
 * listener's pid, so the proxy keeps serving them and they drop on their own
 * once it exits. A listener that already held the port before the command
 * started is not the command's daemon, so its routes are left to cleanup.
 * Issue #411.
 */
async function transferRoutesToDaemon(
  store: RouteStore,
  hostnames: readonly string[],
  port: number,
  processGroupId: number | undefined,
  preexistingPid: number | null,
  exitedCleanly: boolean,
  bindHost?: string,
  ownsListener?: () => boolean
): Promise<void> {
  const listenerPid = await findSelfDaemonizedListener(
    port,
    processGroupId,
    EXIT_TIMEOUT_MS,
    exitedCleanly,
    bindHost
  );
  if (listenerPid === null || listenerPid === preexistingPid) return;
  if (ownsListener !== undefined && !ownsListener()) return;
  let transferred = false;
  for (const hostname of hostnames) {
    try {
      transferred = store.transferRoute(hostname, process.pid, listenerPid) || transferred;
    } catch {
      // Lock acquisition may fail during cleanup; the exit cleanup removes the route.
    }
  }
  if (!transferred) return;
  console.warn(
    colors.yellow(
      `Command exited but PID ${listenerPid} is still serving port ${port}. Keeping ${hostnames[0]} routed to it. Stop it with: kill ${listenerPid}`
    )
  );
}

/** PID already listening on a port before a command is spawned, if any. */
async function findPreexistingListener(port: number, host?: string): Promise<number | null> {
  return (await isPortListening(port, host)) ? findPidOnPort(port) : null;
}

/** Warn on this terminal if a route it registered will not resolve. Issue #364. */
function reportHostsSyncHere(
  hostnames: string[],
  port: number,
  tls: boolean,
  lanMode: boolean,
  trigger?: (port: number, tls: boolean) => Promise<HostsSyncTrigger>
): Promise<void> {
  return reportHostsSync(
    hostnames,
    port,
    tls,
    lanMode,
    (message) => console.warn(colors.yellow(message)),
    trigger
  );
}

// ---------------------------------------------------------------------------
// Proxy server lifecycle
// ---------------------------------------------------------------------------

async function startProxyServer(options: {
  store: RouteStore;
  mode: ResolvedProxyMode;
  tlsMode?: { cert: Buffer; key: Buffer } | "managed";
  lanIp: string | null;
  strict?: boolean;
}): Promise<void> {
  const { store, mode, tlsMode, lanIp, strict } = options;
  store.ensureDir();
  const state = new ProxyState(store.dir);

  const proxyPort = mode.port;
  const tld = mode.tld;
  const idleExitSeconds = mode.idleExit;
  const tlds = mode.tlds;
  const isTls = !!tlsMode;
  const customCert = tlsMode !== undefined && tlsMode !== "managed";
  const mdnsSupport = isMdnsSupported();
  let activeLanIp = mode.lanMode && lanIp && mdnsSupport.supported ? lanIp : null;
  const lanModeActive = activeLanIp !== null;

  const loopbackGuard = needsLoopbackPeerGuard(mode);
  const bindTargets = getProxyBindTargets(mode.bind);
  const primaryBindTarget = bindTargets[0]!;
  const lanIpPinned = !!process.env.PORTLESS_LAN_IP;
  let lanMonitor: ReturnType<typeof startLanIpMonitor> | null = null;
  if (lanIp && !mdnsSupport.supported) {
    const reason = mdnsSupport.reason ?? "mDNS publishing is not supported on this platform.";
    console.warn(chalk.yellow(`LAN mode disabled: ${reason}`));
    if (mdnsSupport.hint) {
      console.warn(chalk.yellow(mdnsSupport.hint));
    }
  }

  let cachedRoutes: RouteMapping[] = [];
  let routesMtimeMs = -1;
  let routesReloadWarningShown = false;
  let idleExitRoutesWarningShown = false;

  const idleExit =
    idleExitSeconds > 0
      ? createIdleExitTracker({
          graceMs: idleExitSeconds * 1000,
          hasLiveRoutes: () => {
            try {
              const live = store.loadRoutes().length > 0;
              idleExitRoutesWarningShown = false;
              return live;
            } catch (err) {
              if (!idleExitRoutesWarningShown) {
                idleExitRoutesWarningShown = true;
                const message = err instanceof Error ? err.message : String(err);
                console.warn(
                  colors.yellow(`Could not read routes for idle exit, staying up: ${message}`)
                );
              }
              return true;
            }
          },
          onIdle: () => {
            console.log(colors.yellow(`No apps for ${idleExitSeconds}s, stopping (idle exit)`));
            cleanup("idle");
          },
        })
      : null;
  const pinIdleExitForAliases = () =>
    idleExit?.setPinned(cachedRoutes.some((route) => route.pid === 0));

  const getRoutesMtimeMs = (): number => {
    try {
      return fs.statSync(store.getRoutesPath()).mtimeMs;
    } catch (err) {
      if (isErrnoException(err) && err.code === "ENOENT") return -1;
      throw err;
    }
  };

  // Writing the hosts file needs root, which unprivileged mode never has, so
  // it does not try; `proxy start` refuses an explicit PORTLESS_SYNC_HOSTS=1.
  const autoSyncHosts = !mode.unprivileged && shouldAutoSyncHosts(process.env.PORTLESS_SYNC_HOSTS);
  const hostsSyncToken = generateHostsSyncToken();

  const onMdnsError = (msg: string) => console.warn(chalk.yellow(msg));

  const syncMdns = () =>
    reconcileMdns(
      activeLanIp,
      cachedRoutes.filter((route) => isMdnsAnnouncedHostname(route.hostname, tlds)),
      proxyPort,
      onMdnsError
    );

  const updateLanIp = (nextIp: string | null, previousIp = activeLanIp) => {
    if (nextIp === activeLanIp) return;

    activeLanIp = nextIp;
    state.setLanIp(activeLanIp);

    if (previousIp && nextIp) {
      console.log(chalk.green(`LAN IP changed: ${previousIp} -> ${nextIp}`));
    } else if (previousIp && !nextIp) {
      console.warn(chalk.yellow("LAN mode temporarily unavailable: no active LAN IP"));
    } else if (!previousIp && nextIp) {
      console.log(chalk.green(`LAN mode restored: ${nextIp}`));
    }

    void syncMdns();
  };

  // Bounds proxy.log on repeated reloads. Not a user-facing channel: users are
  // warned by the CLI reading the resolver, so latching here silences nobody.
  let hostsSyncWarned = false;
  let malformedHostsWarned = false;
  const syncHostsAndLatch = (hostnames: string[]): boolean => {
    let ok = true;
    hostsSyncWarned = syncHostsWithWarning(
      hostnames,
      hostsSyncWarned,
      () => console.warn(colors.yellow(`Could not write ${HOSTS_DISPLAY} for route hostnames.`)),
      (names) => {
        const result = syncHostsFile(names);
        ok = result.action !== "failed";
        if (result.block === "malformed" && !malformedHostsWarned) {
          console.warn(colors.yellow(malformedHostsMessage()));
        }
        malformedHostsWarned = result.block === "malformed";
        return result;
      }
    );
    return ok;
  };

  const onHostsSyncRequest = (): "acted" | "disabled" => {
    reloadRoutes();
    return autoSyncHosts ? "acted" : "disabled";
  };

  const reloadRoutes = () => {
    try {
      const mtimeMs = getRoutesMtimeMs();
      cachedRoutes = store.loadTrustedRoutes();
      routesMtimeMs = mtimeMs;
      routesReloadWarningShown = false;
      pinIdleExitForAliases();
      if (autoSyncHosts) {
        syncHostsAndLatch(cachedRoutes.map((r) => r.hostname));
      }
      void syncMdns();
    } catch (err) {
      // Keep the last known routes, and say why once instead of on every reload.
      if (!routesReloadWarningShown) {
        routesReloadWarningShown = true;
        const message = err instanceof Error ? err.message : String(err);
        console.warn(colors.yellow(`Could not reload routes: ${message}`));
      }
    }
  };

  const stopWatchingRoutes = store.watch(reloadRoutes);
  reloadRoutes();

  const tlsOptions =
    tlsMode === "managed"
      ? new CertIssuer({
          stateDir: store.dir,
          tlds,
          getAllowedHostnames: () => {
            try {
              if (
                getRoutesMtimeMs() !== routesMtimeMs ||
                !cachedRoutes.every((route) => store.isRouteOwnerAlive(route))
              ) {
                reloadRoutes();
              }
              return cachedRoutes
                .filter((route) => store.isRouteOwnerAlive(route))
                .map((route) => route.hostname);
            } catch {
              reloadRoutes();
              return [];
            }
          },
          allowWildcards: strict === false,
          allowEphemeralUnregistered: !lanModeActive,
        }).tlsOptions
      : tlsMode;

  const createServer = () =>
    createProxyServer({
      // A route handed to a self-daemonized server outlives the file's last
      // change, so a dead owner triggers a reload instead of serving it.
      getRoutes: () => {
        if (!cachedRoutes.every((route) => store.isRouteOwnerAlive(route))) reloadRoutes();
        return cachedRoutes;
      },
      proxyPort,
      tld,
      tlds,
      strict,
      loopbackOnly: loopbackGuard,
      onError: (msg) => console.error(colors.red(msg)),
      onHostsSyncRequest,
      hostsSyncToken,
      tls: tlsOptions,
      ...(idleExit ? { onLeaseRequest: (lease) => idleExit.lease(lease) } : {}),
    });
  const server = createServer();
  const additionalServers = new Set<ReturnType<typeof createProxyServer>>();
  const redirectServers = new Set<ReturnType<typeof createHttpRedirectServer>>();

  const closeAuxiliaryServers = () => {
    for (const auxiliaryServer of [...additionalServers, ...redirectServers]) {
      try {
        auxiliaryServer.close();
      } catch {
        // The listener may have failed before it started; nothing to close.
      }
    }
  };

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(colors.red(`Port ${proxyPort} is already in use.`));
      console.error(colors.blue("Stop the existing proxy first:"));
      console.error(colors.cyan("  portless proxy stop"));
      console.error(colors.blue("Or check what is using the port:"));
      console.error(
        colors.cyan(
          isWindows ? `  netstat -ano | findstr :${proxyPort}` : `  lsof -ti tcp:${proxyPort}`
        )
      );
    } else if (err.code === "EACCES") {
      console.error(colors.red(`Permission denied for port ${proxyPort}.`));
      console.error(colors.blue("Use an unprivileged port (no sudo needed):"));
      console.error(colors.cyan("  portless proxy start -p 1355"));
    } else {
      console.error(colors.red(`Proxy error: ${err.message}`));
    }
    closeAuxiliaryServers();
    process.exit(1);
  });

  const proto = isTls ? "HTTPS/2" : "HTTP";
  const tldLabel = tlds.length > 1 || tld !== DEFAULT_TLD ? ` (TLDs: ${formatTldList(tlds)})` : "";
  const accessLabel = mode.unprivileged
    ? loopbackGuard
      ? " (unprivileged, wildcard bind, loopback peers only)"
      : mode.peers === "any"
        ? " (unprivileged, all interfaces)"
        : " (unprivileged)"
    : mode.bindAll && !lanModeActive
      ? " (all interfaces)"
      : "";
  const modeLabel = `${strict === false ? " (wildcard)" : ""}${accessLabel}`;

  for (const bindTarget of bindTargets.slice(1)) {
    const additionalServer = createServer();
    additionalServers.add(additionalServer);
    additionalServer.on("error", (err: NodeJS.ErrnoException) => {
      additionalServers.delete(additionalServer);
      if (!isUnavailableIpv6Bind(err, bindTarget.host)) {
        console.warn(
          colors.yellow(
            `Could not listen on ${formatBindEndpoint(bindTarget.host, proxyPort)}: ${err.message}`
          )
        );
      }
    });
    listenOnProxyInterface(additionalServer, proxyPort, bindTarget, () => {
      console.log(
        colors.green(
          `${proto} proxy listening on ${formatBindEndpoint(bindTarget.host, proxyPort)}${tldLabel}${modeLabel}`
        )
      );
    });
  }

  let statePublished = false;
  let pendingRedirectListeners = 0;
  let activeRedirectListeners = 0;

  if (isTls && mode.httpRedirectPort !== null) {
    const redirectPort = mode.httpRedirectPort;
    let redirectBindTargets = bindTargets;
    let redirectLoopbackGuard = loopbackGuard;
    if (
      mode.unprivileged &&
      mode.peers === "loopback" &&
      redirectPort < PRIVILEGED_PORT_THRESHOLD
    ) {
      const redirectCanLoopback = await canBindProxyPort(redirectPort, LOOPBACK_BIND_TARGETS);
      redirectBindTargets = getProxyBindTargets(redirectCanLoopback ? "loopback" : "wildcard");
      redirectLoopbackGuard = !redirectCanLoopback;
    }
    pendingRedirectListeners = redirectBindTargets.length;
    for (const bindTarget of redirectBindTargets) {
      const redirectServer = createHttpRedirectServer(proxyPort, redirectLoopbackGuard);
      redirectServers.add(redirectServer);
      let settled = false;
      const settle = (): boolean => {
        if (settled) return false;
        settled = true;
        pendingRedirectListeners -= 1;
        return true;
      };
      redirectServer.on("error", (err: NodeJS.ErrnoException) => {
        redirectServers.delete(redirectServer);
        settle();
        if (pendingRedirectListeners === 0 && activeRedirectListeners === 0 && statePublished) {
          state.setHttpRedirectPort(true, null);
        }
        if (
          redirectPort !== DEFAULT_HTTP_REDIRECT_PORT &&
          !isUnavailableIpv6Bind(err, bindTarget.host)
        ) {
          console.warn(
            colors.yellow(
              `Could not listen for HTTP-to-HTTPS redirect on ${formatBindEndpoint(bindTarget.host, redirectPort)}: ${err.message}`
            )
          );
        }
      });
      listenOnProxyInterface(redirectServer, redirectPort, bindTarget, () => {
        if (settle()) activeRedirectListeners += 1;
        if (statePublished) state.setHttpRedirectPort(true, redirectPort);
        console.log(
          colors.green(
            `HTTP-to-HTTPS redirect listening on ${formatBindEndpoint(bindTarget.host, redirectPort)}`
          )
        );
      });
    }
  }

  listenOnProxyInterface(server, proxyPort, primaryBindTarget, () => {
    if (!writeHostsSyncToken(store.dir, hostsSyncToken)) {
      console.warn(colors.yellow("Could not publish hosts sync authorization."));
    }
    // Save PID and port once the server is actually listening
    state.publishListener(process.pid, proxyPort, getProcessStartTime(process.pid));
    const redirectUnavailable =
      isTls &&
      mode.httpRedirectPort !== null &&
      pendingRedirectListeners === 0 &&
      activeRedirectListeners === 0;
    statePublished = true;
    state.publish({
      tls: isTls,
      customCert,
      customCertPath: mode.customCertPath,
      customKeyPath: mode.customKeyPath,
      unprivileged: mode.unprivileged,
      bindAll: mode.bindAll,
      bind: mode.bind,
      lanIp: activeLanIp,
      tlds,
      httpRedirectPort: redirectUnavailable ? null : mode.httpRedirectPort,
      idleExit: idleExitSeconds,
    });
    console.log(
      colors.green(
        `${proto} proxy listening on ${formatBindEndpoint(primaryBindTarget.host, proxyPort)}${tldLabel}${modeLabel}`
      )
    );
    if (idleExitSeconds > 0) {
      console.log(colors.gray(`Idle exit: stops ${idleExitSeconds}s after the last app exits`));
      pinIdleExitForAliases();
      idleExit?.start();
    }
    if (activeLanIp) {
      void syncMdns();
      console.log(chalk.green(`LAN mode: ${activeLanIp}`));
      console.log(describeMdnsDiscovery());
      if (isTls && !customCert) {
        console.log(chalk.yellow("For HTTPS on devices, run: portless trust --device"));
        console.log(chalk.gray(`  CA file: ${path.join(store.dir, "ca.pem")}`));
      }
      if (!lanIpPinned) {
        lanMonitor = startLanIpMonitor({
          initialIp: activeLanIp,
          onChange: (nextIp, previousIp) => updateLanIp(nextIp, previousIp),
          onError: (error) => {
            const message = error instanceof Error ? error.message : String(error);
            console.warn(chalk.yellow(`Failed to refresh LAN IP: ${message}`));
          },
        });
      }
    }
  });

  // Cleanup on exit
  let exiting = false;
  const cleanup = (reason: "stop" | "idle" = "stop") => {
    if (exiting) return;
    exiting = true;
    idleExit?.closeAll();
    stopWatchingRoutes();
    if (lanMonitor) lanMonitor.stop();
    const stopMdns = reconcileMdns(null, [], proxyPort);
    closeAuxiliaryServers();
    if (reason === "idle") {
      state.reset({ keepSettings: true });
    } else {
      state.clearPid();
      state.clearPort();
      state.reset();
    }
    removeHostsSyncToken(store.dir);
    const closeServer = new Promise<void>((resolve) => server.close(() => resolve()));
    if (autoSyncHosts) {
      const result = cleanHostsFile();
      if (result.block === "malformed") console.warn(colors.yellow(malformedHostsMessage()));
    }
    void Promise.all([stopMdns, closeServer]).finally(() => process.exit(0));
    // Force exit after a short timeout in case connections don't drain
    setTimeout(() => process.exit(0), EXIT_TIMEOUT_MS).unref();
  };

  process.on("SIGINT", () => cleanup("stop"));
  process.on("SIGTERM", () => cleanup("stop"));

  console.log(colors.cyan("\nProxy is running. Press Ctrl+C to stop.\n"));
  console.log(colors.gray(`Routes file: ${store.getRoutesPath()}`));
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function sudoStopOrHint(port: number): boolean {
  if (!isWindows) {
    if (!sudoStop(port)) {
      console.error(colors.red("Failed to stop proxy with sudo."));
      console.error(colors.blue("Try manually:"));
      console.error(colors.cyan(`  portless proxy stop -p ${port}`));
      return false;
    }
    return true;
  }
  console.error(colors.red("Permission denied. The proxy was started with elevated privileges."));
  console.error(colors.blue("Stop it with:"));
  console.error(colors.cyan("  Run portless proxy stop as Administrator"));
  return false;
}

/** The kernel's state letters for a live PID, or null when they cannot be read. */
function readProcessState(pid: number): string | null {
  try {
    if (process.platform === "linux") {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] || null;
    }
    if (process.platform === "darwin") {
      const state = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
        encoding: "utf-8",
        timeout: 2000,
      });
      return state.trim() || null;
    }
  } catch {
    return null;
  }
  return null;
}

/** Whether a live PID is still running rather than a zombie or dead entry. */
function isProcessRunning(pid: number): boolean {
  if (!isPidAlive(pid)) return false;
  const state = readProcessState(pid);
  return state === null ? isPidAlive(pid) : !/^[ZX]/.test(state);
}

/**
 * Whether a live PID is suspended by SIGSTOP or a debugger. Returns null when
 * the platform or a failed lookup cannot report the state.
 */
function isProcessSuspended(pid: number): boolean | null {
  const state = readProcessState(pid);
  return state === null ? null : /^[Tt]/.test(state);
}

type ProxyIdentity = "proxy" | "recycled" | "unknown";

/**
 * Decide whether a live PID is the recorded proxy, from its recorded start time
 * or, when none can be compared, from who holds the proxy port. Returns
 * "unknown" when neither proves it, and callers must then keep the state.
 */
async function identifyRecordedProxy(
  pid: number,
  proxyPort: number,
  recorded: string | null
): Promise<ProxyIdentity> {
  const live = getProcessStartTime(pid);
  if (recorded !== null && live !== null) return recorded === live ? "proxy" : "recycled";
  const holders = findPidsOnPort(proxyPort);
  if (holders.includes(pid)) return "proxy";
  if (holders.length > 0) return "recycled";
  if (!(await isPortListening(proxyPort)) && isProcessSuspended(pid) !== true) return "recycled";
  return "unknown";
}

/** Clear the port file and runtime markers once the proxy process is gone. */
async function clearProxyStateAfterStop(store: RouteStore, proxyPort: number): Promise<boolean> {
  const state = new ProxyState(store.dir);
  if (!state.removePortIfMatches(proxyPort)) {
    console.error(colors.red(`Port file changed to ${state.readRawPort()}; leaving it in place.`));
    return false;
  }
  if (await isProxyRunning(proxyPort)) {
    console.error(colors.red(`Proxy restarted on port ${proxyPort}; leaving its state in place.`));
    return false;
  }
  state.reset();
  return true;
}

/** Wait until the recorded PID exits and its listener closes. */
async function waitForProxyToClose(
  proxyPort: number,
  pid: number,
  timeoutMs: number
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!isProcessRunning(pid) && !(await isProxyRunning(proxyPort))) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, PROXY_STOP_POLL_MS));
  }
}

/** What the PID file and the proxy port say about the proxy to stop. */
type RecordedProxy =
  | { state: "stopped" | "corrupt" | "dead" | "forbidden" }
  | { state: "untrusted"; reason: string }
  | { state: "unrecorded"; pid: number | null }
  | { state: "running" | "recycled" | "mismatched"; pid: number }
  | { state: "unverified"; pid: number; identity: Exclude<ProxyIdentity, "recycled"> };

const RECORDED_STATE_MAX_BYTES = 64 * 1024;

/**
 * Decide what to do about the recorded proxy. A PID is signaled only when the
 * state directory is under the user's control and nothing shows the PID is a
 * different process from the one holding the proxy port.
 */
async function readRecordedProxy(store: RouteStore, proxyPort: number): Promise<RecordedProxy> {
  let pid: number | null = null;
  let recordedStartTime: string | null = null;

  const opened = openTrustedStateDir(store.dir);
  if (opened.status === "untrusted") return { state: "untrusted", reason: opened.error };
  if (opened.status === "ok") {
    const { handle } = opened;
    try {
      let pidBuf: Buffer | null;
      try {
        pidBuf = handle.readFile(PID_FILE, RECORDED_STATE_MAX_BYTES);
      } catch (err: unknown) {
        if (isErrnoException(err) && (err.code === "EACCES" || err.code === "EPERM")) {
          return { state: "forbidden" };
        }
        return {
          state: "untrusted",
          reason: err instanceof Error ? err.message : String(err),
        };
      }
      if (pidBuf !== null) {
        const pidText = pidBuf.toString("utf-8").trim();
        if (!/^\d+$/.test(pidText)) return { state: "corrupt" };
        const parsedPid = Number(pidText);
        if (!Number.isSafeInteger(parsedPid) || parsedPid <= 0 || parsedPid > 2147483647) {
          return { state: "corrupt" };
        }
        try {
          process.kill(parsedPid, 0);
        } catch (err: unknown) {
          return { state: isErrnoException(err) && err.code === "EPERM" ? "forbidden" : "dead" };
        }
        pid = parsedPid;
        try {
          const startBuf = handle.readFile(START_FILE, RECORDED_STATE_MAX_BYTES);
          recordedStartTime = startBuf === null ? null : startBuf.toString("utf-8").trim() || null;
        } catch (err: unknown) {
          if (isErrnoException(err) && (err.code === "EACCES" || err.code === "EPERM")) {
            return { state: "forbidden" };
          }
          return {
            state: "untrusted",
            reason: err instanceof Error ? err.message : String(err),
          };
        }
      }
    } finally {
      handle.close();
    }
  }

  if (pid === null) {
    if (!(await isProxyRunning(proxyPort))) return { state: "stopped" };
    return { state: "unrecorded", pid: findPidOnPort(proxyPort) };
  }
  const answering = await isProxyRunning(proxyPort);
  const identity = await identifyRecordedProxy(pid, proxyPort, recordedStartTime);
  if (identity === "recycled") return { state: answering ? "mismatched" : "recycled", pid };
  if (answering) return { state: "running", pid };
  return { state: "unverified", pid, identity };
}

/** Signal a proxy process and wait for it and its listener to go away. */
async function terminateProxy(proxyPort: number, pid: number): Promise<boolean> {
  process.kill(pid, "SIGTERM");
  if (await waitForProxyToClose(proxyPort, pid, PROXY_STOP_TIMEOUT_MS)) return true;
  console.error(colors.red(`Proxy did not stop within ${PROXY_STOP_TIMEOUT_MS / 1000}s.`));
  return false;
}

/**
 * Remove the PID file and clear the proxy state, unless another proxy has taken
 * them over. `pid` is the recorded PID, or null when no PID file was recorded.
 */
async function forgetProxy(
  store: RouteStore,
  proxyPort: number,
  pid: number | null
): Promise<boolean> {
  const state = new ProxyState(store.dir);
  const unchanged = pid === null ? !state.hasPidFile() : state.removePidIfMatches(pid);
  if (unchanged) return clearProxyStateAfterStop(store, proxyPort);
  console.error(
    colors.red(`Proxy PID file changed to ${state.readRawPid()}; leaving it in place.`)
  );
  return false;
}

async function stopProxy(store: RouteStore, proxyPort: number, _tls: boolean): Promise<boolean> {
  try {
    const state = new ProxyState(store.dir);
    const proxy = await readRecordedProxy(store, proxyPort);
    switch (proxy.state) {
      case "stopped":
        console.log(colors.yellow("Proxy is not running."));
        return true;
      case "forbidden":
        return sudoStopOrHint(proxyPort);
      case "untrusted":
        console.error(
          colors.red(`Cannot stop the proxy recorded in ${store.dir}: ${proxy.reason}`)
        );
        console.error(colors.blue("Nothing was signaled."));
        return false;
      case "mismatched":
        console.error(
          colors.red(
            `PID ${proxy.pid} in ${state.pidPath} is not the proxy answering on port ${proxyPort}.`
          )
        );
        console.error(colors.blue("It was not signaled, and the proxy state is kept."));
        console.error(
          colors.cyan(
            isWindows
              ? `Find the proxy with: netstat -ano | findstr :${proxyPort}`
              : `Find the proxy with: lsof -ti tcp:${proxyPort} -sTCP:LISTEN`
          )
        );
        return false;
      case "corrupt":
        console.error(colors.red("Corrupted PID file. Removing it."));
        state.clearPid();
        if (!(await isProxyRunning(proxyPort))) {
          state.clearPort();
          state.reset();
        }
        return true;
      case "dead":
        console.log(colors.yellow("Proxy process is no longer running. Cleaning up stale files."));
        state.clearPid();
        state.clearPort();
        state.reset();
        return true;
      case "unrecorded": {
        console.log(colors.yellow(`PID file is missing but port ${proxyPort} is still in use.`));
        if (proxy.pid === null) {
          if (!isWindows && process.getuid?.() !== 0) return sudoStopOrHint(proxyPort);
          console.error(colors.red(`Could not identify the process on port ${proxyPort}.`));
          console.error(colors.blue("Try manually:"));
          console.error(
            colors.cyan(
              isWindows ? "  taskkill /F /PID <pid>" : `  sudo kill "$(lsof -ti tcp:${proxyPort})"`
            )
          );
          return false;
        }
        const stopped =
          (await terminateProxy(proxyPort, proxy.pid)) &&
          (await forgetProxy(store, proxyPort, null));
        if (stopped) console.log(colors.green(`Killed process ${proxy.pid}. Proxy stopped.`));
        return stopped;
      }
      case "recycled":
        if (!(await forgetProxy(store, proxyPort, proxy.pid))) return false;
        console.log(
          colors.yellow(
            `PID ${proxy.pid} is not a proxy listening on port ${proxyPort}. Removed stale proxy state.`
          )
        );
        return true;
      case "unverified": {
        const { pid, identity } = proxy;
        console.error(
          colors.red(
            identity === "proxy"
              ? `Proxy PID ${pid} is not responding on port ${proxyPort}.`
              : `Could not verify that PID ${pid} is the proxy on port ${proxyPort}.`
          )
        );
        console.error(colors.blue("It was not signaled, and its state and CA files are kept."));
        if (!isWindows && isProcessSuspended(pid) === true) {
          console.error(colors.cyan(`The process is suspended. Resume it with: kill -CONT ${pid}`));
        } else if (identity === "proxy") {
          console.error(
            colors.cyan(
              `If it stays unresponsive, stop it with: ${
                isWindows ? `taskkill /F /PID ${pid}` : `sudo kill ${pid}`
              }`
            )
          );
        }
        return false;
      }
      case "running": {
        const stopped =
          (await terminateProxy(proxyPort, proxy.pid)) &&
          (await forgetProxy(store, proxyPort, proxy.pid));
        if (stopped) console.log(colors.green("Proxy stopped."));
        return stopped;
      }
    }
  } catch (err: unknown) {
    if (isErrnoException(err) && err.code === "EPERM") {
      return sudoStopOrHint(proxyPort);
    }
    const message = err instanceof Error ? err.message : String(err);
    console.error(colors.red(`Failed to stop proxy: ${message}`));
    console.error(colors.blue("Check if the process is still running:"));
    console.error(
      colors.cyan(
        isWindows ? `  netstat -ano | findstr :${proxyPort}` : `  lsof -ti tcp:${proxyPort}`
      )
    );
    return false;
  }
}

type TunnelUrlView = Partial<Record<`${ProcessTunnelId}Url`, string>>;

type RouteView = Pick<
  RouteMapping,
  | "hostname"
  | "port"
  | "bindHost"
  | "pid"
  | "registeredAt"
  | "upstream"
  | "cwd"
  | "worktreeRoot"
  | "branch"
  | "tailscaleUrl"
  | "tailscaleFunnel"
> &
  TunnelUrlView & {
    url: string;
    state?: "live-missing-dir";
    lazy?: LazyRouteState;
    tailscaleService?: string;
  };

function toRouteView(route: RouteMapping, proxyPort: number, tls: boolean): RouteView {
  const tsRecord = tailscaleShareFromRoute(route);
  const lazy = lazyRouteState(route);
  return {
    hostname: route.hostname,
    url: formatUrl(route.hostname, proxyPort, tls),
    port: route.port,
    ...(route.bindHost ? { bindHost: route.bindHost } : {}),
    pid: route.pid,
    registeredAt: route.registeredAt,
    ...(route.upstream ? { upstream: route.upstream } : {}),
    ...(route.cwd ? { cwd: route.cwd } : {}),
    ...(route.worktreeRoot ? { worktreeRoot: route.worktreeRoot } : {}),
    ...(route.branch ? { branch: route.branch } : {}),
    ...(classifyRoute(route) === "live-missing-dir" ? { state: "live-missing-dir" as const } : {}),
    ...(lazy ? { lazy } : {}),
    ...(route.tailscaleUrl ? { tailscaleUrl: route.tailscaleUrl } : {}),
    ...(tsRecord?.kind === "funnel" || route.tailscaleFunnel ? { tailscaleFunnel: true } : {}),
    ...(tsRecord?.kind === "service" ? { tailscaleService: tsRecord.serviceName } : {}),
    ...Object.fromEntries(
      PROCESS_TUNNELS.flatMap((t) => {
        const tunnelUrl = route.tunnels?.[t.id]?.url;
        return tunnelUrl ? [[`${t.id}Url`, tunnelUrl]] : [];
      })
    ),
  };
}

function listRoutes(store: RouteStore, proxyPort: number, tls: boolean, json: boolean): void {
  const routes = store.loadRoutes();

  if (json) {
    const output = routes.map((route) => toRouteView(route, proxyPort, tls));
    console.log(JSON.stringify({ routes: output }));
    return;
  }

  if (routes.length === 0) {
    console.log(colors.yellow("No active routes."));
    console.log(colors.gray("Start an app with: portless <name> <command>"));
    return;
  }

  console.log(colors.blue.bold("\nActive routes:\n"));
  for (const route of routes) {
    const url = formatUrl(route.hostname, proxyPort, tls);
    const upstream = route.upstream;
    const displayHost = route.bindHost
      ? route.bindHost.includes(":")
        ? `[${route.bindHost}]`
        : route.bindHost
      : "localhost";
    const endpoint = upstream
      ? `${upstream.tls ? "https" : "http"}://${displayHost}:${route.port}`
      : `${displayHost}:${route.port}`;
    const label = route.pid === 0 ? "(alias)" : `(pid ${route.pid})`;
    const uptime = route.pid === 0 ? null : formatUptime(route.registeredAt, Date.now());
    console.log(
      `  ${colors.cyan(url)}  ${colors.gray("->")}  ${colors.white(endpoint)}  ${colors.gray(label)}${uptime ? ` ${colors.gray(`up ${uptime}`)}` : ""}`
    );
    if (upstream?.host) {
      console.log(`    ${colors.gray("Host:")} ${colors.white(upstream.host)}`);
    }
    if (classifyRoute(route) === "live-missing-dir" && route.cwd) {
      console.log(`    ${colors.yellow(`Directory no longer exists: ${route.cwd}`)}`);
    }
    const lazy = lazyRouteState(route);
    if (lazy) {
      console.log(
        `    ${colors.gray(lazy === "idle" ? "Lazy: starts on the first request" : "Lazy: starting")}`
      );
    }
    if (route.tailscaleUrl) {
      const tsRecord = tailscaleShareFromRoute(route);
      const tsLabel =
        tsRecord?.kind === "funnel" || route.tailscaleFunnel
          ? "funnel"
          : tsRecord?.kind === "service"
            ? "tailscale service"
            : "tailscale";
      console.log(`    ${colors.gray(tsLabel + ":")} ${colors.green(route.tailscaleUrl)}`);
    }
    for (const t of PROCESS_TUNNELS) {
      const tunnelUrl = route.tunnels?.[t.id]?.url;
      if (tunnelUrl)
        console.log(`    ${colors.gray(t.label.toLowerCase() + ":")} ${colors.green(tunnelUrl)}`);
    }
  }
  console.log();
}

type EnsureProxyResult =
  | { started: true; state: Awaited<ReturnType<typeof discoverState>> }
  | { started: false };

interface ProxyDesiredState {
  request: ProxyStartRequest;
  mode: ResolvedProxyMode;
}

/** Resolve what the PORTLESS_* variables ask for against a state directory's settings. */
function resolveProxyDesiredState(persisted: ProxySettings): ProxyDesiredState {
  const request = parseProxyEnvRequest();
  return { request, mode: resolveProxyMode(request, persisted) };
}

/**
 * Decide the mode a stopped proxy starts with, keeping the port it recorded
 * when it crashed. Shared by the starter and the multi-app collision preflight
 * so both read the same effective TLDs.
 */
function resolveProxyStart(request: ProxyStartRequest, stateDir: string): ResolvedProxyMode {
  const persisted = new ProxyState(stateDir).read();
  return resolveProxyMode(request, persisted, {
    recoverCrashedState: hasRecoverableSession(persisted),
  });
}

function failLeaseLimit(): never {
  console.error(
    colors.red(
      `Error: Proxy reached its idle-exit lease limit (${MAX_LEASES} active sessions). Stop another app or disable idle exit with PORTLESS_IDLE_EXIT=0.`
    )
  );
  process.exit(1);
}

/**
 * Hold a proxy lease for this process when the proxy may idle exit. Returns
 * false when the caller should start a fresh proxy because the one answering
 * is shutting down and no longer usable.
 */
async function leaseRunningProxy(target: ProxyLeaseTarget): Promise<boolean> {
  const lease = await acquireProxyLease(target, (port) => isProxyRunning(port));
  if (lease.kind === "full") failLeaseLimit();
  return lease.kind !== "restart";
}

/**
 * Start the proxy when nothing is running. Fails at once when another program
 * owns the port, or when the child exits with an error of its own.
 */
async function ensureProxyRunning(desired: ProxyDesiredState): Promise<EnsureProxyResult> {
  let inspection = await inspectProxy();
  if (inspection.running) {
    if (await leaseRunningProxy(leaseTargetOf(inspection))) {
      return { started: false };
    }
    inspection = await inspectProxy();
  }

  const stateDir = inspection.stateDir ?? resolveStateDir();
  const persisted = new ProxyState(stateDir).read();
  const startMode = resolveProxyStart(desired.request, stateDir);
  const targetCheck = inspection.running
    ? inspection
    : startMode.port === inspection.intendedPort
      ? inspection
      : await inspectProxy({ port: startMode.port, request: desired.request });
  if (targetCheck.running) {
    if (await leaseRunningProxy(leaseTargetOf(targetCheck))) {
      return { started: true, state: await discoverState() };
    }
  } else if (targetCheck.occupantIsPortless !== null) {
    printPortOccupied(startMode.port, targetCheck.occupantPid, targetCheck.occupantIsPortless);
  }

  const needsSudo = await proxyPortNeedsElevation(startMode);
  const manualStartCommand = formatProxyStartCommand(startMode, persisted);
  const fallbackStartCommand = formatProxyStartCommand(
    {
      ...startMode,
      port: FALLBACK_PROXY_PORT,
    },
    persisted
  );

  const isInteractive = !!process.stdin.isTTY && !process.env.CI;

  if (needsSudo && !isInteractive) {
    console.error(colors.red("Proxy is not running and no TTY is available for sudo."));
    console.error(colors.blue("Option 1: start the proxy in a terminal (will prompt for sudo):"));
    console.error(colors.cyan(`  ${manualStartCommand}`));
    console.error(
      colors.blue(
        `Option 2: use an unprivileged port (no sudo needed, URLs will include :${FALLBACK_PROXY_PORT}):`
      )
    );
    console.error(colors.cyan(`  ${fallbackStartCommand}`));
    process.exit(1);
  }

  console.error(colors.gray("Starting proxy..."));
  const startArgs = [
    getEntryScript(),
    "proxy",
    "start",
    ...modeStartArgs(startMode, {
      includePort: startMode.port !== getDefaultPort(startMode.tls),
      proxyPort: startMode.port,
    }),
  ];

  const result = spawnSync(process.execPath, startArgs, {
    stdio: ["inherit", 2, "inherit"],
    timeout: SUDO_SPAWN_TIMEOUT_MS,
  });

  const childFailed =
    result.error !== undefined ||
    result.signal !== null ||
    (result.status !== null && result.status !== 0);

  let discovered: Awaited<ReturnType<typeof discoverState>> | null = null;
  if (!childFailed) {
    for (let i = 0; i < WAIT_FOR_PROXY_MAX_ATTEMPTS; i++) {
      await new Promise((r) => setTimeout(r, WAIT_FOR_PROXY_INTERVAL_MS));
      const info = await inspectProxy({ port: startMode.port });
      if (info.running) {
        discovered = await discoverState();
        break;
      }
    }
  }

  if (!discovered) {
    console.error(colors.red("Failed to start proxy."));
    const fallbackDir = resolveStateDir();
    const logPath = path.join(fallbackDir, "proxy.log");
    console.error(colors.blue("Try starting it manually:"));
    console.error(colors.cyan(`  ${manualStartCommand}`));
    if (fs.existsSync(logPath)) {
      console.error(colors.gray(`Logs: ${logPath}`));
    }
    process.exit(1);
    return { started: false };
  }

  await leaseRunningProxy({
    port: discovered.port,
    tls: discovered.tls,
    idleExit: discovered.idleExit,
    stateDir: discovered.dir,
  });
  return { started: true, state: discovered };
}

/** Effective TLDs for hostname preflight before the proxy starts or while it is running. */
async function resolvePreflightTlds(
  tlds: readonly string[],
  desired: ProxyDesiredState
): Promise<readonly string[]> {
  const inspection = await inspectProxy();
  if (inspection.running) return tlds;
  return resolveProxyStart(desired.request, inspection.stateDir ?? resolveStateDir()).tlds;
}

/** Formats stderr progress output for app runs, hiding informational status when quiet. */
interface RunReporter {
  banner(): void;
  status(message: string): void;
  urls(urls: readonly string[]): void;
  share(label: string, url: string, caption?: string): void;
  tableEnd(): void;
}

/** Create a run output reporter from a verbosity flag resolved once at startup. */
function createRunReporter(options: { quiet: boolean }): RunReporter {
  const { quiet } = options;
  const status = (message: string): void => {
    if (!quiet) console.error(message);
  };
  return {
    banner() {
      status(chalk.blue.bold("\nportless\n"));
    },
    status,
    urls(urls) {
      const [primary, ...extra] = urls;
      if (!primary) return;
      console.error(chalk.cyan.bold(quiet ? `  -> ${primary}` : `\n  -> ${primary}\n`));
      for (const extraUrl of extra) {
        console.error(chalk.cyan(`  also -> ${extraUrl}`));
      }
      if (extra.length > 0) status("");
    },
    share(label, url, caption) {
      console.error(chalk.green(`  ${label} -> ${url}`));
      if (caption) status(chalk.gray(`  ${caption}`));
    },
    tableEnd() {
      status("");
    },
  };
}

/**
 * Explain a route conflict for every command that can hit one, in the wording
 * of the caller (plain run or compose) and with the stored route origin.
 */
function formatRouteConflict(
  err: RouteConflictError,
  mode: "default" | "compose" = "default"
): string {
  const compose = mode === "compose";
  if (err.existingPid === 0) {
    return compose
      ? `${err.hostname} is a static alias. Remove it with "portless alias --remove" or rename the service with portless.name.`
      : `"${err.hostname}" is a static alias. Use --force to replace it; re-add the alias with "portless alias" afterwards.`;
  }
  if (err.route.cwd) {
    const origin = err.route.branch
      ? `${err.route.cwd} (branch ${err.route.branch})`
      : err.route.cwd;
    if (err.state === "live-missing-dir") {
      return compose
        ? `${err.hostname} is already registered by a running process (PID ${err.existingPid}) from ${origin}, which no longer exists. It is probably left over from a removed worktree. Stop PID ${err.existingPid}, or rename the service with portless.name.`
        : `"${err.hostname}" is already registered by a running process (PID ${err.existingPid}) from ${origin}, which no longer exists. It is probably left over from a removed worktree. Use --force to stop it and take over the route, or stop PID ${err.existingPid} yourself.`;
    }
    return compose
      ? `${err.hostname} is already registered by another process (PID ${err.existingPid}) from ${origin}. Stop it, or rename the service with portless.name.`
      : `"${err.hostname}" is already registered by a running process (PID ${err.existingPid}) from ${origin}. Use --force to override.`;
  }
  return compose
    ? `${err.hostname} is already registered by another process (PID ${err.existingPid}). Stop it, or rename the service with portless.name.`
    : `"${err.hostname}" is already registered by a running process (PID ${err.existingPid}). Use --force to override.`;
}

/** How often a started lazy command's port is checked while it boots (ms). */
const LAZY_BOOT_POLL_MS = 250;

/** How long a started lazy command has to listen before the run gives up on it (ms). */
const LAZY_BOOT_TIMEOUT_MS = 60_000;

async function runApp(
  initialStore: RouteStore,
  proxyPort: number,
  stateDir: string,
  name: {
    baseNames: readonly string[];
    naming: WorktreeNaming | null;
    nameSource?: string;
    childPrefix?: string;
  },
  commandArgs: string[],
  tls: boolean,
  tlds: string[],
  force: boolean,
  allocation: AppPortAllocation,
  appHost: string | undefined,
  origin: RouteOrigin,
  lanMode: boolean,
  lanIp: string | null | undefined,
  reporter: RunReporter,
  noStdin: boolean,
  envVarNaming: EnvVarNaming,
  lazy: boolean
) {
  let store = initialStore;
  initialStore.recoverCorruptRoutesFile();
  reporter.banner();

  const wantsFunnel = isEnabledEnv(process.env.PORTLESS_FUNNEL);
  const tailscaleDisabled = isDisabledEnv(process.env.PORTLESS_TAILSCALE) && !wantsFunnel;
  const rawTsPort = tailscaleDisabled ? undefined : process.env.PORTLESS_TAILSCALE_PORT?.trim();
  const parsedTsPort = rawTsPort ? parsePort(rawTsPort) : undefined;
  if (parsedTsPort === null) {
    console.error(
      colors.red(
        `Error: Invalid PORTLESS_TAILSCALE_PORT="${rawTsPort}". Must be a port number between 1 and 65535.`
      )
    );
    process.exit(1);
  }
  const preferredTailscalePort = parsedTsPort;
  const rawTsService = tailscaleDisabled
    ? undefined
    : process.env.PORTLESS_TAILSCALE_SERVICE?.trim();
  let serviceName: string | undefined;
  if (rawTsService && rawTsService !== "0" && rawTsService !== "false") {
    try {
      serviceName =
        rawTsService === "1" || rawTsService === "true"
          ? inferServiceName(name.baseNames[0])
          : rawTsService;
    } catch (err) {
      console.error(colors.red(`Error: ${err instanceof Error ? err.message : String(err)}`));
      process.exit(1);
    }
  }
  if (wantsFunnel && serviceName !== undefined) {
    console.error(colors.red("Error: --funnel cannot be combined with --tailscale-service."));
    process.exit(1);
  }
  if (preferredTailscalePort !== undefined && serviceName !== undefined) {
    console.error(
      colors.red("Error: --tailscale-port cannot be combined with --tailscale-service.")
    );
    process.exit(1);
  }
  const wantsTailscale =
    wantsFunnel ||
    serviceName !== undefined ||
    preferredTailscalePort !== undefined ||
    (!tailscaleDisabled && isEnabledEnv(process.env.PORTLESS_TAILSCALE));
  const tailscaleRequest: TailscaleShareRequest | undefined = !wantsTailscale
    ? undefined
    : serviceName !== undefined
      ? { kind: "service", serviceName }
      : wantsFunnel
        ? { kind: "funnel", preferredPort: preferredTailscalePort }
        : { kind: "serve", preferredPort: preferredTailscalePort };
  let requestedTunnels: ResolvedTunnelRequest[];
  try {
    requestedTunnels = resolveRequestedTunnels(process.env);
  } catch (err: unknown) {
    console.error(colors.red(`Error: ${err instanceof Error ? err.message : String(err)}`));
    process.exit(1);
  }
  if (lazy && (tailscaleRequest !== undefined || requestedTunnels.length > 0)) {
    console.error(
      colors.red("Error: --lazy cannot be combined with a Tailscale share or a tunnel.")
    );
    process.exit(1);
  }
  // Sharing forwards to the app on loopback, and the tunnel binaries dial
  // 127.0.0.1 themselves, so an app on another loopback address is unreachable
  // through them. Fail here instead of serving a share that returns 502.
  if (appHost !== undefined && appHost !== DEFAULT_APP_HOST) {
    const share =
      tailscaleRequest !== undefined
        ? "--tailscale, --funnel, or --tailscale-service"
        : requestedTunnels.length > 0
          ? "a tunnel (--ngrok, --cloudflare, --netbird, or --localtunnel)"
          : undefined;
    if (share) {
      console.error(colors.red(`Error: --app-host cannot be combined with ${share}.`));
      console.error(
        colors.blue(
          `Sharing forwards to the app on ${DEFAULT_APP_HOST}; stop the share or bind the app there.`
        )
      );
      process.exit(1);
    }
  }
  if (appHost !== undefined) await requireAppHostAvailable(appHost);
  let tsReady: TailscaleReady | undefined;
  if (tailscaleRequest) {
    try {
      tsReady = ensureTailscaleReady(tailscaleRequest);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(colors.red(`Error: ${message}`));
      if (message.includes("not found")) {
        console.error(colors.blue("Install Tailscale: https://tailscale.com/download"));
      } else if (
        ![
          "not enabled on your tailnet",
          "MagicDNS",
          "Funnel supports ports",
          "tag-based identity",
          "Invalid Tailscale",
        ].some((text) => message.includes(text))
      ) {
        console.error(colors.blue("Make sure Tailscale is connected:"));
        console.error(colors.cyan("  tailscale up"));
      }
      process.exit(1);
    }
  }

  for (const req of requestedTunnels) {
    try {
      ensureTunnelAvailable(req.spec);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(colors.red(`Error: ${message}`));
      printTunnelHint(req.spec, message);
      process.exit(1);
    }
  }

  let desired: ProxyDesiredState;
  try {
    desired = resolveProxyDesiredState(new ProxyState(stateDir).read());
  } catch (err) {
    console.error(colors.red(`Error: ${(err as Error).message}`));
    process.exit(1);
  }

  // Validate the hostname before we try to auto-start the proxy.
  const nameInputs = name.baseNames.map((baseName) => ({ baseName, naming: name.naming }));
  const preflightTlds = await resolvePreflightTlds(tlds, desired);
  buildAppHostnames(nameInputs, preflightTlds, name.baseNames);

  const ensureResult = await ensureProxyRunning(desired);

  if (ensureResult.started) {
    proxyPort = ensureResult.state.port;
    stateDir = ensureResult.state.dir;
    tlds = ensureResult.state.tlds;
    tls = ensureResult.state.tls;
    lanMode = ensureResult.state.lanMode;
    lanIp = ensureResult.state.lanIp;
    store = new RouteStore(stateDir, {
      onWarning: (msg: string) => console.warn(colors.yellow(msg)),
    });
    store.recoverCorruptRoutesFile();
    await trustProxyCaIfAllowed(stateDir, tls);
  } else {
    const runningSettings = new ProxyState(stateDir).read();
    const mismatchMessages = getProxyConfigMismatchMessages(
      desired.mode,
      runningSettings,
      desired.request,
      { allowSubsetTlds: true }
    );
    if (mismatchMessages.length > 0) {
      printProxyConfigMismatch(proxyPort, desired.mode, mismatchMessages, runningSettings);
    }
    lanMode = runningSettings.lanIp !== null;
    lanIp = runningSettings.lanIp;
    tlds = runningSettings.tlds;
    reporter.status(chalk.gray("  Proxy is running"));
  }

  // Lazy routes rely on the running proxy's wake and waiting behaviour. A proxy
  // started by an older portless would answer 502 and never start the command,
  // so say that instead of registering a route nothing can wake.
  if (lazy && !(await proxySupportsLazyRoutes(proxyPort, tls))) {
    console.error(
      colors.red(
        "Error: The running proxy does not support lazy routes. It was started by an older portless."
      )
    );
    console.error(colors.blue("Restart the proxy, then run the command again:"));
    console.error(colors.cyan("  portless proxy stop"));
    process.exit(1);
  }
  await requireProxyBindHostSupport(proxyPort, tls, [appHost]);

  // Compute hostnames after auto-start so TLDs reflect the running proxy.
  const appTlds = desired.request.tlds ? selectAppTlds(tlds, desired.request.tlds) : tlds;
  const hostnames = buildAppHostnames(nameInputs, appTlds, name.baseNames);
  const hostname = hostnames[0]!;

  if (desired.request.tlds && desired.request.tlds.some((tld) => !tlds.includes(tld))) {
    console.warn(
      chalk.yellow(
        `Warning: PORTLESS_TLD=${desired.request.tlds.join(",")} but the running proxy uses ${formatTldList(tlds)}.`
      )
    );
  }

  if (lanIp) {
    reporter.status(chalk.gray(`  ${hostnames.join(", ")} (LAN: ${lanIp})`));
  } else {
    reporter.status(chalk.gray(`  ${hostnames.join(", ")} (auto-resolves to 127.0.0.1)`));
  }
  if (name.nameSource !== undefined) {
    reporter.status(
      chalk.gray(
        `  ${name.baseNames.length === 1 ? "Name" : "Names"} ${name.baseNames.map((baseName) => `"${baseName}"`).join(", ")} (from ${name.nameSource})`
      )
    );
    if (name.naming) {
      reporter.status(chalk.gray(`  Prefix "${name.naming.prefix}" (from ${name.naming.source})`));
    }
  }

  await stopOrphanedProcessGroups(store);

  let lazyStarter: LazyStarter | undefined;
  if (lazy) {
    try {
      lazyStarter = await createLazyStarter();
    } catch (err: unknown) {
      console.error(
        colors.red(
          `Error: Could not start the lazy control server: ${err instanceof Error ? err.message : String(err)}`
        )
      );
      process.exit(1);
    }
  }

  let commandStarted = false;
  let commandForwarding = false;
  let portHold: LazyPortHold | undefined;
  const stopBeforeStart = (signal: NodeJS.Signals): void => {
    if (commandForwarding) return;
    lazyStarter?.close();
    void portHold?.release();
    try {
      store.remove(hostnames, process.pid);
    } catch {
      // Exit cleanup is best-effort.
    }
    process.exit(128 + (SIGNAL_CODES[signal] || 15));
  };

  if (lazyStarter !== undefined) {
    // Until the first request starts the command, this process owns the route
    // and nothing else, so a signal just cleans up instead of forwarding. The
    // handlers go in before registration, so a signal in the window between the
    // route becoming visible and the command starting still removes it.
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
      process.on(signal, () => stopBeforeStart(signal));
    }
  }

  let port: number;
  let killedPids: number[];
  let registeredAt: number;
  try {
    const registration = await store.register({
      hostnames,
      pid: process.pid,
      port: allocation.port,
      strategy: allocation.strategy,
      range: allocation.range,
      force,
      ...(appHost === undefined ? {} : { bindHost: appHost }),
      ...origin,
      ...(lazyStarter === undefined
        ? {}
        : { lazy: { controlPort: lazyStarter.controlPort, token: lazyStarter.token } }),
    });
    port = registration.port;
    killedPids = registration.killedPids;
    registeredAt = registration.registeredAt;
    if (allocation.port !== undefined) {
      reporter.status(colors.green(`  Using port ${port} (fixed)`));
    } else if (
      allocation.strategy !== "random" ||
      allocation.range[0] !== DEFAULT_APP_PORT_RANGE[0] ||
      allocation.range[1] !== DEFAULT_APP_PORT_RANGE[1]
    ) {
      reporter.status(
        colors.green(
          `  Using port ${port} (${allocation.strategy} in ${allocation.range[0]}-${allocation.range[1]})`
        )
      );
    } else {
      reporter.status(colors.green(`  Using port ${port}`));
    }
    await reportHostsSyncHere(hostnames, proxyPort, tls, lanMode);
  } catch (err) {
    if (err instanceof RouteConflictError) {
      console.error(colors.red(`Error: ${formatRouteConflict(err)}`));
      process.exit(1);
    }
    throw err;
  }
  // This run's registration. Route writes below go only to entries that still
  // belong to it, so a run that was taken over never writes onto the new owner.
  const ownRoute = { pid: process.pid, registeredAt };
  if (killedPids.length > 0) {
    console.error(colors.yellow(`Killed existing process(es): ${killedPids.join(", ")}`));
  }

  if (lazyStarter) {
    // Hold the reserved port until the command starts, so no other program
    // can bind it while the route waits for its first request. A run on
    // another loopback address holds that address, which is where the proxy
    // dials; the default loopback is held for both IP families.
    try {
      portHold = await holdLazyPort(port, {
        waitMs: killedPids.length > 0 ? 5_000 : 0,
        ...(appHost === undefined || appHost === DEFAULT_APP_HOST ? {} : { host: appHost }),
      });
    } catch (err: unknown) {
      lazyStarter.close();
      try {
        store.remove(hostnames, process.pid);
      } catch {
        // Exit cleanup is best-effort.
      }
      const reason =
        (err as NodeJS.ErrnoException).code === "EADDRINUSE"
          ? `Port ${port} is already in use.`
          : err instanceof Error
            ? err.message
            : String(err);
      console.error(colors.red(`Error: Could not reserve app port ${port}. ${reason}`));
      process.exit(1);
    }
  }

  const finalUrl = formatUrl(hostname, proxyPort, tls);
  const allUrls = formatUrls(hostnames, proxyPort, tls);
  reporter.urls(allUrls);
  if (lazyStarter) {
    reporter.status(chalk.gray(`  Lazy: the command starts on the first request to ${finalUrl}\n`));
  }
  if (lanIp) {
    const lanHostname =
      hostnames.find((candidate) => isMdnsAnnouncedHostname(candidate, tlds)) ?? hostname;
    reporter.status(chalk.green(`  LAN -> ${formatUrl(lanHostname, proxyPort, tls)}`));
    reporter.status(chalk.gray("  (accessible from other devices on the same WiFi network)\n"));
  }

  let tailscaleRecord: TailscaleShareRecord | undefined;
  let tailscaleUrl: string | undefined;
  type TunnelRun = {
    request: ResolvedTunnelRequest;
    proc?: StartedTunnel;
    ready?: boolean;
    handled?: boolean;
    pending?: () => void;
  };
  const tunnelRuns = requestedTunnels.map((request): TunnelRun => ({ request }));
  let stoppingTunnels = false;

  const handleTunnelExit = (run: TunnelRun, code: number | null, signal: NodeJS.Signals | null) => {
    if (stoppingTunnels || run.handled) return;
    if (!run.ready) {
      run.pending = () => handleTunnelExit(run, code, signal);
      return;
    }
    run.handled = true;
    console.warn(
      colors.yellow(
        `Warning: ${run.request.spec.label} tunnel for ${hostname} stopped${formatProcessExitSuffix(
          code,
          signal
        )}. Removing its public URL from the route list.`
      )
    );
    try {
      store.updateRoute(hostname, { tunnels: { [run.request.spec.id]: null } }, ownRoute);
    } catch {
      // Best-effort cleanup; non-fatal
    }
  };

  const cleanupTailscaleAndRoutes = () => {
    try {
      store.updateRoute(hostname, { tunnelPending: null }, ownRoute);
    } catch {
      void 0;
    }
    try {
      if (tailscaleRecord) {
        const result = store.releaseOwnedTailscaleShare(
          hostname,
          process.pid,
          hostnames,
          port,
          tailscaleRecord,
          tailscaleUrl,
          (rec) => unshare(rec, { ignoreMissing: true })
        );
        if (result.error) {
          console.warn(
            colors.yellow(
              `Warning: Could not remove ${describeTailscaleShare(tailscaleRecord)}: ${result.error.message}. Run \`portless prune\` to retry.`
            )
          );
        }
        return;
      }
      store.remove(hostnames, process.pid);
    } catch {
      return;
    }
  };

  if (tailscaleRequest) {
    try {
      const shared = share({
        localPort: port,
        ...tailscaleRequest,
        ready: tsReady,
        claimShare: (record) => store.claimTailscaleShare(hostname, record),
        releaseShare: () => {
          try {
            store.updateRoute(
              hostname,
              { tailscaleShare: null, tailscaleSharePending: null },
              ownRoute
            );
          } catch {
            return;
          }
        },
      });
      tailscaleUrl = shared.url;
      tailscaleRecord = shared.record;
      const label =
        shared.record.kind === "funnel"
          ? "Funnel (public)"
          : shared.record.kind === "service"
            ? "Tailscale Service"
            : shared.record.kind === "tcp"
              ? "Tailscale (HTTP)"
              : "Tailscale";
      if (shared.record.kind === "service" && shared.pendingApproval) {
        reporter.share(label, tailscaleUrl);
        console.error(
          colors.yellow("  (pending admin approval in Tailscale; DNS will not resolve yet)")
        );
        console.error(chalk.gray("  Approve at: https://login.tailscale.com/admin/services\n"));
      } else {
        const caption =
          shared.record.kind === "funnel"
            ? "(accessible from the public internet via Tailscale Funnel)\n"
            : shared.record.kind === "service"
              ? `(accessible on your tailnet as ${shared.record.serviceId})\n`
              : shared.record.kind === "tcp"
                ? "(accessible from your tailnet over HTTP; MagicDNS is disabled)\n"
                : "(accessible from your tailnet)\n";
        reporter.share(label, tailscaleUrl, caption);
      }
      try {
        store.updateRoute(
          hostname,
          { tailscaleUrl, tailscaleShare: shared.record, tailscaleSharePending: null },
          ownRoute
        );
      } catch {
        console.warn(
          colors.yellow(`Warning: Could not persist Tailscale metadata for ${hostname}.`)
        );
      }
    } catch (err) {
      console.error(colors.red(`Error: ${err instanceof Error ? err.message : String(err)}`));
      cleanupTailscaleAndRoutes();
      process.exit(1);
    }
  }

  if (tunnelRuns.length > 0) {
    try {
      store.updateRoute(hostname, { tunnelPending: true }, ownRoute);
    } catch {
      void 0;
    }
  }

  for (const run of tunnelRuns) {
    try {
      run.proc = await run.request.start(port, {
        hostHeader: hostname,
        appName: name.baseNames[0],
        stateDir: store.dir,
        onExit: (code, signal) => handleTunnelExit(run, code, signal),
      });
      reporter.share(
        run.request.spec.label,
        run.proc.url,
        `(accessible from the public internet via ${run.request.spec.via})\n`
      );

      try {
        store.updateRoute(
          hostname,
          {
            tunnels: {
              [run.request.spec.id]: {
                url: run.proc.url,
                ...(run.proc.pid !== undefined ? { pid: run.proc.pid } : {}),
              },
            },
          },
          ownRoute
        );
      } catch {
        // Non-fatal: route display metadata only
      } finally {
        run.ready = true;
        run.pending?.();
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(colors.red(`Error: ${message}`));
      printTunnelHint(run.request.spec, message);
      stoppingTunnels = true;
      for (const started of tunnelRuns) stopTunnelProcess(started.proc?.child);
      cleanupTailscaleAndRoutes();
      process.exit(1);
    }
  }

  if (tunnelRuns.length > 0) {
    try {
      store.updateRoute(hostname, { tunnelPending: null }, ownRoute);
    } catch {
      void 0;
    }
  }

  const effectiveLan = lanMode || isLanEnvEnabled();
  const hostBind = bindHostFor({
    framework: resolveFrameworkBasename(commandArgs),
    runtime: resolveCommandRuntime(commandArgs),
    lanMode: effectiveLan,
    appHost,
  });
  const prepared = prepareCommandForPort(commandArgs, {
    port,
    host: hostBind ?? DEFAULT_APP_HOST,
    url: finalUrl,
    lanMode: effectiveLan,
  });

  const shareEnv: Record<string, string> = {};
  if (tailscaleUrl) shareEnv.PORTLESS_TAILSCALE_URL = tailscaleUrl;
  for (const run of tunnelRuns) {
    if (run.proc && !run.handled) shareEnv[run.request.spec.urlEnv] = run.proc.url;
  }
  const caPath = tls ? path.join(stateDir, "ca.pem") : undefined;
  const built = childEnv(
    {
      port,
      host: hostBind,
      url: finalUrl,
      tlds,
      childPrefix: name.childPrefix,
      lan: lanMode,
      shareEnv,
    },
    { naming: envVarNaming, shareUrl: tailscaleUrl, caPath }
  );

  const childBaseEnv: NodeJS.ProcessEnv = { ...process.env };
  if (hostBind === undefined) deleteEnvVar(childBaseEnv, envVarNaming.hostVar);
  for (const key of [
    "PORTLESS_TAILSCALE",
    "PORTLESS_TAILSCALE_PORT",
    "PORTLESS_TAILSCALE_SERVICE",
    "PORTLESS_TAILSCALE_URL",
    "PORTLESS_FUNNEL",
    ...PROCESS_TUNNEL_ENV_VARS,
  ]) {
    deleteEnvVar(childBaseEnv, key);
  }

  /** Process group of the started command, reported by spawnCommand. */
  let commandGroupId: number | undefined;
  /** Handle on the started command, used to stop it through its normal shutdown. */
  let commandRun: CommandRun | undefined;
  /** How the lazy boot ended; a route is handed to a background listener only after `started`. */
  let lazyBoot: "pending" | "started" | "failed" = "pending";
  /** Set once the run stops or the command exits, which ends the boot watch. */
  let bootWatchCancelled = false;

  /** Change the lazy marker only on the routes this registration made. */
  const setLazyMarker = (lazy: { controlPort?: number; token?: string } | null): void => {
    try {
      store.setLazyMarker(hostnames, ownRoute, lazy);
    } catch {
      // The marker stays as it was, so the proxy keeps answering that the app
      // is starting rather than forwarding to an unconfirmed listener.
    }
  };

  /**
   * While the command boots, the route keeps its lazy marker and the proxy
   * answers a waiting 503 without forwarding. The marker is dropped only once
   * every listener on the app port belongs to the started command, so the
   * proxy only forwards to the started app. If another process holds the
   * port, or the command does not listen within the boot budget, the run
   * removes its routes and stops instead.
   */
  const clearLazyMarkerWhenListening = (): Promise<unknown> =>
    watchLazyBoot({
      check: async () =>
        (await isPortListening(port, appHost))
          ? portListenerOwner(port, commandGroupId)
          : "unknown",
      timeoutMs: LAZY_BOOT_TIMEOUT_MS,
      intervalMs: LAZY_BOOT_POLL_MS,
      cancelled: () => bootWatchCancelled,
      clear: () => {
        lazyBoot = "started";
        setLazyMarker(null);
      },
      fail: (reason) => {
        lazyBoot = "failed";
        console.error(
          colors.red(
            reason === "other"
              ? `Error: Port ${port} is held by another process, not by the started command. Stopping, so ${hostname} is not routed to it.`
              : `Error: The command did not listen on port ${port} within ${LAZY_BOOT_TIMEOUT_MS / 1000}s. Stopping.`
          )
        );
        try {
          store.remove(hostnames, process.pid);
        } catch {
          // The exit cleanup below removes the routes as well.
        }
        // Stop the command the way a signal to this process would, so its
        // whole process tree is stopped and cleanup runs on every platform.
        stoppingTunnels = true;
        bootWatchCancelled = true;
        commandRun?.stop("SIGTERM");
      },
    });

  const startCommand = async (): Promise<void> => {
    if (commandStarted) return;
    commandStarted = true;
    lazyStarter?.close();
    // Hand the reserved port to the command. The proxy keeps answering that
    // the app is starting, without forwarding, until the boot watcher confirms
    // that the started command is what listens on the port.
    await portHold?.release();
    // The control server has closed, so drop its port from the route. The
    // marker stays, without a port, until the command is confirmed listening.
    if (lazyStarter !== undefined) setLazyMarker({});
    reporter.status(chalk.gray(`Running: ${built.display} ${prepared.args.join(" ")}\n`));
    const preexistingListener = await findPreexistingListener(port, appHost);
    // Install these only after the await above: a listener disables the default
    // exit on a signal, so one installed earlier would swallow a Ctrl+C that
    // arrives during the probe and the command would still start.
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
      process.once(signal, () => {
        stoppingTunnels = true;
        bootWatchCancelled = true;
      });
    }
    // spawnCommand installs its signal forwarding synchronously on this call.
    // Until then the pre-start handler must still cancel the launch, so this
    // flag flips only on the line before the spawn.
    commandForwarding = true;
    commandRun = spawnCommand(prepared.args, {
      noStdin,
      env: { ...childBaseEnv, ...built.env },
      onExit: (childPid, code) => {
        bootWatchCancelled = true;
        // A lazy route goes to a background listener only once the boot
        // confirmed the started command, and only to a listener that still
        // belongs to the command's process group.
        if (lazyStarter !== undefined && lazyBoot !== "started") return Promise.resolve();
        return transferRoutesToDaemon(
          store,
          hostnames,
          port,
          childPid,
          preexistingListener,
          code === 0,
          appHost,
          lazyStarter === undefined
            ? undefined
            : () => portListenerOwner(port, childPid) === "started"
        );
      },
      onSpawn: (pid) => {
        commandGroupId = pid;
        const childStartTime = getProcessStartTime(pid) ?? undefined;
        for (const host of hostnames) {
          try {
            store.updateRoute(host, { childPgid: pid, childStartTime }, ownRoute);
          } catch {
            // Without the pgid, prune falls back to the route port; non-fatal
          }
        }
      },
      onCleanup: () => {
        stoppingTunnels = true;
        bootWatchCancelled = true;
        for (const run of tunnelRuns) stopTunnelProcess(run.proc?.child);
        cleanupTailscaleAndRoutes();
      },
    });
    if (lazyStarter !== undefined) void clearLazyMarkerWhenListening();
  };

  if (lazyStarter === undefined) {
    await startCommand();
    return;
  }

  lazyStarter.arm(() => void startCommand());
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

interface ParsedRunArgs {
  force: boolean;
  /** Fixed app port (overrides automatic assignment). */
  appPort?: number;
  /** Start the command on its first request instead of at startup. */
  lazy: boolean;
  /** Loopback address the app binds to (overrides config and PORTLESS_APP_HOST). */
  appHost?: string;
  names: string[];
  /** Override the worktree label (from --prefix flag). Empty disables it. */
  prefix?: string;
  noWorktree?: boolean;
  /** The child command and its arguments, passed through untouched. */
  commandArgs: string[];
}

interface ParsedAppArgs extends Omit<ParsedRunArgs, "names"> {
  /** App name. */
  name: string;
}

function parseAppPort(value: string | undefined): number {
  if (!value || value.startsWith("--")) {
    throw new UsageError("--app-port requires a port number.");
  }
  const port = parsePort(value);
  if (port === null) {
    throw new UsageError(`Invalid app port "${value}". Must be 1-65535.`);
  }
  return port;
}

function parseAppHostFlag(value: string | undefined): string {
  if (!value || value.startsWith("--")) {
    throw new UsageError("--app-host requires an address.");
  }
  const address = parseLoopbackAddress(value);
  if (address === null) {
    throw new UsageError(
      `Invalid app host "${value}". Use a loopback address, an IPv4 address in 127.0.0.0/8 such as 127.0.0.2, or ::1.`
    );
  }
  return address;
}

const LAN_FLAG_SPEC = { "--lan": "boolean", "--ip": "value" } as const;

const SHARE_FLAG_SPEC = {
  "--tailscale": "boolean",
  "--tailscale-port": "value",
  "--tailscale-service": "optional-equals",
  "--funnel": "boolean",
  ...PROCESS_TUNNEL_FLAG_SPEC,
} as const;

const WORKTREE_FLAG_SPEC = { "--no-worktree": "boolean" } as const;
const ENV_VAR_FLAG_SPEC = { "--port-var": "value", "--host-var": "value" } as const;

function validateEarlyNaming(overrides: EnvVarOverrides, checkDefaultCollision: boolean): void {
  const portVar = overrides.portVar ?? (process.env.PORTLESS_PORT_VAR || undefined);
  const hostVar = overrides.hostVar ?? (process.env.PORTLESS_HOST_VAR || undefined);
  const values = [
    [portVar, overrides.portVar !== undefined ? "override" : "PORTLESS_PORT_VAR"],
    [hostVar, overrides.hostVar !== undefined ? "override" : "PORTLESS_HOST_VAR"],
  ] as const;
  for (const [value, source] of values) {
    if (value === undefined) continue;
    if (!isValidEnvVarName(value)) {
      throw new UsageError(
        `Invalid environment variable name "${value}" from ${source}. Names must start with a letter or underscore and contain only letters, digits, and underscores.`
      );
    }
    if (isReservedEnvVarName(value)) {
      throw new UsageError(`Environment variable name "${value}" is reserved by portless.`);
    }
  }
  if (
    (checkDefaultCollision || (portVar && hostVar)) &&
    (portVar ?? "PORT") === (hostVar ?? "HOST")
  ) {
    throw new UsageError(
      `Port and host environment variables cannot use the same name ("${portVar ?? "PORT"}").`
    );
  }
}

function resolveNamingOrThrow(overrides?: EnvVarOverrides, config?: EnvVarOverrides): EnvVarNaming {
  try {
    return resolveEnvVarNaming(overrides, config);
  } catch (err) {
    if (err instanceof ChildEnvError) throw new UsageError(err.message);
    throw err;
  }
}

const APP_FLAG_SPEC: Readonly<Record<string, FlagKind>> = {
  "--force": "boolean",
  "--app-port": "value",
  "--lazy": "boolean",
  "--app-host": "value",
  "--quiet": "boolean",
  "--no-stdin": "boolean",
  ...ENV_VAR_FLAG_SPEC,
  ...WORKTREE_FLAG_SPEC,
  ...LAN_FLAG_SPEC,
  ...SHARE_FLAG_SPEC,
  "--help": "boolean",
  "-h": "boolean",
};

const NAMING_FLAG_SPEC: Readonly<Record<string, FlagKind>> = {
  "--name": "value",
  "--prefix": "text",
};

const RUN_FLAG_SPEC: Readonly<Record<string, FlagKind>> = {
  ...NAMING_FLAG_SPEC,
  ...APP_FLAG_SPEC,
  "--script": "value",
};

const LEADING_FLAG_SPEC: Readonly<Record<string, FlagKind>> = {
  ...APP_FLAG_SPEC,
  "--script": "value",
};

const TRUST_FLAG_SPEC: Readonly<Record<string, FlagKind>> = {
  "--device": "boolean",
  "--rotate": "boolean",
};
const CLEAN_FLAG_SPEC: Readonly<Record<string, FlagKind>> = { "--yes": "boolean", "-y": "boolean" };
const PRUNE_FLAG_SPEC: Readonly<Record<string, FlagKind>> = { "--force": "boolean" };
const LIST_FLAG_SPEC: Readonly<Record<string, FlagKind>> = { "--json": "boolean" };
const GET_FLAG_SPEC: Readonly<Record<string, FlagKind>> = {
  ...WORKTREE_FLAG_SPEC,
  "--running": "boolean",
  "--json": "boolean",
};
const ENV_FLAG_SPEC: Readonly<Record<string, FlagKind>> = {
  ...WORKTREE_FLAG_SPEC,
  "--json": "boolean",
};
const ALIAS_FLAG_SPEC: Readonly<Record<string, FlagKind>> = {
  "--remove": "value",
  "--force": "boolean",
  "--tld": "value",
  "--upstream": "value",
};
const DOCTOR_FLAG_SPEC: Readonly<Record<string, FlagKind>> = {
  "--json": "boolean",
  ...LAN_FLAG_SPEC,
};
const PROXY_STOP_FLAG_SPEC: Readonly<Record<string, FlagKind>> = {
  "--port": "value",
  "-p": "value",
};
const PROXY_STATUS_FLAG_SPEC: Readonly<Record<string, FlagKind>> = {
  "--json": "boolean",
};
const PROXY_START_FLAG_SPEC: Readonly<Record<string, FlagKind>> = {
  "--foreground": "boolean",
  "--skip-trust": "boolean",
  "--unprivileged": "boolean",
  "--bind-all": "boolean",
  "--https": "boolean",
  "--no-tls": "boolean",
  "--no-http-redirect": "boolean",
  "--redirect-port": "value",
  "--idle-exit": "boolean",
  "--idle-exit-after": "value",
  "--wildcard": "boolean",
  "--cert": "value",
  "--key": "value",
  "--port": "value",
  "-p": "value",
  "--tld": "value",
  ...LAN_FLAG_SPEC,
};

function valueFlagNames(spec: Readonly<Record<string, FlagKind>>): string[] {
  return Object.entries(spec)
    .filter(([, kind]) => kind === "value")
    .map(([flag]) => flag);
}

function buildCompletionSpec(): CompletionSpec {
  return {
    commands: COMMAND_NAMES,
    globalFlags: [...Object.keys(LEADING_FLAG_SPEC), "--name", "--version", "-v"],
    globalValueFlags: [...valueFlagNames(LEADING_FLAG_SPEC), "--name"],
    byCommand: {
      run: {
        flags: Object.keys(RUN_FLAG_SPEC),
        valueFlags: valueFlagNames(RUN_FLAG_SPEC),
        stopsAtPositional: true,
      },
      get: { flags: Object.keys(GET_FLAG_SPEC) },
      env: { flags: Object.keys(ENV_FLAG_SPEC) },
      list: { flags: Object.keys(LIST_FLAG_SPEC) },
      alias: { flags: Object.keys(ALIAS_FLAG_SPEC) },
      compose: { subcommands: ["up", "down"], subcommandFlags: { up: ["-d"] } },
      proxy: {
        subcommands: ["start", "stop", "status"],
        subcommandFlags: {
          start: Object.keys(PROXY_START_FLAG_SPEC),
          stop: Object.keys(PROXY_STOP_FLAG_SPEC),
          status: Object.keys(PROXY_STATUS_FLAG_SPEC),
        },
      },
      service: {
        subcommands: ["install", "uninstall", "status"],
        subcommandFlags: {
          install: [
            ...Object.keys(PROXY_START_FLAG_SPEC).filter(
              (flag) =>
                flag !== "--foreground" &&
                flag !== "--skip-trust" &&
                flag !== "--idle-exit" &&
                flag !== "--idle-exit-after"
            ),
            "--state-dir",
          ],
        },
      },
      hosts: { subcommands: ["sync", "clean"] },
      doctor: { flags: Object.keys(DOCTOR_FLAG_SPEC) },
      trust: { flags: Object.keys(TRUST_FLAG_SPEC) },
      clean: { flags: Object.keys(CLEAN_FLAG_SPEC) },
      prune: { flags: Object.keys(PRUNE_FLAG_SPEC) },
      mcp: { flags: ["--tools"] },
      completion: { subcommands: COMPLETION_SHELLS },
    },
  };
}

/** Sets the environment a LAN or sharing flag stands for. Rejects an --ip value that is not an IP address. */
function applyGlobalFlag(flag: string, value?: string): void {
  if (flag === "--tailscale") process.env.PORTLESS_TAILSCALE = "1";
  else if (flag === "--tailscale-port") {
    const port = parsePort(value ?? "");
    if (port === null) throw new UsageError("--tailscale-port requires a port number (1-65535).");
    process.env.PORTLESS_TAILSCALE_PORT = String(port);
    process.env.PORTLESS_TAILSCALE = "1";
  } else if (flag === "--tailscale-service") {
    if (value !== undefined) {
      try {
        process.env.PORTLESS_TAILSCALE_SERVICE = `svc:${normalizeServiceName(value)}`;
      } catch (err) {
        throw new UsageError(err instanceof Error ? err.message : String(err));
      }
    } else {
      process.env.PORTLESS_TAILSCALE_SERVICE = "1";
    }
    process.env.PORTLESS_TAILSCALE = "1";
  } else if (flag === "--funnel") {
    process.env.PORTLESS_FUNNEL = "1";
    process.env.PORTLESS_TAILSCALE = "1";
  } else {
    try {
      if (applyProcessTunnelFlag(flag, value)) return;
    } catch (err) {
      throw new UsageError(err instanceof Error ? err.message : String(err));
    }
    if (flag === "--lan") process.env.PORTLESS_LAN = "1";
    else if (flag === "--ip" || flag === INTERNAL_LAN_IP_FLAG) {
      if (isIP(value ?? "") === 0) {
        throw new UsageError(`${flag} requires an IP address, but got "${value}".`, [
          "  portless --lan --ip 192.168.1.42 run <command>",
        ]);
      }
      process.env[flag === "--ip" ? "PORTLESS_LAN_IP" : INTERNAL_LAN_IP_ENV] = value;
      process.env.PORTLESS_LAN = "1";
    }
  }
}

/** Applies the --lan and --ip flags a command parsed. Rejects a repeated --ip. */
function applyLanFlags(parsed: ParsedArgs): void {
  for (const flag of Object.keys(LAN_FLAG_SPEC)) {
    const values = parsed.values(flag);
    if (values.length > 1) throw new UsageError(`${flag} can only be given once.`);
    if (parsed.has(flag)) applyGlobalFlag(flag, values[0]);
  }
}

function printRunHelp(): void {
  console.log(`
${colors.bold("portless run")} - Infer project name and run through the proxy.

${colors.bold("Usage:")}
  ${colors.cyan("portless run [options] [command...]")}

  When no command is given, runs the configured script (default: "dev")
  from package.json. Value flags accept both --flag <value> and --flag=<value>.

  Ctrl+C is forwarded to the command. Portless waits for its process tree to
  exit and terminates remaining descendants after a short grace period.

  On macOS and Linux, portless exits with the reason when another user owns
  or can write to the state directory.

${colors.bold("Options:")}
  --name <name>          Override the inferred name (repeatable; worktree prefix still applies)
  --prefix <label>       Override the worktree label (an empty value disables it)
  --no-worktree          Use the base name without worktree naming; overrides --prefix
  --force                Kill the existing process and take over its route
  --app-port <number>    Use a fixed port for the app (skip auto-assignment)
  --lazy                 Register the route now and start the command on its first request
  --app-host <address>   Bind the app to a loopback address other than 127.0.0.1
  --quiet                Hide startup status lines (keeps URLs, proxy startup, warnings, and errors; or PORTLESS_QUIET=1)
  --no-stdin             Detach stdin from the child process (useful for interactive runtimes)
  --port-var <name>      Set the app port environment variable name
  --host-var <name>      Set the app host environment variable name
  --tailscale            Share the app on your Tailscale network (tailnet)
  --tailscale-port <port>  Set the Tailscale share port
  --tailscale-service[=<name>]  Share as a Tailscale Service (defaults to app name)
  --funnel               Share the app publicly via Tailscale Funnel
${formatProcessTunnelHelpLines("run").join("\n")}
  --help, -h             Show this help

${colors.bold("Placeholders:")}
  Use {PORT} for the app port, {HOST} for the bind address, and {PORTLESS_URL}
  for the proxied URL. You can use them on their own or within an argument.
  Portless still adds missing framework flags such as --strictPort and --host
  when they apply.

  portless run my-server --port {PORT} --host {HOST}

${colors.bold("App bind address:")}
  Portless binds the app to 127.0.0.1 by default. --app-host takes a loopback
  address, an IPv4 address in 127.0.0.0/8 such as 127.0.0.2, or ::1, so each
  app can hold its own address. HOST and the framework host flag carry that
  address, and the proxy dials it. Sharing flags (--tailscale, --funnel, and
  the tunnels) forward to the app on 127.0.0.1 and are refused with it. On
  macOS, add another address first with: sudo ifconfig lo0 alias 127.0.0.2 up

${colors.bold("Name inference (in order):")}
  1. Config "name" field (portless.json, .config/portless.json, or package.json portless)
  2. package.json "name" field (walks up directories)
  3. Git repo root directory name
  4. Current directory basename

  In git worktrees the branch becomes a subdomain prefix (e.g.
  feature-auth.myapp.localhost); the default label is its last segment. Set
  "worktree.prefix" to "branch" for the whole branch or "directory" for the
  worktree folder name. "worktree.hostnameTemplate" with {worktree} and
  optional {name} sets the layout; without one, "worktree.flat" joins all
  labels or "worktree.base" inserts the label before a matching suffix.
  --prefix and PORTLESS_PREFIX override detection; an empty value disables it.
  Long labels are shortened with a hash. Duplicate proxied hostnames fail
  before apps start.

${colors.bold("Examples:")}
  portless run                        # Run dev script through proxy
  portless run next dev               # -> https://<project>.localhost
  portless run --name myapp next dev  # -> https://myapp.localhost
  portless run --prefix pr-42 next dev  # -> https://pr-42.<project>.localhost
  portless run vite dev               # -> https://<project>.localhost
  portless run --app-port 3000 pnpm start
  portless run --lazy --name pdf-service pnpm dev
`);
}

/**
 * Parse `run` subcommand arguments: `[--name <name>] [--prefix <label>] [--force] [--] <command...>`
 *
 * `--name`, `--prefix`, `--force`, and `--app-port` are recognized. `--`
 * stops flag parsing. Everything after the flag region is the child command,
 * passed through untouched.
 */
function parseRunArgs(args: string[]): ParsedRunArgs {
  let force = false;
  let appPort: number | undefined;
  let lazy = false;
  let appHost: string | undefined;
  const names: string[] = [];
  let prefix: string | undefined;
  let noWorktree = false;

  const commandArgs = visitLeadingFlags("run", args, RUN_FLAG_SPEC, (flag, value) => {
    if (flag === "--help" || flag === "-h") {
      printRunHelp();
      process.exit(0);
    }
    switch (flag) {
      case "--force":
        force = true;
        break;
      case "--lazy":
        lazy = true;
        break;
      case "--app-port":
        appPort = parseAppPort(value);
        break;
      case "--app-host":
        appHost = parseAppHostFlag(value);
        break;
      case "--name":
        if (!value || value.startsWith("-")) throw new UsageError("--name requires a name.");
        names.push(value);
        break;
      case "--prefix":
        prefix = value;
        break;
      case "--no-worktree":
        noWorktree = true;
        break;
      default:
        applyGlobalFlag(flag, value);
    }
  });

  return {
    force,
    appPort,
    lazy,
    appHost,
    names,
    prefix,
    noWorktree,
    commandArgs,
  };
}

/**
 * Parse named-mode arguments: `[--force] <name> [--force] [--] <command...>`
 *
 * `--force` is recognized before and after the name. `--` stops flag
 * parsing. Everything after the flag region is the child command.
 * Unrecognized `--` flags are rejected to catch typos.
 */
function parseAppArgs(args: string[]): ParsedAppArgs {
  let force = false;
  let appPort: number | undefined;
  let lazy = false;
  let appHost: string | undefined;

  const readFlag = (flag: string, value: string | undefined): void => {
    if (flag === "--help" || flag === "-h") {
      printRunHelp();
      process.exit(0);
    }
    if (flag === "--force") force = true;
    else if (flag === "--lazy") lazy = true;
    else if (flag === "--app-port") appPort = parseAppPort(value);
    else if (flag === "--app-host") appHost = parseAppHostFlag(value);
    else applyGlobalFlag(flag, value);
  };

  const afterLeading = visitLeadingFlags("", args, APP_FLAG_SPEC, readFlag);
  const name = afterLeading[0];
  let commandArgs = afterLeading.slice(1);

  // Allow flags immediately after name (e.g. `portless myapp --force next dev`)
  if (commandArgs.length > 0 && (commandArgs[0].startsWith("--") || commandArgs[0] === "-h")) {
    commandArgs = visitLeadingFlags("", commandArgs, APP_FLAG_SPEC, readFlag);
  }

  return {
    force,
    appPort,
    lazy,
    appHost,
    name,
    commandArgs,
  };
}

/**
 * The app name in named mode and whether a child command follows it. Reads the
 * arguments before flags are validated, so a misspelled command is reported
 * instead of its own flags.
 */
function readNamedArgs(args: readonly string[]): { name: string | undefined; hasCommand: boolean } {
  const end = args.indexOf("--");
  const flagRegion = end === -1 ? args : args.slice(0, end);
  const words = flagRegion.filter(
    (arg, i) =>
      !arg.startsWith("-") &&
      !["--app-port", "--app-host", "--port-var", "--host-var"].includes(flagRegion[i - 1])
  );
  if (end !== -1) words.push(...args.slice(end + 1));
  return { name: words[0], hasCommand: words.length > 1 };
}

// ---------------------------------------------------------------------------
// Subcommand handlers
// ---------------------------------------------------------------------------

function printHelp(): void {
  console.log(`
${colors.bold("portless")} - Run dev servers at stable .localhost URLs.

${colors.bold("Usage:")}
  ${colors.cyan("portless")}                         Run dev script through proxy
  ${colors.cyan("portless")}                         From monorepo root: run all workspace packages
  ${colors.cyan("portless run")}                     Same as above
  ${colors.cyan("portless run <cmd>")}               Run a command through the proxy
  ${colors.cyan("portless <name> <cmd>")}            Run with an explicit app name
  ${colors.cyan("portless proxy start")}             Start the proxy
  ${colors.cyan("portless proxy status [--json]")}   Show whether the proxy is running and its settings
  ${colors.cyan("portless proxy stop")}              Stop the proxy
  ${colors.cyan("portless mcp [--tools <profiles>] [--task-grace-ms <ms>] [--elicit <categories>] [--require-elicitation]")} Start the stdio MCP server with tools, skills, tasks, elicitation, and events
  ${colors.cyan("portless service install")}         Start proxy automatically when the OS starts
  ${colors.cyan("portless get <name>")}              Print URL for a service
  ${colors.cyan("portless env [name...]")}           Print shell exports for sibling processes
  ${colors.cyan("portless alias <name> <port>")}     Register a static route
  ${colors.cyan("portless alias --remove <name>")}   Remove a static route
  ${colors.cyan("portless compose up [args...]")}    Run a Docker Compose project
  ${colors.cyan("portless list")}                    Show active routes and uptime
  ${colors.cyan("portless doctor")}                  Check local portless health
  ${colors.cyan("portless trust")}                   Add local CA to system trust store
  ${colors.cyan("portless trust --device")}          Trust the local CA on a phone or other device (QR code)
  ${colors.cyan("portless clean")}                   Remove portless state and trust entry
  ${colors.cyan("portless prune")}                   Clean up routes left by crashed sessions
  ${colors.cyan("portless hosts sync")}              Reconcile routes with ${HOSTS_DISPLAY}
  ${colors.cyan("portless hosts clean")}             Remove portless entries from ${HOSTS_DISPLAY}
  ${colors.cyan("portless completion <shell>")}      Print shell completion script (bash, zsh, fish)

Every command accepts --help or -h, which only prints help. After run <cmd>,
compose <subcommand>, or --, they belong to the wrapped command.
Value flags for run and named apps accept both --flag <value> and --flag=<value>.
Forwarding arguments into a script with shell operators or a comment exits 2;
run the command directly or make the script a single command. In Turbo mode
only the root script is checked.

${colors.bold("Examples:")}
  portless
  portless -- --inspect
  portless run next dev
  portless --script start
  portless myapp next dev
  portless run --prefix pr-42 next dev
  portless myapp --tailscale next dev

${colors.bold("Options:")}
  --script <name>               Select a package.json script in zero-argument mode
  --no-worktree                 Skip worktree naming for app launches and get
  --lan                         Enable LAN access for app commands
  --ip <address>                Pin the LAN IP (implies --lan)
  --tailscale                   Share the app on your tailnet
  --tailscale-port <port>       Set the Tailscale share port
  --tailscale-service[=<name>]  Share as a Tailscale Service (defaults to app name)
  --funnel                      Share the app publicly via Tailscale Funnel
${formatProcessTunnelHelpLines("root").join("\n")}
  --quiet                       Hide startup status lines (keeps URLs, proxy startup, warnings, and errors)
  --no-stdin                    Detach stdin from the child process
  --                            Stop flag parsing and pass remaining arguments to the app

${colors.bold("Options for run and <name> <command>:")}
  --name <name>                 Set the app name or bypass command dispatch
  --force                       Kill the existing process and take over its route
  --app-port <number>           Use a fixed port for the app
  --lazy                        Start the command on the first request to its URL
  --app-host <address>          Bind the app to a loopback address other than 127.0.0.1

${colors.bold("Environment variables:")}
  PORTLESS=0                    Run app commands directly without the proxy
  PORTLESS_PORT=<number>        Set the default proxy port
  PORTLESS_APP_PORT=<number>    Set a fixed port for the app
  PORTLESS_APP_PORT_STRATEGY=<mode>  Pick app port: random, stable, or sequential
  PORTLESS_APP_PORT_RANGE=<min-max>  Port range for app port strategy (default 4000-4999)
  PORTLESS_APP_HOST=<address>   Bind the app to a loopback address other than 127.0.0.1
  PORTLESS_PORT_VAR=<name>      Set the app port environment variable name
  PORTLESS_HOST_VAR=<name>      Set the app host environment variable name
  PORTLESS_HTTPS=0              Disable HTTPS for the proxy
  PORTLESS_LAN=1                Enable LAN mode
  PORTLESS_TLD=<tld[,tld]>      Set one or more proxy TLDs
  PORTLESS_PREFIX=<label>       Set the worktree prefix; an empty value disables it
  PORTLESS_QUIET=1              Same as --quiet

Precedence: flags override PORTLESS_* variables, which override project config.
Project config lookup: portless.json, .config/portless.json, then package.json portless.
Auto-start reuses the saved port, TLS, TLD, and LAN settings only after an
unexpected proxy exit. A normal portless proxy stop clears them, except an
unprivileged proxy keeps unprivileged mode and its HTTPS choice.
Proxy options: portless proxy --help
Run options: portless run --help
Run portless <command> --help or visit https://portless.sh for details.
`);
  process.exit(0);
}

function printCompletionHelp(): void {
  console.log(`
${colors.bold("portless completion")} - Print shell completion script for bash, zsh, or fish.

${colors.bold("Usage:")}
  ${colors.cyan("portless completion <bash|zsh|fish>")}

${colors.bold("Examples:")}
  source <(portless completion bash)
  eval "$(portless completion zsh)"
  portless completion fish > ~/.config/fish/completions/portless.fish

${colors.bold("Options:")}
  --help, -h             Show this help
`);
}

async function handleCompletion(args: string[]): Promise<void> {
  const parsed = parseCommandArgs("completion", args.slice(1), {}, 1);
  const shell = parsed.positionals[0];
  if (!shell) {
    printCompletionHelp();
    return;
  }
  if (!isCompletionShell(shell)) {
    throw new UsageError(
      `Unknown shell "${shell}". Supported shells: ${COMPLETION_SHELLS.join(", ")}.`,
      ["Usage:", "  portless completion <bash|zsh|fish>"]
    );
  }
  process.stdout.write(generateCompletionScript(shell, buildCompletionSpec()));
}

function printVersion(): void {
  console.log(__VERSION__);
  process.exit(0);
}

function printTrustHelp(): void {
  console.log(`
${colors.bold("portless trust")} - Add the local CA to the system trust store.

Generates the local CA first if it does not exist yet. Browsers and other
clients then accept portless HTTPS certificates. The OS may ask for
authorization or sudo.

Newly generated local CAs carry critical X.509 Name Constraints that limit
certificates to localhost, local, and configured TLDs in browsers and TLS
clients that enforce trust-anchor constraints. These clients reject certificates
for IP addresses or public domains outside those suffixes. Portless replaces a
constrained CA when you add a TLD it does not cover. A CA created before this
change has no constraints; run portless trust --rotate to replace it.

On macOS, portless trust removes the CAs this state directory replaced from the
login and System keychains. CAs that belong to another state directory stay
untouched. When the CA is already trusted and cleanup needs no authorization,
the command exits without prompting.

On Linux, Chrome and Chromium also read a per-user NSS database at
~/.pki/nssdb or ~/.local/share/pki/nssdb, which needs certutil to update. On
NixOS and other declarative systems, run portless with --no-tls or add the CA
to your system configuration instead.

On macOS and Linux, the state directory and each parent directory must be
owned by you or root and not writable by group or others. A sticky parent
such as /tmp is allowed. Otherwise trust exits with the reason.

${colors.bold("Usage:")}
  ${colors.cyan("portless trust")}           Trust the CA on this machine
  ${colors.cyan("portless trust --device")}  Trust the CA on a phone or other device on the same network
  ${colors.cyan("portless trust --rotate")}  Replace the local CA, then trust the new one

${colors.bold("Options:")}
  --device               Serve the CA certificate over plain HTTP on the LAN address with a QR code
  --rotate               Replace the local CA with a new constrained CA and trust it
  --help, -h             Show this help

--device serves the CA certificate (never its key) over plain HTTP on this
machine's LAN address at a random path for ten minutes. It prints a QR code
and the certificate's SHA-256 fingerprint. The page offers a DER certificate on
iOS and Android, and PEM elsewhere, along with remaining steps for each
platform.
`);
}

/** Trust the generated CA after auto-start unless the proxy uses a custom cert or unprivileged mode. */
async function trustProxyCaIfAllowed(dir: string, tls: boolean): Promise<void> {
  if (!tls) return;
  const settings = new ProxyState(dir).read();
  if (!needsManagedCaTrust({ ...settings, tls })) return;
  const trust = inspectTrust(dir);
  if (trust.stores.system === "untrusted" || trust.stores.browser === "untrusted") {
    await handleTrust();
  }
}

async function handleTrust(args: string[] = []): Promise<void> {
  const parsed = parseCommandArgs("trust", args.slice(1), TRUST_FLAG_SPEC, 0);
  const { dir, port, tls, tlds } = await discoverState();
  if (!fs.existsSync(dir)) ensureStateDir(dir);
  const unsafe = explainUnsafeStateDir(dir);
  if (unsafe) {
    console.error(colors.red(`Cannot trust the CA in ${dir}: ${unsafe}`));
    process.exit(1);
  }
  const proxyRunning = await isProxyRunning(port, tls);
  let trustTlds = tlds;
  if (!proxyRunning) {
    try {
      trustTlds = [...tlds, ...getDefaultTlds()];
    } catch (err) {
      console.error(colors.red(`Error: ${(err as Error).message}`));
      process.exit(1);
    }
  }
  const rotate = parsed.has("--rotate");
  const device = parsed.has("--device");
  if (rotate && device) {
    console.error(
      colors.red(
        "Cannot combine --rotate and --device. Run `portless trust --rotate` first, then `portless trust --device`."
      )
    );
    process.exit(1);
  }
  const hadExistingCA = caNameConstraints(dir) !== "missing";
  let caGenerated: boolean;
  if (rotate) {
    replaceCA(dir, { tlds: trustTlds });
    caGenerated = true;
    console.error(
      colors.gray(
        hadExistingCA ? "Replaced the local CA certificate." : "Generated local CA certificate."
      )
    );
  } else {
    ({ caGenerated } = ensureCerts(dir, { tlds: trustTlds }));
    if (caGenerated) {
      console.error(colors.gray("Generated local CA certificate."));
    }
  }
  if (caGenerated && proxyRunning && tls) {
    // A running HTTPS proxy keeps the previous CA and cached TLS contexts in
    // memory, so it can present the old chain until it restarts.
    const portFlag = port !== getDefaultPort(tls) ? ` -p ${port}` : "";
    console.error(
      colors.yellow("The running proxy may still serve certificates from the previous CA.")
    );
    console.error(
      colors.blue(`Restart it: portless proxy stop${portFlag} && portless proxy start${portFlag}`)
    );
  }
  if (device) {
    if (!(await serveDeviceTrust(dir))) process.exit(1);
    return;
  }
  const result = ensureTrust(dir);
  if (result.state === "trusted") {
    console.error(colors.green("Local CA is already in the system trust store."));
    if (result.hint) {
      console.error(colors.yellow(result.hint));
    }
    return;
  }

  if (result.state === "installed") {
    console.error(colors.green("Local CA added to system trust store."));
    if (result.stores.browser === "unavailable" || result.stores.browser === "untrusted") {
      console.error(
        colors.yellow(
          result.hint ??
            "Chrome/Chromium browser trust is incomplete. Install NSS certutil and rerun portless trust."
        )
      );
    } else {
      console.error(colors.gray("Browsers will now trust portless HTTPS certificates."));
      if (result.hint) {
        console.error(colors.yellow(result.hint));
      }
    }
    if (rotate && hadExistingCA && process.platform === "linux") {
      console.error(
        colors.yellow("Previous browser NSS CA entries may remain until you run `portless clean`.")
      );
    }
    return;
  }

  if (result.state === "needs-elevation") {
    if (!isWindows && process.getuid?.() !== 0) {
      console.error(
        colors.yellow("Trusting the CA requires elevated privileges. Requesting sudo...")
      );
      const sudoResult = spawnSync(
        "sudo",
        [
          "env",
          ...collectPortlessEnvArgs(),
          `PORTLESS_STATE_DIR=${dir}`,
          process.execPath,
          getEntryScript(),
          "trust",
        ],
        {
          stdio: "inherit",
          timeout: SUDO_SPAWN_TIMEOUT_MS,
        }
      );
      if (sudoResult.status === 0) {
        const post = inspectTrust(dir);
        if (post.stores.browser === "untrusted") {
          const nssResult = ensureTrust(dir);
          if (nssResult.stores.browser === "trusted") {
            console.error(colors.gray("Local CA added to browser NSS trust store."));
          } else if (nssResult.hint) {
            console.error(colors.yellow(nssResult.hint));
          }
        } else if (
          post.stores.browser === "unavailable" &&
          process.env.HOME &&
          process.env.HOME !== os.userInfo().homedir &&
          post.hint
        ) {
          console.error(colors.yellow(post.hint));
        }
        return;
      }
      console.error(colors.red("sudo elevation also failed."));
    }
    console.error(
      colors.red(`Failed to trust CA: ${result.error ?? result.hint ?? "elevation required"}`)
    );
    process.exit(1);
  }

  console.error(colors.red(`Failed to trust CA: ${result.error ?? "trust store is unavailable"}`));
  if (result.hint && result.hint !== result.error) {
    console.error(colors.yellow(result.hint));
  }
  process.exit(1);
}

/** Parse the internal allowlist of cleanup steps requested by a sudo retry. */
function parseCleanupSteps(value: string | undefined): CleanupStep[] | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const requested = new Set(trimmed.split(",").map((step) => step.trim()));
  for (const step of requested) {
    if (!CLEANUP_STEP_ORDER.includes(step as CleanupStep)) {
      throw new Error(`Unknown cleanup step: ${step}`);
    }
  }
  return CLEANUP_STEP_ORDER.filter((step) => requested.has(step));
}

/** Parse the exact state directories approved by the parent clean invocation. */
function parseCleanupDirs(value: string | undefined): string[] {
  if (!value) return [];
  const parsed: unknown = JSON.parse(value);
  if (
    !Array.isArray(parsed) ||
    parsed.some((entry) => typeof entry !== "string" || !path.isAbsolute(entry))
  ) {
    throw new Error("Invalid cleanup directories");
  }
  return [...new Set(parsed)];
}

function cleanupStepLabel(step: CleanupStep): string {
  if (step === "ca") return "CA trust removal";
  if (step === "files") return "state files";
  return "hosts file";
}

/** Whether CA identity must survive because removal or trust refresh is unfinished. */
function shouldPreserveCAIdentity(stateDir: string, failedCAStateDirs: Set<string>): boolean {
  return failedCAStateDirs.has(stateDir) || hasRemainingCATrust(stateDir);
}

/** Whether the unprivileged process can inspect a state directory. */
function canInspectStateDir(stateDir: string): boolean {
  try {
    fs.accessSync(stateDir, fs.constants.R_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Remove allowlisted state files and return every path that remains. */
function removeStateFilesForCleanup(
  stateDirs: string[],
  failedCAStateDirs: Set<string>,
  preserveProxyRuntime: boolean,
  preserveRoutes: boolean
): string[] {
  const failures = new Set<string>();
  for (const stateDir of stateDirs) {
    const removed = removePortlessStateFiles(stateDir, {
      preserveCAIdentity:
        preserveProxyRuntime || shouldPreserveCAIdentity(stateDir, failedCAStateDirs),
      preserveProxyRuntime,
      preserveRoutes,
    });
    for (const file of removed) failures.add(file);
  }
  return [...failures];
}

/** Run the given cleanup steps against the state directories and report what is left. */
function runCleanupSteps(
  steps: readonly CleanupStep[],
  stateDirs: string[],
  preserveProxyRuntime: boolean,
  preserveRoutes: boolean
) {
  const caResults = steps.includes("ca")
    ? attemptCATrustRemovalForCleanup(stateDirs, untrustCA)
    : new Map<string, CATrustRemovalResult>();
  const failedCAStateDirs = new Set(
    [...caResults].filter(([, result]) => !result.removed).map(([stateDir]) => stateDir)
  );
  const stateFailures = steps.includes("files")
    ? removeStateFilesForCleanup(stateDirs, failedCAStateDirs, preserveProxyRuntime, preserveRoutes)
    : [];
  const hostsResult: HostsResult = steps.includes("hosts")
    ? cleanHostsFile()
    : { action: "unchanged", block: "ok", changed: false };
  return { caResults, failedCAStateDirs, stateFailures, hostsResult };
}

/**
 * Retry only the failed privileged cleanup steps under sudo. The elevated
 * process receives the exact approved state directories and runs the internal
 * allowlist instead of the full clean command.
 */
function runElevatedCleanup(
  steps: CleanupStep[],
  stateDirs: string[],
  preserveProxyRuntime: boolean,
  preserveRoutes = false
): number | null {
  if (steps.length === 0) return 0;
  const labels = steps.map(cleanupStepLabel).join(", ");
  console.log(colors.yellow(`Cleanup needs elevated privileges. Requesting sudo for ${labels}...`));
  const home = process.env.HOME;
  const result = spawnSync(
    "sudo",
    [
      "env",
      ...(home ? [`HOME=${home}`] : []),
      `${CLEAN_ELEVATED_STEPS_ENV}=${steps.join(",")}`,
      `${CLEAN_ELEVATED_DIRS_ENV}=${JSON.stringify(stateDirs)}`,
      ...(preserveProxyRuntime ? [`${CLEAN_ELEVATED_PRESERVE_PROXY_ENV}=1`] : []),
      ...(preserveRoutes ? [`${CLEAN_ELEVATED_PRESERVE_ROUTES_ENV}=1`] : []),
      process.execPath,
      getEntryScript(),
      "clean",
      "--yes",
    ],
    { stdio: "inherit", timeout: SUDO_SPAWN_TIMEOUT_MS }
  );
  if (result.error) {
    console.error(colors.red(`Could not run sudo: ${result.error.message}`));
    return null;
  }
  return result.status;
}

function printCleanHelp(): void {
  console.log(`
${colors.bold("portless clean")} - Remove portless artifacts from this machine.

Stops the proxy if it is running, uninstalls the startup service if installed,
removes the local CA from the OS trust store when it was installed by portless,
deletes known files under state directories (~/.portless, the system state
directory, and PORTLESS_STATE_DIR when set), and removes the portless block
from ${HOSTS_DISPLAY}. Hosts writes are atomic. Malformed # portless-start or
# portless-end blocks fail with a nonzero exit and must be removed manually.

On macOS, portless clean removes the portless Local CA certificates this state
directory installed or replaced from the login and System keychains, by
fingerprint or ca-key.pem public key. It clears their trust settings. A
portless Local CA it cannot attribute, such as a root the directory replaced
before the replaced-CA journal existed, is left in place and keeps the cleanup
failing closed.

Only allowlisted filenames under each state directory are deleted. Custom
certificate paths from --cert and --key are never removed. If trust removal
fails, the CA certificate and key are retained so clean can safely retry.
If removing a Tailscale share fails, routes.json is kept so portless prune or
a later portless clean can retry.

On macOS and Linux, a state directory that another user owns or can write to
is left alone. Clean prints the reason and exits nonzero. A /tmp/portless
directory that fails the check is skipped without an error.

On macOS and Linux, a privileged proxy stop or a failed trust-store, state-file,
or ${HOSTS_DISPLAY} step is retried with sudo, except for malformed blocks. The
retry runs only those failed steps against the same allowlisted state
directories. If the proxy cannot be
confirmed stopped, its PID, port, runtime marker files, and CA files are kept
and the CA stays trusted. On Windows, run as Administrator if needed.

${colors.bold("Usage:")}
  ${colors.cyan("portless clean")}

${colors.bold("Options:")}
  --yes, -y              Confirm cleanup without prompting
  --help, -h             Show this help
`);
}

async function handleClean(args: string[]): Promise<void> {
  const parsed = parseCommandArgs("clean", args.slice(1), CLEAN_FLAG_SPEC, 0);

  const requestedCleanupSteps = parseCleanupSteps(process.env[CLEAN_ELEVATED_STEPS_ENV]);
  if (requestedCleanupSteps) {
    if (!parsed.has("--yes") && !parsed.has("-y")) {
      throw new UsageError("Confirmation required.", ["Re-run: portless clean --yes"]);
    }
    const approvedDirs = parseCleanupDirs(process.env[CLEAN_ELEVATED_DIRS_ENV]);
    const preserveProxyRuntime = process.env[CLEAN_ELEVATED_PRESERVE_PROXY_ENV] === "1";
    const preserveRoutes = process.env[CLEAN_ELEVATED_PRESERVE_ROUTES_ENV] === "1";
    const cleanableDirs = approvedDirs.filter(isCleanableStateDir);
    const left = runCleanupSteps(
      requestedCleanupSteps,
      cleanableDirs,
      preserveProxyRuntime,
      preserveRoutes
    );
    const clean =
      cleanableDirs.length === approvedDirs.length &&
      left.failedCAStateDirs.size === 0 &&
      left.stateFailures.length === 0 &&
      left.hostsResult.action !== "failed";
    process.exitCode = clean ? 0 : 1;
    return;
  }

  const collectedStateDirs = collectStateDirsForCleanupWithFailures();
  const stateDirs = collectedStateDirs.dirs;
  console.error("Clean will:");
  console.error("  Stop the proxy");
  console.error("  Remove the startup service if installed");
  console.error("  Remove the CA from the trust store");
  console.error(
    `  Delete known state files in: ${stateDirs.join(", ") || "no existing state directories"}`
  );
  console.error(`  Remove the portless block from ${HOSTS_DISPLAY}`);
  for (const failed of collectedStateDirs.failures) {
    const reason = explainUnsafeStateDir(failed) ?? "it cannot be resolved";
    console.error(colors.yellow(`  Leave ${failed} alone: ${reason}`));
  }

  if (!parsed.has("--yes") && !parsed.has("-y")) {
    if (!process.stdin.isTTY || !process.stderr.isTTY || process.env.CI) {
      throw new UsageError("Confirmation required.", ["Re-run: portless clean --yes"]);
    }
    const answer = await prompt("Continue? [y/N] ");
    if (answer !== "y" && answer !== "yes") {
      console.error("Clean canceled.");
      process.exit(1);
    }
  }

  let problems = collectedStateDirs.failures.length;
  const serviceResult = tryUninstallService(getEntryScript());
  if (serviceResult.removed) {
    console.log(colors.green("Removed startup service."));
  } else if (serviceResult.needsElevation && !isWindows && (process.getuid?.() ?? -1) !== 0) {
    if (
      !runServiceUninstallWithSudo("Removing the startup service requires elevated privileges.")
    ) {
      console.error(colors.red("Failed to remove startup service with sudo."));
      process.exit(1);
    }
  } else if (serviceResult.error) {
    const adminHint = isWindows ? " Run as Administrator and try again." : "";
    const message = `Could not remove startup service: ${serviceResult.error}${adminHint}`;
    if (serviceResult.installed) {
      console.error(colors.red(message));
      process.exit(1);
    }
    console.warn(colors.yellow(message));
    problems++;
  }

  console.log(colors.cyan("Stopping proxy if it is running..."));
  const { dir, port, tls } = await discoverState();
  const store = new RouteStore(dir);
  let proxyStopped = await stopProxy(store, port, tls);
  if (!proxyStopped) {
    problems++;
  } else if (await isProxyRunning(port, tls)) {
    console.error(colors.red(`Proxy is still running on port ${port}. Stop it and retry clean.`));
    proxyStopped = false;
    problems++;
  }
  const preserveProxyRuntime = !proxyStopped;

  // Clean up any tailscale serve/funnel registrations tied to stale routes
  let routesForClean: ReturnType<RouteStore["loadRoutes"]> = [];
  let preserveRoutes = false;
  try {
    routesForClean = store.untrustedReason() ? [] : store.loadTrustedRoutes({ includeStale: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(colors.yellow(`Could not read routes for tunnel cleanup: ${message}`));
    problems++;
  }
  for (const route of routesForClean) {
    const tsRecord = tailscaleShareFromRoute(route);
    if (tsRecord) {
      try {
        unshare(tsRecord, { ignoreMissing: true });
        console.log(colors.green(`Removed ${describeTailscaleShare(tsRecord)}.`));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(colors.yellow(message));
        preserveRoutes = true;
        problems++;
      }
    }
    const inspected = inspectRecordedTunnels(route);
    for (const { spec, pid, tree } of inspected.matched) {
      stopTunnelPid(pid, { tree });
      console.log(colors.green(`Stopped ${spec.label} tunnel for ${route.hostname}.`));
    }
    for (const { spec, pid } of inspected.unverified) {
      console.warn(
        colors.yellow(
          `Could not verify ${spec.label} tunnel (pid ${pid}) for ${route.hostname}; kept routes.json and did not stop it.`
        )
      );
      preserveRoutes = true;
      problems++;
    }
  }

  if (preserveRoutes) {
    console.warn(
      colors.yellow(
        "Kept routes.json so remaining Tailscale shares can be retried with portless prune or portless clean."
      )
    );
  }
  if (!proxyStopped) {
    console.warn(colors.yellow("Kept the CA in the trust store while proxy stop is unconfirmed."));
  }
  const outcome = runCleanupSteps(
    proxyStopped ? CLEANUP_STEP_ORDER : ["files", "hosts"],
    stateDirs,
    preserveProxyRuntime,
    preserveRoutes
  );
  const { caResults: caRemovalResults, failedCAStateDirs } = outcome;
  let { stateFailures, hostsResult } = outcome;
  const hostsOk = hostsResult.action !== "failed";

  const retrySteps: CleanupStep[] = [];
  if (failedCAStateDirs.size > 0) retrySteps.push("ca");
  if (stateFailures.length > 0 || failedCAStateDirs.size > 0) retrySteps.push("files");
  if (!hostsOk && hostsResult.block !== "malformed") retrySteps.push("hosts");
  if (retrySteps.length > 0 && !isWindows && process.getuid?.() !== 0) {
    const elevatedStatus = runElevatedCleanup(
      retrySteps,
      stateDirs,
      preserveProxyRuntime,
      preserveRoutes
    );
    if (elevatedStatus === 0) {
      failedCAStateDirs.clear();
      if (retrySteps.includes("files")) stateFailures = [];
      if (retrySteps.includes("hosts")) {
        hostsResult = { action: "cleaned", block: "ok", changed: true };
      }
    } else {
      for (const stateDir of [...failedCAStateDirs]) {
        if (canInspectStateDir(stateDir) && !hasRemainingCATrust(stateDir)) {
          failedCAStateDirs.delete(stateDir);
        }
      }
      if (retrySteps.includes("ca") || retrySteps.includes("files")) {
        stateFailures = removeStateFilesForCleanup(
          stateDirs,
          failedCAStateDirs,
          preserveProxyRuntime,
          preserveRoutes
        );
      }
      if (!hostsOk && hostsResult.block !== "malformed") hostsResult = cleanHostsFile();
    }
  }

  for (const [stateDir, untrustResult] of caRemovalResults) {
    if (!failedCAStateDirs.has(stateDir)) {
      console.log(colors.green("Removed local CA from the system trust store."));
    } else {
      problems++;
      console.warn(
        colors.yellow(
          `Could not remove CA from trust store: ${untrustResult.error ?? "unknown error"}\n` +
            `Delete the certificate manually, then rerun clean.`
        )
      );
    }
  }

  for (const file of stateFailures) {
    console.warn(colors.yellow(`Could not remove state file: ${file}`));
  }
  problems += stateFailures.length;
  if (stateFailures.length === 0) {
    console.log(colors.green("Removed portless state files from known state directories."));
  }
  if (failedCAStateDirs.size > 0) {
    console.warn(
      colors.yellow("Retained CA identity files so trust removal can be retried safely.")
    );
  }

  if (hostsResult.action !== "failed") {
    console.log(colors.green(`Removed portless entries from ${HOSTS_DISPLAY}.`));
  } else if (hostsResult.block === "malformed") {
    console.warn(colors.yellow(malformedHostsMessage()));
    problems++;
  } else {
    console.warn(
      colors.yellow(
        `Could not remove portless entries from ${HOSTS_DISPLAY}${isWindows ? " (run as Administrator)." : "."}`
      )
    );
    problems++;
  }

  if (problems > 0) {
    console.error(`Clean finished with ${problems} problem(s).`);
    process.exitCode = 1;
  } else {
    console.log(colors.green("Clean finished."));
  }
}

function printPruneHelp(): void {
  console.log(`
${colors.bold("portless prune")} - Clean up routes left by crashed portless sessions.

Finds routes whose owning portless process is gone, including groups kept from
an earlier run. On macOS and Linux, it signals the recorded dev server process
group only if its leader matches, or a previously recorded surviving member
matches on retry, and reports the group stopped only after every member has
exited. A group that outlives the signal keeps its route and shares even after
it closes its port, and the member that survived is recorded so a retry with
--force can stop it. A group that cannot be verified is reported and kept,
never signaled, except that a member holding its port while the recorded
leader is gone is recorded so --force can retry it. Stale routes and their
Tailscale and tunnel shares are removed only once the recorded group is gone. A
port holder that cannot be proven part of the recorded group is reported and
kept, never killed. On Windows, process groups cannot be verified or signaled.
Recorded ${formatProcessTunnelBinaries()} tunnels are stopped only when their
executable names match, including on Windows. Stale Tailscale records are kept
when removal fails so portless prune can retry.

App ports in stale Tailscale Serve or Funnel records stay reserved after the
server stops. Automatic assignment skips them; fixed-port registration refuses
them even with --force. Prune stale shares before reusing their ports.

A live route whose recorded directory no longer exists is reported and kept,
never signaled: its process still runs, so stop that process yourself or take
the route over with portless run --force.

${colors.bold("Usage:")}
  ${colors.cyan("portless prune")}
  ${colors.cyan("portless prune --force")}     Send SIGKILL instead of SIGTERM

${colors.bold("Options:")}
  --force                Send SIGKILL instead of SIGTERM
  --help, -h             Show this help
`);
}

async function handlePrune(args: string[]): Promise<void> {
  const forceKill = parseCommandArgs("prune", args.slice(1), PRUNE_FLAG_SPEC, 0).has("--force");

  const { dir } = await discoverState();
  const store = new RouteStore(dir);

  const unsafe = store.untrustedReason();
  if (unsafe) {
    console.error(colors.red(`Cannot prune routes recorded in ${dir}: ${unsafe}`));
    console.error(colors.blue("Nothing was signaled."));
    process.exit(1);
  }

  const { stale, missingDir } = store.inspectForPrune();
  const printMissingDirRoutes = () => {
    for (const route of missingDir) {
      console.log(
        `  ${route.hostname} :${route.port} - directory ${route.cwd} no longer exists, but PID ${route.pid} is still running; route kept. Stop that process, or take over the route with portless run --force`
      );
    }
  };
  if (stale.length === 0 && missingDir.length === 0) {
    console.log("No orphaned routes found.");
    return;
  }
  if (stale.length === 0) {
    printMissingDirRoutes();
    console.log(
      `\nNo stale routes. ${missingDir.length} running ${missingDir.length === 1 ? "route has" : "routes have"} a missing directory and ${missingDir.length === 1 ? "was" : "were"} kept.`
    );
    return;
  }

  let pruned = 0;
  let skipped = 0;
  const signal = forceKill ? "SIGKILL" : "SIGTERM";
  const stops = await stopRecordedGroups(stale, signal);
  for (const route of stale) {
    const pgid = route.childPgid;
    const stop = pgid === undefined ? undefined : stops.get(pgid);
    if (stop?.state === "survived") {
      if (stop.survivor) store.recordStaleOrphan(route, stop.survivor.pid, stop.survivor.startTime);
      skipped++;
      console.log(
        `  ${route.hostname} :${route.port} - process group ${pgid} did not exit${
          forceKill
            ? " after SIGKILL; route kept"
            : "; route kept. Retry with portless prune --force"
        }`
      );
      continue;
    }
    if (stop?.state === "unverified") {
      const leaderGone = pgid !== undefined && !isPidAlive(pgid);
      const holder = leaderGone
        ? findPidsOnPort(route.port).find((pid) => getProcessGroupId(pid) === pgid)
        : undefined;
      const holderStartTime = holder === undefined ? null : getProcessStartTime(holder);
      const recorded =
        holder !== undefined &&
        holderStartTime !== null &&
        store.recordStaleOrphan(route, holder, holderStartTime);
      skipped++;
      console.log(
        recorded
          ? `  ${route.hostname} :${route.port} - process group ${pgid} outlived its leader; route kept and process ${holder} recorded. Retry with portless prune --force`
          : `  ${route.hostname} :${route.port} - process group ${pgid} could not be verified; route kept and nothing was killed`
      );
      continue;
    }
    const inspected = inspectRecordedTunnels(route);
    if (inspected.unverified.length > 0) {
      for (const { spec, pid } of inspected.unverified) {
        console.log(
          `  ${route.hostname} :${route.port} - ${spec.label} tunnel (pid ${pid}) could not be verified; route kept and nothing was killed`
        );
      }
      skipped++;
      continue;
    }
    const holders = findPidsOnPort(route.port);
    const held = holders.length > 0 || (await isPortListening(route.port, route.bindHost));
    const tsRecord = tailscaleShareFromRoute(route);
    const removal = store.removeStaleRouteWithShare(route.hostname, route.pid, (rec) =>
      unshare(rec, { ignoreMissing: true })
    );
    if (removal.pendingClaim) {
      console.log(
        `  ${route.hostname} :${route.port} - tailscale share replacement in progress; route kept`
      );
      skipped++;
      continue;
    }
    if (removal.error) {
      const shareLabel = tsRecord ? describeTailscaleShare(tsRecord) : "tailscale share";
      console.warn(
        colors.yellow(
          `  ${route.hostname} - could not remove ${shareLabel}; route kept. Retry with portless prune`
        )
      );
      skipped++;
      continue;
    }
    if (!removal.removed) {
      console.log(
        `  ${route.hostname} :${route.port} - route changed or owner is alive; route kept`
      );
      skipped++;
      continue;
    }
    pruned++;
    const holder = holders.length > 0 ? `PID ${holders.join(", ")}` : "another process";
    console.log(
      `  ${route.hostname} :${route.port} - route removed${held ? `; ${holder} still holds the port and was not killed` : ""}`
    );
    if (removal.unshared)
      console.log(`  ${route.hostname} - removed ${describeTailscaleShare(removal.unshared)}`);
    for (const { spec, pid, tree } of inspected.matched) {
      stopTunnelPid(pid, { tree });
      console.log(`  ${route.hostname} - stopped ${spec.label} tunnel`);
    }
  }

  let killed = 0;
  for (const [pgid, stop] of stops) {
    if (stop.state !== "stopped" || !stop.signaled) continue;
    killed++;
    console.log(`  killed process group ${pgid} (${signal})`);
  }
  const routeWord = pruned === 1 ? "route" : "routes";
  const procWord = killed === 1 ? "process" : "processes";
  const skippedSummary =
    skipped === 0 ? "" : `, skipped ${skipped} ${skipped === 1 ? "route" : "routes"}`;
  if (missingDir.length > 0) printMissingDirRoutes();
  const missingSummary =
    missingDir.length === 0
      ? ""
      : `, ${missingDir.length} running ${missingDir.length === 1 ? "route" : "routes"} with a missing directory kept`;
  console.log(
    colors.green(
      `\nPruned ${pruned} stale ${routeWord}, killed ${killed} orphaned ${procWord}${skippedSummary}${missingSummary}.`
    )
  );
}

async function handleList(args: string[]): Promise<void> {
  const json = parseCommandArgs("list", args.slice(1), LIST_FLAG_SPEC, 0).has("--json");
  const { dir, port, tls } = await discoverState();
  const store = new RouteStore(dir);
  listRoutes(store, port, tls, json);
}

function printListHelp(): void {
  console.log(`
${colors.bold("portless list")} - Show active routes and their uptime.

${colors.bold("Usage:")}
  ${colors.cyan("portless list [--json]")}

${colors.bold("Options:")}
  --json                 Print routes as JSON, including upstream settings, the route origin (cwd, worktreeRoot, branch), and a missing directory state when set
  --help, -h             Show this help
`);
}

function printGetHelp(): void {
  console.log(`
${colors.bold("portless get")} - Print the URL for a service.

${colors.bold("Usage:")}
  ${colors.cyan("portless get <name> [--running] [--no-worktree] [--json]")}

Uses the worktree config in the current directory, including workspace defaults,
not the named app's package. Run from the target package for its per-app options.
Invalid config fails instead of printing a guessed URL.
PORTLESS_PREFIX="" skips worktree naming.

  BACKEND_URL=$(portless get backend)

${colors.bold("Options:")}
  --running              Require an active route; exit 1 with no stdout if none matches, or exit 3 if routes or config cannot be read. A live route whose recorded directory is gone still counts as active; check state in --json
  --no-worktree          Skip config loading and worktree naming
  --json                 Print name, hostname, URL, and active route details as JSON
  --help, -h             Show this help

${colors.bold("Examples:")}
  portless get backend                  # -> https://backend.localhost
  portless get backend                  # in worktree -> https://auth.backend.localhost
  portless get backend --no-worktree    # -> https://backend.localhost (skip worktree)
  portless get backend --running        # exit 1 if inactive, 3 if state or config cannot be read
`);
}

async function handleGet(args: string[]): Promise<void> {
  const parsed = parseCommandArgs("get", args.slice(1), GET_FLAG_SPEC, 1);
  const name = parsed.positionals[0];
  if (!name) {
    throw new UsageError("Missing service name.", [
      "Usage:",
      "  portless get <name>",
      "Example:",
      "  portless get backend",
    ]);
  }

  const skipWorktree = parsed.has("--no-worktree");
  const json = parsed.has("--json");
  const requireRunning = parsed.has("--running");
  let hostname = "";
  let url = "";
  let activeRoute: RouteMapping | undefined;
  try {
    const appConfig = skipWorktree
      ? null
      : loadAppConfig(process.cwd(), { throwOnInvalid: requireRunning });
    const worktree = resolveWorktreeNaming({
      config: appConfig?.worktree,
      override: skipWorktree ? null : undefined,
    });
    const { dir, port, tls, tlds } = await discoverState();
    const appTlds = selectAppTlds(tlds, requestedTldsFromEnv());
    hostname = buildHostnames({ baseName: name, naming: worktree }, appTlds)[0]!;
    url = formatUrl(hostname, port, tls);
    if (requireRunning) {
      activeRoute = new RouteStore(dir).findActiveRoute(hostname);
    } else if (json) {
      try {
        activeRoute = new RouteStore(dir, { onWarning: () => {} }).findActiveRoute(hostname);
      } catch {
        activeRoute = undefined;
      }
    }
  } catch (err) {
    if (requireRunning && !(err instanceof UsageError)) {
      console.error(colors.red("Error:"), err instanceof Error ? err.message : String(err));
      process.exit(3);
    }
    throw err;
  }
  if (requireRunning && !activeRoute) {
    console.error(colors.red(`No active route for ${hostname}`));
    process.exit(1);
  }
  const routeDetails = activeRoute
    ? {
        port: activeRoute.port,
        ...(activeRoute.cwd ? { cwd: activeRoute.cwd } : {}),
        ...(activeRoute.worktreeRoot ? { worktreeRoot: activeRoute.worktreeRoot } : {}),
        ...(activeRoute.branch ? { branch: activeRoute.branch } : {}),
        ...(classifyRoute(activeRoute) === "live-missing-dir"
          ? { state: "live-missing-dir" as const }
          : {}),
        ...(activeRoute.lazy ? { lazy: lazyRouteState(activeRoute) } : {}),
      }
    : {};
  // Print bare URL to stdout so it works in $(portless get <name>)
  process.stdout.write(
    (json ? JSON.stringify({ name, hostname, url, ...routeDetails }) : url) + "\n"
  );
}

function printEnvHelp(): void {
  console.log(`
${colors.bold("portless env")} - Print environment variables for sibling processes.

${colors.bold("Usage:")}
  ${colors.cyan("portless env [name]")}
  ${colors.cyan("portless env VAR=name [VAR=name...]")}

Prints shell export lines for processes that run outside portless run, such as
Vitest, Playwright, or a local script. Load them with eval.

Exports NODE_EXTRA_CA_CERTS when the proxy serves HTTPS, merged with any existing
NODE_EXTRA_CA_CERTS bundle, plus PORTLESS_LAN=1 in LAN mode. A name argument also
exports PORTLESS_URL, worktree-aware unless you pass --no-worktree. Each VAR=name
pair resolves a worktree-aware service URL into the variable you name. Names use
the worktree config in the current directory, including workspace defaults.

${colors.bold("Options:")}
  --no-worktree          Skip config loading and worktree naming
  --json                 Print the same variables as JSON
  --help, -h             Show this help

${colors.bold("Examples:")}
  eval "$(portless env)"                          # CA trust, plus PORTLESS_LAN=1 in LAN mode
  eval "$(portless env myapp)"                    # also PORTLESS_URL
  eval "$(portless env APP_URL=web API_URL=api)"  # resolve service URLs into your own names
  portless env myapp --json                       # the same variables as JSON
`);
}

async function handleEnv(args: string[]): Promise<void> {
  const parsed = parseCommandArgs("env", args.slice(1), ENV_FLAG_SPEC);
  const skipWorktree = parsed.has("--no-worktree");
  const json = parsed.has("--json");

  let name: string | undefined;
  const mappings: { variable: string; service: string }[] = [];
  for (const target of parsed.positionals) {
    const separator = target.indexOf("=");
    if (separator === -1) {
      if (name !== undefined) {
        throw new UsageError(
          "Only one bare service name is allowed. Use VAR=name to map multiple services.",
          ["  portless env APP_URL=web API_URL=api"]
        );
      }
      if (target.trim().length === 0) {
        throw new UsageError("Missing service name.", ["See: portless env --help"]);
      }
      name = target.trim();
      continue;
    }
    const variable = target.slice(0, separator);
    const service = target.slice(separator + 1);
    if (!isValidEnvVarName(variable)) {
      throw new UsageError(
        `Invalid environment variable name "${variable}". Names must start with a letter or underscore and contain only letters, digits, and underscores.`,
        ["See: portless env --help"]
      );
    }
    if (service.trim().length === 0) {
      throw new UsageError(`Missing service name in "${target}".`, [
        "Expected VAR=name, for example:",
        "  portless env APP_URL=web",
      ]);
    }
    mappings.push({ variable, service: service.trim() });
  }

  const { dir, port, tls, tlds, lanMode } = await discoverState();
  const appTlds = selectAppTlds(tlds, requestedTldsFromEnv());
  const hasTargets = name !== undefined || mappings.length > 0;
  const appConfig = hasTargets && !skipWorktree ? loadAppConfig() : null;
  const worktree = hasTargets
    ? resolveWorktreeNaming({
        config: appConfig?.worktree,
        override: skipWorktree ? null : undefined,
      })
    : null;
  const urlFor = (service: string): string => {
    const hostname = buildHostnames({ baseName: service, naming: worktree }, appTlds)[0]!;
    return formatUrl(hostname, port, tls);
  };

  const namedUrls: Record<string, string> = Object.create(null);
  for (const { variable, service } of mappings) {
    Object.defineProperty(namedUrls, variable, {
      value: urlFor(service),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  const built = childEnv(
    {
      url: name === undefined ? undefined : urlFor(name),
      namedUrls,
      lan: lanMode,
    },
    { caPath: tls ? path.join(dir, "ca.pem") : undefined }
  );
  const output = json ? `${JSON.stringify(built.env, null, 2)}\n` : formatShellExports(built.env);
  process.stdout.write(output);
}

function printAliasHelp(): void {
  console.log(`
${colors.bold("portless alias")} - Register a static route for services not managed by portless.

${colors.bold("Usage:")}
  ${colors.cyan("portless alias <name> <port>")}                 Register a route
  ${colors.cyan("portless alias <name> <port> --upstream https")}  Use HTTPS to the local backend
  ${colors.cyan("portless alias --remove <name>")}               Remove static routes, preserve process-owned routes
  ${colors.cyan("portless alias <name> <port> --force")}          Take over a running app's route

${colors.bold("Options:")}
  --force                   Take over a running app's route and stop the app
  --tld <tld>               Only these TLDs (repeatable, comma-separated); adding needs configured ones
  --upstream <value>        https, https://<host>[:<port>], or http://<host>[:<port>]
  --help, -h                Show this help

--remove also removes the name on TLDs the proxy no longer serves, taking the
last label of such a hostname as its TLD. For a former multi-segment TLD, pass
--tld or the full hostname.

Registering a name that already has an alias replaces that alias, including
its upstream, without --force.

On macOS and Linux, portless exits with the reason when another user owns or
can write to the state directory.

The positional port always dials loopback. The value "https" enables TLS and
preserves Host. An "https://" authority enables TLS and overrides Host with the full
authority, including its optional port. SNI uses a DNS hostname without the port;
IP addresses are not sent as SNI. An "http://" authority overrides Host without TLS.
Upstream TLS connects only to an
HTTP/1.1 backend on loopback. Certificate verification is disabled, so backend
identity is not authenticated, including through an SSH tunnel. This does not change
client-facing proxy TLS. Authorities accept only a hostname or IP with an optional
port, without credentials, paths, queries, fragments, or whitespace. Restart the
proxy daemon after upgrading.

${colors.bold("Examples:")}
  portless alias my-postgres 5432      # -> https://my-postgres.localhost
  portless alias redis 6379            # -> https://redis.localhost
  portless alias redis 6379 --tld test # -> https://redis.test only
  portless alias api 8080 --upstream https://api.internal
  portless alias --remove my-postgres  # Remove the alias
`);
}

async function handleAlias(args: string[]): Promise<void> {
  const helpIsUpstreamValue = args.some(
    (arg, index) => arg === "--upstream" && ["--help", "-h"].includes(args[index + 1] ?? "")
  );
  if (hasHelpFlag(args) && !helpIsUpstreamValue) {
    printAliasHelp();
    return;
  }
  const parsed = parseCommandArgs("alias", args.slice(1), ALIAS_FLAG_SPEC, 2);
  const isRemove = parsed.has("--remove");
  const removeName = parsed.value("--remove");
  const [aliasName, aliasPortValue] = parsed.positionals;
  const usageHints = [
    "Usage:",
    "  portless alias <name> <port>",
    "  portless alias --remove <name>",
    "Example:",
    "  portless alias my-postgres 5432",
  ];
  if (isRemove && parsed.has("--force")) {
    throw new UsageError("--force cannot be used with --remove.", usageHints);
  }
  if (isRemove && parsed.positionals.length > 0) {
    throw new UsageError(`Unexpected argument "${parsed.positionals[0]}" for portless alias.`, [
      "See: portless alias --help",
    ]);
  }
  if (!isRemove && !aliasName) throw new UsageError("Missing alias name.", usageHints);
  if (!isRemove && !aliasPortValue) throw new UsageError("Missing port.", usageHints);
  const removeValues = parsed.values("--remove");
  if (removeValues.length > 1) {
    throw new UsageError("--remove may be specified only once.", ["See: portless alias --help"]);
  }
  const upstreamValues = parsed.values("--upstream");
  if (upstreamValues.length > 1) {
    throw new UsageError("--upstream may be specified only once.", ["See: portless alias --help"]);
  }
  if (isRemove && upstreamValues.length > 0) {
    throw new UsageError("--upstream can only be used when adding an alias.", [
      "See: portless alias --help",
    ]);
  }
  let upstream: AliasUpstream | undefined;
  if (upstreamValues.length === 1) {
    try {
      upstream = parseAliasUpstream(upstreamValues[0]!);
    } catch (err) {
      throw new UsageError(`Invalid --upstream value. ${(err as Error).message}`, [
        "See: portless alias --help",
      ]);
    }
  }

  const tldFlagValues = parsed.values("--tld");
  if (tldFlagValues.some((value) => !value.trim())) {
    throw new UsageError("--tld requires a TLD value.", ["See: portless alias --help"]);
  }
  let targetTlds: string[] | undefined;
  if (tldFlagValues.length > 0) {
    try {
      targetTlds = [...new Set(tldFlagValues.flatMap((value) => parseTldList(value)))];
    } catch (err) {
      throw new UsageError((err as Error).message, ["See: portless alias --help"]);
    }
  }
  const port = aliasPortValue ? parsePort(aliasPortValue) : null;
  if (!isRemove && port === null) {
    throw new UsageError(`Invalid port "${aliasPortValue}". Must be 1-65535.`, usageHints);
  }

  const { dir, tlds, port: proxyPort, tls, lanMode } = await discoverState();
  if (targetTlds && !isRemove) {
    const unconfigured = targetTlds.find((tld) => !tlds.includes(tld));
    if (unconfigured) {
      console.error(
        colors.red(`Error: TLD "${unconfigured}" is not configured (${tlds.join(", ")}).`)
      );
      process.exit(1);
    }
  }
  const store = new RouteStore(dir, {
    onWarning: (msg) => console.warn(colors.yellow(msg)),
  });
  store.recoverCorruptRoutesFile();

  if (isRemove) {
    const hostnames =
      targetTlds && !targetTlds.some((tld) => tlds.includes(tld))
        ? []
        : buildHostnames(removeName!, tlds, targetTlds);
    const aliases = store
      .loadRoutes()
      .filter((route) => {
        if (route.pid !== 0) return false;
        const tld = aliasRouteTld(route.hostname, [...tlds, ...(targetTlds ?? [])]);
        if (tlds.includes(tld)) return hostnames.includes(route.hostname);
        return (
          (!targetTlds || targetTlds.includes(tld)) &&
          route.hostname === `${stripTld(removeName!, [...tlds, tld])}.${tld}`
        );
      })
      .map((route) => route.hostname);
    if (aliases.length === 0) {
      console.error(colors.red(`Error: No alias found for "${removeName}".`));
      process.exit(1);
    }
    // Owner pid 0: a hostname re-registered by a live app since loadRoutes survives.
    try {
      store.remove(aliases, 0);
    } catch (error) {
      void error;
    }
    console.log(colors.green(`Removed alias: ${aliases.join(", ")}`));
    return;
  }

  const hostnames = buildHostnames(aliasName!, tlds, targetTlds);
  await store.register({
    hostnames,
    pid: 0,
    port: port!,
    force: parsed.has("--force"),
    upstream,
  });
  console.log(colors.green(`Alias registered: ${hostnames.join(", ")} -> 127.0.0.1:${port}`));
  const trigger =
    new ProxyState(dir).readPort() === null ? async () => "absent" as const : undefined;
  // Awaited: this command exits, and a warning printed after exit reaches nobody.
  await reportHostsSyncHere(hostnames, proxyPort, tls, lanMode, trigger);
}

function printHostsHelp(): void {
  console.log(`
${colors.bold("portless hosts")} - Manage ${HOSTS_DISPLAY} entries for .localhost subdomains.

Safari relies on the system DNS resolver, which may not handle .localhost
subdomains. This command reconciles portless-managed entries in ${HOSTS_DISPLAY}.

${colors.bold("Usage:")}
  ${colors.cyan("portless hosts sync")}    Reconcile current routes with ${HOSTS_DISPLAY}
  ${colors.cyan("portless hosts clean")}   Remove portless entries from ${HOSTS_DISPLAY}

${colors.bold("Auto-sync:")}
  The proxy updates ${HOSTS_DISPLAY} for route hostnames by default.
  Disable hosts sync with PORTLESS_SYNC_HOSTS=0. If a route hostname
  will not resolve, the command that registered it warns instead of failing.

${colors.bold("Safety:")}
  Sync removes stale entries when there are no routes. It requires a successful
  hosts-file read before writing and verifies every atomic write. Malformed
  # portless-start or # portless-end blocks fail with a nonzero exit and must
  be removed manually. Other failures use the elevated privileges or error path.
`);
}

async function handleHosts(args: string[]): Promise<void> {
  if (!args[1]) {
    printHostsHelp();
    return;
  }

  if (args[1] !== "sync" && args[1] !== "clean") {
    throw new UsageError(`Unknown hosts subcommand "${args[1]}".`, ["See: portless hosts --help"]);
  }
  parseCommandArgs(`hosts ${args[1]}`, args.slice(2), {}, 0);

  if (args[1] === "clean") {
    const result = cleanHostsFile();
    if (result.action !== "failed") {
      console.log(colors.green(`Removed portless entries from ${HOSTS_DISPLAY}.`));
      return;
    }
    if (result.block === "malformed") {
      console.error(colors.red(malformedHostsMessage()));
      process.exit(1);
      return;
    }

    if (!isWindows && process.getuid?.() !== 0 && runHostsCleanWithSudo()) return;

    console.error(
      colors.red(`Failed to update ${HOSTS_DISPLAY}${isWindows ? " (run as Administrator)." : "."}`)
    );
    process.exit(1);
    return;
  }

  const { dir } = await discoverState();
  const store = new RouteStore(dir);

  const unsafe = store.untrustedReason();
  if (unsafe) {
    console.error(colors.red(`Cannot sync hosts from routes recorded in ${dir}: ${unsafe}`));
    process.exit(1);
  }

  const routes = store.loadTrustedRoutes();
  const hostnames = routes.map((r) => r.hostname);
  const hostsResult = syncHostsFile(hostnames);
  if (hostsResult.action !== "failed") {
    if (hostnames.length === 0) {
      console.log(colors.green(`No stale portless entries remain in ${HOSTS_DISPLAY}.`));
      return;
    }
    console.log(colors.green(`Synced ${hostnames.length} hostname(s) to ${HOSTS_DISPLAY}:`));
    for (const h of hostnames) {
      console.log(colors.cyan(`  127.0.0.1 ${h}`));
    }
    return;
  }
  if (hostsResult.block === "malformed") {
    console.error(colors.red(malformedHostsMessage()));
    process.exit(1);
    return;
  }

  if (!isWindows && process.getuid?.() !== 0) {
    console.log(
      colors.yellow(`Writing to ${HOSTS_DISPLAY} requires elevated privileges. Requesting sudo...`)
    );
    const result = spawnSync(
      "sudo",
      ["env", ...collectPortlessEnvArgs(), process.execPath, getEntryScript(), "hosts", "sync"],
      {
        stdio: "inherit",
        timeout: SUDO_SPAWN_TIMEOUT_MS,
      }
    );
    if (result.status === 0) return;
  }

  console.error(
    colors.red(`Failed to update ${HOSTS_DISPLAY}${isWindows ? " (run as Administrator)." : "."}`)
  );
  process.exit(1);
}

type DoctorStatus = "ok" | "warn" | "fail" | "info";

type DoctorFinding = {
  status: DoctorStatus;
  message: string;
  hint?: string;
};

function colorDoctorStatus(status: DoctorStatus): (value: string) => string {
  if (status === "fail") return colors.red;
  if (status === "warn") return colors.yellow;
  if (status === "ok") return colors.green;
  return colors.gray;
}

function printDoctorFinding(finding: DoctorFinding): void {
  const status = finding.status.padEnd(5);
  console.log(`${colorDoctorStatus(finding.status)(status)} ${finding.message}`);
  if (finding.hint) {
    console.log(colors.gray(`      ${finding.hint}`));
  }
}

function isProcessAliveForDoctor(pid: number): boolean {
  if (pid <= 0) return true;
  return isPidAlive(pid);
}

function checkPathWritable(targetPath: string): boolean {
  try {
    fs.accessSync(targetPath, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function findExistingAncestor(targetPath: string): string | null {
  let current = targetPath;
  for (;;) {
    if (fs.existsSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function checkCommandAvailable(command: string, args: string[]): boolean {
  const result = spawnSync(command, args, {
    stdio: "ignore",
    timeout: 3000,
    windowsHide: true,
  });
  return !result.error && (result.status === 0 || result.status === null);
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function isValidTcpPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function doctorProxyStartHint(proxyPort: number, tls: boolean): string {
  const defaultPort = getDefaultPort(tls);
  const portArgs = proxyPort === defaultPort ? "" : ` -p ${proxyPort}`;
  const tlsArgs = tls ? "" : " --no-tls";
  return `Run: portless proxy start${portArgs}${tlsArgs}`;
}

function printDoctorHelp(): void {
  console.log(`
${colors.bold("portless doctor")} - Check local portless health and print suggested fixes.

${colors.bold("Usage:")}
  ${colors.cyan("portless doctor [--json] [--lan] [--ip <address>]")}

Checks Node.js, the state directory, proxy liveness, route entries, HTTPS CA
trust, hostname resolution, and LAN mode prerequisites. It does not start,
stop, clean, prune, trust, or modify portless state.

${colors.bold("Options:")}
  --json                 Print the report as JSON
  --lan                  Check LAN mode prerequisites even if the proxy is not in LAN mode
  --ip <address>         Same as --lan; the address must be a valid IP
  --help, -h             Show this help

${colors.bold("Exit codes:")}
  0                      No failures; warnings do not affect the exit code
  1                      One or more failures
  2                      Invalid arguments
`);
}

async function handleDoctor(args: string[]): Promise<void> {
  const parsed = parseCommandArgs("doctor", args.slice(1), DOCTOR_FLAG_SPEC, 0);
  applyLanFlags(parsed);
  const json = parsed.has("--json");

  const findings: DoctorFinding[] = [];
  const add = (status: DoctorStatus, message: string, hint?: string) => {
    findings.push({ status, message, hint });
  };

  let inspection: ProxyInspection;
  try {
    inspection = await inspectProxy();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    add("fail", `Could not discover portless state: ${message}`);
    const fallbackPort = getDefaultPort(!isHttpsEnvDisabled());
    inspection = {
      running: false,
      pid: null,
      port: fallbackPort,
      settings: new ProxyState(resolveStateDir()).read(),
      stateDir: resolveStateDir(),
      intendedPort: fallbackPort,
      occupantPid: null,
      occupantIsPortless: null,
    };
  }

  const stateDir = inspection.stateDir ?? resolveStateDir();
  const settings = inspection.settings;
  const store = new RouteStore(stateDir, { onWarning: (msg) => add("warn", msg) });
  const proxyState = new ProxyState(stateDir);
  const proxyRunning = inspection.running;
  const foreignPortlessOccupant = !proxyRunning && inspection.occupantIsPortless === true;
  const hasSavedSession = hasRecoverableSession(settings);
  const configuredTls = hasSavedSession ? settings.tls : !isHttpsEnvDisabled();
  const configuredPort = hasSavedSession ? inspection.port : getDefaultPort(configuredTls);
  const portListening = !proxyRunning && inspection.occupantIsPortless === false;
  const stateKnown = proxyRunning || foreignPortlessOccupant || hasSavedSession;
  const proxyPort = stateKnown ? inspection.port : configuredPort;
  const proxyTls = stateKnown ? settings.tls : configuredTls;
  const currentProxyStateIsHttp = (proxyRunning || portListening || hasSavedSession) && !proxyTls;
  const proxyUsesCustomCert = proxyTls && settings.customCert;
  const stateExists = fs.existsSync(stateDir);
  const recordedLanIp = proxyRunning ? settings.lanIp : null;

  const version = __VERSION__;
  const nodeVersion = process.versions.node;
  const platform = `${process.platform} ${process.arch}`;
  const proxyTarget = formatUrl("127.0.0.1", proxyPort, proxyTls);
  const mode = `${proxyTls ? "HTTPS" : "HTTP"}, ${formatTldList(settings.tlds)}${settings.lanIp !== null ? ", LAN" : ""}`;

  if (!json) {
    console.log(colors.blue.bold("\nportless doctor\n"));
    console.log(`Version: ${version}`);
    console.log(`Node.js: ${nodeVersion}`);
    console.log(`Platform: ${platform}`);
    console.log(`State dir: ${stateDir}`);
    console.log(`Proxy target: ${proxyTarget}`);
    console.log(`Mode: ${mode}`);
    console.log("");
  }

  const nodeMajor = parseInt(process.versions.node.split(".")[0], 10);
  if (nodeMajor >= 24) {
    add("ok", `Node.js ${process.versions.node} satisfies portless requirements.`);
  } else {
    add("fail", `Node.js ${process.versions.node} is unsupported.`, "Install Node.js 24 or newer.");
  }

  const caps = getPlatformCapabilities();
  if (!caps.supported) {
    add(
      "warn",
      `Platform ${process.platform} is outside the supported OS list (${SUPPORTED_PLATFORMS.join(", ")}).`,
      "Use --no-tls or configure CA trust manually."
    );
  }

  if (stateExists) {
    try {
      const stat = fs.statSync(stateDir);
      if (!stat.isDirectory()) {
        add("fail", `State path exists but is not a directory: ${stateDir}`);
      } else if (checkPathWritable(stateDir)) {
        add("ok", `State directory is writable: ${stateDir}`);
      } else {
        add("fail", `State directory is not writable: ${stateDir}`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      add("fail", `Could not inspect state directory: ${message}`);
    }
  } else {
    const ancestor = findExistingAncestor(path.dirname(stateDir));
    if (!ancestor) {
      add("fail", `State directory does not exist and no writable ancestor was found: ${stateDir}`);
    } else {
      const ancestorStat = fs.statSync(ancestor);
      if (!ancestorStat.isDirectory()) {
        add("fail", `State directory does not exist and ancestor is not a directory: ${ancestor}`);
      } else if (checkPathWritable(ancestor)) {
        add("info", `State directory has not been created yet: ${stateDir}`);
      } else {
        add("fail", `State directory does not exist and ancestor is not writable: ${ancestor}`);
      }
    }
  }

  if (foreignPortlessOccupant) {
    add(
      "fail",
      `Port ${proxyPort} is in use by another portless proxy from a different state directory.`,
      "Stop that proxy, or start this one on another port."
    );
  } else if (proxyRunning) {
    add("ok", `Proxy is responding on port ${proxyPort}.`);
  } else if (portListening) {
    const pid = findPidOnPort(proxyPort);
    add(
      "fail",
      `Port ${proxyPort} is in use, but it is not a portless proxy.`,
      pid ? `Process on port: PID ${pid}` : "Could not identify the process holding the port."
    );
  } else {
    add(
      "warn",
      `Proxy is not running on port ${proxyPort}.`,
      doctorProxyStartHint(proxyPort, proxyTls)
    );
  }

  if (proxyState.hasPidFile()) {
    try {
      const rawPid = proxyState.readRawPid() ?? "";
      const pid = parseInt(rawPid, 10);
      if (isNaN(pid) || pid <= 0) {
        add("fail", `Proxy PID file is invalid: ${proxyState.pidPath}`);
      } else if (!isProcessAliveForDoctor(pid)) {
        add("warn", `Proxy PID file is stale: ${pid}`, "Run: portless proxy stop");
      } else if (!proxyRunning) {
        add(
          "warn",
          `Proxy PID file points to PID ${pid}, but no portless proxy is responding on port ${proxyPort}.`,
          "Run: portless proxy stop"
        );
      } else {
        const portPid = findPidOnPort(proxyPort);
        if (portPid !== null && portPid !== pid) {
          add(
            "warn",
            `Proxy PID file points to PID ${pid}, but port ${proxyPort} is owned by PID ${portPid}.`,
            "Run: portless proxy stop"
          );
        } else {
          add("ok", `Proxy PID file points to the responding proxy process: ${pid}`);
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      add("fail", `Could not read proxy PID file: ${message}`);
    }
  } else if (proxyRunning) {
    add("warn", `Proxy is running but the PID file is missing: ${proxyState.pidPath}`);
  }

  if (proxyUsesCustomCert) {
    add("ok", "Proxy is configured with a custom TLS certificate.");
  } else if (proxyTls || (!currentProxyStateIsHttp && !isHttpsEnvDisabled())) {
    if (checkCommandAvailable("openssl", ["version"])) {
      add("ok", "OpenSSL is available for certificate generation.");
    } else {
      add(
        "fail",
        "OpenSSL is not available on PATH.",
        isWindows
          ? "Install OpenSSL or add Git for Windows OpenSSL to PATH."
          : "Install OpenSSL with your system package manager."
      );
    }
  } else {
    add("info", "HTTPS is disabled, so OpenSSL is not required for this run.");
  }

  if (proxyTls && proxyUsesCustomCert) {
    add("info", "Generated local CA is not required for custom TLS certificates.");
  } else if (proxyTls) {
    const caPath = path.join(stateDir, "ca.pem");
    if (fs.existsSync(caPath)) {
      const trust = inspectTrust(stateDir);
      if (trust.state === "trusted") {
        add("ok", "Local CA is trusted by the OS trust store.");
      } else if (trust.stores.system === "trusted") {
        add(
          "warn",
          "Local CA is trusted by the OS store, but browser NSS trust is incomplete.",
          trust.hint ?? "Run: portless trust"
        );
      } else if (trust.stores.system === "unavailable") {
        add(
          "warn",
          trust.error ?? "Local CA exists, but automatic OS trust installation is unavailable.",
          trust.hint
        );
      } else {
        add(
          "warn",
          "Local CA exists but is not trusted by the OS trust store.",
          trust.hint ?? "Run: portless trust"
        );
      }
    } else if (proxyRunning) {
      add("warn", `Generated CA file is missing: ${caPath}`);
    } else {
      add("info", "Local CA has not been generated yet.");
    }
  } else {
    add("info", "HTTPS is disabled for the current proxy state.");
  }

  if (!proxyUsesCustomCert) {
    const constraintState = caNameConstraints(stateDir);
    if (constraintState === "unconstrained") {
      add(
        "warn",
        "Local CA has no name constraints, so it can sign certificates for any hostname.",
        "Run: portless trust --rotate"
      );
    } else if (constraintState === "unknown") {
      add("warn", "Could not inspect local CA name constraints.", "Run: portless trust --rotate");
    }
  }

  let rawRoutes: RouteMapping[] = [];
  try {
    rawRoutes = store.loadRoutes({ includeStale: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    add("fail", `Could not read routes: ${message}`);
  }

  const liveRoutes = rawRoutes.filter(
    (route) => route.pid === 0 || isProcessAliveForDoctor(route.pid)
  );
  const staleRoutes = rawRoutes.filter(
    (route) => route.pid !== 0 && !isProcessAliveForDoctor(route.pid)
  );
  if (rawRoutes.length === 0) {
    add("info", "No routes are registered.");
  } else if (staleRoutes.length === 0) {
    add("ok", `Routes: ${pluralize(liveRoutes.length, "active route")}.`);
  } else {
    add(
      "warn",
      `Routes: ${pluralize(liveRoutes.length, "active route")}, ${pluralize(staleRoutes.length, "stale route")}.`,
      "Run: portless prune"
    );
  }

  for (const route of staleRoutes.slice(0, 5)) {
    add("warn", `Stale route ${route.hostname} is owned by exited PID ${route.pid}.`);
  }
  if (staleRoutes.length > 5) {
    add("warn", `${staleRoutes.length - 5} additional stale routes hidden.`);
  }

  const routePortChecks = await Promise.all(
    liveRoutes.map(async (route) => {
      const validPort = isValidTcpPort(route.port);
      return {
        route,
        invalidPort: !validPort,
        listening: validPort ? await isPortListening(route.port, route.bindHost) : false,
      };
    })
  );
  for (const { route, invalidPort, listening } of routePortChecks) {
    if (invalidPort) {
      add(
        "warn",
        `Route ${route.hostname} has invalid port ${route.port}.`,
        route.pid === 0 ? "Remove or recreate the alias." : "Run: portless prune"
      );
      continue;
    }
    if (listening) continue;
    add(
      "warn",
      `Route ${route.hostname} points to port ${route.port}, but nothing is listening there.`,
      route.pid === 0 ? "Remove the alias or start that service." : "The app may still be starting."
    );
  }

  if (settings.lanIp !== null || isLanEnvEnabled()) {
    const mdns = isMdnsSupported();
    const mdnsDaemonProblem = mdns.supported && getMdnsDaemonProblem();
    if (mdnsDaemonProblem) {
      add(
        "warn",
        `LAN mode is enabled but the mDNS daemon is unavailable, so .local names are not published: ${mdnsDaemonProblem}`,
        "Run: sudo systemctl enable --now avahi-daemon"
      );
    } else if (mdns.supported) {
      add("ok", "mDNS publishing support is available for LAN mode.");
    } else {
      add(
        "fail",
        `LAN mode is enabled but mDNS publishing is unavailable: ${mdns.reason}`,
        mdns.hint
      );
    }
    if (recordedLanIp) {
      add("ok", `LAN IP is recorded: ${recordedLanIp}`);
    } else {
      add("warn", "LAN mode is enabled but no LAN IP is recorded.");
    }
  } else if (liveRoutes.length > 0) {
    const managedHosts = new Set(getManagedHostnames());
    const resolutionChecks = await Promise.all(
      liveRoutes.map(async (route) => ({
        hostname: route.hostname,
        resolves: await checkHostResolution(route.hostname),
        managed: managedHosts.has(route.hostname),
      }))
    );
    const unresolved = resolutionChecks.filter((result) => !result.resolves);
    if (unresolved.length === 0) {
      add("ok", "Registered hostnames resolve through the system resolver.");
    } else {
      add(
        "warn",
        `${pluralize(unresolved.length, "hostname")} did not resolve through the system resolver.`,
        "Run: portless hosts sync"
      );
      for (const result of unresolved.slice(0, 5)) {
        const hostState = result.managed ? "present in hosts block" : "missing from hosts block";
        add("warn", `${result.hostname} is ${hostState}.`);
      }
    }
  }

  const failures = findings.filter((finding) => finding.status === "fail").length;
  const warnings = findings.filter((finding) => finding.status === "warn").length;

  if (json) {
    console.log(
      JSON.stringify({
        version,
        nodeVersion,
        platform,
        stateDir,
        proxyTarget,
        mode,
        findings,
        summary: { failures, warnings },
      })
    );
    if (failures > 0) process.exitCode = 1;
    return;
  }

  for (const finding of findings) {
    printDoctorFinding(finding);
  }
  console.log("");
  if (failures > 0) {
    console.log(
      colors.red(`Summary: ${pluralize(failures, "failure")}, ${pluralize(warnings, "warning")}.`)
    );
    process.exitCode = 1;
    return;
  }
  console.log(colors.green(`Summary: 0 failures, ${pluralize(warnings, "warning")}.`));
}

function printProxyHelp(): void {
  console.log(`
${colors.bold("portless proxy")} - Manage the portless proxy server.

${colors.bold("Usage:")}
  ${colors.cyan("portless proxy start")}                Start the HTTPS proxy on port 443 (daemon)
  ${colors.cyan("portless proxy start --no-tls")}       Start without HTTPS (port 80)
  ${colors.cyan("portless proxy start --lan")}          Enable LAN mode (mDNS, adds .local)
  ${colors.cyan("portless proxy start --bind-all")}     Listen on all interfaces and keep the TLD
  ${colors.cyan("portless proxy start --foreground")}   Start in foreground (for debugging)
  ${colors.cyan("portless proxy start -p 1355")}        Start on a custom port (also --port)
  ${colors.cyan("portless proxy start --unprivileged")}  Take the port without sudo
  ${colors.cyan("portless proxy start --https")}        Serve HTTPS, even with --unprivileged or PORTLESS_HTTPS=0 (not with --no-tls)
  ${colors.cyan("portless proxy start --no-http-redirect")}  Do not answer HTTP with a redirect to HTTPS
  ${colors.cyan("portless proxy start --redirect-port <port>")}  Redirect HTTP to HTTPS on this port (80 by default)
  ${colors.cyan("portless proxy start --cert <path> --key <path>")}  Use a custom certificate and key
  ${colors.cyan("portless proxy start --lan --ip <address>")}  Pin the LAN IP
  ${colors.cyan("portless proxy start --skip-trust")}   Do not add the CA to the system trust store
  ${colors.cyan("portless proxy start --idle-exit")}    Stop after the last app exits (default 5s, or saved wait)
  ${colors.cyan("portless proxy start --idle-exit --idle-exit-after 60")}  Wait 60s instead
  ${colors.cyan("portless proxy start --tld test")}     Use .test instead of .localhost
  ${colors.cyan("portless proxy start --tld localhost --tld test")}  Serve both TLDs
  ${colors.cyan("portless proxy start --tld dev.example.com")}  Use a multi-segment TLD (production parity)
  ${colors.cyan("portless proxy start --wildcard")}     Allow unregistered subdomains to fall back to parent (local only)
  ${colors.cyan("portless proxy status")}               Show whether the proxy is running and its settings
  ${colors.cyan("portless proxy status --json")}        The same as one line of JSON, for scripts
  ${colors.cyan("portless proxy stop")}                 Stop the proxy

${colors.bold("Status (--json):")}
  running            true when a portless proxy answers on its port
  pid                Proxy process id, or null when unreadable
  port               Proxy port while running, the intended port while stopped
  intendedPort       The port a start would take with the current settings
  tls                true when the proxy serves HTTPS
  tlds               TLDs the proxy serves, e.g. ["localhost"]
  lan                true in LAN mode
  unprivileged       true when the proxy takes its port without sudo
  bindAll            true when the proxy listens on all interfaces
  httpRedirectPort   Port that redirects HTTP to HTTPS, or null when off
  idleExit           Seconds without apps before an idle exit, or null when off
  stateDir           State directory (holds ca.pem when HTTPS is on)
  occupantPid        Process holding the port when it is not a portless proxy
  occupantIsPortless true, false, or null when the port is free

  Every field is always present. While the proxy is not running, the settings
  are null and port reports the intended port.

${colors.bold("Stop:")}
  Signals the recorded proxy only when nothing shows it is a different
  process from the one answering on the proxy port, and never from a state
  directory another user owns or can write to.

${colors.bold("State directory:")}
  The proxy exits instead of running on a state directory another user owns,
  can write to, or can redirect.

${colors.bold("Errors:")}
  Proxy errors include 404, 408 (request body stalled over 15s), 421, 502,
  503 (queue full or wait over 30s), 504 (no upstream headers within 120s
  after upload), and 508. Based on Accept, they return JSON (error, upstream,
  message) or HTML; app responses pass through unchanged.

${colors.bold("LAN mode (--lan):")}
  Without LAN mode, the proxy listens only on 127.0.0.1 and ::1.
  LAN mode explicitly binds the proxy to 0.0.0.0 and ::.
  Makes services accessible from other devices on the same WiFi network
  via mDNS (.local domains). Useful for testing on real mobile devices.
  Auto-detects your LAN IP and follows changes automatically, or use
  --ip to pin one.
  With --tld, .local names are announced over mDNS and the other TLDs
  resolve on this machine only.
  mDNS does not resolve wildcard subdomains, so --wildcard applies only to
  local clients; other devices reach explicitly registered routes.

${colors.bold("Bind-all mode (--bind-all):")}
  Listens on 0.0.0.0 and :: and accepts peers that are not this machine,
  such as Docker containers reaching the host through host-gateway.
  Keeps the configured TLD and does not publish mDNS records.
  Every route becomes reachable by any machine that can reach this host,
  so use it on trusted networks only.
  Stopped proxies keep the mode; use PORTLESS_BIND_ALL=0 to switch back.

${colors.bold("Unprivileged mode (--unprivileged):")}
  Takes the port without sudo, installs nothing, and never writes the hosts
  file. It binds 127.0.0.1 and ::1 when it can, and falls back to the
  wildcard address only when the loopback bind is refused, in which case it
  still serves loopback peers alone.
  Stopped proxies keep unprivileged mode and its HTTPS choice for auto-start
  and bare proxy start. Pass --unprivileged without --https, or pass --no-tls,
  to return to plain HTTP; use PORTLESS_UNPRIVILEGED=0 to switch back.

${colors.bold("HTTP redirect (--redirect-port, --no-http-redirect):")}
  With HTTPS, the proxy answers plain HTTP on port 80 by redirecting to
  HTTPS. --redirect-port moves that listener and --no-http-redirect turns it
  off. portless proxy stop forgets both, so the next start redirects on port 80.

${colors.bold("Idle exit (--idle-exit, --idle-exit-after):")}
  Stops the proxy after the last app exits, waiting 5 seconds by default,
  the remembered wait in proxy.state.json, or the given number of seconds
  (1 to ${MAX_IDLE_EXIT_SECONDS}). Idle exit keeps port, TLS, TLD, LAN,
  and redirect settings so the next portless run returns on the same URLs.
  Stopped proxies keep the mode and wait; use PORTLESS_IDLE_EXIT=0 to switch back.
`);
}

function printProxyStatusHelp(): void {
  console.log(`
${colors.bold("portless proxy status")} - Report the proxy without changing anything.

${colors.bold("Usage:")}
  ${colors.cyan("portless proxy status")}         Show whether the proxy is running and its settings
  ${colors.cyan("portless proxy status --json")}  Print the same report as one line of JSON

${colors.bold("Options:")}
  --json                 Print one line of JSON with every field present
  --help, -h             Show this help

Exits 0 whether the proxy is running or stopped, so scripts can read the
report without handling a missing proxy as an error.
`);
}

/** `portless proxy status [--json]`: report the proxy without changing anything. */
async function handleProxyStatus(args: string[]): Promise<void> {
  const rest = args.slice(2);
  if (rest.includes("--help") || rest.includes("-h")) {
    printProxyStatusHelp();
    return;
  }
  const parsed = parseCommandArgs("proxy status", rest, PROXY_STATUS_FLAG_SPEC, 0);
  const status = toProxyStatus(await inspectProxy());

  if (parsed.has("--json")) {
    console.log(JSON.stringify(status));
    return;
  }

  console.log(colors.bold("portless proxy"));
  console.log(`  Running: ${status.running ? "yes" : "no"}`);
  if (status.running) {
    console.log(`  PID: ${status.pid ?? "unknown"}`);
    console.log(`  Port: ${status.port}`);
  } else {
    console.log(`  Intended port: ${status.intendedPort}`);
    if (status.occupantIsPortless === false) {
      console.log(
        `  Port occupant: ${
          status.occupantPid === null
            ? "another process (not a portless proxy)"
            : `PID ${status.occupantPid} (not a portless proxy)`
        }`
      );
    } else if (status.occupantIsPortless === true) {
      console.log(
        `  Port occupant: ${
          status.occupantPid === null
            ? "another portless proxy (different state directory)"
            : `PID ${status.occupantPid} (another portless proxy)`
        }`
      );
    }
  }
  if (status.running) {
    console.log(`  HTTPS: ${status.tls ? "yes" : "no"}`);
    console.log(`  TLDs: ${formatTldList(status.tlds ?? [])}`);
    console.log(`  LAN mode: ${status.lan ? "yes" : "no"}`);
    console.log(`  Unprivileged: ${status.unprivileged ? "yes" : "no"}`);
    console.log(`  Bind all interfaces: ${status.bindAll ? "yes" : "no"}`);
    console.log(`  Bind: ${status.bind ?? "unknown"}`);
    if (status.tls) {
      console.log(
        `  HTTP redirect port: ${status.httpRedirectPort === null ? "disabled" : status.httpRedirectPort}`
      );
    }
    console.log(`  Idle exit: ${status.idleExit === null ? "off" : `${status.idleExit}s`}`);
  }
  console.log(`  State directory: ${status.stateDir ?? "unknown"}`);
}

async function handleProxy(args: string[]): Promise<void> {
  const subcommand = args[1];
  if (subcommand && subcommand !== "start" && subcommand !== "stop" && subcommand !== "status") {
    throw new UsageError(`Unknown proxy subcommand "${subcommand}".`, [
      "See: portless proxy --help",
    ]);
  }
  if (!subcommand) {
    printProxyHelp();
    return;
  }

  if (subcommand === "status") {
    await handleProxyStatus(args);
    return;
  }

  if (args[1] === "stop") {
    const parsed = parseCommandArgs("proxy stop", args.slice(2), PROXY_STOP_FLAG_SPEC, 0);
    for (const value of [...parsed.values("--port"), ...parsed.values("-p")]) {
      if (parsePort(value) === null) {
        throw new UsageError(`Invalid port number: ${value}`, [
          "Port must be between 1 and 65535.",
        ]);
      }
    }
    const portValue = parsed.value("--port") ?? parsed.value("-p");
    const explicitPort = portValue === undefined ? undefined : parsePort(portValue)!;

    if (explicitPort !== undefined) {
      const dir = resolveStateDir();
      const persisted = new ProxyState(dir).read();
      if (
        persisted.pid === null &&
        persisted.port === null &&
        persisted.idlePort === explicitPort
      ) {
        new ProxyState(dir).reset();
        console.log(colors.yellow("Proxy is not running."));
        return;
      }
      const store = new RouteStore(dir);
      if (!(await stopProxy(store, explicitPort, false))) process.exitCode = 1;
    } else {
      const { dir, port, tls } = await discoverState();
      const persisted = new ProxyState(dir).read();
      if (persisted.pid === null && persisted.port === null && persisted.idlePort !== null) {
        new ProxyState(dir).reset();
        console.log(colors.yellow("Proxy is not running."));
        return;
      }
      const store = new RouteStore(dir);
      if (!(await stopProxy(store, port, tls))) process.exitCode = 1;
    }
    return;
  }

  const startArgs = args.slice(2);
  const autoIpIndex = startArgs.indexOf(INTERNAL_LAN_IP_FLAG);
  if (autoIpIndex !== -1) {
    applyGlobalFlag(INTERNAL_LAN_IP_FLAG, startArgs.splice(autoIpIndex, 2)[1]);
  }
  const startFlags = parseCommandArgs("proxy start", startArgs, PROXY_START_FLAG_SPEC, 0);
  applyLanFlags(startFlags);
  const isForeground = startFlags.has("--foreground");
  const skipTrust = startFlags.has("--skip-trust");

  // HTTPS is on by default. Disable with --no-tls or PORTLESS_HTTPS=0.
  const hasHttpsFlag = startFlags.has("--https");
  if (hasHttpsFlag && startFlags.has("--no-tls")) {
    throw new UsageError("--https and --no-tls cannot be used together.", [
      "See: portless proxy start --help",
    ]);
  }
  const hasNoTls = startFlags.has("--no-tls") || (!hasHttpsFlag && isHttpsEnvDisabled());

  const certFlag = startFlags.value("--cert");
  const keyFlag = startFlags.value("--key");
  const customCertPath = certFlag === undefined ? null : path.resolve(certFlag);
  const customKeyPath = keyFlag === undefined ? null : path.resolve(keyFlag);
  if (!customCertPath !== !customKeyPath) {
    throw new UsageError("--cert and --key must be used together.");
  }

  let explicitPort: number | undefined;
  const portValue = startFlags.value("--port") ?? startFlags.value("-p");
  if (portValue !== undefined) {
    const parsed = parsePort(portValue);
    if (parsed === null) {
      throw new UsageError(`Invalid port number: ${portValue}`, [
        "Port must be between 1 and 65535.",
      ]);
    }
    explicitPort = parsed;
  }
  const hasExplicitPort = explicitPort !== undefined;

  const tldFlagValues = startFlags.values("--tld");
  let flagTlds: string[] | undefined;
  if (tldFlagValues.length > 0) {
    try {
      flagTlds = normalizeTlds(tldFlagValues.flatMap((value) => parseTldList(value)));
    } catch (err) {
      throw new UsageError((err as Error).message, ["See: portless proxy start --help"]);
    }
  }

  const noHttpRedirect = startFlags.has("--no-http-redirect");
  const redirectPortValue = startFlags.value("--redirect-port");
  if (noHttpRedirect && redirectPortValue !== undefined) {
    throw new UsageError("--no-http-redirect and --redirect-port cannot be used together.", [
      "See: portless proxy start --help",
    ]);
  }
  let cliHttpRedirect: null | number | undefined;
  if (noHttpRedirect) {
    cliHttpRedirect = null;
  } else if (redirectPortValue !== undefined) {
    const redirectPort = parsePort(redirectPortValue);
    if (redirectPort === null) {
      throw new UsageError(`Invalid port number: ${redirectPortValue}`, [
        "Port must be between 1 and 65535.",
      ]);
    }
    cliHttpRedirect = redirectPort;
  }

  const idleExitAfterValue = startFlags.value("--idle-exit-after");
  let cliIdleExitAfter: number | undefined;
  if (idleExitAfterValue !== undefined) {
    const parsed = parseIdleExitSeconds(idleExitAfterValue);
    if (parsed === null) {
      throw new UsageError(
        `Invalid --idle-exit-after value "${idleExitAfterValue}". Use a whole number of seconds from 1 to ${MAX_IDLE_EXIT_SECONDS}.`,
        ["See: portless proxy start --help"]
      );
    }
    cliIdleExitAfter = parsed;
  }

  let request: ProxyStartRequest;
  try {
    request = {
      ...parseProxyEnvRequest(),
      ...(hasHttpsFlag ? { tls: true } : hasNoTls ? { tls: false } : {}),
      ...(customCertPath && customKeyPath ? { customCertPath, customKeyPath } : {}),
      ...(flagTlds ? { tlds: flagTlds } : {}),
      ...(explicitPort !== undefined ? { port: explicitPort } : {}),
      ...(startFlags.has("--unprivileged") ? { unprivileged: true } : {}),
      ...(startFlags.has("--bind-all") ? { bindAll: true } : {}),
      ...(startFlags.has("--wildcard") ? { useWildcard: true } : {}),
      ...(cliHttpRedirect !== undefined ? { httpRedirect: cliHttpRedirect } : {}),
      ...(startFlags.has("--idle-exit") ? { idleExit: true } : {}),
      ...(cliIdleExitAfter !== undefined ? { idleExitAfter: cliIdleExitAfter } : {}),
    };
  } catch (err) {
    console.error(colors.red(`Error: ${(err as Error).message}`));
    process.exit(1);
  }
  const inspection = await inspectProxy({
    port: hasExplicitPort ? explicitPort : undefined,
    request,
  });
  const stateDir = inspection.stateDir ?? resolveStateDir();
  const persisted = new ProxyState(stateDir).read();
  const effectiveRequest =
    !hasExplicitPort && inspection.running ? { ...request, port: inspection.port } : request;
  let desiredMode: ResolvedProxyMode;
  try {
    desiredMode = resolveProxyMode(effectiveRequest, persisted, {
      recoverCrashedState:
        !hasExplicitPort && !inspection.running && hasRecoverableSession(persisted),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new UsageError(message, ["See: portless proxy start --help"]);
  }
  let lanIp: string | null = desiredMode.lanIpExplicit ? desiredMode.lanIp : null;

  const savedPort = persisted.port;
  if (
    savedPort !== null &&
    savedPort !== desiredMode.port &&
    (await inspectProxy({ port: savedPort })).running
  ) {
    console.error(
      colors.red(`Error: A proxy is already running on port ${savedPort} for this state directory.`)
    );
    console.error(colors.blue("Run portless proxy stop first, then start the proxy again."));
    process.exit(1);
  }

  if (desiredMode.lanMode && desiredMode.tlds.some((tld) => tld !== "local")) {
    const localOnly = desiredMode.tlds.filter((tld) => tld !== "local");
    console.log(
      colors.gray(
        `LAN mode announces .local names over mDNS. ${formatTldList(localOnly)} names resolve on this machine only.`
      )
    );
  }

  for (const configuredTld of desiredMode.tlds) {
    const riskyReason = getRiskyTldReason(configuredTld);
    if (riskyReason && (!desiredMode.lanMode || configuredTld !== "local")) {
      console.warn(colors.yellow(`Warning: .${configuredTld}: ${riskyReason}`));
    }
  }

  const syncExplicitlyOn =
    process.env.PORTLESS_SYNC_HOSTS === "1" || process.env.PORTLESS_SYNC_HOSTS === "true";
  if (desiredMode.unprivileged && syncExplicitlyOn) {
    console.error(
      colors.red("Error: PORTLESS_SYNC_HOSTS=1 cannot be combined with unprivileged mode.")
    );
    console.error(
      colors.blue(`Writing ${HOSTS_DISPLAY} needs root, which unprivileged mode never asks for.`)
    );
    console.error(
      colors.blue(
        "Unset PORTLESS_SYNC_HOSTS, or start without --unprivileged. To add entries once:"
      )
    );
    console.error(colors.cyan("  portless hosts sync"));
    process.exit(1);
  }

  const syncDisabled =
    desiredMode.unprivileged ||
    process.env.PORTLESS_SYNC_HOSTS === "0" ||
    process.env.PORTLESS_SYNC_HOSTS === "false";
  const nonDefaultTlds = desiredMode.tlds.filter(
    (configuredTld) =>
      configuredTld !== DEFAULT_TLD && !(desiredMode.lanMode && configuredTld === "local")
  );
  if (nonDefaultTlds.length > 0 && syncDisabled) {
    console.warn(
      colors.yellow(
        `Warning: ${formatTldList(nonDefaultTlds)} domains require ${HOSTS_DISPLAY} entries to resolve to 127.0.0.1.`
      )
    );
    console.warn(colors.yellow("Hosts sync is disabled. To add entries manually, run:"));
    console.warn(colors.cyan("  portless hosts sync"));
  }

  const store = new RouteStore(stateDir, {
    onWarning: (msg) => console.warn(colors.yellow(msg)),
  });
  store.recoverCorruptRoutesFile();

  const targetInspect =
    inspection.running && (!hasExplicitPort || inspection.port === desiredMode.port)
      ? inspection
      : desiredMode.port === inspection.intendedPort && !inspection.running
        ? inspection
        : await inspectProxy({ port: desiredMode.port, request });
  if (targetInspect.running) {
    const runningPort = targetInspect.port;
    const mismatchMessages = getProxyConfigMismatchMessages(desiredMode, persisted, request, {
      checkIdleExit: true,
    });
    if (mismatchMessages.length > 0) {
      printProxyConfigMismatch(runningPort, desiredMode, mismatchMessages, persisted);
    }
    if (isForeground) {
      return;
    }
    const portFlag = runningPort !== getDefaultPort(desiredMode.tls) ? ` -p ${runningPort}` : "";
    console.log(colors.yellow(`Proxy is already running on port ${runningPort}.`));
    console.log(
      colors.blue(`To restart: portless proxy stop${portFlag} && portless proxy start${portFlag}`)
    );
    return;
  }
  if (targetInspect.occupantIsPortless !== null) {
    printPortOccupied(
      desiredMode.port,
      targetInspect.occupantPid,
      targetInspect.occupantIsPortless
    );
  }

  if (desiredMode.lanMode) {
    const mdnsSupport = isMdnsSupported();
    if (!mdnsSupport.supported) {
      console.error(
        colors.red(
          "Error: LAN mode requires mDNS publishing, which is not supported on this platform."
        )
      );
      if (mdnsSupport.reason) {
        console.error(colors.gray(mdnsSupport.reason));
      }
      process.exit(1);
    }

    const inheritedLanIp = process.env[INTERNAL_LAN_IP_ENV] || null;
    delete process.env[INTERNAL_LAN_IP_ENV];

    // Use an explicit pinned IP if configured, otherwise reuse the parent
    // daemon's auto-detected value for the first boot and fall back to a fresh
    // network probe.
    if (!lanIp) {
      lanIp = inheritedLanIp || (await getLocalNetworkIp());
    }

    if (!lanIp) {
      console.error(colors.red("Error: Could not detect LAN IP. Are you connected to a network?"));
      console.error(colors.blue("Specify manually:"));
      console.error(colors.cyan("  portless proxy start --lan --ip 192.168.1.42"));
      process.exit(1);
    }
  } else {
    delete process.env[INTERNAL_LAN_IP_ENV];
  }

  const isRoot = (process.getuid?.() ?? -1) === 0;

  // Unprivileged mode never elevates and never falls back to another port:
  // either the platform lets this process bind the port, or we say exactly
  // what to change and stop (scripted runs must not get a different URL).
  if (desiredMode.elevation === "never" && !isWindows && !isRoot) {
    const check = canBindWithoutRoot(desiredMode.port);
    if (!check.ok) {
      console.error(colors.red(`Error: ${check.reason}`));
      if (process.platform === "linux") {
        console.error(colors.blue("Allow it once per machine:"));
        console.error(
          colors.cyan(`  sudo sysctl -w net.ipv4.ip_unprivileged_port_start=${desiredMode.port}`)
        );
      }
      console.error(colors.blue("Or start without --unprivileged to elevate with sudo."));
      process.exit(1);
    }
  } else if (await proxyPortNeedsElevation(desiredMode)) {
    const elevatedArgs = [
      process.execPath,
      getEntryScript(),
      "proxy",
      "start",
      ...modeStartArgs(desiredMode, {
        foreground: isForeground,
        includePort: true,
        proxyPort: desiredMode.port,
      }),
    ];
    const recoveryCommand = formatProxyStartCommand(desiredMode, persisted);

    console.log(
      colors.yellow(`Port ${desiredMode.port} requires elevated privileges. Requesting sudo...`)
    );
    if (fs.existsSync(store.dir)) store.ensureDir();
    const result = spawnSync(
      "sudo",
      [
        "env",
        ...collectPortlessEnvArgs(
          process.env,
          new Set(["PORTLESS_HTTP_REDIRECT", "PORTLESS_REDIRECT_PORT"])
        ),
        ...elevatedArgs,
      ],
      {
        stdio: "inherit",
        timeout: SUDO_SPAWN_TIMEOUT_MS,
      }
    );

    if (result.status === 0) {
      if (!isForeground) {
        if (await waitForProxy(desiredMode.port)) {
          console.log(colors.green(`Proxy started on port ${desiredMode.port}.`));
        } else {
          console.error(colors.red("Proxy process started but is not responding."));
          const logPath = path.join(resolveStateDir(), "proxy.log");
          if (fs.existsSync(logPath)) {
            console.error(colors.gray(`Logs: ${logPath}`));
          }
        }
      }
      return;
    }

    // Never fall back to another port: scripted callers would continue with
    // URLs that point at a port nothing listens on.
    const failure = result.error
      ? result.error.message
      : result.signal
        ? `terminated by signal ${result.signal}`
        : `exited with status ${result.status}`;
    console.error(
      colors.red(
        `Error: Port ${desiredMode.port} requires elevated privileges, but sudo elevation failed: ${failure}.`
      )
    );
    console.error(colors.blue("Resolve the sudo error, then rerun the requested startup:"));
    console.error(colors.cyan(`  ${recoveryCommand}`));
    process.exit(1);
  }

  // Prepare TLS options if HTTPS is requested
  let tlsMode: { cert: Buffer; key: Buffer } | "managed" | undefined;
  if (desiredMode.tls) {
    store.ensureDir();
    const effectiveCertPath = desiredMode.customCertPath;
    const effectiveKeyPath = desiredMode.customKeyPath;
    if (effectiveCertPath && effectiveKeyPath) {
      try {
        const cert = fs.readFileSync(effectiveCertPath);
        const key = fs.readFileSync(effectiveKeyPath);

        const certStr = cert.toString("utf-8");
        const keyStr = key.toString("utf-8");
        if (!certStr.includes("-----BEGIN CERTIFICATE-----")) {
          console.error(colors.red(`Error: ${effectiveCertPath} is not a valid PEM certificate.`));
          console.error(colors.gray("Expected a file starting with -----BEGIN CERTIFICATE-----"));
          process.exit(1);
        }
        if (!keyStr.match(/-----BEGIN [\w\s]*PRIVATE KEY-----/)) {
          console.error(colors.red(`Error: ${effectiveKeyPath} is not a valid PEM private key.`));
          console.error(
            colors.gray("Expected a file starting with -----BEGIN ...PRIVATE KEY-----")
          );
          process.exit(1);
        }

        createSecureContext({ cert, key });
        tlsMode = { cert, key };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(colors.red(`Error reading certificate files: ${message}`));
        process.exit(1);
      }
    } else {
      console.error(colors.gray("Ensuring TLS certificates..."));
      const certs = ensureCerts(stateDir, { tlds: desiredMode.tlds });
      if (certs.caGenerated) {
        console.error(colors.green("Generated local CA certificate."));
      }

      if (!skipTrust) {
        if (desiredMode.unprivileged) {
          const trust = inspectTrust(stateDir);
          if (trust.state !== "trusted") {
            if (trust.stores.system !== "trusted") {
              console.warn(colors.yellow("The portless CA is not in the system trust store."));
              console.warn(
                colors.yellow(
                  "Browsers will show certificate warnings. Trust it once (asks for admin rights):"
                )
              );
              console.warn(colors.cyan("  portless trust"));
              if (trust.hint) {
                console.warn(colors.yellow(trust.hint));
              }
            } else {
              console.warn(
                colors.yellow(
                  trust.hint ??
                    "Browser trust for the portless CA is incomplete. Run: portless trust"
                )
              );
            }
          }
        } else {
          const trustResult = ensureTrust(stateDir);
          if (trustResult.state === "installed") {
            if (
              trustResult.stores.browser === "unavailable" ||
              trustResult.stores.browser === "untrusted"
            ) {
              console.error(colors.green("CA added to system trust store."));
              if (trustResult.hint) {
                console.warn(colors.yellow(trustResult.hint));
              }
            } else {
              console.error(
                colors.green("CA added to system trust store. Browsers will trust portless certs.")
              );
              if (trustResult.hint) {
                console.warn(colors.yellow(trustResult.hint));
              }
            }
          } else if (trustResult.state === "trusted") {
            if (trustResult.hint) {
              console.warn(colors.yellow(trustResult.hint));
            }
          } else if (
            trustResult.state === "needs-elevation" ||
            trustResult.state === "unavailable"
          ) {
            console.warn(colors.yellow("Could not add CA to system trust store."));
            if (trustResult.error) {
              console.warn(colors.gray(trustResult.error));
            }
            if (trustResult.hint) {
              console.warn(colors.yellow(trustResult.hint));
            } else {
              console.warn(
                colors.yellow("Browsers will show certificate warnings. To fix this later, run:")
              );
              console.warn(colors.cyan("  portless trust"));
            }
          }
        }
      }

      tlsMode = "managed";
    }
  }

  // Foreground mode: run the proxy directly in this process
  if (isForeground) {
    console.log(chalk.blue.bold("\nportless proxy\n"));
    const canBindLoopback =
      desiredMode.unprivileged && desiredMode.peers === "loopback"
        ? await canBindProxyPort(desiredMode.port, LOOPBACK_BIND_TARGETS)
        : true;
    const runtimeMode = resolveProxyMode(effectiveRequest, persisted, {
      recoverCrashedState:
        !hasExplicitPort &&
        !inspection.running &&
        (persisted.port !== null || persisted.idlePort !== null),
      canBindLoopback,
      mdnsSupported: isMdnsSupported().supported,
    });
    await startProxyServer({
      store,
      mode: runtimeMode,
      tlsMode,
      lanIp,
      strict: desiredMode.useWildcard ? false : undefined,
    });
    return;
  }

  // Daemon mode (default): fork and detach, logging to file
  const logPath = path.join(stateDir, "proxy.log");
  const logFd = withEnsuredStateDir(stateDir, (handle) =>
    handle.openAppendFile("proxy.log", FILE_MODE)
  );
  try {
    const daemonArgs = [
      getEntryScript(),
      "proxy",
      "start",
      ...modeStartArgs(desiredMode, {
        foreground: true,
        includePort: true,
        proxyPort: desiredMode.port,
        skipTrust: true,
      }),
    ];

    const daemonEnv = { ...process.env };
    delete daemonEnv.PORTLESS_HTTP_REDIRECT;
    delete daemonEnv.PORTLESS_REDIRECT_PORT;
    const child = spawn(process.execPath, daemonArgs, {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: daemonEnv,
      windowsHide: true,
    });
    child.unref();
  } finally {
    fs.closeSync(logFd);
  }

  // Wait for proxy to be ready
  if (!(await waitForProxy(desiredMode.port, undefined, undefined, desiredMode.tls))) {
    console.error(colors.red("Proxy failed to start (timed out waiting for it to listen)."));
    console.error(colors.blue("Try starting the proxy in the foreground to see the error:"));
    console.error(colors.cyan("  portless proxy start --foreground"));
    if (fs.existsSync(logPath)) {
      console.error(colors.gray(`Logs: ${logPath}`));
    }
    process.exit(1);
  }

  const proto = desiredMode.tls ? "HTTPS/2" : "HTTP";
  console.log(chalk.green(`${proto} proxy started on port ${desiredMode.port}`));
  // The daemon syncs the routes that were already persisted; its own output only
  // reaches proxy.log, so report here where the user is.
  const persistedHostnames = store.loadRoutes().map((route) => route.hostname);
  await reportHostsSyncHere(
    persistedHostnames,
    desiredMode.port,
    desiredMode.tls,
    desiredMode.lanMode
  );
  if (desiredMode.lanMode && lanIp) {
    console.log(chalk.green(`LAN mode active. IP: ${lanIp}`));
    console.log(describeMdnsDiscovery());
    if (usesManagedCa(desiredMode)) {
      console.log(chalk.gray("For HTTPS on devices, run: portless trust --device"));
    }
  } else if (desiredMode.bindAll) {
    console.log(
      chalk.yellow(
        "Listening on all interfaces: every route is reachable by any machine that can reach this host."
      )
    );
  }
}

type AppConfigWithSource = AppConfig & { source: LoadedConfig["source"] };

/**
 * Load the app config for the current directory with workspace worktree and app
 * port defaults, returning the source used for app settings. Invalid config exits
 * with an error unless `throwOnInvalid` asks the caller to handle it.
 */
function loadAppConfig(
  cwd: string = process.cwd(),
  options?: { throwOnInvalid?: boolean }
): AppConfigWithSource | null {
  try {
    return loadEffectiveAppConfig(cwd);
  } catch (err) {
    if (err instanceof ConfigValidationError) {
      if (options?.throwOnInvalid) throw err;
      console.error(colors.red(`Error: ${err.message}`));
      process.exit(1);
    }
    throw err;
  }
}

/**
 * Resolve the app bind address from config and the environment for modes that
 * take no --app-host flag, exiting with a clean message on a bad value.
 */
function resolveAppHostOrExit(config?: Pick<AppConfig, "appHost"> | null): string | undefined {
  try {
    return resolveAppHost(undefined, config);
  } catch (err) {
    console.error(colors.red(`Error: ${err instanceof Error ? err.message : String(err)}`));
    process.exit(1);
  }
}

/**
 * Fail with an actionable message when this machine cannot bind an app bind
 * address, which on macOS needs an interface alias for anything but 127.0.0.1.
 */
async function requireAppHostAvailable(appHost: string): Promise<void> {
  const problem = await checkAppHostBindable(appHost);
  if (problem === null) return;
  console.error(
    colors.red(
      `Error: ${appHost} is not available on this machine${problem.code === undefined ? "" : ` (${problem.code})`}.`
    )
  );
  for (const line of problem.lines) console.error(colors.blue(line));
  process.exit(1);
}

/**
 * Fail when the running proxy was started by an older portless: it ignores a
 * route's bind host, dials 127.0.0.1, and would turn every request into a 502.
 */
async function requireProxyBindHostSupport(
  proxyPort: number,
  tls: boolean,
  appHosts: readonly (string | undefined)[]
): Promise<void> {
  if (!appHosts.some((host) => host !== undefined && host !== DEFAULT_APP_HOST)) return;
  if (await proxySupportsRouteBindHost(proxyPort, tls)) return;
  console.error(
    colors.red("Error: The running portless proxy predates routes on another loopback address.")
  );
  console.error(
    colors.blue(
      `It dials ${DEFAULT_APP_HOST} for every route, so requests to this app would return 502. Restart it, then run the command again:`
    )
  );
  console.error(colors.cyan("  portless proxy stop && portless proxy start"));
  process.exit(1);
}

/**
 * Zero-arg dispatch: `portless` with no arguments.
 * Returns true if handled, false to fall through to help text.
 *
 * Activates when:
 * - At a workspace root (pnpm, npm, yarn, or bun) -> multi-app mode
 * - In any directory with a package.json that has the target script -> single-app mode
 * Project config supplies optional overrides.
 */
async function handleDefaultMode(
  globalScript: string | undefined,
  extraArgs: string[],
  worktreeOverride: null | undefined,
  reporter: RunReporter,
  noStdin: boolean,
  envVarOverrides: EnvVarOverrides
): Promise<boolean> {
  const cwd = process.cwd();

  // Workspace root: multi-app mode, but only when at least one package
  // has the target script. Otherwise fall through to single-app mode so
  // a workspace root with its own dev script still works.
  const wsRoot = findWorkspaceRoot(cwd);
  if (wsRoot === cwd) {
    const packages = discoverWorkspacePackages(cwd);
    let wsScriptName: string;
    try {
      wsScriptName = globalScript ?? loadConfig(cwd)?.config.script ?? "dev";
    } catch (err) {
      if (err instanceof ConfigValidationError) {
        console.error(colors.red(`Error: ${err.message}`));
        process.exit(1);
      }
      throw err;
    }
    const hasMatchingPackages = packages.some((p) => p.scripts[wsScriptName]);
    if (hasMatchingPackages) {
      await handleDefaultMulti(
        cwd,
        globalScript,
        extraArgs,
        worktreeOverride,
        reporter,
        noStdin,
        envVarOverrides
      );
      return true;
    }
  }

  const appConfig = loadAppConfig(cwd);
  const scriptName = globalScript ?? appConfig?.script ?? "dev";
  if (hasScript(scriptName, cwd)) {
    await handleDefaultSingle(
      cwd,
      scriptName,
      appConfig,
      extraArgs,
      worktreeOverride,
      reporter,
      noStdin,
      envVarOverrides
    );
    return true;
  }

  return false;
}

/**
 * Forward arguments through a package script, adding the `--` separators that
 * nested wrappers, delegated scripts, and Turbo consume, and rejecting
 * compound scripts.
 */
function forwardScriptExtraArgs(
  scriptName: string,
  packageDir: string,
  extraArgs: readonly string[]
): string[] {
  if (extraArgs.length === 0) return [];
  const forwarding = resolveScriptArgForwarding(scriptName, packageDir);
  if (forwarding.kind === "unsafe") {
    const forwarded = extraArgs.join(" ");
    throw new UsageError(
      `Cannot forward arguments through the "${forwarding.scriptName}" script. It has shell operators or a comment.`,
      [
        `Run the command directly: portless run <command> ${forwarded}`,
        `Or change the "${forwarding.scriptName}" script to a single command.`,
      ]
    );
  }
  if (forwarding.kind === "too-deep") {
    throw new UsageError(
      `Cannot forward arguments through the "${scriptName}" script. It runs through too many package scripts, or the scripts call each other in a loop.`,
      [`Run the command directly: portless run <command> ${extraArgs.join(" ")}`]
    );
  }
  const separators = forwarding.kind === "forward" ? forwarding.separators : 0;
  return separators > 0
    ? [...Array.from({ length: separators }, () => "--"), ...extraArgs]
    : [...extraArgs];
}

/**
 * Single-app mode: run one package through the proxy.
 */
async function handleDefaultSingle(
  cwd: string,
  scriptName: string,
  appConfig: AppConfigWithSource | null,
  extraArgs: string[],
  worktreeOverride: null | undefined,
  reporter: RunReporter,
  noStdin: boolean,
  envVarOverrides: EnvVarOverrides
): Promise<void> {
  const forwardedArgs = forwardScriptExtraArgs(scriptName, cwd, extraArgs);
  const resolved = resolveScriptCommand(scriptName, cwd, forwardedArgs);
  if (!resolved) {
    console.error(colors.red(`Error: No "${scriptName}" script found in package.json.`));
    process.exit(1);
  }

  let baseName: string;
  let nameSource: string;

  if (appConfig?.name) {
    baseName = appConfig.name;
    nameSource = appConfig.source;
  } else {
    const inferred = inferProjectName(cwd);
    baseName = inferred.name;
    nameSource = inferred.source;
  }

  const identity = resolveWorktreeIdentity(cwd, appConfig?.worktree);
  const worktree = resolveWorktreeNaming({
    cwd,
    config: appConfig?.worktree,
    override: worktreeOverride,
    identity,
  });
  const origin = routeOriginFromIdentity(cwd, identity);
  const allocation = resolveAppAllocation(appConfig, process.env);
  const appHost = resolveAppHostOrExit(appConfig);

  const { dir, port, tls, tlds, lanMode, lanIp } = await discoverState();
  const store = new RouteStore(dir);
  await runApp(
    store,
    port,
    dir,
    { baseNames: [baseName], naming: worktree, nameSource },
    resolved,
    tls,
    tlds,
    false,
    allocation,
    appHost,
    origin,
    lanMode,
    lanIp,
    reporter,
    noStdin,
    resolveNamingOrThrow(envVarOverrides, appConfig ?? undefined),
    false
  );
}

/**
 * Multi-app mode: discover workspace packages and run all that have
 * the target script through the proxy concurrently.
 */
interface MultiAppEntry extends WorktreeHostnameInput {
  pkg: WorkspacePackage;
  /** Human-readable package label for display (e.g. "web") */
  label: string;
  commandArgs: string[];
  allocation: AppPortAllocation;
  /** Loopback address the app binds to, when it is not the default 127.0.0.1. */
  bindHost?: string;
  origin: RouteOrigin;
  proxied: boolean;
  usesPortless: boolean;
  envVarNaming: EnvVarNaming;
}

function collectPeerApps(
  apps: readonly MultiAppEntry[],
  tlds: readonly string[],
  proxyPort: number,
  tls: boolean
): PeerApp[] {
  const peers: PeerApp[] = [];
  for (const app of apps) {
    if (app.usesPortless) continue;
    const url = formatUrls(buildHostnames(app, tlds), proxyPort, tls)[0];
    if (url) peers.push({ baseName: app.baseName, url });
  }
  return peers;
}

function prefixStream(
  stream: NodeJS.ReadableStream | null,
  output: NodeJS.WritableStream,
  prefix: string
): void {
  if (!stream) return;
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  stream.on("data", (data: Buffer) => {
    buffer += decoder.write(data);
    let idx: number;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      output.write(`${prefix} ${line}\n`);
    }
  });
  stream.on("end", () => {
    buffer += decoder.end();
    if (buffer) output.write(`${prefix} ${buffer}\n`);
  });
}

function pipeOutput(child: ReturnType<typeof spawn>, prefix: string): void {
  prefixStream(child.stdout, process.stdout, colorFor("stdout", prefix));
  prefixStream(child.stderr, process.stderr, colorFor("stderr", prefix));
}

async function spawnProxiedApp(
  app: MultiAppEntry,
  stateDir: string,
  proxyPort: number,
  tls: boolean,
  tlds: string[],
  lanMode: boolean,
  peers: readonly PeerApp[],
  warnPeers: boolean,
  exitCodes: Map<MultiAppEntry, number | null>,
  isStopping: () => boolean
): Promise<{
  child: ReturnType<typeof spawn>;
  displayUrl: string;
  route: { store: RouteStore; hostnames: string[] } | null;
  settled: Promise<void>;
}> {
  const name = composeHostname(app.baseName, app.naming);

  let env: Record<string, string | undefined>;
  let store: RouteStore | null = null;
  let hostnames: string[] = [];
  let displayUrl: string;
  let appPort: number | undefined;
  let spawnArgs = app.commandArgs;
  const caPath = tls ? path.join(stateDir, "ca.pem") : undefined;

  if (app.usesPortless) {
    const built = childEnv({ lan: lanMode }, { peers, caPath });
    env = { ...process.env, ...built.env };
    displayUrl = "(managed by portless)";
  } else {
    store = new RouteStore(stateDir, {
      onWarning: (msg) => console.warn(colors.yellow(`[${name}] ${msg}`)),
    });

    hostnames = buildHostnames(app, tlds);
    store.recoverCorruptRoutesFile();
    appPort = (
      await store.register({
        hostnames,
        pid: process.pid,
        port: app.allocation.port,
        strategy: app.allocation.strategy,
        range: app.allocation.range,
        ...(app.bindHost === undefined ? {} : { bindHost: app.bindHost }),
        ...app.origin,
      })
    ).port;
    const urls = formatUrls(hostnames, proxyPort, tls);
    const url = urls[0]!;
    displayUrl = url;

    await reportHostsSyncHere(hostnames, proxyPort, tls, lanMode);
    const effectiveLan = lanMode || isLanEnvEnabled();
    const hostBind = bindHostFor({
      framework: resolveFrameworkBasename(app.commandArgs, app.pkg.dir),
      runtime: resolveCommandRuntime(app.commandArgs, app.pkg.dir),
      lanMode: effectiveLan,
      appHost: app.bindHost,
    });
    const prepared = prepareCommandForPort(app.commandArgs, {
      port: appPort,
      host: hostBind ?? DEFAULT_APP_HOST,
      url,
      packageDir: app.pkg.dir,
      lanMode: effectiveLan,
    });
    spawnArgs = prepared.args;

    const built = childEnv(
      { port: appPort, host: hostBind, url, tlds, lan: lanMode },
      {
        peers,
        naming: app.envVarNaming,
        caPath,
        onWarning: warnPeers
          ? (msg: string) => console.warn(colors.yellow(`[${name}] ${msg}`))
          : undefined,
      }
    );
    const baseEnv: NodeJS.ProcessEnv = { ...process.env };
    if (hostBind === undefined) deleteEnvVar(baseEnv, app.envVarNaming.hostVar);
    env = { ...baseEnv, ...built.env };
  }

  const preexistingListener =
    appPort === undefined ? null : await findPreexistingListener(appPort, app.bindHost);
  const child = spawnChild(spawnArgs, {
    env,
    cwd: app.pkg.dir,
    stdio: ["ignore", "pipe", "pipe"],
  });
  pipeOutput(child, chalk.cyan(`[${name}]`));

  const cleanupRoute = () => {
    if (!store || hostnames.length === 0) return;
    try {
      store.remove(hostnames, process.pid);
    } catch {
      return;
    }
  };
  const settled = new Promise<void>((resolve) => {
    let settling = false;
    const finishSettle = (onSettle: () => Promise<void> | void) => {
      if (settling) return;
      settling = true;
      const finish = () => {
        cleanupRoute();
        resolve();
      };
      const transfer = onSettle();
      if (transfer) void transfer.then(finish, finish);
      else finish();
    };
    child.on("error", (err) => {
      finishSettle(() => {
        exitCodes.set(app, 1);
        console.error(
          colors.red(`[${name}] failed to start ${app.commandArgs[0]}: ${err.message}`)
        );
      });
    });
    child.on("exit", (code, signal) => {
      finishSettle(() => {
        exitCodes.set(app, code);
        if (code !== 0 && code !== null) {
          console.error(colors.red(`[${name}] exited with code ${code}`));
        } else if (signal) {
          console.error(colors.yellow(`[${name}] killed by ${signal}`));
        }
        if (!store || hostnames.length === 0 || appPort === undefined || signal || isStopping())
          return;
        return transferRoutesToDaemon(
          store,
          hostnames,
          appPort,
          child.pid,
          preexistingListener,
          code === 0,
          app.bindHost
        );
      });
    });
  });

  const route = store && hostnames.length > 0 ? { store, hostnames } : null;
  return { child, displayUrl, route, settled };
}

function spawnTaskApp(
  app: MultiAppEntry,
  stateDir: string,
  tls: boolean,
  lanMode: boolean,
  peers: readonly PeerApp[],
  exitCodes: Map<MultiAppEntry, number | null>
): { child: ReturnType<typeof spawn>; settled: Promise<void> } {
  const name = composeHostname(app.baseName, app.naming);
  const caPath = tls ? path.join(stateDir, "ca.pem") : undefined;
  const built = childEnv({ lan: lanMode }, { peers, naming: app.envVarNaming, caPath });
  const child = spawnChild(app.commandArgs, {
    env: { ...process.env, ...built.env },
    cwd: app.pkg.dir,
    stdio: ["ignore", "pipe", "pipe"],
  });
  pipeOutput(child, chalk.gray(`[${name}]`));

  const settled = new Promise<void>((resolve) => {
    let finished = false;
    const finishSettle = (code: number | null, onSettle: () => void) => {
      if (finished) return;
      finished = true;
      exitCodes.set(app, code);
      onSettle();
      resolve();
    };
    child.on("error", (err) => {
      finishSettle(1, () => {
        console.error(
          colors.red(`[${name}] failed to start ${app.commandArgs[0]}: ${err.message}`)
        );
      });
    });
    child.on("exit", (code, signal) => {
      finishSettle(code, () => {
        if (code !== 0 && code !== null) {
          console.error(colors.red(`[${name}] exited with code ${code}`));
        } else if (signal) {
          console.error(colors.yellow(`[${name}] killed by ${signal}`));
        }
      });
    });
  });

  return { child, settled };
}

type TurboRootStarter = { kind: "direct-turbo" } | { kind: "root-script"; separators: number };

function resolveTurboRootStarter(
  scriptName: string,
  wsRoot: string,
  extraArgs: readonly string[]
): TurboRootStarter {
  if (!hasScript(scriptName, wsRoot) || scriptUsesPortless(scriptName, wsRoot)) {
    return { kind: "direct-turbo" };
  }
  const forwarding = resolveTurboRootForwarding(scriptName, wsRoot);
  if (extraArgs.length > 0) {
    if (forwarding.kind === "unsafe") {
      const forwarded = extraArgs.join(" ");
      const hints = forwarding.turbo
        ? [
            `  Change the root "${scriptName}" script to a single command, such as "turbo ${scriptName}".`,
          ]
        : [
            `  Run the command directly: portless run <command> ${forwarded}`,
            `  Or change the root "${scriptName}" script to a single command.`,
          ];
      throw new UsageError(
        `Cannot forward arguments through the "${scriptName}" root script. It has shell operators or a comment.`,
        hints
      );
    }
    if (forwarding.kind === "too-deep") {
      throw new UsageError(
        `Cannot forward arguments through the "${scriptName}" script. It runs through too many package scripts, or the scripts call each other in a loop.`,
        [`Run the command directly: portless run <command> ${extraArgs.join(" ")}`]
      );
    }
  }
  return {
    kind: "root-script",
    separators: forwarding.kind === "forward" ? forwarding.separators : 0,
  };
}

/** True when a directory between `pkgDir` and `wsRoot` holds its own `.git` entry. */
function hasNestedGitBoundary(pkgDir: string, wsRoot: string): boolean {
  const root = path.resolve(wsRoot);
  let dir = path.resolve(pkgDir);
  while (dir !== root && dir !== path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".git"))) return true;
    dir = path.dirname(dir);
  }
  return false;
}

async function handleDefaultMulti(
  wsRoot: string,
  globalScript: string | undefined,
  extraArgs: string[],
  worktreeOverride: null | undefined,
  reporter: RunReporter,
  noStdin: boolean,
  envVarOverrides: EnvVarOverrides
): Promise<void> {
  let loaded: ReturnType<typeof loadConfig>;
  try {
    loaded = loadConfig(wsRoot);
  } catch (err) {
    if (err instanceof ConfigValidationError) {
      console.error(colors.red(`Error: ${err.message}`));
      process.exit(1);
    }
    throw err;
  }
  const packages = discoverWorkspacePackages(wsRoot);

  if (packages.length === 0) {
    console.error(colors.red("Error: No workspace packages found."));
    process.exit(1);
  }

  const configScript = loaded?.config.script ?? "dev";
  const scriptName = globalScript ?? configScript;
  const turboStarter =
    loaded?.config.turbo !== false && hasTurboConfig(wsRoot)
      ? resolveTurboRootStarter(scriptName, wsRoot, extraArgs)
      : null;

  // Infer the monorepo project name for use as the base domain.
  // Config name > common npm scope > workspace root inference.
  let projectName: string;
  if (loaded?.config.name) {
    projectName = loaded.config.name;
  } else {
    const scopeCounts = new Map<string, number>();
    for (const p of packages) {
      if (p.scope) scopeCounts.set(p.scope, (scopeCounts.get(p.scope) ?? 0) + 1);
    }
    let commonScope: string | undefined;
    let maxCount = 0;
    for (const [scope, count] of scopeCounts) {
      if (count > maxCount) {
        commonScope = scope;
        maxCount = count;
      }
    }
    if (commonScope) {
      projectName = sanitizeForHostname(commonScope) || inferProjectName(wsRoot).name;
    } else {
      projectName = inferProjectName(wsRoot).name;
    }
  }

  const apps: MultiAppEntry[] = [];
  const envAllocation = resolveAppAllocation(null, process.env);
  const identities = new Map<string, WorktreeIdentity | null>();

  for (const pkg of packages) {
    const rel = path.relative(wsRoot, pkg.dir).replace(/\\/g, "/");
    const rootOverride = loaded ? resolveAppConfig(loaded.config, loaded.configDir, pkg.dir) : null;
    let leafConfig: AppConfig | null;
    try {
      const leaf = loadConfig(pkg.dir);
      leafConfig = leaf ? resolveAppConfig(leaf.config, leaf.configDir, pkg.dir) : null;
    } catch (err) {
      if (err instanceof ConfigValidationError) {
        console.error(colors.red(`Error: ${err.message}`));
        process.exit(1);
      }
      throw err;
    }

    const appOverride: AppConfig = {
      ...Object.fromEntries(Object.entries(rootOverride ?? {}).filter(([, v]) => v !== undefined)),
      ...Object.fromEntries(Object.entries(leafConfig ?? {}).filter(([, v]) => v !== undefined)),
      worktree: mergeWorktreeConfig(rootOverride?.worktree, leafConfig?.worktree),
    };

    const effectiveScript = globalScript ?? appOverride.script ?? configScript;
    const scriptValue = pkg.scripts[effectiveScript];
    if (!scriptValue) continue;

    const rawScript = splitCommand(scriptValue);
    if (rawScript.length === 0) continue;

    const pm = detectPackageManager(pkg.dir);
    const forwardedArgs = turboStarter
      ? []
      : forwardScriptExtraArgs(effectiveScript, pkg.dir, extraArgs);
    const commandArgs = scriptRunCommand(pm, effectiveScript, pkg.dir, forwardedArgs);

    const proxied = appOverride.proxy ?? isServerCommand(rawScript);

    let name: string;
    let label: string;
    if (appOverride.name) {
      name = appOverride.name;
      label = appOverride.name;
    } else {
      let pkgLabel: string;
      if (pkg.name) {
        const sanitized = sanitizeForHostname(pkg.name);
        pkgLabel = sanitized || rel.replace(/\//g, "-");
      } else {
        pkgLabel = rel.replace(/\//g, "-");
      }
      name = pkgLabel === projectName ? projectName : `${pkgLabel}.${projectName}`;
      label = pkg.scope ? `@${pkg.scope}/${pkg.name}` : (pkg.name ?? rel);
    }

    const identityKey = appOverride.worktree?.prefix ?? "last-segment";
    let identity = identities.get(identityKey);
    if (identity === undefined) {
      identity = resolveWorktreeIdentity(wsRoot, appOverride.worktree);
      identities.set(identityKey, identity);
    }
    const worktree = resolveWorktreeNaming({
      cwd: wsRoot,
      config: appOverride.worktree,
      override: worktreeOverride,
      identity,
    });
    const originIdentity = hasNestedGitBoundary(pkg.dir, wsRoot)
      ? resolveWorktreeIdentity(pkg.dir, appOverride.worktree)
      : identity;
    const origin = routeOriginFromIdentity(pkg.dir, originIdentity);
    const envVarNaming = resolveNamingOrThrow(envVarOverrides, {
      portVar: appOverride.portVar,
      hostVar: appOverride.hostVar,
    });
    apps.push({
      pkg,
      baseName: name,
      naming: worktree,
      label,
      commandArgs,
      allocation: resolveAppAllocation(appOverride, process.env),
      bindHost: resolveAppHostOrExit(appOverride),
      origin,
      proxied,
      usesPortless: scriptUsesPortless(effectiveScript, pkg.dir),
      envVarNaming,
    });
  }

  if (apps.length === 0) {
    console.error(colors.yellow(`No workspace packages have a "${scriptName}" script.`));
    process.exit(1);
  }

  apps.sort((a, b) => a.label.localeCompare(b.label));
  const proxiedApps = apps.filter((a) => a.proxied);
  const taskApps = apps.filter((a) => !a.proxied);

  if (envAllocation.port !== undefined && proxiedApps.length > 1) {
    throw new UsageError(
      `PORTLESS_APP_PORT sets one port, but this run starts ${proxiedApps.length} apps.`,
      [
        "Set appPort for each app in portless.json, or unset PORTLESS_APP_PORT.",
        'Example: { "apps": { "packages/web": { "appPort": 4100 }, "packages/api": { "appPort": 4200 } } }',
      ]
    );
  }

  reporter.banner();

  let { dir, port, tls, tlds, lanMode } = await discoverState();

  if (proxiedApps.length > 0) {
    let multiDesired: ProxyDesiredState;
    try {
      multiDesired = resolveProxyDesiredState(new ProxyState(dir).read());
    } catch (err) {
      console.error(colors.red(`Error: ${(err as Error).message}`));
      process.exit(1);
    }

    // Check hostname collisions before starting the proxy so a config mistake
    // cannot leave a proxy or app children behind. A running proxy keeps its
    // own TLDs; otherwise an explicit env override decides a fresh start.
    const where = (app: MultiAppEntry) =>
      `"${app.label}" (${path.relative(wsRoot, app.pkg.dir).replace(/\\/g, "/") || "."})`;
    const checkHostnameCollisions = (tldsForCheck: readonly string[]) => {
      const seen = new Map<string, MultiAppEntry>();
      for (const app of proxiedApps) {
        for (const hostname of buildHostnames(app, tldsForCheck)) {
          const existing = seen.get(hostname);
          if (existing) {
            throw new Error(
              `Duplicate hostname "${hostname}" for ${where(existing)} and ${where(app)}. Set unique "name" overrides; if using worktree.hostnameTemplate, include {name}.`
            );
          }
          seen.set(hostname, app);
        }
      }
    };
    const preflightTlds = await resolvePreflightTlds(tlds, multiDesired);
    checkHostnameCollisions(preflightTlds);
    for (const appHost of new Set(proxiedApps.map((app) => app.bindHost))) {
      if (appHost !== undefined) await requireAppHostAvailable(appHost);
    }

    const ensureResult = await ensureProxyRunning(multiDesired);
    if (ensureResult.started) {
      dir = ensureResult.state.dir;
      port = ensureResult.state.port;
      tls = ensureResult.state.tls;
      tlds = ensureResult.state.tlds;
      lanMode = ensureResult.state.lanMode;
    } else {
      // Proxy was already running; re-discover to pick up current state.
      ({ dir, port, tls, tlds, lanMode } = await discoverState());
    }

    // Recheck if the proxy settled on different TLDs than the preflight read.
    if (tlds.join("\u0000") !== preflightTlds.join("\u0000")) {
      checkHostnameCollisions(tlds);
    }

    await trustProxyCaIfAllowed(dir, tls);

    await requireProxyBindHostSupport(
      port,
      tls,
      proxiedApps.map((app) => app.bindHost)
    );
  }

  const appTlds = selectAppTlds(tlds, requestedTldsFromEnv());

  if (turboStarter) {
    await runWithTurbo(
      wsRoot,
      dir,
      port,
      tls,
      appTlds,
      lanMode,
      scriptName,
      turboStarter,
      proxiedApps,
      taskApps,
      extraArgs,
      reporter,
      noStdin
    );
  } else {
    await runWithDirectSpawn(dir, port, tls, appTlds, lanMode, proxiedApps, taskApps, reporter);
  }
}

const STOP_GRACE_MS = 1_000;
const CHILD_STOP_POLL_MS = 50;

/** Remove the routes a multi-app run registered before it failed to start every app. */
function removeRegisteredRoutes(
  entries: readonly { store: RouteStore; hostnames: string[] }[]
): void {
  for (const { store, hostnames } of entries) {
    try {
      store.remove(hostnames, process.pid);
    } catch {
      continue;
    }
  }
}

/** Whether a child or anything left behind in its process group is still running. */
function hasLiveChildTree(child: ReturnType<typeof spawn>): boolean {
  if (child.exitCode === null && child.signalCode === null) return true;
  if (isWindows || child.pid === undefined || child.pid <= 1) return false;
  const members = listProcessGroupMembers(child.pid);
  if (members !== null) return members.length > 0;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Stop spawned app children, escalating to SIGKILL while a process group still runs. */
async function stopSpawnedChildren(
  children: readonly ReturnType<typeof spawn>[],
  settlements: readonly Promise<void>[]
): Promise<void> {
  for (const child of children) {
    killTree(child, "SIGTERM");
  }
  if (await waitForChildTreesToStop(children, settlements, STOP_GRACE_MS)) return;
  for (const child of children) {
    if (hasLiveChildTree(child)) {
      killTree(child, "SIGKILL");
    }
  }
  await waitForChildTreesToStop(children, settlements, STOP_GRACE_MS);
}

/**
 * Resolve true once every child settled and no process group it led keeps a live
 * member, so a wrapper that exits on SIGTERM cannot hide a running grandchild.
 */
async function waitForChildTreesToStop(
  children: readonly ReturnType<typeof spawn>[],
  settlements: readonly Promise<void>[],
  timeoutMs: number
): Promise<boolean> {
  let settled = false;
  void Promise.allSettled(settlements).then(() => {
    settled = true;
  });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const stopped = settled && !children.some(hasLiveChildTree);
    if (stopped || Date.now() >= deadline) return stopped;
    await new Promise((resolve) => setTimeout(resolve, CHILD_STOP_POLL_MS));
  }
}

async function runWithTurbo(
  wsRoot: string,
  stateDir: string,
  proxyPort: number,
  tls: boolean,
  tlds: string[],
  lanMode: boolean,
  scriptName: string,
  turboStarter: TurboRootStarter,
  proxiedApps: MultiAppEntry[],
  taskApps: MultiAppEntry[],
  extraArgs: string[],
  reporter: RunReporter,
  noStdin: boolean
): Promise<void> {
  const store = new RouteStore(stateDir);
  const peers = collectPeerApps(proxiedApps, tlds, proxyPort, tls);
  const peerWarner = proxiedApps.find((app) => !app.usesPortless);
  const caPath = tls ? path.join(stateDir, "ca.pem") : undefined;

  const manifest: Record<string, ManifestEntry> = {};
  const routes: { hostnames: string[] }[] = [];
  const appUrls: { label: string; url: string }[] = [];

  try {
    for (const app of proxiedApps) {
      if (app.usesPortless) {
        appUrls.push({ label: app.label, url: "(managed by portless)" });
        const entry = childEnv({ lan: lanMode }, { peers, caPath }).env;
        if (Object.keys(entry).length > 0) manifest[app.pkg.dir] = entry;
        continue;
      }

      const hostnames = buildHostnames(app, tlds);
      store.recoverCorruptRoutesFile();
      const appPort = (
        await store.register({
          hostnames,
          pid: process.pid,
          port: app.allocation.port,
          strategy: app.allocation.strategy,
          range: app.allocation.range,
          ...(app.bindHost === undefined ? {} : { bindHost: app.bindHost }),
          ...app.origin,
        })
      ).port;
      routes.push({ hostnames });
      const urls = formatUrls(hostnames, proxyPort, tls);
      const url = urls[0]!;
      appUrls.push({ label: app.label, url });

      await reportHostsSyncHere(hostnames, proxyPort, tls, lanMode);

      const hostBind = bindHostFor({
        framework: resolveFrameworkBasename(app.commandArgs, app.pkg.dir),
        runtime: resolveCommandRuntime(app.commandArgs, app.pkg.dir),
        lanMode: lanMode || isLanEnvEnabled(),
        appHost: app.bindHost,
      });
      manifest[app.pkg.dir] = childEnv(
        { port: appPort, host: hostBind, url, tlds, lan: lanMode },
        {
          peers,
          naming: app.envVarNaming,
          caPath,
          onWarning:
            app === peerWarner
              ? (msg: string) => console.warn(colors.yellow(`[${app.label}] ${msg}`))
              : undefined,
        }
      ).env;
      if (hostBind === undefined) {
        Object.defineProperty(manifest[app.pkg.dir], app.envVarNaming.hostVar, {
          value: null,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
  } catch (err) {
    removeRegisteredRoutes(routes.map((entry) => ({ store, ...entry })));
    throw err;
  }

  const sharedEnv = childEnv({ lan: lanMode }, { peers, caPath }).env;
  if (Object.keys(sharedEnv).length > 0) {
    for (const app of taskApps) {
      if (!app.usesPortless && !Object.hasOwn(manifest, app.pkg.dir)) {
        manifest[app.pkg.dir] = sharedEnv;
      }
    }
  }

  const envPublication = new EnvPublication(stateDir);
  envPublication.publish(manifest);
  process.once("exit", () => envPublication.retire());

  if (appUrls.length > 0) {
    const maxLabel = Math.max(...appUrls.map((a) => a.label.length));
    for (const { label, url } of appUrls) {
      const pad = " ".repeat(maxLabel - label.length);
      console.error(`  ${label}${pad}  ${chalk.dim(url)}`);
    }
  }
  reporter.tableEnd();

  const pm = detectPackageManager(wsRoot);
  const passThrough = (separators: number) =>
    extraArgs.length > 0 && separators > 0
      ? [...Array.from({ length: separators }, () => "--"), ...extraArgs]
      : extraArgs;
  let turboArgs: string[];
  switch (turboStarter.kind) {
    case "root-script":
      turboArgs = scriptRunCommand(pm, scriptName, wsRoot, passThrough(turboStarter.separators));
      break;
    case "direct-turbo":
      turboArgs = packageManagerExec(pm, ["turbo", "run", scriptName, ...passThrough(1)]);
      break;
  }

  const turboChild = spawnChild(turboArgs, {
    stdio: noStdin ? ["ignore", "inherit", "inherit"] : "inherit",
    cwd: wsRoot,
    env: {
      ...process.env,
      ...sharedEnv,
      NODE_OPTIONS: buildNodeOptions(stateDir),
    },
  });

  const SIGKILL_TIMEOUT_MS = 5_000;

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;

    killTree(turboChild, "SIGTERM");
    setTimeout(() => {
      if (turboChild.exitCode === null && !turboChild.killed) {
        killTree(turboChild, "SIGKILL");
      }
    }, SIGKILL_TIMEOUT_MS).unref();

    for (const { hostnames } of routes) {
      try {
        store.remove(hostnames, process.pid);
      } catch {
        continue;
      }
    }
  };

  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
  process.on("SIGHUP", cleanup);

  const exitCode = await new Promise<number | null>((resolve) => {
    let finished = false;
    const finishSettle = (code: number | null, error?: Error) => {
      if (finished) return;
      finished = true;
      if (error) console.error(colors.red(`Failed to run ${turboArgs[0]}: ${error.message}`));
      resolve(code);
    };
    turboChild.on("error", (err) => finishSettle(1, err));
    turboChild.on("exit", (code) => finishSettle(code));
  });

  process.removeListener("SIGINT", cleanup);
  process.removeListener("SIGTERM", cleanup);
  process.removeListener("SIGHUP", cleanup);
  cleanup();
  envPublication.retire();

  if (exitCode !== 0 && exitCode !== null) {
    process.exit(exitCode);
  }
}

async function runWithDirectSpawn(
  stateDir: string,
  proxyPort: number,
  tls: boolean,
  tlds: string[],
  lanMode: boolean,
  proxiedApps: MultiAppEntry[],
  taskApps: MultiAppEntry[],
  reporter: RunReporter
): Promise<void> {
  const children: ReturnType<typeof spawn>[] = [];
  const exitCodes = new Map<MultiAppEntry, number | null>();
  const appUrls: { label: string; url: string }[] = [];
  const routeEntries: { store: RouteStore; hostnames: string[] }[] = [];
  const settlements: Promise<void>[] = [];
  const peers = collectPeerApps(proxiedApps, tlds, proxyPort, tls);
  const peerWarner = proxiedApps.find((app) => !app.usesPortless);
  let stopping = false;

  try {
    for (const app of proxiedApps) {
      const { child, displayUrl, route, settled } = await spawnProxiedApp(
        app,
        stateDir,
        proxyPort,
        tls,
        tlds,
        lanMode,
        peers,
        app === peerWarner,
        exitCodes,
        () => stopping
      );
      children.push(child);
      settlements.push(settled);
      if (route) routeEntries.push(route);
      appUrls.push({ label: app.label, url: displayUrl });
    }
  } catch (err) {
    stopping = true;
    await stopSpawnedChildren(children, settlements);
    removeRegisteredRoutes(routeEntries);
    throw err;
  }

  const taskLabels: string[] = [];
  for (const app of taskApps) {
    const { child, settled } = spawnTaskApp(app, stateDir, tls, lanMode, peers, exitCodes);
    children.push(child);
    settlements.push(settled);
    taskLabels.push(app.label);
  }

  // Print a clean summary after all processes are spawned.
  if (appUrls.length > 0) {
    const maxLabel = Math.max(...appUrls.map((a) => a.label.length));
    for (const { label, url } of appUrls) {
      const pad = " ".repeat(maxLabel - label.length);
      console.error(`  ${label}${pad}  ${chalk.dim(url)}`);
    }
  }
  reporter.tableEnd();

  const SIGKILL_TIMEOUT_MS = 5_000;

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    stopping = true;

    for (const child of children) {
      killTree(child, "SIGTERM");
    }
    setTimeout(() => {
      for (const child of children) {
        if (hasLiveChildTree(child)) {
          killTree(child, "SIGKILL");
        }
      }
    }, SIGKILL_TIMEOUT_MS).unref();

    for (const { store, hostnames } of routeEntries) {
      try {
        store.remove(hostnames, process.pid);
      } catch {
        continue;
      }
    }
  };

  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
  process.on("SIGHUP", cleanup);

  await Promise.all(settlements);
  process.removeListener("SIGINT", cleanup);
  process.removeListener("SIGTERM", cleanup);
  process.removeListener("SIGHUP", cleanup);

  const failed = [...exitCodes.entries()].filter(([, code]) => code !== 0 && code !== null);
  if (failed.length > 0) {
    console.error(
      colors.red(
        `\n${failed.length} app${failed.length === 1 ? "" : "s"} exited with errors: ${failed.map(([app, code]) => `${app.label} (${code})`).join(", ")}`
      )
    );
    process.exit(1);
  }
}

async function handleRunMode(
  args: string[],
  globalScript: string | undefined,
  worktreeOverride: null | undefined,
  reporter: RunReporter,
  noStdin: boolean,
  envVarOverrides: EnvVarOverrides
): Promise<void> {
  const parsed = parseRunArgs(args);

  const appConfig = loadAppConfig();

  if (parsed.commandArgs.length === 0) {
    const scriptName = globalScript ?? appConfig?.script ?? "dev";
    const resolved = resolveScriptCommand(scriptName, process.cwd());
    if (resolved) {
      parsed.commandArgs = resolved;
    }
  }

  if (parsed.commandArgs.length === 0) {
    throw new UsageError("No command provided.", [
      "Usage:",
      "  portless run <command...>",
      "Example:",
      "  portless run next dev",
    ]);
  }

  let baseNames: string[];
  let nameSource: string;

  if (parsed.names.length > 0) {
    baseNames = [...new Set(parsed.names)];
    nameSource = parsed.names.length === 1 ? "--name flag" : "--name flags";
  } else if (appConfig?.name) {
    baseNames = [appConfig.name];
    nameSource = appConfig.source;
  } else {
    const inferred = inferProjectName();
    baseNames = [inferred.name];
    nameSource = inferred.source;
  }

  const override = parsed.noWorktree || worktreeOverride === null ? null : parsed.prefix;
  const cwd = process.cwd();
  const identity = resolveWorktreeIdentity(cwd, appConfig?.worktree);
  const worktree = resolveWorktreeNaming({
    cwd,
    config: appConfig?.worktree,
    override,
    identity,
  });
  const origin = routeOriginFromIdentity(cwd, identity);
  const baseAllocation = resolveAppAllocation(
    appConfig,
    parsed.appPort !== undefined ? { ...process.env, PORTLESS_APP_PORT: undefined } : process.env
  );
  const allocation: AppPortAllocation =
    parsed.appPort !== undefined ? { ...baseAllocation, port: parsed.appPort } : baseAllocation;
  const appHost = resolveAppHost(parsed.appHost, appConfig);

  const { dir, port, tls, tlds, lanMode, lanIp } = await discoverState();
  const store = new RouteStore(dir);
  await runApp(
    store,
    port,
    dir,
    { baseNames, naming: worktree, nameSource, childPrefix: override ?? undefined },
    parsed.commandArgs,
    tls,
    tlds,
    parsed.force,
    allocation,
    appHost,
    origin,
    lanMode,
    lanIp,
    reporter,
    noStdin,
    resolveNamingOrThrow(envVarOverrides, appConfig ?? undefined),
    parsed.lazy
  );
}

const NAMED_USAGE = [
  "Usage:",
  "  portless <name> <command...>",
  "Example:",
  "  portless myapp next dev",
];

async function handleNamedMode(
  args: string[],
  explicitName: boolean,
  reporter: RunReporter,
  noStdin: boolean,
  envVarOverrides: EnvVarOverrides
): Promise<void> {
  const { name, hasCommand } = readNamedArgs(args);
  const suggestion = explicitName || hasCommand ? undefined : suggestCommand(name);
  if (name && suggestion) {
    throw new UsageError("No command provided.", [
      `"${name}" is not a portless command. Did you mean:`,
      `  portless ${suggestion}`,
      ...NAMED_USAGE,
    ]);
  }

  const parsed = parseAppArgs(args);

  if (parsed.commandArgs.length === 0) {
    throw new UsageError("No command provided.", NAMED_USAGE);
  }

  const appConfig = loadAppConfig();

  const nameInput = { baseName: parsed.name, naming: null };
  buildHostnames(nameInput, [DEFAULT_TLD]);

  const cwd = process.cwd();
  const identity = resolveWorktreeIdentity(cwd);
  const origin = routeOriginFromIdentity(cwd, identity);
  const baseAllocation = resolveAppAllocation(
    appConfig,
    parsed.appPort !== undefined ? { ...process.env, PORTLESS_APP_PORT: undefined } : process.env
  );
  const allocation: AppPortAllocation =
    parsed.appPort !== undefined ? { ...baseAllocation, port: parsed.appPort } : baseAllocation;
  const appHost = resolveAppHost(parsed.appHost, appConfig);

  const { dir, port, tls, tlds, lanMode, lanIp } = await discoverState();
  const store = new RouteStore(dir);
  await runApp(
    store,
    port,
    dir,
    { baseNames: [parsed.name], naming: null },
    parsed.commandArgs,
    tls,
    tlds,
    parsed.force,
    allocation,
    appHost,
    origin,
    lanMode,
    lanIp,
    reporter,
    noStdin,
    resolveNamingOrThrow(envVarOverrides, appConfig ?? undefined),
    parsed.lazy
  );
}

// ---------------------------------------------------------------------------
// Docker Compose
// ---------------------------------------------------------------------------

function printComposeHelp(): void {
  console.log(`
${colors.bold("portless compose")} - Run a Docker Compose project behind portless.

Each service that publishes an HTTP port gets ${colors.cyan("<service>.<project>.localhost")}.
Database and cache ports such as 5432, 3306, 6379, and 27017 keep their
published port.

${colors.bold("Usage:")}
  ${colors.cyan("portless compose up [args...]")}       Start the project and register routes
  ${colors.cyan("portless compose up -d [args...]")}    Start detached; routes stay until down
  ${colors.cyan("portless compose down [args...]")}     Stop the project and remove its routes
  ${colors.cyan("portless compose <command> [args]")}   Any other compose command, unchanged

Global compose flags (-f, -p, --profile, --env-file, --project-directory) go
before the command, as with docker compose.

${colors.bold("Examples:")}
  portless compose up                  # -> https://web.myapp.localhost
  portless compose -f compose.dev.yml up -d
  portless compose down

${colors.bold("Service labels:")}
  portless.enable: "false"     Leave the service and its ports unchanged
  portless.name: <name>        Use <name> instead of the service name
  portless.ports: 3000,9229    Route only these container ports

${colors.bold("Notes:")}
  portless picks a free port on 127.0.0.1 for each HTTP port and reuses it,
  so routes keep working after restart, after stop and start, and when Docker
  restarts the container. A routed service can't scale past one container.
  A service with several HTTP ports also gets <port>.<service>.<project>.
  Each routed service gets __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS, so a Vite
  dev server in a container accepts its portless hostname.
  Start the project with portless compose up, because a plain docker compose
  up recreates the containers with their original ports.
`);
}

/** Host ports for compose routes. Separate from the 4000-4999 range of portless run. */
const COMPOSE_MIN_PORT = 14000;
const COMPOSE_MAX_PORT = 14999;

/** Run docker compose and capture its output. */
function dockerCompose(
  args: string[],
  input?: string
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("docker", ["compose", ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...(input === undefined ? {} : { input }),
  });
  if (result.error) throw new Error(`could not run docker compose: ${result.error.message}`);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Run docker compose attached to this terminal. */
function spawnDockerCompose(
  args: string[],
  input?: string
): {
  child: ReturnType<typeof spawn>;
  exited: Promise<number>;
} {
  const child = spawn("docker", ["compose", ...args], {
    stdio: [input === undefined ? "inherit" : "pipe", "inherit", "inherit"],
  });
  if (input !== undefined) child.stdin?.end(input);
  const exited = new Promise<number>((resolve) => {
    child.on("error", (err) => {
      console.error(colors.red(`Error: could not run docker compose: ${err.message}`));
      resolve(1);
    });
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
  return { child, exited };
}

/** Running containers of a compose invocation, or null when `ps` fails. */
function readComposeContainers(
  globals: string[],
  opts: { all?: boolean; input?: string } = {}
): ComposeContainers | null {
  const result = dockerCompose(
    [...globals, "ps", "--format", "json", ...(opts.all ? ["--all"] : [])],
    opts.input
  );
  if (result.status !== 0) return null;
  try {
    return parseContainers(result.stdout);
  } catch {
    return null;
  }
}

/** Project name from the compose file, or undefined when there is none to read. */
function readComposeProjectName(globals: string[], input?: string): string | undefined {
  const config = dockerCompose([...globals, "config", "--format", "json"], input);
  if (config.status !== 0) return undefined;
  try {
    return (JSON.parse(config.stdout) as ComposeModel).name;
  } catch {
    return undefined;
  }
}

const COMPOSE_DIR_NAME = "compose";

/** Filenames portless keeps per compose project inside the compose state subdirectory. */
function composeStateFiles(project: string): { model: string; ports: string } {
  return {
    model: `${project}.json`,
    ports: `${project}.ports.json`,
  };
}

/** Run `fn` with a pinned handle on the compose state subdirectory, creating it when asked. */
function withComposeStateDir<T>(
  stateDir: string,
  create: boolean,
  fn: (composeDir: TrustedStateDir) => T
): T | null {
  if (create) {
    return withEnsuredStateDir(stateDir, (handle) => {
      const composeDir = handle.openSubdir(COMPOSE_DIR_NAME, { create: true, mode: 0o700 });
      try {
        return fn(composeDir);
      } finally {
        composeDir.close();
      }
    });
  }
  const opened = openTrustedStateDir(stateDir);
  if (opened.status === "missing") return null;
  if (opened.status !== "ok") {
    throw new Error(`Refusing unsafe state directory ${stateDir}: ${opened.error}`);
  }
  try {
    const composeDir = opened.handle.openSubdir(COMPOSE_DIR_NAME);
    if (!composeDir) return null;
    try {
      return fn(composeDir);
    } finally {
      composeDir.close();
    }
  } finally {
    opened.handle.close();
  }
}

/** Remove named compose state files through a pinned directory handle, warning on failures. */
function removeComposeStateFiles(stateDir: string, names: readonly string[]): void {
  const opened = openTrustedStateDir(stateDir);
  if (opened.status === "missing") return;
  if (opened.status !== "ok") {
    console.warn(colors.yellow(`Could not clean up compose state in ${stateDir}: ${opened.error}`));
    return;
  }
  try {
    const composeDir = opened.handle.openSubdir(COMPOSE_DIR_NAME);
    if (!composeDir) return;
    try {
      for (const name of names) {
        try {
          composeDir.removeFile(name);
        } catch (error) {
          console.warn(
            colors.yellow(
              `Could not remove compose state file ${name}: ${error instanceof Error ? error.message : String(error)}`
            )
          );
        }
      }
    } finally {
      composeDir.close();
    }
  } catch (error) {
    console.warn(
      colors.yellow(
        `Could not clean up compose state in ${stateDir}: ${error instanceof Error ? error.message : String(error)}`
      )
    );
  } finally {
    opened.handle.close();
  }
}

async function composeDown(args: string[], globals: string[], input?: string): Promise<never> {
  // An explicit name wins. Otherwise read it from the containers, so down
  // works without the compose file and after services were renamed, and
  // fall back to the file when no container is left.
  const project =
    explicitProject(globals) ??
    process.env.COMPOSE_PROJECT_NAME ??
    readComposeContainers(globals, { all: true, input })?.projects[0] ??
    readComposeProjectName(globals, input);
  const code = await spawnDockerCompose(args, input).exited;
  // A failed down leaves the containers running, so their routes stay.
  if (code !== 0 || !project) process.exit(code);
  const after = readComposeContainers(["-p", project]);
  if (!after) {
    console.warn(
      colors.yellow("Could not read the project's containers. Routes were left in place.")
    );
    process.exit(code);
  }
  const { dir, tlds } = await discoverState();
  const store = new RouteStore(dir, { onWarning: (msg) => console.warn(colors.yellow(msg)) });
  store.recoverCorruptRoutesFile();
  const aliases = store.loadRoutes().filter((r) => r.pid === 0);
  try {
    store.remove(staleAliases(aliases, project, tlds, after));
  } catch (error) {
    void error;
  }
  if (after.ports.size === 0) {
    // The resolved model can hold env_file values; drop it with the project.
    const files = composeStateFiles(project);
    removeComposeStateFiles(dir, [files.model, files.ports]);
  }
  process.exit(code);
}

/** Reject a compose invocation whose own global flags do not parse. */
function assertComposeGlobals(globals: readonly string[]): void {
  const error = composeGlobalError(globals);
  if (error) throw new UsageError(error, ["See: portless compose --help"]);
}

async function handleCompose(args: string[]): Promise<void> {
  const composeArgs = args.slice(1);
  const { globals, subcommand, rest, dockerArgs } = splitComposeArgs(composeArgs);
  const childHelp = rest.includes("--help") || rest.includes("-h");
  const globalHelp = isGlobalFlagSet(globals, ["--help", "-h"]);

  if (!subcommand) {
    if (!globalHelp) assertComposeGlobals(globals);
    printComposeHelp();
    process.exit(0);
  }

  if (isPortlessSkipped()) process.exit(await spawnDockerCompose(dockerArgs).exited);

  if (!globalHelp) assertComposeGlobals(globals);

  if (globalHelp || childHelp || (subcommand !== "up" && subcommand !== "down")) {
    process.exit(await spawnDockerCompose(dockerArgs).exited);
  }

  try {
    // stdin can be read once; keep it for every compose call that needs the file.
    const input = readsComposeFromStdin(globals) ? fs.readFileSync(0, "utf8") : undefined;
    if (subcommand === "down") await composeDown(dockerArgs, globals, input);

    // Include every profile so `up <service>` can start a service from an
    // inactive profile; compose still applies the user's --profile flags at up.
    const config = dockerCompose(
      [...globals, "--profile", "*", "config", "--format", "json"],
      input
    );
    if (config.status !== 0) {
      process.stderr.write(config.stderr);
      throw new Error("docker compose config failed.");
    }
    await composeUp(JSON.parse(config.stdout) as ComposeModel, globals, rest);
  } catch (err) {
    if (err instanceof RouteConflictError) {
      console.error(colors.red(`Error: ${formatRouteConflict(err, "compose")}`));
      process.exit(1);
    }
    console.error(colors.red(`Error: ${(err as Error).message}`));
    process.exit(1);
  }
}

/** Refuse a project whose hostnames would collide with another project's, like fd_x and fd-x. */
function assertUniqueProjectLabel(stateDir: string, project: string): void {
  withComposeStateDir(stateDir, false, (composeDir) => {
    for (const file of composeDir.listEntries()) {
      if (!file.endsWith(".json") || file.endsWith(".ports.json")) continue;
      let other: string;
      try {
        const raw = composeDir.readFile(file);
        if (raw === null) continue;
        other = (JSON.parse(raw.toString("utf8")) as ComposeModel).name;
      } catch {
        continue;
      }
      if (other !== project && projectLabel(other) === projectLabel(project)) {
        throw new Error(
          `Projects "${other}" and "${project}" share the hostname suffix ${projectLabel(project)}. Run portless compose -p ${other} down, or rename one project.`
        );
      }
    }
  });
}

/** Ports saved by every other compose project in the state dir. */
function reservedComposePorts(stateDir: string, project: string): Set<number> {
  const reserved = new Set<number>();
  const own = composeStateFiles(project).ports;
  withComposeStateDir(stateDir, false, (composeDir) => {
    for (const file of composeDir.listEntries()) {
      if (!file.endsWith(".ports.json") || file === own) continue;
      try {
        const raw = composeDir.readFile(file);
        if (raw === null) continue;
        const ports = JSON.parse(raw.toString("utf8")) as Record<string, number>;
        for (const port of Object.values(ports)) if (typeof port === "number") reserved.add(port);
      } catch {
        void 0;
      }
    }
  });
  return reserved;
}

/** Fixed host ports for the project's routed container ports, saved for the next up. */
async function allocateComposePorts(
  stateDir: string,
  project: string,
  keys: string[]
): Promise<Map<string, number>> {
  const portsFile = composeStateFiles(project).ports;
  let stored: Record<string, number> = {};
  try {
    withComposeStateDir(stateDir, false, (composeDir) => {
      const raw = composeDir.readFile(portsFile);
      if (raw !== null) stored = JSON.parse(raw.toString("utf8")) as Record<string, number>;
    });
  } catch {
    void 0;
  }
  const ports = await allocatePorts(keys, stored, {
    min: COMPOSE_MIN_PORT,
    max: COMPOSE_MAX_PORT,
    ours: new Set(readComposeContainers(["-p", project])?.ports.values() ?? []),
    reserved: reservedComposePorts(stateDir, project),
    isFree: isPortFree,
  });
  withComposeStateDir(stateDir, true, (composeDir) => {
    composeDir.writeAtomicFile(
      portsFile,
      JSON.stringify(Object.fromEntries(ports), null, 2),
      0o600
    );
  });
  return ports;
}

async function composeUp(source: ComposeModel, globals: string[], rest: string[]): Promise<never> {
  let state = await discoverState();
  const ensured = await ensureProxyRunning(
    resolveProxyDesiredState(new ProxyState(state.dir).read())
  );
  if (ensured.started) {
    state = ensured.state;
    await trustProxyCaIfAllowed(state.dir, state.tls);
  } else {
    const running = new ProxyState(state.dir).read();
    state = {
      ...state,
      tlds: running.tlds,
      lanMode: running.lanIp !== null,
      lanIp: running.lanIp,
    };
  }
  const { dir, port: proxyPort, tls, tlds, lanMode } = state;
  const appTlds = selectAppTlds(tlds, requestedTldsFromEnv());
  const store = new RouteStore(dir);

  const project = source.name;
  const files = composeStateFiles(project);
  withComposeStateDir(dir, true, () => undefined);
  assertUniqueProjectLabel(dir, project);

  const planOpts = {
    hostnamesFor: (name: string) => buildHostnames(name, appTlds),
    urlFor: (hostname: string) => formatUrl(hostname, proxyPort, tls),
    viteAllowedHosts: formatViteAllowedHosts(appTlds),
  };
  // Plan once to learn the routed ports, then again with their fixed host ports.
  const keyOf = (service: string, target: number): string => `${service}:${target}`;
  const keys = [
    ...new Set(planCompose(source, planOpts).routes.map((r) => keyOf(r.service, r.target))),
  ];
  const ports = await allocateComposePorts(dir, project, keys);
  const plan = planCompose(source, {
    ...planOpts,
    portFor: (service, target) => ports.get(keyOf(service, target)),
  });

  const modelPath = withComposeStateDir(dir, true, (composeDir) => {
    composeDir.writeAtomicFile(files.model, JSON.stringify(plan.model, null, 2), 0o600);
    return path.join(composeDir.canonical, files.model);
  })!;

  console.error(colors.bold(`\nportless compose ${plan.project}\n`));
  for (const k of plan.kept) {
    const where = k.published ? `host port ${k.published}` : "an ephemeral port";
    const verb = k.dropped ? "drops" : "keeps";
    console.error(colors.gray(`  ${k.service}:${k.target} ${verb} ${where} (${k.reason})`));
  }
  if (plan.routes.length === 0) {
    console.error(colors.yellow("No published HTTP ports found. Nothing to route."));
  }

  const upArgs = buildUpArgs({
    globals,
    rest,
    project: plan.project,
    modelPath,
    cwd: process.cwd(),
    composeFileEnv: process.env.COMPOSE_FILE,
    pathSeparator: process.env.COMPOSE_PATH_SEPARATOR,
  });
  const detached = isDetachedUp(rest);
  const ownerPid = detached ? 0 : process.pid;
  const registered = new Map<string, number>();
  // Conflicts are retried on every sync (the owner may exit) but reported once.
  const conflicts = new Set<string>();

  // Register the routes of running services. Ports are fixed, so this only
  // picks up services as they start.
  let syncInFlight = false;
  let syncPromise: Promise<boolean> | undefined;
  const sync = async (): Promise<boolean> => {
    if (syncInFlight) return syncPromise ?? true;
    syncInFlight = true;
    syncPromise = (async () => {
      try {
        const containers = readComposeContainers(["-p", plan.project]);
        if (!containers) return false;
        for (const route of plan.routes) {
          const port = routePort(route, containers);
          const primary = route.hostnames[0]!;
          if (port === undefined || registered.get(primary) === port) continue;
          try {
            await store.register({
              hostnames: route.hostnames,
              pid: ownerPid,
              port,
              force: isAliasConflict(store, primary),
            });
          } catch (err) {
            if (!(err instanceof RouteConflictError)) throw err;
            if (!conflicts.has(primary)) {
              console.error(colors.red(`Error: ${formatRouteConflict(err, "compose")}`));
            }
            conflicts.add(primary);
            continue;
          }
          conflicts.delete(primary);
          registered.set(primary, port);
          console.error(colors.cyan(`  -> ${route.url}  (${route.service}:${route.target})`));
        }
        return true;
      } finally {
        syncInFlight = false;
      }
    })();
    return syncPromise;
  };

  if (detached) {
    const code = await spawnDockerCompose(upArgs).exited;
    if (code === 0) {
      console.error("");
      if (!(await sync())) {
        console.warn(
          colors.yellow(
            "Could not read the project's containers, so no routes were registered. Run portless compose up -d again."
          )
        );
      }
      if (registered.size > 0)
        await reportHostsSyncHere([...registered.keys()], proxyPort, tls, lanMode);
    }
    process.exit(code !== 0 ? code : conflicts.size > 0 ? 1 : 0);
  }

  // Foreground: compose owns the terminal. portless registers routes as
  // services start and drops them when compose exits.
  const { child, exited } = spawnDockerCompose(upArgs);
  let reported = false;
  const timer = setInterval(() => {
    void sync().then(() => {
      if (!reported && registered.size > 0) {
        reported = true;
        void reportHostsSyncHere([...registered.keys()], proxyPort, tls, lanMode);
      }
    });
  }, 1000);
  // Ctrl+C reaches compose through the process group; wait for it to stop.
  process.on("SIGINT", () => {});
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  const code = await exited;
  clearInterval(timer);
  if (syncInFlight && syncPromise) await syncPromise;
  for (const route of plan.routes) {
    try {
      store.remove(route.hostnames, process.pid);
    } catch {
      continue;
    }
  }
  removeComposeStateFiles(dir, [files.model]);
  process.exit(code);
}

function isAliasConflict(store: RouteStore, hostname: string): boolean {
  store.recoverCorruptRoutesFile();
  return store.loadRoutes().some((r) => r.hostname === hostname && r.pid === 0);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/** True when PORTLESS=0 (or false/skip) asks portless to run commands directly. */
function isPortlessSkipped(): boolean {
  const value = process.env.PORTLESS;
  return value === "0" || value === "false" || value === "skip";
}

interface CommandEntry {
  run: (
    args: string[],
    context: {
      globalScript?: string;
      worktreeOverride?: null;
      reporter: RunReporter;
      noStdin: boolean;
      envVarOverrides: EnvVarOverrides;
    }
  ) => Promise<void>;
  help?: () => void;
}

const COMMANDS: Record<CommandName, CommandEntry> = {
  run: {
    run: (args, { globalScript, worktreeOverride, reporter, noStdin, envVarOverrides }) =>
      handleRunMode(
        args.slice(1),
        globalScript,
        worktreeOverride,
        reporter,
        noStdin,
        envVarOverrides
      ),
  },
  get: { run: handleGet, help: printGetHelp },
  env: { run: handleEnv, help: printEnvHelp },
  list: { run: handleList, help: printListHelp },
  alias: { run: handleAlias },
  compose: { run: handleCompose },
  proxy: { run: handleProxy, help: printProxyHelp },
  service: {
    run: (args) => handleService(args, { entryScript: getEntryScript() }),
    help: printServiceHelp,
  },
  hosts: { run: handleHosts, help: printHostsHelp },
  doctor: { run: handleDoctor, help: printDoctorHelp },
  trust: { run: handleTrust, help: printTrustHelp },
  clean: { run: handleClean, help: printCleanHelp },
  prune: { run: handlePrune, help: printPruneHelp },
  mcp: { run: (args) => runMcp(args.slice(1)), help: printMcpHelp },
  completion: { run: handleCompletion, help: printCompletionHelp },
};

async function main() {
  if (process.stdin.isTTY) {
    process.on("exit", () => {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // stdin may already be destroyed; non-fatal
      }
    });
  }

  const args = process.argv.slice(2);

  // Block one-off npx / pnpm dlx downloads. Running "sudo npx" is unsafe
  // because it performs package resolution and downloads as root. When
  // portless is installed as a project dependency the env vars still fire,
  // so skip the block if we can find a local installation.
  const isNpx = process.env.npm_command === "exec" && !process.env.npm_lifecycle_event;
  const isPnpmDlx = !!process.env.PNPM_SCRIPT_SRC_DIR && !process.env.npm_lifecycle_event;
  if ((isNpx || isPnpmDlx) && !isLocallyInstalled()) {
    console.error(colors.red("Error: portless should not be run via npx or pnpm dlx."));
    console.error(colors.blue("Install globally or as a project dependency:"));
    console.error(colors.cyan("  npm install -g portless"));
    console.error(colors.cyan("  npm install -D portless"));
    process.exit(1);
  }

  const advancePortlessFlag = (
    index: number,
    spec: Readonly<Record<string, FlagKind>>
  ): number | null => {
    const arg = args[index];
    const equalsIndex = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const kind = spec[equalsIndex === -1 ? arg : arg.slice(0, equalsIndex)];
    if (!kind) return null;
    return index + (kind === "boolean" || kind === "optional-equals" || equalsIndex !== -1 ? 1 : 2);
  };

  const flagLimit = (): number => {
    const separator = args.indexOf("--");
    return separator === -1 ? args.length : separator;
  };

  const skipFlags = (start: number, spec: Readonly<Record<string, FlagKind>>): number => {
    const limit = flagLimit();
    let index = start;
    while (index < limit) {
      const next = advancePortlessFlag(index, spec);
      if (next === null) break;
      index = next;
    }
    return index;
  };

  const globalFlagEnd = (flag: string): number => {
    const limit = flagLimit();
    const index = skipFlags(0, LEADING_FLAG_SPEC);
    if (index >= limit) return limit;
    const mode = args[index];
    if (mode === "run") return skipFlags(index + 1, RUN_FLAG_SPEC);
    if (!APP_FLAG_SPEC[flag]) return 0;
    if (isCommandName(mode)) return index;
    if (mode === "--version" || mode === "-v") return limit;
    return skipFlags(index + (mode === "--name" ? 2 : 1), APP_FLAG_SPEC);
  };

  const commandIndex = skipFlags(0, LEADING_FLAG_SPEC);
  const leadingCommand = args[commandIndex];
  if (
    commandIndex > 0 &&
    isCommandName(leadingCommand) &&
    !["run", "mcp", "compose"].includes(leadingCommand)
  ) {
    args.push(...args.splice(0, commandIndex));
  }

  const stripGlobalFlag = (flag: string, hasValue: boolean): string | boolean | null => {
    const end = globalFlagEnd(flag);
    const idx = args.findIndex(
      (arg, index) => index < end && (arg === flag || (hasValue && arg.startsWith(`${flag}=`)))
    );
    if (idx === -1) return null;
    if (!hasValue) {
      args.splice(idx, 1);
      stripGlobalFlag(flag, false);
      return true;
    }
    const equalsIndex = args[idx].indexOf("=");
    const value = equalsIndex === -1 ? args[idx + 1] : args[idx].slice(equalsIndex + 1);
    if (!value || value.startsWith("-")) return false;
    args.splice(idx, equalsIndex === -1 ? 2 : 1);
    if (stripGlobalFlag(flag, true) !== null) {
      throw new UsageError(`${flag} can only be given once.`);
    }
    return value;
  };

  if (stripGlobalFlag("--lan", false)) applyGlobalFlag("--lan");

  const ipResult = stripGlobalFlag("--ip", true);
  if (ipResult === false) {
    throw new UsageError("--ip requires an IP address.", [
      "  portless --lan --ip 192.168.1.42 run <command>",
    ]);
  }
  if (typeof ipResult === "string") applyGlobalFlag("--ip", ipResult);

  const stripGlobalOptionalEqualsFlag = (flag: string): string | true | null => {
    const end = globalFlagEnd(flag);
    const idx = args.findIndex(
      (arg, index) => index < end && (arg === flag || arg.startsWith(`${flag}=`))
    );
    if (idx === -1) return null;
    const arg = args[idx];
    const value = arg === flag ? true : arg.slice(flag.length + 1);
    if (value === "") throw new UsageError(`${flag}= requires a value.`);
    args.splice(idx, 1);
    if (stripGlobalOptionalEqualsFlag(flag) !== null)
      throw new UsageError(`${flag} can only be given once.`);
    return value;
  };

  for (const [flag, kind] of Object.entries(SHARE_FLAG_SPEC)) {
    if (kind === "boolean") {
      if (stripGlobalFlag(flag, false)) applyGlobalFlag(flag);
    } else if (kind === "value") {
      const result = stripGlobalFlag(flag, true);
      if (result === false) throw new UsageError(`${flag} requires a value.`);
      if (typeof result === "string") applyGlobalFlag(flag, result);
    } else {
      const result = stripGlobalOptionalEqualsFlag(flag);
      if (result !== null) applyGlobalFlag(flag, result === true ? undefined : result);
    }
  }

  const quiet =
    stripGlobalFlag("--quiet", false) === true || isEnabledEnv(process.env.PORTLESS_QUIET);
  const reporter = createRunReporter({ quiet });
  const noStdin = stripGlobalFlag("--no-stdin", false) === true;

  // --script flag: override the default "dev" script for zero-arg mode.
  const scriptResult = stripGlobalFlag("--script", true);
  if (scriptResult === false) {
    throw new UsageError("--script requires a script name.", ["  portless --script start"]);
  }
  const globalScript = typeof scriptResult === "string" ? scriptResult : undefined;

  const portVarResult = stripGlobalFlag("--port-var", true);
  if (portVarResult === false) {
    throw new UsageError("--port-var requires an environment variable name.", [
      "  portless run --port-var APP_PORT <command>",
    ]);
  }
  const hostVarResult = stripGlobalFlag("--host-var", true);
  if (hostVarResult === false) {
    throw new UsageError("--host-var requires an environment variable name.", [
      "  portless run --host-var APP_HOST <command>",
    ]);
  }
  const envVarOverrides: EnvVarOverrides = {
    ...(typeof portVarResult === "string" ? { portVar: portVarResult } : {}),
    ...(typeof hostVarResult === "string" ? { hostVar: hostVarResult } : {}),
  };

  let worktreeOverride: null | undefined;
  const leadingMode = args[skipFlags(0, LEADING_FLAG_SPEC)];
  if (!isCommandName(leadingMode) || leadingMode === "run") {
    for (let index = 0; index < flagLimit(); ) {
      const next = advancePortlessFlag(index, LEADING_FLAG_SPEC);
      if (next === null) break;
      if (args[index] === "--no-worktree") {
        args.splice(index, 1);
        worktreeOverride = null;
      } else {
        index = next;
      }
    }
  }

  // --name flag: treat the next arg as an explicit app name, bypassing
  // subcommand dispatch. Useful when the app name collides with a reserved
  // subcommand (see COMMAND_NAMES).
  if (args[0]?.startsWith("--name=")) {
    args.splice(0, 1, "--name", args[0].slice("--name=".length));
  }
  const explicitName = args[0] === "--name";
  if (explicitName) {
    args.shift();
    if (!args[0]) {
      throw new UsageError("--name requires an app name.", [
        "  portless --name <name> <command...>",
      ]);
    }
  }
  const command = explicitName || !isCommandName(args[0]) ? undefined : COMMANDS[args[0]];
  const isRunCommand = command === COMMANDS.run;
  let runHelp = false;
  if (isRunCommand) {
    for (let index = 1; index < flagLimit(); ) {
      if (args[index] === "--help" || args[index] === "-h") {
        runHelp = true;
        break;
      }
      const next = advancePortlessFlag(index, RUN_FLAG_SPEC);
      if (next === null) break;
      index = next;
    }
  }

  if (
    (!command || isRunCommand) &&
    !runHelp &&
    !["--help", "-h", "--version", "-v"].includes(args[0])
  ) {
    validateEarlyNaming(envVarOverrides, isPortlessSkipped());
  }

  if (
    isPortlessSkipped() &&
    !explicitName &&
    !isRunCommand &&
    (args.length === 0 || args[0] === "--")
  ) {
    const scriptArgs = args[0] === "--" ? args.slice(1) : [];
    const appConfig = loadAppConfig();
    const scriptName = globalScript ?? appConfig?.script ?? "dev";
    const forwardedArgs = forwardScriptExtraArgs(scriptName, process.cwd(), scriptArgs);
    const resolved = resolveScriptCommand(scriptName, process.cwd(), forwardedArgs);
    if (resolved) {
      spawnCommand(resolved, { noStdin });
      return;
    }
    throw new UsageError("No command provided.");
  }

  if (
    isPortlessSkipped() &&
    (isRunCommand || args.length === 0 || (args.length >= 2 && !command))
  ) {
    const parsed = isRunCommand ? parseRunArgs(args.slice(1)) : parseAppArgs(args);
    let commandArgs = parsed.commandArgs;
    if (commandArgs.length === 0 && isRunCommand) {
      const appConfig = loadAppConfig();
      const scriptName = globalScript ?? appConfig?.script ?? "dev";
      const resolved = resolveScriptCommand(scriptName, process.cwd());
      if (resolved) commandArgs = resolved;
    }
    if (commandArgs.length === 0) throw new UsageError("No command provided.");
    spawnCommand(commandArgs, { noStdin });
    return;
  }

  if (command) {
    if (command.help && hasHelpFlag(args)) {
      command.help();
      return;
    }
    await command.run(args, { globalScript, worktreeOverride, reporter, noStdin, envVarOverrides });
    return;
  }
  if (!explicitName) {
    if (args[0] === "--help" || args[0] === "-h") {
      printHelp();
      return;
    }
    if (args.length === 0 || args[0] === "--") {
      const extraArgs = args[0] === "--" ? args.slice(1) : [];
      const handled = await handleDefaultMode(
        globalScript,
        extraArgs,
        worktreeOverride,
        reporter,
        noStdin,
        envVarOverrides
      );
      if (handled) return;
      printHelp();
      return;
    }
    if (args[0] === "--version" || args[0] === "-v") {
      printVersion();
      return;
    }
  }

  await handleNamedMode(args, explicitName, reporter, noStdin, envVarOverrides);
}

main().catch((err: unknown) => {
  if (err instanceof UsageError) {
    console.error(colors.red(`Error: ${err.message}`));
    for (const hint of err.hints) console.error(colors.blue(hint));
    process.exit(2);
  }
  if (err instanceof RouteConflictError) {
    console.error(colors.red(`Error: ${formatRouteConflict(err)}`));
    process.exit(1);
  }
  const message = err instanceof Error ? err.message : String(err);
  console.error(colors.red("Error:"), message);
  process.exit(1);
});
