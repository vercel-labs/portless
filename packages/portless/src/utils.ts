import * as fs from "node:fs";
import net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

/** Return whether a socket peer address is on loopback (127.0.0.0/8 or ::1). */
export function isLoopbackPeer(address: string | undefined): boolean {
  if (!address) return false;
  const bare = address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
  return bare === "::1" || bare.startsWith("127.");
}

/**
 * Return `value` as a loopback address portless can bind a backend to, or null.
 * The whole 127.0.0.0/8 block counts, so a backend can use 127.0.0.2 and stay
 * off the addresses other services use, plus IPv6 loopback (::1). Anything
 * else would expose the app on another interface, outside the proxy.
 */
export function parseLoopbackAddress(value: string): string | null {
  const trimmed = value.trim();
  const bare = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  if (bare === "::1") return bare;
  if (!net.isIPv4(bare)) return null;
  return bare.startsWith("127.") ? bare : null;
}

type UserHomeOptions = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  passwdHome?: (username: string) => string | null;
};

function readPasswdHome(username: string): string | null {
  try {
    const passwd = fs.readFileSync("/etc/passwd", "utf-8");
    for (const line of passwd.split("\n")) {
      const fields = line.split(":");
      if (fields[0] === username && fields[5]) return fields[5];
    }
  } catch {
    // Fall back to the platform's conventional home directory.
  }
  return null;
}

/**
 * Resolve the home directory that owns portless state. When sudo changes the
 * effective user to root, retain the invoking user's home so elevated proxy
 * processes and unprivileged app processes share the same route store.
 */
export function resolveUserHome(options: UserHomeOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homedir = options.homedir ?? os.homedir();

  if (platform === "win32") return env.USERPROFILE || homedir;

  const sudoUser = env.SUDO_USER;
  if (!sudoUser || sudoUser === "root") return homedir;

  const home = env.HOME;
  if (home && home !== "/root" && home !== "/var/root") return home;

  const passwdHome = (options.passwdHome ?? readPasswdHome)(sudoUser);
  if (passwdHome) return passwdHome;

  return platform === "darwin"
    ? path.posix.join("/Users", sudoUser)
    : path.posix.join("/home", sudoUser);
}

/**
 * Race both literal loopback addresses and hand off the first connected socket synchronously.
 * Return a cancel function that aborts pending attempts with ABORT_ERR.
 *
 * Pass `address` when the backend listens on one known loopback address, such
 * as 127.0.0.2, so only that address is dialed.
 */
export function createLoopbackConnection(
  port: number,
  callback: (error: NodeJS.ErrnoException | null, socket?: net.Socket) => void,
  address?: string
): () => void {
  // The address reaches this dialer from routes.json, which another process may
  // have written, so validate it here as well: dial only a loopback address and
  // never fall back to the default race for one that is malformed.
  const bindAddress = address === undefined ? undefined : parseLoopbackAddress(address);
  if (address !== undefined && bindAddress === null) {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      callback(
        Object.assign(new Error(`Refusing to dial non-loopback address "${address}"`), {
          code: "EINVAL",
          address,
          port,
          syscall: "connect",
        })
      );
    });
    return () => {
      cancelled = true;
    };
  }

  let settled = false;
  const errors: NodeJS.ErrnoException[] = [];
  const cleanup: ((winner?: net.Socket) => void)[] = [];
  const finish = (error: NodeJS.ErrnoException | null, socket?: net.Socket) => {
    if (settled) return;
    settled = true;
    for (const dispose of cleanup) dispose(socket);
    callback(error, socket);
  };

  // A non-loopback address returned above, so this one is dialable.
  const hosts = address === undefined ? ["127.0.0.1", "::1"] : [bindAddress!];

  queueMicrotask(() => {
    if (settled) return;
    for (const [index, host] of hosts.entries()) {
      const onError = (error: NodeJS.ErrnoException) => {
        if (settled || errors[index]) return;
        errors[index] = error;
        // Sparse entries stay holes, so count the recorded errors instead.
        if (errors.filter(Boolean).length === hosts.length) {
          const message =
            hosts.length === 1
              ? `Connection to ${hosts[0]} failed`
              : "Both loopback connections failed";
          finish(Object.assign(new AggregateError(errors, message), { code: errors[0]!.code }));
        }
      };
      try {
        const socket = net.connect({ host, port, family: net.isIPv6(host) ? 6 : 4 });
        const onConnect = () => finish(null, socket);
        const onClose = () => {
          socket.removeListener("connect", onConnect);
          socket.removeListener("error", onError);
          onError(
            Object.assign(new Error("Connection closed before connecting"), {
              code: "ECONNRESET",
              address: host,
              port,
              syscall: "connect",
            })
          );
        };
        cleanup.push((winner) => {
          socket.removeListener("connect", onConnect);
          if (socket === winner) {
            socket.removeListener("error", onError);
            socket.removeListener("close", onClose);
          } else {
            socket.destroy();
          }
        });
        socket.on("error", onError);
        socket.once("connect", onConnect);
        socket.once("close", onClose);
      } catch (error) {
        onError(error as NodeJS.ErrnoException);
      }
    }
  });

  return () => {
    if (settled) return;
    finish(Object.assign(new Error("The operation was aborted"), { code: "ABORT_ERR" }));
  };
}

/**
 * When running under sudo, fix file ownership so the real user can
 * read/write the file later without sudo. No-op on Windows or when not
 * running as root.
 */
export function fixOwnership(...paths: string[]): void {
  if (process.platform === "win32") return;
  const uid = process.env.SUDO_UID;
  const gid = process.env.SUDO_GID;
  if (!uid || process.getuid?.() !== 0) return;
  for (const p of paths) {
    try {
      const stat = fs.lstatSync(p);
      if (stat.isSymbolicLink()) continue;
      fs.lchownSync(p, parseInt(uid, 10), parseInt(gid || uid, 10));
    } catch {
      // Best-effort
    }
  }
}

