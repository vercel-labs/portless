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

/** Optional bounds applied when reading a file from a trusted state directory. */
export type TrustedReadOptions = {
  maxBytes?: number;
};

/** Options for opening or creating a child directory inside a trusted state directory. */
export type OpenSubdirOptions = {
  create?: boolean;
  mode?: number;
};

/** A checked state directory. Use entry paths only while the handle is open. */
export type TrustedStateDir = {
  readonly canonical: string;
  readonly basePath: string;
  entryPath(name: string): string;
  readFile(name: string, options?: TrustedReadOptions): Buffer | null;
  hasRegularFile(name: string): boolean;
  writeAtomicFile(name: string, content: string | Buffer, mode?: number): void;
  writeFileExclusive(name: string, content: string | Buffer, mode?: number): void;
  createFileIfMissing(name: string, content: string | Buffer, mode?: number): boolean;
  openAppendFile(name: string, mode?: number): number;
  renameEntry(fromName: string, toName: string): void;
  removeFile(name: string): void;
  removeEntryRecursive(name: string): void;
  listEntries(): string[];
  openSubdir(name: string, options?: OpenSubdirOptions): TrustedStateDir;
  createSubdirExclusive(name: string, mode?: number): TrustedStateDir;
  close(): void;
};

type OpenStateDirOptions = { followSymlinks?: boolean };

type OpenedStateDir =
  | { canonical: string; basePath: string; dirFd: number | null; error: null }
  | { error: string; unreadable?: boolean };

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
    return { error: describeStateDirProblem(problem) ?? "it cannot be resolved" };
  }
  if (!owners) return { canonical, basePath: canonical, dirFd: null, error: null };

  let dirFd: number;
  try {
    dirFd = fs.openSync(
      canonical,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | (fs.constants.O_NOFOLLOW ?? 0)
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") {
      return { error: "permission denied", unreadable: true };
    }
    return {
      error:
        code === "ENOTDIR" || code === "ELOOP" ? "it is not a directory" : "it cannot be resolved",
    };
  }

  let keepOpen = false;
  try {
    const dirStat = fs.fstatSync(dirFd);
    if (!dirStat.isDirectory()) return { error: "it is not a directory" };
    if (!owners.direct.has(dirStat.uid)) return { error: "it is owned by another user" };
    if ((dirStat.mode & 0o022) !== 0) {
      return { error: `other users can write to it. Run: chmod go-w ${canonical}` };
    }
    const procPath = process.platform === "linux" ? linuxDescriptorPath(dirFd, dirStat) : null;
    if (procPath === null && owners.ancestors !== owners.direct) {
      return { error: "cannot pin state directory descriptor via /proc/self/fd" };
    }
    keepOpen = true;
    return { canonical, basePath: procPath ?? canonical, dirFd, error: null };
  } catch {
    return { error: "it cannot be resolved" };
  } finally {
    if (!keepOpen) fs.closeSync(dirFd);
  }
}

