import { GEIST_SANS_400, GEIST_SANS_500, GEIST_MONO_400, GEIST_PIXEL } from "./fonts.js";
import type { ProxyPageContext, RouteInfo } from "./types.js";
import { escapeHtml, formatUptime, formatUrl } from "./utils.js";

const ARROW_SVG =
  '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M6.5 3.5L11 8l-4.5 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/** Route count above which the 404 page offers a hostname filter. */
const FILTER_THRESHOLD = 5;

// Revealed by the filter script; stay hidden when scripting is unavailable.
const FILTER_CONTROLS =
  '<div class="filter" hidden><input type="search" placeholder="Filter apps" autocomplete="off" aria-label="Filter apps by hostname"><button type="button" aria-pressed="false">Newest first</button></div>';
const FILTER_NO_MATCH = '<p class="empty" role="status" hidden>No apps match.</p>';

/** Static inline script for the hostname filter. Interpolates no request or route data. */
const FILTER_SCRIPT = `(function () {
  var bar = document.querySelector(".filter");
  var input = bar.querySelector("input");
  var list = document.querySelector(".card");
  var sort = bar.querySelector("button");
  var rows = document.querySelectorAll(".card > li");
  var none = document.querySelector(".empty[role=status]");
  function apply() {
    var query = input.value.trim().toLowerCase();
    var shown = 0;
    rows.forEach(function (row) {
      var hit = row.querySelector(".name").textContent.toLowerCase().includes(query);
      row.hidden = !hit;
      if (hit) shown++;
    });
    none.hidden = shown > 0;
  }
  input.addEventListener("input", apply);
  sort.addEventListener("click", function () {
    list.append(...[...list.children].reverse());
    sort.setAttribute("aria-pressed", sort.getAttribute("aria-pressed") !== "true");
  });
  apply();
  bar.hidden = false;
})();`;

/**
 * Static inline script that reloads the page once the app answers. Interpolates
 * no request or route data. Polls with HEAD and reloads once the status changes
 * (404 to starting) or a response arrives without the X-Portless-Waiting
 * header, backing off to 5s and pausing in hidden tabs. Redirects are not
 * followed: an app that redirects to a cross-origin login page would reject
 * the fetch and keep the tab waiting, while the opaque redirect reloads it.
 */
const WAIT_SCRIPT = `(function () {
  var hint = document.querySelector("[data-wait]");
  var dots = document.querySelector("[data-dots]");
  if (dots && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    var frames = [".", "..", "..."];
    var frame = 0;
    setInterval(function () {
      dots.textContent = frames[++frame % frames.length];
    }, 400);
  }
  if (!window.fetch) return;
  hint.hidden = false;
  var delay = 1000;
  function check() {
    if (document.hidden) {
      document.addEventListener("visibilitychange", check, { once: true });
      return;
    }
    fetch(location.href, {
      method: "HEAD",
      cache: "no-store",
      redirect: "manual",
      headers: { accept: "text/html" },
    })
      .then(function (res) {
        var same = String(res.status) === hint.getAttribute("data-wait");
        if (same && res.headers.has("x-portless-waiting")) schedule();
        else location.reload();
      }, schedule);
  }
  function schedule() {
    delay = Math.min(delay * 1.5, 5000);
    setTimeout(check, delay);
  }
  setTimeout(check, delay);
})();`;

// Hidden until the wait script runs, so a page without scripting reads as before.
function renderWaitHint(status: 404 | 503, text: string): string {
  return `<p class="hint" data-wait="${status}" role="status" hidden>${escapeHtml(text)}</p><script>${WAIT_SCRIPT}</script>`;
}

