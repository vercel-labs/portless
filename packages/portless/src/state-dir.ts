import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

type StateDirOwners = {
  uid: number;
  overflowUid: number | null;
  direct: Set<number>;
  ancestors: Set<number>;
};

function readProcFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf-8");
  } catch {
    return null;
  }
}

const MAX_UID = 0xffffffff;
const MAX_OVERFLOW_UID = 0xffff;

function parseDecimal(value: string, max: number): number | null {
  if (!/^\d+$/.test(value)) return null;
  const number = Number(value);
  return number <= max ? number : null;
}

/** Return the overflow UID only if no UID mapping covers it. */
function unmappedUserNsOverflowUid(): number | null {
  const uidMap = readProcFile("/proc/self/uid_map");
  if (uidMap === null) return null;
  const overflowUid =
    parseDecimal(readProcFile("/proc/sys/kernel/overflowuid")?.trim() ?? "", MAX_OVERFLOW_UID) ??
    65534;
  let hasMapping = false;
  for (const line of uidMap.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const fields = trimmed.split(/\s+/);
    if (fields.length !== 3) return null;
    const insideStart = parseDecimal(fields[0]!, MAX_UID);
    const outsideStart = parseDecimal(fields[1]!, MAX_UID);
    const length = parseDecimal(fields[2]!, MAX_UID);
    if (insideStart === null || outsideStart === null || length === null || length === 0) {
      return null;
    }
    if (insideStart + length > MAX_UID || outsideStart + length > MAX_UID) return null;
    hasMapping = true;
    if (overflowUid >= insideStart && overflowUid < insideStart + length) return null;
  }
  return hasMapping ? overflowUid : null;
}

/**
 * State directories and symlinks trust the current user, plus root and the invoking sudo user
 * when applicable and not the unmapped overflow UID. Ancestors also trust that UID on Linux.
 */
function stateDirOwners(): StateDirOwners | null {
  if (process.platform === "win32") return null;
  const uid = process.getuid?.();
  if (uid === undefined) return null;
  const overflowUid = process.platform === "linux" ? unmappedUserNsOverflowUid() : null;
  const direct = new Set<number>([uid]);
  if (overflowUid !== 0) direct.add(0);
  if (uid === 0) {
    const sudoUid = parseDecimal(process.env.SUDO_UID ?? "", MAX_UID);
    if (sudoUid !== null && sudoUid !== overflowUid) direct.add(sudoUid);
  }
  const ancestors = overflowUid !== null ? new Set([...direct, overflowUid]) : direct;
  return { uid, overflowUid, direct, ancestors };
}

export type StateDirProblem =
  | { reason: "unresolvable"; path: string }
  | { reason: "not-directory"; path: string }
  | { reason: "foreign-owner"; path: string }
  | { reason: "writable-by-others"; path: string }
  | { reason: "unsafe-parent"; path: string }
  | { reason: "unsafe-link"; path: string };

/**
 * The first directory, from `start` up to the root, that another user could
 * use to swap what lies below it: one owned by someone else, or writable by
 * group or others without the sticky bit. Returns null when all are safe.
 */
function findUnsafeDirInChain(start: string, owners: Set<number>): string | null {
  let current = start;
  for (;;) {
    try {
      const stat = fs.lstatSync(current);
      if (!stat.isDirectory()) return current;
      if (!owners.has(stat.uid)) return current;
      const writableByOthers = (stat.mode & 0o022) !== 0;
      const sticky = (stat.mode & 0o1000) !== 0;
      if (writableByOthers && !sticky) return current;
    } catch {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

type TrustedPath = { path: string } | { unsafe: string } | { missing: string };

const MAX_SYMLINK_HOPS = 40;

function splitAbsolutePath(absolute: string): string[] {
  return absolute.slice(path.parse(absolute).root.length).split(path.sep).filter(Boolean);
}

/**
 * Resolve a path like realpath, but refuse to follow a symlink another user
 * could create or retarget: one an allowed user does not own, or one held in
 * a directory that fails findUnsafeDirInChain.
 */
function resolveTrustedPath(target: string, owners: StateDirOwners): TrustedPath {
  const absolute = path.resolve(target);
  const root = path.parse(absolute).root;
  let pending = splitAbsolutePath(absolute);
  let current = root;
  let hops = 0;
  while (pending.length > 0) {
    const next = path.join(current, pending[0]!);
    pending = pending.slice(1);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(next);
    } catch {
      return { missing: next };
    }
    if (!stat.isSymbolicLink()) {
      current = next;
      continue;
    }
    hops += 1;
    if (hops > MAX_SYMLINK_HOPS || !owners.direct.has(stat.uid)) return { unsafe: next };
    const holder = findUnsafeDirInChain(current, owners.ancestors);
    if (holder) return { unsafe: holder };
    let linked: string;
    try {
      linked = path.resolve(current, fs.readlinkSync(next));
    } catch {
      return { missing: next };
    }
    pending = [...splitAbsolutePath(linked), ...pending];
    current = root;
  }
  return { path: current };
}

/**
 * The first ancestor of a state directory that another user could use to swap
 * or redirect the directory, or null when every ancestor is safe.
 */
function findUnsafeStateDirAncestor(dir: string, owners: StateDirOwners): string | null {
  const resolved = resolveTrustedPath(dir, owners);
  if ("unsafe" in resolved) return resolved.unsafe;
  if ("missing" in resolved) return path.dirname(dir);
  return findUnsafeDirInChain(path.dirname(resolved.path), owners.ancestors);
}

function checkStateDir(
  dir: string,
  resolvedOwners?: StateDirOwners | null
): StateDirProblem | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    return { reason: "not-directory", path: dir };
  }
  if (!stat.isDirectory()) return { reason: "not-directory", path: dir };
  const owners = resolvedOwners === undefined ? stateDirOwners() : resolvedOwners;
  if (!owners) return null;
  if (!owners.direct.has(stat.uid)) return { reason: "foreign-owner", path: dir };
  const ancestor = findUnsafeStateDirAncestor(dir, owners);
  if (ancestor) return { reason: "unsafe-parent", path: ancestor };
  if ((stat.mode & 0o022) !== 0) return { reason: "writable-by-others", path: dir };
  return null;
}

