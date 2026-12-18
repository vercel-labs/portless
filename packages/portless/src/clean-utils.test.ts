import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  attemptCATrustRemovalForCleanup,
  collectStateDirsForCleanupWithFailures,
  removePortlessStateFiles,
} from "./clean-utils.js";
import { findStateDirProblem, isCleanableStateDir, isOwnerControlledFile } from "./utils.js";
import { LEGACY_SYSTEM_STATE_DIR } from "./cli-utils.js";
import { PROXY_FILES } from "./proxy-state.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, lstatSync: vi.fn(actual.lstatSync), statSync: vi.fn(actual.statSync) };
});

vi.mock("./cli-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./cli-utils.js")>();
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = join(tmpdir(), `portless-clean-defaults-${process.pid}`);
  return {
    ...actual,
    USER_STATE_DIR: join(root, "user"),
    LEGACY_SYSTEM_STATE_DIR: join(root, "legacy"),
  };
});

describe("collectStateDirsForCleanupWithFailures", () => {
  const prevState = process.env.PORTLESS_STATE_DIR;

  afterEach(() => {
    if (prevState === undefined) delete process.env.PORTLESS_STATE_DIR;
    else process.env.PORTLESS_STATE_DIR = prevState;
  });

  it("includes PORTLESS_STATE_DIR when the directory exists", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-collect-"));
    process.env.PORTLESS_STATE_DIR = tmp;
    const { dirs } = collectStateDirsForCleanupWithFailures();
    expect(dirs).toContain(fs.realpathSync(tmp));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32")(
    "resolves a symlinked state directory and cleans its physical target",
    () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-collect-link-"));
      const target = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-collect-target-"));
      const link = path.join(tmp, "state");
      const canonical = fs.realpathSync(target);
      fs.symlinkSync(target, link, "dir");
      process.env.PORTLESS_STATE_DIR = link;
      try {
        expect(isCleanableStateDir(link)).toBe(false);
        const { dirs } = collectStateDirsForCleanupWithFailures();
        expect(dirs).toContain(canonical);
        expect(dirs).not.toContain(link);

        fs.writeFileSync(path.join(canonical, "routes.json"), "[]");
        fs.writeFileSync(path.join(canonical, "keep.txt"), "keep");
        expect(removePortlessStateFiles(canonical)).toEqual([]);
        expect(fs.existsSync(path.join(canonical, "routes.json"))).toBe(false);
        expect(fs.readFileSync(path.join(canonical, "keep.txt"), "utf-8")).toBe("keep");
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
        fs.rmSync(target, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.platform === "win32")(
    "leaves a symlinked legacy system state directory and its target alone",
    () => {
      delete process.env.PORTLESS_STATE_DIR;
      const target = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-legacy-target-"));
      const untrust = vi.fn(() => ({ removed: true }));
      try {
        fs.writeFileSync(path.join(target, "routes.json"), "[]");
        fs.writeFileSync(path.join(target, "ca.pem"), "certificate");
        fs.mkdirSync(path.join(target, "host-certs"));
        fs.writeFileSync(path.join(target, "host-certs", "x.pem"), "x");
        fs.rmSync(LEGACY_SYSTEM_STATE_DIR, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(LEGACY_SYSTEM_STATE_DIR), { recursive: true });
        fs.symlinkSync(target, LEGACY_SYSTEM_STATE_DIR, "dir");

        const { dirs } = collectStateDirsForCleanupWithFailures();
        for (const dir of dirs) removePortlessStateFiles(dir);
        attemptCATrustRemovalForCleanup(dirs, untrust);

        expect(dirs).not.toContain(fs.realpathSync(target));
        expect(untrust).not.toHaveBeenCalled();
        expect(fs.readFileSync(path.join(target, "routes.json"), "utf-8")).toBe("[]");
        expect(fs.existsSync(path.join(target, "ca.pem"))).toBe(true);
        expect(fs.existsSync(path.join(target, "host-certs", "x.pem"))).toBe(true);
      } finally {
        fs.rmSync(LEGACY_SYSTEM_STATE_DIR, { recursive: true, force: true });
        fs.rmSync(target, { recursive: true, force: true });
      }
    }
  );

  it("reports an existing configured path that is not a directory", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-collect-file-"));
    const configured = path.join(tmp, "state");
    fs.writeFileSync(configured, "not a directory");
    process.env.PORTLESS_STATE_DIR = configured;
    try {
      const collected = collectStateDirsForCleanupWithFailures();
      expect(collected.dirs).not.toContain(configured);
      expect(collected.failures).toContain(configured);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "skips a legacy directory owned by another user or writable by others",
    async () => {
      delete process.env.PORTLESS_STATE_DIR;
      const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
      const lstatSyncMock = vi.mocked(fs.lstatSync);
      fs.rmSync(LEGACY_SYSTEM_STATE_DIR, { recursive: true, force: true });
      fs.mkdirSync(LEGACY_SYSTEM_STATE_DIR, { recursive: true, mode: 0o755 });
      const canonical = fs.realpathSync(LEGACY_SYSTEM_STATE_DIR);
      try {
        lstatSyncMock.mockImplementation(((target: fs.PathLike) => {
          const stat = actualFs.lstatSync(target);
          if (String(target) === LEGACY_SYSTEM_STATE_DIR || String(target) === canonical) {
            return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
              uid: (process.getuid?.() ?? 1000) + 1000,
            });
          }
          return stat;
        }) as typeof fs.lstatSync);

        expect(findStateDirProblem(canonical)).toEqual({
          reason: "foreign-owner",
          path: canonical,
        });
        const foreignCollected = collectStateDirsForCleanupWithFailures();
        expect(foreignCollected.dirs).not.toContain(canonical);
        expect(foreignCollected.failures).toEqual([]);

        lstatSyncMock.mockImplementation(actualFs.lstatSync);
        fs.chmodSync(LEGACY_SYSTEM_STATE_DIR, 0o777);
        expect(findStateDirProblem(canonical)).toEqual({
          reason: "writable-by-others",
          path: canonical,
        });
        const writableCollected = collectStateDirsForCleanupWithFailures();
        expect(writableCollected.dirs).not.toContain(canonical);

        fs.chmodSync(LEGACY_SYSTEM_STATE_DIR, 0o755);
        const parentCanonical = path.dirname(canonical);
        lstatSyncMock.mockImplementation(((target: fs.PathLike) => {
          const stat = actualFs.lstatSync(target);
          if (String(target) === parentCanonical) {
            return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
              uid: (process.getuid?.() ?? 1000) + 1000,
              mode: (stat.mode & ~0o7777) | 0o1777,
            });
          }
          return stat;
        }) as typeof fs.lstatSync);
        expect(findStateDirProblem(canonical)).toEqual({
          reason: "unsafe-parent",
          path: parentCanonical,
        });
      } finally {
        lstatSyncMock.mockImplementation(actualFs.lstatSync);
        fs.rmSync(LEGACY_SYSTEM_STATE_DIR, { recursive: true, force: true });
      }
    }
  );
});

