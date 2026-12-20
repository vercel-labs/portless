import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import * as tls from "node:tls";
import { execFile as execFileCb, execFileSync, spawn, spawnSync } from "node:child_process";
import {
  openTrustedStateDir,
  syncDirectoryEntry,
  type TrustedStateDir,
  withEnsuredStateDir,
  withTrustedStateDir,
  withTrustedStateDirAsync,
} from "./state-dir.js";
import {
  fixOwnership,
  isCleanableStateDir,
  isOwnerControlledFile,
  resolveUserHome,
} from "./utils.js";
import {
  inspectWindowsCAFingerprintTrust,
  inspectWindowsCATrust,
  isWSL,
  listWindowsRootCAsMatching,
  trustWindowsCA,
  untrustWindowsCA,
  untrustWindowsCAByFingerprint,
  wslWindowsCAStoreOptions,
  type WindowsCAStoreOptions,
} from "./windows-ca.js";
import { getPlatformCapabilities } from "./capabilities.js";

/** How long the CA certificate is valid (10 years, in days). */
const CA_VALIDITY_DAYS = 3650;

/** How long server certificates are valid (1 year, in days). */
const SERVER_VALIDITY_DAYS = 365;

/** Buffer (in ms) subtracted from expiry to trigger early regeneration. */
const EXPIRY_BUFFER_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/** Common Name used for the portless local CA. */
const CA_COMMON_NAME = "portless Local CA";
const BASE_PERMITTED_DNS_NAMES = ["localhost", "local"] as const;
const VALID_DNS_CONSTRAINT_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const SYSTEM_KEYCHAIN_PATH = "/Library/Keychains/System.keychain";

/** openssl command timeout (ms). Tests raise it on runners with slow process startup. */
const OPENSSL_TIMEOUT_MS = Number(process.env.PORTLESS_OPENSSL_TIMEOUT_MS) || 15_000;

/**
 * Timeout for non-interactive macOS `security` commands (verify-cert, etc.).
 * Needs generous headroom because the Keychain Services daemon (`securityd`)
 * can stall under load or after a macOS update.
 */
const MACOS_SECURITY_TIMEOUT_MS = 15_000;

/**
 * Timeout for macOS `security add-trusted-cert` (non-root).
 * This command triggers a system GUI authorization dialog (Touch ID or
 * password), so the user may need time to interact with it.
 */
const MACOS_SECURITY_AUTH_TIMEOUT_MS = 120_000;

/**
 * Timeout for macOS `security add-trusted-cert` as root.
 * The `-d` flag writes to the admin cert store without a GUI dialog,
 * but the keychain subsystem can still be slow.
 */
const MACOS_SECURITY_ROOT_TIMEOUT_MS = 60_000;

// ---------------------------------------------------------------------------
// File names
// ---------------------------------------------------------------------------

const CA_KEY_FILE = "ca-key.pem";
const CA_CERT_FILE = "ca.pem";
const CA_LOCK_DIR = "ca.lock";
const SERVER_KEY_FILE = "server-key.pem";
const SERVER_CERT_FILE = "server.pem";
const CA_TRUST_MARKER = "ca.trusted";
const CA_TRUST_REFRESH_PENDING = "ca.trust-refresh-pending";
/** Fingerprints of CAs this state directory replaced, used to scope pruning. */
const CA_HISTORY_FILE = "ca.history.json";
/** Records that a directory generated its CA with ca.history.json in force. */
const CA_HISTORY_COMPLETE_FILE = "ca.history-complete";
/** Marks a state directory whose ca.history.json dropped older replaced CAs. */
const CA_HISTORY_OVERFLOW_FILE = "ca.history-overflow";
const MAX_REPLACED_CA_FINGERPRINTS = 16;
const MAX_CA_HISTORY_BYTES = 64 * 1024;
const MAX_CA_CERT_BYTES = 64 * 1024;
const CA_FINGERPRINT_PATTERN = /^[0-9A-F]{64}$/;
const CA_SHA1_PATTERN = /^[0-9a-f]{40}$/;
/**
 * Lock file serializing writers and removers of the shared distro CA source.
 * The lock is a kernel `flock(2)` on this persistent file, which is never
 * deleted, renamed, or truncated.
 */
const LINUX_ANCHOR_LOCK = ".portless-ca-anchor.lock";
/** Longest wait for the kernel to grant the lock before reporting a timeout. */
const LINUX_ANCHOR_LOCK_TIMEOUT_MS = 5_000;
/** Longest a single non-blocking lock attempt may run before it is killed. */
const LINUX_ANCHOR_LOCK_ATTEMPT_TIMEOUT_MS = 1_000;
/** Pause between non-blocking attempts while another process holds the lock. */
const LINUX_ANCHOR_LOCK_RETRY_MS = 25;