/**
 * Why a state directory cannot be trusted to name a CA, a process to signal,
 * or elevated work, or null when only its owner can change it. The directory
 * must be a real directory owned by the current user, the invoking sudo user,
 * or root, reachable only through safe ancestors, and not writable by group or
 * others. A "writable-by-others" result means the owner and ancestors passed.
 */
export function findStateDirProblem(dir: string): StateDirProblem | null {
  return checkStateDir(dir);
}

/** Whether portless may act on a state directory. See findStateDirProblem. */
export function isCleanableStateDir(dir: string): boolean {
  return findStateDirProblem(dir) === null;
}

/**
 * Whether only trusted users can rewrite a file that portless reads as evidence
 * that a CA belongs to a state directory. A directory can pass the check above
 * and still hold a group- or world-writable file, which another local user could
 * rewrite to name a CA that is not its own. Windows reports no POSIX owner or
 * mode, so there the directory check is the only guard.
 */
export function isOwnerControlledFile(stat: { uid: number; mode: number }): boolean {
  const owners = stateDirOwners();
  if (!owners) return true;
  if (!owners.direct.has(stat.uid)) return false;
  return (stat.mode & 0o022) === 0;
}

/**
 * Resolve a state directory path through trusted symlinks only and check the
 * directory it names. `canonical` is null when the path cannot be used at all.
 */
function locateStateDir(
  dir: string,
  owners = stateDirOwners()
): {
  canonical: string | null;
  problem: StateDirProblem | null;
} {
  let canonical: string;
  if (owners) {
    const resolved = resolveTrustedPath(dir, owners);
    if ("unsafe" in resolved) {
      return { canonical: null, problem: { reason: "unsafe-link", path: resolved.unsafe } };
    }
    if ("missing" in resolved) {
      return { canonical: null, problem: { reason: "unresolvable", path: resolved.missing } };
    }
    canonical = resolved.path;
  } else {
    try {
      canonical = fs.realpathSync(dir);
    } catch {
      return { canonical: null, problem: { reason: "unresolvable", path: dir } };
    }
  }
  return { canonical, problem: checkStateDir(canonical, owners) };
}

function describeStateDirProblem(problem: StateDirProblem | null): string | null {
  if (!problem) return null;
  switch (problem.reason) {
    case "unresolvable":
      return "it cannot be resolved";
    case "not-directory":
      return "it is not a directory";
    case "foreign-owner":
      return "it is owned by another user";
    case "writable-by-others":
      return `other users can write to it. Run: chmod go-w ${problem.path}`;
    case "unsafe-parent":
      return `other users can replace it through ${problem.path}`;
    case "unsafe-link":
      return `other users can redirect it through ${problem.path}`;
  }
}

/**
 * A sentence fragment saying why a state directory path is refused, or null
 * when it is safe. A symlink to a safe directory is accepted when no other
 * user could have created or retargeted the link.
 */
export function explainUnsafeStateDir(dir: string): string | null {
  return describeStateDirProblem(locateStateDir(dir).problem);
}

/** Permission mode for a state directory: writable only by its owner. */
const STATE_DIR_MODE = 0o755;

const LOCK_TIMEOUT_MS = 15_000;
const LOCK_STALE_MS = 10_000;
const LOCK_RETRY_BASE_MS = 10;
const LOCK_RETRY_CAP_MS = 100;
const LOCK_OWNER_FILE = "owner";
const LOCK_OWNER_MAX_BYTES = 4096;
const LOCK_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

/** Thrown when a state directory lock cannot be acquired within the timeout or fails fatally. */
export class StateDirLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StateDirLockError";
  }
}

/** A checked state directory. Use entry paths only while the handle is open. */
export type TrustedStateDir = {
  readonly canonical: string;
  readonly basePath: string;
  entryPath(name: string): string;
  openReadFile(name: string, maxBytes?: number): number | null;
  readFile(name: string, maxBytes?: number): Buffer | null;
  hasRegularFile(name: string): boolean;
  writeAtomicFile(name: string, content: string | Buffer, mode?: number): void;
  syncDirectory(): boolean;
  renameEntry(fromName: string, toName: string): void;
  removeFile(name: string): void;
  removeEntryRecursive(name: string): void;
  openAppendFile(name: string, mode?: number): number;
  openSubdir(name: string, options: { create: true; mode?: number }): TrustedStateDir;
  openSubdir(name: string, options?: { create?: false; mode?: number }): TrustedStateDir | null;
  listEntries(): string[];
  withLock<T>(name: string, fn: () => T): T;
  withLockAsync<T>(name: string, fn: () => T | Promise<T>): Promise<T>;
  hasLiveLock(name: string): boolean;
  waitForLock(name: string): void;
  close(): void;
};

/** Outcome of opening a state directory for descriptor-pinned operations. */
export type OpenTrustedStateDirResult =
  | { status: "ok"; handle: TrustedStateDir }
  | { status: "missing" }
  | { status: "unreadable"; error: string }
  | { status: "untrusted"; error: string };

