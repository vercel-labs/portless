import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openTrustedStateDir, withEnsuredStateDir } from "./state-dir.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    fstatSync: vi.fn(actual.fstatSync),
    statSync: vi.fn(actual.statSync),
    lstatSync: vi.fn(actual.lstatSync),
    readFileSync: vi.fn(actual.readFileSync),
    mkdirSync: vi.fn(actual.mkdirSync),
    unlinkSync: vi.fn(actual.unlinkSync),
  };
});

const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(fs.openSync).mockImplementation(actualFs.openSync);
  vi.mocked(fs.fstatSync).mockImplementation(actualFs.fstatSync);
  vi.mocked(fs.statSync).mockImplementation(actualFs.statSync);
  vi.mocked(fs.lstatSync).mockImplementation(actualFs.lstatSync);
  vi.mocked(fs.readFileSync).mockImplementation(actualFs.readFileSync);
  vi.mocked(fs.mkdirSync).mockImplementation(actualFs.mkdirSync);
  vi.mocked(fs.unlinkSync).mockImplementation(actualFs.unlinkSync);
});

function makeDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "portless-state-dir-"));
}

function openHandle(dir: string) {
  const opened = openTrustedStateDir(dir);
  if (opened.status !== "ok") {
    throw new Error(opened.status === "missing" ? "missing" : opened.error);
  }
  return opened.handle;
}

function withUid(stat: fs.Stats, uid: number): fs.Stats {
  return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid });
}

