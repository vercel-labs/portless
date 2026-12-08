import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";

const WINDOWS_COMMAND_TIMEOUT_MS = 30_000;

export type WindowsCACommandRunner = (
  command: string,
  args: string[],
  options: ExecFileSyncOptionsWithStringEncoding
) => string;

export type WindowsCAStoreOptions = {
  command?: string;
  certificatePath?: (certificatePath: string) => string;
  run?: WindowsCACommandRunner;
};

type WSLDetectionOptions = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  release?: string;
  hasWslpath?: boolean;
};

const commandOptions: ExecFileSyncOptionsWithStringEncoding = {
  encoding: "utf-8",
  timeout: WINDOWS_COMMAND_TIMEOUT_MS,
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
};

const defaultRunner: WindowsCACommandRunner = (command, args, options) =>
  execFileSync(command, args, options);

/** Return whether the current Linux process is running inside WSL. */
export function isWSL(options: WSLDetectionOptions = {}): boolean {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") return false;

  const env = options.env ?? process.env;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;

  const release = options.release ?? os.release();
  if (!release.toLowerCase().includes("microsoft")) return false;
  return options.hasWslpath ?? fs.existsSync("/usr/bin/wslpath");
}

/**
 * Build Windows CA store options for WSL. The absolute executable path avoids
 * relying on Windows PATH entries that sudo may remove, while wslpath exposes
 * the Linux certificate path to certutil.
 */
export function wslWindowsCAStoreOptions(
  run: WindowsCACommandRunner = defaultRunner
): WindowsCAStoreOptions {
  const command = run(
    "wslpath",
    ["-u", String.raw`C:\Windows\System32\certutil.exe`],
    commandOptions
  ).trim();

  return {
    command,
    certificatePath: (certificatePath) =>
      run("wslpath", ["-w", certificatePath], commandOptions).trim(),
    run,
  };
}

function certificateFingerprint(certificatePath: string): string {
  const certificate = new crypto.X509Certificate(fs.readFileSync(certificatePath));
  return certificate.fingerprint.replace(/:/g, "").toLowerCase();
}

function storeOptions(options: WindowsCAStoreOptions): {
  command: string;
  certificatePath: (certificatePath: string) => string;
  run: WindowsCACommandRunner;
} {
  return {
    command: options.command ?? "certutil",
    certificatePath: options.certificatePath ?? ((certificatePath) => certificatePath),
    run: options.run ?? defaultRunner,
  };
}

type ResolvedWindowsCAStoreOptions = ReturnType<typeof storeOptions>;

function storeContainsFingerprint(
  fingerprint: string,
  resolved: ResolvedWindowsCAStoreOptions
): boolean {
  const listing = resolved.run(resolved.command, ["-store", "-user", "Root"], commandOptions);
  return listing.replace(/\s/g, "").toLowerCase().includes(fingerprint);
}

export type WindowsCATrustState = "trusted" | "untrusted" | "unavailable";

/**
 * Inspect whether the certificate is present in the Windows user Root store.
 * Reports `unavailable` when certutil itself cannot be run.
 */
export function inspectWindowsCATrust(
  caCertPath: string,
  options: WindowsCAStoreOptions = {}
): { state: WindowsCATrustState; error?: string } {
  try {
    const resolved = storeOptions(options);
    const fingerprint = certificateFingerprint(caCertPath);
    return storeContainsFingerprint(fingerprint, resolved)
      ? { state: "trusted" }
      : { state: "untrusted" };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { state: "unavailable", error: message };
    }
    return { state: "untrusted", error: message };
  }
}

/** Return whether the certificate is present in the Windows user Root store. */
export function isWindowsCATrusted(
  caCertPath: string,
  options: WindowsCAStoreOptions = {}
): boolean {
  return inspectWindowsCATrust(caCertPath, options).state === "trusted";
}

/** Add the certificate to the Windows user Root store. */
export function trustWindowsCA(caCertPath: string, options: WindowsCAStoreOptions = {}): void {
  const resolved = storeOptions(options);
  resolved.run(
    resolved.command,
    ["-addstore", "-user", "Root", resolved.certificatePath(caCertPath)],
    commandOptions
  );
}

const SHA1_FINGERPRINT_PATTERN = /^[0-9a-f]{40}$/i;

function normalizeSha1Fingerprint(fingerprint: string): string {
  const normalized = fingerprint.replace(/:/g, "").trim().toLowerCase();
  if (!SHA1_FINGERPRINT_PATTERN.test(normalized)) {
    throw new Error(`Invalid Windows certificate SHA-1 fingerprint: ${fingerprint}`);
  }
  return normalized;
}

/**
 * Inspect whether a certificate with the given SHA-1 thumbprint is present in the
 * Windows user Root store. Reports `unavailable` if certutil fails so callers fail closed.
 */