/** Type guard for Node.js system errors with an error code. */
export function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return (
    err instanceof Error &&
    "code" in err &&
    typeof (err as Record<string, unknown>).code === "string"
  );
}

/** Return whether a process exists, treating permission denial as alive. */
export function isProcessAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return isErrnoException(err) && err.code === "EPERM";
  }
}

/**
 * Escape HTML special characters to prevent XSS.
 */
export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Parse a port string, returning null unless it is a whole number from 1 to 65535. */
export function parsePort(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const port = Number(trimmed);
  return port >= 1 && port <= 65535 ? port : null;
}

/**
 * Format a URL for the given hostname. Omits the port when it matches the
 * protocol default (80 for HTTP, 443 for HTTPS).
 */
export function formatUrl(hostname: string, proxyPort: number, tls = false): string {
  const proto = tls ? "https" : "http";
  const defaultPort = tls ? 443 : 80;
  return proxyPort === defaultPort
    ? `${proto}://${hostname}`
    : `${proto}://${hostname}:${proxyPort}`;
}

/**
 * Format how long a route has been registered as one compact unit, such as
 * `45s`, `12m`, `2h`, or `3d`. Uses floor rounding. A registration time up to
 * 60 seconds ahead of `now` (clock skew, common on WSL2) shows `0s`. Returns
 * null when there is no usable registration time, so callers can omit uptime.
 */
export function formatUptime(registeredAt: unknown, now: number): string | null {
  if (typeof registeredAt !== "number" || !Number.isFinite(registeredAt) || registeredAt <= 0) {
    return null;
  }
  const elapsedMs = now - registeredAt;
  if (elapsedMs < -60000) return null;
  const seconds = Math.floor(Math.max(elapsedMs, 0) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/**
 * Parse and normalize a hostname input for use as a subdomain of the
 * configured TLD. Strips protocol prefixes, validates characters, and
 * appends the TLD suffix if needed.
 */
export function parseHostname(input: string, tld = "localhost"): string {
  const suffix = `.${tld}`;

  // Remove any protocol prefix
  let hostname = input
    .trim()
    .replace(/^https?:\/\//i, "")
    .split("/")[0]
    .toLowerCase();

  // Backward compat: strip default .localhost suffix when switching to a custom TLD
  if (tld !== "localhost" && hostname.endsWith(".localhost")) {
    hostname = hostname.slice(0, -".localhost".length);
  }

  // Validate non-empty
  if (!hostname || hostname === suffix) {
    throw new Error("Hostname cannot be empty");
  }

  // Add TLD suffix if not present
  if (!hostname.endsWith(suffix)) {
    hostname = `${hostname}${suffix}`;
  }

  // Validate hostname characters (letters, digits, hyphens, dots)
  const name = hostname.slice(0, -suffix.length);
  if (name.includes("..")) {
    throw new Error(`Invalid hostname "${name}": consecutive dots are not allowed`);
  }
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(name)) {
    throw new Error(
      `Invalid hostname "${name}": must contain only lowercase letters, digits, hyphens, and dots`
    );
  }

  // Validate per-label length (RFC 1035: max 63 characters per label)
  const labels = name.split(".");
  for (const label of labels) {
    if (label.length > 63) {
      throw new Error(
        `Invalid hostname "${name}": label "${label}" exceeds 63-character DNS limit`
      );
    }
  }

  if (hostname.length > 253) {
    throw new Error(`Invalid hostname "${hostname}": exceeds 253-character DNS limit`);
  }

  return hostname;
}

/** Normalize a hostname input and strip the longest of `tlds` it ends with. */
export function stripTld(input: string, tlds: readonly string[]): string {
  let baseInput = input
    .trim()
    .replace(/^https?:\/\//i, "")
    .split("/")[0]
    .toLowerCase();

  for (const tld of [...tlds].sort((a, b) => b.length - a.length)) {
    const suffix = `.${tld}`;
    if (baseInput.endsWith(suffix)) {
      baseInput = baseInput.slice(0, -suffix.length);
      break;
    }
  }
  return baseInput;
}

/**
 * Parse a hostname input for every configured TLD, or only for the target
 * TLDs. Strips any configured TLD suffix from the input before expanding.
 */
export function parseHostnames(
  input: string,
  tlds: readonly string[] = ["localhost"],
  targetTlds?: readonly string[]
): string[] {
  const uniqueTlds = [...new Set(tlds)];
  const expandTlds = targetTlds?.length
    ? uniqueTlds.filter((tld) => targetTlds.includes(tld))
    : uniqueTlds;
  const baseInput = stripTld(input, uniqueTlds);

  // Skip a TLD that fails for TLD-specific reasons (e.g. app.TLD exceeds the
  // 253-char DNS limit) instead of losing the valid TLDs in the same list.
  // Throw only when no TLD survives, so input-wide errors still surface.
  const hostnames: string[] = [];
  const skipped: string[] = [];
  let firstError: unknown;
  for (const tld of expandTlds) {
    try {
      hostnames.push(parseHostname(baseInput, tld));
    } catch (err) {
      firstError ??= err;
      skipped.push(`"${tld}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (hostnames.length === 0) throw firstError ?? new Error("No usable TLD remains");
  for (const detail of skipped) {
    console.warn(`Warning: skipping TLD ${detail}`);
  }
  return hostnames;
}

export {
  ensureStateDir,
  explainUnsafeStateDir,
  findStateDirProblem,
  isCleanableStateDir,
  isOwnerControlledFile,
  requireStateDir,
  type StateDirProblem,
} from "./state-dir.js";