describe("openTrustedStateDir descriptor pinning", () => {
  it.skipIf(process.platform !== "linux")(
    "keeps reading and writing the pinned directory after a rename swap",
    () => {
      const root = makeDir();
      const victimDir = path.join(root, "victim");
      const attackerDir = path.join(root, "attacker");
      const movedDir = path.join(root, "moved");
      fs.mkdirSync(victimDir);
      fs.mkdirSync(attackerDir);
      fs.writeFileSync(path.join(victimDir, "ca.pem"), "VICTIM-CA");
      fs.writeFileSync(
        path.join(victimDir, "routes.json"),
        '[{"hostname":"victim.localhost","port":4001,"pid":1}]'
      );
      fs.writeFileSync(path.join(attackerDir, "ca.pem"), "ATTACKER-CA");
      fs.writeFileSync(
        path.join(attackerDir, "routes.json"),
        '[{"hostname":"evil.localhost","port":9999,"pid":1}]'
      );
      const handle = openHandle(victimDir);
      try {
        fs.renameSync(victimDir, movedDir);
        fs.renameSync(attackerDir, victimDir);

        expect(handle.readFile("ca.pem")?.toString("utf-8")).toBe("VICTIM-CA");
        expect(handle.readFile("routes.json")?.toString("utf-8")).toContain("victim.localhost");

        handle.writeAtomicFile(".pending", "1\n");
        expect(fs.existsSync(path.join(movedDir, ".pending"))).toBe(true);
        expect(fs.existsSync(path.join(victimDir, ".pending"))).toBe(false);
        expect(handle.hasRegularFile(".pending")).toBe(true);

        handle.removeFile(".pending");
        expect(fs.existsSync(path.join(movedDir, ".pending"))).toBe(false);
        expect(handle.hasRegularFile(".pending")).toBe(false);
      } finally {
        handle.close();
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.platform !== "linux" || process.getuid?.() === 65534)(
    "rejects a directory swapped to an unmapped foreign owner before pinning",
    () => {
      const dir = makeDir();
      const canonical = fs.realpathSync(dir);
      const dirFds = new Set<number>();
      vi.mocked(fs.openSync).mockImplementation(((
        target: fs.PathLike,
        flags: string | number,
        mode?: number
      ) => {
        const fd = actualFs.openSync(target, flags, mode);
        if (String(target) === canonical) dirFds.add(fd);
        return fd;
      }) as typeof fs.openSync);
      vi.mocked(fs.fstatSync).mockImplementation(((fd: number) => {
        const stat = actualFs.fstatSync(fd);
        return dirFds.has(fd) ? withUid(stat, 65534) : stat;
      }) as typeof fs.fstatSync);
      try {
        expect(openTrustedStateDir(dir)).toEqual({
          status: "untrusted",
          error: "it is owned by another user",
        });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.platform !== "linux")("trusts an unmapped host-user ancestor", () => {
    const root = makeDir();
    const dir = path.join(root, "state");
    fs.mkdirSync(dir);
    vi.mocked(fs.readFileSync).mockImplementation(((
      target: fs.PathLike,
      options?: BufferEncoding
    ) => {
      const name = String(target);
      if (name === "/proc/self/uid_map") return "0 0 65534\n";
      if (name === "/proc/sys/kernel/overflowuid") return "65534\n";
      return actualFs.readFileSync(target, options);
    }) as typeof fs.readFileSync);
    vi.mocked(fs.lstatSync).mockImplementation(((target: fs.PathLike) => {
      const stat = actualFs.lstatSync(target);
      return String(target) === root ? withUid(stat, 65534) : stat;
    }) as typeof fs.lstatSync);
    const handle = openHandle(dir);
    try {
      expect(handle.readFile("ca.pem")).toBeNull();
    } finally {
      handle.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux")(
    "fails closed when the descriptor cannot be pinned through /proc",
    () => {
      const dir = makeDir();
      vi.mocked(fs.readFileSync).mockImplementation(((
        target: fs.PathLike,
        options?: BufferEncoding
      ) => {
        const name = String(target);
        if (name === "/proc/self/uid_map") return "0 0 65534\n";
        if (name === "/proc/sys/kernel/overflowuid") return "65534\n";
        return actualFs.readFileSync(target, options);
      }) as typeof fs.readFileSync);
      vi.mocked(fs.statSync).mockImplementation(((target: fs.PathLike) => {
        if (String(target).startsWith("/proc/self/fd/")) {
          throw Object.assign(new Error("missing descriptor"), { code: "ENOENT" });
        }
        return actualFs.statSync(target);
      }) as typeof fs.statSync);
      try {
        expect(openTrustedStateDir(dir)).toEqual({
          status: "untrusted",
          error: "cannot pin state directory descriptor via /proc/self/fd",
        });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );
});

describe("openTrustedStateDir file checks", () => {
  it.skipIf(process.platform === "win32" || process.getuid?.() === 65534)(
    "rejects a file whose descriptor is owned by another user",
    () => {
      const dir = makeDir();
      fs.writeFileSync(path.join(dir, "ca.pem"), "VICTIM-CA");
      const handle = openHandle(dir);
      const fileFds = new Set<number>();
      vi.mocked(fs.openSync).mockImplementation(((
        target: fs.PathLike,
        flags: string | number,
        mode?: number
      ) => {
        const fd = actualFs.openSync(target, flags, mode);
        if (path.basename(String(target)) === "ca.pem") fileFds.add(fd);
        return fd;
      }) as typeof fs.openSync);
      vi.mocked(fs.fstatSync).mockImplementation(((fd: number) => {
        const stat = actualFs.fstatSync(fd);
        return fileFds.has(fd) ? withUid(stat, 65534) : stat;
      }) as typeof fs.fstatSync);
      try {
        expect(() => handle.readFile("ca.pem")).toThrow("owned by another user");
      } finally {
        handle.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.platform === "win32")("rejects a symlinked file", () => {
    const dir = makeDir();
    fs.writeFileSync(path.join(dir, "attacker-ca.pem"), "ATTACKER-CA");
    fs.symlinkSync("attacker-ca.pem", path.join(dir, "ca.pem"));
    const handle = openHandle(dir);
    try {
      expect(() => handle.readFile("ca.pem")).toThrow("Refusing symlinked file");
    } finally {
      handle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("rejects a world-writable file", () => {
    const dir = makeDir();
    const caPath = path.join(dir, "ca.pem");
    fs.writeFileSync(caPath, "VICTIM-CA");
    fs.chmodSync(caPath, 0o666);
    const handle = openHandle(dir);
    try {
      expect(() => handle.readFile("ca.pem")).toThrow("writable by others");
    } finally {
      handle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("TrustedStateDir entry names", () => {
  it("rejects path traversal and use after close", () => {
    const dir = makeDir();
    const handle = openHandle(dir);
    try {
      for (const name of ["../escape", "a/b", "a\\b", ""]) {
        expect(() => handle.entryPath(name)).toThrow("Invalid state directory entry name");
      }
      handle.close();
      expect(() => handle.entryPath("ca.pem")).toThrow("closed");
      expect(() => handle.basePath).toThrow("closed");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("TrustedStateDir extended operations", () => {
  it("reports missing, unreadable, and untrusted directory states explicitly", () => {
    const dir = makeDir();
    const unreadable = path.join(dir, "unreadable");
    const writable = path.join(dir, "writable");
    fs.mkdirSync(unreadable);
    fs.mkdirSync(writable);
    try {
      expect(openTrustedStateDir(path.join(dir, "absent"))).toEqual({ status: "missing" });
      if (process.platform !== "win32") {
        fs.chmodSync(writable, 0o777);
        expect(openTrustedStateDir(writable)).toMatchObject({ status: "untrusted" });
        if (process.getuid?.() !== 0) {
          fs.chmodSync(unreadable, 0o000);
          let stillReadable = true;
          try {
            fs.readdirSync(unreadable);
          } catch {
            stillReadable = false;
          }
          if (!stillReadable) {
            expect(openTrustedStateDir(unreadable)).toEqual({
              status: "unreadable",
              error: "permission denied",
            });
          }
        }
      }
    } finally {
      if (process.platform !== "win32") {
        fs.chmodSync(unreadable, 0o700);
        fs.chmodSync(writable, 0o755);
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces maxBytes on readFile even if a file grows after fstat", () => {
    const dir = makeDir();
    fs.writeFileSync(path.join(dir, "small.txt"), "12345");
    const handle = openHandle(dir);
    try {
      expect(handle.readFile("small.txt", 5)?.toString("utf-8")).toBe("12345");
      expect(() => handle.readFile("small.txt", 4)).toThrow("oversized");

      const originalFstat = actualFs.fstatSync;
      vi.mocked(fs.fstatSync).mockImplementation(((fd: number) => {
        const stat = originalFstat(fd);
        return stat.isFile()
          ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { size: 2 })
          : stat;
      }) as typeof fs.fstatSync);
      expect(() => handle.readFile("small.txt", 4)).toThrow("oversized");
    } finally {
      handle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "fails fast instead of spinning when unlinking a stale lock file raises EPERM",
    () => {
      const dir = makeDir();
      const handle = openHandle(dir);
      const lockFile = path.join(dir, "routes.lock");
      fs.writeFileSync(lockFile, "leftover");
      const old = new Date(Date.now() - 20_000);
      fs.utimesSync(lockFile, old, old);

      let mkdirCalls = 0;
      vi.mocked(fs.mkdirSync).mockImplementation(((
        target: fs.PathLike,
        options?: fs.MakeDirectoryOptions
      ) => {
        if (path.basename(String(target)) === "routes.lock") mkdirCalls++;
        return actualFs.mkdirSync(target, options);
      }) as typeof fs.mkdirSync);
      vi.mocked(fs.unlinkSync).mockImplementation((target) => {
        if (path.basename(String(target)) === "routes.lock") {
          throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        }
        return actualFs.unlinkSync(target);
      });
      try {
        expect(() => handle.withLock("routes.lock", () => "never")).toThrow("EPERM");
        expect(mkdirCalls).toBe(1);
      } finally {
        handle.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.platform === "win32")(
    "backs off when a stale lock file is replaced by a directory before unlink",
    () => {
      const dir = makeDir();
      const handle = openHandle(dir);
      const lockPath = path.join(dir, "routes.lock");
      fs.writeFileSync(lockPath, "leftover");
      const old = new Date(Date.now() - 20_000);
      fs.utimesSync(lockPath, old, old);

      let replaced = false;
      let mkdirCalls = 0;
      let sleptBeforeSecondMkdir = false;
      const waitSpy = vi.spyOn(Atomics, "wait").mockImplementation(() => {
        if (replaced && mkdirCalls === 1) sleptBeforeSecondMkdir = true;
        return "timed-out";
      });
      vi.mocked(fs.mkdirSync).mockImplementation(((
        target: fs.PathLike,
        options?: fs.MakeDirectoryOptions
      ) => {
        if (path.basename(String(target)) === "routes.lock") {
          mkdirCalls++;
          if (replaced && mkdirCalls >= 2) {
            fs.rmSync(lockPath, { recursive: true, force: true });
          }
        }
        return actualFs.mkdirSync(target, options);
      }) as typeof fs.mkdirSync);
      vi.mocked(fs.unlinkSync).mockImplementation((target) => {
        if (!replaced && path.basename(String(target)) === "routes.lock") {
          replaced = true;
          actualFs.unlinkSync(lockPath);
          actualFs.mkdirSync(lockPath, { mode: 0o700 });
          actualFs.writeFileSync(
            path.join(lockPath, "owner"),
            JSON.stringify({ pid: process.pid, token: "live" }),
            { mode: 0o600 }
          );
          throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        }
        return actualFs.unlinkSync(target);
      });
      try {
        expect(handle.withLock("routes.lock", () => "acquired")).toBe("acquired");
        expect(replaced).toBe(true);
        expect(sleptBeforeSecondMkdir).toBe(true);
        expect(waitSpy).toHaveBeenCalledTimes(1);
        expect(mkdirCalls).toBe(2);
      } finally {
        waitSpy.mockRestore();
        handle.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it("writes JSON pid metadata for routes.lock and recovers a stale regular file at the lock path", () => {
    const dir = makeDir();
    const handle = openHandle(dir);
    try {
      const lockFile = path.join(dir, "routes.lock");
      fs.writeFileSync(lockFile, "leftover");
      const old = new Date(Date.now() - 20_000);
      fs.utimesSync(lockFile, old, old);

      let recordedOwner = "";
      handle.withLock("routes.lock", () => {
        recordedOwner = fs.readFileSync(path.join(lockFile, "owner"), "utf-8");
      });
      expect(JSON.parse(recordedOwner)).toMatchObject({
        pid: process.pid,
        token: expect.any(String),
      });
    } finally {
      handle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves a successor's live lock when a stalled acquirer hits EEXIST writing owner", () => {
    const dir = makeDir();
    const handle = openHandle(dir);
    const lockPath = path.join(dir, "routes.lock");
    const ownerPath = path.join(lockPath, "owner");
    const successorOwner = JSON.stringify({ pid: process.pid, token: "successor" });
    let planted = false;
    let successorObservedIntact = false;
    vi.mocked(fs.openSync).mockImplementation(((
      target: fs.PathLike,
      flags: string | number,
      mode?: number
    ) => {
      if (
        !planted &&
        (path.basename(String(target)) === "owner" ||
          path.basename(String(target)).startsWith(".owner."))
      ) {
        planted = true;
        fs.writeFileSync(ownerPath, successorOwner, { mode: 0o600 });
      }
      return actualFs.openSync(target, flags, mode);
    }) as typeof fs.openSync);
    vi.mocked(fs.lstatSync).mockImplementation(((target: fs.PathLike, options?: fs.StatOptions) => {
      if (
        planted &&
        !successorObservedIntact &&
        path.basename(String(target)) === "routes.lock" &&
        fs.existsSync(ownerPath) &&
        fs.readFileSync(ownerPath, "utf-8") === successorOwner
      ) {
        successorObservedIntact = true;
        fs.rmSync(lockPath, { recursive: true, force: true });
      }
      return actualFs.lstatSync(target, options as fs.StatOptions);
    }) as typeof fs.lstatSync);
    try {
      const result = handle.withLock("routes.lock", () => "acquired-after-successor");
      expect(result).toBe("acquired-after-successor");
      expect(successorObservedIntact).toBe(true);
    } finally {
      handle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves a newly published owner when an aged ownerless lock is reclaimed mid-check", () => {
    const dir = makeDir();
    const handle = openHandle(dir);
    const lockPath = path.join(dir, "routes.lock");
    const ownerPath = path.join(lockPath, "owner");
    const publishedOwner = JSON.stringify({ pid: process.pid, token: "just-published" });
    fs.mkdirSync(lockPath, { mode: 0o700 });
    const old = new Date(Date.now() - 20_000);
    fs.utimesSync(lockPath, old, old);

    let publishedMidReclaim = false;
    let sawOwnerSurviveRmdir = false;
    const publishOnMissingOwner = (target: fs.PathLike, err: unknown) => {
      if (
        !publishedMidReclaim &&
        path.basename(String(target)) === "owner" &&
        (err as NodeJS.ErrnoException).code === "ENOENT"
      ) {
        publishedMidReclaim = true;
        fs.writeFileSync(ownerPath, publishedOwner, { mode: 0o600 });
      }
    };
    vi.mocked(fs.openSync).mockImplementation(((
      target: fs.PathLike,
      flags: string | number,
      mode?: number
    ) => {
      try {
        return actualFs.openSync(target, flags, mode);
      } catch (err) {
        publishOnMissingOwner(target, err);
        throw err;
      }
    }) as typeof fs.openSync);
    vi.mocked(fs.lstatSync).mockImplementation(((target: fs.PathLike, options?: fs.StatOptions) => {
      if (
        publishedMidReclaim &&
        !sawOwnerSurviveRmdir &&
        path.basename(String(target)) === "routes.lock" &&
        fs.existsSync(ownerPath) &&
        fs.readFileSync(ownerPath, "utf-8") === publishedOwner
      ) {
        sawOwnerSurviveRmdir = true;
        fs.rmSync(lockPath, { recursive: true, force: true });
      }
      try {
        return actualFs.lstatSync(target, options as fs.StatOptions);
      } catch (err) {
        publishOnMissingOwner(target, err);
        throw err;
      }
    }) as typeof fs.lstatSync);
    try {
      expect(handle.withLock("routes.lock", () => "acquired-after-live-release")).toBe(
        "acquired-after-live-release"
      );
      expect(publishedMidReclaim).toBe(true);
      expect(sawOwnerSurviveRmdir).toBe(true);
    } finally {
      handle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries instead of entering fn if its lock is evicted while writing owner", () => {
    const dir = makeDir();
    const handle = openHandle(dir);
    const lockPath = path.join(dir, "routes.lock");
    const ownerPath = path.join(lockPath, "owner");
    const successorOwner = JSON.stringify({ pid: process.pid, token: "successor" });
    let replacedOnce = false;
    let sawSuccessorIntact = false;
    vi.mocked(fs.openSync).mockImplementation(((
      target: fs.PathLike,
      flags: string | number,
      mode?: number
    ) => {
      const fd = actualFs.openSync(target, flags, mode);
      if (
        !replacedOnce &&
        (path.basename(String(target)) === "owner" ||
          path.basename(String(target)).startsWith(".owner.")) &&
        typeof flags === "number" &&
        (flags & fs.constants.O_CREAT) !== 0
      ) {
        replacedOnce = true;
        fs.rmSync(lockPath, { recursive: true, force: true });
        fs.mkdirSync(lockPath, { mode: 0o700 });
        fs.writeFileSync(ownerPath, successorOwner, { mode: 0o600 });
      }
      return fd;
    }) as typeof fs.openSync);
    vi.mocked(fs.lstatSync).mockImplementation(((target: fs.PathLike, options?: fs.StatOptions) => {
      if (
        replacedOnce &&
        !sawSuccessorIntact &&
        path.basename(String(target)) === "routes.lock" &&
        fs.existsSync(ownerPath) &&
        fs.readFileSync(ownerPath, "utf-8") === successorOwner
      ) {
        const stat = actualFs.lstatSync(target, options as fs.StatOptions);
        if (stat) {
          sawSuccessorIntact = true;
          fs.rmSync(lockPath, { recursive: true, force: true });
          return stat;
        }
      }
      return actualFs.lstatSync(target, options as fs.StatOptions);
    }) as typeof fs.lstatSync);
    try {
      let fnOwner = "";
      handle.withLock("routes.lock", () => {
        fnOwner = fs.readFileSync(ownerPath, "utf-8");
      });
      expect(sawSuccessorIntact).toBe(true);
      expect(fnOwner).not.toBe(successorOwner);
      expect(JSON.parse(fnOwner)).toMatchObject({ pid: process.pid });
    } finally {
      handle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux")(
    "never removes a successor's live lock when stale eviction races a replacement",
    () => {
      const dir = makeDir();
      const handle = openHandle(dir);
      const lockPath = path.join(dir, "routes.lock");
      const ownerPath = path.join(lockPath, "owner");
      const successorOwner = JSON.stringify({ pid: process.pid, token: "live-successor" });
      fs.mkdirSync(lockPath, { mode: 0o700 });
      const old = new Date(Date.now() - 20_000);
      fs.utimesSync(lockPath, old, old);

      let swappedBeforeRmdir = false;
      const origStat = actualFs.statSync;
      vi.mocked(fs.statSync).mockImplementation(((
        target: fs.PathLike,
        options?: fs.StatOptions
      ) => {
        const result = origStat(target, options as fs.StatOptions);
        if (!swappedBeforeRmdir && String(target).startsWith("/proc/self/fd/")) {
          const moved = path.join(dir, "stale-moved");
          if (fs.existsSync(lockPath) && !fs.existsSync(ownerPath)) {
            swappedBeforeRmdir = true;
            fs.renameSync(lockPath, moved);
            fs.mkdirSync(lockPath, { mode: 0o700 });
            fs.writeFileSync(ownerPath, successorOwner, { mode: 0o600 });
            fs.rmSync(moved, { recursive: true, force: true });
          }
        }
        return result;
      }) as typeof fs.statSync);
      let releasedSuccessor = false;
      vi.mocked(fs.lstatSync).mockImplementation(((
        target: fs.PathLike,
        options?: fs.StatOptions
      ) => {
        if (
          swappedBeforeRmdir &&
          !releasedSuccessor &&
          path.basename(String(target)) === "routes.lock" &&
          fs.existsSync(ownerPath) &&
          fs.readFileSync(ownerPath, "utf-8") === successorOwner
        ) {
          releasedSuccessor = true;
          fs.rmSync(lockPath, { recursive: true, force: true });
        }
        return actualFs.lstatSync(target, options as fs.StatOptions);
      }) as typeof fs.lstatSync);

      try {
        expect(handle.withLock("routes.lock", () => "acquired")).toBe("acquired");
        expect(swappedBeforeRmdir).toBe(true);
        expect(releasedSuccessor).toBe(true);
      } finally {
        handle.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it("treats the current process as live during lock ownership verification", () => {
    const dir = makeDir();
    const handle = openHandle(dir);
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("not found"), { code: "ESRCH" });
    });
    try {
      expect(handle.withLock("routes.lock", () => "self-owned")).toBe("self-owned");
    } finally {
      killSpy.mockRestore();
      handle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "openAppendFile refuses symlinks, rejects FIFOs without blocking, and normalizes existing log mode",
    () => {
      const dir = makeDir();
      const target = path.join(dir, "secret.txt");
      fs.writeFileSync(target, "private", { mode: 0o600 });
      fs.symlinkSync(target, path.join(dir, "proxy.log"));
      fs.writeFileSync(path.join(dir, "existing.log"), "old\n", { mode: 0o600 });
      execFileSync("mkfifo", [path.join(dir, "fifo.log")]);
      const handle = openHandle(dir);
      try {
        expect(() => handle.openAppendFile("proxy.log", 0o644)).toThrow("Refusing symlinked file");
        expect(fs.statSync(target).mode & 0o777).toBe(0o600);
        expect(() => handle.openAppendFile("fifo.log", 0o644)).toThrow("Refusing non-regular file");

        const existingFd = handle.openAppendFile("existing.log", 0o644);
        try {
          fs.writeSync(existingFd, "more\n");
        } finally {
          fs.closeSync(existingFd);
        }
        expect(fs.statSync(path.join(dir, "existing.log")).mode & 0o777).toBe(0o644);
        expect(fs.readFileSync(path.join(dir, "existing.log"), "utf-8")).toBe("old\nmore\n");
      } finally {
        handle.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it("writes 255-byte filenames atomically without ENAMETOOLONG", () => {
    const dir = makeDir();
    const handle = openHandle(dir);
    const longName = `${"a".repeat(247)}-key.pem`;
    expect(Buffer.byteLength(longName)).toBe(255);
    try {
      handle.writeAtomicFile(longName, "payload", 0o600);
      expect(handle.readFile(longName)?.toString("utf-8")).toBe("payload");
    } finally {
      handle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports locking, rename, and symlink-safe recursive removal", () => {
    const dir = makeDir();
    const outside = makeDir();
    fs.writeFileSync(path.join(outside, "keep.txt"), "keep");
    try {
      withEnsuredStateDir(path.join(dir, "nested"), (handle) => {
        handle.writeAtomicFile("routes.json", "[]", 0o644);
        handle.renameEntry("routes.json", "routes.json.bak");
        expect(handle.readFile("routes.json")).toBeNull();
        expect(handle.readFile("routes.json.bak")?.toString("utf-8")).toBe("[]");

        expect(handle.hasLiveLock("routes.lock")).toBe(false);
        const inside = handle.withLock("routes.lock", () => {
          expect(handle.hasLiveLock("routes.lock")).toBe(true);
          return "locked";
        });
        expect(inside).toBe("locked");
        expect(handle.hasLiveLock("routes.lock")).toBe(false);

        if (process.platform !== "win32") {
          fs.symlinkSync(outside, path.join(handle.canonical, "outside-link"));
          handle.removeEntryRecursive("outside-link");
          expect(fs.existsSync(path.join(outside, "keep.txt"))).toBe(true);
        }
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "cleans up a newly created lock directory if opening it fails",
    () => {
      const dir = makeDir();
      const handle = openHandle(dir);
      try {
        vi.mocked(fs.openSync).mockImplementationOnce(() => {
          throw Object.assign(new Error("EMFILE"), { code: "EMFILE" });
        });
        expect(() => handle.withLock("failed.lock", () => undefined)).toThrow("EMFILE");
        expect(fs.existsSync(path.join(dir, "failed.lock"))).toBe(false);
      } finally {
        handle.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.platform === "win32")(
    "refuses creating a missing state directory beneath a world-writable ancestor",
    () => {
      const root = makeDir();
      const shared = path.join(root, "shared");
      fs.mkdirSync(shared);
      fs.chmodSync(shared, 0o777);
      const target = path.join(shared, "nested", "state");
      try {
        expect(() => withEnsuredStateDir(target, () => undefined)).toThrow(
          "other users can replace it"
        );
        expect(fs.existsSync(path.join(shared, "nested"))).toBe(false);
      } finally {
        fs.chmodSync(shared, 0o755);
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  );
});
