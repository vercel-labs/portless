import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureCerts } from "./certs.js";
import {
  isWSL,
  isWindowsCATrusted,
  listWindowsRootCAsMatching,
  trustWindowsCA,
  untrustWindowsCA,
  wslWindowsCAStoreOptions,
  type WindowsCACommandRunner,
} from "./windows-ca.js";

describe("isWSL", () => {
  it("detects the WSL environment variables", () => {
    expect(isWSL({ platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" }, release: "linux" })).toBe(
      true
    );
    expect(
      isWSL({ platform: "linux", env: { WSL_INTEROP: "/run/WSL/1_interop" }, release: "linux" })
    ).toBe(true);
  });

  it("detects a Microsoft WSL kernel release", () => {
    expect(
      isWSL({
        platform: "linux",
        env: {},
        release: "5.15.90.1-microsoft-standard-WSL2",
        hasWslpath: true,
      })
    ).toBe(true);
  });

  it("requires wslpath when detecting WSL from the kernel release", () => {
    const release = "5.15.90.1-microsoft-standard-WSL2";
    expect(isWSL({ platform: "linux", env: {}, release, hasWslpath: false })).toBe(false);
    expect(isWSL({ platform: "linux", env: {}, release, hasWslpath: true })).toBe(true);
  });

  it("does not classify native Linux or Windows as WSL", () => {
    expect(isWSL({ platform: "linux", env: {}, release: "6.8.0-generic" })).toBe(false);
    expect(
      isWSL({ platform: "win32", env: { WSL_DISTRO_NAME: "Ubuntu" }, release: "microsoft" })
    ).toBe(false);
  });
});

describe("Windows CA store", () => {
  let tmpDir: string;
  let caPath: string;
  let fingerprint: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-windows-ca-test-"));
    caPath = ensureCerts(tmpDir).caPath;
    fingerprint = new crypto.X509Certificate(fs.readFileSync(caPath)).fingerprint.replace(/:/g, "");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("checks the Windows user Root store by certificate fingerprint", () => {
    const run = vi.fn<WindowsCACommandRunner>(() => `Cert Hash(sha1): ${fingerprint}`);

    expect(isWindowsCATrusted(caPath, { command: "certutil.exe", run })).toBe(true);
    expect(run).toHaveBeenCalledWith(
      "certutil.exe",
      ["-store", "-user", "Root"],
      expect.objectContaining({ encoding: "utf-8" })
    );
  });

  it("adds a WSL certificate through the Windows certutil executable", () => {
    const run = vi.fn<WindowsCACommandRunner>((command, args) => {
      if (command === "wslpath" && args[0] === "-u") {
        return "/mnt/c/Windows/System32/certutil.exe\n";
      }
      if (command === "wslpath" && args[0] === "-w") {
        return "\\\\wsl.localhost\\Ubuntu\\home\\alice\\.portless\\ca.pem\n";
      }
      return "";
    });
    const options = wslWindowsCAStoreOptions(run);

    trustWindowsCA(caPath, options);

    expect(run).toHaveBeenCalledWith(
      "/mnt/c/Windows/System32/certutil.exe",
      ["-addstore", "-user", "Root", "\\\\wsl.localhost\\Ubuntu\\home\\alice\\.portless\\ca.pem"],
      expect.objectContaining({ timeout: 30_000 })
    );
  });

  it("removes the exact certificate by SHA-1 fingerprint", () => {
    let trusted = true;
    const run = vi.fn<WindowsCACommandRunner>((_command, args) => {
      if (args[0] === "-store") return trusted ? fingerprint : "";
      if (args[0] === "-delstore") trusted = false;
      return "";
    });

    expect(untrustWindowsCA(caPath, { command: "certutil.exe", run })).toEqual({
      removed: true,
    });
    expect(run).toHaveBeenCalledWith(
      "certutil.exe",
      ["-delstore", "-user", "Root", fingerprint.toLowerCase()],
      expect.any(Object)
    );
  });

  it("reports a Root store query failure instead of successful removal", () => {
    const run = vi.fn<WindowsCACommandRunner>(() => {
      throw new Error("certutil query timed out");
    });

    expect(untrustWindowsCA(caPath, { command: "certutil.exe", run })).toEqual({
      removed: false,
      error: "certutil query timed out",
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("reports a verification query failure after deletion", () => {
    let storeQueries = 0;
    const run = vi.fn<WindowsCACommandRunner>((_command, args) => {
      if (args[0] === "-store") {
        storeQueries += 1;
        if (storeQueries === 1) return fingerprint;
        throw new Error("certutil verification failed");
      }
      return "";
    });

    expect(untrustWindowsCA(caPath, { command: "certutil.exe", run })).toEqual({
      removed: false,
      error: "certutil verification failed",
    });
    expect(run).toHaveBeenCalledWith(
      "certutil.exe",
      ["-delstore", "-user", "Root", fingerprint.toLowerCase()],
      expect.any(Object)
    );
  });

  it("parses spaced and colon-separated Root thumbprints", () => {
    const pairs = fingerprint.toUpperCase().match(/.{2}/g)!;
    const run = vi.fn<WindowsCACommandRunner>(() =>
      [
        "================ Certificate 0 ================",
        "Subject: CN=portless Local CA",
        `Cert Hash(sha1): ${pairs.join(" ")}`,
        "================ Certificate 1 ================",
        "Subject: CN=portless Local CA",
        `Cert Hash(sha1): ${pairs.join(":")}`,
      ].join("\n")
    );

    const result = listWindowsRootCAsMatching("portless Local CA", {
      command: "certutil.exe",
      run,
    });

    expect(result.certs.map((cert) => cert.sha1)).toEqual([
      fingerprint.toLowerCase(),
      fingerprint.toLowerCase(),
    ]);
  });

  it("reads the SHA-1 hash instead of a 40-hex serial number", () => {
    const serial = "0102030405060708090a0b0c0d0e0f1011121314";
    const run = vi.fn<WindowsCACommandRunner>(() =>
      [
        "================ Certificate 0 ================",
        `Serial Number: ${serial}`,
        "Issuer: CN=portless Local CA",
        " NotBefore: 1/1/2026 12:00 AM",
        " NotAfter: 1/1/2036 12:00 AM",
        "Subject: CN=portless Local CA",
        "Non-root Certificate",
        `Cert Hash(sha1): ${fingerprint}`,
      ].join("\n")
    );

    const result = listWindowsRootCAsMatching("portless Local CA", {
      command: "certutil.exe",
      run,
    });

    expect(result.error).toBeUndefined();
    expect(result.certs.map((cert) => cert.sha1)).toEqual([fingerprint.toLowerCase()]);
  });

  it("fails closed when a bannerless hash is malformed instead of borrowing the next hash", () => {
    const run = vi.fn<WindowsCACommandRunner>(() =>
      [
        "Subject: CN=portless Local CA",
        "Cert Hash(sha1): not-a-hash",
        "Subject: CN=Other Local CA",
        `Cert Hash(sha1): ${fingerprint}`,
      ].join("\n")
    );

    expect(
      listWindowsRootCAsMatching("portless Local CA", { command: "certutil.exe", run })
    ).toEqual({
      certs: [],
      error: "Could not parse a matching Windows Root certificate thumbprint from certutil output.",
    });
  });

  it("fails closed when a hash value is longer than a SHA-1", () => {
    const overlong = "ab".repeat(21);
    const run = vi.fn<WindowsCACommandRunner>(() =>
      [
        "================ Certificate 0 ================",
        "Subject: CN=portless Local CA",
        `Cert Hash(sha1): ${overlong}`,
      ].join("\n")
    );

    expect(
      listWindowsRootCAsMatching("portless Local CA", { command: "certutil.exe", run })
    ).toEqual({
      certs: [],
      error: "Could not parse a matching Windows Root certificate thumbprint from certutil output.",
    });
  });

  it("fails closed when a matching Root block has an unparseable thumbprint", () => {
    const run = vi.fn<WindowsCACommandRunner>(() =>
      [
        "================ Zertifikat 0 ================",
        "Antragsteller: CN=portless Local CA",
        "Zertifikathash(sha1): nicht verfuegbar",
        "================ Zertifikat 1 ================",
        "Antragsteller: CN=Andere Stelle",
        `Zertifikathash(sha1): ${fingerprint}`,
      ].join("\n")
    );

    expect(
      listWindowsRootCAsMatching("portless Local CA", { command: "certutil.exe", run })
    ).toEqual({
      certs: [],
      error: "Could not parse a matching Windows Root certificate thumbprint from certutil output.",
    });
  });
});