type OpenStateDirOptions = { followSymlinks?: boolean };

type OpenedStateDir =
  | { status: "ok"; canonical: string; basePath: string; dirFd: number | null }
  | { status: "missing" }
  | { status: "unreadable"; error: string }
  | { status: "untrusted"; error: string };

function errnoCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

/**
 * Errors that mean the platform or filesystem cannot sync a directory at all,
 * rather than that a supported sync failed. Only these are tolerated: a real
 * error such as EIO leaves the entry's durability unknown and is rethrown.
 */
function isUnsupportedDirectorySync(code: string | undefined): boolean {
  return (
    code === "EINVAL" ||
    code === "ENOTSUP" ||
    code === "EOPNOTSUPP" ||
    code === "ENOSYS" ||
    code === "EBADF" ||
    code === "EISDIR"
  );
}

/**
 * Flush a directory descriptor. Returns true when the directory was synced and
 * false when the platform or filesystem cannot sync a directory at all. A real
 * sync failure is rethrown so callers that need durable evidence never treat an
 * unsynced entry as recorded.
 */
function syncDirectoryFd(fd: number): boolean {
  if (process.platform === "win32") return false;
  try {
    fs.fsyncSync(fd);
    return true;
  } catch (error: unknown) {
    if (isUnsupportedDirectorySync(errnoCode(error))) return false;
    throw error;
  }
}

/**
 * Flush a directory entry after a rename so the published name survives a
 * crash. Returns true when the directory entry was synced and false when the
 * platform or filesystem cannot sync a directory at all, in which case the
 * write itself is the most durability available. A real sync failure is
 * rethrown: callers that need durable evidence must not treat an entry that was
 * only renamed, and never flushed, as recorded.
 */
export function syncDirectoryEntry(dirPath: string): boolean {
  if (process.platform === "win32") return false;
  let fd: number | undefined;
  try {
    fd = fs.openSync(dirPath, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0));
    return syncDirectoryFd(fd);
  } catch (error: unknown) {
    if (isUnsupportedDirectorySync(errnoCode(error))) return false;
    throw error;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function isMissingPath(target: string): boolean {
  try {
    fs.lstatSync(target);
    return false;
  } catch (error) {
    return errnoCode(error) === "ENOENT";
  }
}

function assertEntryName(name: string): void {
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0")
  ) {
    throw new Error(`Invalid state directory entry name: ${JSON.stringify(name)}`);
  }
}

function fchownFd(fd: number, owners: StateDirOwners): void {
  if (owners.uid !== 0) return;
  const sudoUid = parseDecimal(process.env.SUDO_UID ?? "", MAX_UID);
  if (sudoUid === null || sudoUid === owners.overflowUid) return;
  const sudoGid = parseDecimal(process.env.SUDO_GID || String(sudoUid), MAX_UID);
  if (sudoGid === null) return;
  try {
    fs.fchownSync(fd, sudoUid, sudoGid);
  } catch {
    return;
  }
}

function linuxDescriptorPath(fd: number, dirStat: fs.Stats): string | null {
  const procBase = `/proc/self/fd/${fd}`;
  try {
    const procStat = fs.statSync(procBase);
    return procStat.isDirectory() && procStat.dev === dirStat.dev && procStat.ino === dirStat.ino
      ? procBase
      : null;
  } catch {
    return null;
  }
}

function openStateDir(
  dir: string,
  owners: StateDirOwners | null,
  { followSymlinks = true }: OpenStateDirOptions = {}
): OpenedStateDir {
  const { canonical, problem } = followSymlinks
    ? locateStateDir(dir, owners)
    : { canonical: path.resolve(dir), problem: checkStateDir(dir, owners) };
  if (canonical === null || problem !== null) {
    if (
      (problem?.reason === "unresolvable" || problem?.reason === "not-directory") &&
      isMissingPath(dir)
    ) {
      return { status: "missing" };
    }
    return {
      status: "untrusted",
      error: describeStateDirProblem(problem) ?? "it cannot be resolved",
    };
  }
  if (!owners) return { status: "ok", canonical, basePath: canonical, dirFd: null };

  let dirFd: number;
  try {
    dirFd = fs.openSync(
      canonical,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | (fs.constants.O_NOFOLLOW ?? 0)
    );
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT") return { status: "missing" };
    if (code === "EACCES" || code === "EPERM") {
      return { status: "unreadable", error: "permission denied" };
    }
    return {
      status: "untrusted",
      error:
        code === "ENOTDIR" || code === "ELOOP" ? "it is not a directory" : "it cannot be resolved",
    };
  }

  let keepOpen = false;
  try {
    const dirStat = fs.fstatSync(dirFd);
    if (!dirStat.isDirectory()) return { status: "untrusted", error: "it is not a directory" };
    if (!owners.direct.has(dirStat.uid)) {
      return { status: "untrusted", error: "it is owned by another user" };
    }
    if ((dirStat.mode & 0o022) !== 0) {
      return {
        status: "untrusted",
        error: `other users can write to it. Run: chmod go-w ${canonical}`,
      };
    }
    const procPath = process.platform === "linux" ? linuxDescriptorPath(dirFd, dirStat) : null;
    if (procPath === null && owners.ancestors !== owners.direct) {
      return {
        status: "untrusted",
        error: "cannot pin state directory descriptor via /proc/self/fd",
      };
    }
    keepOpen = true;
    return { status: "ok", canonical, basePath: procPath ?? canonical, dirFd };
  } catch {
    return { status: "untrusted", error: "it cannot be resolved" };
  } finally {
    if (!keepOpen) fs.closeSync(dirFd);
  }
}

