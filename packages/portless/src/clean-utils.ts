import * as fs from "node:fs";
import * as path from "node:path";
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

const CA_BUNDLE_FILE_PATTERN = /^ca-bundle-[0-9a-f]{16}\.pem(?:\.\d+\.[0-9a-f]+\.tmp)?$/;
const CA_LOCK_DIR = "ca.lock";
const HOST_CERTS_DIR = "host-certs";
const CA_IDENTITY_FILES = new Set(["ca-key.pem", "ca.pem", "ca.trust-refresh-pending", "ca.lock"]);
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

type CACleanupCheck =
  | { state: "absent" }
  | { state: "refused"; error: string }
  | { state: "present" };

function isMissingPath(target: string): boolean {
  try {
    fs.lstatSync(target);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** Check that a state directory's ca.pem is a regular file that can be read, through a pinned handle. */
function checkCACertForCleanup(stateDir: string): CACleanupCheck {
  const opened = openTrustedStateDir(stateDir, { followSymlinks: false });
  if (opened.handle === null) {
    if (isMissingPath(stateDir)) return { state: "absent" };
    return { state: "refused", error: `Could not inspect CA certificate: ${opened.error}` };
  }
  const { handle } = opened;
  try {
    if (fs.lstatSync(handle.entryPath("ca.pem")).isSymbolicLink()) {
      return {
        state: "refused",
        error: "Could not inspect CA certificate: refusing symlinked ca.pem",
      };
    }
    return handle.readFile("ca.pem") === null ? { state: "absent" } : { state: "present" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "absent" };
    const message = error instanceof Error ? error.message : String(error);
    return { state: "refused", error: `Could not inspect CA certificate: ${message}` };
  } finally {
    handle.close();
  }
}

/** Attempt CA trust removal wherever cleanup finds a CA certificate. */
export function attemptCATrustRemovalForCleanup(
  stateDirs: string[],
  untrust: (stateDir: string) => CATrustRemovalResult
): Map<string, CATrustRemovalResult> {
  const results = new Map<string, CATrustRemovalResult>();
  for (const stateDir of stateDirs) {
    const check = checkCACertForCleanup(stateDir);
    if (check.state === "absent") continue;
    if (check.state === "refused") {
      results.set(stateDir, { removed: false, error: check.error });
      continue;
    }
    results.set(stateDir, untrust(stateDir));
  }
  return results;
}

/** The owner token of a ca.lock directory, or null when the lock or its owner file cannot be read. */
function readCALockOwner(handle: TrustedStateDir): string | null {
  try {
    const lockHandle = handle.openSubdir(CA_LOCK_DIR);
    try {
      return lockHandle.readFile("owner")?.toString("utf-8").trim() ?? null;
    } finally {
      lockHandle.close();
    }
  } catch {
    return null;
  }
}

/** Return whether a ca.lock directory is actively held by a live process. */
function isLiveCALock(handle: TrustedStateDir): boolean {
  const owner = readCALockOwner(handle);
  if (owner === null) return false;
  try {
    const pid = Number(/^([1-9]\d*)(?::\S+)?$/.exec(owner)?.[1]);
    if (!Number.isInteger(pid) || pid > 0x7fffffff) return false;
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

/**
 * Best-effort removal of portless state files under dir. Only known filenames
 * are deleted; other files in the directory are left intact.
 */
export function removePortlessStateFiles(
  dir: string,
  options: RemovePortlessStateFilesOptions = {}
): string[] {
  try {
    fs.lstatSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return [dir];
  }
  const opened = openTrustedStateDir(dir, { followSymlinks: false });
  if (opened.handle === null) return [dir];
  const { handle } = opened;

  const failures: string[] = [];
  try {
    const liveCALock = !options.preserveCAIdentity && isLiveCALock(handle);
    if (liveCALock) failures.push(path.join(dir, CA_LOCK_DIR));
    const preserveCAIdentity = Boolean(options.preserveCAIdentity) || liveCALock;

    for (const f of PORTLESS_STATE_FILES) {
      if (preserveCAIdentity && CA_IDENTITY_FILES.has(f)) continue;
      if (options.preserveProxyRuntime && PROXY_RUNTIME_FILES.has(f)) continue;
      if (options.preserveRoutes && ROUTE_FILES.has(f)) continue;
      try {
        if (f === "routes.lock" || f === CA_LOCK_DIR) {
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
      if (!CA_BUNDLE_FILE_PATTERN.test(entry)) continue;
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
