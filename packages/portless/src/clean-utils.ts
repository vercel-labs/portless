import * as fs from "node:fs";
import * as path from "node:path";
import { LEGACY_SYSTEM_STATE_DIR, USER_STATE_DIR } from "./cli-utils.js";
import { openTrustedStateDir } from "./state-dir.js";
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

/** Attempt CA trust removal wherever cleanup finds a CA certificate. */
export function attemptCATrustRemovalForCleanup(
  stateDirs: string[],
  untrust: (stateDir: string) => CATrustRemovalResult
): Map<string, CATrustRemovalResult> {
  const results = new Map<string, CATrustRemovalResult>();
  for (const stateDir of stateDirs) {
    if (!isCleanableStateDir(stateDir)) continue;
    try {
      const caPath = path.join(stateDir, "ca.pem");
      if (fs.lstatSync(caPath).isSymbolicLink()) {
        results.set(stateDir, {
          removed: false,
          error: "Could not inspect CA certificate: refusing symlinked ca.pem",
        });
        continue;
      }
      fs.statSync(caPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      const message = error instanceof Error ? error.message : String(error);
      results.set(stateDir, {
        removed: false,
        error: `Could not inspect CA certificate: ${message}`,
      });
      continue;
    }
    results.set(stateDir, untrust(stateDir));
  }
  return results;
}

/** Return whether a ca.lock directory is actively held by a live process. */
function isLiveCALock(lockDir: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(lockDir);
  } catch {
    return false;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  try {
    const owner = fs.readFileSync(path.join(lockDir, "owner"), "utf-8").trim();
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

  const failures: string[] = [];
  try {
    const liveCALock =
      !options.preserveCAIdentity && isLiveCALock(opened.handle.entryPath("ca.lock"));
    if (liveCALock) failures.push(path.join(dir, "ca.lock"));
    const preserveCAIdentity = Boolean(options.preserveCAIdentity) || liveCALock;

    for (const f of PORTLESS_STATE_FILES) {
      if (preserveCAIdentity && CA_IDENTITY_FILES.has(f)) continue;
      if (options.preserveProxyRuntime && PROXY_RUNTIME_FILES.has(f)) continue;
      if (options.preserveRoutes && ROUTE_FILES.has(f)) continue;
      try {
        if (f === "routes.lock" || f === "ca.lock") {
          fs.rmSync(opened.handle.entryPath(f), { recursive: true, force: true });
        } else {
          opened.handle.removeFile(f);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") failures.push(path.join(dir, f));
      }
    }
    let entries: string[] = [];
    try {
      entries = opened.handle.listEntries();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") failures.push(dir);
    }
    for (const entry of entries) {
      if (!CA_BUNDLE_FILE_PATTERN.test(entry)) continue;
      try {
        opened.handle.removeFile(entry);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          failures.push(path.join(dir, entry));
        }
      }
    }
    if (options.preserveProxyRuntime) return failures;
    const hostCerts = opened.handle.entryPath(HOST_CERTS_DIR);
    try {
      const stat = fs.lstatSync(hostCerts);
      if (stat.isSymbolicLink() || !stat.isDirectory()) fs.unlinkSync(hostCerts);
      else fs.rmSync(hostCerts, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        failures.push(path.join(dir, HOST_CERTS_DIR));
      }
    }
    return failures;
  } finally {
    opened.handle.close();
  }
}
