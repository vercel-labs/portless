import * as fs from "node:fs";
import * as path from "node:path";
import { LEGACY_SYSTEM_STATE_DIR, USER_STATE_DIR } from "./cli-utils.js";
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

/** Remove generated CA bundle files. fs.unlinkSync removes a symlink itself and never follows it. */
function removeCABundleFiles(dir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return [dir];
  }
  const failures: string[] = [];
  for (const name of names) {
    if (!CA_BUNDLE_FILE_PATTERN.test(name)) continue;
    const file = path.join(dir, name);
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") failures.push(file);
    }
  }
  return failures;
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
  if (!isCleanableStateDir(dir)) return [dir];

  const failures: string[] = [];
  const caLockPath = path.join(dir, "ca.lock");
  const liveCALock = !options.preserveCAIdentity && isLiveCALock(caLockPath);
  if (liveCALock) failures.push(caLockPath);
  const preserveCAIdentity = Boolean(options.preserveCAIdentity) || liveCALock;

  for (const f of PORTLESS_STATE_FILES) {
    if (preserveCAIdentity && CA_IDENTITY_FILES.has(f)) continue;
    if (options.preserveProxyRuntime && PROXY_RUNTIME_FILES.has(f)) continue;
    if (options.preserveRoutes && ROUTE_FILES.has(f)) continue;
    const file = path.join(dir, f);
    try {
      if (f === "routes.lock" || f === "ca.lock") {
        fs.rmSync(file, { recursive: true, force: true });
      } else {
        fs.unlinkSync(file);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") failures.push(file);
    }
  }
  failures.push(...removeCABundleFiles(dir));
  if (options.preserveProxyRuntime) return failures;
  const hostCerts = path.join(dir, HOST_CERTS_DIR);
  try {
    const stat = fs.lstatSync(hostCerts);
    if (stat.isSymbolicLink() || !stat.isDirectory()) fs.unlinkSync(hostCerts);
    else fs.rmSync(hostCerts, { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") failures.push(hostCerts);
  }
  return failures;
}