const PAGE_STYLES = `
  @font-face {
    font-family: 'Geist';
    src: url('${GEIST_SANS_400}') format('woff2');
    font-weight: 400;
    font-display: swap;
  }
  @font-face {
    font-family: 'Geist';
    src: url('${GEIST_SANS_500}') format('woff2');
    font-weight: 500;
    font-display: swap;
  }
  @font-face {
    font-family: 'Geist Mono';
    src: url('${GEIST_MONO_400}') format('woff2');
    font-weight: 400;
    font-display: swap;
  }
  @font-face {
    font-family: 'Geist Pixel';
    src: url('${GEIST_PIXEL}') format('woff2');
    font-weight: 400;
    font-display: swap;
  }
  *, *::before, *::after { margin: 0; padding: 0; box-sizing: border-box; }
  :root {
    --bg: #fff;
    --fg: #171717;
    --border: #eaeaea;
    --surface: #fafafa;
    --text-2: #666;
    --text-3: #a1a1a1;
    --accent: #0070f3;
    --font-sans: 'Geist', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
    --font-mono: 'Geist Mono', 'SFMono-Regular', Menlo, Monaco, Consolas, monospace;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #000;
      --fg: #ededed;
      --border: rgba(255,255,255,0.1);
      --surface: #111;
      --text-2: #888;
      --text-3: #666;
      --accent: #3291ff;
    }
  }
  html { height: 100%; }
  body {
    font-family: var(--font-sans);
    background: var(--bg);
    color: var(--fg);
    min-height: 100%;
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
  }
  .page {
    min-height: 100vh;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 32px 24px;
  }
  .hero {
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .hero h1 {
    font-family: 'Geist Pixel', var(--font-mono);
    font-size: clamp(80px, 15vw, 144px);
    font-weight: 400;
    line-height: 1;
    letter-spacing: -0.04em;
    color: var(--fg);
  }
  .hero h2 {
    font-size: 13px;
    font-weight: 400;
    color: var(--text-3);
    margin-top: 16px;
    text-transform: uppercase;
    letter-spacing: 0.15em;
  }
  .content {
    margin-top: 56px;
    width: 100%;
    max-width: 480px;
  }
  .desc {
    font-size: 14px;
    color: var(--text-2);
    text-align: center;
    line-height: 1.7;
  }
  .desc strong {
    color: var(--fg);
    font-weight: 500;
  }
  .section { margin-top: 32px; }
  .label {
    font-size: 12px;
    font-weight: 500;
    color: var(--text-3);
    text-transform: uppercase;
    letter-spacing: 0.1em;
    margin-bottom: 10px;
  }
  .card {
    list-style: none;
    border: 1px solid var(--border);
    border-radius: 12px;
    overflow: hidden;
  }
  .card > li:not([hidden]) ~ li:not([hidden]) {
    border-top: 1px solid var(--border);
  }
  .card-link {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 14px 16px;
    text-decoration: none;
    color: inherit;
    transition: background 0.15s ease;
  }
  .card-link:hover { background: var(--surface); }
  .card-link .name {
    font-size: 14px;
    font-weight: 500;
    transition: color 0.15s ease;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .card-link:hover .name { color: var(--accent); }
  .card-link .meta {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .card-link .uptime {
    font-size: 13px;
    color: var(--text-3);
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .card-link .port {
    font-family: var(--font-mono);
    font-size: 13px;
    color: var(--text-3);
  }
  .card-link .arrow {
    color: var(--text-3);
    display: flex;
    transition: transform 0.2s ease, color 0.2s ease;
  }
  .card-link:hover .arrow {
    transform: translateX(2px);
    color: var(--text-2);
  }
  .filter { display: flex; gap: 8px; margin-bottom: 10px; }
  .filter[hidden] { display: none; }
  .filter input {
    flex: 1;
    min-width: 0;
    font: inherit;
    font-size: 14px;
    color: var(--fg);
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px 12px;
  }
  .filter input::placeholder { color: var(--text-3); }
  .filter button {
    font: inherit;
    font-size: 14px;
    color: var(--text-2);
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px 12px;
    cursor: pointer;
    white-space: nowrap;
  }
  .filter button[aria-pressed="true"] {
    color: var(--accent);
    background: var(--surface);
    border-color: var(--accent);
  }
  .filter input:focus-visible,
  .filter button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
  .terminal {
    font-family: var(--font-mono);
    font-size: 13px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px 20px;
    line-height: 1.7;
    color: var(--fg);
  }
  .terminal .prompt {
    color: var(--text-3);
    user-select: none;
  }
  pre.terminal { white-space: pre-wrap; }
  .empty {
    font-size: 14px;
    color: var(--text-3);
    text-align: center;
    padding: 32px 0;
  }
  .button {
    display: block;
    text-align: center;
    font-size: 14px;
    font-weight: 500;
    color: var(--bg);
    background: var(--fg);
    border-radius: 8px;
    padding: 12px 16px;
    text-decoration: none;
  }
  .button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .steps {
    list-style: none;
    counter-reset: step;
    border: 1px solid var(--border);
    border-radius: 12px;
  }
  .steps > li {
    counter-increment: step;
    position: relative;
    padding: 14px 16px 14px 48px;
    font-size: 14px;
    line-height: 1.6;
    color: var(--text-2);
  }
  .steps > li + li { border-top: 1px solid var(--border); }
  .steps > li::before {
    content: counter(step);
    position: absolute;
    left: 16px;
    top: 14px;
    font-family: var(--font-mono);
    font-size: 13px;
    color: var(--text-3);
  }
  .steps strong { color: var(--fg); font-weight: 500; }
  .steps .button { margin: 2px 0 10px; }
  .formats {
    font-size: 13px;
    color: var(--text-3);
    text-align: center;
  }
  .formats a { color: var(--text-2); }
  .waiting { position: relative; }
  .dots { position: absolute; left: 100%; }
  .hint { margin-top: 10px; font-size: 13px; color: var(--text-3); text-align: center; }
  .footer {
    margin-top: 64px;
    font-size: 11px;
    color: var(--text-3);
    font-family: var(--font-mono);
    letter-spacing: 0.08em;
  }
`;

