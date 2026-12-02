import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { X509Certificate } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { encode, renderUnicodeCompact } from "uqr";
import { ensureCerts } from "./certs.js";
import {
  createDeviceTrustHandler,
  detectDevicePlatform,
  readDeviceCA,
  renderTerminalQr,
  serveDeviceTrust,
  startDeviceTrustServer,
  type DeviceCA,
} from "./lan.js";

vi.mock("./lan-ip.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lan-ip.js")>();
  return { ...actual, getLocalNetworkIp: vi.fn(async () => "127.0.0.1") };
});

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15";
const ANDROID = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/131.0 Mobile";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
const TOKEN = "test-token";

let stateDir: string;
let ca: DeviceCA;
let server: http.Server;
let origin: string;

beforeAll(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-device-"));
  ensureCerts(stateDir);
  ca = readDeviceCA(stateDir);
  server = http.createServer(createDeviceTrustHandler(ca, TOKEN));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("detectDevicePlatform", () => {
  it.each([
    ["an iPhone", IPHONE, "ios"],
    ["an iPad", "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)", "ios"],
    ["an iPod", "Mozilla/5.0 (iPod touch)", "ios"],
    ["an Android phone", ANDROID, "android"],
    ["a Mac", MAC, "other"],
    ["no user agent", undefined, "other"],
  ])("detects %s as %s", (_device, userAgent, platform) => {
    expect(detectDevicePlatform(userAgent)).toBe(platform);
  });
});

describe("renderTerminalQr", () => {
  const url = "http://192.168.1.20:4321/token/";
  const size = encode(url, { border: 2 }).size;

  it("draws two module rows per line, one cell per module, black on white", () => {
    const rendered = renderTerminalQr(url, true);
    const lines = rendered.split("\n");
    expect(lines).toHaveLength(Math.ceil(size / 2));
    expect(rendered).toContain("\x1b[40m ");
    expect(rendered).toContain("\x1b[107m ");
    expect(rendered).toContain("\x1b[30;107m");
    for (const line of lines) {
      expect(stripVTControlCharacters(line)).toHaveLength(size);
      expect(line).not.toContain("\u2588");
      expect(line.endsWith("\x1b[0m")).toBe(true);
    }
  });

  it("falls back to plain half blocks without color", () => {
    expect(renderTerminalQr(url, false)).toBe(renderUnicodeCompact(url, { border: 2 }));
  });
});

describe("readDeviceCA", () => {
  it("reads the CA certificate and its fingerprint", () => {
    const cert = new X509Certificate(fs.readFileSync(path.join(stateDir, "ca.pem")));
    expect(ca.name).toBe("portless Local CA");
    expect(ca.fingerprint).toBe(cert.fingerprint256);
    expect(ca.der.equals(cert.raw)).toBe(true);
    const certOnlyDir = fs.mkdtempSync(path.join(os.tmpdir(), "portless-cert-only-"));
    try {
      fs.writeFileSync(
        path.join(certOnlyDir, "ca.pem"),
        `${ca.pem}\n-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----\n`
      );
      const parsed = readDeviceCA(certOnlyDir);
      expect(parsed).toEqual(ca);
      expect(parsed.pem).not.toContain("PRIVATE KEY");
    } finally {
      fs.rmSync(certOnlyDir, { recursive: true, force: true });
    }
  });
});

describe("createDeviceTrustHandler", () => {
  it.each([
    ["an iPhone", IPHONE, "portless-ca.cer", "Certificate Trust Settings"],
    ["an Android phone", ANDROID, "portless-ca.crt", "CA certificate"],
    ["a Mac", MAC, "portless-ca.pem", "Always Trust"],
  ])("serves %s the steps for its platform", async (_device, userAgent, file, step) => {
    const res = await fetch(`${origin}/${TOKEN}/`, { headers: { "user-agent": userAgent } });
    const page = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(page).toContain(`class="button" href="/${TOKEN}/${file}"`);
    expect(page).toContain(step);
    expect(page).toContain(ca.fingerprint.replaceAll(":", ":<wbr>"));
  });

  it.each([
    ["portless-ca.cer", "application/x-x509-ca-cert", null],
    ["portless-ca.crt", "application/x-x509-ca-cert", 'attachment; filename="portless-ca.crt"'],
    ["portless-ca.pem", "application/x-pem-file", 'attachment; filename="portless-ca.pem"'],
  ])("serves %s as %s", async (file, type, disposition) => {
    const res = await fetch(`${origin}/${TOKEN}/${file}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(type);
    expect(res.headers.get("content-disposition")).toBe(disposition);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const head = await fetch(`${origin}/${TOKEN}/${file}`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe(type);
    expect(await head.text()).toBe("");
  });

  it("serves page headers without a body for HEAD", async () => {
    const res = await fetch(`${origin}/${TOKEN}/`, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.text()).toBe("");
  });

  it("serves the certificate, never the key", async () => {
    const cer = Buffer.from(
      await (await fetch(`${origin}/${TOKEN}/portless-ca.cer`)).arrayBuffer()
    );
    expect(cer.equals(ca.der)).toBe(true);
    const der = Buffer.from(
      await (await fetch(`${origin}/${TOKEN}/portless-ca.crt`)).arrayBuffer()
    );
    expect(der.equals(ca.der)).toBe(true);
    const pem = await (await fetch(`${origin}/${TOKEN}/portless-ca.pem`)).text();
    expect(pem).toBe(ca.pem);
    expect(pem).not.toContain("PRIVATE KEY");
  });

  it.each([
    ["/", "GET", 404],
    ["/portless-ca.pem", "GET", 404],
    ["/wrong-token/portless-ca.pem", "GET", 404],
    [`/${TOKEN}/portless-ca.mobileconfig`, "GET", 404],
    [`/${TOKEN}/ca-key.pem`, "GET", 404],
    [`/${TOKEN}/`, "POST", 405],
  ])("answers %s %s with %i", async (pathname, method, status) => {
    expect((await fetch(`${origin}${pathname}`, { method })).status).toBe(status);
  });

  it("returns 400 for a malformed request URL instead of throwing", () => {
    const handler = createDeviceTrustHandler(ca, TOKEN);
    let status = 0;
    let body = "";
    const req = { method: "GET", url: "http://[", headers: {} } as http.IncomingMessage;
    const res = {
      writeHead(code: number) {
        status = code;
        return this;
      },
      end(chunk?: string) {
        body = chunk ?? "";
      },
    } as unknown as http.ServerResponse;
    handler(req, res);
    expect(status).toBe(400);
    expect(body).toBe("Bad request");
  });

  it("returns the allowed methods for unsupported requests", async () => {
    const res = await fetch(`${origin}/${TOKEN}/`, { method: "POST" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD");
  });

  it("reports successful requests with the file and user agent", async () => {
    const served: [string, string | undefined][] = [];
    const handler = createDeviceTrustHandler(ca, TOKEN, (file, agent) =>
      served.push([file, agent])
    );
    const local = http.createServer(handler);
    await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(local.address() as { port: number }).port}/${TOKEN}/`;
    await fetch(base, { headers: { "user-agent": IPHONE } });
    await fetch(`${base}portless-ca.crt`, { headers: { "user-agent": ANDROID } });
    await fetch(`${base}missing`);
    await new Promise((resolve) => local.close(resolve));
    expect(served).toEqual([
      ["", IPHONE],
      ["portless-ca.crt", ANDROID],
    ]);
  });
});

function stepsText(page: string): string {
  const match = /<ol class="steps">[\s\S]*?<\/ol>/.exec(page);
  if (!match) throw new Error("device trust page has no steps list");
  return match[0]
    .replace(/<[^>]+>/g, " ")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
    .replace(/\s+/g, " ");
}

async function stepsFor(userAgent: string): Promise<string> {
  const page = await (
    await fetch(`${origin}/${TOKEN}/`, { headers: { "user-agent": userAgent } })
  ).text();
  return stepsText(page);
}

describe("device trust verification guidance", () => {
  it("tells iPhone users to confirm one certificate, verify the fingerprint, and stop on mismatch", async () => {
    const steps = await stepsFor(IPHONE);
    expect(steps).toMatch(/only one certificate/);
    expect(steps).toMatch(/no VPN or other payloads/);
    expect(steps).toContain("More Details");
    expect(steps).toMatch(/SHA-256 fingerprint with the terminal/);
    expect(steps).toMatch(/stop without installing/i);
    expect(steps).toMatch(/cannot be verified/);
    expect(steps.indexOf("SHA-256 fingerprint")).toBeLessThan(steps.indexOf("tap Install"));
  });

  it("tells Android users to verify before installing and remove the certificate on failure", async () => {
    const steps = await stepsFor(ANDROID);
    const verifyIndex = steps.indexOf("openssl x509 -inform DER");
    const installIndex = steps.indexOf("Install anyway");
    expect(verifyIndex).toBeGreaterThanOrEqual(0);
    expect(installIndex).toBeGreaterThan(verifyIndex);
    expect(steps).toMatch(/stop without installing/i);
    expect(steps).toMatch(/does not match or cannot be verified/);
    expect(steps).toMatch(/post-install/);
    expect(steps).toContain("Trusted credentials > User");
    expect(steps).toMatch(/remove it immediately/);
  });

  it("tells Mac users to check the fingerprint before Always Trust and delete the file on failure", async () => {
    const steps = await stepsFor(MAC);
    expect(steps).toContain("openssl x509");
    expect(steps).toContain("Keychain Access");
    expect(steps).toContain("Certificates");
    expect(steps).toContain("Details");
    const shaIndex = steps.indexOf("SHA-256");
    const trustIndex = steps.indexOf("Always Trust");
    expect(shaIndex).toBeGreaterThanOrEqual(0);
    expect(trustIndex).toBeGreaterThan(shaIndex);
    expect(steps).toContain("the terminal");
    expect(steps).toMatch(/stop and delete the file/);
  });

  it("prints the fingerprint and warns before trusting when serving the device page", async () => {
    const logs: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    const controller = new AbortController();
    const done = serveDeviceTrust(stateDir, { signal: controller.signal });
    try {
      await vi.waitFor(() => {
        expect(logs.some((line) => line.startsWith("Serving for ten minutes"))).toBe(true);
      });
    } finally {
      controller.abort();
      try {
        await expect(done).resolves.toBe(true);
      } finally {
        log.mockRestore();
      }
    }
    const output = logs.join("\n");
    expect(output).toContain(`SHA-256 ${ca.fingerprint}`);
    expect(output).toContain("installs only this one certificate");
    expect(output).toContain("no VPN or other configuration payloads on iOS");
    expect(output).toContain("without relying on the webpage alone");
    expect(output).toContain("stop and remove the certificate from the device");
  });
});

describe("startDeviceTrustServer", () => {
  it("binds strictly to the resolved IP rather than 0.0.0.0 and stops idempotently", async () => {
    const started = await startDeviceTrustServer(stateDir, {
      resolveIp: async () => "127.0.0.1",
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    try {
      expect(started.ip).toBe("127.0.0.1");
      expect(started.url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${started.port}/[^/]+/$`));
      const res = await fetch(`${started.url}portless-ca.pem`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(ca.pem);
    } finally {
      await Promise.all([started.stop(), started.stop()]);
      await started.stop();
    }

    await expect(fetch(started.url)).rejects.toThrow();
  });

  it("returns no-lan-ip when no LAN address is available", async () => {
    const result = await startDeviceTrustServer(stateDir, {
      resolveIp: async () => null,
    });
    expect(result).toEqual({
      ok: false,
      code: "no-lan-ip",
      message: "No LAN address found for a device to reach.",
    });
  });

  it("returns bind-failed when the resolved IP cannot be bound locally", async () => {
    const result = await startDeviceTrustServer(stateDir, {
      resolveIp: async () => "192.0.2.1",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("bind-failed");
    expect(result.message).toContain("192.0.2.1");
  });
});