describe("removePortlessStateFiles", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-rm-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("preserves route files when preserveRoutes is true", () => {
    fs.writeFileSync(path.join(tmpDir, "routes.json"), "[]");
    fs.writeFileSync(path.join(tmpDir, "routes.json.tmp"), "[]");
    fs.mkdirSync(path.join(tmpDir, "routes.lock"));
    fs.writeFileSync(path.join(tmpDir, "cloudflared.yml"), "{}");

    expect(removePortlessStateFiles(tmpDir, { preserveRoutes: true })).toEqual([]);
    expect(fs.existsSync(path.join(tmpDir, "routes.json"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "routes.json.tmp"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "routes.lock"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "cloudflared.yml"))).toBe(false);
  });

  it("removes allowlisted files and directories", () => {
    fs.writeFileSync(path.join(tmpDir, "routes.json"), "[]");
    fs.mkdirSync(path.join(tmpDir, "routes.lock"));
    fs.mkdirSync(path.join(tmpDir, "ca.lock"));
    fs.writeFileSync(path.join(tmpDir, "ca.lock", "leftover"), "stale lock data");
    fs.writeFileSync(path.join(tmpDir, "ca.pem"), "pem");
    fs.writeFileSync(path.join(tmpDir, "ca.trusted"), "fingerprint");
    fs.writeFileSync(path.join(tmpDir, "ca.trust-refresh-pending"), "1");
    fs.writeFileSync(path.join(tmpDir, "proxy.port"), "443");
    fs.writeFileSync(path.join(tmpDir, "proxy.start"), "1234");
    fs.writeFileSync(path.join(tmpDir, "proxy.start.tmp"), "1234");
    fs.writeFileSync(path.join(tmpDir, "proxy.custom-cert"), "1");
    fs.writeFileSync(path.join(tmpDir, "proxy.tlds"), "localhost\ntest\n");
    fs.writeFileSync(path.join(tmpDir, "proxy.unprivileged"), "1");
    fs.writeFileSync(path.join(tmpDir, "proxy.hosts-sync-token"), "token");
    fs.writeFileSync(path.join(tmpDir, "proxy.hosts-sync-token.tmp"), "token");
    fs.mkdirSync(path.join(tmpDir, "host-certs"));
    fs.writeFileSync(path.join(tmpDir, "host-certs", "x.pem"), "x");

    fs.writeFileSync(path.join(tmpDir, "user-notes.txt"), "keep me");

    expect(removePortlessStateFiles(tmpDir)).toEqual([]);

    expect(fs.existsSync(path.join(tmpDir, "routes.json"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "routes.lock"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "ca.lock"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "ca.pem"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "ca.trusted"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "ca.trust-refresh-pending"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "proxy.custom-cert"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "proxy.start"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "proxy.start.tmp"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "proxy.tlds"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "proxy.unprivileged"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "proxy.hosts-sync-token"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "proxy.hosts-sync-token.tmp"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "host-certs"))).toBe(false);
    expect(fs.readFileSync(path.join(tmpDir, "user-notes.txt"), "utf-8")).toBe("keep me");
  });

  it("does not throw when paths are missing", () => {
    expect(() => removePortlessStateFiles(tmpDir)).not.toThrow();
  });

  it("removes ca-bundle-<16hex>.pem and leaves unrelated files intact", () => {
    const bundle = "ca-bundle-0123456789abcdef.pem";
    fs.writeFileSync(path.join(tmpDir, bundle), "bundle");
    fs.writeFileSync(path.join(tmpDir, "ca-bundle-0123456789abcdeg.pem"), "non-hex");
    fs.writeFileSync(path.join(tmpDir, `${bundle}.bak`), "backup");
    fs.writeFileSync(path.join(tmpDir, "user-notes.txt"), "keep me");

    removePortlessStateFiles(tmpDir);

    expect(fs.existsSync(path.join(tmpDir, bundle))).toBe(false);
    expect(fs.readFileSync(path.join(tmpDir, "ca-bundle-0123456789abcdeg.pem"), "utf-8")).toBe(
      "non-hex"
    );
    expect(fs.readFileSync(path.join(tmpDir, `${bundle}.bak`), "utf-8")).toBe("backup");
    expect(fs.readFileSync(path.join(tmpDir, "user-notes.txt"), "utf-8")).toBe("keep me");
  });

  it("preserves proxy runtime files while the proxy still owns them", () => {
    fs.writeFileSync(path.join(tmpDir, "proxy.pid"), "123");
    fs.writeFileSync(path.join(tmpDir, "proxy.port"), "443");
    fs.writeFileSync(path.join(tmpDir, "proxy.start"), "1234");
    fs.writeFileSync(path.join(tmpDir, "proxy.log"), "log");
    fs.writeFileSync(path.join(tmpDir, "proxy.tls"), "1");
    fs.writeFileSync(path.join(tmpDir, "proxy.custom-cert"), "1");
    fs.writeFileSync(path.join(tmpDir, "proxy.tld"), "localhost");
    fs.writeFileSync(path.join(tmpDir, "proxy.tlds"), "localhost\ntest\n");
    fs.writeFileSync(path.join(tmpDir, "proxy.lan"), "192.0.2.10");
    fs.writeFileSync(path.join(tmpDir, "routes.json"), "[]");

    removePortlessStateFiles(tmpDir, { preserveProxyRuntime: true });

    expect(fs.existsSync(path.join(tmpDir, "proxy.pid"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "proxy.port"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "proxy.start"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "proxy.log"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "proxy.tls"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "proxy.custom-cert"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "proxy.tld"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "proxy.tlds"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "proxy.lan"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "routes.json"))).toBe(false);
  });

  it("cleans and preserves every file in PROXY_FILES", () => {
    for (const name of PROXY_FILES) fs.writeFileSync(path.join(tmpDir, name), "x");
    fs.writeFileSync(path.join(tmpDir, "user-notes.txt"), "keep me");

    removePortlessStateFiles(tmpDir);

    for (const name of PROXY_FILES) {
      expect(fs.existsSync(path.join(tmpDir, name))).toBe(false);
    }
    expect(fs.readFileSync(path.join(tmpDir, "user-notes.txt"), "utf-8")).toBe("keep me");

    for (const name of PROXY_FILES) fs.writeFileSync(path.join(tmpDir, name), "x");

    removePortlessStateFiles(tmpDir, { preserveProxyRuntime: true });

    for (const name of PROXY_FILES) {
      expect(fs.existsSync(path.join(tmpDir, name))).toBe(true);
    }
  });

  it.skipIf(process.platform === "win32")("refuses a symlinked state directory", () => {
    const target = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-target-"));
    const link = path.join(tmpDir, "state-link");
    fs.writeFileSync(path.join(target, "routes.json"), "[]");
    fs.symlinkSync(target, link, "dir");
    try {
      expect(removePortlessStateFiles(link)).toEqual([link]);
      expect(fs.existsSync(path.join(target, "routes.json"))).toBe(true);
    } finally {
      fs.rmSync(target, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "removes a host-certs symlink without touching its target",
    () => {
      const target = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-host-certs-"));
      const link = path.join(tmpDir, "host-certs");
      fs.writeFileSync(path.join(target, "outside.pem"), "keep");
      fs.symlinkSync(target, link, "dir");
      try {
        expect(removePortlessStateFiles(tmpDir)).toEqual([]);
        expect(fs.existsSync(link)).toBe(false);
        expect(fs.readFileSync(path.join(target, "outside.pem"), "utf-8")).toBe("keep");
      } finally {
        fs.rmSync(target, { recursive: true, force: true });
      }
    }
  );

  it("retains the CA identity when trust removal must be retried", () => {
    const lockDir = path.join(tmpDir, "ca.lock");
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, "leftover"), "keep");
    fs.writeFileSync(path.join(tmpDir, "routes.json"), "[]");
    fs.writeFileSync(path.join(tmpDir, "ca.pem"), "certificate");
    fs.writeFileSync(path.join(tmpDir, "ca-key.pem"), "private key");
    fs.writeFileSync(path.join(tmpDir, "ca.trusted"), "stale marker");
    fs.writeFileSync(path.join(tmpDir, "ca.trust-refresh-pending"), "1");
    fs.writeFileSync(path.join(tmpDir, "server.pem"), "server certificate");

    expect(removePortlessStateFiles(tmpDir, { preserveCAIdentity: true })).toEqual([]);

    expect(fs.readFileSync(path.join(lockDir, "leftover"), "utf-8")).toBe("keep");
    expect(fs.readFileSync(path.join(tmpDir, "ca.pem"), "utf-8")).toBe("certificate");
    expect(fs.readFileSync(path.join(tmpDir, "ca-key.pem"), "utf-8")).toBe("private key");
    expect(fs.existsSync(path.join(tmpDir, "ca.trusted"))).toBe(false);
    expect(fs.readFileSync(path.join(tmpDir, "ca.trust-refresh-pending"), "utf-8")).toBe("1");
    expect(fs.existsSync(path.join(tmpDir, "routes.json"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "server.pem"))).toBe(false);
  });

  it("reports a live CA lock, preserves CA identity, and removes it once the owner file is gone", () => {
    const lockDir = path.join(tmpDir, "ca.lock");
    const ownerPath = path.join(lockDir, "owner");
    const owner = `${process.pid}:test-token`;
    fs.mkdirSync(lockDir);
    fs.writeFileSync(ownerPath, owner);
    fs.writeFileSync(path.join(tmpDir, "ca.pem"), "certificate");
    fs.writeFileSync(path.join(tmpDir, "ca-key.pem"), "private key");

    expect(removePortlessStateFiles(tmpDir)).toEqual([lockDir]);
    expect(fs.readFileSync(ownerPath, "utf-8")).toBe(owner);
    expect(fs.readFileSync(path.join(tmpDir, "ca.pem"), "utf-8")).toBe("certificate");
    expect(fs.readFileSync(path.join(tmpDir, "ca-key.pem"), "utf-8")).toBe("private key");

    fs.unlinkSync(ownerPath);

    expect(removePortlessStateFiles(tmpDir)).toEqual([]);
    expect(fs.existsSync(lockDir)).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "ca.pem"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "ca-key.pem"))).toBe(false);
  });
});