function appendRequestPath(baseUrl: string, path: string): string {
  return path.startsWith("/") && path !== "/" ? `${baseUrl}${path}` : baseUrl;
}

function renderRoutesSection(
  routes: readonly RouteInfo[],
  options: { proxyPort: number; tls: boolean; path?: string }
): string {
  const { proxyPort, tls, path } = options;
  if (routes.length === 0) return '<p class="empty">No apps running.</p>';

  const now = Date.now();
  const filterable = routes.length > FILTER_THRESHOLD;
  const items = routes
    .map((route) => {
      const baseUrl = formatUrl(route.hostname, proxyPort, tls);
      const url = escapeHtml(path === undefined ? baseUrl : appendRequestPath(baseUrl, path));
      const age = formatUptime(route.registeredAt, now);
      const label = route.pid === 0 ? "alias" : age && `up ${age}`;
      const uptimeHtml = label ? `<span class="uptime">${label}</span>` : "";
      return `<li><a href="${url}" class="card-link"><span class="name">${escapeHtml(route.hostname)}</span><span class="meta">${uptimeHtml}<code class="port">${route.upstream?.tls ? "https" : "http"}://127.0.0.1:${escapeHtml(String(route.port))}</code><span class="arrow">${ARROW_SVG}</span></span></a></li>`;
    })
    .join("");
  return `<div class="section"><p class="label">Active apps</p>${filterable ? FILTER_CONTROLS : ""}<ul class="card">${items}</ul>${filterable ? FILTER_NO_MATCH : ""}</div>${filterable ? `<script>${FILTER_SCRIPT}</script>` : ""}`;
}

function stripTldSuffix(hostname: string, tlds: readonly string[]): string {
  const trimmed = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
  const normalizedHost = trimmed.toLowerCase();
  const matchedSuffix = tlds
    .map((tld) => `.${tld}`)
    .filter(
      (suffix) => suffix.length < trimmed.length && normalizedHost.endsWith(suffix.toLowerCase())
    )
    .sort((a, b) => b.length - a.length)[0];
  return matchedSuffix ? trimmed.slice(0, -matchedSuffix.length) : trimmed;
}

function renderTerminal(command: string): string {
  return `<div class="section"><div class="terminal"><span class="prompt">$ </span>${escapeHtml(command)}</div></div>`;
}

