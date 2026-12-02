import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureTrustedStateDir, openTrustedStateDir, withEnsuredStateDir } from "./state-dir.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    fstatSync: vi.fn(actual.fstatSync),
    statSync: vi.fn(actual.statSync),
    lstatSync: vi.fn(actual.lstatSync),
    readFileSync: vi.fn(actual.readFileSync),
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
});

function makeDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "portless-state-dir-"));
}

function openHandle(dir: string) {
  const opened = openTrustedStateDir(dir);
  if (opened.handle === null) throw new Error(opened.error);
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
          handle: null,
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
          handle: null,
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
  it("enforces maxBytes on readFile", () => {
    const dir = makeDir();
    fs.writeFileSync(path.join(dir, "small.txt"), "12345");
    const handle = openHandle(dir);
    try {
      expect(handle.readFile("small.txt", { maxBytes: 5 })?.toString("utf-8")).toBe("12345");
      expect(() => handle.readFile("small.txt", { maxBytes: 4 })).toThrow("oversized");
    } finally {
      handle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports exclusive creation, rename, and symlink-safe recursive removal", () => {
    const dir = makeDir();
    const outside = makeDir();
    fs.writeFileSync(path.join(outside, "keep.txt"), "keep");
    try {
      withEnsuredStateDir(path.join(dir, "nested"), (handle) => {
        expect(handle.createFileIfMissing("routes.json", "[]", 0o644)).toBe(true);
        expect(handle.createFileIfMissing("routes.json", "[1]", 0o644)).toBe(false);
        expect(handle.readFile("routes.json")?.toString("utf-8")).toBe("[]");

        handle.renameEntry("routes.json", "routes.json.bak");
        expect(handle.readFile("routes.json")).toBeNull();
        expect(handle.readFile("routes.json.bak")?.toString("utf-8")).toBe("[]");

        const lock = handle.createSubdirExclusive("routes.lock", 0o700);
        try {
          lock.writeFileExclusive("owner", '{"pid":1}', 0o600);
          expect(lock.readFile("owner")?.toString("utf-8")).toBe('{"pid":1}');
        } finally {
          lock.close();
        }
        handle.removeEntryRecursive("routes.lock");
        expect(fs.existsSync(path.join(handle.canonical, "routes.lock"))).toBe(false);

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
    "rejects symlinked or writable append files and subdirectories",
    () => {
      const dir = makeDir();
      const outside = makeDir();
      fs.writeFileSync(path.join(outside, "secret.log"), "secret");
      fs.symlinkSync(path.join(outside, "secret.log"), path.join(dir, "proxy.log"));
      fs.symlinkSync(outside, path.join(dir, "linked-sub"));
      fs.mkdirSync(path.join(dir, "writable-sub"));
      fs.chmodSync(path.join(dir, "writable-sub"), 0o777);
      const handle = openHandle(dir);
      try {
        expect(() => handle.openAppendFile("proxy.log")).toThrow("Refusing symlinked file");
        expect(() => handle.openSubdir("linked-sub")).toThrow("Refusing symlinked directory");
        expect(() => handle.openSubdir("writable-sub")).toThrow("writable by others");

        const fd = handle.openAppendFile("safe.log", 0o644);
        try {
          fs.writeSync(fd, "ok\n");
        } finally {
          fs.closeSync(fd);
        }
        expect(handle.readFile("safe.log")?.toString("utf-8")).toBe("ok\n");
      } finally {
        handle.close();
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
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
        const result = ensureTrustedStateDir(target);
        expect(result.handle).toBeNull();
        expect(result.error).toContain("other users can replace it");
        expect(fs.existsSync(path.join(shared, "nested"))).toBe(false);
      } finally {
        fs.chmodSync(shared, 0o755);
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  );
});