describe("attemptCATrustRemovalForCleanup", () => {
  it("attempts removal even when only one WSL trust store may contain the CA", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-trust-"));
    const untrust = vi.fn(() => ({
      removed: false,
      error: "Windows CA query failed after Linux trust removal",
    }));

    try {
      fs.writeFileSync(path.join(tmpDir, "ca.pem"), "certificate");

      const results = attemptCATrustRemovalForCleanup([tmpDir], untrust);

      expect(untrust).toHaveBeenCalledWith(tmpDir);
      expect(results.get(tmpDir)).toEqual({
        removed: false,
        error: "Windows CA query failed after Linux trust removal",
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("dispatches CA removal for a Linux CA that outlives ca.pem (#672)", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-trust-orphan-"));
    const untrust = vi.fn((_stateDir: string) => ({ removed: true }));
    const trustMayRemain = vi.fn(() => true);

    try {
      fs.writeFileSync(path.join(tmpDir, "ca-key.pem"), "key");

      const results = attemptCATrustRemovalForCleanup([tmpDir], untrust, trustMayRemain);

      expect(trustMayRemain).toHaveBeenCalledWith(tmpDir);
      expect(untrust).toHaveBeenCalledWith(tmpDir);
      expect(results.get(tmpDir)).toEqual({ removed: true });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not dispatch CA removal for an empty profile with no trusted CA (#672)", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-trust-empty-"));
    const untrust = vi.fn((_stateDir: string) => ({ removed: true }));
    const trustMayRemain = vi.fn(() => false);

    try {
      fs.writeFileSync(path.join(tmpDir, "routes.json"), "[]");

      const results = attemptCATrustRemovalForCleanup([tmpDir], untrust, trustMayRemain);

      expect(trustMayRemain).toHaveBeenCalledWith(tmpDir);
      expect(untrust).not.toHaveBeenCalled();
      expect(results.size).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reports an lstat EACCES for the CA path without calling untrust", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-trust-eacces-"));
    const untrust = vi.fn(() => ({ removed: true }));
    const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const lstatSyncMock = vi.mocked(fs.lstatSync);
    lstatSyncMock.mockImplementation(((file: fs.PathLike, options?: fs.StatOptions) => {
      if (path.basename(String(file)) === "ca.pem") {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      }
      return actualFs.lstatSync(file, options);
    }) as typeof fs.lstatSync);
    try {
      fs.writeFileSync(path.join(tmpDir, "ca.pem"), "certificate");

      const results = attemptCATrustRemovalForCleanup([tmpDir], untrust);

      expect(untrust).not.toHaveBeenCalled();
      expect(results.get(tmpDir)).toMatchObject({ removed: false });
      expect(results.get(tmpDir)?.error).toContain("Could not inspect CA certificate");
    } finally {
      lstatSyncMock.mockImplementation(actualFs.lstatSync);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports a real unreadable CA path on POSIX",
    (ctx) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-trust-denied-"));
      const untrust = vi.fn(() => ({ removed: true }));
      try {
        fs.writeFileSync(path.join(tmpDir, "ca.pem"), "certificate");
        fs.chmodSync(tmpDir, 0o000);
        let readable = true;
        try {
          fs.readdirSync(tmpDir);
        } catch {
          readable = false;
        }
        if (readable) {
          fs.chmodSync(tmpDir, 0o700);
          ctx.skip();
        }

        const results = attemptCATrustRemovalForCleanup([tmpDir], untrust);

        expect(untrust).not.toHaveBeenCalled();
        expect(results.get(tmpDir)).toMatchObject({ removed: false });
        expect(results.get(tmpDir)?.error).toContain("Could not inspect CA certificate");
      } finally {
        fs.chmodSync(tmpDir, 0o700);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  );

  it("skips a directory when ca.pem is absent", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-trust-missing-"));
    const untrust = vi.fn(() => ({ removed: true }));
    try {
      expect(attemptCATrustRemovalForCleanup([tmpDir], untrust).size).toBe(0);
      expect(untrust).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("attempts removal when ca.pem is gone but tracked CA history remains", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-trust-history-"));
    const untrust = vi.fn(() => ({ removed: true }));
    try {
      fs.writeFileSync(path.join(tmpDir, "ca.history.json"), "[]\n", { mode: 0o600 });

      const results = attemptCATrustRemovalForCleanup([tmpDir], untrust);

      expect(untrust).toHaveBeenCalledWith(tmpDir);
      expect(results.get(tmpDir)).toEqual({ removed: true });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("attempts removal when ca.pem is gone but a history overflow marker remains", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-trust-overflow-"));
    const untrust = vi.fn(() => ({ removed: true }));
    try {
      fs.writeFileSync(path.join(tmpDir, "ca.history-overflow"), "1\n", { mode: 0o600 });

      const results = attemptCATrustRemovalForCleanup([tmpDir], untrust);

      expect(untrust).toHaveBeenCalledWith(tmpDir);
      expect(results.get(tmpDir)).toEqual({ removed: true });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "fails closed on a symlinked history overflow marker",
    () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-trust-overflow-link-"));
      const target = path.join(tmpDir, "elsewhere");
      const markerPath = path.join(tmpDir, "ca.history-overflow");
      const untrust = vi.fn(() => ({ removed: true }));
      try {
        fs.writeFileSync(target, "1\n", { mode: 0o600 });
        fs.symlinkSync(target, markerPath);

        const results = attemptCATrustRemovalForCleanup([tmpDir], untrust);

        expect(untrust).not.toHaveBeenCalled();
        expect(results.get(tmpDir)).toMatchObject({ removed: false });
        expect(results.get(tmpDir)?.error).toContain("symlinked ca.history-overflow");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  );

  it("fails closed on a directory history overflow marker", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-trust-overflow-dir-"));
    const markerPath = path.join(tmpDir, "ca.history-overflow");
    const untrust = vi.fn(() => ({ removed: true }));
    try {
      fs.mkdirSync(markerPath);

      const results = attemptCATrustRemovalForCleanup([tmpDir], untrust);

      expect(untrust).not.toHaveBeenCalled();
      expect(results.get(tmpDir)).toMatchObject({ removed: false });
      expect(results.get(tmpDir)?.error).toContain("non-regular ca.history-overflow");
      expect(fs.lstatSync(markerPath).isDirectory()).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("attempts removal when ca.pem is gone but a trust refresh is pending", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-trust-refresh-"));
    const untrust = vi.fn(() => ({ removed: false, error: "trust refresh failed" }));
    try {
      fs.writeFileSync(path.join(tmpDir, "ca.trust-refresh-pending"), "1\n", { mode: 0o600 });

      const results = attemptCATrustRemovalForCleanup([tmpDir], untrust);

      expect(untrust).toHaveBeenCalledWith(tmpDir);
      expect(results.get(tmpDir)).toEqual({ removed: false, error: "trust refresh failed" });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("fails closed on a symlinked CA history file", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-trust-link-"));
    const target = path.join(tmpDir, "elsewhere.json");
    const historyPath = path.join(tmpDir, "ca.history.json");
    const untrust = vi.fn(() => ({ removed: true }));
    try {
      fs.writeFileSync(target, "[]\n", { mode: 0o600 });
      fs.symlinkSync(target, historyPath);

      const results = attemptCATrustRemovalForCleanup([tmpDir], untrust);

      expect(untrust).not.toHaveBeenCalled();
      expect(results.get(tmpDir)).toMatchObject({ removed: false });
      expect(results.get(tmpDir)?.error).toContain("symlinked ca.history.json");
      expect(fs.lstatSync(historyPath).isSymbolicLink()).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "fails closed on a symlinked trust refresh marker",
    () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-clean-trust-refresh-link-"));
      const target = path.join(tmpDir, "elsewhere");
      const markerPath = path.join(tmpDir, "ca.trust-refresh-pending");
      const untrust = vi.fn(() => ({ removed: true }));
      try {
        fs.writeFileSync(target, "1\n", { mode: 0o600 });
        fs.symlinkSync(target, markerPath);

        const results = attemptCATrustRemovalForCleanup([tmpDir], untrust);

        expect(untrust).not.toHaveBeenCalled();
        expect(results.get(tmpDir)).toMatchObject({ removed: false });
        expect(results.get(tmpDir)?.error).toContain("symlinked ca.trust-refresh-pending");
        expect(fs.lstatSync(markerPath).isSymbolicLink()).toBe(true);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  );
});

describe("isOwnerControlledFile", () => {
  it.skipIf(process.platform === "win32")(
    "rejects evidence another local user could rewrite",
    () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-evidence-owner-"));
      const evidencePath = path.join(tmpDir, "ca.pem");
      try {
        fs.writeFileSync(evidencePath, "certificate", { mode: 0o600 });
        fs.chmodSync(evidencePath, 0o600);
        expect(isOwnerControlledFile(fs.statSync(evidencePath))).toBe(true);

        // A group- or world-writable file inside an otherwise safe directory
        // can be rewritten by another user, so it proves nothing.
        fs.chmodSync(evidencePath, 0o620);
        expect(isOwnerControlledFile(fs.statSync(evidencePath))).toBe(false);
        fs.chmodSync(evidencePath, 0o606);
        expect(isOwnerControlledFile(fs.statSync(evidencePath))).toBe(false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  );
});
