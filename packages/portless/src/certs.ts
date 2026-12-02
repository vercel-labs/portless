import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import * as tls from "node:tls";
import { execFile as execFileCb, execFileSync } from "node:child_process";
import {
  openTrustedStateDir,
  type TrustedStateDir,
  withEnsuredStateDir,
  withTrustedStateDir,
} from "./state-dir.js";
import { isCleanableStateDir, isErrnoException, resolveUserHome } from "./utils.js";
import {
  inspectWindowsCATrust,
  isWSL,
  trustWindowsCA,
  untrustWindowsCA,
  wslWindowsCAStoreOptions,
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
const CA_LOCK_STALE_MS = 30_000;
const SERVER_KEY_FILE = "server-key.pem";
const SERVER_CERT_FILE = "server.pem";
const CA_TRUST_MARKER = "ca.trusted";
const CA_SERIAL_FILE = "ca.srl";
const CA_TRUST_REFRESH_PENDING = "ca.trust-refresh-pending";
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

function readCALockOwner(handle: TrustedStateDir): string | undefined {
  let lockHandle: TrustedStateDir;
  try {
    lockHandle = handle.openSubdir(CA_LOCK_DIR);
  } catch {
    return undefined;
  }
  try {
    return lockHandle.readFile("owner")?.toString("utf-8").trim();
  } catch {
    return undefined;
  } finally {
    lockHandle.close();
  }
}

function isCALockStale(owner: string | undefined, mtimeMs: number): boolean {
  const age = Date.now() - mtimeMs;
  const pid = Number(/^([1-9]\d*)(?::\S+)?$/.exec(owner ?? "")?.[1]);
  if (!Number.isInteger(pid) || pid > 0x7fffffff) return age > CA_LOCK_STALE_MS;

  try {
    process.kill(pid, 0);
    return false;
  } catch (err: unknown) {
    return isErrnoException(err) && err.code === "ESRCH";
  }
}

function isSameCALock(a: fs.Stats, b: fs.Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function evictStaleCALock(handle: TrustedStateDir): boolean {
  const lockPath = handle.entryPath(CA_LOCK_DIR);
  const staleName = `${CA_LOCK_DIR}.stale.${process.pid}.${crypto.randomUUID()}`;
  try {
    const lock = fs.lstatSync(lockPath);
    if (!lock.isDirectory()) throw new Error(`CA lock path is not a directory: ${lockPath}`);
    const owner = readCALockOwner(handle);
    if (!isCALockStale(owner, lock.mtimeMs) || readCALockOwner(handle) !== owner) return false;

    const current = fs.lstatSync(lockPath);
    if (!isSameCALock(lock, current) || lock.mtimeMs !== current.mtimeMs) return false;
    handle.renameEntry(CA_LOCK_DIR, staleName);
  } catch (err: unknown) {
    if (isErrnoException(err) && err.code === "ENOENT") return true;
    if (isErrnoException(err) && err.code === "EBUSY") return false;
    throw err;
  }
  handle.removeEntryRecursive(staleName);
  return true;
}

/** Wait while a live CA lock is held in the state directory. */
function waitForExistingCALock(stateDir: string): void {
  const deadline = Date.now() + 10_000;
  const sleep = new Int32Array(new SharedArrayBuffer(4));

  while (true) {
    const opened = openTrustedStateDir(stateDir);
    if (opened.handle === null) return;
    const { handle } = opened;
    try {
      const lock = fs.lstatSync(handle.entryPath(CA_LOCK_DIR), { throwIfNoEntry: false });
      if (!lock) return;
      if (!lock.isDirectory() || lock.isSymbolicLink()) return;
      if (isCALockStale(readCALockOwner(handle), lock.mtimeMs)) return;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for the CA lock: ${path.join(stateDir, CA_LOCK_DIR)}`);
      }
    } finally {
      handle.close();
    }
    Atomics.wait(sleep, 0, 0, 25);
  }
}

/** Run fn while holding the CA lock, with the state directory pinned for the whole call. */
function withCALock<T>(stateDir: string, fn: (handle: TrustedStateDir) => T): T {
  return withEnsuredStateDir(stateDir, (handle) => {
    const ownerToken = `${process.pid}:${crypto.randomUUID()}`;
    const deadline = Date.now() + 10_000;
    const sleep = new Int32Array(new SharedArrayBuffer(4));

    do {
      const acquired = tryAcquireCALock(handle, ownerToken);
      if (acquired === null) {
        if (!evictStaleCALock(handle)) Atomics.wait(sleep, 0, 0, 25);
        continue;
      }
      try {
        return fn(handle);
      } finally {
        releaseCALock(handle, acquired, ownerToken);
      }
    } while (Date.now() < deadline);

    throw new Error(`Timed out waiting for the CA lock: ${path.join(stateDir, CA_LOCK_DIR)}`);
  });
}

/** Create the CA lock and record this process as its owner. Returns null when another holder has it. */
function tryAcquireCALock(handle: TrustedStateDir, ownerToken: string): fs.Stats | null {
  let lock: TrustedStateDir;
  try {
    lock = handle.createSubdirExclusive(CA_LOCK_DIR, 0o700);
  } catch (err: unknown) {
    if (isErrnoException(err) && err.code === "EEXIST") return null;
    throw err;
  }
  try {
    const stat = fs.lstatSync(handle.entryPath(CA_LOCK_DIR));
    lock.writeFileExclusive("owner", `${ownerToken}\n`, 0o600);
    return stat;
  } catch (err: unknown) {
    handle.removeEntryRecursive(CA_LOCK_DIR);
    throw err;
  } finally {
    lock.close();
  }
}

/** Remove the CA lock when this process still owns the same lock directory. */
function releaseCALock(handle: TrustedStateDir, acquired: fs.Stats, ownerToken: string): void {
  const current = fs.lstatSync(handle.entryPath(CA_LOCK_DIR), { throwIfNoEntry: false });
  if (!current || !isSameCALock(acquired, current)) return;
  if (readCALockOwner(handle) !== ownerToken) return;
  try {
    handle.removeEntryRecursive(CA_LOCK_DIR);
  } catch {
    removeCALockOwner(handle);
  }
}

function removeCALockOwner(handle: TrustedStateDir): void {
  try {
    const lockHandle = handle.openSubdir(CA_LOCK_DIR);
    try {
      lockHandle.removeFile("owner");
    } finally {
      lockHandle.close();
    }
  } catch {
    return;
  }
}

function clearTrustMarker(handle: TrustedStateDir): void {
  try {
    handle.removeFile(CA_TRUST_MARKER);
  } catch {
    // Marker may not exist yet; ignore.
  }
}

function clearTrustMarkerIn(stateDir: string): void {
  const opened = openTrustedStateDir(stateDir);
  if (opened.handle === null) return;
  try {
    clearTrustMarker(opened.handle);
  } finally {
    opened.handle.close();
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
function isCertValid(cert: Buffer): boolean {
  try {
    const expiry = new Date(new crypto.X509Certificate(cert).validTo).getTime();
    return Date.now() + EXPIRY_BUFFER_MS < expiry;
  } catch {
    return false;
  }
}

function isCertKeyPairValid(cert: Buffer, key: Buffer): boolean {
  try {
    return new crypto.X509Certificate(cert).checkPrivateKey(crypto.createPrivateKey(key));
  } catch {
    return false;
  }
}

function isCertIssuedBy(cert: Buffer, caCert: Buffer): boolean {
  try {
    return new crypto.X509Certificate(cert).verify(new crypto.X509Certificate(caCert).publicKey);
  } catch {
    return false;
  }
}

/**
 * Check whether a certificate includes all expected SANs (*.local).
 * Returns false if the cert is missing SANs that were added in later versions,
 * triggering regeneration so existing users get .local coverage.
 */
function isCertSansComplete(cert: Buffer): boolean {
  try {
    const text = openssl(["x509", "-noout", "-text"], { input: cert.toString("utf-8") });
    return /DNS:\*\.local\b/.test(text);
  } catch {
    return false;
  }
}

/**
 * Check whether a certificate has a wildcard SAN directly under a bare TLD
 * (such as "*.localhost"). Apple platforms reject such certificates outright.
 */
function hasTldWildcardSan(cert: Buffer): boolean {
  try {
    return /DNS:\*\.[^.,\s]+(,|$)/.test(new crypto.X509Certificate(cert).subjectAltName ?? "");
  } catch {
    return true;
  }
}

/**
 * Check whether a certificate uses a strong signature algorithm.
 * Reject SHA-1 signatures to avoid OpenSSL "ca md too weak" failures.
 *
 * Uses openssl rather than X509Certificate.signatureAlgorithm because that
 * property was only added in Node.js 24.9.0 and is undefined on older releases.
 */
function isCertSignatureStrong(cert: Buffer): boolean {
  try {
    const text = openssl(["x509", "-noout", "-text"], { input: cert.toString("utf-8") });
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

/** Check asynchronously whether a certificate uses a non-SHA-1 signature algorithm. */
async function isCertSignatureStrongAsync(cert: Buffer): Promise<boolean> {
  try {
    const text = await opensslAsync(["x509", "-noout", "-text"], cert.toString("utf-8"));
    const match = text.match(/Signature Algorithm:\s*(\S+)/i);
    if (!match) return false;
    return !match[1].toLowerCase().includes("sha1");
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
function hasDuplicateExtensions(cert: Buffer): boolean {
  try {
    const text = openssl(["x509", "-noout", "-text"], { input: cert.toString("utf-8") });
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
 * the event loop. The optional input is written to openssl's stdin.
 */
async function opensslAsync(args: string[], input?: string): Promise<string> {
  try {
    const extraEnv = getOpensslEnv();
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = execFileCb(
        "openssl",
        args,
        {
          encoding: "utf-8",
          timeout: OPENSSL_TIMEOUT_MS,
          windowsHide: true,
          ...(extraEnv && Object.keys(extraEnv).length > 0
            ? { env: { ...process.env, ...extraEnv } }
            : {}),
        },
        (error, out) => (error ? reject(error) : resolve(out))
      );
      child.stdin?.end(input ?? "");
    });
    return stdout;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`openssl failed: ${message}\n\n${opensslErrorMessage()}`);
  }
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

function readCANameConstraints(caCert: Buffer): CANameConstraintsState {
  let text: string;
  try {
    text = openssl(["x509", "-noout", "-text"], { input: caCert.toString("utf-8") });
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

/** Read a state file through a pinned handle, treating unreadable or unsafe files as absent. */
function readStateFile(handle: TrustedStateDir, name: string): Buffer | null {
  try {
    return handle.readFile(name);
  } catch {
    return null;
  }
}

/** Read a state file that must exist. */
function requireStateFile(handle: TrustedStateDir, name: string): Buffer {
  const content = handle.readFile(name);
  if (content === null) throw new Error(`Missing ${name} in state directory: ${handle.canonical}`);
  return content;
}

function evaluateCAState(
  handle: TrustedStateDir,
  requestedTlds: readonly string[]
): CAValidityState {
  const caCert = readStateFile(handle, CA_CERT_FILE);
  const caKey = readStateFile(handle, CA_KEY_FILE);
  if (caCert === null || caKey === null) return { status: "missing" };
  if (!isCertKeyPairValid(caCert, caKey)) return { status: "key-mismatch" };
  if (!isCertValid(caCert)) return { status: "expired" };
  if (!isCertSignatureStrong(caCert)) return { status: "weak-signature" };
  if (hasDuplicateExtensions(caCert)) return { status: "duplicate-extensions" };

  const constraints = readCANameConstraints(caCert);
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
  const paths = withCALock(stateDir, (handle) => replaceCAUnlocked(stateDir, handle, permittedDns));
  const trust =
    options?.trust === true
      ? ensureTrust(stateDir, { linux: options.linux, macos: options.macos })
      : undefined;
  return { ...paths, ...(trust ? { trust } : {}) };
}

function replaceCAUnlocked(
  stateDir: string,
  handle: TrustedStateDir,
  permittedDns: readonly string[]
): Omit<ReplaceCAResult, "trust"> {
  return withStageDir((stage) => {
    const stagedKeyPath = path.join(stage, CA_KEY_FILE);
    const stagedCertPath = path.join(stage, CA_CERT_FILE);
    const reqConfigPath = path.join(stage, "ca-req.cnf");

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
    const caKey = fs.readFileSync(stagedKeyPath);
    const caCert = fs.readFileSync(stagedCertPath);
    if (!isCertKeyPairValid(caCert, caKey)) {
      throw new Error("The generated CA certificate does not match its private key.");
    }
    const server = issueServerCert(stage, stagedCertPath, stagedKeyPath);
    handle.writeAtomicFile(CA_KEY_FILE, caKey, 0o600);
    handle.writeAtomicFile(CA_CERT_FILE, caCert, 0o644);
    publishServerCert(handle, server, true);

    clearTrustMarker(handle);

    // Per-hostname certificates issued by the previous CA no longer chain to
    // this one, and the SNI callback serves cached certs from disk without
    // checking their issuer, so drop them to be re-issued on demand.
    handle.removeEntryRecursive(HOST_CERTS_DIR);

    return {
      certPath: path.join(stateDir, SERVER_CERT_FILE),
      keyPath: path.join(stateDir, SERVER_KEY_FILE),
      caPath: path.join(stateDir, CA_CERT_FILE),
    };
  });
}

// ---------------------------------------------------------------------------
// Server certificate generation
// ---------------------------------------------------------------------------

/** Certificate, private key, and CA serial bytes produced by one openssl signing run. */
type IssuedCert = { cert: Buffer; key: Buffer; serial: Buffer };

/** Run fn inside a private staging directory that is removed afterwards. */
function withStageDir<T>(fn: (stage: string) => T): T {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "portless-cert-stage-"));
  try {
    return fn(stage);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

/** Sign a server certificate with the CA files staged in stage and return validated bytes. */
function issueServerCert(stage: string, caCertPath: string, caKeyPath: string): IssuedCert {
  const serverKeyPath = path.join(stage, SERVER_KEY_FILE);
  const serverCertPath = path.join(stage, SERVER_CERT_FILE);
  const csrPath = path.join(stage, "server.csr");
  const extPath = path.join(stage, "server-ext.cnf");
  const srlPath = path.join(stage, CA_SERIAL_FILE);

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
  const issued: IssuedCert = {
    cert: fs.readFileSync(serverCertPath),
    key: fs.readFileSync(serverKeyPath),
    serial: fs.readFileSync(srlPath),
  };
  if (!isCertKeyPairValid(issued.cert, issued.key)) {
    throw new Error("The generated server certificate does not match its private key.");
  }
  if (!isCertIssuedBy(issued.cert, fs.readFileSync(caCertPath))) {
    throw new Error("The generated server certificate was not signed by the local CA.");
  }
  return issued;
}

function publishServerCert(
  handle: TrustedStateDir,
  issued: IssuedCert,
  replaceSerial: boolean
): void {
  if (replaceSerial || !handle.hasRegularFile(CA_SERIAL_FILE)) {
    handle.writeAtomicFile(CA_SERIAL_FILE, issued.serial, 0o644);
  }
  handle.writeAtomicFile(SERVER_KEY_FILE, issued.key, 0o600);
  handle.writeAtomicFile(SERVER_CERT_FILE, issued.cert, 0o644);
}

function generateServerCert(handle: TrustedStateDir, caCert: Buffer, caKey: Buffer): void {
  withStageDir((stage) => {
    const caCertPath = path.join(stage, CA_CERT_FILE);
    const caKeyPath = path.join(stage, CA_KEY_FILE);
    fs.writeFileSync(caCertPath, caCert, { mode: 0o600 });
    fs.writeFileSync(caKeyPath, caKey, { mode: 0o600 });
    publishServerCert(handle, issueServerCert(stage, caCertPath, caKeyPath), false);
  });
}

function isServerCertUsable(handle: TrustedStateDir): boolean {
  const cert = readStateFile(handle, SERVER_CERT_FILE);
  const key = readStateFile(handle, SERVER_KEY_FILE);
  const caCert = readStateFile(handle, CA_CERT_FILE);
  return (
    cert !== null &&
    key !== null &&
    caCert !== null &&
    isCertKeyPairValid(cert, key) &&
    isCertIssuedBy(cert, caCert) &&
    isCertValid(cert) &&
    isCertSignatureStrong(cert) &&
    isCertSansComplete(cert)
  );
}

/** Whether the CA and server certificate are already usable, checked without taking the CA lock. */
function isCAReady(stateDir: string, requestedTlds: readonly string[]): boolean {
  const opened = openTrustedStateDir(stateDir);
  if (opened.handle === null) return false;
  try {
    return (
      evaluateCAState(opened.handle, requestedTlds).status === "valid" &&
      isServerCertUsable(opened.handle)
    );
  } finally {
    opened.handle.close();
  }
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
  if (isCAReady(stateDir, requestedTlds)) {
    return { ...paths, caGenerated: false };
  }

  return withCALock(stateDir, (handle) => {
    const caState = evaluateCAState(handle, requestedTlds);
    if (caState.status !== "valid") {
      const nextTlds =
        caState.status === "tlds-uncovered"
          ? [...caState.existingPermitted, ...requestedTlds]
          : requestedTlds;
      return {
        ...replaceCAUnlocked(stateDir, handle, buildPermittedDnsNames(nextTlds)),
        caGenerated: true,
      };
    }
    if (!isServerCertUsable(handle)) {
      generateServerCert(
        handle,
        requireStateFile(handle, CA_CERT_FILE),
        requireStateFile(handle, CA_KEY_FILE)
      );
    }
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

export interface LinuxCATrustOptions {
  activeConfig?: LinuxCATrustConfig;
  runUpdate?: (command: string) => void;
  envPath?: string;
  osRelease?: string;
}

export interface LinuxCATrustRemovalOptions extends LinuxCATrustOptions {
  configs?: LinuxCATrustConfig[];
}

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

/**
 * Verify the CA against the distro's compiled trust bundle with openssl.
 * A copied anchor alone does not prove the bundle was refreshed.
 */
function verifyLinuxTrustBundle(caCertPem: string, config: LinuxCATrustConfig): boolean {
  const bundlePath = (config.bundlePaths ?? LINUX_FALLBACK_BUNDLE_PATHS).find(fileExists);
  if (!bundlePath) return false;
  try {
    openssl(["verify", "-no-CApath", "-CAfile", bundlePath], { input: caCertPem });
    return true;
  } catch {
    return false;
  }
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

function linuxTrustSourceMatches(config: LinuxCATrustConfig, caCertPem: string | null): boolean {
  const dest = path.join(config.certDir, "portless-ca.crt");
  try {
    if (!fileExists(dest)) return false;
    const installed = fs.readFileSync(dest, "utf-8").trim();
    return (
      isPortlessLocalCAPem(installed) || (caCertPem !== null && installed === caCertPem.trim())
    );
  } catch {
    return false;
  }
}

function isDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function linuxNSSDatabase(): string | undefined {
  const home = resolveUserHome();
  const xdgDataHome = process.env.XDG_DATA_HOME?.trim();
  const candidates = [
    path.join(home, ".pki", "nssdb"),
    ...(xdgDataHome ? [path.join(xdgDataHome, "pki", "nssdb")] : []),
    path.join(home, ".local", "share", "pki", "nssdb"),
  ];
  return candidates.find(isDirectory);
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
  certutilPath = "certutil"
): string {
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

function nssTrustFlagsForNickname(listing: string, nickname: string): string | undefined {
  for (const line of listing.split(/\r?\n/)) {
    const match = NSS_TRUST_LINE.exec(line.trim());
    if (match?.[1].trim() === nickname) return match[2];
  }
  return undefined;
}

type NSSAccess =
  | { status: "not-applicable" }
  | { status: "unavailable"; reason: string; hint: string }
  | { status: "ready"; database: string; certutilPath: string };

function resolveNSSAccess(envPath?: string): NSSAccess {
  const database = linuxNSSDatabase();
  if (!database) return { status: "not-applicable" };
  if (process.getuid?.() === 0) {
    try {
      resolveRootNSSDrop(database);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        status: "unavailable",
        reason,
        hint: `${reason} Run portless trust as your regular user.`,
      };
    }
  }
  const certutilPath = resolveExecutable("certutil", envPath);
  if (!certutilPath) {
    const hint = nssInstallHint(database);
    return { status: "unavailable", reason: hint, hint };
  }
  return { status: "ready", database, certutilPath };
}

/** Inspect whether Chrome/Chromium trusts the CA through its user NSS database. */
function inspectLinuxNSSStore(
  caCertPem: string,
  envPath?: string
): { state: BrowserTrustStoreState; hint?: string } {
  const access = resolveNSSAccess(envPath);
  if (access.status === "not-applicable") return { state: "not-applicable" };
  if (access.status === "unavailable") return { state: "unavailable", hint: access.hint };

  try {
    const nickname = nssNickname(caCertPem);
    const listing = nssCertutil(access.database, ["-L"], undefined, access.certutilPath);
    const flags = nssTrustFlagsForNickname(listing, nickname);
    if (!flags?.split(",")[0].includes("C")) {
      return { state: "untrusted", hint: "Run: portless trust" };
    }
    const pem = nssCertutil(
      access.database,
      ["-L", "-n", nickname, "-a"],
      undefined,
      access.certutilPath
    );
    const expected = new crypto.X509Certificate(caCertPem).fingerprint256;
    if (new crypto.X509Certificate(pem).fingerprint256 === expected) {
      return { state: "trusted" };
    }
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      state: "unavailable",
      hint: `Could not read the Chrome/Chromium NSS database: ${detail}. Run: portless trust`,
    };
  }
  return { state: "untrusted", hint: "Run: portless trust" };
}

function installLinuxNSSStore(
  caCertPem: string,
  envPath?: string
): { state: BrowserTrustStoreState; error?: string } {
  const access = resolveNSSAccess(envPath);
  if (access.status === "not-applicable") return { state: "not-applicable" };
  if (access.status === "unavailable") return { state: "unavailable", error: access.reason };
  try {
    nssCertutil(
      access.database,
      ["-A", "-n", nssNickname(caCertPem), "-t", "C,,"],
      caCertPem,
      access.certutilPath
    );
  } catch (error: unknown) {
    return {
      state: "untrusted",
      error: error instanceof Error ? error.message : String(error),
    };
  }
  return inspectLinuxNSSStore(caCertPem, envPath);
}

const PORTLESS_NSS_NICKNAME = new RegExp(`^${CA_COMMON_NAME} [0-9A-Fa-f]{64}$`);

function removeLinuxNSSStore(caCertPath: string): { removed: boolean; error?: string } {
  const access = resolveNSSAccess();
  if (access.status === "not-applicable") return { removed: true };
  if (access.status === "unavailable") return { removed: false, error: access.reason };
  try {
    const currentNickname = nssNickname(fs.readFileSync(caCertPath, "utf-8"));
    const listing = nssCertutil(access.database, ["-L"], undefined, access.certutilPath);
    const nicknames = new Set<string>();
    for (const line of listing.split(/\r?\n/)) {
      const match = NSS_TRUST_LINE.exec(line.trim());
      const name = match?.[1].trim();
      if (name && (name === currentNickname || PORTLESS_NSS_NICKNAME.test(name))) {
        nicknames.add(name);
      }
    }
    for (const nickname of nicknames) {
      nssCertutil(access.database, ["-D", "-n", nickname], undefined, access.certutilPath);
    }
    return { removed: true };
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
    fs.writeFileSync(dest, caCertPem, { mode: 0o644 });
    fs.chmodSync(dest, 0o644);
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

/** Replace the CA serial file so later signing runs continue from the updated serial. */
function publishCASerial(stateDir: string, serial: Buffer): void {
  withTrustedStateDir(stateDir, (handle) => handle.writeAtomicFile(CA_SERIAL_FILE, serial, 0o644));
}

/** Read the CA serial file. openssl updates it on every signing run, so it must be writable. */
function readCASerial(handle: TrustedStateDir): Buffer | null {
  const serial = handle.readFile(CA_SERIAL_FILE);
  if (serial !== null) fs.accessSync(handle.entryPath(CA_SERIAL_FILE), fs.constants.W_OK);
  return serial;
}

function ensureHostCertsDir(stateDir: string): void {
  withTrustedStateDir(stateDir, (handle) => {
    handle.openSubdir(HOST_CERTS_DIR, { create: true, mode: 0o755 }).close();
  });
}

/**
 * Sign a host certificate in a private staging directory. The CA is read through a
 * pinned state directory handle, and openssl only ever sees staged copies.
 */
async function signHostCertAsync(
  stateDir: string,
  hostname: string,
  includeWildcard: boolean
): Promise<IssuedCert> {
  const material = withTrustedStateDir(stateDir, (handle) => ({
    caCert: requireStateFile(handle, CA_CERT_FILE),
    caKey: requireStateFile(handle, CA_KEY_FILE),
    serial: readCASerial(handle),
  }));
  const stage = await fs.promises.mkdtemp(path.join(os.tmpdir(), "portless-cert-stage-"));
  try {
    const caCertPath = path.join(stage, CA_CERT_FILE);
    const caKeyPath = path.join(stage, CA_KEY_FILE);
    const srlPath = path.join(stage, CA_SERIAL_FILE);
    const keyPath = path.join(stage, "host-key.pem");
    const certPath = path.join(stage, "host.pem");
    const csrPath = path.join(stage, "host.csr");
    const extPath = path.join(stage, "host-ext.cnf");

    await fs.promises.writeFile(caCertPath, material.caCert, { mode: 0o600 });
    await fs.promises.writeFile(caKeyPath, material.caKey, { mode: 0o600 });
    await fs.promises.writeFile(
      srlPath,
      material.serial ?? `${crypto.randomUUID().replace(/-/g, "").slice(0, 16).toUpperCase()}\n`
    );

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
      ].join("\n") + "\n"
    );

    await opensslAsync([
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
      certPath,
      ...(await backdatedNotBeforeArgsAsync()),
      "-days",
      SERVER_VALIDITY_DAYS.toString(),
      "-extfile",
      extPath,
    ]);
    const issued: IssuedCert = {
      cert: await fs.promises.readFile(certPath),
      key: await fs.promises.readFile(keyPath),
      serial: await fs.promises.readFile(srlPath),
    };
    publishCASerial(stateDir, issued.serial);
    return issued;
  } finally {
    await fs.promises.rm(stage, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Run fn with the host-certs directory of a state directory pinned. */
function withHostCertsDir<T>(stateDir: string, fn: (host: TrustedStateDir) => T): T {
  return withTrustedStateDir(stateDir, (handle) => {
    const host = handle.openSubdir(HOST_CERTS_DIR);
    try {
      return fn(host);
    } finally {
      host.close();
    }
  });
}

/** Read a cached host certificate pair from disk, or null when either file is missing or unsafe. */
function readHostCertPair(
  stateDir: string,
  safeName: string
): { cert: Buffer; key: Buffer } | null {
  try {
    return withHostCertsDir(stateDir, (host) => {
      const cert = host.readFile(`${safeName}.pem`);
      const key = host.readFile(`${safeName}-key.pem`);
      return cert !== null && key !== null ? { cert, key } : null;
    });
  } catch {
    return null;
  }
}

/** Bump a cached host certificate's mtime so least-recently-used pruning keeps it. */
function touchHostCert(stateDir: string, safeName: string): void {
  try {
    withHostCertsDir(stateDir, (host) => {
      const now = new Date();
      fs.utimesSync(host.entryPath(`${safeName}.pem`), now, now);
    });
  } catch {
    return;
  }
}

function persistHostCert(stateDir: string, safeName: string, issued: IssuedCert): void {
  withTrustedStateDir(stateDir, (handle) => {
    const host = handle.openSubdir(HOST_CERTS_DIR, { create: true, mode: 0o755 });
    try {
      host.writeAtomicFile(`${safeName}-key.pem`, issued.key, 0o600);
      host.writeAtomicFile(`${safeName}.pem`, issued.cert, 0o644);
    } finally {
      host.close();
    }
  });
}

/**
 * Generate a certificate for a specific hostname, signed by the local CA.
 * Certs are cached on disk in the host-certs subdirectory.
 *
 * Uses async openssl calls to avoid blocking the event loop, since this
 * runs on demand inside the SNI callback during TLS handshakes.
 */
async function generateHostCertAsync(
  stateDir: string,
  hostname: string
): Promise<{ cert: Buffer; key: Buffer }> {
  ensureHostCertsDir(stateDir);
  const issued = await signHostCertAsync(stateDir, hostname, true);
  persistHostCert(stateDir, sanitizeHostForFilename(hostname), issued);
  return { cert: issued.cert, key: issued.key };
}

/** Generate an in-memory-only host certificate without persisting anything in host-certs. */
async function generateEphemeralHostCertAsync(
  stateDir: string,
  hostname: string
): Promise<{ cert: Buffer; key: Buffer }> {
  const issued = await signHostCertAsync(stateDir, hostname, false);
  return { cert: issued.cert, key: issued.key };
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
    const { cert, key, ca } = withTrustedStateDir(stateDir, (handle) => ({
      cert: requireStateFile(handle, SERVER_CERT_FILE),
      key: requireStateFile(handle, SERVER_KEY_FILE),
      ca: handle.readFile(CA_CERT_FILE) ?? undefined,
    }));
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
        const protectedNames = new Set([...pending.keys()].map(sanitizeHostForFilename));
        protectedNames.add(safeName);
        withHostCertsDir(stateDir, (host) => {
          const entries = host
            .listEntries()
            .filter((file) => file.endsWith(".pem") && !file.endsWith("-key.pem"))
            .map((file) => {
              try {
                return {
                  base: file.slice(0, -4),
                  mtime: fs.statSync(host.entryPath(file)).mtimeMs,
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
            host.removeFile(`${entry.base}-key.pem`);
          }
        });
      } catch {
        return;
      }
    };

    const loadDiskCertAsync = async (safeName: string): Promise<tls.SecureContext | null> => {
      const pair = readHostCertPair(stateDir, safeName);
      if (!pair) return null;
      const { cert: hostCert, key: hostKey } = pair;
      if (
        !isCertValid(hostCert) ||
        hasTldWildcardSan(hostCert) ||
        !(await isCertSignatureStrongAsync(hostCert))
      ) {
        return null;
      }
      try {
        const ctx = tls.createSecureContext({
          cert: ca ? Buffer.concat([hostCert, ca]) : hostCert,
          key: hostKey,
        });
        touchHostCert(stateDir, safeName);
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
            const { cert: hostCert, key: hostKey } = await enqueueSign(() =>
              generateEphemeralHostCertAsync(stateDir, name)
            );
            const ctx = tls.createSecureContext({
              cert: ca ? Buffer.concat([hostCert, ca]) : hostCert,
              key: hostKey,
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
          const { cert: hostCert, key: hostKey } = await enqueueSign(() =>
            generateHostCertAsync(stateDir, name)
          );
          const ctx = tls.createSecureContext({
            cert: ca ? Buffer.concat([hostCert, ca]) : hostCert,
            key: hostKey,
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

function readCertificateSha256(cert: Buffer): string {
  return canonicalFingerprint(new crypto.X509Certificate(cert).fingerprint256);
}

function parseMacOSKeychainCerts(output: string, keychain: string): MacOSKeychainCert[] {
  const certs: MacOSKeychainCert[] = [];
  let previousEnd = 0;
  for (const match of output.matchAll(
    /-----BEGIN CERTIFICATE-----(?:(?!-----BEGIN CERTIFICATE-----)[\s\S])*?-----END CERTIFICATE-----/g
  )) {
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

function pruneStaleMacOSCAs(stateDir: string, options?: MacOSKeychainOptions): void {
  withCALock(stateDir, (handle) =>
    pruneStaleMacOSCAsUnlocked(requireStateFile(handle, CA_CERT_FILE), options)
  );
}

function pruneStaleMacOSCAsUnlocked(caCert: Buffer, options?: MacOSKeychainOptions): void {
  const currentSha256 = readCertificateSha256(caCert);
  const initial = listMacOSKeychainCAs(options);
  if (initial.errors.length > 0) throw new Error(initial.errors.join("; "));
  const stale = initial.certs.filter((cert) => cert.sha256 !== currentSha256);
  if (stale.length === 0) return;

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
  if (!isRoot && stale.some((cert) => cert.keychain === systemKeychain)) {
    throw elevationError(errors);
  }

  const after = listMacOSKeychainCAs(options);
  errors.push(...after.errors);
  const remaining = after.certs.filter((cert) => cert.sha256 !== currentSha256);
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
}

function addCATrustedMacOS(
  stateDir: string,
  caCertPath: string,
  options?: MacOSKeychainOptions
): void {
  pruneStaleMacOSCAs(stateDir, options);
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
  options?: { linux?: LinuxCATrustOptions; macos?: MacOSKeychainOptions }
): TrustInspection {
  const caCertPath = path.join(stateDir, CA_CERT_FILE);
  const missingCA = {
    state: "untrusted",
    stores: { system: "untrusted", browser: "not-applicable" },
    error: "CA certificate not found. Run portless trust to generate it.",
    hint: "Run: portless trust",
  } as const;
  const opened = openTrustedStateDir(stateDir);
  if (opened.handle === null) {
    if (!fs.existsSync(stateDir)) return missingCA;
    return {
      state: "unavailable",
      stores: { system: "unavailable", browser: "not-applicable" },
      error: `Refusing to inspect the CA in ${stateDir}: ${opened.error}`,
    };
  }
  const { handle } = opened;
  try {
    let caCert: Buffer | null;
    try {
      caCert = handle.readFile(CA_CERT_FILE);
    } catch (error) {
      return {
        state: "unavailable",
        stores: { system: "unavailable", browser: "not-applicable" },
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (caCert === null) return missingCA;
    if (process.platform === "linux") {
      return inspectTrustWithCA(caCertPath, {
        caCertPem: caCert.toString("utf-8"),
        refreshPending: handle.hasRegularFile(CA_TRUST_REFRESH_PENDING),
        linux: options?.linux,
      });
    }
    return inspectTrustWithCA(caCertPath, undefined, options?.macos);
  } finally {
    handle.close();
  }
}

function inspectTrustWithCA(
  caCertPath: string,
  linuxCA?: { caCertPem: string; refreshPending: boolean; linux?: LinuxCATrustOptions },
  macos?: MacOSKeychainOptions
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
    const browser = inspectLinuxNSSStore(caCertPem, linux?.envPath);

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
        windows = inspectWindowsCATrust(caCertPath, wslWindowsCAStoreOptions());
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
    const windows = inspectWindowsCATrust(caCertPath);
    return {
      state: windows.state,
      stores: { system: windows.state, browser: "not-applicable" },
      ...(windows.error ? { error: windows.error } : {}),
      ...(windows.state === "trusted" ? {} : { hint: "Run: portless trust" }),
    };
  }

  return unsupportedTrustResult();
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
  options?: { linux?: LinuxCATrustOptions; macos?: MacOSKeychainOptions }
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
  if (opened.error !== null) {
    try {
      fs.lstatSync(configuredStateDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return missingCA;
    }
    return refuse(opened.error);
  }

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
  options?: { linux?: LinuxCATrustOptions; macos?: MacOSKeychainOptions }
): EnsureTrustResult {
  const stateDir = handle.canonical;
  const caCertPath = path.join(stateDir, CA_CERT_FILE);
  const linux = options?.linux;
  const macos = options?.macos;
  const initial = inspectTrustWithCA(
    caCertPath,
    process.platform === "linux"
      ? { caCertPem, refreshPending: handle.hasRegularFile(CA_TRUST_REFRESH_PENDING), linux }
      : undefined,
    macos
  );
  let stores = { ...initial.stores };
  if (initial.state === "trusted") {
    if (process.platform !== "darwin") {
      return {
        state: "trusted",
        stores: initial.stores,
        ...(initial.hint ? { hint: initial.hint } : {}),
      };
    }
    try {
      pruneStaleMacOSCAs(stateDir, macos);
    } catch (err: unknown) {
      return trustInstallFailure(err, initial.stores, macos);
    }
    if (isCATrustedMacOS(caCertPath, macos)) {
      return { state: "trusted", stores: initial.stores };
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

  if (stores.system === "untrusted") {
    try {
      if (process.platform === "darwin") {
        addCATrustedMacOS(stateDir, caCertPath, macos);
        if (!isCATrustedMacOS(caCertPath, macos)) {
          return {
            state: "unavailable",
            stores: { ...stores, system: "untrusted" },
            error:
              "The macOS security command finished but the CA is still not trusted. Run: sudo portless trust",
          };
        }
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
          const windowsOptions = wslWindowsCAStoreOptions();
          trustWindowsCA(caCertPath, windowsOptions);
          const windows = inspectWindowsCATrust(caCertPath, windowsOptions);
          if (windows.state !== "trusted") {
            throw new Error(
              windows.error ?? "certutil did not add the portless CA to the Windows Root store"
            );
          }
        }
      } else if (process.platform === "win32") {
        trustWindowsCA(caCertPath);
        const windows = inspectWindowsCATrust(caCertPath);
        if (windows.state !== "trusted") {
          throw new Error(
            windows.error ?? "certutil did not add the portless CA to the Windows Root store"
          );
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

  if (process.platform === "linux" && stores.system === "trusted") {
    const browser = inspectLinuxNSSStore(caCertPem, linux?.envPath);
    if (browser.state === "untrusted") {
      const result = installLinuxNSSStore(caCertPem, linux?.envPath);
      if (result.state === "trusted") {
        stores = { ...stores, browser: "trusted" };
        installed = true;
      } else {
        stores = { ...stores, browser: "untrusted" };
        hint = `Chrome/Chromium NSS trust update failed (${result.error ?? "certutil failed"}). Fix the NSS database error and run: portless trust`;
      }
    } else if (browser.state === "unavailable") {
      stores = { ...stores, browser: "unavailable" };
      hint = browser.hint ?? nssInstallHint();
    } else {
      stores = { ...stores, browser: browser.state };
    }
  }

  return { state: installed ? "installed" : "trusted", stores, ...(hint ? { hint } : {}) };
}

/** Whether a previous CA removal still needs the distro trust cache refresh. */
export function isCATrustRefreshPending(stateDir: string): boolean {
  const opened = openTrustedStateDir(stateDir);
  if (opened.handle === null) return false;
  try {
    return opened.handle.hasRegularFile(CA_TRUST_REFRESH_PENDING);
  } finally {
    opened.handle.close();
  }
}

/** Check whether the current CA or any previous macOS CA remains in a trust store. */
export function hasRemainingCATrust(
  stateDir: string,
  options?: { linux?: LinuxCATrustOptions; macos?: MacOSKeychainOptions }
): boolean {
  if (isCATrustRefreshPending(stateDir)) return true;
  if (!fileExists(path.join(stateDir, CA_CERT_FILE))) return false;

  const { stores } = inspectTrust(stateDir, options);
  if (
    stores.system === "trusted" ||
    stores.system === "unavailable" ||
    stores.browser === "trusted" ||
    stores.browser === "unavailable"
  ) {
    return true;
  }
  if (process.platform === "darwin") {
    const { certs, errors } = listMacOSKeychainCAs(options?.macos);
    return errors.length > 0 || certs.length > 0;
  }
  return false;
}

/** Remove the portless CA from the trust stores. On macOS, also remove previous portless CAs. */
export function untrustCA(
  stateDir: string,
  options?: { macos?: MacOSKeychainOptions }
): { removed: boolean; error?: string } {
  let canonicalStateDir = stateDir;
  try {
    canonicalStateDir = fs.realpathSync(stateDir);
  } catch {
    canonicalStateDir = stateDir;
  }
  const caCertPath = path.join(stateDir, CA_CERT_FILE);
  if (!fileExists(caCertPath)) {
    clearTrustMarkerIn(canonicalStateDir);
    if (canonicalStateDir !== stateDir) clearTrustMarkerIn(stateDir);
    return { removed: true };
  }

  const runningInWSL = isWSL();
  const runRemoval = (): { removed: boolean; error?: string } => {
    let result: { removed: boolean; error?: string };
    if (process.platform === "darwin") {
      result = untrustCAMacOS(caCertPath, options?.macos);
    } else if (process.platform === "linux") {
      result = runningInWSL ? untrustCAWSL(stateDir, caCertPath) : untrustCALinux(stateDir);
      const nss = removeLinuxNSSStore(caCertPath);
      if (!nss.removed) {
        const combined = [result.error, nss.error].filter(Boolean).join("; ");
        result = {
          removed: false,
          error: combined || "Could not remove the portless CA from the Chrome NSS store",
        };
      }
    } else if (process.platform === "win32") {
      result = untrustWindowsCA(caCertPath);
    } else {
      result = { removed: false, error: `Unsupported platform: ${process.platform}` };
    }
    if (result.removed) {
      clearTrustMarkerIn(canonicalStateDir);
      if (canonicalStateDir !== stateDir) clearTrustMarkerIn(stateDir);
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
export function untrustCAMacOS(
  caCertPath: string,
  options?: MacOSKeychainOptions
): { removed: boolean; error?: string } {
  const initial = listMacOSKeychainCAs(options);
  const errors = [...initial.errors, ...removeMacOSKeychainCerts(initial.certs, options)];
  if (fileExists(caCertPath)) {
    try {
      const sha256 = readCertificateSha256(fs.readFileSync(caCertPath));
      if (!initial.certs.some((cert) => cert.sha256 === sha256)) {
        removeMacOSTrustSettingsForPem(caCertPath, options, errors);
      }
    } catch (err: unknown) {
      errors.push(trustErrorDetail(err));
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
  if (opened.error !== null) {
    return {
      removed: false,
      error: `Refusing to untrust CA from unsafe state directory: ${stateDir}`,
    };
  }
  const { handle } = opened;
  try {
    return untrustCALinuxWithHandle(handle, options);
  } finally {
    handle.close();
  }
}

function untrustCALinuxWithHandle(
  handle: TrustedStateDir,
  options: LinuxCATrustRemovalOptions
): { removed: boolean; error?: string } {
  const errors: string[] = [];
  let caCertPem: string | null = null;
  try {
    caCertPem = handle.readFile(CA_CERT_FILE)?.toString("utf-8") ?? null;
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  let refreshNeeded = handle.hasRegularFile(CA_TRUST_REFRESH_PENDING);
  const configs = options.configs ?? Object.values(LINUX_CA_TRUST_CONFIGS);
  const activeConfig = options.activeConfig ?? getLinuxCATrustConfig(options.osRelease);
  const runUpdate =
    options.runUpdate ??
    ((command: string) => {
      execFileSync(command, [], { stdio: "pipe", timeout: 30_000 });
    });

  for (const config of configs) {
    if (!linuxTrustSourceMatches(config, caCertPem)) continue;
    try {
      if (!refreshNeeded) {
        handle.writeAtomicFile(CA_TRUST_REFRESH_PENDING, "1\n");
        refreshNeeded = true;
      }
      fs.unlinkSync(path.join(config.certDir, "portless-ca.crt"));
    } catch (err: unknown) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  const bundleTrustedBefore = caCertPem !== null && verifyLinuxTrustBundle(caCertPem, activeConfig);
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

  const bundleStillTrusted = caCertPem !== null && verifyLinuxTrustBundle(caCertPem, activeConfig);
  const sourceStillInstalled = configs.some((config) => linuxTrustSourceMatches(config, caCertPem));

  if (errors.length > 0 || bundleStillTrusted || sourceStillInstalled) {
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

function untrustCAWSL(stateDir: string, caCertPath: string): { removed: boolean; error?: string } {
  const linuxResult = untrustCALinux(stateDir);
  let windowsResult: { removed: boolean; error?: string };

  try {
    windowsResult = untrustWindowsCA(caCertPath, wslWindowsCAStoreOptions());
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