function isSameInode(a: fs.Stats, b: fs.Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

type LockOwnerStatus =
  | { state: "live"; pid: number; token: string | null }
  | { state: "dead"; pid: number }
  | { state: "absent" }
  | { state: "corrupt" }
  | { state: "unreadable" };

function parseLockOwner(raw: string): { pid: number; token: string | null } | null {
  const trimmed = raw.trim();
  const tokenMatch = /^([1-9]\d*)(?::(\S+))?$/.exec(trimmed);
  if (tokenMatch) {
    const pid = Number(tokenMatch[1]);
    if (Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff) {
      return { pid, token: tokenMatch[2] ?? null };
    }
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "object" && parsed !== null && "pid" in parsed) {
      const pid = parsed.pid;
      if (typeof pid === "number" && Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff) {
        const token = "token" in parsed && typeof parsed.token === "string" ? parsed.token : null;
        return { pid, token };
      }
    }
  } catch {
    return null;
  }
  return null;
}

function formatLockOwner(lockName: string, pid: number, token: string): string {
  return lockName === "routes.lock" ? JSON.stringify({ pid, token }) : `${pid}:${token}\n`;
}

function syncSleep(ms: number): void {
  Atomics.wait(LOCK_SLEEP_BUFFER, 0, 0, ms);
}