export function inspectWindowsCAFingerprintTrust(
  fingerprint: string,
  options: WindowsCAStoreOptions = {}
): { state: WindowsCATrustState; error?: string } {
  try {
    const resolved = storeOptions(options);
    const normalized = normalizeSha1Fingerprint(fingerprint);
    return storeContainsFingerprint(normalized, resolved)
      ? { state: "trusted" }
      : { state: "untrusted" };
  } catch (error: unknown) {
    return { state: "unavailable", error: error instanceof Error ? error.message : String(error) };
  }
}

/** Return whether a certificate with the given SHA-1 thumbprint is in the Windows user Root store. */
export function isWindowsCAFingerprintTrusted(
  fingerprint: string,
  options: WindowsCAStoreOptions = {}
): boolean {
  return inspectWindowsCAFingerprintTrust(fingerprint, options).state === "trusted";
}

/** A user Root certificate whose subject text matches a caller-provided marker. */
export type WindowsRootCAEntry = { sha1: string; subject: string };

/** A 40-hex SHA-1 as 20 pairs, with optional ':' or whitespace between pairs. */
const WINDOWS_ROOT_THUMBPRINT_LINE = /((?:[0-9a-f]{2}[:\s]?){19}[0-9a-f]{2})\s*$/i;

function rootStoreThumbprint(line: string): string | undefined {
  const match = WINDOWS_ROOT_THUMBPRINT_LINE.exec(line);
  return match ? match[1].replace(/[:\s]/g, "").toLowerCase() : undefined;
}

/**
 * Split certutil output into certificate records. Banner lines delimit records
 * when present; otherwise each thumbprint line closes one so subject text is
 * never borrowed from a neighboring certificate.
 */
function splitWindowsRootRecords(listing: string): string[][] {
  const banner = /^\s*={2,}/;
  const lines = listing.split(/\r?\n/);
  const hasBanner = lines.some((line) => banner.test(line));
  const records: string[][] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (hasBanner) {
      if (banner.test(line)) {
        if (current.length > 0) records.push(current);
        current = [];
        continue;
      }
      if (line.trim() !== "") current.push(line);
      continue;
    }
    if (line.trim() === "") continue;
    current.push(line);
    if (rootStoreThumbprint(line) !== undefined) {
      records.push(current);
      current = [];
    }
  }
  if (current.length > 0) records.push(current);
  return records;
}

/**
 * List the user Root store certificates whose block contains `subjectText`.
 * certutil localizes its labels, so records are split on banner or thumbprint
 * lines and matched by the (untranslated) subject value. Thumbprints may use
 * the unseparated, colon-separated, or space-separated form.
 */
export function listWindowsRootCAsMatching(
  subjectText: string,
  options: WindowsCAStoreOptions = {}
): { certs: WindowsRootCAEntry[]; error?: string } {
  try {
    const resolved = storeOptions(options);
    const listing = resolved.run(resolved.command, ["-store", "-user", "Root"], commandOptions);
    const needle = subjectText.toLowerCase();
    const certs: WindowsRootCAEntry[] = [];
    for (const record of splitWindowsRootRecords(listing)) {
      const context = record.join("\n").trim();
      if (!context.toLowerCase().includes(needle)) continue;
      const sha1 = record
        .map((line) => rootStoreThumbprint(line))
        .find((thumbprint): thumbprint is string => thumbprint !== undefined);
      if (sha1 === undefined) {
        return {
          certs: [],
          error:
            "Could not parse a matching Windows Root certificate thumbprint from certutil output.",
        };
      }
      certs.push({ sha1, subject: context });
    }
    return { certs };
  } catch (error: unknown) {
    return {
      certs: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Remove a certificate from the Windows user Root store by SHA-1 thumbprint. */
export function untrustWindowsCAByFingerprint(
  fingerprint: string,
  options: WindowsCAStoreOptions = {}
): { removed: boolean; error?: string } {
  try {
    const resolved = storeOptions(options);
    const normalized = normalizeSha1Fingerprint(fingerprint);
    if (!storeContainsFingerprint(normalized, resolved)) return { removed: true };

    resolved.run(resolved.command, ["-delstore", "-user", "Root", normalized], commandOptions);

    return storeContainsFingerprint(normalized, resolved)
      ? { removed: false, error: "certutil could not remove the portless CA from Root" }
      : { removed: true };
  } catch (error: unknown) {
    return { removed: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Remove the certificate from the Windows user Root store. */
export function untrustWindowsCA(
  caCertPath: string,
  options: WindowsCAStoreOptions = {}
): { removed: boolean; error?: string } {
  try {
    return untrustWindowsCAByFingerprint(certificateFingerprint(caCertPath), options);
  } catch (error: unknown) {
    return { removed: false, error: error instanceof Error ? error.message : String(error) };
  }
}
