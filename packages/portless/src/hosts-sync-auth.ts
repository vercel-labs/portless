import * as crypto from "node:crypto";
import { openTrustedStateDir, withEnsuredStateDir } from "./state-dir.js";

export const HOSTS_SYNC_AUTH_FILE = "proxy.hosts-sync-token";
export const HOSTS_SYNC_AUTH_TEMP_FILE = `${HOSTS_SYNC_AUTH_FILE}.tmp`;
export const HOSTS_SYNC_AUTH_HEADER = "x-portless-hosts-sync-token";
export const HOSTS_SYNC_AUTH_CHALLENGE_HEADER = "x-portless-hosts-sync-challenge";
export const HOSTS_SYNC_AUTH_PROOF_HEADER = "x-portless-hosts-sync-proof";

const HOSTS_SYNC_AUTH_PATTERN = /^[a-f0-9]{64}$/;
const HOSTS_SYNC_AUTH_MAX_BYTES = 1024;

export function isValidHostsSyncToken(value: string): boolean {
  return HOSTS_SYNC_AUTH_PATTERN.test(value);
}

export function generateHostsSyncToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

export const generateHostsSyncChallenge = generateHostsSyncToken;

export function createHostsSyncProof(token: string, challenge: string): string | null {
  if (!isValidHostsSyncToken(token) || !HOSTS_SYNC_AUTH_PATTERN.test(challenge)) return null;
  return crypto.createHmac("sha256", token).update(challenge).digest("hex");
}

export function writeHostsSyncToken(dir: string, token: string): boolean {
  if (!isValidHostsSyncToken(token)) return false;
  try {
    withEnsuredStateDir(dir, (handle) =>
      handle.writeAtomicFile(HOSTS_SYNC_AUTH_FILE, token, 0o600)
    );
    return true;
  } catch {
    return false;
  }
}

export function readHostsSyncToken(dir: string): string | null {
  const opened = openTrustedStateDir(dir);
  if (opened.handle === null) return null;
  try {
    const content = opened.handle.readFile(HOSTS_SYNC_AUTH_FILE, {
      maxBytes: HOSTS_SYNC_AUTH_MAX_BYTES,
    });
    const token = content?.toString("utf-8").trim() ?? "";
    return isValidHostsSyncToken(token) ? token : null;
  } catch {
    return null;
  } finally {
    opened.handle.close();
  }
}

export function removeHostsSyncToken(dir: string): void {
  const opened = openTrustedStateDir(dir);
  if (opened.handle === null) return;
  try {
    opened.handle.removeFile(HOSTS_SYNC_AUTH_FILE);
    opened.handle.removeFile(HOSTS_SYNC_AUTH_TEMP_FILE);
  } finally {
    opened.handle.close();
  }
}