function createHandle(
  { canonical, basePath, dirFd }: Extract<OpenedStateDir, { status: "ok" }>,
  owners: StateDirOwners | null
): TrustedStateDir {
  let closed = false;
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const nonBlock = fs.constants.O_NONBLOCK ?? 0;
  const readFlags =
    fs.constants.O_RDONLY | (process.platform === "win32" ? 0 : noFollow | nonBlock);
  const exclusiveWriteFlags =
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    fs.constants.O_WRONLY |
    (process.platform === "win32" ? 0 : noFollow);

  function assertOpen(): void {
    if (closed) throw new Error(`State directory handle is closed: ${canonical}`);
  }

  function entryPath(name: string): string {
    assertEntryName(name);
    assertOpen();
    return path.join(basePath, name);
  }

  function validateFileFd(fd: number, name: string, maxBytes?: number): void {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(
        `Refusing non-regular file in state directory: ${path.join(canonical, name)}`
      );
    }
    if (owners && !owners.direct.has(stat.uid)) {
      throw new Error(
        `Refusing file owned by another user in state directory: ${path.join(canonical, name)}`
      );
    }
    if (owners && (stat.mode & 0o022) !== 0) {
      throw new Error(
        `Refusing file writable by others in state directory: ${path.join(canonical, name)}`
      );
    }
    if (maxBytes !== undefined && stat.size > maxBytes) {
      throw new Error(`Refusing oversized file in state directory: ${path.join(canonical, name)}`);
    }
  }

  function readFdBounded(fd: number, name: string, maxBytes: number): Buffer {
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(Math.max(maxBytes + 1, 1), 64 * 1024);
    for (;;) {
      const remaining = maxBytes - total + 1;
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error(
          `Refusing oversized file in state directory: ${path.join(canonical, name)}`
        );
      }
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  }

  function writeExclusivePath(filePath: string, content: string | Buffer, mode: number): void {
    const fd = fs.openSync(filePath, exclusiveWriteFlags, mode);
    try {
      try {
        fs.writeFileSync(fd, content);
        if (process.platform !== "win32") fs.fchmodSync(fd, mode);
        if (owners) fchownFd(fd, owners);
        // Flush the contents (and the metadata above) before the caller
        // publishes the temp file, so a crash cannot leave an empty marker.
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        throw error;
      }
      throw error;
    }
  }

  function openChildDir(
    subPath: string,
    subCanonical: string,
    mode: number,
    created: boolean
  ): TrustedStateDir {
    if (!owners) {
      const stat = fs.lstatSync(subPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing symlinked directory in state directory: ${subCanonical}`);
      }
      if (!stat.isDirectory()) {
        throw new Error(`Refusing non-directory in state directory: ${subCanonical}`);
      }
      return createHandle(
        { status: "ok", canonical: subCanonical, basePath: subPath, dirFd: null },
        null
      );
    }
    let subFd: number;
    try {
      subFd = fs.openSync(subPath, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | noFollow);
    } catch (error) {
      const code = errnoCode(error);
      if (code === "ELOOP") {
        throw new Error(`Refusing symlinked directory in state directory: ${subCanonical}`);
      }
      if (code === "ENOTDIR") {
        let isSymlink = false;
        try {
          isSymlink = fs.lstatSync(subPath).isSymbolicLink();
        } catch {
          isSymlink = false;
        }
        throw new Error(
          isSymlink
            ? `Refusing symlinked directory in state directory: ${subCanonical}`
            : `Refusing non-directory in state directory: ${subCanonical}`
        );
      }
      throw error;
    }
    let keepOpen = false;
    try {
      const subStat = fs.fstatSync(subFd);
      if (!subStat.isDirectory()) {
        throw new Error(`Refusing non-directory in state directory: ${subCanonical}`);
      }
      if (!owners.direct.has(subStat.uid)) {
        throw new Error(
          `Refusing subdirectory owned by another user in state directory: ${subCanonical}`
        );
      }
      if ((subStat.mode & 0o022) !== 0) {
        throw new Error(
          `Refusing subdirectory writable by others in state directory: ${subCanonical}`
        );
      }
      if (created) {
        try {
          fs.fchmodSync(subFd, mode);
        } catch {
          void 0;
        }
        fchownFd(subFd, owners);
      }
      const procPath = process.platform === "linux" ? linuxDescriptorPath(subFd, subStat) : null;
      if (procPath === null && owners.ancestors !== owners.direct) {
        throw new Error("cannot pin state directory descriptor via /proc/self/fd");
      }
      keepOpen = true;
      return createHandle(
        { status: "ok", canonical: subCanonical, basePath: procPath ?? subPath, dirFd: subFd },
        owners
      );
    } finally {
      if (!keepOpen) fs.closeSync(subFd);
    }
  }

  function removeEntryRecursive(name: string): void {
    const target = entryPath(name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(target);
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      try {
        fs.unlinkSync(target);
      } catch (error) {
        if (errnoCode(error) !== "ENOENT") throw error;
      }
      return;
    }
    fs.rmSync(target, { recursive: true, force: true });
  }

  function publishLockOwner(lockDir: TrustedStateDir, payload: string): void {
    const ownerPath = lockDir.entryPath(LOCK_OWNER_FILE);
    const tmpName = `.owner.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    const tmpPath = lockDir.entryPath(tmpName);
    writeExclusivePath(tmpPath, payload, 0o600);
    try {
      fs.linkSync(tmpPath, ownerPath);
    } finally {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        void 0;
      }
    }
  }

  function inspectOpenLockOwner(lockDir: TrustedStateDir): LockOwnerStatus {
    let raw: Buffer | null;
    try {
      raw = lockDir.readFile(LOCK_OWNER_FILE, LOCK_OWNER_MAX_BYTES);
    } catch (error) {
      const code = errnoCode(error);
      if (code === "EACCES" || code === "EPERM") return { state: "unreadable" };
      const msg = error instanceof Error ? error.message : "";
      if (msg.includes("Refusing symlinked file") || msg.includes("Refusing non-regular file")) {
        return { state: "corrupt" };
      }
      return { state: "unreadable" };
    }
    if (raw === null) return { state: "absent" };
    const parsed = parseLockOwner(raw.toString("utf-8"));
    if (parsed === null) return { state: "corrupt" };
    if (parsed.pid === process.pid) {
      return { state: "live", pid: parsed.pid, token: parsed.token };
    }
    try {
      process.kill(parsed.pid, 0);
      return { state: "live", pid: parsed.pid, token: parsed.token };
    } catch (error) {
      return errnoCode(error) === "ESRCH"
        ? { state: "dead", pid: parsed.pid }
        : { state: "live", pid: parsed.pid, token: parsed.token };
    }
  }

  function inspectLockOwner(lockName: string): LockOwnerStatus {
    const lockPath = entryPath(lockName);
    let lockDir: TrustedStateDir;
    try {
      lockDir = openChildDir(lockPath, path.join(canonical, lockName), 0o700, false);
    } catch (error) {
      const code = errnoCode(error);
      if (code === "ENOENT") return { state: "dead", pid: 0 };
      return { state: "unreadable" };
    }
    try {
      return inspectOpenLockOwner(lockDir);
    } finally {
      lockDir.close();
    }
  }

  function isLockStale(lockName: string, stat: fs.Stats): boolean {
    if (stat.isSymbolicLink()) return false;
    const aged = Date.now() - stat.mtimeMs > LOCK_STALE_MS;
    if (!stat.isDirectory()) return stat.isFile() && aged;
    const status = inspectLockOwner(lockName);
    if (status.state === "live" || status.state === "unreadable") return false;
    return aged;
  }

  function isSameOwnedLock(lockName: string, lockStat: fs.Stats, expectedToken: string): boolean {
    try {
      const current = fs.lstatSync(entryPath(lockName));
      if (!isSameInode(lockStat, current)) return false;
      const status = inspectLockOwner(lockName);
      return status.state === "live" && status.token === expectedToken;
    } catch {
      return false;
    }
  }

  function releaseOwnedLock(lockName: string, lockStat: fs.Stats, expectedToken: string): void {
    const lockPath = entryPath(lockName);
    let lockDir: TrustedStateDir;
    try {
      lockDir = openChildDir(lockPath, path.join(canonical, lockName), 0o700, false);
    } catch {
      return;
    }
    let owned = false;
    try {
      const pinnedStat = fs.statSync(lockDir.basePath);
      if (isSameInode(lockStat, pinnedStat)) {
        const status = inspectOpenLockOwner(lockDir);
        if (status.state === "live" && status.token === expectedToken) {
          owned = true;
          lockDir.removeFile(LOCK_OWNER_FILE);
        }
      }
    } catch {
      return;
    } finally {
      lockDir.close();
    }
    if (!owned) return;
    try {
      fs.rmdirSync(lockPath);
    } catch {
      void 0;
    }
  }

  function reclaimStaleLock(lockName: string): "reclaimed" | "gone" | "held" {
    const lockPath = entryPath(lockName);
    let before: fs.Stats;
    try {
      before = fs.lstatSync(lockPath);
    } catch (error) {
      return errnoCode(error) === "ENOENT" ? "gone" : "held";
    }
    if (before.isSymbolicLink()) return "held";
    if (!before.isDirectory()) {
      if (!before.isFile() || Date.now() - before.mtimeMs <= LOCK_STALE_MS) return "held";
      try {
        const current = fs.lstatSync(lockPath);
        if (!isSameInode(before, current) || before.mtimeMs !== current.mtimeMs) return "held";
        fs.unlinkSync(lockPath);
        return "reclaimed";
      } catch (error) {
        const code = errnoCode(error);
        if (code === "ENOENT") return "gone";
        if (code === "EISDIR") return "held";
        if (code === "EPERM") {
          if (process.platform === "win32") return "held";
          try {
            if (fs.lstatSync(lockPath).isDirectory()) return "held";
          } catch (statError) {
            if (errnoCode(statError) === "ENOENT") return "gone";
          }
        }
        throw error;
      }
    }
    if (Date.now() - before.mtimeMs <= LOCK_STALE_MS) return "held";

    let lockDir: TrustedStateDir;
    try {
      lockDir = openChildDir(lockPath, path.join(canonical, lockName), 0o700, false);
    } catch (error) {
      return errnoCode(error) === "ENOENT" ? "gone" : "held";
    }
    try {
      const pinnedStat = fs.statSync(lockDir.basePath);
      if (!isSameInode(before, pinnedStat) || Date.now() - pinnedStat.mtimeMs <= LOCK_STALE_MS) {
        return "held";
      }
      const status = inspectOpenLockOwner(lockDir);
      if (status.state === "live" || status.state === "unreadable") return "held";
      if (status.state === "dead" || status.state === "corrupt") {
        const current = fs.lstatSync(lockPath);
        if (!isSameInode(before, current) || before.mtimeMs !== current.mtimeMs) return "held";
        lockDir.removeEntryRecursive(LOCK_OWNER_FILE);
      }
      for (const entry of lockDir.listEntries()) {
        if (entry === LOCK_OWNER_FILE) continue;
        try {
          const entryStat = fs.lstatSync(lockDir.entryPath(entry));
          if (Date.now() - entryStat.mtimeMs > LOCK_STALE_MS) {
            lockDir.removeEntryRecursive(entry);
          }
        } catch (error) {
          if (errnoCode(error) !== "ENOENT") return "held";
        }
      }
    } catch {
      return "held";
    } finally {
      lockDir.close();
    }

    try {
      fs.rmdirSync(lockPath);
      return "reclaimed";
    } catch (error) {
      const code = errnoCode(error);
      if (code === "ENOENT") return "gone";
      if (code === "ENOTEMPTY" || code === "EEXIST" || code === "EBUSY" || code === "ENOTDIR") {
        return "held";
      }
      throw error;
    }
  }

  function openSubdir(name: string, options: { create: true; mode?: number }): TrustedStateDir;
  function openSubdir(
    name: string,
    options?: { create?: false; mode?: number }
  ): TrustedStateDir | null;
  function openSubdir(
    name: string,
    options?: { create?: boolean; mode?: number }
  ): TrustedStateDir | null {
    const subPath = entryPath(name);
    const subCanonical = path.join(canonical, name);
    const mode = options?.mode ?? 0o755;
    let created = false;
    if (options?.create) {
      try {
        fs.mkdirSync(subPath, { mode });
        created = true;
      } catch (error) {
        if (errnoCode(error) !== "EEXIST") throw error;
      }
    }
    try {
      return openChildDir(subPath, subCanonical, mode, created);
    } catch (error) {
      if (!options?.create && errnoCode(error) === "ENOENT") return null;
      throw error;
    }
  }

  function openReadFile(name: string, maxBytes?: number): number | null {
    const filePath = entryPath(name);
    if (process.platform === "win32") {
      let entryStat: fs.Stats;
      try {
        entryStat = fs.lstatSync(filePath);
      } catch (error) {
        if (errnoCode(error) === "ENOENT") return null;
        throw error;
      }
      if (entryStat.isSymbolicLink()) {
        throw new Error(
          `Refusing symlinked file in state directory: ${path.join(canonical, name)}`
        );
      }
    }
    let fd: number;
    try {
      fd = fs.openSync(filePath, readFlags);
    } catch (error) {
      const code = errnoCode(error);
      if (code === "ENOENT") return null;
      if (code === "ELOOP") {
        throw new Error(
          `Refusing symlinked file in state directory: ${path.join(canonical, name)}`
        );
      }
      throw error;
    }
    try {
      validateFileFd(fd, name, maxBytes);
      return fd;
    } catch (error) {
      try {
        fs.closeSync(fd);
      } catch {
        void 0;
      }
      throw error;
    }
  }

  function tryAcquireLock(
    name: string,
    token: string
  ):
    | { status: "acquired"; stat: fs.Stats }
    | { status: "retry-immediate" }
    | { status: "retry-backoff" } {
    const lockPath = entryPath(name);
    const lockCanonical = path.join(canonical, name);
    try {
      fs.mkdirSync(lockPath, { mode: 0o700 });
    } catch (error) {
      const code = errnoCode(error);
      if (code === "EEXIST") {
        return reclaimStaleLock(name) !== "held"
          ? { status: "retry-immediate" }
          : { status: "retry-backoff" };
      }
      if (process.platform !== "win32" || code !== "EPERM") {
        throw new StateDirLockError(`Failed to acquire lock ${lockCanonical}`);
      }
      return { status: "retry-backoff" };
    }

    let lockStat: fs.Stats | null = null;
    let plantedSymlink = false;
    try {
      const lockDir = openChildDir(lockPath, lockCanonical, 0o700, true);
      try {
        lockStat = fs.lstatSync(lockPath);
        const ownerPath = lockDir.entryPath(LOCK_OWNER_FILE);
        try {
          publishLockOwner(lockDir, formatLockOwner(name, process.pid, token));
        } catch (writeError) {
          if (errnoCode(writeError) === "EEXIST") {
            try {
              plantedSymlink = fs.lstatSync(ownerPath).isSymbolicLink();
            } catch {
              plantedSymlink = false;
            }
          }
          throw writeError;
        }
      } finally {
        lockDir.close();
      }
    } catch (error) {
      const code = errnoCode(error);
      if (code === "EEXIST" || code === "ENOENT") {
        if (code === "EEXIST" && plantedSymlink && lockStat !== null) {
          try {
            if (isSameInode(lockStat, fs.lstatSync(lockPath))) removeEntryRecursive(name);
          } catch {
            void 0;
          }
        }
        return { status: "retry-backoff" };
      }
      try {
        fs.rmdirSync(lockPath);
      } catch {
        void 0;
      }
      throw error;
    }

    if (!isSameOwnedLock(name, lockStat, token)) {
      return { status: "retry-backoff" };
    }
    return { status: "acquired", stat: lockStat };
  }

  return {
    canonical,
    get basePath() {
      assertOpen();
      return basePath;
    },
    entryPath,
    openReadFile,
    readFile(name, maxBytes) {
      const fd = openReadFile(name, maxBytes);
      if (fd === null) return null;
      try {
        return maxBytes !== undefined ? readFdBounded(fd, name, maxBytes) : fs.readFileSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    },
    hasRegularFile(name) {
      const filePath = entryPath(name);
      try {
        const stat = fs.lstatSync(filePath);
        return (
          stat.isFile() &&
          !stat.isSymbolicLink() &&
          (!owners || (owners.direct.has(stat.uid) && (stat.mode & 0o022) === 0))
        );
      } catch {
        return false;
      }
    },
    writeAtomicFile(name, content, mode = 0o644) {
      const destination = entryPath(name);
      const suffix = `.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
      const tempName =
        Buffer.byteLength(`.${name}${suffix}`) <= 255 ? `.${name}${suffix}` : `.tmp${suffix}`;
      const tempPath = entryPath(tempName);
      writeExclusivePath(tempPath, content, mode);
      try {
        fs.renameSync(tempPath, destination);
        syncDirectoryEntry(basePath);
      } catch (error) {
        try {
          fs.unlinkSync(tempPath);
        } catch {
          throw error;
        }
        throw error;
      }
    },
    syncDirectory() {
      assertOpen();
      if (dirFd !== null) return syncDirectoryFd(dirFd);
      return syncDirectoryEntry(basePath);
    },
    renameEntry(fromName, toName) {
      fs.renameSync(entryPath(fromName), entryPath(toName));
    },
    removeFile(name) {
      const filePath = entryPath(name);
      try {
        fs.unlinkSync(filePath);
      } catch (error) {
        if (errnoCode(error) !== "ENOENT") throw error;
      }
    },
    removeEntryRecursive,
    openAppendFile(name, mode = 0o644) {
      const filePath = entryPath(name);
      if (process.platform === "win32") {
        try {
          if (fs.lstatSync(filePath).isSymbolicLink()) {
            throw new Error(
              `Refusing symlinked file in state directory: ${path.join(canonical, name)}`
            );
          }
        } catch (error) {
          if (errnoCode(error) !== "ENOENT") throw error;
        }
      }
      const appendFlags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_APPEND |
        (fs.constants.O_NOFOLLOW ?? 0) |
        (fs.constants.O_NONBLOCK ?? 0);
      let fd: number;
      try {
        fd = fs.openSync(filePath, appendFlags, mode);
      } catch (error) {
        const code = errnoCode(error);
        if (code === "ELOOP") {
          throw new Error(
            `Refusing symlinked file in state directory: ${path.join(canonical, name)}`
          );
        }
        if (code === "ENXIO") {
          throw new Error(
            `Refusing non-regular file in state directory: ${path.join(canonical, name)}`
          );
        }
        throw error;
      }
      try {
        validateFileFd(fd, name);
        if (owners) {
          try {
            fs.fchmodSync(fd, mode);
          } catch (error) {
            const code = errnoCode(error);
            if (code !== "EPERM" && code !== "EACCES") throw error;
          }
          fchownFd(fd, owners);
        }
        return fd;
      } catch (error) {
        try {
          fs.closeSync(fd);
        } catch {
          void 0;
        }
        throw error;
      }
    },
    openSubdir,
    listEntries() {
      assertOpen();
      return fs.readdirSync(basePath);
    },
    withLock(name, fn) {
      const lockCanonical = path.join(canonical, name);
      const token = crypto.randomUUID();
      const deadline = Date.now() + LOCK_TIMEOUT_MS;
      let delay = LOCK_RETRY_BASE_MS;
      let immediateRetries = 0;

      while (Date.now() < deadline) {
        const attempt = tryAcquireLock(name, token);
        if (attempt.status === "retry-immediate" && immediateRetries < 1) {
          immediateRetries++;
          continue;
        }
        if (attempt.status !== "acquired") {
          immediateRetries = 0;
          const jitter = Math.floor(Math.random() * delay);
          syncSleep(delay + jitter);
          delay = Math.min(delay * 2, LOCK_RETRY_CAP_MS);
          continue;
        }
        try {
          return fn();
        } finally {
          releaseOwnedLock(name, attempt.stat, token);
        }
      }

      throw new StateDirLockError(`Failed to acquire lock ${lockCanonical}`);
    },
    async withLockAsync(name, fn) {
      const lockCanonical = path.join(canonical, name);
      const token = crypto.randomUUID();
      const deadline = Date.now() + LOCK_TIMEOUT_MS;
      let delay = LOCK_RETRY_BASE_MS;
      let immediateRetries = 0;

      while (Date.now() < deadline) {
        const attempt = tryAcquireLock(name, token);
        if (attempt.status === "retry-immediate" && immediateRetries < 1) {
          immediateRetries++;
          continue;
        }
        if (attempt.status !== "acquired") {
          immediateRetries = 0;
          const jitter = Math.floor(Math.random() * delay);
          await new Promise<void>((resolve) => setTimeout(resolve, delay + jitter));
          delay = Math.min(delay * 2, LOCK_RETRY_CAP_MS);
          continue;
        }
        try {
          return await fn();
        } finally {
          releaseOwnedLock(name, attempt.stat, token);
        }
      }

      throw new StateDirLockError(`Failed to acquire lock ${lockCanonical}`);
    },
    hasLiveLock(name) {
      const lockPath = entryPath(name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(lockPath);
      } catch {
        return false;
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
      const status = inspectLockOwner(name);
      return status.state === "live" || status.state === "unreadable";
    },
    waitForLock(name) {
      const lockPath = entryPath(name);
      const deadline = Date.now() + LOCK_TIMEOUT_MS;
      for (;;) {
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(lockPath);
        } catch {
          return;
        }
        if (!stat.isDirectory() || stat.isSymbolicLink()) return;
        if (isLockStale(name, stat)) return;
        if (Date.now() >= deadline) {
          throw new StateDirLockError(`Timed out waiting for lock ${path.join(canonical, name)}`);
        }
        syncSleep(25);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      if (dirFd !== null) fs.closeSync(dirFd);
    },
  };
}

function findUnsafeExistingAncestor(
  missingPath: string,
  owners: StateDirOwners
): StateDirProblem | null {
  let current = path.dirname(path.resolve(missingPath));
  for (;;) {
    try {
      fs.lstatSync(current);
      break;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return { reason: "unresolvable", path: current };
      current = parent;
    }
  }
  const resolved = resolveTrustedPath(current, owners);
  if ("unsafe" in resolved) return { reason: "unsafe-link", path: resolved.unsafe };
  if ("missing" in resolved) return { reason: "unresolvable", path: resolved.missing };
  const unsafe = findUnsafeDirInChain(resolved.path, owners.ancestors);
  return unsafe ? { reason: "unsafe-parent", path: unsafe } : null;
}

/** Open an existing state directory and return its explicit status and pinned handle. */
export function openTrustedStateDir(
  dir: string,
  options?: OpenStateDirOptions
): OpenTrustedStateDirResult {
  const owners = stateDirOwners();
  const opened = openStateDir(dir, owners, options);
  if (opened.status !== "ok") return opened;
  return { status: "ok", handle: createHandle(opened, owners) };
}

/** Open an existing trusted state directory and run `fn` with its pinned handle. */
export function withTrustedStateDir<T>(
  dir: string,
  fn: (handle: TrustedStateDir) => T,
  options?: OpenStateDirOptions
): T {
  const opened = openTrustedStateDir(dir, options);
  if (opened.status !== "ok") {
    const reason = opened.status === "missing" ? "it cannot be resolved" : opened.error;
    throw new Error(`Cannot use state directory ${dir}: ${reason}`);
  }
  try {
    return fn(opened.handle);
  } finally {
    opened.handle.close();
  }
}

function ensureAndOpenStateDir(
  dir: string
): { status: "ok"; handle: TrustedStateDir } | { status: "error"; error: string } {
  const owners = stateDirOwners();
  const located = locateStateDir(dir, owners);
  if (located.problem?.reason === "unresolvable") {
    if (owners) {
      const ancestorProblem = findUnsafeExistingAncestor(located.problem.path, owners);
      if (ancestorProblem) {
        return {
          status: "error",
          error: describeStateDirProblem(ancestorProblem) ?? "it cannot be resolved",
        };
      }
    }
    fs.mkdirSync(dir, { recursive: true, mode: STATE_DIR_MODE });
  }
  const opened = openStateDir(dir, owners);
  if (opened.status !== "ok") {
    return {
      status: "error",
      error: opened.status === "missing" ? "it cannot be resolved" : opened.error,
    };
  }
  if (opened.dirFd !== null && owners) {
    try {
      fs.fchmodSync(opened.dirFd, STATE_DIR_MODE);
    } catch {
      void 0;
    }
    fchownFd(opened.dirFd, owners);
  }
  return { status: "ok", handle: createHandle(opened, owners) };
}

/** Run an async callback with an open trusted handle, closing it when the promise settles. */
export async function withTrustedStateDirAsync<T>(
  dir: string,
  fn: (handle: TrustedStateDir) => Promise<T>,
  options?: OpenStateDirOptions
): Promise<T> {
  const opened = openTrustedStateDir(dir, options);
  if (opened.status === "missing") {
    throw new Error(`State directory does not exist: ${dir}`);
  }
  if (opened.status !== "ok") {
    throw new Error(`Refusing unsafe state directory ${dir}: ${opened.error}`);
  }
  try {
    return await fn(opened.handle);
  } finally {
    opened.handle.close();
  }
}

/** Ensure a state directory exists and run `fn` with its verified, pinned descriptor handle. */
export function withEnsuredStateDir<T>(dir: string, fn: (handle: TrustedStateDir) => T): T {
  const opened = ensureAndOpenStateDir(dir);
  if (opened.status !== "ok") {
    throw new Error(`Cannot use state directory ${dir}: ${opened.error}`);
  }
  try {
    return fn(opened.handle);
  } finally {
    opened.handle.close();
  }
}

/** Create a missing state directory and normalize the mode and ownership of its verified descriptor. */
export function ensureStateDir(dir: string): string | null {
  const opened = ensureAndOpenStateDir(dir);
  if (opened.status !== "ok") return opened.error;
  opened.handle.close();
  return null;
}

/** Prepare a state directory for use, throwing on POSIX if it cannot be trusted. */
export function requireStateDir(dir: string): void {
  const unsafe = ensureStateDir(dir);
  if (unsafe && process.platform !== "win32") {
    throw new Error(`Cannot use state directory ${dir}: ${unsafe}`);
  }
}