interface ReplacedCAEntry {
  sha256: string;
  sha1?: string;
}
/** Directory within state dir where per-hostname certs are cached. */
const HOST_CERTS_DIR = "host-certs";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fileExists(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether a Linux trust path exists. Only ENOENT and ENOTDIR mean absent, so an
 * unreadable distro source or bundle is still inspected and fails closed rather
 * than looking like it was already removed.
 */
function pathExists(filePath: string): boolean {
  try {
    fs.statSync(filePath);
    return true;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/**
 * Whether an identity artifact exists in the state directory. This uses lstat,
 * so a dangling or symlinked identity file still counts as evidence that the
 * directory generated a CA. Following links would report a dangling symlink as
 * absent and let status and removal agree that an unattributed root can be
 * ignored.
 */
function identityPathExists(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

function waitForExistingCALock(stateDir: string): void {
  const opened = openTrustedStateDir(stateDir);
  if (opened.status !== "ok") return;
  try {
    opened.handle.waitForLock(CA_LOCK_DIR);
  } finally {
    opened.handle.close();
  }
}

function withCALock<T>(stateDir: string, fn: () => T): T {
  return withEnsuredStateDir(stateDir, (handle) => handle.withLock(CA_LOCK_DIR, fn));
}

function removeTempFiles(...paths: string[]): void {
  for (const tempPath of paths) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      continue;
    }
  }
}

function hasRegularTrustRefreshPending(filePath: string): boolean {
  try {
    const stat = fs.lstatSync(filePath);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function clearTrustMarker(stateDir: string): void {
  try {
    fs.unlinkSync(path.join(stateDir, CA_TRUST_MARKER));
  } catch {
    // Marker may not exist yet; ignore.
  }
}

// ---------------------------------------------------------------------------
// Windows OpenSSL configuration
// ---------------------------------------------------------------------------

/**
 * Some Windows OpenSSL builds (e.g. ShiningLight.OpenSSL.Dev) compile in a
 * bogus OPENSSLDIR such as `Z:/extlib/_5040__/ssl`, which causes every
 * `openssl req` invocation to fail with "Can't open openssl.cnf". We detect
 * the problem at startup and resolve it by finding the real openssl.cnf and
 * injecting OPENSSL_CONF into the child-process environment.
 */
let _opensslEnv: Record<string, string> | undefined;

function getOpensslEnv(): Record<string, string> | undefined {
  if (process.platform !== "win32") return undefined;
  if (_opensslEnv !== undefined) return _opensslEnv;

  // If the user already set OPENSSL_CONF, respect it.
  if (process.env.OPENSSL_CONF && fileExists(process.env.OPENSSL_CONF)) {
    _opensslEnv = {};
    return _opensslEnv;
  }

  const candidates = [
    // Git-for-Windows bundles OpenSSL here
    path.join("C:", "Program Files", "Git", "mingw64", "etc", "ssl", "openssl.cnf"),
    path.join("C:", "Program Files", "Git", "usr", "ssl", "openssl.cnf"),
    // Standalone OpenSSL installers
    path.join("C:", "Program Files", "OpenSSL-Win64", "bin", "cnf", "openssl.cnf"),
    path.join("C:", "Program Files", "OpenSSL-Win64", "openssl.cnf"),
    path.join("C:", "Program Files (x86)", "OpenSSL-Win32", "bin", "cnf", "openssl.cnf"),
    // Common winget/chocolatey install paths
    path.join("C:", "Program Files", "OpenSSL", "bin", "cnf", "openssl.cnf"),
  ];

  for (const candidate of candidates) {
    if (fileExists(candidate)) {
      _opensslEnv = { OPENSSL_CONF: candidate };
      return _opensslEnv;
    }
  }

  _opensslEnv = {};
  return _opensslEnv;
}

function opensslErrorMessage(): string {
  if (process.platform === "win32") {
    return (
      "Make sure openssl is installed and working.\n" +
      "Install via: winget install -e --id ShiningLight.OpenSSL.Dev\n" +
      "If already installed, set OPENSSL_CONF to the path of your openssl.cnf file."
    );
  }
  return "Make sure openssl is installed (ships with macOS and most Linux distributions).";
}

/**
 * Check whether a PEM certificate file has expired or will expire soon.
 * Returns true if the cert is still valid, false if it needs regeneration.
 */
function isCertValidPem(pem: Buffer | string): boolean {
  try {
    const cert = new crypto.X509Certificate(pem);
    const expiry = new Date(cert.validTo).getTime();
    return Date.now() + EXPIRY_BUFFER_MS < expiry;
  } catch {
    return false;
  }
}

function isCertIssuedByPem(certPem: Buffer | string, caPem: Buffer | string): boolean {
  try {
    const cert = new crypto.X509Certificate(certPem);
    const ca = new crypto.X509Certificate(caPem);
    return cert.checkIssued(ca) && cert.verify(ca.publicKey);
  } catch {
    return false;
  }
}

function hasTldWildcardSanPem(pem: Buffer | string): boolean {
  try {
    const cert = new crypto.X509Certificate(pem);
    return /DNS:\*\.[^.,\s]+(,|$)/.test(cert.subjectAltName ?? "");
  } catch {
    return true;
  }
}

/** Check asynchronously whether a PEM certificate uses a non-SHA-1 signature algorithm. */
async function isCertSignatureStrongPemAsync(pem: Buffer | string): Promise<boolean> {
  try {
    const text = await opensslAsync(["x509", "-noout", "-text"], { input: pem });
    const match = text.match(/Signature Algorithm:\s*(\S+)/i);
    if (!match) return false;
    return !match[1].toLowerCase().includes("sha1");
  } catch {
    return false;
  }
}

function isCertValid(certPath: string): boolean {
  try {
    return isCertValidPem(fs.readFileSync(certPath, "utf-8"));
  } catch {
    return false;
  }
}

function isCertKeyPairValid(certPath: string, keyPath: string): boolean {
  try {
    const cert = new crypto.X509Certificate(fs.readFileSync(certPath));
    return cert.checkPrivateKey(crypto.createPrivateKey(fs.readFileSync(keyPath)));
  } catch {
    return false;
  }
}

function isCertIssuedBy(certPath: string, caCertPath: string): boolean {
  try {
    return isCertIssuedByPem(fs.readFileSync(certPath), fs.readFileSync(caCertPath));
  } catch {
    return false;
  }
}

/**
 * Check whether a certificate includes all expected SANs (*.local).
 * Returns false if the cert is missing SANs that were added in later versions,
 * triggering regeneration so existing users get .local coverage.
 */
function isCertSansComplete(certPath: string): boolean {
  try {
    const text = openssl(["x509", "-in", certPath, "-noout", "-text"]);
    return /DNS:\*\.local\b/.test(text);
  } catch {
    return false;
  }
}

/**
 * Check whether a certificate uses a strong signature algorithm.
 * Reject SHA-1 signatures to avoid OpenSSL "ca md too weak" failures.
 *
 * Uses openssl rather than X509Certificate.signatureAlgorithm because that
 * property was only added in Node.js 24.9.0 and is undefined on older releases.
 */
function isCertSignatureStrong(certPath: string): boolean {
  try {
    const text = openssl(["x509", "-in", certPath, "-noout", "-text"]);
    const match = text.match(/Signature Algorithm:\s*(\S+)/i);
    if (!match) return false;
    const algo = match[1].toLowerCase();
    // SHA-1 variants: sha1WithRSAEncryption, ecdsa-with-SHA1, etc.
    // SHA-256+ variants do not contain "sha1" as a substring.
    return !algo.includes("sha1");
  } catch {
    return false;
  }
}

/**
 * Check whether a certificate lists the same X.509v3 extension more than once.
 * RFC 5280 requires extensions to be unique, and macOS's Security framework
 * rejects every chain through a CA that violates this ("Unknown critical cert
 * extension") regardless of trust settings.
 *
 * Earlier portless releases could emit such a CA when the ambient openssl.cnf
 * set `x509_extensions = v3_ca` for `req` (see #429). An existing CA that trips
 * this check is regenerated so affected users recover on upgrade.
 *
 * Parses the `openssl x509 -text` output: inside the `X509v3 extensions:`
 * block each extension name sits on its own line at a fixed indent, optionally
 * followed by `critical`, while values are indented one level deeper.
 */
function hasDuplicateExtensions(certPath: string): boolean {
  try {
    const text = openssl(["x509", "-in", certPath, "-noout", "-text"]);
    const block = text.split(/^\s*X509v3 extensions:\s*$/m)[1];
    if (!block) return false;
    const body = block.split(/^\s*Signature Algorithm:/m)[0];
    const names = [...body.matchAll(/^ {12}(\S.*?):(?: critical)?\s*$/gm)].map((m) => m[1]);
    return new Set(names).size !== names.length;
  } catch {
    return false;
  }
}

/**
 * Start a command that creates a private key with a umask that hides the file
 * from other users from the moment it exists. Some openssl builds create key
 * files with the caller's umask, which is world-readable by default.
 */
function withPrivateFileMode<T>(start: () => T): T {
  const previous = process.umask(0o077);
  try {
    return start();
  } finally {
    process.umask(previous);
  }
}

function openssl(args: string[], options?: { input?: string }): string {
  try {
    const extraEnv = getOpensslEnv();
    return execFileSync("openssl", args, {
      encoding: "utf-8",
      timeout: OPENSSL_TIMEOUT_MS,
      input: options?.input,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(extraEnv && Object.keys(extraEnv).length > 0
        ? { env: { ...process.env, ...extraEnv } }
        : {}),
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`openssl failed: ${message}\n\n${opensslErrorMessage()}`);
  }
}

const NOT_BEFORE_SKEW_MS = 5 * 60 * 1000;

let notBeforeSupported: boolean | undefined;

/** Whether `openssl x509 -req` accepts `-not_before` for the given `openssl version` output. */
export function opensslSupportsNotBefore(version: string): boolean {
  const match = /^OpenSSL (\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 3 || (major === 3 && minor >= 4);
}

/** `-not_before` args that backdate a signed cert, or none if unsupported. */
function backdatedNotBeforeArgs(): string[] {
  if (notBeforeSupported === undefined) {
    try {
      notBeforeSupported = opensslSupportsNotBefore(openssl(["version"]));
    } catch {
      notBeforeSupported = false;
    }
  }
  if (!notBeforeSupported) return [];
  const start = new Date(Date.now() - NOT_BEFORE_SKEW_MS).toISOString();
  return ["-not_before", start.replace(/[-:T]/g, "").slice(0, 14) + "Z"];
}

/**
 * Run openssl asynchronously and return stdout. Throws on non-zero exit.
 * Used for on-demand cert generation in the SNI callback to avoid blocking
 * the event loop.
 */
async function opensslAsync(
  args: string[],
  options?: { input?: string | Buffer; stdinFd?: number }
): Promise<string> {
  const extraEnv = getOpensslEnv();
  const env =
    extraEnv && Object.keys(extraEnv).length > 0 ? { ...process.env, ...extraEnv } : undefined;
  if (options?.stdinFd !== undefined) {
    const stdinFd = options.stdinFd;
    return new Promise<string>((resolve, reject) => {
      const child = spawn("openssl", args, {
        stdio: [stdinFd, "pipe", "pipe"],
        windowsHide: true,
        ...(env ? { env } : {}),
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const finish = (err: Error | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(stdout);
      };
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          void 0;
        }
        finish(
          new Error(
            `openssl failed: timed out after ${OPENSSL_TIMEOUT_MS}ms\n\n${opensslErrorMessage()}`
          )
        );
      }, OPENSSL_TIMEOUT_MS);
      child.stdout?.setEncoding("utf-8");
      child.stderr?.setEncoding("utf-8");
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr?.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.on("error", (err) => {
        finish(new Error(`openssl failed: ${err.message}\n\n${opensslErrorMessage()}`));
      });
      child.on("close", (code, signal) => {
        if (code === 0) {
          finish(null);
          return;
        }
        const detail = stderr.trim() || `exit code ${code ?? signal ?? "unknown"}`;
        finish(new Error(`openssl failed: ${detail}\n\n${opensslErrorMessage()}`));
      });
    });
  }
  return new Promise<string>((resolve, reject) => {
    const child = execFileCb(
      "openssl",
      args,
      {
        encoding: "utf-8",
        timeout: OPENSSL_TIMEOUT_MS,
        windowsHide: true,
        ...(env ? { env } : {}),
      },
      (err, stdout) => {
        if (err) {
          const message = err instanceof Error ? err.message : String(err);
          reject(new Error(`openssl failed: ${message}\n\n${opensslErrorMessage()}`));
          return;
        }
        resolve(stdout);
      }
    );
    if (options?.input !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(options.input);
    }
  });
}

/** Async version of backdatedNotBeforeArgs. */
async function backdatedNotBeforeArgsAsync(): Promise<string[]> {
  if (notBeforeSupported === undefined) {
    try {
      notBeforeSupported = opensslSupportsNotBefore(await opensslAsync(["version"]));
    } catch {
      notBeforeSupported = false;
    }
  }
  return backdatedNotBeforeArgs();
}

// ---------------------------------------------------------------------------
// CA generation
// ---------------------------------------------------------------------------

type CANameConstraintsState =
  | { kind: "unconstrained" }
  | { kind: "constrained"; permittedDns: string[] }
  | { kind: "unknown" };

type CAValidityState =
  | { status: "valid" }
  | { status: "missing" }
  | { status: "key-mismatch" }
  | { status: "expired" }
  | { status: "weak-signature" }
  | { status: "duplicate-extensions" }
  | { status: "tlds-uncovered"; existingPermitted: string[] };

export type ReplaceCAOptions = {
  tlds?: readonly string[];
  trust?: boolean;
  linux?: LinuxCATrustOptions;
  macos?: MacOSKeychainOptions;
  windows?: WindowsCAStoreOptions;
};

export type ReplaceCAResult = {
  certPath: string;
  keyPath: string;
  caPath: string;
  trust?: EnsureTrustResult;
};

function normalizeDnsConstraint(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");
}

function buildPermittedDnsNames(tlds: readonly string[]): string[] {
  const names = new Set<string>(BASE_PERMITTED_DNS_NAMES);
  for (const tld of tlds) {
    const name = normalizeDnsConstraint(tld);
    if (!VALID_DNS_CONSTRAINT_PATTERN.test(name)) {
      throw new Error(`Invalid DNS constraint: ${JSON.stringify(tld)}`);
    }
    names.add(name);
  }
  return [...names];
}

function buildNameConstraintsExtension(permittedDns: readonly string[]): string {
  return [
    "nameConstraints=critical",
    ...permittedDns.map((name) => `permitted;DNS:${name}`),
    "excluded;IP:0.0.0.0/0.0.0.0",
    "excluded;IP:0:0:0:0:0:0:0:0/0:0:0:0:0:0:0:0",
  ].join(",");
}

function readCANameConstraints(caCertPath: string): CANameConstraintsState {
  let text: string;
  try {
    text = openssl(["x509", "-in", caCertPath, "-noout", "-text"]);
  } catch {
    return { kind: "unknown" };
  }

  const block = text.split(/^\s*X509v3 extensions:\s*$/m)[1];
  if (!block) return { kind: "unconstrained" };
  const lines = block.split(/^\s*Signature Algorithm:/m)[0].split(/\r?\n/);
  const headerIndex = lines.findIndex((line) =>
    line.trimStart().startsWith("X509v3 Name Constraints:")
  );
  if (headerIndex === -1) return { kind: "unconstrained" };
  const header = lines[headerIndex];
  const headerIndent = header.length - header.trimStart().length;

  const names = new Set<string>();
  let section: "permitted" | "excluded" | undefined;
  for (const line of lines.slice(headerIndex + 1)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (line.length - line.trimStart().length <= headerIndent) break;
    if (trimmed === "Permitted:") {
      section = "permitted";
    } else if (trimmed === "Excluded:") {
      section = "excluded";
    } else if (section === "excluded" && /^DNS:/i.test(trimmed)) {
      return { kind: "unknown" };
    } else if (section === "permitted") {
      const match = /^DNS:(.*)$/i.exec(trimmed);
      if (match) {
        const name = match[1].trim().toLowerCase();
        if (name.startsWith(".") || !VALID_DNS_CONSTRAINT_PATTERN.test(name)) {
          return { kind: "unknown" };
        }
        names.add(name);
      }
    }
  }

  return names.size > 0
    ? { kind: "constrained", permittedDns: [...names] }
    : { kind: "unconstrained" };
}

function isTldCoveredByPermitted(tld: string, permittedDns: readonly string[]): boolean {
  return permittedDns.some((p) => tld === p || tld.endsWith(`.${p}`));
}

/** Read a small regular file without following symlinks; returns `undefined` if missing or unsafe. */
function readRegularFileBoundedNoFollow(
  filePath: string,
  maxBytes: number,
  options?: { ownerOnly?: boolean }
): string | undefined {
  let fd: number | undefined;
  try {
    // Reject symlinks on all platforms, including Windows where O_NOFOLLOW is unavailable.
    const lstat = fs.lstatSync(filePath);
    if (!lstat.isFile() || lstat.size > maxBytes) return undefined;
    const flags =
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(filePath, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return undefined;
    // A file another local user could rewrite is not evidence, so callers that
    // read ownership evidence ask for this check on the opened descriptor.
    if (options?.ownerOnly && !isOwnerControlledFile(stat)) return undefined;
    const buf = Buffer.alloc(stat.size + 1);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead > maxBytes) return undefined;
    return buf.subarray(0, bytesRead).toString("utf-8");
  } catch {
    return undefined;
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

/** Name-constraint state of the local CA in a state directory, or `missing`. */
export function caNameConstraints(stateDir: string): CANameConstraintsState["kind"] | "missing" {
  const caCertPath = path.join(stateDir, CA_CERT_FILE);
  try {
    const stat = fs.lstatSync(caCertPath);
    if (!stat.isFile() || stat.size > MAX_CA_CERT_BYTES) return "unknown";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return "unknown";
  }
  return readCANameConstraints(caCertPath).kind;
}

function evaluateCAState(stateDir: string, requestedTlds: readonly string[]): CAValidityState {
  const caCertPath = path.join(stateDir, CA_CERT_FILE);
  const caKeyPath = path.join(stateDir, CA_KEY_FILE);
  if (!fileExists(caCertPath) || !fileExists(caKeyPath)) return { status: "missing" };
  if (!isCertKeyPairValid(caCertPath, caKeyPath)) return { status: "key-mismatch" };
  if (!isCertValid(caCertPath)) return { status: "expired" };
  if (!isCertSignatureStrong(caCertPath)) return { status: "weak-signature" };
  if (hasDuplicateExtensions(caCertPath)) return { status: "duplicate-extensions" };

  const constraints = readCANameConstraints(caCertPath);
  if (constraints.kind !== "constrained") return { status: "valid" };
  return buildPermittedDnsNames(requestedTlds).every((name) =>
    isTldCoveredByPermitted(name, constraints.permittedDns)
  )
    ? { status: "valid" }
    : { status: "tlds-uncovered", existingPermitted: constraints.permittedDns };
}

/** Replace the local CA and regenerate its server certificate. Install trust only when requested. */
export function replaceCA(stateDir: string, options?: ReplaceCAOptions): ReplaceCAResult {
  const permittedDns = buildPermittedDnsNames(options?.tlds ?? []);
  const paths = withCALock(stateDir, () => replaceCAUnlocked(stateDir, permittedDns, options));
  const trust =
    options?.trust === true
      ? ensureTrust(stateDir, {
          linux: options.linux,
          macos: options.macos,
          windows: options.windows,
        })
      : undefined;
  return { ...paths, ...(trust ? { trust } : {}) };
}

function replaceCAUnlocked(
  stateDir: string,
  permittedDns: readonly string[],
  options?: ReplaceCAOptions
): Omit<ReplaceCAResult, "trust"> {
  const caKeyPath = path.join(stateDir, CA_KEY_FILE);
  const caCertPath = path.join(stateDir, CA_CERT_FILE);
  const previousCA = tryReadCertificateFingerprints(caCertPath);
  // A corrupt or deleted ca.pem cannot name the CA this rotation replaces, so
  // the outgoing CA would go unrecorded and stay trusted after untrust or clean
  // reported it removed. Journal whatever the trust stores still hold under the
  // public key in the outgoing ca-key.pem, and mark the history overflowed when
  // that evidence is missing so cleanup fails closed. The old key is read here,
  // before the staged key below replaces it. Server leaf files are identity
  // evidence too: cleanup treats them as proof that this directory generated a
  // CA, so a rotation over that state must not publish a new pair while leaving
  // the replaced root untracked. If neither a fingerprint nor the overflow marker
  // can be persisted, keep the existing identity files instead of replacing them.
  const hadPriorIdentity = hasCAIdentityFiles(stateDir);
  // A directory without any CA identity or trust journal gets the first CA it
  // ever had, so ca.history.json covers every CA it can replace from here on.
  const firstGeneration = previousCA === undefined && !hasPriorCATrustEvidence(stateDir);
  if (previousCA === undefined && hadPriorIdentity) {
    const journal = journalSupersededCAWithoutCert(
      stateDir,
      inspectStateDirCAKey(stateDir),
      options
    );
    if (!journal.ok) throw new Error(journal.error);
  }
  const id = crypto.randomUUID();
  const stagedKeyPath = path.join(stateDir, `ca-key.${process.pid}.${id}.tmp`);
  const stagedCertPath = path.join(stateDir, `ca.${process.pid}.${id}.tmp`);
  const reqConfigPath = path.join(stateDir, `ca-req-${process.pid}-${id}.cnf`);

  // Generate self-signed CA certificate.
  //
  // `-config` is passed explicitly (a minimal config with no
  // `x509_extensions` default) instead of relying on the environment's
  // ambient openssl.cnf. Some openssl builds ship the stock upstream
  // template, which sets `x509_extensions = v3_ca` under `[ req ]`; combined
  // with `-addext basicConstraints=...` below that produces a certificate
  // with the Basic Constraints extension listed twice. That's invalid per
  // RFC 5280 (extensions must be unique) and macOS's Security framework
  // rejects the whole chain with "Unknown critical cert extension",
  // regardless of trust settings, so every *.localhost site looks
  // untrusted even after `portless trust` succeeds.
  //
  // The subject lives in the config rather than in `-subj`: LibreSSL (the
  // openssl shipped with macOS) refuses a `prompt = no` request whose
  // distinguished_name section is empty, even when `-subj` is given.
  try {
    withPrivateFileMode(() =>
      openssl(["ecparam", "-genkey", "-name", "prime256v1", "-noout", "-out", stagedKeyPath])
    );

    fs.writeFileSync(
      reqConfigPath,
      [
        "[req]",
        "distinguished_name = req_distinguished_name",
        "prompt = no",
        "[req_distinguished_name]",
        `CN = ${CA_COMMON_NAME}`,
        "",
      ].join("\n")
    );
    openssl([
      "req",
      "-new",
      "-x509",
      "-sha256",
      "-key",
      stagedKeyPath,
      "-out",
      stagedCertPath,
      ...backdatedNotBeforeArgs(),
      "-days",
      CA_VALIDITY_DAYS.toString(),
      "-config",
      reqConfigPath,
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign",
      "-addext",
      "subjectKeyIdentifier=hash",
      "-addext",
      "authorityKeyIdentifier=keyid:always",
      "-addext",
      buildNameConstraintsExtension(permittedDns),
    ]);
    if (!isCertKeyPairValid(stagedCertPath, stagedKeyPath)) {
      throw new Error("The generated CA certificate does not match its private key.");
    }
    fs.chmodSync(stagedKeyPath, 0o600);
    fs.chmodSync(stagedCertPath, 0o644);
    fixOwnership(stagedKeyPath, stagedCertPath);
    withStagedServerCert(stateDir, stagedCertPath, stagedKeyPath, (server) => {
      // Require durable, verified evidence for the outgoing CA before either
      // identity file is replaced. Recording it afterwards would leave a root
      // that stays installed but that no history row or overflow marker can
      // name, so cleanup could report it removed while a trust store still
      // carries it. A rejected write keeps the existing ca.pem and ca-key.pem.
      if (previousCA && !recordReplacedCAFingerprint(stateDir, previousCA)) {
        throw new Error(
          `Could not record the replaced CA in ${CA_HISTORY_FILE} or ${CA_HISTORY_OVERFLOW_FILE}; keeping the existing ${CA_CERT_FILE} and ${CA_KEY_FILE}`
        );
      }
      fs.renameSync(stagedKeyPath, caKeyPath);
      fs.renameSync(stagedCertPath, caCertPath);
      publishServerCert(stateDir, server, true);
    });
    // This directory had no CA or trust journal before this call, so its
    // history now covers every CA it can replace. Recording that keeps cleanup
    // from treating another profile's portless entry as an unjournaled root of
    // this one.
    if (firstGeneration) markCAHistoryComplete(stateDir);
  } finally {
    removeTempFiles(stagedKeyPath, stagedCertPath, reqConfigPath);
  }

  clearTrustMarker(stateDir);

  // Per-hostname certificates issued by the previous CA no longer chain to
  // this one, and the SNI callback serves cached certs from disk without
  // checking their issuer, so drop them to be re-issued on demand.
  fs.rmSync(path.join(stateDir, HOST_CERTS_DIR), { recursive: true, force: true });

  return {
    certPath: path.join(stateDir, SERVER_CERT_FILE),
    keyPath: path.join(stateDir, SERVER_KEY_FILE),
    caPath: caCertPath,
  };
}

// ---------------------------------------------------------------------------
// Server certificate generation
// ---------------------------------------------------------------------------

type StagedServerCert = { certPath: string; keyPath: string; srlPath: string };

/** Stage and validate a server certificate before publishing it. */
function withStagedServerCert(
  stateDir: string,
  caCertPath: string,
  caKeyPath: string,
  publish: (staged: StagedServerCert) => void
): void {
  const id = `${process.pid}.${crypto.randomUUID()}`;
  const serverKeyPath = path.join(stateDir, `server-key.${id}.tmp`);
  const serverCertPath = path.join(stateDir, `server.${id}.tmp`);
  const csrPath = path.join(stateDir, `server.${id}.csr`);
  const extPath = path.join(stateDir, `server-ext.${id}.cnf`);
  const srlPath = path.join(stateDir, `ca.${id}.srl.tmp`);

  try {
    withPrivateFileMode(() =>
      openssl(["ecparam", "-genkey", "-name", "prime256v1", "-noout", "-out", serverKeyPath])
    );

    openssl(["req", "-new", "-key", serverKeyPath, "-out", csrPath, "-subj", "/CN=localhost"]);

    const sans = ["DNS:localhost", "DNS:*.localhost", "DNS:*.local"];
    fs.writeFileSync(
      extPath,
      [
        "authorityKeyIdentifier=keyid,issuer",
        "basicConstraints=CA:FALSE",
        "keyUsage=digitalSignature,keyEncipherment",
        "extendedKeyUsage=serverAuth",
        `subjectAltName=${sans.join(",")}`,
      ].join("\n") + "\n"
    );

    fs.writeFileSync(srlPath, crypto.randomBytes(16).toString("hex").toUpperCase() + "\n");
    openssl([
      "x509",
      "-req",
      "-sha256",
      "-in",
      csrPath,
      "-CA",
      caCertPath,
      "-CAkey",
      caKeyPath,
      "-CAserial",
      srlPath,
      "-out",
      serverCertPath,
      ...backdatedNotBeforeArgs(),
      "-days",
      SERVER_VALIDITY_DAYS.toString(),
      "-extfile",
      extPath,
    ]);
    if (!isCertKeyPairValid(serverCertPath, serverKeyPath)) {
      throw new Error("The generated server certificate does not match its private key.");
    }
    if (!isCertIssuedBy(serverCertPath, caCertPath)) {
      throw new Error("The generated server certificate was not signed by the local CA.");
    }
    fs.chmodSync(serverKeyPath, 0o600);
    fs.chmodSync(serverCertPath, 0o644);
    fixOwnership(serverKeyPath, serverCertPath, srlPath);
    publish({ certPath: serverCertPath, keyPath: serverKeyPath, srlPath });
  } finally {
    removeTempFiles(serverCertPath, serverKeyPath, csrPath, extPath, srlPath);
  }
}

function publishServerCert(
  stateDir: string,
  staged: StagedServerCert,
  replaceSerial: boolean
): void {
  const srlPath = path.join(stateDir, "ca.srl");
  if (replaceSerial || !fileExists(srlPath)) fs.renameSync(staged.srlPath, srlPath);
  fs.renameSync(staged.keyPath, path.join(stateDir, SERVER_KEY_FILE));
  fs.renameSync(staged.certPath, path.join(stateDir, SERVER_CERT_FILE));
}

function generateServerCert(stateDir: string, caCertPath: string): void {
  withStagedServerCert(stateDir, caCertPath, path.join(stateDir, CA_KEY_FILE), (server) => {
    publishServerCert(stateDir, server, false);
  });
}

function isServerCertUsable({
  certPath,
  keyPath,
  caPath,
}: Omit<ReplaceCAResult, "trust">): boolean {
  return (
    fileExists(certPath) &&
    fileExists(keyPath) &&
    isCertKeyPairValid(certPath, keyPath) &&
    isCertIssuedBy(certPath, caPath) &&
    isCertValid(certPath) &&
    isCertSignatureStrong(certPath) &&
    isCertSansComplete(certPath)
  );
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Ensure the CA covers the requested TLDs and the server certificate is usable. */
export function ensureCerts(
  stateDir: string,
  options?: { tlds?: readonly string[] }
): {
  certPath: string;
  keyPath: string;
  caPath: string;
  caGenerated: boolean;
} {
  const requestedTlds = options?.tlds ?? [];
  const paths = {
    certPath: path.join(stateDir, SERVER_CERT_FILE),
    keyPath: path.join(stateDir, SERVER_KEY_FILE),
    caPath: path.join(stateDir, CA_CERT_FILE),
  };
  if (evaluateCAState(stateDir, requestedTlds).status === "valid" && isServerCertUsable(paths)) {
    return { ...paths, caGenerated: false };
  }

  return withCALock(stateDir, () => {
    const caState = evaluateCAState(stateDir, requestedTlds);
    if (caState.status !== "valid") {
      const nextTlds =
        caState.status === "tlds-uncovered"
          ? [...caState.existingPermitted, ...requestedTlds]
          : requestedTlds;
      return {
        ...replaceCAUnlocked(stateDir, buildPermittedDnsNames(nextTlds)),
        caGenerated: true,
      };
    }
    if (!isServerCertUsable(paths)) generateServerCert(stateDir, paths.caPath);
    return { ...paths, caGenerated: false };
  });
}

export type SystemTrustStoreState = "trusted" | "untrusted" | "unavailable";

export type BrowserTrustStoreState = "trusted" | "untrusted" | "unavailable" | "not-applicable";

export type TrustStores = {
  system: SystemTrustStoreState;
  browser: BrowserTrustStoreState;
};

export type TrustInspectionState = "trusted" | "untrusted" | "unavailable";

export type TrustInspection = {
  state: TrustInspectionState;
  stores: TrustStores;
  hint?: string;
  error?: string;
};

export type EnsureTrustState = "trusted" | "installed" | "needs-elevation" | "unavailable";

export type EnsureTrustResult = {
  state: EnsureTrustState;
  stores: TrustStores;
  hint?: string;
  error?: string;
};

export type MacOSKeychainExec = (
  command: string,
  args: string[],
  options?: { timeout?: number }
) => string;

export type MacOSKeychainOptions = {
  exec?: MacOSKeychainExec;
  isRoot?: boolean;
  sudoUser?: string;
  loginKeychain?: string;
  systemKeychain?: string;
};

function isMacOSRoot(options?: MacOSKeychainOptions): boolean {
  return options?.isRoot ?? process.getuid?.() === 0;
}

function getMacOSSudoUser(options?: MacOSKeychainOptions): string | undefined {
  const user = options?.sudoUser ?? process.env.SUDO_USER;
  return isMacOSRoot(options) && user !== "root" ? user || undefined : undefined;
}

const defaultMacOSExec: MacOSKeychainExec = (command, args, options) =>
  execFileSync(command, args, { ...options, encoding: "utf-8", stdio: "pipe" });

function execMacOSSecurity(
  command: string,
  args: string[],
  timeout: number,
  options?: MacOSKeychainOptions
): string {
  return (options?.exec ?? defaultMacOSExec)(command, args, { timeout });
}

function isCATrustedMacOS(caCertPath: string, options?: MacOSKeychainOptions): boolean {
  try {
    const sudoUser = getMacOSSudoUser(options);
    const args = ["verify-cert", "-c", caCertPath, "-L", "-p", "ssl"];

    if (sudoUser) {
      // When running as root via sudo, check trust from the *browser user's*
      // perspective. Root may have the CA in its own trust settings, but
      // Chrome runs as the real user and won't see those.
      execMacOSSecurity(
        "sudo",
        ["-u", sudoUser, "security", ...args],
        MACOS_SECURITY_TIMEOUT_MS,
        options
      );
    } else {
      execMacOSSecurity("security", args, MACOS_SECURITY_TIMEOUT_MS, options);
    }
    return true;
  } catch {
    return false;
  }
}

function defaultMacOSKeychainPath(
  options?: MacOSKeychainOptions,
  sudoUser?: string
): string | undefined {
  try {
    const args = ["default-keychain"];
    const result = execMacOSSecurity(
      sudoUser ? "sudo" : "security",
      sudoUser ? ["-u", sudoUser, "security", ...args] : args,
      MACOS_SECURITY_TIMEOUT_MS,
      options
    ).trim();
    return result.match(/"(.+)"/)?.[1];
  } catch {
    return undefined;
  }
}

/** Return the user's default and conventional login keychains, in that order. */
function loginKeychainPaths(options?: MacOSKeychainOptions): [string, ...string[]] {
  if (options?.loginKeychain) return [options.loginKeychain];

  const sudoUser = getMacOSSudoUser(options);
  const home = resolveUserHome({ env: { ...process.env, SUDO_USER: sudoUser } });
  const conventionalPath = path.join(home, "Library", "Keychains", "login.keychain-db");
  const defaultPath = defaultMacOSKeychainPath(options, sudoUser);
  return defaultPath && defaultPath !== conventionalPath
    ? [defaultPath, conventionalPath]
    : [conventionalPath];
}

export interface LinuxCATrustConfig {
  certDir: string;
  updateCommand: string;
  bundlePaths?: string[];
}

/** Run or replace the Chrome/Chromium NSS database access for tests. */
export type LinuxNSSRunner = (
  database: string,
  args: string[],
  input: string | undefined,
  certutilPath: string
) => string;

export type LinuxNSSOptions = {
  /** NSS database path; null disables NSS handling. Defaults to the user database. */
  database?: string | null;
  /** certutil path; null reports the install hint. Defaults to a PATH lookup. */
  certutilPath?: string | null;
  /** Runner used instead of spawning certutil. */
  run?: LinuxNSSRunner;
};

export interface LinuxCATrustOptions {
  activeConfig?: LinuxCATrustConfig;
  configs?: LinuxCATrustConfig[];
  runUpdate?: (command: string) => void;
  envPath?: string;
  osRelease?: string;
  nss?: LinuxNSSOptions;
}

/** Options for removing Linux CA trust, including every distro layout to inspect. */
export type LinuxCATrustRemovalOptions = LinuxCATrustOptions;

const LINUX_CA_TRUST_CONFIGS: Record<string, LinuxCATrustConfig> = {
  debian: {
    certDir: "/usr/local/share/ca-certificates",
    updateCommand: "update-ca-certificates",
    bundlePaths: ["/etc/ssl/certs/ca-certificates.crt"],
  },
  arch: {
    certDir: "/etc/ca-certificates/trust-source/anchors",
    updateCommand: "update-ca-trust",
    bundlePaths: [
      "/etc/ca-certificates/extracted/tls-ca-bundle.pem",
      "/etc/ssl/certs/ca-certificates.crt",
    ],
  },
  fedora: {
    certDir: "/etc/pki/ca-trust/source/anchors",
    updateCommand: "update-ca-trust",
    bundlePaths: [
      "/etc/pki/tls/certs/ca-bundle.crt",
      "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
    ],
  },
  suse: {
    certDir: "/etc/pki/trust/anchors",
    updateCommand: "update-ca-certificates",
    bundlePaths: ["/var/lib/ca-certificates/ca-bundle.pem", "/etc/ssl/certs/ca-certificates.crt"],
  },
};

const LINUX_FALLBACK_BUNDLE_PATHS = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/certs/ca-bundle.crt",
];

function osReleaseValue(osRelease: string, field: string): string {
  const match = new RegExp(`^${field}=(.*)$`, "m").exec(osRelease);
  if (!match) return "";
  return match[1]
    .trim()
    .replace(/^["']|["']$/g, "")
    .toLowerCase();
}

/**
 * Detect the Linux distro family from /etc/os-release or the provided content.
 * Returns a config key, "nixos", or undefined when the distro is unrecognized.
 */
function detectLinuxDistro(osRelease?: string): string | undefined {
  let content = osRelease;
  if (content === undefined) {
    try {
      content = fs.readFileSync("/etc/os-release", "utf-8");
    } catch {
      content = "";
    }
  }

  const ids = `${osReleaseValue(content, "ID")} ${osReleaseValue(content, "ID_LIKE")}`;
  if (ids.includes("nixos")) return "nixos";
  if (ids.includes("arch")) return "arch";
  if (ids.includes("fedora") || ids.includes("rhel") || ids.includes("centos")) return "fedora";
  if (ids.includes("suse")) return "suse";
  if (ids.includes("debian") || ids.includes("ubuntu")) return "debian";

  for (const [distro, config] of Object.entries(LINUX_CA_TRUST_CONFIGS)) {
    if (resolveExecutable(config.updateCommand) && fs.existsSync(path.dirname(config.certDir))) {
      return distro;
    }
  }

  return undefined;
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve a command against PATH, also probing sbin when /usr/bin is present. */
function resolveExecutable(command: string, envPath?: string): string | null {
  if (path.isAbsolute(command)) {
    return isExecutableFile(command) ? command : null;
  }
  const dirs = (envPath ?? process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const candidates = [...dirs];
  if (dirs.includes("/usr/bin")) {
    candidates.push("/usr/sbin", "/sbin");
  }
  for (const dir of candidates) {
    const candidate = path.join(dir, command);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Get the CA trust config for the current Linux distro.
 * Falls back to Debian layout if detection fails.
 */
function getLinuxCATrustConfig(osRelease?: string): LinuxCATrustConfig {
  const distro = detectLinuxDistro(osRelease);
  return (distro ? LINUX_CA_TRUST_CONFIGS[distro] : undefined) ?? LINUX_CA_TRUST_CONFIGS.debian;
}

/** Every distinct compiled bundle path for the distro that exists on disk. */
function linuxTrustBundlePaths(config: LinuxCATrustConfig): string[] {
  return [...new Set(config.bundlePaths ?? LINUX_FALLBACK_BUNDLE_PATHS)].filter(pathExists);
}

/**
 * Serialize writers and removers of the shared distro CA source. Every state
 * directory installs its CA at the same `portless-ca.crt` path, so a removal
 * that inspected an owned anchor must not unlink a copy another profile wrote
 * in the meantime, and two writers must never interleave.
 *
 * The lock is a kernel `flock(2)` on a persistent regular file next to the
 * anchor. The kernel grants it to one open file description at a time and
 * releases it when the last descriptor for that description closes, so a
 * process that dies never leaves a stale lock: no contender ever reclaims,
 * renames, or unlinks the lock, and there is no pathname race to serialize.
 *
 * Node cannot call `flock` synchronously, so the lock file is opened exactly
 * once and that descriptor is handed to a synchronous `flock` child as fd 3.
 * `flock` locks the open file description it shares with this thread, so the
 * lock stays held after `flock` exits, and every check and the critical section
 * run against the inode that was opened, never a pathname that another process
 * could replace.
 */

function lockErrorCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

/** Report a lock failure with the caller's state directory in the message. */
function linuxAnchorLockError(certDir: string, detail: string): Error {
  return new Error(`Could not lock the Linux CA source in ${certDir}: ${detail}`);
}

function linuxAnchorLockTimeoutError(certDir: string): Error {
  return new Error(
    `Timed out waiting for another process to update the Linux CA source in ${certDir}`
  );
}

/**
 * Map a failed open of the lock path to a refusal. `O_NOFOLLOW` reports a
 * symlink as `ELOOP` and a directory as `EISDIR`, so both are refused as "not a
 * regular file", and any other failure, like `EACCES` or `ENOTDIR`, is reported
 * immediately because waiting cannot resolve it.
 */
function linuxAnchorLockOpenError(lockPath: string, certDir: string, error: unknown): Error {
  const code = lockErrorCode(error);
  if (code === "ELOOP" || code === "EISDIR") {
    return linuxAnchorLockError(certDir, `${lockPath} is not a regular file`);
  }
  return linuxAnchorLockError(certDir, trustErrorDetail(error));
}

/**
 * Open the lock file once and keep the descriptor that becomes the lock. The
 * flags never truncate the file, never follow a symlink, and never disturb a
 * lock another process holds, and the descriptor is confirmed to be a regular
 * file before it is used.
 */
function openLinuxAnchorLock(config: LinuxCATrustConfig): number {
  const lockPath = path.join(config.certDir, LINUX_ANCHOR_LOCK);
  let fd: number;
  try {
    fd = fs.openSync(
      lockPath,
      fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW,
      0o600
    );
  } catch (error: unknown) {
    throw linuxAnchorLockOpenError(lockPath, config.certDir, error);
  }
  let isRegularFile: boolean;
  try {
    isRegularFile = fs.fstatSync(fd).isFile();
  } catch (error: unknown) {
    fs.closeSync(fd);
    throw linuxAnchorLockError(config.certDir, trustErrorDetail(error));
  }
  if (!isRegularFile) {
    fs.closeSync(fd);
    throw linuxAnchorLockError(config.certDir, `${lockPath} is not a regular file`);
  }
  return fd;
}

const LINUX_ANCHOR_LOCK_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

/** Sleep the calling thread without handing the wait to another process. */
function sleepSync(ms: number): void {
  Atomics.wait(LINUX_ANCHOR_LOCK_SLEEP_BUFFER, 0, 0, ms);
}

/**
 * Take the kernel lock on `fd`, or throw. The lock is polled with non-blocking
 * `flock -n` attempts against one monotonic deadline. A blocking child would
 * outlive this process when this process is killed: it keeps the inherited
 * descriptor and stays asleep behind whoever holds the lock, with no way left
 * to stop it. Non-blocking attempts return as soon as the lock is taken, so a
 * killed waiter leaves nothing behind and the deadline lives in this thread.
 * `flock -w` is not used because BusyBox does not support it.
 */
function lockLinuxAnchor(fd: number, config: LinuxCATrustConfig): void {
  const flockPath = resolveExecutable("flock");
  if (flockPath === null) {
    throw linuxAnchorLockError(config.certDir, "flock is required to serialize CA updates");
  }
  const deadline = performance.now() + LINUX_ANCHOR_LOCK_TIMEOUT_MS;
  for (;;) {
    // The deadline is checked before every attempt, and no attempt may run
    // past it, so the lock is never taken once the wait has expired.
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw linuxAnchorLockTimeoutError(config.certDir);
    const result = spawnSync(flockPath, ["-n", "3"], {
      stdio: ["ignore", "ignore", "pipe", fd],
      timeout: Math.ceil(Math.min(LINUX_ANCHOR_LOCK_ATTEMPT_TIMEOUT_MS, remaining)),
      killSignal: "SIGKILL",
    });
    if (result.status === 0) return;
    // Real failures carry their own diagnostics, which are more useful than a
    // timeout, so they are reported before the lock is retried.
    const detail = String(result.stderr ?? "").trim();
    if (detail !== "") throw linuxAnchorLockError(config.certDir, detail);
    if (result.error !== undefined) {
      // An attempt cut short by the end of the wait is an expired wait.
      if (performance.now() >= deadline) throw linuxAnchorLockTimeoutError(config.certDir);
      throw linuxAnchorLockError(
        config.certDir,
        `flock did not finish: ${trustErrorDetail(result.error)}`
      );
    }
    // util-linux and BusyBox both report a lock another process holds with a
    // silent status 1; any other status is a real failure.
    if (result.status !== 1 || result.signal !== null) {
      throw linuxAnchorLockError(
        config.certDir,
        `flock exited with status ${String(result.status)}${result.signal === null ? "" : ` (${result.signal})`}`
      );
    }
    sleepSync(Math.max(0, Math.min(LINUX_ANCHOR_LOCK_RETRY_MS, deadline - performance.now())));
  }
}

/**
 * Run `run` while this process holds the shared anchor lock. The lock lives on
 * the descriptor opened here, so the kernel releases it when that descriptor
 * closes, including when this process crashes or is killed.
 */
function withLinuxAnchorLock<T>(config: LinuxCATrustConfig, run: () => T): T {
  const fd = openLinuxAnchorLock(config);
  try {
    lockLinuxAnchor(fd, config);
    return run();
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Verify the CA against the distro's compiled trust bundles with openssl.
 * A copied anchor alone does not prove a bundle was refreshed, and any bundle
 * that still trusts the CA keeps it trusted system-wide, so every bundle is
 * inspected instead of the first one found.
 */
function verifyLinuxTrustBundle(caCertPem: string, config: LinuxCATrustConfig): boolean {
  return linuxTrustBundlePaths(config).some((bundlePath) => {
    try {
      openssl(["verify", "-no-CApath", "-CAfile", bundlePath], { input: caCertPem });
      return true;
    } catch {
      return false;
    }
  });
}

/** Check whether the Linux system trust bundle trusts the CA. */
function isCATrustedLinux(
  caCertPem: string,
  config: LinuxCATrustConfig,
  refreshPending: boolean
): boolean {
  return !refreshPending && verifyLinuxTrustBundle(caCertPem, config);
}

function hasPortlessCACommonName(cert: crypto.X509Certificate): boolean {
  return cert.subject.split(/\r?\n/).some((line) => line.trim() === `CN=${CA_COMMON_NAME}`);
}

function isPortlessLocalCAPem(pem: string): boolean {
  try {
    return hasPortlessCACommonName(new crypto.X509Certificate(pem));
  } catch {
    return false;
  }
}

const PEM_CERTIFICATE_PATTERN =
  /-----BEGIN CERTIFICATE-----(?:(?!-----BEGIN CERTIFICATE-----)[\s\S])*?-----END CERTIFICATE-----/g;

/** Decides whether a certificate in a Linux trust store belongs to a state directory. */
type LinuxTrustOwner = (pem: string) => boolean;

/**
 * Ownership of the CA in Linux trust stores, or why it cannot be established.
 * `ownsCryptographically` drops the orphan-marker fallback so stores that keep
 * a CA outside this directory's files, like the Chrome NSS database, never
 * accept a bare portless subject as proof.
 */
type LinuxTrustOwnership =
  | { ok: true; owns: LinuxTrustOwner; ownsCryptographically: LinuxTrustOwner }
  | { ok: false; error: string };

type CAKeyInspection =
  | { state: "missing" }
  | { state: "valid"; spki: Buffer }
  | { state: "invalid"; error: string; reason: "unreadable" | "unparseable" };

function parseX509Certificate(pem: string): crypto.X509Certificate | null {
  try {
    return new crypto.X509Certificate(pem);
  } catch {
    return null;
  }
}

function publicKeySpkiBytes(publicKey: crypto.KeyObject): Buffer | null {
  try {
    const der = publicKey.export({ type: "spki", format: "der" });
    return Buffer.isBuffer(der) ? der : null;
  } catch {
    return null;
  }
}

function certificateSpkiBytes(pem: string): Buffer | null {
  try {
    return publicKeySpkiBytes(new crypto.X509Certificate(pem).publicKey);
  } catch {
    return null;
  }
}

function privateKeySpkiBytes(pem: string): Buffer | null {
  try {
    return publicKeySpkiBytes(crypto.createPublicKey(crypto.createPrivateKey(pem)));
  } catch {
    return null;
  }
}

/**
 * Inspect ca-key.pem through a trusted state directory reader so symlinks,
 * FIFOs, oversized files, and unreadable entries are refused instead of
 * followed, read, or silently treated as absent.
 */
function inspectCAKey(read: () => Buffer | null): CAKeyInspection {
  let key: Buffer | null;
  try {
    key = read();
  } catch (error: unknown) {
    return { state: "invalid", error: trustErrorDetail(error), reason: "unreadable" };
  }
  if (key === null) return { state: "missing" };
  const spki = privateKeySpkiBytes(key.toString("utf-8"));
  return spki === null
    ? {
        state: "invalid",
        error: `${CA_KEY_FILE} is not a usable private key`,
        reason: "unparseable",
      }
    : { state: "valid", spki };
}

/** Read ca-key.pem for read-only trust checks without following links. */
function inspectStateDirCAKey(stateDir: string): CAKeyInspection {
  const opened = openTrustedStateDir(stateDir, { followSymlinks: false });
  if (opened.status === "missing") return { state: "missing" };
  if (opened.status !== "ok") {
    return {
      state: "invalid",
      error: `Could not inspect ${CA_KEY_FILE}: ${opened.error}`,
      reason: "unreadable",
    };
  }
  try {
    return inspectCAKey(() => opened.handle.readFile(CA_KEY_FILE, MAX_CA_CERT_BYTES));
  } finally {
    opened.handle.close();
  }
}

/**
 * Ownership predicate for Linux trust stores. A certificate belongs to this
 * directory when it is the current ca.pem, a CA recorded in ca.history.json, or
 * a certificate whose public key matches ca-key.pem. Removal needs proof: with
 * ca-key.pem present only its public key and history identify the CA, and
 * without it the portless subject identifies this directory's orphan only when
 * history is empty, a pending refresh marker shows the directory started a
 * removal, ca.history.json has not overflowed (an overflow leaves evicted CAs
 * indistinguishable from another directory's CA), and server.pem was issued by
 * that CA. The issued certificate proves the anchor generated this directory's
 * server identity, which a pending marker alone cannot do. An empty profile
 * therefore never claims another directory's CA.
 */
function linuxTrustOwner(
  stateDir: string,
  caCertPem: string | null,
  key: CAKeyInspection,
  refreshPending: boolean,
  overflowed: boolean
): LinuxTrustOwnership {
  if (key.state === "invalid") return { ok: false, error: key.error };
  const history = inspectReplacedCAHistory(stateDir);
  if (!history.ok) return { ok: false, error: history.error };
  const fingerprints = new Set(history.entries.map((entry) => entry.sha256));
  const currentCert = caCertPem === null ? null : parseX509Certificate(caCertPem);
  if (currentCert) fingerprints.add(canonicalFingerprint(currentCert.fingerprint256));
  const keySpki = key.state === "valid" ? key.spki : null;
  const orphanSubjectAllowed =
    !overflowed &&
    caCertPem === null &&
    keySpki === null &&
    history.entries.length === 0 &&
    refreshPending;
  // A pending refresh alone cannot prove an anchor belongs to this directory:
  // another profile can install its CA at the same distro path after this one
  // loses its files. The server certificate is the remaining proof, because the
  // CA that signed it is the one this directory generated. Without that proof the
  // subject name is not enough to delete an anchor or bundle entry.
  const orphanServerCert = orphanSubjectAllowed
    ? readRegularFileBoundedNoFollow(path.join(stateDir, SERVER_CERT_FILE), MAX_CA_CERT_BYTES)
    : undefined;
  const matches = (pem: string, allowOrphanSubject: boolean): boolean => {
    let cert: crypto.X509Certificate;
    try {
      cert = new crypto.X509Certificate(pem);
    } catch {
      return false;
    }
    if (fingerprints.has(canonicalFingerprint(cert.fingerprint256))) return true;
    if (keySpki !== null) {
      const certSpki = certificateSpkiBytes(pem);
      return certSpki !== null && certSpki.equals(keySpki);
    }
    return (
      allowOrphanSubject &&
      orphanSubjectAllowed &&
      orphanServerCert !== undefined &&
      hasPortlessCACommonName(cert) &&
      isCertIssuedByPem(orphanServerCert, pem)
    );
  };
  return {
    ok: true,
    owns: (pem) => matches(pem, true),
    ownsCryptographically: (pem) => matches(pem, false),
  };
}

type LinuxTrustSourceInspection =
  | { state: "owned" }
  | { state: "absent_or_other" }
  | { state: "unknown"; error: string };

/**
 * Inspect a distro CA source without following links or blocking on special
 * files. Callers decide whether a source they cannot read stays unknown so
 * they never unlink what they could not identify.
 */
type LinuxTrustSourceRead =
  | { state: "absent" }
  | { state: "unknown"; error: string }
  | { state: "file"; pem: string };

function readLinuxTrustSource(config: LinuxCATrustConfig): LinuxTrustSourceRead {
  const dest = path.join(config.certDir, "portless-ca.crt");
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dest);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { state: "absent" };
    return { state: "unknown", error: `Could not inspect ${dest}: ${trustErrorDetail(error)}` };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { state: "unknown", error: `Refusing non-regular CA source: ${dest}` };
  }
  const installed = readRegularFileBoundedNoFollow(dest, MAX_CA_CERT_BYTES);
  if (installed === undefined) return { state: "unknown", error: `Could not read ${dest}` };
  return { state: "file", pem: installed };
}

function inspectLinuxTrustSource(
  config: LinuxCATrustConfig,
  owns: LinuxTrustOwner
): LinuxTrustSourceInspection {
  const source = readLinuxTrustSource(config);
  if (source.state === "absent") return { state: "absent_or_other" };
  if (source.state === "unknown") return source;
  return owns(source.pem) ? { state: "owned" } : { state: "absent_or_other" };
}

/** Split distro CA sources into owned ones and ones this directory cannot inspect. */
function inspectLinuxTrustSources(
  configs: readonly LinuxCATrustConfig[],
  owns: LinuxTrustOwner
): { owned: LinuxCATrustConfig[]; unknown: string[] } {
  const owned: LinuxCATrustConfig[] = [];
  const unknown: string[] = [];
  for (const config of configs) {
    const source = inspectLinuxTrustSource(config, owns);
    if (source.state === "owned") owned.push(config);
    else if (source.state === "unknown") unknown.push(source.error);
  }
  return { owned, unknown };
}

/**
 * Whether a compiled distro bundle still carries a CA this state directory
 * owns, including a rotated root recorded in ca.history.json. It runs with or
 * without ca.pem because an anchor file cannot prove the bundle dropped the CA,
 * and an unreadable bundle fails closed so a removal is never reported blind.
 */
function linuxTrustBundleHasPortlessCA(config: LinuxCATrustConfig, owns: LinuxTrustOwner): boolean {
  for (const bundlePath of linuxTrustBundlePaths(config)) {
    let bundle: string;
    try {
      bundle = fs.readFileSync(bundlePath, "utf-8");
    } catch {
      return true;
    }
    for (const match of bundle.matchAll(PEM_CERTIFICATE_PATTERN)) {
      if (owns(match[0])) return true;
    }
  }
  return false;
}

/**
 * After ca.history.json overflowed, an evicted replaced CA can no longer be
 * identified by fingerprint, and Linux sources and bundles keep no ownership
 * index. A portless-named CA they still carry that this directory cannot
 * attribute may therefore be one of its own, so cleanup fails closed instead of
 * deleting another directory's CA or reporting a removal it cannot prove.
 * Unreadable sources and bundles also fail closed. A copy another state
 * directory still names is that profile's CA, so it is not counted.
 */
function linuxUnattributedPortlessCA(
  configs: readonly LinuxCATrustConfig[],
  activeConfig: LinuxCATrustConfig,
  owns: LinuxTrustOwner,
  claimedElsewhere?: (pem: string) => boolean
): boolean {
  const unattributed: LinuxTrustOwner = (pem) =>
    !owns(pem) && isPortlessLocalCAPem(pem) && claimedElsewhere?.(pem) !== true;
  const sources = inspectLinuxTrustSources(configs, unattributed);
  if (sources.owned.length > 0 || sources.unknown.length > 0) return true;
  return linuxTrustBundleHasPortlessCA(activeConfig, unattributed);
}

/**
 * Whether a portless CA is installed in the distro sources or compiled
 * bundles. With countUnreadable, a source or bundle that cannot be inspected
 * also counts so callers fail closed instead of treating it as empty.
 */
function linuxTrustHasAnyPortlessCA(
  configs: readonly LinuxCATrustConfig[],
  activeConfig: LinuxCATrustConfig,
  countUnreadable: boolean
): boolean {
  for (const config of configs) {
    const source = readLinuxTrustSource(config);
    if (source.state === "unknown" && countUnreadable) return true;
    if (source.state === "file" && isPortlessLocalCAPem(source.pem)) return true;
  }
  for (const bundlePath of linuxTrustBundlePaths(activeConfig)) {
    let bundle: string;
    try {
      bundle = fs.readFileSync(bundlePath, "utf-8");
    } catch {
      if (countUnreadable) return true;
      continue;
    }
    for (const match of bundle.matchAll(PEM_CERTIFICATE_PATTERN)) {
      if (isPortlessLocalCAPem(match[0])) return true;
    }
  }
  return false;
}

/**
 * Pick the ca-key.pem evidence that identifies the Linux CA. A parseable
 * ca.pem already proves the certificate, so the key is not read. A missing
 * ca.pem reads the key strictly: a corrupt or symlinked key fails closed. An
 * unparsable ca.pem uses a valid key, fails closed on an unreadable key or a
 * missing key while a portless CA is installed, and only ignores unparsable key
 * text when no portless CA is installed, so leftover dummy files still clean up
 * without hiding an installed CA.
 */
function linuxTrustKey(
  caCertPem: string | null,
  inspectKey: () => CAKeyInspection,
  portlessCAInstalled: (countUnreadable: boolean) => boolean
): CAKeyInspection {
  if (caCertPem !== null && parseX509Certificate(caCertPem) !== null) return { state: "missing" };
  const key = inspectKey();
  if (caCertPem === null) return key;
  if (key.state === "valid") return key;
  if (key.state === "invalid" && key.reason === "unreadable") return key;
  if (key.state === "invalid") {
    // Unparsable key text only matters when a portless CA could still be trusted.
    return portlessCAInstalled(true) ? key : { state: "missing" };
  }
  return portlessCAInstalled(false)
    ? {
        state: "invalid",
        reason: "unreadable",
        error: `${CA_CERT_FILE} cannot be parsed and ${CA_KEY_FILE} is missing`,
      }
    : key;
}

/**
 * Evidence that a portless CA could still be trusted: distro sources, compiled
 * bundles, or the Chrome/Chromium NSS database. A corrupt ca-key.pem fails
 * closed whenever any of them shows a portless CA installed.
 */
function linuxPortlessCAInstalled(
  configs: readonly LinuxCATrustConfig[],
  activeConfig: LinuxCATrustConfig,
  nss?: LinuxNSSOptions,
  envPath?: string
): (countUnreadable: boolean) => boolean {
  return (countUnreadable) =>
    linuxTrustHasAnyPortlessCA(configs, activeConfig, countUnreadable) ||
    linuxNSSHasPortlessCA(nss, envPath);
}

/**
 * Whether a portless CA that cleanup cannot attribute may still be this
 * directory's. A recorded history that overflowed evicted fingerprints, and a
 * state directory whose ca.pem and ca-key.pem are both unusable cannot name the
 * CA it installed. A current ca.pem or ca-key.pem proves every other portless CA
 * is another directory's, and a directory with no identity files at all never
 * generated a CA, so neither ever blocks its cleanup.
 */
function linuxUnattributedCAsMayBelong(
  caCertPem: string | null,
  key: CAKeyInspection,
  hasIdentityFiles: boolean,
  overflowed: boolean
): boolean {
  if (overflowed) return true;
  if (caCertPem !== null && parseX509Certificate(caCertPem) !== null) return false;
  if (key.state === "valid") return false;
  return hasIdentityFiles;
}

/**
 * Whether a state directory still holds files that show it generated a CA.
 * Existence is enough here, so an unreadable ca.pem still counts as evidence
 * instead of looking like a never-used directory.
 */
function hasCAIdentityFiles(stateDir: string): boolean {
  return (
    identityPathExists(path.join(stateDir, CA_CERT_FILE)) ||
    identityPathExists(path.join(stateDir, CA_KEY_FILE)) ||
    identityPathExists(path.join(stateDir, SERVER_CERT_FILE)) ||
    identityPathExists(path.join(stateDir, SERVER_KEY_FILE))
  );
}

/**
 * Whether this directory may already have installed CA trust. Identity files
 * prove a CA existed; the journal and refresh marker prove that trust work
 * started even after every identity file was lost. Only a directory without any
 * of them can claim its new CA is the first it ever had.
 */
function hasPriorCATrustEvidence(stateDir: string): boolean {
  return (
    hasCAIdentityFiles(stateDir) ||
    identityPathExists(path.join(stateDir, CA_HISTORY_FILE)) ||
    identityPathExists(path.join(stateDir, CA_HISTORY_OVERFLOW_FILE)) ||
    identityPathExists(path.join(stateDir, CA_TRUST_REFRESH_PENDING))
  );
}

/**
 * Other portless state directories this machine may hold a CA for. Cleanup uses
 * them only to prove that a keychain, distro, or bundle copy belongs to another
 * profile: a copy another directory still names is never this directory's
 * ambiguous leftover, so it cannot keep cleanup failing forever. Fail-open, so
 * an unreadable peer simply claims nothing.
 *
 * A peer only claims a CA when it passes the same ownership and safe-path checks
 * a cleanup target passes, because some of these locations are shared: another
 * local user who can write a profile such as /tmp/portless could otherwise name
 * a leftover CA there and make this directory's cleanup treat its own root as
 * another profile's.
 */
function otherPortlessStateDirs(stateDir: string): string[] {
  const canonical = (dir: string): string => {
    try {
      return fs.realpathSync(dir);
    } catch {
      return path.resolve(dir);
    }
  };
  const own = canonical(stateDir);
  const candidates = [
    process.env.PORTLESS_STATE_DIR?.trim(),
    path.join(resolveUserHome(), ".portless"),
    process.platform === "win32" ? path.join(os.tmpdir(), "portless") : "/tmp/portless",
  ];
  const dirs = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate) continue;
    const candidateDir = path.resolve(candidate);
    if (!isCleanableStateDir(candidateDir)) continue;
    const resolved = canonical(candidateDir);
    if (resolved === own || !pathExists(resolved)) continue;
    dirs.add(resolved);
  }
  return [...dirs];
}

/**
 * Whether another state directory still names this CA as its own through its
 * ca.pem, ca-key.pem public key, or recorded replaced CA fingerprints. Read
 * only: cleanup never writes to or deletes from another state directory. Every
 * evidence file must also be one no other local user can rewrite, because a
 * writable file inside a cleanable directory would let another user claim this
 * directory's leftover CA and hide a trusted root from cleanup.
 */
function caNamedByOtherStateDir(stateDir: string, pem: string): boolean {
  const cert = parseX509Certificate(pem);
  if (cert === null) return false;
  const sha256 = canonicalFingerprint(cert.fingerprint256);
  const spki = certificateSpkiBytes(pem);
  for (const dir of otherPortlessStateDirs(stateDir)) {
    const history = inspectReplacedCAHistory(dir, { ownerOnly: true });
    if (history.ok && history.entries.some((entry) => entry.sha256 === sha256)) return true;
    const peerCA = readRegularFileBoundedNoFollow(path.join(dir, CA_CERT_FILE), MAX_CA_CERT_BYTES, {
      ownerOnly: true,
    });
    const peerCert = peerCA === undefined ? null : parseX509Certificate(peerCA);
    if (peerCert !== null && canonicalFingerprint(peerCert.fingerprint256) === sha256) return true;
    if (spki === null) continue;
    const peerKey = readRegularFileBoundedNoFollow(path.join(dir, CA_KEY_FILE), MAX_CA_CERT_BYTES, {
      ownerOnly: true,
    });
    const peerSpki = peerKey === undefined ? null : privateKeySpkiBytes(peerKey);
    if (peerSpki !== null && peerSpki.equals(spki)) return true;
  }
  return false;
}

/**
 * Whether Linux CA trust for this state directory is still installed: a distro
 * CA source it owns, a compiled bundle that still carries it, a Chrome/Chromium
 * NSS entry it owns, or a source or bundle that cannot be inspected. Uses the
 * same ownership and fail-closed rules as untrustCALinux so clean and sudo
 * retries never report a removal the system did not complete. A portless CA that
 * cannot be attributed counts as remaining in a source or bundle when this
 * directory still holds CA identity files, because the CA it installed may be
 * exactly that one, and in the NSS database when the replaced-CA journal
 * predates this directory's CA, because the entry may be a root installed
 * before replacements were tracked. A copy another state directory names is
 * that profile's CA and never keeps this cleanup open.
 */
function linuxTrustRemains(
  stateDir: string,
  options: LinuxCATrustRemovalOptions | undefined,
  caCertPem: string | null
): boolean {
  const configs = options?.configs ?? Object.values(LINUX_CA_TRUST_CONFIGS);
  const activeConfig = options?.activeConfig ?? getLinuxCATrustConfig(options?.osRelease);
  const nss = options?.nss;
  const overflow = inspectCAHistoryOverflowAt(stateDir);
  if (overflow.state === "invalid") return true;
  const overflowed = overflow.state === "present";
  const completeness = inspectCAHistoryCompleteness(stateDir);
  if (completeness.state === "invalid") return true;
  // Only a directory with no CA identity and no trust journal can rule out that
  // it installed a root of its own, so an unattributed portless entry in a
  // shared store may belong to another profile. A retained ca.history.json with
  // the identity files gone still names trust work this directory started.
  const legacyHistory = completeness.state === "legacy" && hasPriorCATrustEvidence(stateDir);
  const key = linuxTrustKey(
    caCertPem,
    () => inspectStateDirCAKey(stateDir),
    linuxPortlessCAInstalled(configs, activeConfig, nss, options?.envPath)
  );
  const owner = linuxTrustOwner(
    stateDir,
    caCertPem,
    key,
    isCATrustRefreshPending(stateDir),
    overflowed
  );
  if (!owner.ok) return true;
  const sources = inspectLinuxTrustSources(configs, owner.owns);
  if (sources.owned.length > 0 || sources.unknown.length > 0) return true;
  const widened = linuxUnattributedCAsMayBelong(
    caCertPem,
    key,
    hasCAIdentityFiles(stateDir),
    overflowed
  );
  // A journal that predates this directory's CA cannot name the replaced CAs it
  // installed before ca.history.json existed, so a portless CA in a distro
  // source or bundle that this directory cannot attribute may still be one of
  // its own, exactly as for an NSS entry. Only a directory that still holds CA
  // identity files can have installed one, and a copy another state directory
  // names is that profile's CA and never keeps this cleanup open.
  const legacyUnattributed = !widened && legacyHistory && hasCAIdentityFiles(stateDir);
  return (
    ((widened || legacyUnattributed) &&
      linuxUnattributedPortlessCA(configs, activeConfig, owner.owns, (pem) =>
        caNamedByOtherStateDir(stateDir, pem)
      )) ||
    linuxTrustBundleHasPortlessCA(activeConfig, owner.owns) ||
    linuxNSSRemains(
      {
        owns: owner.ownsCryptographically,
        overflowed: widened,
        // Widening already counts every non-current entry, so only the plain
        // case needs the legacy journal to keep unattributed entries remaining.
        legacyHistory: !widened && legacyHistory,
        // Without a CA, a journal, or a refresh marker this directory never
        // installed a root, so a browser database it cannot inspect must not
        // keep the cleanup open.
        localCAEvidence: hasPriorCATrustEvidence(stateDir),
      },
      nss,
      options?.envPath
    )
  );
}

const NSS_DATABASE_FILES = ["cert9.db", "cert8.db"] as const;

type NSSPathState = "present" | "absent" | "unknown";

/** Stat a path without collapsing permission errors into "absent". */
function inspectNSSPath(target: string, wantDirectory: boolean): NSSPathState {
  try {
    const stat = fs.statSync(target);
    return (wantDirectory ? stat.isDirectory() : stat.isFile()) ? "present" : "absent";
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "unknown";
  }
}

/**
 * A directory only counts as an NSS database once Chrome created its database
 * file. An empty `~/.pki/nssdb` left behind by other tools must not make trust
 * removal fail closed when certutil is missing, but an unreadable directory or
 * database file must: Chrome may still trust the CA there.
 */
function inspectNSSDatabase(dirPath: string): "initialized" | "absent" | "unknown" {
  const directory = inspectNSSPath(dirPath, true);
  if (directory !== "present") return directory === "unknown" ? "unknown" : "absent";
  let unknown = false;
  for (const name of NSS_DATABASE_FILES) {
    const state = inspectNSSPath(path.join(dirPath, name), false);
    if (state === "present") return "initialized";
    if (state === "unknown") unknown = true;
  }
  return unknown ? "unknown" : "absent";
}

type NSSDatabaseDiscovery =
  | { state: "found"; databases: string[] }
  | { state: "absent" }
  | { state: "unknown"; error: string };

function linuxNSSDatabase(): NSSDatabaseDiscovery {
  let candidates: string[];
  try {
    const home = resolveUserHome();
    const xdgDataHome = process.env.XDG_DATA_HOME?.trim();
    candidates = [
      path.join(home, ".pki", "nssdb"),
      ...(xdgDataHome ? [path.join(xdgDataHome, "pki", "nssdb")] : []),
      path.join(home, ".local", "share", "pki", "nssdb"),
    ];
  } catch (error: unknown) {
    return {
      state: "unknown",
      error: `Could not resolve the Chrome/Chromium NSS database: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  let unknown: string | undefined;
  const found: string[] = [];
  for (const candidate of candidates) {
    const inspected = inspectNSSDatabase(candidate);
    if (inspected === "initialized") {
      if (!found.includes(candidate)) found.push(candidate);
    } else if (inspected === "unknown" && unknown === undefined) {
      unknown = `Could not inspect the Chrome/Chromium NSS database (${candidate})`;
    }
  }
  // An unreadable profile may still trust the CA, so a readable fallback must
  // not hide it from cleanup.
  if (unknown !== undefined) return { state: "unknown", error: unknown };
  // Every initialized database is returned: a clean primary store must not
  // hide a portless CA in a fallback store that also exists.
  return found.length === 0 ? { state: "absent" } : { state: "found", databases: found };
}

function nssInstallHint(database?: string): string {
  const where = database ? ` in ${database}` : "";
  return `Chrome/Chromium reads NSS trust from a user database${where} and needs certutil to update it. Install libnss3-tools (Debian/Ubuntu), nss-tools (Fedora/RHEL), nss (Arch), or mozilla-nss-tools (openSUSE).`;
}

function nssNickname(caCertPem: string): string {
  const certificate = new crypto.X509Certificate(caCertPem);
  return `${CA_COMMON_NAME} ${certificate.fingerprint256.replace(/:/g, "")}`;
}

type LinuxNSSIdentity = {
  uid: number;
  gid: number;
  user?: string;
};

function parsePositiveId(value: string | undefined): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function lookupPasswdIdentity(username: string): LinuxNSSIdentity | null {
  try {
    const passwd = fs.readFileSync("/etc/passwd", "utf-8");
    for (const line of passwd.split("\n")) {
      const fields = line.split(":");
      if (fields[0] !== username) continue;
      const uid = parsePositiveId(fields[2]);
      const gid = parsePositiveId(fields[3]);
      if (uid !== null && gid !== null) {
        return { uid, gid, user: username };
      }
    }
  } catch {
    return null;
  }
  return null;
}

function resolveLinuxNSSIdentity(): LinuxNSSIdentity | null {
  const sudoUid = parsePositiveId(process.env.SUDO_UID);
  const sudoGid = parsePositiveId(process.env.SUDO_GID);
  const sudoUser = process.env.SUDO_USER;
  if (sudoUid !== null && sudoGid !== null) {
    return {
      uid: sudoUid,
      gid: sudoGid,
      ...(sudoUser && sudoUser !== "root" ? { user: sudoUser } : {}),
    };
  }
  if (sudoUser && sudoUser !== "root") {
    return lookupPasswdIdentity(sudoUser);
  }
  return null;
}

function resolveRootNSSDrop(database: string): LinuxNSSIdentity {
  const identity = resolveLinuxNSSIdentity();
  if (!identity) {
    throw new Error(
      `Refusing to access Chrome/Chromium NSS database (${database}) as root without a non-root user identity.`
    );
  }
  const stat = fs.statSync(database);
  if (stat.uid !== identity.uid) {
    throw new Error(
      `Refusing to access Chrome/Chromium NSS database (${database}) owned by UID ${stat.uid} as UID ${identity.uid}.`
    );
  }
  return identity;
}

function nssCertutil(
  database: string,
  args: string[],
  input?: string,
  certutilPath = "certutil",
  run?: LinuxNSSRunner
): string {
  if (run) return run(database, args, input, certutilPath);
  const options = { encoding: "utf-8" as const, stdio: "pipe" as const, timeout: 15_000, input };
  if (process.getuid?.() === 0) {
    const identity = resolveRootNSSDrop(database);
    const sudoArgs = identity.user
      ? ["-u", identity.user, "--", certutilPath, "-d", `sql:${database}`, ...args]
      : [
          "-u",
          `#${identity.uid}`,
          "-g",
          `#${identity.gid}`,
          "--",
          certutilPath,
          "-d",
          `sql:${database}`,
          ...args,
        ];
    return execFileSync("sudo", sudoArgs, options);
  }
  return execFileSync(certutilPath, ["-d", `sql:${database}`, ...args], options);
}

const NSS_TRUST_LINE = /^(.*?)\s+([^\s,]*,[^\s,]*,[^\s,]*)$/;

function nssTrustedNicknames(listing: string, preferredNickname: string): string[] {
  const seen = new Set<string>();
  const nicknames: string[] = [];
  for (const line of listing.split(/\r?\n/)) {
    const match = NSS_TRUST_LINE.exec(line.trim());
    if (!match || !match[2].split(",")[0].includes("C")) continue;
    const nickname = match[1].trim();
    if (!nickname || seen.has(nickname)) continue;
    seen.add(nickname);
    if (nickname === preferredNickname) {
      nicknames.unshift(nickname);
    } else {
      nicknames.push(nickname);
    }
  }
  return nicknames;
}

type NSSDetailsCert = { sha256: string; trustedSSLCA: boolean };
type NSSEntryInspection =
  | { state: "trusted" }
  | { state: "unmatched" }
  | { state: "error"; detail: string };

/** Extract the SHA-256 fingerprint and SSL Trusted CA flag from one certutil Certificate block. */
function parseNSSDetailsSection(section: string): NSSDetailsCert {
  const lines = section.split(/\r?\n/);
  let sha256 = "";
  for (let i = 0; i < lines.length; i++) {
    const fpMatch = /^\s*Fingerprint \(SHA-256\):\s*(.*)$/.exec(lines[i]);
    if (!fpMatch) continue;
    let raw = fpMatch[1];
    while (i + 1 < lines.length && /^\s+[0-9a-fA-F:]+\s*$/.test(lines[i + 1])) {
      raw += lines[++i];
    }
    sha256 = raw.replace(/[:\s]/g, "").toUpperCase();
    break;
  }
  let hasSSLFlags = false;
  let trustedSSLCA = false;
  const trustStart = lines.findIndex((line) => /^\s*Certificate Trust Flags:\s*$/.test(line));
  if (trustStart !== -1) {
    for (let j = trustStart + 1; j < lines.length; j++) {
      const flagsMatch = /^(\s*)SSL Flags:\s*$/.exec(lines[j]);
      if (!flagsMatch) continue;
      hasSSLFlags = true;
      const flagsIndent = flagsMatch[1].length;
      for (let k = j + 1; k < lines.length; k++) {
        const line = lines[k];
        if (!line.trim()) break;
        const lineIndent = /^(\s*)/.exec(line)?.[1].length ?? 0;
        if (lineIndent <= flagsIndent) break;
        if (line.trim() === "Trusted CA") {
          trustedSSLCA = true;
          break;
        }
      }
      break;
    }
  }
  if (!sha256 || !hasSSLFlags) {
    throw new Error("Incomplete certutil certificate details output");
  }
  return { sha256, trustedSSLCA };
}

/** Return whether certutil details mark the certificate with expectedSha256 as a trusted SSL CA. */
function nssDetailsHasTrustedSSLCA(details: string, expectedSha256: string): boolean {
  const sections = details.split(/^Certificate:\s*$/m).slice(1);
  if (sections.length === 0) {
    throw new Error("Unexpected certutil certificate details output");
  }
  return sections
    .map(parseNSSDetailsSection)
    .some((cert) => cert.sha256 === expectedSha256 && cert.trustedSSLCA);
}

type NSSAccess =
  | { status: "not-applicable" }
  | { status: "unavailable"; reason: string; hint: string }
  | {
      status: "ready";
      /** Database trust is installed into and inspected in. */
      database: string;
      /** Every initialized database cleanup and pruning must cover. */
      databases: string[];
      certutilPath: string;
    };

function resolveNSSAccess(envPath?: string, nss?: LinuxNSSOptions): NSSAccess {
  if (process.platform !== "linux") return { status: "not-applicable" };
  if (nss?.database === null) return { status: "not-applicable" };
  let databases: string[];
  if (nss?.database !== undefined) {
    // Test runners model the database themselves; real directories need the
    // database file Chrome writes before they are treated as installed.
    if (!nss.run) {
      const inspected = inspectNSSDatabase(nss.database);
      if (inspected === "unknown") {
        const reason = `Could not inspect the Chrome/Chromium NSS database (${nss.database})`;
        return {
          status: "unavailable",
          reason,
          hint: `${reason}, so cleanup cannot tell whether Chrome still trusts the CA. Run: sudo portless trust`,
        };
      }
      if (inspected === "absent") return { status: "not-applicable" };
    }
    databases = [nss.database];
  } else {
    const discovered = linuxNSSDatabase();
    if (discovered.state === "unknown") {
      return {
        status: "unavailable",
        reason: discovered.error,
        hint: `${discovered.error}, so cleanup cannot tell whether Chrome still trusts the CA. Run: sudo portless trust`,
      };
    }
    if (discovered.state === "absent") return { status: "not-applicable" };
    databases = discovered.databases;
  }
  const database = databases[0];
  if (!nss?.run && process.getuid?.() === 0) {
    try {
      for (const candidate of databases) resolveRootNSSDrop(candidate);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        status: "unavailable",
        reason,
        hint: `${reason} Run portless trust as your regular user.`,
      };
    }
  }
  const certutilPath =
    nss?.certutilPath === null
      ? null
      : (nss?.certutilPath ?? resolveExecutable("certutil", envPath));
  if (!certutilPath) {
    const hint = nssInstallHint(database);
    return { status: "unavailable", reason: hint, hint };
  }
  return { status: "ready", database, databases, certutilPath };
}

/** Decide the trust state of a single trusted NSS nickname for the expected CA fingerprint. */
function inspectLinuxNSSEntry(
  access: Extract<NSSAccess, { status: "ready" }>,
  nickname: string,
  expectedSha256: string,
  run: LinuxNSSOptions["run"]
): NSSEntryInspection {
  try {
    const exported = nssCertutil(
      access.database,
      ["-L", "-n", nickname, "-a"],
      undefined,
      access.certutilPath,
      run
    );
    const pems = [...exported.matchAll(PEM_CERTIFICATE_PATTERN)].map((match) => match[0]);
    if (pems.length === 0) {
      return {
        state: "error",
        detail: `No PEM certificate exported for NSS entry "${nickname}"`,
      };
    }
    if (pems.length === 1) {
      const cert = new crypto.X509Certificate(pems[0]);
      return canonicalFingerprint(cert.fingerprint256) === expectedSha256
        ? { state: "trusted" }
        : { state: "unmatched" };
    }
    let matched = false;
    let hasUnparseable = false;
    for (const pem of pems) {
      const cert = parseX509Certificate(pem);
      if (cert === null) {
        hasUnparseable = true;
        continue;
      }
      if (canonicalFingerprint(cert.fingerprint256) === expectedSha256) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      return hasUnparseable
        ? {
            state: "error",
            detail: `Could not parse PEM certificate for NSS entry "${nickname}"`,
          }
        : { state: "unmatched" };
    }
    const details = nssCertutil(
      access.database,
      ["-L", "-n", nickname],
      undefined,
      access.certutilPath,
      run
    );
    return nssDetailsHasTrustedSSLCA(details, expectedSha256)
      ? { state: "trusted" }
      : { state: "unmatched" };
  } catch (error: unknown) {
    return {
      state: "error",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Inspect whether Chrome/Chromium trusts the CA through its user NSS database. */
function inspectLinuxNSSStore(
  caCertPem: string,
  envPath?: string,
  nss?: LinuxNSSOptions
): { state: BrowserTrustStoreState; hint?: string; error?: string; entryReadError?: boolean } {
  const access = resolveNSSAccess(envPath, nss);
  if (access.status === "not-applicable") return { state: "not-applicable" };
  if (access.status === "unavailable") return { state: "unavailable", hint: access.hint };

  let listing: string;
  let expected: string;
  let preferredNickname: string;
  try {
    listing = nssCertutil(access.database, ["-L"], undefined, access.certutilPath, nss?.run);
    expected = canonicalFingerprint(new crypto.X509Certificate(caCertPem).fingerprint256);
    preferredNickname = nssNickname(caCertPem);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      state: "unavailable",
      hint: `Could not read the Chrome/Chromium NSS database: ${detail}. Run: portless trust`,
    };
  }

  let readError: string | undefined;
  for (const nickname of nssTrustedNicknames(listing, preferredNickname)) {
    const result = inspectLinuxNSSEntry(access, nickname, expected, nss?.run);
    if (result.state === "trusted") return { state: "trusted" };
    if (result.state === "error") readError ??= result.detail;
  }
  if (readError !== undefined) {
    return {
      state: "unavailable",
      hint: `Could not read the Chrome/Chromium NSS database: ${readError}. Run: portless trust`,
      error: readError,
      entryReadError: true,
    };
  }
  return { state: "untrusted", hint: "Run: portless trust" };
}

function installLinuxNSSStore(
  caCertPem: string,
  envPath?: string,
  nss?: LinuxNSSOptions
): { state: BrowserTrustStoreState; error?: string } {
  const access = resolveNSSAccess(envPath, nss);
  if (access.status === "not-applicable") return { state: "not-applicable" };
  if (access.status === "unavailable") return { state: "unavailable", error: access.reason };
  try {
    nssCertutil(
      access.database,
      ["-A", "-n", nssNickname(caCertPem), "-t", "C,,"],
      caCertPem,
      access.certutilPath,
      nss?.run
    );
  } catch (error: unknown) {
    return {
      state: "untrusted",
      error: error instanceof Error ? error.message : String(error),
    };
  }
  return inspectLinuxNSSStore(caCertPem, envPath, nss);
}

/** Nicknames portless installs: the bare CN and `<CN> <cert sha256 hex>`. */
const PORTLESS_NSS_NICKNAME = new RegExp(`^${CA_COMMON_NAME}(?: [0-9a-f]+)?$`, "i");

type LinuxNSSInstalledCert = { database: string; nickname: string; pem: string };

/** Export every portless CA installed in each user NSS database Chrome may read. */
function listLinuxNSSPortlessCerts(
  access: Extract<NSSAccess, { status: "ready" }>,
  nss?: LinuxNSSOptions
): LinuxNSSInstalledCert[] {
  const certs: LinuxNSSInstalledCert[] = [];
  for (const database of access.databases) {
    const listing = nssCertutil(database, ["-L"], undefined, access.certutilPath, nss?.run);
    for (const line of listing.split(/\r?\n/)) {
      const match = NSS_TRUST_LINE.exec(line.trim());
      const nickname = match?.[1].trim();
      if (!nickname || !PORTLESS_NSS_NICKNAME.test(nickname)) continue;
      if (certs.some((cert) => cert.database === database && cert.nickname === nickname)) continue;
      certs.push({
        database,
        nickname,
        pem: nssCertutil(
          database,
          ["-L", "-n", nickname, "-a"],
          undefined,
          access.certutilPath,
          nss?.run
        ),
      });
    }
  }
  return certs;
}

/** Name an NSS entry together with the database it was found in. */
function describeNSSEntry(cert: LinuxNSSInstalledCert): string {
  return `${cert.nickname} in ${cert.database}`;
}

/**
 * Deletion scope for the Chrome/Chromium NSS database. `owns` is always
 * cryptographic ownership (current ca.pem, ca.history.json rows, or ca-key.pem
 * SPKI) so one state directory never claims another's entry. Once
 * ca.history.json overflowed, the evicted replaced CAs can no longer be told
 * apart from a foreign portless CA, so cleanup keeps deletion cryptographic and
 * reports the store as not clean instead of widening its scope. A directory
 * whose journal predates its CA is equally unable to rule out that an entry it
 * cannot attribute is one of its own replaced roots, so `legacyHistory` keeps
 * those entries reported as remaining without deleting them.
 */
type LinuxNSSScope = {
  owns: LinuxTrustOwner;
  overflowed: boolean;
  /** ca.history.json predates this directory's CA, so unlisted entries may be its own. */
  legacyHistory?: boolean;
  /**
   * Whether this directory ever installed a CA. A database that cannot be
   * inspected keeps cleanup open only when it did, so a profile that never had
   * a CA is not blocked by a browser store it cannot read.
   */
  localCAEvidence?: boolean;
  /** Current CA fingerprint that stays installed during trust pruning. */
  keepSha256?: string | null;
  /** Message when a portless entry cleanup cannot attribute stays installed. */
  unattributedError?: string;
};

function matchesNSSFingerprint(pem: string, sha256: string | null | undefined): boolean {
  if (!sha256) return false;
  const cert = parseX509Certificate(pem);
  return cert !== null && canonicalFingerprint(cert.fingerprint256) === sha256;
}

/** Whether an NSS entry belongs to this directory and may be deleted. */
function nssEntryOwned(scope: LinuxNSSScope, pem: string): boolean {
  if (matchesNSSFingerprint(pem, scope.keepSha256)) return false;
  return scope.owns(pem);
}

/** Whether a portless entry is neither the current CA nor one this directory replaced. */
function nssEntryUnattributed(scope: LinuxNSSScope, pem: string): boolean {
  return !matchesNSSFingerprint(pem, scope.keepSha256) && !scope.owns(pem);
}

/**
 * Whether a Chrome/Chromium database that cannot be inspected keeps cleanup
 * open. A portless CA this directory may have installed stays unproven, so a
 * directory with a CA, a journal, or a refresh marker fails closed, while one
 * with none of them never installed an entry and cannot be blocked by a store
 * it cannot read.
 */
function nssUnreadableKeepsCleanupOpen(scope: LinuxNSSScope): boolean {
  return scope.overflowed || scope.legacyHistory === true || scope.localCAEvidence !== false;
}

/**
 * Whether the Chrome/Chromium NSS database still carries a portless CA this
 * state directory owns. After a history overflow an unattributed portless entry
 * may be an evicted replaced CA, and a directory whose journal predates its CA
 * cannot rule out that an unattributed entry is one of its own earlier roots, so
 * both count as remaining. Missing certutil or an unreadable database fails
 * closed when the caller cannot prove otherwise.
 */
function linuxNSSRemains(scope: LinuxNSSScope, nss?: LinuxNSSOptions, envPath?: string): boolean {
  const access = resolveNSSAccess(envPath, nss);
  if (access.status === "not-applicable") return false;
  if (access.status === "unavailable") return nssUnreadableKeepsCleanupOpen(scope);
  try {
    return listLinuxNSSPortlessCerts(access, nss).some((cert) =>
      scope.overflowed
        ? !matchesNSSFingerprint(cert.pem, scope.keepSha256)
        : nssEntryOwned(scope, cert.pem) ||
          (scope.legacyHistory === true && nssEntryUnattributed(scope, cert.pem))
    );
  } catch {
    return true;
  }
}

/** Whether any portless CA is installed in the user NSS database. */
function linuxNSSHasPortlessCA(nss?: LinuxNSSOptions, envPath?: string): boolean {
  const access = resolveNSSAccess(envPath, nss);
  if (access.status !== "ready") return false;
  try {
    return listLinuxNSSPortlessCerts(access, nss).length > 0;
  } catch {
    return false;
  }
}

/**
 * Remove the Chrome/Chromium NSS entries this state directory owns and verify
 * they are gone. An NSS database that exists but cannot be inspected keeps the
 * removal failed so clean never reports a CA removed while the browser still
 * trusts it, and a certificate another state directory installed is left alone.
 * After a history overflow, or in a directory whose journal predates its CA,
 * any portless entry left behind cannot be attributed, so the removal fails
 * closed instead of deleting it or reporting success.
 */
function removeOwnedLinuxNSSCerts(
  scope: LinuxNSSScope,
  nss?: LinuxNSSOptions,
  envPath?: string
): { removed: boolean; error?: string } {
  const access = resolveNSSAccess(envPath, nss);
  if (access.status === "not-applicable") return { removed: true };
  if (access.status === "unavailable") {
    return nssUnreadableKeepsCleanupOpen(scope)
      ? { removed: false, error: access.reason }
      : { removed: true };
  }
  try {
    const installed = listLinuxNSSPortlessCerts(access, nss);
    const owned = installed.filter((cert) => nssEntryOwned(scope, cert.pem));
    for (const cert of owned) {
      nssCertutil(
        cert.database,
        ["-D", "-n", cert.nickname],
        undefined,
        access.certutilPath,
        nss?.run
      );
    }
    const remaining = owned.length === 0 ? installed : listLinuxNSSPortlessCerts(access, nss);
    const ownedLeft = remaining.filter((cert) => nssEntryOwned(scope, cert.pem));
    if (ownedLeft.length > 0) {
      return {
        removed: false,
        error: `Portless CA entries remain in the Chrome/Chromium NSS database: ${ownedLeft
          .map(describeNSSEntry)
          .join(", ")}`,
      };
    }
    const unattributed = remaining.filter((cert) =>
      scope.overflowed
        ? !matchesNSSFingerprint(cert.pem, scope.keepSha256)
        : scope.legacyHistory === true && nssEntryUnattributed(scope, cert.pem)
    );
    if (unattributed.length === 0) return { removed: true };
    const nicknames = unattributed.map(describeNSSEntry).join(", ");
    if (scope.overflowed) {
      return {
        removed: false,
        error: scope.unattributedError
          ? `${scope.unattributedError}: ${nicknames}`
          : `${CA_HISTORY_OVERFLOW_FILE} marks the ownership evidence as incomplete, so these portless entries cannot be attributed to this state directory: ${nicknames}`,
      };
    }
    return {
      removed: false,
      error: `Portless entries this state directory cannot attribute remain in the Chrome/Chromium NSS database (${nicknames}); it has no complete replaced-CA history, so they may be CAs it installed before ${CA_HISTORY_FILE} existed. Remove an entry manually only if it is not another profile's CA: ${unattributed
        .map((cert) => `certutil -d "sql:${cert.database}" -D -n "${cert.nickname}"`)
        .join("; ")}`,
    };
  } catch (error: unknown) {
    return { removed: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function trustCALinux(
  handle: TrustedStateDir,
  caCertPem: string,
  config: LinuxCATrustConfig,
  updateCommand: string,
  runUpdate: (command: string) => void
): void {
  const wasPending = handle.hasRegularFile(CA_TRUST_REFRESH_PENDING);
  if (isCATrustedLinux(caCertPem, config, wasPending)) return;

  const dest = path.join(config.certDir, "portless-ca.crt");
  if (!fs.existsSync(config.certDir)) {
    fs.mkdirSync(config.certDir, { recursive: true });
  }
  if (!wasPending) handle.writeAtomicFile(CA_TRUST_REFRESH_PENDING, "1\n");
  try {
    // Another profile may be removing, or installing, the same distro anchor.
    // Writing under the shared lock keeps a concurrent removal from unlinking
    // this fresh copy after it verified the previous one.
    withLinuxAnchorLock(config, () => {
      fs.writeFileSync(dest, caCertPem, { mode: 0o644 });
      fs.chmodSync(dest, 0o644);
    });
  } catch (error: unknown) {
    if (!wasPending) handle.removeFile(CA_TRUST_REFRESH_PENDING);
    throw error;
  }

  runUpdate(updateCommand);
  if (!verifyLinuxTrustBundle(caCertPem, config)) {
    throw new Error(
      `After running ${updateCommand}, the compiled CA bundle does not trust the portless CA. Run: sudo portless trust`
    );
  }
  handle.removeFile(CA_TRUST_REFRESH_PENDING);
}

// ---------------------------------------------------------------------------
// Per-hostname certificate generation (SNI)
// ---------------------------------------------------------------------------

/**
 * Longest suffix appended to a sanitized host when composing a cert cache
 * filename (`-key.pem` and `-ext.cnf` are both 8 bytes). The sanitized base
 * must leave room for it under the filesystem's per-component limit.
 */
const CERT_FILENAME_SUFFIX_LEN = "-key.pem".length;

/**
 * Conservative per-component filename limit. Most POSIX filesystems cap
 * NAME_MAX at 255 bytes; the sanitized base is bounded so the longest
 * composed filename (`${base}-key.pem`) never exceeds it.
 */
const MAX_FILENAME_BASE = 255 - CERT_FILENAME_SUFFIX_LEN;

/**
 * Sanitize a hostname for use as a filename.
 * Replaces dots with underscores and removes non-alphanumeric chars (except - and _).
 *
 * Multi-segment TLDs allow hostnames up to the 253-char DNS limit, whose
 * composed cert filenames would exceed NAME_MAX and fail generation with
 * ENAMETOOLONG. When the sanitized base would overflow, its readable prefix is
 * truncated and a hash of the full hostname is appended, keeping the mapping
 * deterministic (same host -> same file, so the cache still hits) and
 * collision-resistant (distinct hosts -> distinct files).
 */
export function sanitizeHostForFilename(hostname: string): string {
  const safe = hostname.replace(/\./g, "_").replace(/[^a-z0-9_-]/gi, "");
  if (safe.length <= MAX_FILENAME_BASE) {
    return safe;
  }
  const hash = crypto.createHash("sha256").update(hostname).digest("hex").slice(0, 16);
  const prefix = safe.slice(0, MAX_FILENAME_BASE - hash.length - 1);
  return `${prefix}_${hash}`;
}

/**
 * Maximum length of the X.509 Common Name (CN) field, per RFC 5280 §4.1.2.6.
 * Modern TLS uses Subject Alternative Names (SAN) for hostname matching, so
 * truncating the CN is safe because SANs always take precedence.
 */
const MAX_CN_LENGTH = 64;

/** Maximum in-memory contexts cached for unregistered hostnames under configured TLDs. */
const MAX_EPHEMERAL_MEMORY_ENTRIES = 8;

/** Maximum burst shared by unregistered names and wildcard-only descendants. */
const DYNAMIC_CERT_BURST = 4;

/** Interval in milliseconds to refill one dynamic certificate token. */
const DYNAMIC_CERT_REFILL_MS = 15_000;

/** Bound distinct in-flight disk loads and signing jobs, including registered names. */
const MAX_PENDING_CERTIFICATES = 32;

function randomPositiveSerialHex(): string {
  const bytes = crypto.randomBytes(16);
  bytes[0] = (bytes[0] & 0x7f) | 0x01;
  return `0x${bytes.toString("hex")}`;
}

type HostCertSignResult =
  | { rotated: true }
  | { rotated: false; cert: Buffer; key: Buffer; ca: Buffer };

function readCurrentCAFingerprint(stateDir: string): string | null {
  try {
    return withTrustedStateDir(stateDir, (handle) => {
      const currentCa = handle.readFile(CA_CERT_FILE);
      return currentCa ? new crypto.X509Certificate(currentCa).fingerprint256 : null;
    });
  } catch {
    return null;
  }
}

async function signHostCertAsync(
  stateDir: string,
  hostname: string,
  includeWildcard: boolean,
  persist: boolean
): Promise<HostCertSignResult> {
  const useStdinFd = process.platform !== "win32";
  const snapshot = await withTrustedStateDirAsync(stateDir, (handle) =>
    handle.withLockAsync(CA_LOCK_DIR, () => {
      const caCert = handle.readFile(CA_CERT_FILE);
      if (caCert === null) {
        throw new Error(`Missing certificate file: ${path.join(stateDir, CA_CERT_FILE)}`);
      }
      const caKeyFd = handle.openReadFile(CA_KEY_FILE);
      if (caKeyFd === null) {
        throw new Error(`Missing certificate file: ${path.join(stateDir, CA_KEY_FILE)}`);
      }
      try {
        const caFingerprint = new crypto.X509Certificate(caCert).fingerprint256;
        if (!useStdinFd) {
          fs.closeSync(caKeyFd);
          return {
            caCert,
            caKeyFd: null as number | null,
            caFingerprint,
            caKeyPath: path.join(handle.canonical, CA_KEY_FILE),
          };
        }
        return {
          caCert,
          caKeyFd,
          caFingerprint,
          caKeyPath: path.join(handle.canonical, CA_KEY_FILE),
        };
      } catch (error) {
        try {
          fs.closeSync(caKeyFd);
        } catch {
          void 0;
        }
        throw error;
      }
    })
  );

  let cert: Buffer;
  let key: Buffer;
  let stageDir: string | null = null;
  try {
    stageDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "portless-host-cert-"));
    if (process.platform !== "win32") {
      await fs.promises.chmod(stageDir, 0o700);
    }
    const keyPath = path.join(stageDir, "leaf-key.pem");
    const certPath = path.join(stageDir, "leaf.pem");
    const csrPath = path.join(stageDir, "leaf.csr");
    const extPath = path.join(stageDir, "leaf-ext.cnf");
    const stageCaPath = path.join(stageDir, "ca.pem");

    await fs.promises.writeFile(stageCaPath, snapshot.caCert, { mode: 0o600 });
    await withPrivateFileMode(() =>
      opensslAsync(["ecparam", "-genkey", "-name", "prime256v1", "-noout", "-out", keyPath])
    );

    const cn = hostname.length > MAX_CN_LENGTH ? hostname.slice(0, MAX_CN_LENGTH) : hostname;
    await opensslAsync(["req", "-new", "-key", keyPath, "-out", csrPath, "-subj", `/CN=${cn}`]);

    const sans = [`DNS:${hostname}`];
    const parts = hostname.split(".");
    if (includeWildcard && parts.length >= 3) {
      sans.push(`DNS:*.${parts.slice(1).join(".")}`);
    }

    await fs.promises.writeFile(
      extPath,
      [
        "authorityKeyIdentifier=keyid,issuer",
        "basicConstraints=CA:FALSE",
        "keyUsage=digitalSignature,keyEncipherment",
        "extendedKeyUsage=serverAuth",
        `subjectAltName=${sans.join(",")}`,
      ].join("\n") + "\n",
      { mode: 0o600 }
    );

    try {
      await opensslAsync(
        [
          "x509",
          "-req",
          "-sha256",
          "-in",
          csrPath,
          "-CA",
          stageCaPath,
          "-CAkey",
          useStdinFd ? "/dev/stdin" : snapshot.caKeyPath,
          "-set_serial",
          randomPositiveSerialHex(),
          "-out",
          certPath,
          ...(await backdatedNotBeforeArgsAsync()),
          "-days",
          SERVER_VALIDITY_DAYS.toString(),
          "-extfile",
          extPath,
        ],
        useStdinFd && snapshot.caKeyFd !== null ? { stdinFd: snapshot.caKeyFd } : undefined
      );
    } catch (error) {
      if (!useStdinFd) {
        let currentFingerprint: string | null = null;
        try {
          currentFingerprint = await withTrustedStateDirAsync(stateDir, (handle) =>
            handle.withLockAsync(CA_LOCK_DIR, () => {
              const currentCa = handle.readFile(CA_CERT_FILE);
              return currentCa ? new crypto.X509Certificate(currentCa).fingerprint256 : null;
            })
          );
        } catch {
          currentFingerprint = null;
        }
        if (currentFingerprint !== null && currentFingerprint !== snapshot.caFingerprint) {
          return { rotated: true };
        }
      }
      throw error;
    }
    [cert, key] = await Promise.all([
      fs.promises.readFile(certPath),
      fs.promises.readFile(keyPath),
    ]);
  } finally {
    if (snapshot.caKeyFd !== null) {
      try {
        fs.closeSync(snapshot.caKeyFd);
      } catch {
        void 0;
      }
    }
    if (stageDir !== null) {
      await fs.promises.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  if (!isCertIssuedByPem(cert, snapshot.caCert)) {
    return { rotated: true };
  }

  if (persist) {
    const safeName = sanitizeHostForFilename(hostname);
    let rotated = false;
    await withTrustedStateDirAsync(stateDir, (handle) =>
      handle.withLockAsync(CA_LOCK_DIR, () => {
        const currentCa = handle.readFile(CA_CERT_FILE);
        if (!currentCa) {
          rotated = true;
          return;
        }
        let currentFingerprint: string;
        try {
          currentFingerprint = new crypto.X509Certificate(currentCa).fingerprint256;
        } catch {
          rotated = true;
          return;
        }
        if (currentFingerprint !== snapshot.caFingerprint) {
          rotated = true;
          return;
        }
        const host = handle.openSubdir(HOST_CERTS_DIR, { create: true, mode: 0o755 });
        try {
          host.writeAtomicFile(`${safeName}-key.pem`, key, 0o600);
          host.writeAtomicFile(`${safeName}.pem`, cert, 0o644);
        } finally {
          host.close();
        }
      })
    );
    if (rotated) return { rotated: true };
  } else if (readCurrentCAFingerprint(stateDir) !== snapshot.caFingerprint) {
    return { rotated: true };
  }

  return { rotated: false, cert, key, ca: snapshot.caCert };
}

/**
 * Generate a certificate for a specific hostname, signed by the local CA.
 * Certs are cached atomically inside the verified host-certs subdirectory.
 */
async function generateHostCertAsync(
  stateDir: string,
  hostname: string
): Promise<HostCertSignResult> {
  return signHostCertAsync(stateDir, hostname, true, true);
}

/** Generate an in-memory-only host certificate without persisting anything in host-certs. */
async function generateEphemeralHostCertAsync(
  stateDir: string,
  hostname: string
): Promise<HostCertSignResult> {
  return signHostCertAsync(stateDir, hostname, false, false);
}

/** Configuration for bounded per-hostname TLS certificate issuance. */
export interface CertIssuerOptions {
  stateDir: string;
  tlds?: string | readonly string[];
  getAllowedHostnames: () => readonly string[];
  allowWildcards?: boolean;
  allowEphemeralUnregistered?: boolean;
  maxMemoryEntries?: number;
  maxDiskEntries?: number;
}

/** Issues and caches per-hostname TLS certificates for admitted routes within configured TLDs. */
export class CertIssuer {
  readonly tlsOptions: {
    cert: Buffer;
    key: Buffer;
    ca?: Buffer;
    SNICallback: (
      servername: string,
      cb: (err: Error | null, ctx?: tls.SecureContext) => void
    ) => void;
  };
  readonly sniCallback: (
    servername: string,
    cb: (err: Error | null, ctx?: tls.SecureContext) => void
  ) => void;

  constructor(options: CertIssuerOptions) {
    const {
      stateDir,
      getAllowedHostnames,
      allowWildcards = false,
      allowEphemeralUnregistered = true,
    } = options;
    const tlds = options.tlds ?? ["localhost"];
    const configuredTlds = [
      ...new Set((typeof tlds === "string" ? [tlds] : tlds).map((tld) => tld.toLowerCase())),
    ];
    const maxMemoryEntries = Math.max(1, options.maxMemoryEntries ?? 128);
    const maxDiskEntries = Math.max(1, options.maxDiskEntries ?? 128);
    const { cert, key, ca } = withTrustedStateDir(stateDir, (handle) => {
      const readRequired = (name: string): Buffer => {
        const content = handle.readFile(name);
        if (content === null)
          throw new Error(`Missing certificate file: ${path.join(stateDir, name)}`);
        return content;
      };
      return {
        cert: readRequired(SERVER_CERT_FILE),
        key: readRequired(SERVER_KEY_FILE),
        ca: handle.readFile(CA_CERT_FILE) ?? undefined,
      };
    });
    const defaultCtx = tls.createSecureContext({
      cert: ca ? Buffer.concat([cert, ca]) : cert,
      key,
    });
    const cache = new Map<string, tls.SecureContext>();
    const ephemeralCache = new Map<string, tls.SecureContext>();
    const pending = new Map<string, Promise<tls.SecureContext>>();
    let dynamicTokens = DYNAMIC_CERT_BURST;
    let lastDynamicRefill = Date.now();
    let signQueue: Promise<void> = Promise.resolve();

    const enqueueSign = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = signQueue.then(fn, fn);
      signQueue = next.then(
        () => undefined,
        () => undefined
      );
      return next;
    };

    const rememberIn = (
      target: Map<string, tls.SecureContext>,
      name: string,
      ctx: tls.SecureContext,
      limit: number
    ) => {
      target.delete(name);
      target.set(name, ctx);
      while (target.size > limit) {
        const oldest = target.keys().next().value;
        if (oldest === undefined) break;
        target.delete(oldest);
      }
    };

    const takeDynamicToken = (): boolean => {
      const now = Date.now();
      const elapsed = now - lastDynamicRefill;
      if (elapsed >= DYNAMIC_CERT_REFILL_MS) {
        const refill = Math.floor(elapsed / DYNAMIC_CERT_REFILL_MS);
        dynamicTokens = Math.min(DYNAMIC_CERT_BURST, dynamicTokens + refill);
        lastDynamicRefill += refill * DYNAMIC_CERT_REFILL_MS;
      }
      if (dynamicTokens < 1) return false;
      dynamicTokens--;
      return true;
    };

    const prune = (safeName: string) => {
      try {
        withTrustedStateDir(stateDir, (handle) => {
          const host = handle.openSubdir(HOST_CERTS_DIR);
          if (!host) return;
          try {
            const protectedNames = new Set([...pending.keys()].map(sanitizeHostForFilename));
            protectedNames.add(safeName);
            const entries = host
              .listEntries()
              .filter((file) => file.endsWith(".pem") && !file.endsWith("-key.pem"))
              .map((file) => {
                try {
                  const stat = fs.lstatSync(host.entryPath(file));
                  if (!stat.isFile()) return undefined;
                  return {
                    base: file.slice(0, -4),
                    mtime: stat.mtimeMs,
                  };
                } catch {
                  return undefined;
                }
              })
              .filter((entry): entry is { base: string; mtime: number } => entry !== undefined);
            let excess = entries.length - maxDiskEntries;
            for (const entry of entries.sort((a, b) => a.mtime - b.mtime)) {
              if (excess <= 0) break;
              if (protectedNames.has(entry.base)) continue;
              try {
                host.removeFile(`${entry.base}.pem`);
                excess--;
              } catch {
                continue;
              }
              try {
                host.removeFile(`${entry.base}-key.pem`);
              } catch {
                void 0;
              }
            }
          } finally {
            host.close();
          }
        });
      } catch {
        return;
      }
    };

    const loadDiskCertAsync = async (safeName: string): Promise<tls.SecureContext | null> => {
      let hostCert: Buffer | null = null;
      let hostKey: Buffer | null = null;
      let currentCa: Buffer | null = null;
      try {
        withTrustedStateDir(stateDir, (handle) => {
          currentCa = handle.readFile(CA_CERT_FILE);
          const host = handle.openSubdir(HOST_CERTS_DIR);
          if (!host) return;
          try {
            hostCert = host.readFile(`${safeName}.pem`);
            hostKey = host.readFile(`${safeName}-key.pem`);
          } finally {
            host.close();
          }
        });
      } catch {
        return null;
      }
      if (!hostCert || !hostKey || !currentCa) return null;
      let expectedFingerprint: string;
      try {
        expectedFingerprint = new crypto.X509Certificate(currentCa).fingerprint256;
      } catch {
        return null;
      }
      if (
        !isCertValidPem(hostCert) ||
        hasTldWildcardSanPem(hostCert) ||
        !isCertIssuedByPem(hostCert, currentCa) ||
        !(await isCertSignatureStrongPemAsync(hostCert))
      ) {
        return null;
      }
      if (readCurrentCAFingerprint(stateDir) !== expectedFingerprint) {
        return null;
      }
      try {
        const ctx = tls.createSecureContext({
          cert: Buffer.concat([hostCert, currentCa]),
          key: hostKey,
        });
        try {
          withTrustedStateDir(stateDir, (handle) => {
            const host = handle.openSubdir(HOST_CERTS_DIR);
            if (!host) return;
            try {
              const now = new Date();
              if (process.platform === "win32") {
                const certPath = host.entryPath(`${safeName}.pem`);
                if (!fs.lstatSync(certPath).isSymbolicLink()) {
                  fs.utimesSync(certPath, now, now);
                }
              } else {
                const certFd = host.openReadFile(`${safeName}.pem`);
                if (certFd === null) return;
                try {
                  fs.futimesSync(certFd, now, now);
                } finally {
                  fs.closeSync(certFd);
                }
              }
            } finally {
              host.close();
            }
          });
        } catch {
          void 0;
        }
        return ctx;
      } catch {
        return null;
      }
    };

    this.sniCallback = (servername, cb) => {
      const name = servername.toLowerCase();
      let admission: "default" | "outsideTld" | "unregistered" | "wildcard" | "admitted";
      if (name === "localhost") {
        admission = "default";
      } else {
        const valid =
          name.length > 0 &&
          name.length <= 253 &&
          /^[a-z0-9.-]+$/.test(name) &&
          !name.startsWith(".") &&
          !name.endsWith(".") &&
          !name.includes("..");
        if (
          !valid ||
          !configuredTlds.some((tld) => name.endsWith(`.${tld}`) && name.length > tld.length + 1)
        ) {
          admission = "outsideTld";
        } else {
          const allowed = getAllowedHostnames().map((hostname) => hostname.toLowerCase());
          admission =
            configuredTlds.some((tld) => name === `portless.${tld}`) || allowed.includes(name)
              ? "admitted"
              : allowWildcards && allowed.some((parent) => name.endsWith(`.${parent}`))
                ? "wildcard"
                : "unregistered";
        }
      }
      switch (admission) {
        case "default":
          cb(null, defaultCtx);
          return;
        case "outsideTld":
          cb(new Error(`Refusing certificate for ${servername}: not under a configured TLD`));
          return;
        case "unregistered":
        case "wildcard":
        case "admitted":
          break;
      }
      const cached = cache.get(name);
      if (cached) {
        rememberIn(cache, name, cached, maxMemoryEntries);
        cb(null, cached);
        return;
      }
      if (admission === "unregistered") {
        const ephemeral = ephemeralCache.get(name);
        if (ephemeral) {
          rememberIn(ephemeralCache, name, ephemeral, MAX_EPHEMERAL_MEMORY_ENTRIES);
          cb(null, ephemeral);
          return;
        }
      }
      const inFlight = pending.get(name);
      if (inFlight) {
        inFlight.then(
          (ctx) => cb(null, ctx),
          (error: Error) => cb(error)
        );
        return;
      }
      // Cache hits and same-name waiters do not create new work. All other
      // requests must fit before starting disk validation or joining signQueue.
      if (pending.size >= MAX_PENDING_CERTIFICATES) {
        cb(new Error(`Refusing certificate for ${servername}: pending certificate limit exceeded`));
        return;
      }
      const safeName = sanitizeHostForFilename(name);

      const promise = (async () => {
        const diskCtx = await loadDiskCertAsync(safeName);
        if (diskCtx) {
          rememberIn(cache, name, diskCtx, maxMemoryEntries);
          return diskCtx;
        }
        if (admission === "unregistered") {
          if (!allowEphemeralUnregistered) {
            throw new Error(`Refusing certificate for ${servername}: no active route`);
          }
          if (!takeDynamicToken()) {
            throw new Error(
              `Refusing certificate for ${servername}: unregistered certificate rate limit exceeded`
            );
          }
          try {
            let issued = await enqueueSign(() => generateEphemeralHostCertAsync(stateDir, name));
            if (issued.rotated) {
              cache.clear();
              ephemeralCache.clear();
              issued = await enqueueSign(() => generateEphemeralHostCertAsync(stateDir, name));
            }
            if (issued.rotated) {
              throw new Error("CA certificate rotated during host certificate signing");
            }
            const ctx = tls.createSecureContext({
              cert: Buffer.concat([issued.cert, issued.ca]),
              key: issued.key,
            });
            rememberIn(ephemeralCache, name, ctx, MAX_EPHEMERAL_MEMORY_ENTRIES);
            return ctx;
          } catch (err: unknown) {
            const error = err instanceof Error ? err : new Error(String(err));
            console.error(
              `[portless] Failed to prepare a TLS certificate for ${name}: ${error.message}`
            );
            throw error;
          }
        }
        // A registered parent admits arbitrarily many descendant names, not a
        // finite set of routes. Share the dynamic issuance budget even in LAN
        // mode, where ephemeral unregistered certificates are disabled.
        if (admission === "wildcard" && !takeDynamicToken()) {
          throw new Error(
            `Refusing certificate for ${servername}: wildcard certificate rate limit exceeded`
          );
        }
        try {
          let issued = await enqueueSign(() => generateHostCertAsync(stateDir, name));
          if (issued.rotated) {
            cache.clear();
            ephemeralCache.clear();
            issued = await enqueueSign(() => generateHostCertAsync(stateDir, name));
          }
          if (issued.rotated) {
            throw new Error("CA certificate rotated during host certificate signing");
          }
          const ctx = tls.createSecureContext({
            cert: Buffer.concat([issued.cert, issued.ca]),
            key: issued.key,
          });
          ephemeralCache.delete(name);
          rememberIn(cache, name, ctx, maxMemoryEntries);
          prune(safeName);
          return ctx;
        } catch (err: unknown) {
          const error = err instanceof Error ? err : new Error(String(err));
          console.error(
            `[portless] Failed to prepare a TLS certificate for ${name}: ${error.message}`
          );
          throw error;
        }
      })().finally(() => {
        pending.delete(name);
      });

      pending.set(name, promise);
      promise.then(
        (ctx) => cb(null, ctx),
        (error: Error) => cb(error)
      );
    };
    this.tlsOptions = { cert, key, ...(ca ? { ca } : {}), SNICallback: this.sniCallback };
  }
}

function trustStateFromStores(stores: TrustStores): TrustInspectionState {
  if (stores.system === "unavailable" || stores.browser === "unavailable") return "unavailable";
  if (stores.browser === "untrusted") return "untrusted";
  return stores.system;
}

function trustErrorDetail(err: unknown): string {
  const stderr = (err as { stderr?: Buffer | string } | undefined)?.stderr;
  if (stderr) {
    const text = stderr.toString().trim();
    if (text) return text;
  }
  return err instanceof Error ? err.message : String(err);
}

type MacOSKeychainCert = {
  pem: string;
  sha1: string;
  sha256: string;
  keychain: string;
};

function resolveMacOSKeychains(options?: MacOSKeychainOptions): string[] {
  return [
    ...new Set([...loginKeychainPaths(options), options?.systemKeychain ?? SYSTEM_KEYCHAIN_PATH]),
  ];
}

function isMacOSNotFoundError(err: unknown): boolean {
  return /could not be found|errSecItemNotFound/i.test(trustErrorDetail(err));
}

function isTrustPermissionErrorDetail(detail: string): boolean {
  return /permission denied|eacces|eperm|authorization|not permitted/i.test(detail);
}

function macOSKeychainErrorDetail(err: unknown): string {
  const detail = trustErrorDetail(err);
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code && !detail.includes(code) ? `${detail} (${code})` : detail;
}

function canonicalFingerprint(fingerprint: string): string {
  return fingerprint.replace(/:/g, "").toUpperCase();
}

function tryReadCertificateFingerprints(certPath: string): ReplacedCAEntry | undefined {
  const pem = readRegularFileBoundedNoFollow(certPath, MAX_CA_CERT_BYTES);
  if (!pem) return undefined;
  try {
    const cert = new crypto.X509Certificate(pem);
    const sha256 = canonicalFingerprint(cert.fingerprint256);
    const sha1 = cert.fingerprint.replace(/:/g, "").toLowerCase();
    return {
      sha256,
      ...(CA_SHA1_PATTERN.test(sha1) ? { sha1 } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Normalize parsed history JSON for pruning, rejecting malformed entries with an
 * error instead of dropping them. Legacy SHA-256 string entries are accepted.
 */
function parseStrictReplacedCAHistory(parsed: unknown): ReplacedCAEntry[] | string {
  if (!Array.isArray(parsed)) return `${CA_HISTORY_FILE} is not a JSON array`;
  const bySha256 = new Map<string, ReplacedCAEntry>();
  for (const item of parsed) {
    if (typeof item === "string") {
      if (!CA_FINGERPRINT_PATTERN.test(item)) {
        return `${CA_HISTORY_FILE} contains an invalid SHA-256 fingerprint`;
      }
      if (!bySha256.has(item)) bySha256.set(item, { sha256: item });
      continue;
    }
    if (item && typeof item === "object") {
      const record = item as { sha256?: unknown; sha1?: unknown };
      if (typeof record.sha256 !== "string" || !CA_FINGERPRINT_PATTERN.test(record.sha256)) {
        return `${CA_HISTORY_FILE} contains an entry without a valid SHA-256 fingerprint`;
      }
      let sha1: string | undefined;
      if (record.sha1 !== undefined) {
        if (typeof record.sha1 !== "string" || !CA_SHA1_PATTERN.test(record.sha1.toLowerCase())) {
          return `${CA_HISTORY_FILE} contains an entry with an invalid SHA-1 fingerprint`;
        }
        sha1 = record.sha1.toLowerCase();
      }
      bySha256.set(record.sha256, { sha256: record.sha256, ...(sha1 ? { sha1 } : {}) });
      continue;
    }
    return `${CA_HISTORY_FILE} contains an invalid entry`;
  }
  return [...bySha256.values()];
}

type ReplacedCAHistoryInspection =
  | { ok: true; entries: ReplacedCAEntry[] }
  | { ok: false; error: string };

/**
 * Read replaced CA history for pruning. Absent history is empty; corrupt,
 * unreadable, or symlinked history fails closed so tracked roots are not lost.
 * A peer's history only counts as evidence when no other local user can rewrite
 * it, so `ownerOnly` reads it through the same guard as the directory checks.
 */
function inspectReplacedCAHistory(
  stateDir: string,
  options?: { ownerOnly?: boolean }
): ReplacedCAHistoryInspection {
  const historyPath = path.join(stateDir, CA_HISTORY_FILE);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(historyPath);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, entries: [] };
    return { ok: false, error: `Could not inspect ${CA_HISTORY_FILE}: ${trustErrorDetail(error)}` };
  }
  if (stat.isSymbolicLink()) return { ok: false, error: `${CA_HISTORY_FILE} is a symlink` };
  if (!stat.isFile()) return { ok: false, error: `${CA_HISTORY_FILE} is not a regular file` };
  const raw = readRegularFileBoundedNoFollow(historyPath, MAX_CA_HISTORY_BYTES, options);
  if (raw === undefined) return { ok: false, error: `Could not read ${CA_HISTORY_FILE}` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: `${CA_HISTORY_FILE} is not valid JSON` };
  }
  const entries = parseStrictReplacedCAHistory(parsed);
  if (typeof entries === "string") return { ok: false, error: entries };
  return { ok: true, entries };
}

type CAHistoryCompleteness =
  | { state: "complete" }
  | { state: "legacy" }
  | { state: "invalid"; error: string };

/**
 * Whether ca.history.json accounts for every CA this state directory replaced.
 * The marker is written when the directory first generates its CA with the
 * journal in force. A directory whose CA predates the journal never recorded
 * the rotations it performed before then, so a portless entry it cannot
 * attribute may be one of its own replaced roots instead of another profile's.
 * A marker that is not a regular file leaves that unknown and fails closed.
 */
function inspectCAHistoryCompleteness(stateDir: string): CAHistoryCompleteness {
  const markerPath = path.join(stateDir, CA_HISTORY_COMPLETE_FILE);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(markerPath);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "legacy" };
    return {
      state: "invalid",
      error: `Could not inspect ${CA_HISTORY_COMPLETE_FILE}: ${trustErrorDetail(error)}`,
    };
  }
  if (stat.isSymbolicLink()) {
    return { state: "invalid", error: `${CA_HISTORY_COMPLETE_FILE} is a symlink` };
  }
  if (!stat.isFile()) {
    return { state: "invalid", error: `${CA_HISTORY_COMPLETE_FILE} is not a regular file` };
  }
  return { state: "complete" };
}

/**
 * Durably record that ca.history.json covers every CA this directory replaces.
 * Best effort: without the marker cleanup stays fail-closed, which is safe.
 */
function markCAHistoryComplete(stateDir: string): void {
  try {
    withTrustedStateDir(stateDir, (handle) => {
      handle.writeAtomicFile(CA_HISTORY_COMPLETE_FILE, "1\n", 0o600);
    });
  } catch {
    // The marker only narrows what cleanup may ignore; losing it keeps cleanup strict.
  }
}

/** Replace the history file atomically with exclusive creation and fd-scoped permissions; an empty list removes it. */
function writeReplacedCAHistory(stateDir: string, entries: readonly ReplacedCAEntry[]): void {
  const target = path.join(stateDir, CA_HISTORY_FILE);
  if (entries.length === 0) {
    fs.rmSync(target, { force: true });
    return;
  }
  const tempPath = path.join(
    stateDir,
    `.${CA_HISTORY_FILE}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  let fd: number | undefined;
  try {
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(tempPath, flags, 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(entries, null, 2)}\n`, "utf-8");
    if (process.platform !== "win32") {
      fs.fchmodSync(fd, 0o600);
    }
    // Force the contents to disk before the rename publishes the file, then
    // flush the directory entry so a crash cannot lose the recorded row.
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fixOwnership(tempPath);
    fs.renameSync(tempPath, target);
    syncDirectoryEntry(stateDir);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
    removeTempFiles(tempPath);
  }
}

/**
 * State of the ca.history-overflow marker. A marker that is not a regular file
 * keeps cleanup closed: its meaning cannot be trusted and it must not be
 * overwritten or removed.
 */
type CAHistoryOverflowInspection =
  | { state: "absent" }
  | { state: "present" }
  | { state: "invalid"; error: string };

/** Inspect ca.history-overflow through a pinned state directory handle. */
function inspectCAHistoryOverflow(handle: TrustedStateDir): CAHistoryOverflowInspection {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(handle.entryPath(CA_HISTORY_OVERFLOW_FILE));
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "absent" };
    return {
      state: "invalid",
      error: `Could not inspect ${CA_HISTORY_OVERFLOW_FILE}: ${trustErrorDetail(error)}`,
    };
  }
  if (stat.isSymbolicLink()) {
    return { state: "invalid", error: `${CA_HISTORY_OVERFLOW_FILE} is a symlink` };
  }
  if (!stat.isFile()) {
    return { state: "invalid", error: `${CA_HISTORY_OVERFLOW_FILE} is not a regular file` };
  }
  let fd: number | null;
  try {
    fd = handle.openReadFile(CA_HISTORY_OVERFLOW_FILE);
  } catch (error: unknown) {
    return {
      state: "invalid",
      error: `Could not read ${CA_HISTORY_OVERFLOW_FILE}: ${trustErrorDetail(error)}`,
    };
  }
  if (fd === null) return { state: "absent" };
  try {
    fs.closeSync(fd);
  } catch {
    // The open succeeded; a close failure does not change the marker state.
  }
  return { state: "present" };
}

/** Inspect ca.history-overflow without an open handle. Unreadable directories fail closed. */
function inspectCAHistoryOverflowAt(stateDir: string): CAHistoryOverflowInspection {
  const opened = openTrustedStateDir(stateDir, { followSymlinks: false });
  if (opened.status === "missing") return { state: "absent" };
  if (opened.status !== "ok") {
    return {
      state: "invalid",
      error: `Could not inspect ${CA_HISTORY_OVERFLOW_FILE}: ${opened.error}`,
    };
  }
  try {
    return inspectCAHistoryOverflow(opened.handle);
  } finally {
    opened.handle.close();
  }
}

/**
 * Whether ca.history-overflow is durable evidence. A marker can be visible
 * after a rename whose directory flush failed, so presence alone does not prove
 * it would survive a crash: the state directory is flushed before the marker is
 * accepted. This also covers a retry that finds a marker an earlier attempt
 * left visible but unsynced. A failed flush leaves the marker unproven.
 */
function hasDurableCAHistoryOverflow(handle: TrustedStateDir): boolean {
  if (inspectCAHistoryOverflow(handle).state !== "present") return false;
  try {
    handle.syncDirectory();
  } catch {
    return false;
  }
  return inspectCAHistoryOverflow(handle).state === "present";
}

/** Durable ca.history-overflow check without an open handle. */
function hasDurableCAHistoryOverflowAt(stateDir: string): boolean {
  const opened = openTrustedStateDir(stateDir, { followSymlinks: false });
  if (opened.status !== "ok") return false;
  try {
    return hasDurableCAHistoryOverflow(opened.handle);
  } finally {
    opened.handle.close();
  }
}

/**
 * Record that ca.history.json evicted older replaced CAs before the truncated
 * history is published. Linux Chrome/Chromium NSS trust keeps no per-fingerprint
 * index, so cleanup widens its scope once a replaced CA is no longer recorded.
 * Returns false without touching an invalid marker, so the caller can keep every
 * fingerprint instead of losing track of trust it can no longer identify.
 */
function markCAHistoryOverflow(stateDir: string): boolean {
  const opened = openTrustedStateDir(stateDir, { followSymlinks: false });
  if (opened.status !== "ok") return false;
  const { handle } = opened;
  try {
    const existing = inspectCAHistoryOverflow(handle);
    if (existing.state === "invalid") return false;
    if (existing.state === "absent") {
      handle.writeAtomicFile(CA_HISTORY_OVERFLOW_FILE, "1\n", 0o600);
    }
    // Read the marker back only after the state directory is flushed, so a
    // rename that did not leave a durable marker is never reported as evidence
    // and a retry cannot accept a marker a failed flush left visible.
    return hasDurableCAHistoryOverflow(handle);
  } catch {
    return false;
  } finally {
    handle.close();
  }
}

/**
 * Record a replaced CA fingerprint and report whether the history or the
 * overflow marker now names it. Rotation requires a durable result before it
 * replaces ca.pem or ca-key.pem, and the recovery path uses it to prove
 * ownership before it replaces the old key. A successful write is verified by
 * reading it back, so a transient failure cannot look like a recorded
 * fingerprint.
 */
function recordReplacedCAFingerprint(stateDir: string, entry: ReplacedCAEntry): boolean {
  const sha256 = canonicalFingerprint(entry.sha256);
  if (!CA_FINGERPRINT_PATTERN.test(sha256)) return false;
  const sha1 =
    entry.sha1 && CA_SHA1_PATTERN.test(entry.sha1.toLowerCase())
      ? entry.sha1.toLowerCase()
      : undefined;
  const normalized: ReplacedCAEntry = { sha256, ...(sha1 ? { sha1 } : {}) };
  const verified = (): boolean => {
    const after = inspectReplacedCAHistory(stateDir);
    if (after.ok && after.entries.some((item) => item.sha256 === sha256)) return true;
    // The marker counts only when it is durable, so a visible marker left by a
    // failed directory flush cannot stand in for the recorded fingerprint.
    return hasDurableCAHistoryOverflowAt(stateDir);
  };
  const inspected = inspectReplacedCAHistory(stateDir);
  if (!inspected.ok) {
    // Corrupt or unreadable history still names replaced CAs this directory
    // cannot read. Overwriting it with only the new entry would drop them
    // silently, so keep the file unless ca.history-overflow can record that
    // replaced CAs went missing.
    if (!markCAHistoryOverflow(stateDir)) return false;
    try {
      writeReplacedCAHistory(stateDir, [normalized]);
    } catch {
      // The row may be visible after a rename that could not flush its
      // directory entry, so a read-back alone does not prove durability.
      return false;
    }
    return verified();
  }
  const previous = inspected.entries.filter((item) => item.sha256 !== sha256);
  const all = [...previous, normalized];
  const overflowed = all.length > MAX_REPLACED_CA_FINGERPRINTS;
  // Publish the marker first: if it cannot be written, keep every fingerprint.
  const keepAll = overflowed && !markCAHistoryOverflow(stateDir);
  const next = keepAll ? all : all.slice(-MAX_REPLACED_CA_FINGERPRINTS);
  try {
    writeReplacedCAHistory(stateDir, next);
  } catch {
    // A failed directory sync leaves the row visible but not durable, so do
    // not treat the read-back as evidence that the CA was recorded.
    return false;
  }
  return verified();
}

/** Trust-store evidence a rotation reads when ca.pem cannot name the replaced CA. */
type RotationTrustScan = {
  /** Certificate bodies found in the platform trust stores. */
  pems: string[];
  /** Portless Root entries the platform lists without a certificate body (Windows). */
  opaquePortlessCAs: string[];
  /** Stores or files that could not be inspected, so ownership cannot be decided. */
  unreadable: string[];
};

/**
 * Read the portless CA certificates the platform trust stores still hold. The
 * scan runs only when a rotation cannot parse ca.pem, so it stays off the normal
 * rotation path. Unreadable sources are reported instead of thrown so the
 * journal can decide once whether a durable uncertainty marker is required.
 */
function scanTrustedCAsForRotation(options?: ReplaceCAOptions): RotationTrustScan {
  const scan: RotationTrustScan = { pems: [], opaquePortlessCAs: [], unreadable: [] };
  if (process.platform === "darwin") {
    const listed = listMacOSKeychainCAs(options?.macos);
    scan.pems.push(...listed.certs.map((cert) => cert.pem));
    scan.unreadable.push(...listed.errors);
  }
  if (process.platform === "linux") {
    const linux = options?.linux;
    const configs = linux?.configs ?? Object.values(LINUX_CA_TRUST_CONFIGS);
    const activeConfig = linux?.activeConfig ?? getLinuxCATrustConfig(linux?.osRelease);
    for (const config of configs) {
      const source = readLinuxTrustSource(config);
      if (source.state === "file") scan.pems.push(source.pem);
      else if (source.state === "unknown") scan.unreadable.push(source.error);
    }
    for (const bundlePath of linuxTrustBundlePaths(activeConfig)) {
      let bundle: string;
      try {
        bundle = fs.readFileSync(bundlePath, "utf-8");
      } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          scan.unreadable.push(`Could not read ${bundlePath}: ${trustErrorDetail(error)}`);
        }
        continue;
      }
      for (const match of bundle.matchAll(PEM_CERTIFICATE_PATTERN)) scan.pems.push(match[0]);
    }
    const access = resolveNSSAccess(linux?.envPath, linux?.nss);
    if (access.status === "ready") {
      try {
        scan.pems.push(...listLinuxNSSPortlessCerts(access, linux?.nss).map((cert) => cert.pem));
      } catch (error: unknown) {
        scan.unreadable.push(
          `Could not list the Chrome/Chromium NSS database: ${trustErrorDetail(error)}`
        );
      }
    } else if (access.status === "unavailable") {
      // A missing certutil, a permission error, or a refused privilege drop
      // still leaves a database this rotation cannot read. Recording it as
      // unreadable makes the rotation fail closed instead of treating the store
      // as empty and later reporting cleanup complete while the old root stays
      // installed.
      scan.unreadable.push(access.reason);
    }
  }
  if (process.platform === "win32" || (process.platform === "linux" && isWSL())) {
    // The Root store listing exposes thumbprints only, so a portless root there
    // can never be tied to ca-key.pem and stays unattributable by construction.
    const winOptions =
      options?.windows ?? (process.platform === "linux" ? wslWindowsCAStoreOptions() : undefined);
    const listed = listWindowsRootCAsMatching(CA_COMMON_NAME, winOptions);
    if (listed.error !== undefined) scan.unreadable.push(listed.error);
    else scan.opaquePortlessCAs.push(...listed.certs.map((cert) => cert.sha1));
  }
  return scan;
}

/**
 * Journal the CA a rotation replaces when ca.pem cannot be parsed. The outgoing
 * ca-key.pem proves which portless CAs in the trust stores belong to this state
 * directory, so those fingerprints are recorded and untrust or clean can still
 * find and remove them. Another state directory's CA carries a different public
 * key and is left alone. When a portless CA cannot be attributed, or a store
 * cannot be inspected, ca.history-overflow is written so cleanup fails closed
 * instead of reporting success while a replaced CA stays trusted.
 */
function journalSupersededCAWithoutCert(
  stateDir: string,
  key: CAKeyInspection,
  options?: ReplaceCAOptions
): { ok: true } | { ok: false; error: string } {
  const durableFailure = (): { ok: false; error: string } => ({
    ok: false,
    error: `Could not record the replaced CA in ${CA_HISTORY_FILE} or ${CA_HISTORY_OVERFLOW_FILE}; keeping the existing ca.pem and ca-key.pem`,
  });
  let scan: RotationTrustScan;
  try {
    scan = scanTrustedCAsForRotation(options);
  } catch (error: unknown) {
    // An inspection that cannot complete takes the same fail-closed path, but
    // only once the uncertainty marker is durable.
    if (markCAHistoryOverflow(stateDir)) return { ok: true };
    return {
      ok: false,
      error: `Could not inspect the trust stores before rotation: ${trustErrorDetail(error)}; keeping the existing ca.pem and ca-key.pem`,
    };
  }
  const keySpki = key.state === "valid" ? key.spki : null;
  let unattributable = scan.unreadable.length > 0 || scan.opaquePortlessCAs.length > 0;
  let journaledEveryCA = true;
  const journaled = new Set<string>();
  for (const pem of scan.pems) {
    const cert = parseX509Certificate(pem);
    if (cert === null || !hasPortlessCACommonName(cert)) continue;
    const sha256 = canonicalFingerprint(cert.fingerprint256);
    if (journaled.has(sha256)) continue;
    const certSpki = certificateSpkiBytes(pem);
    if (keySpki !== null && certSpki !== null && certSpki.equals(keySpki)) {
      journaled.add(sha256);
      if (
        !recordReplacedCAFingerprint(stateDir, {
          sha256,
          sha1: cert.fingerprint.replace(/:/g, "").toLowerCase(),
        })
      ) {
        journaledEveryCA = false;
      }
      continue;
    }
    // With a readable ca-key.pem a different public key proves the CA belongs to
    // another state directory. Without one, no portless CA can be attributed.
    if (keySpki === null || certSpki === null) unattributable = true;
  }
  if (unattributable || !journaledEveryCA) {
    // A durable marker is enough: cleanup will then fail closed on any portless
    // CA it cannot attribute instead of reporting the replacement removed.
    if (markCAHistoryOverflow(stateDir)) return { ok: true };
    return durableFailure();
  }
  return { ok: true };
}

/** Keep only recorded macOS fingerprints that are still installed somewhere. */
function retainReplacedMacOSCAs(
  stateDir: string,
  recorded: readonly ReplacedCAEntry[],
  present: readonly MacOSKeychainCert[]
): void {
  const remaining = recorded.filter((entry) =>
    present.some((cert) => cert.sha256 === entry.sha256)
  );
  if (remaining.length === recorded.length) return;
  try {
    writeReplacedCAHistory(stateDir, remaining);
  } catch {
    // Best effort: pruning already removed what it could.
  }
}

type WindowsHistoryPruneOptions = {
  /** Keep sha256 rows whose Windows root was removed because Linux NSS still needs them. */
  preserveHistory?: boolean;
  /**
   * WSL only: keep a sha256 row while a Linux distro source or compiled bundle
   * still trusts the CA, because Windows and Linux share ca.history.json.
   */
  linuxEntryInstalled?: (entry: ReplacedCAEntry) => boolean;
};

/**
 * Whether another state directory records this Windows Root thumbprint as its
 * own, through its ca.history.json SHA-1 rows or its ca.pem. Windows lists no
 * certificate body, so ownership is compared by thumbprint only. Evidence files
 * must be ones no other local user can rewrite, so a writable file cannot make a
 * claim this directory has to honor.
 */
function windowsFingerprintClaimedByOtherStateDir(stateDir: string, fingerprint: string): boolean {
  const target = canonicalFingerprint(fingerprint);
  for (const dir of otherPortlessStateDirs(stateDir)) {
    const history = inspectReplacedCAHistory(dir, { ownerOnly: true });
    if (
      history.ok &&
      history.entries.some((entry) => entry.sha1 && canonicalFingerprint(entry.sha1) === target)
    ) {
      return true;
    }
    const peerCA = readRegularFileBoundedNoFollow(path.join(dir, CA_CERT_FILE), MAX_CA_CERT_BYTES, {
      ownerOnly: true,
    });
    if (peerCA === undefined) continue;
    const peerCert = parseX509Certificate(peerCA);
    if (peerCert !== null && canonicalFingerprint(peerCert.fingerprint) === target) return true;
  }
  return false;
}

/**
 * Whether a Windows Root entry this state directory cannot attribute may be one
 * of its own. Windows keeps no ownership index beyond ca.pem and the recorded
 * SHA-1 rows, so an entry neither names is invisible while ca.pem is missing or
 * unreadable, and a journal that predates this directory's CA does not record
 * the roots it replaced before ca.history.json existed: a rotation made by an
 * earlier version wrote no row, so an older root that a non-root prune could
 * not delete stays unrecorded. A directory without identity files and without a
 * journal never installed a root, so it never claims another profile's entry.
 */
function windowsUnattributedRootsMayBelong(
  stateDir: string,
  current: ReplacedCAEntry | undefined,
  history: readonly ReplacedCAEntry[],
  overflow: CAHistoryOverflowInspection
): boolean {
  if (overflow.state === "present") return true;
  if (!hasCAIdentityFiles(stateDir) && history.length === 0) return false;
  if (current === undefined) return true;
  const completeness = inspectCAHistoryCompleteness(stateDir);
  if (completeness.state === "invalid") return true;
  return completeness.state === "legacy";
}

/**
 * Portless-named Windows Root entries this directory cannot attribute to its
 * current CA or recorded history. After ca.history-overflow evicted
 * fingerprints, such an entry may be one of its own replaced CAs, so cleanup
 * keeps the store closed instead of deleting or ignoring it. Windows has no
 * SPKI index, so ownership is the current CA and the recorded SHA-1 rows only.
 * An entry another state directory records is that profile's CA, so it never
 * keeps this cleanup open.
 */
function windowsUnattributedRoots(
  history: readonly ReplacedCAEntry[],
  current: ReplacedCAEntry | undefined,
  options?: WindowsCAStoreOptions,
  claimedElsewhere?: (fingerprint: string) => boolean
): { ok: true; fingerprints: string[] } | { ok: false; error: string } {
  const owned = new Set<string>();
  for (const entry of history) {
    if (entry.sha1) owned.add(entry.sha1.toLowerCase());
  }
  if (current?.sha1) owned.add(current.sha1.toLowerCase());
  const listed = listWindowsRootCAsMatching(CA_COMMON_NAME, options);
  if (listed.error !== undefined) return { ok: false, error: listed.error };
  return {
    ok: true,
    fingerprints: listed.certs
      .map((cert) => cert.sha1)
      .filter((sha1) => !owned.has(sha1) && claimedElsewhere?.(sha1) !== true),
  };
}

/** Remove previously replaced CAs from the Windows user Root store (native Windows or WSL). */
function pruneStaleWindowsCAs(
  stateDir: string,
  currentCaCertPath: string | null,
  options?: WindowsCAStoreOptions,
  pruneOptions?: WindowsHistoryPruneOptions
): { removed: boolean; errors: string[] } {
  return withCALock(stateDir, () =>
    pruneStaleWindowsCAsUnlocked(stateDir, currentCaCertPath, options, pruneOptions)
  );
}

function pruneStaleWindowsCAsUnlocked(
  stateDir: string,
  currentCaCertPath: string | null,
  options?: WindowsCAStoreOptions,
  pruneOptions?: WindowsHistoryPruneOptions
): { removed: boolean; errors: string[] } {
  const history = inspectReplacedCAHistory(stateDir);
  if (!history.ok) return { removed: false, errors: [history.error] };
  const overflow = inspectCAHistoryOverflowAt(stateDir);
  if (overflow.state === "invalid") return { removed: false, errors: [overflow.error] };
  const current = currentCaCertPath ? tryReadCertificateFingerprints(currentCaCertPath) : undefined;
  const isCurrent = (entry: ReplacedCAEntry): boolean =>
    Boolean(
      current && (entry.sha256 === current.sha256 || (entry.sha1 && entry.sha1 === current.sha1))
    );
  const recorded = history.entries.filter((entry) => !isCurrent(entry));
  const withSha1 = recorded.filter((entry): entry is ReplacedCAEntry & { sha1: string } =>
    Boolean(entry.sha1)
  );

  const errors: string[] = [];
  const stillPresent = new Set<string>();
  for (const entry of withSha1) {
    const res = untrustWindowsCAByFingerprint(entry.sha1, options);
    if (!res.removed) {
      stillPresent.add(entry.sha256);
      errors.push(
        res.error ?? `Could not remove previous CA ${entry.sha1} from Windows Root store`
      );
    }
  }
  const preserveHistory = Boolean(pruneOptions?.preserveHistory);
  let changed = false;
  const remaining: ReplacedCAEntry[] = [];
  for (const entry of history.entries) {
    if (isCurrent(entry)) {
      // The current CA is never removed from the Root store, so its row stays
      // in history when the other rows are rewritten.
      remaining.push(entry);
    } else if (stillPresent.has(entry.sha256)) {
      remaining.push(entry);
    } else if (!entry.sha1) {
      // WSL shares this row with the Linux stores. Once NSS pruning succeeded
      // and no distro source or bundle still trusts the CA, the row is dead.
      if (!preserveHistory && pruneOptions?.linuxEntryInstalled?.(entry) === false) {
        changed = true;
      } else {
        remaining.push(entry);
      }
    } else if (preserveHistory || pruneOptions?.linuxEntryInstalled?.(entry)) {
      // Windows root was removed, but a Linux store still trusts the CA, so the
      // shared sha256 row must survive until every store prunes it.
      remaining.push({ sha256: entry.sha256 });
      changed = true;
    } else {
      changed = true;
    }
  }
  if (changed) {
    try {
      writeReplacedCAHistory(stateDir, remaining);
    } catch {
      // Best effort: root store pruning already succeeded for removed entries.
    }
  }
  // Windows has no ownership index of its own, so a portless root that history
  // does not name cannot be told apart from this directory's CA once ca.pem is
  // missing or unreadable, or when the journal predates the CA and never
  // recorded the roots it replaced. A leftover entry (or a store that cannot be
  // listed) then fails closed instead of reporting trust removed. A state
  // directory with no identity files and no history never generated a CA, so it
  // must not block on another profile's Root entry or an unavailable store. An
  // overflow marker widens the check unconditionally because ownership evidence
  // is already known to be incomplete.
  if (windowsUnattributedRootsMayBelong(stateDir, current, history.entries, overflow)) {
    const unattributed = windowsUnattributedRoots(
      history.entries,
      current,
      options,
      (fingerprint) => windowsFingerprintClaimedByOtherStateDir(stateDir, fingerprint)
    );
    if (!unattributed.ok) {
      errors.push(`Could not inspect the Windows Root store: ${unattributed.error}`);
    } else if (unattributed.fingerprints.length > 0) {
      errors.push(
        overflow.state === "present"
          ? `${CA_HISTORY_OVERFLOW_FILE} marks the ownership evidence as incomplete, so Windows Root entries (${unattributed.fingerprints.join(", ")}) cannot be attributed to this state directory`
          : current === undefined
            ? `Windows Root entries (${unattributed.fingerprints.join(", ")}) cannot be attributed to this state directory because ${CA_CERT_FILE} is missing or unreadable; restore it, then verify ownership before removing an entry manually, since it may belong to another profile`
            : `Windows Root entries (${unattributed.fingerprints.join(", ")}) cannot be attributed to this state directory because ${CA_HISTORY_FILE} does not record the CAs it replaced before it existed; verify ownership before removing an entry manually, since it may belong to another profile`
      );
    }
  }
  return { removed: errors.length === 0, errors };
}

/** Hint when earlier CAs could not be removed from the Chrome/Chromium NSS database. */
function linuxNSSCleanupHint(errors: readonly string[]): string {
  return `Could not remove earlier portless CAs from the Chrome/Chromium NSS database: ${errors.join("; ")}`;
}

/**
 * Whether a replaced CA still appears in a distro source or compiled bundle, so
 * its ca.history.json row must survive NSS pruning. An unreadable source or
 * bundle keeps the row because cleanup cannot prove the CA is gone.
 */
function linuxHistoryEntryInstalled(
  entry: ReplacedCAEntry,
  configs: readonly LinuxCATrustConfig[],
  activeConfig: LinuxCATrustConfig
): { installed: boolean; unknown: boolean } {
  const owns: LinuxTrustOwner = (pem) => {
    const cert = parseX509Certificate(pem);
    return cert !== null && canonicalFingerprint(cert.fingerprint256) === entry.sha256;
  };
  const sources = inspectLinuxTrustSources(configs, owns);
  if (sources.unknown.length > 0) return { installed: false, unknown: true };
  if (sources.owned.length > 0) return { installed: true, unknown: false };
  return { installed: linuxTrustBundleHasPortlessCA(activeConfig, owns), unknown: false };
}

/**
 * WSL keeps one ca.history.json for the Windows Root store and the Linux
 * stores. When Windows pruning removes a replaced root, the sha256 row must
 * survive while a distro source or compiled bundle still trusts the CA, or a
 * later cleanup reports success while Linux still trusts it. An unreadable
 * source or bundle keeps the row because cleanup cannot prove the CA is gone.
 */
function linuxHistoryEntryRetainer(
  options?: LinuxCATrustRemovalOptions
): (entry: ReplacedCAEntry) => boolean {
  const configs = options?.configs ?? Object.values(LINUX_CA_TRUST_CONFIGS);
  const activeConfig = options?.activeConfig ?? getLinuxCATrustConfig(options?.osRelease);
  return (entry) => {
    const live = linuxHistoryEntryInstalled(entry, configs, activeConfig);
    return live.installed || live.unknown;
  };
}

/**
 * Drop a sha256-only ca.history.json row once no Linux trust store still
 * carries the CA. Windows pruning rewrites a row to `{ sha256 }` when it
 * removes the replaced Windows root while Linux still trusts the CA, but no
 * other step drops that row after NSS, distro sources, and bundles let go of
 * it, so the rows accumulate across rotations until ca.history-overflow is
 * set. Rows with a SHA-1 for the Windows Root store, the current CA, rows
 * still installed anywhere, and rows whose stores cannot be read are kept.
 * The rewrite holds the CA lock because it writes ca.history.json; callers
 * that already hold it pass `locked`.
 */
function pruneLinuxOnlyReplacedCAHistory(
  stateDir: string,
  currentSha256: string | null,
  options: LinuxCATrustRemovalOptions | undefined,
  locked = false
): void {
  if (!hasPrunableLinuxHistoryRows(stateDir, currentSha256)) return;
  if (locked) {
    pruneLinuxOnlyReplacedCAHistoryLocked(stateDir, currentSha256, options);
    return;
  }
  // Locking only when a row can actually go keeps a cleanup that cannot remove
  // files in its state directory from leaving a lock behind that the elevated
  // retry would then wait on.
  try {
    withCALock(stateDir, () =>
      pruneLinuxOnlyReplacedCAHistoryLocked(stateDir, currentSha256, options)
    );
  } catch {
    // Best effort: a lock or write failure must not fail the cleanup.
  }
}

function hasPrunableLinuxHistoryRows(stateDir: string, currentSha256: string | null): boolean {
  const history = inspectReplacedCAHistory(stateDir);
  return (
    history.ok && history.entries.some((entry) => !entry.sha1 && entry.sha256 !== currentSha256)
  );
}

function pruneLinuxOnlyReplacedCAHistoryLocked(
  stateDir: string,
  currentSha256: string | null,
  options?: LinuxCATrustRemovalOptions
): void {
  const history = inspectReplacedCAHistory(stateDir);
  if (!history.ok) return;
  if (!history.entries.some((entry) => !entry.sha1 && entry.sha256 !== currentSha256)) return;
  const access = resolveNSSAccess(options?.envPath, options?.nss);
  if (access.status === "unavailable") return;
  let nssPems: string[] | null = null;
  if (access.status === "ready") {
    try {
      nssPems = listLinuxNSSPortlessCerts(access, options?.nss).map((cert) => cert.pem);
    } catch {
      return;
    }
  }
  const configs = options?.configs ?? Object.values(LINUX_CA_TRUST_CONFIGS);
  const activeConfig = options?.activeConfig ?? getLinuxCATrustConfig(options?.osRelease);
  let changed = false;
  const kept: ReplacedCAEntry[] = [];
  for (const entry of history.entries) {
    if (entry.sha1 || entry.sha256 === currentSha256) {
      kept.push(entry);
      continue;
    }
    const inNSS = nssPems?.some((pem) => matchesNSSFingerprint(pem, entry.sha256)) ?? false;
    const live = linuxHistoryEntryInstalled(entry, configs, activeConfig);
    if (inNSS || live.installed || live.unknown) {
      kept.push(entry);
      continue;
    }
    changed = true;
  }
  if (!changed) return;
  try {
    writeReplacedCAHistory(stateDir, kept);
  } catch {
    // Best effort: every store already dropped the CA.
  }
}

/**
 * Remove replaced CAs from the Chrome/Chromium NSS database during trust so a
 * rotation never leaves an entry behind in the store that has no fingerprint
 * index of its own. The current CA is kept, entries that cannot be removed or
 * still appear in a distro source or bundle stay in ca.history.json, and WSL
 * leaves the history shrink to Windows pruning because both stores share the
 * same rows. A directory whose journal predates its CA first fails closed on
 * entries the journal cannot name. Every initialized database is scanned before
 * any row or marker is dropped, but a clean scan is still not durable proof for
 * stores created later, so it never records the journal as complete.
 * An invalid marker or history fails closed without deleting.
 */
function pruneStaleLinuxNSSCAs(
  handle: TrustedStateDir,
  caCertPem: string | null,
  options?: LinuxCATrustRemovalOptions
): { removed: boolean; errors: string[] } {
  return handle.withLock(CA_LOCK_DIR, () =>
    pruneStaleLinuxNSSCAsUnlocked(handle, caCertPem, options)
  );
}

function pruneStaleLinuxNSSCAsUnlocked(
  handle: TrustedStateDir,
  caCertPem: string | null,
  options?: LinuxCATrustRemovalOptions
): { removed: boolean; errors: string[] } {
  const stateDir = handle.canonical;
  const overflow = inspectCAHistoryOverflow(handle);
  if (overflow.state === "invalid") return { removed: false, errors: [overflow.error] };
  const completeness = inspectCAHistoryCompleteness(stateDir);
  if (completeness.state === "invalid") return { removed: false, errors: [completeness.error] };
  // Only a directory with no CA identity and no trust journal never installed a
  // root of its own. The journal can outlive the identity files.
  const legacyHistory = completeness.state === "legacy" && hasPriorCATrustEvidence(stateDir);
  const history = inspectReplacedCAHistory(stateDir);
  if (!history.ok) return { removed: false, errors: [history.error] };
  const currentCert = caCertPem === null ? null : parseX509Certificate(caCertPem);
  const currentSha256 =
    currentCert === null ? null : canonicalFingerprint(currentCert.fingerprint256);
  const recorded = history.entries.filter((entry) => entry.sha256 !== currentSha256);
  const overflowed = overflow.state === "present";
  // A directory whose journal predates its CA may still carry roots the journal
  // does not name, so the empty history alone does not make its NSS store clean.
  if (recorded.length === 0 && !overflowed && !legacyHistory) return { removed: true, errors: [] };
  const access = resolveNSSAccess(options?.envPath, options?.nss);
  if (access.status === "not-applicable") {
    pruneLinuxOnlyReplacedCAHistory(stateDir, currentSha256, options, true);
    return { removed: true, errors: [] };
  }
  if (access.status === "unavailable") return { removed: false, errors: [access.reason] };
  const recordedFingerprints = new Set(recorded.map((entry) => entry.sha256));
  const ownedByHistory: LinuxTrustOwner = (pem) => {
    const cert = parseX509Certificate(pem);
    return cert !== null && recordedFingerprints.has(canonicalFingerprint(cert.fingerprint256));
  };
  const result = removeOwnedLinuxNSSCerts(
    { owns: ownedByHistory, overflowed, keepSha256: currentSha256, legacyHistory },
    options?.nss,
    options?.envPath
  );
  if (!result.removed) {
    return {
      removed: false,
      errors: [
        result.error ??
          `Previous ${CA_COMMON_NAME} entries remain in the Chrome/Chromium NSS database`,
      ],
    };
  }
  // This scan covers every database initialized for this invocation, but it is
  // not durable proof that every profile store is covered. Browser profile
  // layout and XDG_DATA_HOME can select a different store later, and a directory
  // whose journal predates its CA may have installed roots it never journaled,
  // so its history stays incomplete instead of being recorded as complete.
  //
  // Windows roots share these rows, so WSL never shrinks a SHA-1 row here, but
  // a sha256-only row must go once every Linux store dropped the CA.
  if (isWSL()) {
    pruneLinuxOnlyReplacedCAHistory(stateDir, currentSha256, options, true);
    return { removed: true, errors: [] };
  }
  const configs = options?.configs ?? Object.values(LINUX_CA_TRUST_CONFIGS);
  const activeConfig = options?.activeConfig ?? getLinuxCATrustConfig(options?.osRelease);
  // An unattributable portless CA in a bundle or source after an overflow keeps
  // ca.history-overflow: cleanup still has to fail closed for it later.
  const attributable: LinuxTrustOwner = (pem) =>
    ownedByHistory(pem) || matchesNSSFingerprint(pem, currentSha256);
  let unresolved = overflowed && linuxUnattributedPortlessCA(configs, activeConfig, attributable);
  const kept: ReplacedCAEntry[] = [];
  for (const entry of history.entries) {
    if (entry.sha256 === currentSha256) {
      kept.push(entry);
      continue;
    }
    const live = linuxHistoryEntryInstalled(entry, configs, activeConfig);
    if (live.unknown) {
      unresolved = true;
      break;
    }
    if (live.installed) kept.push(entry);
  }
  const remaining = unresolved ? history.entries : kept;
  if (remaining.length !== history.entries.length) {
    try {
      writeReplacedCAHistory(stateDir, remaining);
    } catch {
      // Best effort: every NSS entry the history tracked is already gone.
    }
  }
  if (!unresolved) {
    try {
      fs.rmSync(handle.entryPath(CA_HISTORY_OVERFLOW_FILE), { force: true });
    } catch {
      // Best effort: the widened scope is harmless once no stale entry remains.
    }
  }
  return { removed: true, errors: [] };
}

/** Run Linux NSS pruning and turn a failure into an informational hint. */
function pruneStaleLinuxNSSHint(
  handle: TrustedStateDir,
  caCertPem: string | null,
  options?: LinuxCATrustRemovalOptions
): string | undefined {
  try {
    const pruned = pruneStaleLinuxNSSCAs(handle, caCertPem, options);
    return pruned.removed ? undefined : linuxNSSCleanupHint(pruned.errors);
  } catch (err: unknown) {
    return linuxNSSCleanupHint([trustErrorDetail(err)]);
  }
}

function clearReplacedCAHistory(stateDir: string): void {
  // An invalid marker is left in place: its state is unknown, and every Linux
  // path that reads it already fails closed before reaching this cleanup.
  if (inspectCAHistoryOverflowAt(stateDir).state !== "invalid") {
    try {
      fs.rmSync(path.join(stateDir, CA_HISTORY_OVERFLOW_FILE), { force: true });
    } catch {
      // Marker may not exist; ignore.
    }
  }
  try {
    fs.rmSync(path.join(stateDir, CA_HISTORY_FILE), { force: true });
  } catch {
    // History may not exist; ignore.
  }
}

function parseMacOSKeychainCerts(output: string, keychain: string): MacOSKeychainCert[] {
  const certs: MacOSKeychainCert[] = [];
  let previousEnd = 0;
  for (const match of output.matchAll(PEM_CERTIFICATE_PATTERN)) {
    const pem = match[0];
    const metadata = output.slice(previousEnd, match.index);
    previousEnd = match.index + pem.length;
    try {
      const cert = new crypto.X509Certificate(pem);
      if (!hasPortlessCACommonName(cert)) continue;
      const sha1 =
        cert.fingerprint || metadata.match(/^\s*SHA-1 hash:\s*([\da-f]+)\s*$/im)?.[1] || "";
      const sha256 =
        cert.fingerprint256 || metadata.match(/^\s*SHA-256 hash:\s*([\da-f]+)\s*$/im)?.[1] || "";
      certs.push({
        pem,
        sha1: canonicalFingerprint(sha1),
        sha256: canonicalFingerprint(sha256),
        keychain,
      });
    } catch {
      continue;
    }
  }
  return certs;
}

function listMacOSKeychainCAs(options?: MacOSKeychainOptions): {
  certs: MacOSKeychainCert[];
  errors: string[];
} {
  const certs: MacOSKeychainCert[] = [];
  const errors: string[] = [];
  for (const keychain of resolveMacOSKeychains(options)) {
    try {
      const output = execMacOSSecurity(
        "security",
        ["find-certificate", "-a", "-c", CA_COMMON_NAME, "-Z", "-p", keychain],
        MACOS_SECURITY_TIMEOUT_MS,
        options
      );
      certs.push(...parseMacOSKeychainCerts(output, keychain));
    } catch (err: unknown) {
      if (!isMacOSNotFoundError(err)) errors.push(`${keychain}: ${macOSKeychainErrorDetail(err)}`);
    }
  }
  return { certs, errors };
}

function removeMacOSTrustSettingsForPem(
  pemPath: string,
  options?: MacOSKeychainOptions,
  errors?: string[]
): void {
  const remove = (command: string, args: string[]) => {
    try {
      execMacOSSecurity(command, args, MACOS_SECURITY_ROOT_TIMEOUT_MS, options);
    } catch (err: unknown) {
      if (!isMacOSNotFoundError(err)) errors?.push(macOSKeychainErrorDetail(err));
    }
  };
  if (isMacOSRoot(options)) {
    remove("security", ["remove-trusted-cert", "-d", pemPath]);
    const sudoUser = getMacOSSudoUser(options);
    if (sudoUser) remove("sudo", ["-u", sudoUser, "security", "remove-trusted-cert", pemPath]);
  }
  remove("security", ["remove-trusted-cert", pemPath]);
}

function removeMacOSKeychainCerts(
  certs: readonly MacOSKeychainCert[],
  options?: MacOSKeychainOptions
): string[] {
  if (certs.length === 0) return [];

  const errors: string[] = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-ca-remove-"));
  const sudoUser = getMacOSSudoUser(options);
  const fingerprints = new Set<string>();
  const failedTrustRemovals = new Set<string>();
  try {
    fs.chmodSync(dir, sudoUser ? 0o711 : 0o700);
    for (const entry of certs) {
      if (fingerprints.has(entry.sha256)) continue;
      fingerprints.add(entry.sha256);
      const pemPath = path.join(dir, `${fingerprints.size}.pem`);
      fs.writeFileSync(pemPath, `${entry.pem}\n`, { mode: 0o644 });
      fs.chmodSync(pemPath, 0o644);
      const certErrors: string[] = [];
      removeMacOSTrustSettingsForPem(pemPath, options, certErrors);
      if (certErrors.length > 0) {
        errors.push(...certErrors);
        failedTrustRemovals.add(entry.sha256);
      }
    }

    for (const entry of certs) {
      if (failedTrustRemovals.has(entry.sha256)) continue;
      try {
        execMacOSSecurity(
          "security",
          ["delete-certificate", "-Z", entry.sha1 || entry.sha256, entry.keychain],
          MACOS_SECURITY_ROOT_TIMEOUT_MS,
          options
        );
      } catch (err: unknown) {
        if (!isMacOSNotFoundError(err)) errors.push(macOSKeychainErrorDetail(err));
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return errors;
}

function pruneStaleMacOSCAs(
  stateDir: string,
  caCertPath: string | null,
  options?: MacOSKeychainOptions
): void {
  withCALock(stateDir, () => pruneStaleMacOSCAsUnlocked(stateDir, caCertPath, options));
}

/**
 * Ownership predicate for macOS keychain CAs. A keychain copy belongs to this
 * state directory when its SHA-256 matches ca.pem or ca.history.json, or when
 * its public key matches ca-key.pem. A copy this directory cannot attribute is
 * never deleted by name, because another state directory whose CA predates the
 * journal is not distinguishable from one of its own replaced roots: deleting it
 * would remove another profile's trusted root. ca-key.pem is read only when
 * ca.pem is absent or unparseable. A symlinked or unreadable key fails closed;
 * corrupt key text fails closed only while a portless CA is present in the
 * keychain, so leftover dummy files still clean up and an empty profile never
 * claims another directory's CA.
 */
function macOSKeychainOwner(
  stateDir: string,
  caCertPem: string | null,
  present: readonly MacOSKeychainCert[]
): { ok: true; owns: (cert: MacOSKeychainCert) => boolean } | { ok: false; error: string } {
  const history = inspectReplacedCAHistory(stateDir);
  if (!history.ok) return { ok: false, error: history.error };
  const fingerprints = new Set(history.entries.map((entry) => entry.sha256));
  const currentCert = caCertPem === null ? null : parseX509Certificate(caCertPem);
  if (currentCert) fingerprints.add(canonicalFingerprint(currentCert.fingerprint256));
  const key: CAKeyInspection = currentCert ? { state: "missing" } : inspectStateDirCAKey(stateDir);
  if (key.state === "invalid" && (key.reason === "unreadable" || present.length > 0)) {
    return { ok: false, error: key.error };
  }
  const keySpki = key.state === "valid" ? key.spki : null;
  return {
    ok: true,
    owns(cert: MacOSKeychainCert): boolean {
      if (fingerprints.has(cert.sha256)) return true;
      if (keySpki === null) return false;
      const certSpki = certificateSpkiBytes(cert.pem);
      return certSpki !== null && certSpki.equals(keySpki);
    },
  };
}

/**
 * After ca.history-overflow evicted fingerprints, an unrecorded replaced CA can
 * no longer be told apart from another state directory's portless CA, so a
 * portless-named keychain certificate this directory cannot attribute keeps
 * cleanup closed instead of being deleted or reported removed.
 */
function macOSUnattributedCAs(
  certs: readonly MacOSKeychainCert[],
  currentSha256: string | null | undefined,
  owner: (cert: MacOSKeychainCert) => boolean
): MacOSKeychainCert[] {
  return certs.filter((cert) => cert.sha256 !== currentSha256 && !owner(cert));
}

function macOSHistoryOverflowError(certs: readonly MacOSKeychainCert[]): Error {
  const keychains = [...new Set(certs.map((cert) => cert.keychain))];
  return new Error(
    `${CA_HISTORY_OVERFLOW_FILE} marks the ownership evidence as incomplete, so ${CA_COMMON_NAME} certificates in ${keychains.join(", ")} cannot be attributed to this state directory`
  );
}

function macOSUnattributedError(certs: readonly MacOSKeychainCert[]): Error {
  const keychains = [...new Set(certs.map((cert) => cert.keychain))];
  return new Error(
    `${CA_COMMON_NAME} certificates in ${keychains.join(", ")} cannot be attributed to this state directory, because ${CA_HISTORY_FILE} does not record the CAs it replaced before it existed`
  );
}

/**
 * Whether a keychain copy this state directory cannot attribute may be one of
 * its own. That holds after ca.history-overflow, when only identity files are
 * left to prove a CA (a missing or unparseable ca.pem without a usable
 * ca-key.pem), and for a journal that predates this directory's CA: rotations
 * made before ca.history.json existed wrote no row, so an older root that an
 * earlier non-root prune failed to remove stays unrecorded in the System
 * keychain. A directory without identity files never installed a CA, so it
 * never claims another profile's root.
 */
function macOSUnattributedCAsMayBelong(
  stateDir: string,
  currentCert: crypto.X509Certificate | null,
  caKey: CAKeyInspection,
  overflow: CAHistoryOverflowInspection
): boolean {
  if (overflow.state === "present") return true;
  if (!hasCAIdentityFiles(stateDir)) return false;
  if (currentCert === null) return caKey.state !== "valid";
  const completeness = inspectCAHistoryCompleteness(stateDir);
  if (completeness.state === "invalid") return true;
  return completeness.state === "legacy";
}

function pruneStaleMacOSCAsUnlocked(
  stateDir: string,
  caCertPath: string | null,
  options?: MacOSKeychainOptions
): void {
  const history = inspectReplacedCAHistory(stateDir);
  if (!history.ok) throw new Error(history.error);
  const overflow = inspectCAHistoryOverflowAt(stateDir);
  if (overflow.state === "invalid") throw new Error(overflow.error);
  const caCertPem = caCertPath
    ? (readRegularFileBoundedNoFollow(caCertPath, MAX_CA_CERT_BYTES) ?? null)
    : null;
  const current = caCertPath === null ? undefined : tryReadCertificateFingerprints(caCertPath);
  const currentSha256 = current?.sha256;
  const recorded = history.entries.filter((entry) => entry.sha256 !== currentSha256);
  const currentCert = caCertPem === null ? null : parseX509Certificate(caCertPem);
  const currentParseable = currentCert !== null;
  const caKey =
    currentCert === null ? inspectStateDirCAKey(stateDir) : { state: "missing" as const };
  const ambiguous = macOSUnattributedCAsMayBelong(stateDir, currentCert, caKey, overflow);
  if (recorded.length === 0 && currentParseable && overflow.state === "absent" && !ambiguous) {
    return;
  }
  const initial = listMacOSKeychainCAs(options);
  if (initial.errors.length > 0) throw new Error(initial.errors.join("; "));
  const owner = macOSKeychainOwner(stateDir, caCertPem, initial.certs);
  if (!owner.ok) throw new Error(owner.error);
  const stale = initial.certs.filter((cert) => cert.sha256 !== currentSha256 && owner.owns(cert));
  if (stale.length === 0) {
    retainReplacedMacOSCAs(stateDir, recorded, initial.certs);
    const unattributed = macOSUnattributedCAs(initial.certs, currentSha256, owner.owns).filter(
      (cert) => !caNamedByOtherStateDir(stateDir, cert.pem)
    );
    if (ambiguous && unattributed.length > 0) {
      throw overflow.state === "present"
        ? macOSHistoryOverflowError(unattributed)
        : macOSUnattributedError(unattributed);
    }
    return;
  }

  const isRoot = isMacOSRoot(options);
  const systemKeychain = options?.systemKeychain ?? SYSTEM_KEYCHAIN_PATH;
  const elevationError = (errors: readonly string[]) => {
    const detail = `Previous ${CA_COMMON_NAME} certificates remain in ${systemKeychain} and require elevated privileges to remove.`;
    return Object.assign(new Error([detail, ...errors].join("; ")), { code: "EACCES" });
  };
  const errors = removeMacOSKeychainCerts(
    isRoot ? stale : stale.filter((cert) => cert.keychain !== systemKeychain),
    options
  );

  const after = listMacOSKeychainCAs(options);
  errors.push(...after.errors);
  if (after.errors.length === 0) {
    retainReplacedMacOSCAs(stateDir, recorded, after.certs);
  }
  const remaining = after.certs.filter((cert) => cert.sha256 !== currentSha256 && owner.owns(cert));
  if (!isRoot && remaining.some((cert) => cert.keychain === systemKeychain)) {
    throw elevationError(errors);
  }
  if (errors.length > 0 || remaining.length > 0) {
    const detail =
      errors.join("; ") || `Previous ${CA_COMMON_NAME} certificates remain in the keychain.`;
    const error = new Error(detail);
    if (!isRoot && isTrustPermissionErrorDetail(detail)) {
      throw Object.assign(error, { code: "EACCES" });
    }
    throw error;
  }
  const unattributed = macOSUnattributedCAs(after.certs, currentSha256, owner.owns).filter(
    (cert) => !caNamedByOtherStateDir(stateDir, cert.pem)
  );
  if (ambiguous && unattributed.length > 0) {
    throw overflow.state === "present"
      ? macOSHistoryOverflowError(unattributed)
      : macOSUnattributedError(unattributed);
  }
}

function addCATrustedMacOS(
  stateDir: string,
  caCertPath: string,
  options?: MacOSKeychainOptions
): { cleanupHint?: string } {
  const isRoot = isMacOSRoot(options);
  const keychain = isRoot
    ? (options?.systemKeychain ?? SYSTEM_KEYCHAIN_PATH)
    : loginKeychainPaths(options)[0];
  execMacOSSecurity(
    "security",
    [
      "add-trusted-cert",
      ...(isRoot ? ["-d"] : []),
      "-r",
      "trustRoot",
      "-p",
      "ssl",
      "-k",
      keychain,
      caCertPath,
    ],
    isRoot ? MACOS_SECURITY_ROOT_TIMEOUT_MS : MACOS_SECURITY_AUTH_TIMEOUT_MS,
    options
  );
  try {
    pruneStaleMacOSCAs(stateDir, caCertPath, options);
  } catch (err: unknown) {
    return { cleanupHint: staleCACleanupHint(err) };
  }
  return {};
}

function unsupportedTrustResult(): {
  state: "unavailable";
  stores: TrustStores;
  error: string;
  hint?: string;
} {
  const { trust } = getPlatformCapabilities();
  return {
    state: "unavailable",
    stores: { system: "unavailable", browser: "not-applicable" },
    error: trust.supported ? `Unsupported platform: ${process.platform}` : trust.reason,
    ...(!trust.supported ? { hint: trust.hint } : {}),
  };
}

/**
 * Inspect the OS and browser trust stores for the portless CA.
 *
 * On Linux the system store is the compiled CA bundle, and Chrome/Chromium
 * uses a separate user NSS database.
 */
export function inspectTrust(
  stateDir: string,
  options?: {
    linux?: LinuxCATrustOptions;
    macos?: MacOSKeychainOptions;
    windows?: WindowsCAStoreOptions;
  }
): TrustInspection {
  const caCertPath = path.join(stateDir, CA_CERT_FILE);
  const missingCA = {
    state: "untrusted",
    stores: { system: "untrusted", browser: "not-applicable" },
    error: "CA certificate not found. Run portless trust to generate it.",
    hint: "Run: portless trust",
  } as const;
  const opened = openTrustedStateDir(stateDir);
  if (opened.status === "missing") return missingCA;
  if (opened.status !== "ok") {
    return {
      state: "unavailable",
      stores: { system: "unavailable", browser: "not-applicable" },
      error: `Refusing to inspect the CA in ${stateDir}: ${opened.error}`,
    };
  }
  try {
    let caCert: Buffer | null;
    try {
      caCert = opened.handle.readFile(CA_CERT_FILE);
    } catch (error) {
      return {
        state: "unavailable",
        stores: { system: "unavailable", browser: "not-applicable" },
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (caCert === null) return missingCA;
    if (process.platform === "linux") {
      return inspectTrustWithCA(
        caCertPath,
        {
          caCertPem: caCert.toString("utf-8"),
          refreshPending: opened.handle.hasRegularFile(CA_TRUST_REFRESH_PENDING),
          linux: options?.linux,
        },
        undefined,
        options?.windows
      );
    }
    return inspectTrustWithCA(caCertPath, undefined, options?.macos, options?.windows);
  } finally {
    opened.handle.close();
  }
}

function inspectTrustWithCA(
  caCertPath: string,
  linuxCA?: { caCertPem: string; refreshPending: boolean; linux?: LinuxCATrustOptions },
  macos?: MacOSKeychainOptions,
  windowsOptions?: WindowsCAStoreOptions
): TrustInspection {
  if (process.platform === "darwin") {
    const trusted = isCATrustedMacOS(caCertPath, macos);
    return {
      state: trusted ? "trusted" : "untrusted",
      stores: { system: trusted ? "trusted" : "untrusted", browser: "not-applicable" },
      ...(trusted ? {} : { hint: "Run: portless trust" }),
    };
  }

  if (linuxCA) {
    const { caCertPem, refreshPending, linux } = linuxCA;
    const config = linux?.activeConfig ?? getLinuxCATrustConfig(linux?.osRelease);
    const browser = inspectLinuxNSSStore(caCertPem, linux?.envPath, linux?.nss);

    if (!isCATrustedLinux(caCertPem, config, refreshPending)) {
      const nixos = detectLinuxDistro(linux?.osRelease) === "nixos";
      const updateTool = linux?.runUpdate
        ? config.updateCommand
        : resolveExecutable(config.updateCommand, linux?.envPath);
      if (!updateTool) {
        const hint = nixos
          ? `NixOS manages system certificates declaratively and does not provide update-ca-certificates. Add \`security.pki.certificateFiles = [ "${caCertPath}" ];\` to your NixOS configuration and rebuild, or run portless with --no-tls.`
          : `Install your distribution's CA certificates package so ${config.updateCommand} is available (or on NixOS, add "${caCertPath}" to security.pki.certificateFiles), or run portless with --no-tls.`;
        return {
          state: "unavailable",
          stores: { system: "unavailable", browser: browser.state },
          error: nixos
            ? `NixOS does not provide ${config.updateCommand} to refresh the system trust store.`
            : `Trust store update tool "${config.updateCommand}" was not found.`,
          hint,
        };
      }
      return {
        state: "untrusted",
        stores: { system: "untrusted", browser: browser.state },
        hint: "Run: portless trust",
      };
    }

    if (isWSL()) {
      let windows: ReturnType<typeof inspectWindowsCATrust>;
      try {
        windows = inspectWindowsCATrust(caCertPath, windowsOptions ?? wslWindowsCAStoreOptions());
      } catch (error: unknown) {
        windows = {
          state: "unavailable",
          error: error instanceof Error ? error.message : String(error),
        };
      }
      if (windows.state !== "trusted") {
        return {
          state: windows.state,
          stores: { system: windows.state, browser: browser.state },
          ...(windows.error ? { error: windows.error } : {}),
          hint:
            windows.state === "unavailable"
              ? "Ensure wslpath and Windows certutil.exe are available from WSL, then run: portless trust"
              : "Run: portless trust",
        };
      }
    }

    return {
      state: trustStateFromStores({ system: "trusted", browser: browser.state }),
      stores: { system: "trusted", browser: browser.state },
      ...(browser.hint ? { hint: browser.hint } : {}),
    };
  }

  if (process.platform === "win32") {
    const windows = inspectWindowsCATrust(caCertPath, windowsOptions);
    return {
      state: windows.state,
      stores: { system: windows.state, browser: "not-applicable" },
      ...(windows.error ? { error: windows.error } : {}),
      ...(windows.state === "trusted" ? {} : { hint: "Run: portless trust" }),
    };
  }

  return unsupportedTrustResult();
}

/** Informational hint when earlier CAs could not be cleaned up but the current CA is trusted. */
function staleCACleanupHint(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const detail = trustErrorDetail(err);
  if (code === "EACCES" || code === "EPERM" || isTrustPermissionErrorDetail(detail)) {
    return "Earlier portless CAs remain in the System keychain; run: sudo portless trust";
  }
  return `Could not remove earlier portless CAs: ${detail}`;
}

function trustInstallFailure(
  err: unknown,
  stores: TrustStores,
  macos?: MacOSKeychainOptions
): EnsureTrustResult {
  const detail = trustErrorDetail(err);
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const timedOut = code === "ETIMEDOUT" || detail.includes("ETIMEDOUT");
  const denied = code === "EACCES" || code === "EPERM" || isTrustPermissionErrorDetail(detail);
  const isMacOS = process.platform === "darwin";

  if (timedOut) {
    return {
      state: "unavailable",
      stores,
      error: detail,
      hint: isMacOS
        ? "The macOS security command timed out. Restart Keychain Access (or run: sudo killall securityd), then run: portless trust"
        : "The trust command timed out. Try: portless trust",
    };
  }
  const isRoot = isMacOS ? isMacOSRoot(macos) : process.getuid?.() === 0;
  if (denied && process.platform !== "win32" && !isRoot) {
    return {
      state: "needs-elevation",
      stores,
      error: detail,
      hint: "Run: sudo portless trust",
    };
  }
  return { state: "unavailable", stores, error: detail };
}

/**
 * Install the portless CA into the trust stores that need it.
 *
 * Reports `needs-elevation` when the OS refused the change for the current
 * user, so the caller can suggest running with sudo.
 */
export function ensureTrust(
  configuredStateDir: string,
  options?: {
    linux?: LinuxCATrustOptions;
    macos?: MacOSKeychainOptions;
    windows?: WindowsCAStoreOptions;
  }
): EnsureTrustResult {
  const missingCA = {
    state: "unavailable",
    stores: { system: "unavailable", browser: "not-applicable" },
    error: "CA certificate not found. Run portless trust to generate it.",
    hint: "Run: portless trust",
  } as const;
  const refuse = (reason: string): EnsureTrustResult => ({
    state: "unavailable",
    stores: { system: "untrusted", browser: "not-applicable" },
    error: `Refusing to trust the CA in ${configuredStateDir}: ${reason}`,
  });

  const opened = openTrustedStateDir(configuredStateDir);
  if (opened.status === "missing") return missingCA;
  if (opened.status !== "ok") return refuse(opened.error);

  const { handle } = opened;
  try {
    let caCertBuf: Buffer | null;
    try {
      caCertBuf = handle.readFile(CA_CERT_FILE);
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error));
    }
    if (caCertBuf === null) return missingCA;
    return ensureTrustWithCA(handle, caCertBuf.toString("utf-8"), options);
  } finally {
    handle.close();
  }
}

function ensureTrustWithCA(
  handle: TrustedStateDir,
  caCertPem: string,
  options?: {
    linux?: LinuxCATrustOptions;
    macos?: MacOSKeychainOptions;
    windows?: WindowsCAStoreOptions;
  }
): EnsureTrustResult {
  const stateDir = handle.canonical;
  const caCertPath = path.join(stateDir, CA_CERT_FILE);
  const linux = options?.linux;
  const macos = options?.macos;
  const windows = options?.windows;
  const initial = inspectTrustWithCA(
    caCertPath,
    process.platform === "linux"
      ? { caCertPem, refreshPending: handle.hasRegularFile(CA_TRUST_REFRESH_PENDING), linux }
      : undefined,
    macos,
    windows
  );
  let stores = { ...initial.stores };
  if (initial.state === "trusted") {
    if (process.platform === "win32" || (process.platform === "linux" && isWSL())) {
      // On WSL the NSS database, the Linux trust bundles, and the Windows Root
      // store share ca.history.json. NSS pruning runs first; Windows pruning
      // always removes replaced roots so an NSS failure cannot orphan Windows
      // roots, while keeping sha256 rows intact until NSS and every Linux store
      // verify the CA is gone.
      const nssHint =
        process.platform === "linux" ? pruneStaleLinuxNSSHint(handle, caCertPem, linux) : undefined;
      let winCleanupHint: string | undefined;
      try {
        const winOpts =
          windows ?? (process.platform === "linux" ? wslWindowsCAStoreOptions() : undefined);
        const pruned = pruneStaleWindowsCAs(stateDir, caCertPath, winOpts, {
          preserveHistory: nssHint !== undefined,
          ...(process.platform === "linux"
            ? { linuxEntryInstalled: linuxHistoryEntryRetainer(linux) }
            : {}),
        });
        if (!pruned.removed) {
          winCleanupHint = `Could not remove earlier portless CAs from the Windows Root store: ${pruned.errors.join("; ")}`;
        }
      } catch (err: unknown) {
        winCleanupHint = `Could not remove earlier portless CAs from the Windows Root store: ${trustErrorDetail(err)}`;
      }
      const combinedHint = [initial.hint, nssHint, winCleanupHint].filter(Boolean).join(" ");
      return {
        state: "trusted",
        stores: initial.stores,
        ...(combinedHint ? { hint: combinedHint } : {}),
      };
    }
    if (process.platform !== "darwin") {
      const nssHint =
        process.platform === "linux" ? pruneStaleLinuxNSSHint(handle, caCertPem, linux) : undefined;
      const combinedHint = [initial.hint, nssHint].filter(Boolean).join(" ");
      return {
        state: "trusted",
        stores: initial.stores,
        ...(combinedHint ? { hint: combinedHint } : {}),
      };
    }
    let cleanupHint: string | undefined;
    try {
      pruneStaleMacOSCAs(stateDir, caCertPath, macos);
    } catch (err: unknown) {
      cleanupHint = staleCACleanupHint(err);
    }
    if (isCATrustedMacOS(caCertPath, macos)) {
      return cleanupHint
        ? { state: "trusted", stores: initial.stores, hint: cleanupHint }
        : { state: "trusted", stores: initial.stores };
    }
    stores.system = "untrusted";
  }
  if (stores.system === "unavailable") {
    return {
      state: "unavailable",
      stores: initial.stores,
      ...(initial.error ? { error: initial.error } : {}),
      ...(initial.hint ? { hint: initial.hint } : {}),
    };
  }

  let hint: string | undefined;
  let installed = false;
  let deferredWSLWindowsPrune: ((preserveHistory: boolean) => string | undefined) | undefined;

  if (stores.system === "untrusted") {
    try {
      if (process.platform === "darwin") {
        const added = addCATrustedMacOS(stateDir, caCertPath, macos);
        if (!isCATrustedMacOS(caCertPath, macos)) {
          return {
            state: "unavailable",
            stores: { ...stores, system: "untrusted" },
            error:
              "The macOS security command finished but the CA is still not trusted. Run: sudo portless trust",
          };
        }
        if (added.cleanupHint) hint = added.cleanupHint;
      } else if (process.platform === "linux") {
        const config = linux?.activeConfig ?? getLinuxCATrustConfig(linux?.osRelease);
        const resolvedCommand = linux?.runUpdate
          ? null
          : resolveExecutable(config.updateCommand, linux?.envPath);
        const updateCommand = resolvedCommand ?? config.updateCommand;
        const runUpdate =
          linux?.runUpdate ??
          ((command: string) => {
            execFileSync(command, [], { stdio: "pipe", timeout: 30_000 });
          });
        trustCALinux(handle, caCertPem, config, updateCommand, runUpdate);
        if (isWSL()) {
          const windowsOptions = windows ?? wslWindowsCAStoreOptions();
          const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-wsl-ca-"));
          const stagedCert = path.join(stageDir, CA_CERT_FILE);
          try {
            fs.chmodSync(stageDir, 0o755);
            fs.writeFileSync(stagedCert, caCertPem, { mode: 0o644 });
            fs.chmodSync(stagedCert, 0o644);
            trustWindowsCA(stagedCert, windowsOptions);
            const wslWin = inspectWindowsCATrust(stagedCert, windowsOptions);
            if (wslWin.state !== "trusted") {
              throw new Error(
                wslWin.error ?? "certutil did not add the portless CA to the Windows Root store"
              );
            }
          } finally {
            fs.rmSync(stageDir, { recursive: true, force: true });
          }
          // History rows are shared with NSS and the Linux stores, so Windows
          // pruning runs after the browser step and keeps sha256 entries while
          // NSS or any distro source or bundle still trusts the CA.
          deferredWSLWindowsPrune = (preserveHistory: boolean) => {
            try {
              const pruned = pruneStaleWindowsCAs(stateDir, caCertPath, windowsOptions, {
                preserveHistory,
                linuxEntryInstalled: linuxHistoryEntryRetainer(linux),
              });
              return pruned.removed
                ? undefined
                : `Could not remove earlier portless CAs from the Windows Root store: ${pruned.errors.join("; ")}`;
            } catch (err: unknown) {
              return `Could not remove earlier portless CAs from the Windows Root store: ${trustErrorDetail(err)}`;
            }
          };
        }
      } else if (process.platform === "win32") {
        trustWindowsCA(caCertPath, windows);
        const winTrust = inspectWindowsCATrust(caCertPath, windows);
        if (winTrust.state !== "trusted") {
          throw new Error(
            winTrust.error ?? "certutil did not add the portless CA to the Windows Root store"
          );
        }
        const pruned = pruneStaleWindowsCAs(stateDir, caCertPath, windows);
        if (!pruned.removed) {
          hint = `Could not remove earlier portless CAs from the Windows Root store: ${pruned.errors.join("; ")}`;
        }
      } else {
        return unsupportedTrustResult();
      }
      stores = { ...stores, system: "trusted" };
      installed = true;
    } catch (err: unknown) {
      return trustInstallFailure(err, stores, options?.macos);
    }
  }

  let linuxNSSPrunedCleanly = true;
  const pruneLinuxNSS = (): void => {
    const nssHint = pruneStaleLinuxNSSHint(handle, caCertPem, linux);
    if (!nssHint) return;
    linuxNSSPrunedCleanly = false;
    hint = hint ? `${hint} ${nssHint}` : nssHint;
  };

  if (process.platform === "linux" && stores.system === "trusted") {
    const browser = inspectLinuxNSSStore(caCertPem, linux?.envPath, linux?.nss);
    if (
      browser.state === "untrusted" ||
      (browser.state === "unavailable" && browser.entryReadError)
    ) {
      const result = installLinuxNSSStore(caCertPem, linux?.envPath, linux?.nss);
      if (result.state === "trusted") {
        stores = { ...stores, browser: "trusted" };
        installed = true;
        pruneLinuxNSS();
      } else {
        stores = { ...stores, browser: "untrusted" };
        linuxNSSPrunedCleanly = false;
        hint = `Chrome/Chromium NSS trust update failed (${result.error ?? "certutil failed"}). Fix the NSS database error and run: portless trust`;
      }
    } else if (browser.state === "unavailable") {
      stores = { ...stores, browser: "unavailable" };
      linuxNSSPrunedCleanly = false;
      hint = browser.hint ?? nssInstallHint();
    } else {
      stores = { ...stores, browser: browser.state };
      if (browser.state === "trusted") pruneLinuxNSS();
    }
  }

  if (deferredWSLWindowsPrune) {
    const winCleanupHint = deferredWSLWindowsPrune(!linuxNSSPrunedCleanly);
    if (winCleanupHint) hint = hint ? `${hint} ${winCleanupHint}` : winCleanupHint;
  }

  return { state: installed ? "installed" : "trusted", stores, ...(hint ? { hint } : {}) };
}

/** Whether a previous CA removal still needs the distro trust cache refresh. */
export function isCATrustRefreshPending(stateDir: string): boolean {
  return hasRegularTrustRefreshPending(path.join(stateDir, CA_TRUST_REFRESH_PENDING));
}

/**
 * Check whether the current CA or a CA this state directory replaced remains in
 * a trust store. macOS keychain copies are matched against this directory's
 * history and, when ca.pem is missing or unparseable, against ca-key.pem so
 * another state directory's CA does not keep these identity files. On Linux the
 * distro CA sources, compiled bundles, and Chrome/Chromium NSS database are
 * inspected so a deleted ca.pem does not hide installed trust, failing closed
 * when they cannot be read. Uninspectable history fails closed so a failed
 * cleanup keeps its identity files.
 */
export function hasRemainingCATrust(
  stateDir: string,
  options?: {
    linux?: LinuxCATrustRemovalOptions;
    macos?: MacOSKeychainOptions;
    windows?: WindowsCAStoreOptions;
  }
): boolean {
  if (isCATrustRefreshPending(stateDir)) return true;
  const history = inspectReplacedCAHistory(stateDir);
  if (!history.ok) return true;
  const caCertPath = path.join(stateDir, CA_CERT_FILE);
  const caCertPem = fileExists(caCertPath)
    ? (readRegularFileBoundedNoFollow(caCertPath, MAX_CA_CERT_BYTES) ?? null)
    : null;
  const currentCert = caCertPem === null ? null : parseX509Certificate(caCertPem);

  // A store probe needs a readable certificate. With a missing or corrupt
  // ca.pem the ownership checks below decide instead, so a corrupt file never
  // leaves every store "unavailable" and blocks cleanup forever.
  if (currentCert !== null) {
    const { stores } = inspectTrust(stateDir, options);
    if (
      stores.system === "trusted" ||
      stores.system === "unavailable" ||
      stores.browser === "trusted" ||
      stores.browser === "unavailable"
    ) {
      return true;
    }
  }
  if (process.platform === "linux") {
    if (linuxTrustRemains(stateDir, options?.linux, caCertPem)) return true;
  }
  if (process.platform === "darwin") {
    const overflow = inspectCAHistoryOverflowAt(stateDir);
    if (overflow.state === "invalid") return true;
    const currentSha256 = currentCert
      ? canonicalFingerprint(currentCert.fingerprint256)
      : undefined;
    const tracked = new Set(history.entries.map((entry) => entry.sha256));
    if (currentSha256) tracked.add(currentSha256);
    const currentParseable = currentCert !== null;
    // Without ca.pem or a usable ca-key.pem no keychain copy can be attributed
    // to this directory, so a directory that still holds CA identity files (a
    // server.pem issued by that CA, for example) keeps cleanup closed instead
    // of deleting its evidence while the CA stays trusted. After a history
    // overflow an evicted replaced CA cannot be told apart from another
    // directory's CA either, and a journal that predates this directory's CA
    // does not name the roots it replaced before ca.history.json existed, so in
    // those cases a leftover portless CA keeps cleanup closed too. A copy
    // another state directory still names is that profile's CA.
    const caKey =
      currentCert === null ? inspectStateDirCAKey(stateDir) : { state: "missing" as const };
    const ambiguous = macOSUnattributedCAsMayBelong(stateDir, currentCert, caKey, overflow);
    if (tracked.size === 0 && currentParseable && overflow.state === "absent" && !ambiguous) {
      return false;
    }
    const { certs, errors } = listMacOSKeychainCAs(options?.macos);
    if (errors.length > 0) return true;
    if (certs.some((cert) => tracked.has(cert.sha256))) return true;
    // A missing or unparseable ca.pem leaves ca-key.pem as the only proof of
    // which keychain copy still trusts this directory's CA.
    const owner = macOSKeychainOwner(stateDir, caCertPem, certs);
    if (!owner.ok) return true;
    if (certs.some((cert) => owner.owns(cert))) return true;
    if (!ambiguous) return false;
    return macOSUnattributedCAs(certs, currentSha256, owner.owns).some(
      (cert) => !caNamedByOtherStateDir(stateDir, cert.pem)
    );
  }
  if (process.platform === "win32" || (process.platform === "linux" && isWSL())) {
    const overflow = inspectCAHistoryOverflowAt(stateDir);
    if (overflow.state === "invalid") return true;
    const winOptions = (): WindowsCAStoreOptions | undefined =>
      options?.windows ?? (process.platform === "linux" ? wslWindowsCAStoreOptions() : undefined);
    const recorded = history.entries.filter((entry) => Boolean(entry.sha1));
    if (recorded.length > 0) {
      try {
        const winOpts = winOptions();
        if (
          recorded.some(
            (entry) => inspectWindowsCAFingerprintTrust(entry.sha1!, winOpts).state !== "untrusted"
          )
        ) {
          return true;
        }
      } catch {
        return true;
      }
    }
    // Windows keeps no ownership index beyond the current ca.pem and the
    // recorded SHA-1 rows, so a portless Root entry that neither names is
    // invisible while ca.pem is missing or unreadable, and a journal that
    // predates this directory's CA never recorded the roots it replaced before
    // ca.history.json existed. Listing the store then keeps that leftover (and
    // a store that cannot be listed) reported as remaining instead of letting
    // clean exit 0 while the CA stays trusted. Without local identity files or
    // history this directory never generated a CA, so it must not claim another
    // profile's Root entry or an unavailable store. After a history overflow an
    // evicted portless root cannot be told apart from another directory's CA
    // either, and the marker widens the check unconditionally.
    const current = currentCert
      ? {
          sha256: canonicalFingerprint(currentCert.fingerprint256),
          sha1: currentCert.fingerprint.replace(/:/g, "").toLowerCase(),
        }
      : undefined;
    if (windowsUnattributedRootsMayBelong(stateDir, current, history.entries, overflow)) {
      try {
        const unattributed = windowsUnattributedRoots(
          history.entries,
          current,
          winOptions(),
          (fingerprint) => windowsFingerprintClaimedByOtherStateDir(stateDir, fingerprint)
        );
        if (!unattributed.ok || unattributed.fingerprints.length > 0) return true;
      } catch {
        return true;
      }
    }
  }
  return false;
}

/**
 * Remove CA trust that outlives a deleted ca.pem without touching another state
 * directory's CA: macOS keychain certs, Linux distro sources and bundles, and
 * Linux Chrome/Chromium NSS entries are matched by this state directory's
 * history fingerprints or by the public key in ca-key.pem, Windows roots by the
 * fingerprints recorded in history, and Linux removes the distro CA source
 * (with or without a refresh marker) so `clean` never reports the CA removed
 * while a trust store still trusts it. Call under `withCALock`.
 */
function removeCATrustWithoutCertUnlocked(
  stateDir: string,
  options?: {
    linux?: LinuxCATrustRemovalOptions;
    macos?: MacOSKeychainOptions;
    windows?: WindowsCAStoreOptions;
  }
): { removed: boolean; error?: string } {
  const history = inspectReplacedCAHistory(stateDir);
  if (!history.ok) return { removed: false, error: history.error };
  try {
    if (process.platform === "darwin") {
      return untrustCAMacOSScoped(stateDir, null, options?.macos);
    }
    const runningInWSL = isWSL();
    if (process.platform === "linux") {
      const linux = untrustCALinuxUnderLock(stateDir, options?.linux);
      if (!runningInWSL) return linux;
      const pruned = pruneStaleWindowsCAsUnlocked(
        stateDir,
        null,
        options?.windows ?? wslWindowsCAStoreOptions(),
        {
          // Linux cleanup failed, so a replaced CA may remain only in NSS:
          // keep its sha256 row for the next retry.
          preserveHistory: !linux.removed,
          linuxEntryInstalled: linuxHistoryEntryRetainer(options?.linux),
        }
      );
      const errors = [linux.error, ...pruned.errors].filter(Boolean);
      return linux.removed && pruned.removed
        ? { removed: true }
        : {
            removed: false,
            error:
              errors.join("; ") || "Could not remove the portless CA from every WSL trust store",
          };
    }
    if (process.platform === "win32") {
      const pruned = pruneStaleWindowsCAsUnlocked(stateDir, null, options?.windows);
      return pruned.removed
        ? { removed: true }
        : {
            removed: false,
            error:
              pruned.errors.join("; ") ||
              "Could not remove the portless CA from Windows Root store",
          };
    }
    return { removed: true };
  } catch (err: unknown) {
    return { removed: false, error: trustErrorDetail(err) };
  }
}

/** Remove the portless CA from the trust stores, including any previously rotated roots. */
export function untrustCA(
  stateDir: string,
  options?: {
    linux?: LinuxCATrustRemovalOptions;
    macos?: MacOSKeychainOptions;
    windows?: WindowsCAStoreOptions;
  }
): { removed: boolean; error?: string } {
  let canonicalStateDir = stateDir;
  try {
    canonicalStateDir = fs.realpathSync(stateDir);
  } catch {
    canonicalStateDir = stateDir;
  }
  const caCertPath = path.join(stateDir, CA_CERT_FILE);
  const runningInWSL = isWSL();
  if (!fileExists(caCertPath)) {
    const runMissingCertRemoval = (): { removed: boolean; error?: string } => {
      const result = removeCATrustWithoutCertUnlocked(canonicalStateDir, options);
      if (!result.removed) return result;
      clearTrustMarker(canonicalStateDir);
      clearReplacedCAHistory(canonicalStateDir);
      if (canonicalStateDir !== stateDir) {
        clearTrustMarker(stateDir);
        clearReplacedCAHistory(stateDir);
      }
      return { removed: true };
    };
    try {
      if (!isCleanableStateDir(canonicalStateDir)) {
        return {
          removed: false,
          error: `Refusing to untrust CA from unsafe state directory: ${canonicalStateDir}`,
        };
      }
      return withCALock(canonicalStateDir, runMissingCertRemoval);
    } catch (err: unknown) {
      return { removed: false, error: trustErrorDetail(err) };
    }
  }

  const runRemoval = (): { removed: boolean; error?: string } => {
    let result: { removed: boolean; error?: string };
    if (process.platform === "darwin") {
      result = untrustCAMacOSScoped(canonicalStateDir, caCertPath, options?.macos);
    } else if (process.platform === "linux") {
      result = runningInWSL
        ? untrustCAWSL(canonicalStateDir, caCertPath, options?.windows, options?.linux)
        : untrustCALinux(stateDir, options?.linux);
    } else if (process.platform === "win32") {
      const currentRes = untrustWindowsCA(caCertPath, options?.windows);
      const historyRes = pruneStaleWindowsCAs(canonicalStateDir, caCertPath, options?.windows);
      const errors = [currentRes.error, ...historyRes.errors].filter(Boolean);
      result =
        currentRes.removed && historyRes.removed
          ? { removed: true }
          : {
              removed: false,
              error:
                errors.join("; ") || "Could not remove the portless CA from Windows Root store",
            };
    } else {
      result = { removed: false, error: `Unsupported platform: ${process.platform}` };
    }
    if (result.removed) {
      clearTrustMarker(canonicalStateDir);
      clearReplacedCAHistory(canonicalStateDir);
      if (canonicalStateDir !== stateDir) {
        clearTrustMarker(stateDir);
        clearReplacedCAHistory(stateDir);
      }
    }
    return result;
  };
  try {
    if (isCleanableStateDir(canonicalStateDir)) waitForExistingCALock(canonicalStateDir);
    return runRemoval();
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { removed: false, error: message };
  }
}

/** Remove matching local CAs and verify that macOS no longer trusts the current CA. */
/**
 * Remove only the keychain copies this state directory owns, identified by
 * ca.pem's SHA-256, ca.history.json's SHA-256, or ca-key.pem's public key when
 * ca.pem is missing or unparseable. Another state directory's CA survives, and
 * the removal is reported only after the owned copies are verified gone. Trust
 * settings are cleared directly only for a ca.pem that parses as X.509.
 */
function untrustCAMacOSScoped(
  stateDir: string,
  caCertPath: string | null,
  options?: MacOSKeychainOptions
): { removed: boolean; error?: string } {
  const overflow = inspectCAHistoryOverflowAt(stateDir);
  if (overflow.state === "invalid") return { removed: false, error: overflow.error };
  const caCertPem = caCertPath
    ? (readRegularFileBoundedNoFollow(caCertPath, MAX_CA_CERT_BYTES) ?? null)
    : null;
  const initial = listMacOSKeychainCAs(options);
  const errors = [...initial.errors];
  const owner = macOSKeychainOwner(stateDir, caCertPem, initial.certs);
  if (!owner.ok) return { removed: false, error: [owner.error, ...errors].join("; ") };
  const owned = initial.certs.filter((cert) => owner.owns(cert));
  errors.push(...removeMacOSKeychainCerts(owned, options));
  const current = caCertPath === null ? undefined : tryReadCertificateFingerprints(caCertPath);
  if (
    current &&
    caCertPath !== null &&
    !initial.certs.some((cert) => cert.sha256 === current.sha256)
  ) {
    removeMacOSTrustSettingsForPem(caCertPath, options, errors);
  }

  const after = listMacOSKeychainCAs(options);
  errors.push(...after.errors);
  if (after.errors.length > 0) {
    return { removed: false, error: errors.join("; ") };
  }
  const remaining = after.certs.filter((cert) => owner.owns(cert));
  if (remaining.length > 0) {
    const keychains = [...new Set(remaining.map((cert) => cert.keychain))];
    const systemKeychain = options?.systemKeychain ?? SYSTEM_KEYCHAIN_PATH;
    const hint = !isMacOSRoot(options) && keychains.includes(systemKeychain) ? " (try sudo)" : "";
    const detail = `${CA_COMMON_NAME} certificates remain in ${keychains.join(", ")}${hint}`;
    return { removed: false, error: [detail, ...errors].join("; ") };
  }
  const currentCert = caCertPem === null ? null : parseX509Certificate(caCertPem);
  const caKey =
    currentCert === null ? inspectStateDirCAKey(stateDir) : { state: "missing" as const };
  const ambiguous = macOSUnattributedCAsMayBelong(stateDir, currentCert, caKey, overflow);
  if (ambiguous) {
    // A keychain copy this directory cannot attribute may be an evicted
    // replaced CA, the CA whose server.pem it still holds, or a root it
    // replaced before ca.history.json existed, so removal fails closed instead
    // of reporting trust gone. A copy another state directory names belongs to
    // that profile, which keeps this cleanup able to finish.
    const unattributed = macOSUnattributedCAs(after.certs, current?.sha256, owner.owns).filter(
      (cert) => !caNamedByOtherStateDir(stateDir, cert.pem)
    );
    if (unattributed.length > 0) {
      const keychains = [...new Set(unattributed.map((cert) => cert.keychain))];
      return {
        removed: false,
        error:
          overflow.state === "present"
            ? macOSHistoryOverflowError(unattributed).message
            : currentCert === null
              ? `A ${CA_COMMON_NAME} certificate this state directory cannot attribute remains in ${keychains.join(", ")}; restore ${CA_CERT_FILE}, then verify ownership before removing it manually, since it may belong to another profile`
              : macOSUnattributedError(unattributed).message,
      };
    }
  }
  const stillTrusted =
    current !== undefined && caCertPath !== null && isCATrustedMacOS(caCertPath, options);
  if (stillTrusted) {
    return {
      removed: false,
      error: errors.join("; ") || "Could not remove CA from keychain (try sudo)",
    };
  }
  if (errors.length > 0) return { removed: false, error: errors.join("; ") };
  return { removed: true };
}

/** Remove every portless-named CA from the keychains, used by direct callers. */
export function untrustCAMacOS(
  caCertPath: string,
  options?: MacOSKeychainOptions
): { removed: boolean; error?: string } {
  const initial = listMacOSKeychainCAs(options);
  const errors = [...initial.errors, ...removeMacOSKeychainCerts(initial.certs, options)];
  if (fileExists(caCertPath)) {
    // An unparseable ca.pem still has trust settings removed through the copy
    // deleted from the keychain above, so only a readable certificate needs its
    // trust settings cleared directly.
    const current = tryReadCertificateFingerprints(caCertPath);
    if (current && !initial.certs.some((cert) => cert.sha256 === current.sha256)) {
      removeMacOSTrustSettingsForPem(caCertPath, options, errors);
    }
  }

  const after = listMacOSKeychainCAs(options);
  const stillTrusted = fileExists(caCertPath) && isCATrustedMacOS(caCertPath, options);
  if (after.errors.length > 0) {
    return { removed: false, error: [...errors, ...after.errors].join("; ") };
  }
  if (after.certs.length > 0) {
    const keychains = [...new Set(after.certs.map((cert) => cert.keychain))];
    const systemKeychain = options?.systemKeychain ?? SYSTEM_KEYCHAIN_PATH;
    const hint = !isMacOSRoot(options) && keychains.includes(systemKeychain) ? " (try sudo)" : "";
    const detail = `${CA_COMMON_NAME} certificates remain in ${keychains.join(", ")}${hint}`;
    return { removed: false, error: [detail, ...errors].join("; ") };
  }
  if (stillTrusted) {
    return {
      removed: false,
      error: errors.join("; ") || "Could not remove CA from keychain (try sudo)",
    };
  }
  if (errors.length > 0) return { removed: false, error: errors.join("; ") };
  return { removed: true };
}

export function untrustCALinux(
  stateDir: string,
  options: LinuxCATrustRemovalOptions = {}
): { removed: boolean; error?: string } {
  const opened = openTrustedStateDir(stateDir, { followSymlinks: false });
  if (opened.status !== "ok") {
    return {
      removed: false,
      error: `Refusing to untrust CA from unsafe state directory: ${stateDir}`,
    };
  }
  const { handle } = opened;
  try {
    // History pruning takes the CA lock itself and only when it rewrites
    // ca.history.json, so a cleanup that cannot remove files in this directory
    // never leaves a lock behind for the elevated retry to wait on.
    return untrustCALinuxWithHandle(handle, options, { historyLocked: false });
  } finally {
    handle.close();
  }
}

/** Run Linux trust removal for a caller that already holds the CA lock. */
function untrustCALinuxUnderLock(
  stateDir: string,
  options: LinuxCATrustRemovalOptions = {}
): { removed: boolean; error?: string } {
  const opened = openTrustedStateDir(stateDir, { followSymlinks: false });
  if (opened.status !== "ok") {
    return {
      removed: false,
      error: `Refusing to untrust CA from unsafe state directory: ${stateDir}`,
    };
  }
  try {
    return untrustCALinuxWithHandle(opened.handle, options, { historyLocked: true });
  } finally {
    opened.handle.close();
  }
}

function untrustCALinuxWithHandle(
  handle: TrustedStateDir,
  options: LinuxCATrustRemovalOptions,
  lockOptions: { historyLocked: boolean }
): { removed: boolean; error?: string } {
  const errors: string[] = [];
  let caCertPem: string | null = null;
  try {
    caCertPem = handle.readFile(CA_CERT_FILE)?.toString("utf-8") ?? null;
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  // An invalid marker cannot say which replaced roots were evicted, so cleanup
  // refuses instead of deleting more than this directory can prove it owns.
  const overflow = inspectCAHistoryOverflow(handle);
  if (overflow.state === "invalid") return { removed: false, error: overflow.error };
  const completeness = inspectCAHistoryCompleteness(handle.canonical);
  if (completeness.state === "invalid") return { removed: false, error: completeness.error };
  let refreshNeeded = handle.hasRegularFile(CA_TRUST_REFRESH_PENDING);
  const configs = options.configs ?? Object.values(LINUX_CA_TRUST_CONFIGS);
  const activeConfig = options.activeConfig ?? getLinuxCATrustConfig(options.osRelease);
  const runUpdate =
    options.runUpdate ??
    ((command: string) => {
      execFileSync(command, [], { stdio: "pipe", timeout: 30_000 });
    });
  const key = linuxTrustKey(
    caCertPem,
    () => inspectCAKey(() => handle.readFile(CA_KEY_FILE, MAX_CA_CERT_BYTES)),
    linuxPortlessCAInstalled(configs, activeConfig, options.nss, options.envPath)
  );
  const owner = linuxTrustOwner(
    handle.canonical,
    caCertPem,
    key,
    handle.hasRegularFile(CA_TRUST_REFRESH_PENDING),
    // After an overflow the portless subject cannot prove ownership, so source
    // deletion and the ambiguity checks stay strictly cryptographic.
    overflow.state === "present"
  );
  if (!owner.ok) return { removed: false, error: owner.error };

  // Decide the ambiguity scope before touching any anchor. An owned source is
  // removed only when ca.pem, ca-key.pem, history, or the server certificate
  // issued by that CA proves ownership; the portless subject name alone is not
  // enough, because another profile can install its CA at the same distro path
  // after this one loses its files. Identity evidence uses the same conservative
  // existence check as hasRemainingCATrust, so a damaged or symlinked identity
  // file widens cleanup here too instead of letting the two report differently.
  const widened = linuxUnattributedCAsMayBelong(
    caCertPem,
    key,
    hasCAIdentityFiles(handle.canonical),
    overflow.state === "present"
  );
  // A journal that predates this directory's CA cannot name the replaced roots
  // it installed before ca.history.json existed, so a portless CA in a source
  // or bundle it cannot attribute may be one of its own, exactly as for an NSS
  // entry. Only a directory that still holds CA identity files can have
  // installed one, and a copy another state directory names is its own.
  const legacyJournal =
    completeness.state === "legacy" && hasPriorCATrustEvidence(handle.canonical);
  const legacyUnattributed = !widened && legacyJournal && hasCAIdentityFiles(handle.canonical);
  const ambiguousSources = widened || legacyUnattributed;
  const claimedElsewhere = (pem: string): boolean => caNamedByOtherStateDir(handle.canonical, pem);
  const sources = inspectLinuxTrustSources(configs, owner.owns);
  errors.push(...sources.unknown);

  // A source that still carries a portless CA this directory cannot attribute
  // may be one of its evicted replaced CAs, or the CA it installed before
  // ca.pem was lost. Settle that before unlinking an anchor or refreshing the
  // bundle, so a cleanup that must fail closed changes nothing first.
  const unattributedSourceError = (): string =>
    overflow.state === "present"
      ? `${CA_HISTORY_OVERFLOW_FILE} marks the ownership evidence as incomplete, so a portless CA that cannot be attributed to this state directory still appears in a Linux trust bundle or source`
      : `A ${CA_COMMON_NAME} certificate this state directory cannot attribute still appears in a Linux trust bundle or source; restore ${CA_CERT_FILE}, then verify ownership before removing it manually, since it may belong to another profile`;
  if (
    ambiguousSources &&
    linuxUnattributedPortlessCA(configs, activeConfig, owner.owns, claimedElsewhere)
  ) {
    return { removed: false, error: [...errors, unattributedSourceError()].join("; ") };
  }

  for (const config of sources.owned) {
    try {
      withLinuxAnchorLock(config, () => {
        if (!refreshNeeded) {
          handle.writeAtomicFile(CA_TRUST_REFRESH_PENDING, "1\n");
          refreshNeeded = true;
        }
        // Another profile installs its CA at the same distro path, so the
        // anchor inspected above may have been replaced while this cleanup wrote
        // the refresh marker or processed an earlier source. Re-read it under
        // the shared lock and unlink only what this directory still owns.
        const current = readLinuxTrustSource(config);
        if (current.state === "unknown") throw new Error(current.error);
        if (current.state !== "file" || !owner.owns(current.pem)) return;
        fs.unlinkSync(path.join(config.certDir, "portless-ca.crt"));
      });
    } catch (err: unknown) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  // Every existing bundle is scanned for a CA this directory owns, including a
  // rotated root from ca.history.json. An anchor file or a refreshed bundle
  // never proves the CA is gone on its own, and an unreadable bundle fails
  // closed, so removal is reported only when every bundle is clean.
  const bundleTrusted = (): boolean => linuxTrustBundleHasPortlessCA(activeConfig, owner.owns);
  const bundleTrustedBefore = bundleTrusted();
  if (bundleTrustedBefore && !refreshNeeded) {
    try {
      handle.writeAtomicFile(CA_TRUST_REFRESH_PENDING, "1\n");
      refreshNeeded = true;
    } catch (err: unknown) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  if (refreshNeeded) {
    try {
      runUpdate(activeConfig.updateCommand);
    } catch (err: unknown) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  const bundleStillTrusted = bundleTrusted();
  const remainingSources = inspectLinuxTrustSources(configs, owner.owns);
  for (const message of remainingSources.unknown) {
    if (!errors.includes(message)) errors.push(message);
  }
  const sourceStillInstalled = remainingSources.owned.length > 0;

  // A source or bundle that only now carries a portless CA this directory
  // cannot attribute may be one of its evicted replaced CAs, or a copy another
  // profile installed during this cleanup, so removal still fails closed.
  if (
    ambiguousSources &&
    linuxUnattributedPortlessCA(configs, activeConfig, owner.owns, claimedElsewhere)
  ) {
    errors.push(unattributedSourceError());
  }

  // Chrome/Chromium keeps its own NSS trust, so an owned entry there outlives
  // the distro anchor and bundle. Entries are matched by this directory's
  // fingerprints or ca-key.pem public key only (never the refresh-marker
  // subject fallback), deleted, and re-read before the CA is reported removed.
  // After a history overflow the evicted replaced CAs can no longer be told
  // apart from another directory's CA, so a leftover portless entry fails
  // closed instead of being deleted.
  const nssScope: LinuxNSSScope = {
    owns: owner.ownsCryptographically,
    overflowed: widened,
    // Widening already fails closed on every non-current entry, so the legacy
    // journal only has to cover the case where the current CA still names it.
    legacyHistory: !widened && legacyJournal,
    localCAEvidence: hasPriorCATrustEvidence(handle.canonical),
    ...(widened && overflow.state !== "present"
      ? {
          unattributedError: `A ${CA_COMMON_NAME} entry this state directory cannot attribute remains in the Chrome/Chromium NSS database; restore ${CA_CERT_FILE}, then verify ownership before removing the entry manually, since it may belong to another profile`,
        }
      : {}),
  };
  const nssResult = removeOwnedLinuxNSSCerts(nssScope, options.nss, options.envPath);
  if (!nssResult.removed) {
    errors.push(
      nssResult.error ?? "Could not remove the portless CA from the Chrome/Chromium NSS database"
    );
  }
  const nssStillInstalled = linuxNSSRemains(nssScope, options.nss, options.envPath);
  // Drop sha256-only rows only after a cleanup that raised no error: a failed
  // attempt is retried with elevation, and taking the CA lock here would leave
  // it behind in a state directory the unprivileged process cannot clean.
  if (errors.length === 0) {
    const currentCert = caCertPem === null ? null : parseX509Certificate(caCertPem);
    pruneLinuxOnlyReplacedCAHistory(
      handle.canonical,
      currentCert === null ? null : canonicalFingerprint(currentCert.fingerprint256),
      options,
      lockOptions.historyLocked
    );
  }

  if (errors.length > 0 || bundleStillTrusted || sourceStillInstalled || nssStillInstalled) {
    return {
      removed: false,
      error:
        errors.join("; ") ||
        "CA still trusted (remove portless-ca.crt and run the distro CA update command, often with sudo)",
    };
  }

  try {
    handle.removeFile(CA_TRUST_REFRESH_PENDING);
    return { removed: true };
  } catch (error) {
    return { removed: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function untrustCAWSL(
  stateDir: string,
  caCertPath: string,
  windowsOptions?: WindowsCAStoreOptions,
  linuxOptions?: LinuxCATrustRemovalOptions
): { removed: boolean; error?: string } {
  const linuxResult = untrustCALinux(stateDir, linuxOptions ?? {});
  let windowsResult: { removed: boolean; error?: string };

  try {
    const winOpts = windowsOptions ?? wslWindowsCAStoreOptions();
    const currentRes = untrustWindowsCA(caCertPath, winOpts);
    const historyRes = pruneStaleWindowsCAs(stateDir, caCertPath, winOpts, {
      // Linux cleanup failed, so a replaced CA may remain only in NSS: keep its
      // sha256 row for the next retry.
      preserveHistory: !linuxResult.removed,
      linuxEntryInstalled: linuxHistoryEntryRetainer(linuxOptions),
    });
    const winErrors = [currentRes.error, ...historyRes.errors].filter(Boolean);
    windowsResult =
      currentRes.removed && historyRes.removed
        ? { removed: true }
        : { removed: false, error: winErrors.join("; ") };
  } catch (err: unknown) {
    windowsResult = {
      removed: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (linuxResult.removed && windowsResult.removed) return { removed: true };

  const errors = [linuxResult.error, windowsResult.error].filter(Boolean);
  return {
    removed: false,
    error: errors.join("; ") || "Could not remove the portless CA from every WSL trust store",
  };
}