function createHandle(
  { canonical, basePath, dirFd }: Extract<OpenedStateDir, { error: null }>,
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

  function writeExclusivePath(filePath: string, content: string | Buffer, mode: number): void {
    const fd = fs.openSync(filePath, exclusiveWriteFlags, mode);
    try {
      try {
        fs.writeFileSync(fd, content);
        if (process.platform !== "win32") fs.fchmodSync(fd, mode);
        if (owners) fchownFd(fd, owners);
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

  return {
    canonical,
    get basePath() {
      assertOpen();
      return basePath;
    },
    entryPath,
    readFile(name, options) {
      const filePath = entryPath(name);
      let fd: number;
      try {
        fd = fs.openSync(filePath, readFlags);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return null;
        if (code === "ELOOP") {
          throw new Error(
            `Refusing symlinked file in state directory: ${path.join(canonical, name)}`
          );
        }
        throw error;
      }
      try {
        validateFileFd(fd, name, options?.maxBytes);
        const content = fs.readFileSync(fd);
        if (options?.maxBytes !== undefined && content.length > options.maxBytes) {
          throw new Error(
            `Refusing oversized file in state directory: ${path.join(canonical, name)}`
          );
        }
        return content;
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
      const tempPath = entryPath(
        `.${name}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
      );
      writeExclusivePath(tempPath, content, mode);
      try {
        fs.renameSync(tempPath, destination);
      } catch (error) {
        try {
          fs.unlinkSync(tempPath);
        } catch {
          throw error;
        }
        throw error;
      }
    },
    writeFileExclusive(name, content, mode = 0o644) {
      writeExclusivePath(entryPath(name), content, mode);
    },
    createFileIfMissing(name, content, mode = 0o644) {
      try {
        writeExclusivePath(entryPath(name), content, mode);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw error;
      }
    },
    openAppendFile(name, mode = 0o644) {
      const filePath = entryPath(name);
      const flags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_APPEND |
        (process.platform === "win32" ? 0 : noFollow);
      let fd: number;
      try {
        fd = fs.openSync(filePath, flags, mode);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ELOOP") {
          throw new Error(
            `Refusing symlinked file in state directory: ${path.join(canonical, name)}`
          );
        }
        throw error;
      }
      let keepOpen = false;
      try {
        validateFileFd(fd, name);
        if (process.platform !== "win32") {
          try {
            fs.fchmodSync(fd, mode);
          } catch {
            void 0;
          }
        }
        if (owners) fchownFd(fd, owners);
        keepOpen = true;
        return fd;
      } finally {
        if (!keepOpen) fs.closeSync(fd);
      }
    },
    renameEntry(fromName, toName) {
      fs.renameSync(entryPath(fromName), entryPath(toName));
    },
    removeFile(name) {
      const filePath = entryPath(name);
      try {
        fs.unlinkSync(filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    },
    removeEntryRecursive(name) {
      const target = entryPath(name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        try {
          fs.unlinkSync(target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        return;
      }
      fs.rmSync(target, { recursive: true, force: true });
    },
    listEntries() {
      assertOpen();
      return fs.readdirSync(basePath);
    },
    openSubdir(name, options) {
      const subPath = entryPath(name);
      const subCanonical = path.join(canonical, name);
      const mode = options?.mode ?? STATE_DIR_MODE;
      let created = false;
      if (options?.create) {
        try {
          fs.mkdirSync(subPath, { mode });
          created = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      return openChildDir(subPath, subCanonical, mode, created);
    },
    createSubdirExclusive(name, mode = 0o700) {
      const subPath = entryPath(name);
      const subCanonical = path.join(canonical, name);
      fs.mkdirSync(subPath, { mode });
      return openChildDir(subPath, subCanonical, mode, true);
    },
    close() {
      if (closed) return;
      closed = true;
      if (dirFd !== null) fs.closeSync(dirFd);
    },
  };

  function openChildDir(
    subPath: string,
    subCanonical: string,
    mode: number,
    created: boolean
  ): TrustedStateDir {
    if (!owners) {
      if (!fs.lstatSync(subPath).isDirectory()) {
        throw new Error(`Refusing non-directory in state directory: ${subCanonical}`);
      }
      return createHandle(
        { canonical: subCanonical, basePath: subPath, dirFd: null, error: null },
        null
      );
    }
    let subFd: number;
    try {
      subFd = fs.openSync(subPath, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | noFollow);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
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
        { canonical: subCanonical, basePath: procPath ?? subPath, dirFd: subFd, error: null },
        owners
      );
    } finally {
      if (!keepOpen) fs.closeSync(subFd);
    }
  }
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

export function openTrustedStateDir(
  dir: string,
  options?: OpenStateDirOptions
):
  | { handle: TrustedStateDir; error: null }
  | { handle: null; error: string; unreadable?: boolean } {
  const owners = stateDirOwners();
  const opened = openStateDir(dir, owners, options);
  if (opened.error !== null) {
    return {
      handle: null,
      error: opened.error,
      ...(opened.unreadable ? { unreadable: true } : {}),
    };
  }
  return { handle: createHandle(opened, owners), error: null };
}

export function withTrustedStateDir<T>(
  dir: string,
  fn: (handle: TrustedStateDir) => T,
  options?: OpenStateDirOptions
): T {
  const opened = openTrustedStateDir(dir, options);
  if (opened.handle === null) {
    throw new Error(`Cannot use state directory ${dir}: ${opened.error}`);
  }
  try {
    return fn(opened.handle);
  } finally {
    opened.handle.close();
  }
}

/** Create a missing state directory, normalize its descriptor, and return the pinned handle. */
export function ensureTrustedStateDir(
  dir: string,
  options?: { mode?: number }
): { handle: TrustedStateDir; error: null } | { handle: null; error: string } {
  const mode = options?.mode ?? STATE_DIR_MODE;
  const owners = stateDirOwners();
  const located = locateStateDir(dir, owners);
  if (located.problem?.reason === "unresolvable") {
    if (owners) {
      const ancestorProblem = findUnsafeExistingAncestor(located.problem.path, owners);
      if (ancestorProblem) {
        return {
          handle: null,
          error: describeStateDirProblem(ancestorProblem) ?? "it cannot be resolved",
        };
      }
    }
    fs.mkdirSync(dir, { recursive: true, mode });
  }
  const opened = openStateDir(dir, owners);
  if (opened.error !== null) return { handle: null, error: opened.error };
  if (opened.dirFd !== null && owners) {
    try {
      fs.fchmodSync(opened.dirFd, mode);
    } catch {
      void 0;
    }
    fchownFd(opened.dirFd, owners);
  }
  return { handle: createHandle(opened, owners), error: null };
}

/** Ensure a state directory exists and run `fn` with its verified, pinned descriptor handle. */
export function withEnsuredStateDir<T>(
  dir: string,
  fn: (handle: TrustedStateDir) => T,
  options?: { mode?: number }
): T {
  const opened = ensureTrustedStateDir(dir, options);
  if (opened.handle === null) {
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
  const opened = ensureTrustedStateDir(dir);
  if (opened.handle === null) return opened.error;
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
