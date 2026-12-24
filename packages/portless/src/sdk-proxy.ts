import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { inspectProxy, type ProxyInspection } from "./cli-utils.js";
import { PortlessProxyError } from "./sdk-error.js";

/** How long a started proxy gets to answer before registration fails. */
const PROXY_START_TIMEOUT_MS = 60_000;

/** How long a failed start command waits for another process's proxy to answer. */
const PROXY_START_GRACE_MS = 1_000;

/** How often a started proxy is asked whether it is answering yet. */
const PROXY_START_POLL_MS = 100;

/** How long a shutting down proxy gets to stop before registration fails. */
const PROXY_SHUTDOWN_WAIT_MS = 3_000;

/** The CLI entry that ships next to the SDK in the same package. */
export function defaultCliPath(): string {
  return fileURLToPath(new URL("./cli.js", import.meta.url));
}

/**
 * Run `portless proxy start` from the CLI at `cliPath` and wait for the
 * command to finish. Stdout goes to stderr so a dev server's own output stream
 * stays clean, and stdin stays attached so sudo can prompt for a privileged
 * port.
 */
export async function startProxyProcess(cliPath: string): Promise<void> {
  const child = spawn(process.execPath, [cliPath, "proxy", "start"], {
    stdio: ["inherit", 2, "inherit"],
  });
  const outcome = await new Promise<{ code: number | null; error?: Error }>((resolve) => {
    child.once("error", (error) => resolve({ code: null, error }));
    child.once("exit", (code) => resolve({ code }));
  });
  if (outcome.error) {
    throw new PortlessProxyError(`Could not start the portless proxy: ${outcome.error.message}`);
  }
  if (outcome.code !== 0) {
    throw new PortlessProxyError(
      `The portless proxy did not start (exit code ${String(outcome.code)}). Run "portless proxy start" to see why.`
    );
  }
}

/**
 * How the SDK finds and starts the proxy. Internal: tests replace these
 * fields, and the published `portless/sdk` entry does not expose them.
 */
export const sdkProxyControl: {
  inspect: () => Promise<ProxyInspection>;
  startProxy: () => Promise<void>;
  cliPath: string;
} = {
  inspect: () => inspectProxy(),
  startProxy: () => startProxyProcess(sdkProxyControl.cliPath),
  cliPath: defaultCliPath(),
};

/** The one proxy start this process is waiting on, shared by concurrent callers. */
let pendingProxyStart: Promise<void> | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Start the proxy once, even when several registrations ask at the same time. */
function startProxyOnce(): Promise<void> {
  if (!pendingProxyStart) {
    pendingProxyStart = sdkProxyControl.startProxy().finally(() => {
      pendingProxyStart = null;
    });
  }
  return pendingProxyStart;
}

/** Poll the proxy until it answers or the budget runs out. */
async function waitForRunning(timeoutMs: number): Promise<ProxyInspection | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const inspection = await sdkProxyControl.inspect();
    if (inspection.running) return inspection;
    if (Date.now() >= deadline) return null;
    await sleep(PROXY_START_POLL_MS);
  }
}

/** Whether the proxy answers right now. */
export async function isSdkProxyRunning(): Promise<boolean> {
  return (await sdkProxyControl.inspect()).running;
}

/** Wait for a shutting down proxy to stop listening. */
export async function waitForProxyStop(): Promise<boolean> {
  const deadline = Date.now() + PROXY_SHUTDOWN_WAIT_MS;
  for (;;) {
    if (!(await isSdkProxyRunning())) return true;
    if (Date.now() >= deadline) return false;
    await sleep(PROXY_START_POLL_MS);
  }
}

/** The running proxy, starting one when it is absent and `mayStart` allows it. */
export async function ensureProxy(mayStart: boolean): Promise<ProxyInspection> {
  const inspection = await sdkProxyControl.inspect();
  if (inspection.running) return inspection;
  if (!mayStart) {
    throw new PortlessProxyError(
      'No portless proxy is running. Start one with "portless proxy start", or leave startProxy enabled.'
    );
  }
  let startError: Error | null = null;
  try {
    await startProxyOnce();
  } catch (err) {
    startError = err instanceof Error ? err : new Error(String(err));
  }
  // Another process can start the proxy while this one's start command fails,
  // so look again before reporting the start error.
  const started = await waitForRunning(startError ? PROXY_START_GRACE_MS : PROXY_START_TIMEOUT_MS);
  if (started) return started;
  if (startError) throw startError;
  throw new PortlessProxyError(
    'The portless proxy did not answer. Run "portless proxy start" to see why.'
  );
}