const ERROR_STATUS_TEXT = {
  404: "Not Found",
  408: "Request Timeout",
  421: "Misdirected Request",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
  508: "Loop Detected",
};

/** Render a built-in HTML page for the given proxy page context. */
export function renderPage(context: ProxyPageContext): string {
  const { status, host, path, routes, proxyPort, tls, tlds, message, hops } = context;
  const primaryTld = tlds[0] ?? "localhost";
  switch (status) {
    case 200: {
      const protocolLabel = tls ? "HTTPS" : "HTTP";
      const tldDisplay = (tlds.length > 0 ? tlds : ["localhost"]).map((t) => `.${t}`).join(", ");
      const routeCountText =
        routes.length === 0
          ? "No active routes"
          : routes.length === 1
            ? "1 active route"
            : `${routes.length} active routes`;
      const terminal = routes.length === 0 ? renderTerminal("portless myapp your-command") : "";
      return renderBrandedPage(
        "portless",
        "portless",
        "Dashboard",
        `<div class="content"><p class="desc">${protocolLabel} on port ${proxyPort} &middot; TLD: ${escapeHtml(tldDisplay)} &middot; ${routeCountText}</p>${renderRoutesSection(routes, { proxyPort, tls })}${terminal}</div>`
      );
    }
    case 404:
      return renderErrorPage(
        status,
        `<p class="desc">No app registered for <strong>${escapeHtml(host)}</strong></p>${renderWaitHint(status, "This page reloads when an app starts here.")}${renderRoutesSection(routes, { proxyPort, tls, path })}${renderTerminal(`portless ${stripTldSuffix(host, tlds)} your-command`)}`
      );
    case 408:
      return renderMessagePage(status, message ?? "The request body timed out before completing.");
    case 508:
      return renderErrorPage(
        status,
        `<p class="desc">This request has passed through portless ${hops ?? 0} times. This usually means a dev server (Vite, webpack, etc.) is proxying requests back through portless without rewriting the Host header.</p><div class="section"><p class="label">Fix: add changeOrigin to your proxy config</p><pre class="terminal">proxy: {
  "/api": {
    target: "${tls ? "https" : "http"}://&lt;backend&gt;.${escapeHtml(primaryTld)}${tls ? "" : ":&lt;port&gt;"}",
    changeOrigin: true,
  },
}</pre></div>`
      );
    case 421:
      return renderMessagePage(
        status,
        message ?? `DNS sent ${host} to this computer. This is not the real site.`
      );
    case 502:
      return renderMessagePage(status, message ?? "The target app may not be running.");
    case 503:
      // A normal boot, not a failure: keep the 503 for clients, show no error.
      if (context.code === "ECONNREFUSED") {
        return renderBrandedPage(
          "Starting",
          '<span class="waiting">Starting<span class="dots" data-dots>...</span></span>',
          "Waiting for the app",
          `<div class="content"><p class="desc"><strong>${escapeHtml(host)}</strong></p>${renderWaitHint(status, "This page reloads when it responds.")}</div>`
        );
      }
      return renderMessagePage(status, message ?? "The target app is temporarily unavailable.");
    case 504:
      return renderMessagePage(status, message ?? "The target app took too long to respond.");
  }
}

function renderMessagePage(status: 408 | 421 | 502 | 503 | 504, message: string): string {
  return renderErrorPage(status, `<p class="desc">${escapeHtml(message)}</p>`);
}

function renderErrorPage(status: keyof typeof ERROR_STATUS_TEXT, body: string): string {
  const statusText = ERROR_STATUS_TEXT[status];
  return renderBrandedPage(
    `${status} - ${statusText}`,
    String(status),
    statusText,
    `<div class="content">${body}</div>`
  );
}

/** Render a branded page. Escape text arguments before passing them. */
export function renderBrandedPage(
  title: string,
  heading: string,
  subheading: string,
  body: string
): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<style>${PAGE_STYLES}</style>
</head>
<body>
<div class="page">
<div class="hero"><h1>${heading}</h1><h2>${subheading}</h2></div>
${body}
<p class="footer">portless</p>
</div>
</body>
</html>`;
}
