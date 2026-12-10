import * as fs from "node:fs";
import * as path from "node:path";
import { hasRemainingCATrust } from "./certs.js";
import { LEGACY_SYSTEM_STATE_DIR, USER_STATE_DIR } from "./cli-utils.js";
import { openTrustedStateDir, type TrustedStateDir } from "./state-dir.js";
import { explainUnsafeStateDir, isCleanableStateDir } from "./utils.js";
import { PROXY_FILES } from "./proxy-state.js";

/** Filenames portless creates under a state directory (allowlisted for clean). */
const PORTLESS_STATE_FILES = [
  "routes.json",
  "routes.json.tmp",
  "routes.lock",
  "ca.lock",
  "ca.trusted",
  "ca.trust-refresh-pending",
  "ca.history.json",
  "ca.history-complete",
  "ca.history-overflow",
  "ca-key.pem",
  "ca.pem",
  "server-key.pem",
  "server.pem",
  "server.csr",
  "server-ext.cnf",
  "ca.srl",
  "cloudflared.yml",
  ...PROXY_FILES,
];

const CA_BUNDLE_FILE_PATTERN = /^\.?ca-bundle-[0-9a-f]{16}\.pem(?:\.\d+\.[0-9a-f]+\.tmp)?$/;
const ATOMIC_STATE_TEMP_PATTERN =
  /^\.(?:routes\.json|proxy\.state\.json|proxy\.[a-z-]+|ca\.trusted|ca\.trust-refresh-pending|ca\.history\.json|ca\.history-complete|ca\.history-overflow)\.\d+\.[0-9a-f]+\.tmp$/;
const HOST_CERTS_DIR = "host-certs";
const CA_IDENTITY_FILES = new Set([
  "ca-key.pem",
  "ca.pem",
  "ca.trust-refresh-pending",
  "ca.history.json",
  "ca.history-complete",
  "ca.history-overflow",
  "ca.lock",
]);
const PROXY_RUNTIME_FILES = new Set(PROXY_FILES);
const ROUTE_FILES = new Set(["routes.json", "routes.json.tmp", "routes.lock"]);

export type RemovePortlessStateFilesOptions = {
  preserveCAIdentity?: boolean;
  preserveProxyRuntime?: boolean;
  preserveRoutes?: boolean;
};

export type CATrustRemovalResult = {
  removed: boolean;
  error?: string;
};

export type CollectedStateDirs = {
  dirs: string[];
  failures: string[];
};

/**
 * Canonicalize configured state directories and report invalid paths.
 * Skip legacy system directories that are symlinked or owned by another user.
 */
export function collectStateDirsForCleanupWithFailures(): CollectedStateDirs {
  const dirs = new Set<string>();
  const failures = new Set<string>();
  const add = (d: string | undefined, allowSymlink = true) => {
    const trimmed = d?.trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    if (!allowSymlink && !isCleanableStateDir(resolved)) return;
    let canonical: string;
    try {
      canonical = fs.realpathSync(resolved);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      failures.add(resolved);
      return;
    }
    if (explainUnsafeStateDir(resolved) !== null) {
      if (allowSymlink) failures.add(resolved);
      return;
    }
    dirs.add(canonical);
  };
  add(USER_STATE_DIR);
  add(LEGACY_SYSTEM_STATE_DIR, false);
  add(process.env.PORTLESS_STATE_DIR);
  return { dirs: [...dirs], failures: [...failures] };
}

/**
 * State files that track CA trust work portless still owes. They outlive a
 * deleted ca.pem, so clean must still run trust removal when only these remain.
 */
const CA_TRUST_TRACKING_FILES = [
  "ca.history.json",
  "ca.history-overflow",
  "ca.trust-refresh-pending",
] as const;

type TrackedCATrustInspection = { needed: boolean; error?: string };

/** Whether tracking files require trust removal; symlinked or unreadable entries fail closed. */
function inspectTrackedCATrust(handle: TrustedStateDir): TrackedCATrustInspection {
  let needed = false;
  for (const file of CA_TRUST_TRACKING_FILES) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(handle.entryPath(file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      const message = error instanceof Error ? error.message : String(error);
      return { needed: false, error: `Could not inspect ${file}: ${message}` };
    }
    if (stat.isSymbolicLink()) return { needed: false, error: `refusing symlinked ${file}` };
    if (!stat.isFile()) return { needed: false, error: `refusing non-regular ${file}` };
    needed = true;
  }
  return { needed };
}

/**
 * Attempt CA trust removal wherever cleanup finds a CA certificate, tracked CA
 * trust, or OS trust that can outlive a deleted ca.pem. Linux distro sources
 * and compiled bundles keep trusting the CA without any marker file, so a
 * missing ca.pem still dispatches removal when trust may remain.
 */
export function attemptCATrustRemovalForCleanup(
  stateDirs: string[],
  untrust: (stateDir: string) => CATrustRemovalResult,
  trustMayRemain: (stateDir: string) => boolean = hasRemainingCATrust
): Map<string, CATrustRemovalResult> {
  const results = new Map<string, CATrustRemovalResult>();
  for (const stateDir of stateDirs) {
    const opened = openTrustedStateDir(stateDir, { followSymlinks: false });
    if (opened.status === "missing") continue;
    if (opened.status !== "ok") {
      results.set(stateDir, {
        removed: false,
        error: `Could not inspect CA certificate: ${opened.error}`,
      });
      continue;
    }
    let needsRemoval = false;
    let caPresent = false;
    let inspectError: string | undefined;
    try {
      const caPath = opened.handle.entryPath("ca.pem");
      if (fs.lstatSync(caPath).isSymbolicLink()) {
        inspectError = "refusing symlinked ca.pem";
      } else {
        const tracked = inspectTrackedCATrust(opened.handle);
        caPresent = opened.handle.readFile("ca.pem") !== null;
        needsRemoval = caPresent || tracked.needed;
        inspectError = tracked.error;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        const tracked = inspectTrackedCATrust(opened.handle);
        needsRemoval = tracked.needed;
        inspectError = tracked.error;
      } else {
        inspectError ??= error instanceof Error ? error.message : String(error);
      }
    } finally {
      opened.handle.close();
    }
    if (inspectError !== undefined) {
      results.set(stateDir, {
        removed: false,
        error: `Could not inspect CA certificate: ${inspectError}`,
      });
      continue;
    }
    if (!caPresent && !needsRemoval) needsRemoval = trustMayRemain(stateDir);
    if (needsRemoval) results.set(stateDir, untrust(stateDir));
  }
  return results;
}

/**
 * Best-effort removal of portless state files under dir. Only known filenames
 * are deleted; other files in the directory are left intact.
 */
export function removePortlessStateFiles(
  dir: string,
  options: RemovePortlessStateFilesOptions = {}
): string[] {
  const opened = openTrustedStateDir(dir, { followSymlinks: false });
  if (opened.status === "missing") return [];
  if (opened.status !== "ok") return [dir];
  const { handle } = opened;

  const failures: string[] = [];
  try {
    const liveCALock = !options.preserveCAIdentity && handle.hasLiveLock("ca.lock");
    if (liveCALock) failures.push(path.join(dir, "ca.lock"));
    const preserveCAIdentity = Boolean(options.preserveCAIdentity) || liveCALock;

    for (const f of PORTLESS_STATE_FILES) {
      if (preserveCAIdentity && CA_IDENTITY_FILES.has(f)) continue;
      if (options.preserveProxyRuntime && PROXY_RUNTIME_FILES.has(f)) continue;
      if (options.preserveRoutes && ROUTE_FILES.has(f)) continue;
      try {
        if (f === "routes.lock" || f === "ca.lock") {
          handle.removeEntryRecursive(f);
        } else {
          handle.removeFile(f);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") failures.push(path.join(dir, f));
      }
    }
    let entries: string[] = [];
    try {
      entries = handle.listEntries();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") failures.push(dir);
    }
    for (const entry of entries) {
      const isBundle = CA_BUNDLE_FILE_PATTERN.test(entry);
      const isAtomicTemp = ATOMIC_STATE_TEMP_PATTERN.test(entry);
      if (!isBundle && !isAtomicTemp) continue;
      if (options.preserveRoutes && entry.startsWith(".routes.json.")) continue;
      if (options.preserveProxyRuntime && entry.startsWith(".proxy.")) continue;
      try {
        handle.removeFile(entry);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          failures.push(path.join(dir, entry));
        }
      }
    }
    if (options.preserveProxyRuntime) return failures;
    try {
      handle.removeEntryRecursive(HOST_CERTS_DIR);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        failures.push(path.join(dir, HOST_CERTS_DIR));
      }
    }
    return failures;
  } finally {
    handle.close();
  }
}
