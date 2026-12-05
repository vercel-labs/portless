# Changelog

## 0.19.1

<!-- release:start -->

### New Features

- **Localtunnel sharing**: `--localtunnel` shares a local app through Localtunnel. Localtunnel and NetBird now forward HTTP and WebSocket requests with the app's local hostname. Library callers using `RouteMapping` or `RouteMetadataPatch` must switch from per-provider URL and PID fields to the `tunnels` map. Portless still reads existing route files. (#660)
- **Worktrees and app ports**: set `worktree.prefix` to `directory` to keep the same hostname when switching branches. `appPortStrategy` and `appPortRange` let you choose how Portless assigns ports. `portless get <name> --running` exits `1` if no route matches and `3` if it cannot read the route state. (#658)
- **Proxy status and listeners**: `portless proxy status --json` reports whether the proxy is running and whether another process owns its port. Use `--bind-all` to listen beyond loopback without LAN mode, `--redirect-port` to move the HTTP redirect listener, or `--no-http-redirect` to turn it off. LAN mode now serves custom TLDs alongside `.local`. (#659)
- **MCP skills**: clients can discover and read the bundled `portless` and `oauth` skills. Clients without skill discovery can read them as Markdown resources. (#665)
- **MCP readiness and tasks**: `wait_ready` waits for a named app to listen or for an HTTP path to return the expected status. Clients can run it, `proxy_start`, `doctor`, and `prune` as background tasks without blocking other requests. (#666)
- **MCP confirmations**: clients that support forms ask before destructive actions by default. Use `--elicit` to include network actions and `--require-elicitation` to refuse gated calls when a client cannot ask for confirmation. (#667)
- **MCP events**: clients using protocol `2026-07-28` can poll or subscribe to `route_changed` and `app_readiness_changed` events instead of repeatedly listing routes or probing an app. (#668)

### Bug Fixes

- **Shutdown cleanup**: pressing Ctrl+C again during shutdown no longer interrupts route cleanup and leaves a stale route or lock behind. (#670)
- **State directory safety**: Portless keeps a verified directory handle open while reading, writing, or removing state so that replacing a directory during an operation cannot redirect it on Linux. (#654)
- **Device certificate verification**: `portless trust --device` explains how to check the certificate fingerprint against the terminal before trusting it and how to check that an iOS profile contains only the expected certificate. (#655)

### Documentation

- **Quick start**: the README shows how to give an existing dev script a named URL and links to the full command and configuration references. (#664)

### Contributors

- @lahfir
- @Railly
- @gkurt
- @jasonkuhrt
- @Knat-Dev
- @santialbo

<!-- release:end -->

## 0.19.0

### New Features

- **Sharing and tunnels**: added NetBird sharing via `--netbird` (`PORTLESS_NETBIRD=1`) with access controls (`--netbird-password`, `--netbird-pin`, `--netbird-groups`), custom and static ngrok URLs via `--ngrok-url` (`PORTLESS_NGROK_CUSTOM_URL`), pinned Tailscale ports via `--tailscale-port` (`PORTLESS_TAILSCALE_PORT`), and Tailscale Service exposure via `--tailscale-service[=<name>]` (`PORTLESS_TAILSCALE_SERVICE`). `--tailscale` now detects whether MagicDNS is enabled and falls back to HTTP over TCP on the node's Tailscale IP when it is off. Failed Tailscale share cleanups keep stale routes so `portless prune` or a later `portless clean` can retry, and sharing settings and credentials are stripped from child environments and sudo elevation. (#629)
- **Child environments and `portless env`**: added `portless env` (including `portless env <name>`, `portless env VAR=name`, and `--json`) and the matching `env` MCP tool to export CA trust, LAN mode, and service URLs for sibling processes. Monorepo runs now inject `PORTLESS_URL_<APP>` for every proxied app, `--port-var` and `--host-var` (`PORTLESS_PORT_VAR`, `PORTLESS_HOST_VAR`, and config fields `portVar` and `hostVar`) rename the injected port and host variables, pre-set `NODE_EXTRA_CA_CERTS` bundles are merged with the portless CA instead of overwritten, and Tailscale and Funnel share hostnames are added to `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS` for Vite dev servers. (#628)
- **CLI flags, completions, and MCP protocol**: added `portless completion <bash|zsh|fish>` for shell completions, `--quiet` (`PORTLESS_QUIET=1`) to hide startup status lines, repeatable `--name` on `portless run`, `--no-stdin` to detach child stdin, and active route `port` in `portless get --json`. `portless mcp` now supports MCP `2026-07-28` (`server/discover` and per-request `_meta`) alongside legacy `initialize` revisions `2025-11-25` through `2024-11-05`, including `2025-03-26` JSON-RPC batches. (#627)
- **Proxy dashboard and custom pages**: `portless.localhost` and `portless.<tld>` now serve an active-routes dashboard, 404 pages preserve the original request path and query string in links to running apps, and `createProxyServer` accepts an optional `renderPage` hook for custom proxy pages. (#625)
- **Device CA onboarding**: added `portless trust --device` to serve the local CA certificate over plain HTTP on the detected LAN IP at a one-time path for ten minutes, printing a terminal QR code and SHA-256 fingerprint for phones and other LAN devices. (#619, #622)
- **Worktree layouts and `.config` discovery**: added `--no-worktree` to skip worktree naming on launch, `worktree.flat: true` to join worktree and name labels into one DNS label, `worktree.base` to insert the worktree label before a matching DNS suffix, and `.config/portless.json` config discovery between `portless.json` and the `package.json` `"portless"` key. (#617)

### Bug Fixes

- **Upstream connection pool and upload timeouts**: extracted `UpstreamPool` to dial fresh non-pooled connections when replaying after a reset pooled socket, cap active request sockets at 48 per backend (exempting streaming responses and WebSockets), and tear down upstream sockets on shutdown. Stalled request body uploads now time out after 15 seconds of client inactivity with `408 Request Timeout` (with `Connection: close` on HTTP/1.1) and after 120 seconds of upstream backpressure with `504 Gateway Timeout`, separate from the post-upload first-byte timer. (#614, #635)
- **Request teardown and hop-by-hop headers**: unified request teardown so unread request bodies are unpiped and drained before destroying the upstream request, allowing HTTP/1.1 keep-alive reuse after early responses such as `413`. Hop-by-hop header stripping is now shared across HTTP/1.0, HTTP/1.1, and HTTP/2 request and response legs, removing `Connection`-listed headers, backend `Connection: close`, and `Trailer` headers while protecting framing headers and preserving `Transfer-Encoding` only on HTTP/1.1 hops. (#615)
- **Certificate issuance and atomic `/etc/hosts` updates**: replaced the SNI callback with a bounded `CertIssuer` that serializes OpenSSL signing, cleans up partial certificate files on failure, logs signing errors, and caps distinct pending certificate operations at 32. Wildcard-only descendants and unregistered TLD hostnames share a rate-limited issuance budget (burst of 4, refilling 1 every 15 seconds), with unregistered hostnames served from in-memory ephemeral certificates outside LAN mode so typo and stopped-app URLs still reach the proxy 404 page. `/etc/hosts` updates now resolve symlink targets, write atomically via temp file and rename with rollback on bind-mounted files, and fail loudly on malformed managed blocks. (#626, #636)
- **CA trust lifecycle and Linux Chrome NSS**: `portless trust` now checks the compiled OS trust bundle and skips elevation when the CA is already trusted, surfaces missing distro trust tools with actionable hints instead of crashing with `ENOENT`, and registers the CA in the invoking user's Linux Chrome/Chromium NSS database (`~/.pki/nssdb` or `~/.local/share/pki/nssdb` when `certutil` is installed). `portless clean` removes the NSS entry too. (#618)
- **mDNS publisher teardown**: mDNS teardown now waits for `dns-sd` and `avahi-publish-address` processes to exit with bounded escalation and UID-scoped orphan matching, avoiding stale LAN advertisements across IP changes, route removals, and proxy shutdown. (#619)
- **Linux service installs**: on Linux, `portless service install` for home-directory Node installations now creates a systemd user unit (`systemctl --user`) that resolves `node` from `PATH` at startup instead of pinning an absolute Node path in a root unit, and Linux systemd units bound restarts to 5 attempts per 60 seconds. (#620)
- **Route port reservation and lock ownership**: `RouteStore.register` now picks the app port and writes all hostnames in one step under the route lock so concurrent `portless run` invocations cannot claim the same port, reserves ports held by stale Tailscale records across automatic and fixed-port registration, and only reclaims route locks whose owner process has exited. `RouteStore` now owns watching `routes.json`, and its previously exported `addRoute`, `removeRoute`, and `loadRoutesRaw` methods were removed in favor of `RouteStore.register`. (#569, #570, #621)
- **Proxy state management**: consolidated proxy state files behind `ProxyState`, fixing three bugs: `portless clean` removes `proxy.unprivileged`, `portless proxy start -p` refuses when a proxy is already running on another port in the same state directory, and unprivileged proxies retain HTTPS across stop and restart unless `--no-tls` or `PORTLESS_HTTPS=0` is explicitly set. Crash-recovery starts now honor explicit mode and protocol switches consistently. (#574)
- **Script runner flag parsing**: argument forwarding now skips runner flags placed between `run` and the script name across npm, pnpm, Yarn Classic, Yarn Berry, bun, npx, pnpx, bunx, env, and dotenv, handling value-taking flags and failing closed on unknown flags so forwarded arguments keep the right `--` separator. (#588)

### Documentation

- **Guides and references**: documented Vite HMR WebSocket configuration via `PORTLESS_URL`, pre-1.0 version pinning, Windows `portless alias` and PowerShell `PORT` workarounds, LAN `--wildcard` scope, Bun 1.4.4+ HTTPS support, and community tools, and corrected Turbo `PORTLESS` env passthrough, config precedence, non-TLD TLS handshake vs `421` behavior, and `alias` replacement behavior. Fixed docs Markdown rendering so `import` and `export` lines inside fenced code blocks are preserved. (#590, #616, #619, #626)
- **Docs site**: updated the docs header to the Vercel Labs lockup, switched home and docs Open Graph cards to the shared Vercel Labs generator, and added a content hash query parameter (`?v=<hash>`) to `og:image` and `twitter:image` URLs. (#609, #610, #611)

### Contributors

- @lahfir
- @ctate
- @08raviyadav
- @dBianchii
- @dibas-np
- @diptomistry
- @GingerAdonis
- @gkurt
- @Goketech
- @HsukqiLee
- @hunterwilhelm
- @itsjamie
- @jasonkuhrt
- @jonbeckman
- @Knat-Dev
- @luojiyin1987
- @mippbipp
- @mliemm
- @mlsmaycon
- @MrSunshyne
- @noizbuster
- @octo-patch
- @oosawy
- @scarf005
- @SimenB
- @slavarazum
- @theishandubey
- @tlq5l
- @typed-sigterm
- @Xanacas

## 0.18.1

### Bug Fixes

- **Concurrent Turbo runs**: concurrent root Turbo runs no longer share one `~/.portless/dev-manifest.json`, so one run cannot overwrite or delete another's entries and start its apps with `PORT` undefined. Each run publishes and retires only its own data file, a relative `PORTLESS_STATE_DIR` works, data from dead runs is swept, and processes that outlive the run can still start Node. (#599)
- **Command flags**: `get`, `alias`, `list`, `prune`, `doctor`, `hosts sync`, and `proxy start` now accept only the global flags in their own flag spec, so `--cloudflare`, `--ngrok`, `--tailscale`, `--funnel`, and `--script` are rejected instead of silently ignored. `--lan` and `--ip` keep working on `proxy start`, `service install`, and `doctor`, leading flags before a command go to that command, a repeated `--script` or `--ip` exits `2`, `run --lan=1` reports that `--lan` takes no value, `proxy start --https --no-tls` exits `2`, and a mismatched `--cert`/`--key` fails before the daemon starts. (#600)
- **Alias removal**: `portless alias --remove` now removes an alias's static routes on TLDs the proxy no longer serves, and `--tld` on remove accepts those TLDs. Routes under configured TLDs are matched exactly the way alias adds them, so overlapping TLDs no longer remove another alias's routes, a former TLD nested under a configured one can be selected with `--tld`, and a long name no longer fails on a route under a longer former TLD. (#601)

### Contributors

- @lahfir

## 0.18.0

### New Features

- **JSON output**: `portless list`, `portless get`, and `portless doctor` accept `--json` and write one JSON document to stdout, so scripts can read routes, URLs, upstream settings, and doctor findings without parsing tables. `list --json` keeps the tunnel fields, including `tailscaleFunnel`, and `doctor --json` reports every finding and the summary counts and exits `1` when a finding fails. The MCP tools can pass `--json` too. (#558)

### Improvements

- **Help text**: `portless --help` is shorter and lists only what the root command accepts. Proxy options moved to `portless proxy --help`, and `--name`, `--force`, and `--app-port` are listed under the commands that take them. The documented precedence now holds: `--https` wins over `PORTLESS_HTTPS=0`, `PORTLESS_APP_PORT` wins over `portless.json` `appPort`, and `--script` wins over a per-app script. (#560)
- **TypeScript 7**: move the remaining packages to TypeScript 7. The published package is unchanged. (#580)

### Bug Fixes

- **Usage errors**: every command parses its flags with one parser, so an unknown or misspelled flag, a missing value, an extra argument, or a boolean written as `--force=false` exits `2` with a usage message before the proxy starts, a route changes, or a child process runs. `--flag=value` is accepted for every flag that takes a value, `--ip` must be an IPv4 or IPv6 address, and a repeated `--remove` is rejected. Commands that wrap another command pass its arguments through unchanged and keep its exit code, and `--help` prints help before anything runs, including `portless <app> --help`. (#556, #557)
- **Clean and prune**: `portless clean` prints its plan, asks for confirmation on a terminal, requires `--yes` otherwise, and exits `1` when a step fails. It waits for the proxy to stop before reporting success, and retries the failed CA, state file, and hosts steps with sudo. `portless prune` keeps a route while an unidentified process holds its port and removes it once the port is free, and only a recorded PID and start time authorize a signal. A route kept for a retry stays in the route store as a retired record, so the next registration wins and a reused PID cannot route to the old port. (#559)
- **State directory ownership**: on macOS and Linux, the proxy and the commands that use the state directory (`trust`, `proxy stop`, `clean`, `prune`, `hosts sync`, `service install`, and `--force`) now refuse a directory that another user owns, can write to, or can redirect through a symlink, and they stop signalling a PID named by such a directory. A state directory is created with mode `0755`, private keys are created under a umask that hides them, and `trust` says why it refused a directory. (#559)
- **Output streams**: run mode, proxy start, and compose status lines go to stderr, so stdout carries only the app's or container's output. `NO_COLOR` and `FORCE_COLOR` are honored, and color is decided for each stream from whether that stream is a terminal. A corrupt or unreadable `routes.json` is reported instead of shown as an empty table, and write paths move the bad file aside with a warning. (#558)
- **Forwarding arguments**: zero-argument and multi-app commands forward arguments after `--` to each app they start, with the separator each package manager needs, including npm, pnpm, Yarn Classic, Yarn Berry, bun, and Turbo root scripts. Arguments through a compound script such as `foo && bar` exit `2` before anything starts, `PORTLESS_APP_PORT` is refused when several apps start in favor of per-app `appPort`, and a package's own `portless.json` now applies in multi-app mode. (#560)

### Documentation

- **Docs site**: the chat input sizes itself with `field-sizing` and ignores an Enter that confirms an IME composition. The search dialog labels its input and clear button, and the desktop and mobile navigation mark the active page with `aria-current`. (#586)

### Contributors

- @lahfir
- @ctate

## 0.17.0

### New Features

- **HTTPS alias backends**: Added `--upstream` to `portless alias` to route an alias to an HTTPS or HTTP service on loopback. `--upstream https` enables TLS and keeps the incoming Host header. `--upstream https://<host>[:<port>]` also sets Host to that authority and sends a DNS hostname as SNI, and `http://<host>[:<port>]` sets Host without TLS. Upstream TLS supports HTTP/1.1 backends and does not verify the backend certificate. Restart the proxy after upgrading. (#568)
- **Worktree hostnames**: Added a `worktree` option to `portless.json` and the `package.json` `"portless"` key. `worktree.prefix: "branch"` uses the whole branch as the label, so `team-a/login` becomes `team-a-login`, and `worktree.hostnameTemplate` such as `tenant.{worktree}-{name}` replaces the whole hostname. Root values apply to every app in a workspace. Set the label directly with `portless run --prefix <label>` or `PORTLESS_PREFIX`, with `""` for none. Duplicate proxied hostnames fail before any app starts. (#548)
- **Alias TLD selection**: Added `--tld` to `portless alias` and `portless alias --remove` to cover only selected configured TLDs. Repeat the flag or pass a comma-separated list. A missing or unconfigured TLD fails before any route changes. (#546)

### Bug Fixes

- **Alias and proxy stop flags**: Reject unknown flags for `portless alias` and `portless proxy stop`, and print usage for a trailing `--help`, before any route changes or the proxy stops. `portless alias --remove` removes only static routes and keeps routes owned by a running app. (#546)
- **Loopback connections**: Connect to IPv4 and IPv6 loopback in parallel and use the first connection that succeeds, without a fallback timer, so an event-loop stall no longer drops a healthy connection. Proxy errors list each failed loopback address and its error code. (#545)
- **Windows route lock**: Retry transient `EPERM` errors when creating the route lock on Windows instead of failing with `Failed to acquire route lock`. (#553)

### Documentation

- Simplified the README and moved reference content to the docs site. (#552)

### Contributors

- @lahfir
- @Ssoon-m
- @Knat-Dev
- @JulienMartel
- @jaeminbird
- @Railly
- @ctate

## 0.16.0

### New Features

- **Docker Compose**: Added `portless compose` to run a Compose project with named URLs. Each published HTTP port moves to a fixed port on 127.0.0.1 and gets a `<service>.<project>.localhost` route, so two projects can publish the same host port. Database, cache, and UDP ports keep their published port. Configure services with the `portless.enable`, `portless.name`, and `portless.ports` labels. (#543, #547)

### Bug Fixes

- **Self-daemonizing commands**: Keep the route when a command starts a server in the background and exits, as Astro 7 does in agentic environments. The route moves to the server's PID, `portless list` shows it, and it drops once the server stops. (#444)
- **Upstream connections**: Pool connections to the dev server and limit concurrent dials per backend, so a cold HTTP/2 page load no longer overflows the server's accept backlog. Long-lived responses like SSE don't block other requests. (#477)
- **HTTP/2 request bodies**: Send HTTP/2 request bodies that have no `content-length` with chunked encoding, so GET, DELETE, and OPTIONS requests with a body no longer get a 400. (#478)

### Contributors

- @Railly
- @Umbranoxio
- @Tiancheng-Xu
- @ctate

## 0.15.13

### New Features

- **Unprivileged proxy mode**: Added `--unprivileged` and `PORTLESS_UNPRIVILEGED=1` to bind supported low ports without sudo, accept only loopback peers, and preserve the mode across restarts and service installation. (#529)

### Bug Fixes

- **Proxy privileges**: Check whether the requested listener needs root before asking for sudo. If elevation fails, stop with an error instead of silently switching ports. (#528)

### Documentation

- Added shared technical writing guidance for documentation changes. (#524)

### Contributors

- @Railly
- @ctate
- @bensabic

## 0.15.12

### New Features

- **MCP server**: Added `portless mcp` with tool profiles for route lookup, static aliases, proxy management, and diagnostics. (#513)
- **VitePress support**: Inject the assigned port and bind address for VitePress dev, serve, and preview commands. (#508)
- **Wrangler support**: Inject the assigned port and `--ip` bind address for `wrangler dev`. (#509)

### Bug Fixes

- **npm exec framework flags**: Pass injected framework options through `npm exec` and `npm x` after npm's option separator, while leaving ambiguous commands untouched. (#511)
- **Misdirected requests**: Return 421 for hostnames outside the configured TLDs instead of showing the app list, using HTML or JSON to match the client. (#512)
- **WSL-hosted containers**: Use the Linux trust store in containers that inherit a WSL2 kernel without Windows integration tools. (#507)

### Contributors

- @lahfir
- @ericclemmons
- @KennyMcSimpson
- @alistair3149
- @corvus-vardelabs
- @desilvakai
- @tlq5l

## 0.15.11

### Bug Fixes

- **Static aliases**: Allow `--force` to replace a static alias without treating it as a running process, and explain when the alias must be re-added. (#476)
- **Configuration source**: Report whether the configured app name came from `package.json` or `portless.json`. (#490)
- **Route liveness**: Keep live routes when the current user lacks permission to signal their processes. (#498)
- **Tailscale ports**: Account for ports held by foreground serve and funnel sessions when assigning HTTPS ports. (#499)
- **Astro global options**: Inject the assigned port and host when global options appear before the Astro subcommand. (#500)
- **Certificate scope**: Reject TLS server names outside the configured TLDs or with invalid hostname characters, and limit new macOS CA trust to SSL. (#497)
- **Certificate clock skew**: Backdate CA, server, and host certificates by five minutes on OpenSSL 3.4 or newer so clients with slightly slower clocks can connect. (#501)
- **Windows helper processes**: Hide console windows for OpenSSL and other helper commands when running without a terminal. (#502)
- **Backend failures**: Drain the remaining request body after a backend error so client connections do not stall. (#489)

### Contributors

- @lahfir
- @tlq5l
- @bercedev
- @sensei-woo
- @gyanu2507
- @snomiao
- @arturo-tikamaru

## 0.15.10

### Bug Fixes

- **Host certificates**: Omit invalid sibling wildcard names from two-label host certificates and regenerate cached certificates that contain them, fixing TLS rejection on Apple platforms. (#491)
- **Proxy error responses**: Return JSON for portless-generated 404, 502, and 508 errors when the client does not accept HTML. (#485)
- **Port validation**: Reject malformed port values instead of accepting leading digits across CLI flags, environment variables, aliases, and service configuration. (#493)

### Contributors

- @lahfir
- @BlvckParrot
- @BetterAndBetterII

## 0.15.9

### New Features

- Added **Cloudflare quick tunnels** with `--cloudflare` to share apps through a public URL (#480)
- Added **route uptime** to the proxy app list and `portless list` (#472)
- Added **hostname filtering** and a **newest-first toggle** to the proxy's 404-page app list (#473, #474)

### Bug Fixes

- Fixed **uppercase URL schemes** so HTTP and HTTPS prefixes are removed correctly from hostnames (#484)

### Contributors

- @lahfir
- @kumburovicbranko682-boop

## 0.15.8

### Bug Fixes

- **Terminal close cleanup**: Closing the terminal now stops dev servers launched directly, through Turbo, or in multi-app mode instead of leaving them running on their ports. (#450)
- **Crashed session cleanup**: `portless run` and `portless prune` now stop orphaned command process groups from crashed sessions, including descendants outside the route port, while checking process identity before signaling. (#451)
- **Windows command cleanup**: Normal exits and force-kills now terminate the command tree, including Turbo and its dev servers, so orphaned processes no longer keep consuming shell input. (#438)

### Contributors

- @Railly

## 0.15.7

### New Features

- **Turbo JSONC workspaces**: Workspaces that only have `turbo.jsonc` now use Turbo orchestration, the same as `turbo.json`. (#422)
- **Unresolved hostname warning**: After registering a route, portless asks the proxy to sync the hosts file and warns when the hostname still does not resolve. (#374)
- **WebMCP documentation site**: The docs moved to Geistdocs and expose their pages to agents through WebMCP. (#427)

### Bug Fixes

- **Hosts sync data loss**: Manual hosts sync refuses to write when the hosts file cannot be read, verifies what it wrote, and removes stale managed entries when no routes remain. (#424)
- **Local CA certificate**: The generated CA no longer carries a duplicate Basic Constraints extension on OpenSSL 1.1.1 and LibreSSL, which macOS and OpenSSL 3 rejected and left `*.localhost` untrusted. (#443)
- **Proxy crash on backend restart**: The proxy no longer forwards client hop-by-hop headers, which left backend sockets open and crashed the proxy with `ECONNRESET` when a backend restarted. (#445)
- **Wildcard fallback order**: With `--wildcard`, an unregistered subdomain now routes to the most specific registered parent instead of the first one stored. (#446)
- **Occupied app ports**: Free app ports are checked on `127.0.0.1`, `::1`, `0.0.0.0` and `::`, so portless no longer assigns a port another server already holds. (#447)
- **Version manager node**: Child commands now use the node a version manager put first on `PATH`; portless's own node directory is only a fallback. (#448)

### Contributors

- @Railly
- @ctate
- @Knat-Dev
- @EfeDurmaz16
- @octo-patch
- @bilinkis
- @luizfm
- @Geektrovert
- @thazhemadam
- @begininvoke

## 0.15.6

### New Features

- **Agent-readable documentation**: The documentation site now exposes clean Markdown pages and an `llms.txt` index so agents can discover and consume the docs directly. (#387)

### Bug Fixes

- **Framework flags through package scripts**: Frameworks that ignore `PORT` now receive the assigned `--port` and `--host` flags when launched through supported package-manager scripts, while non-server and unsafe scripts are left untouched. (#366)
- **Windows service lifetime**: The Windows startup service now registers a UTF-16 Task Scheduler definition with no execution time limit and replaces existing tasks atomically. (#381)
- **Ctrl+C process cleanup**: Interrupt handling now waits for the command's process tree to exit and terminates remaining descendants after a short grace period. (#385)

### Contributors

- @Railly
- @EfeDurmaz16
- @JohnPhamous

## 0.15.5

### Bug Fixes

- **Multi-segment custom TLDs**: `--tld` and `PORTLESS_TLD` now accept dotted DNS names such as `dev.example.com`, so local URLs can mirror production structure. `validateTld` checks per-label DNS rules and the 253-character total limit, overlapping TLDs resolve by longest match, and cert cache filenames stay under the filesystem name limit for long hostnames. (#365)
- **WebSocket over HTTP/2**: Proxy now advertises RFC 8441 extended CONNECT and bridges `:protocol websocket` streams to an HTTP/1.1 upgrade against the backend, fixing dev server HMR for browsers that negotiate h2 over ALPN. Plain-HTTP upgrades on the TLS port are proxied instead of dropped, and a backend that rejects the handshake or answers with a bad `Sec-WebSocket-Accept` now gets a 502 instead of a silently destroyed socket. (#363)

### Contributors

- @Railly
- @KingPsychopath
- @erichurkman
- @sanjevirau

## 0.15.4

### Bug Fixes

- **Loopback-only proxy binding**: Outside LAN mode, the proxy and HTTP redirect listeners now bind only to `127.0.0.1` and `::1`, so Portless routes cannot be reached through LAN, VPN, or other network interfaces. LAN mode still binds to all interfaces explicitly. (#361)

### Contributors

- @ctate

## 0.15.3

### Bug Fixes

- **State directory under sudo**: Portless now resolves per-user state from the original sudo user's home, so an elevated proxy and unprivileged app processes share the same routes instead of writing to separate state directories. (#357)
- **Windows and WSL CA trust**: On WSL, `portless trust` now installs the local CA in both Linux and Windows trust stores, while `portless clean` removes the exact certificate from both. Failed trust-store cleanup preserves the CA identity for safe retries, including on native Windows. (#357)

### Contributors

- @ctate
- @gerardbalaoro

## 0.15.2

### Bug Fixes

- **Tailscale funnel routing**: Proxy now routes requests addressed to a route's Tailscale funnel or serve hostname, so `--funnel` and `--tailscale` apps reached at `<device>.ts.net` no longer return a 404, including when several apps share one hostname on different ports. (#352)
- **IPv6-only dev servers return 502**: Proxy now dials upstreams over both loopback families, fixing 502s when a dev server binds `::1` only, such as Vite on Node 17+. (#353)
- **Worktree prefix in multi-app mode**: Bare `portless` in a monorepo worktree now applies the branch prefix in multi-app mode as it already did for single apps, so hostnames no longer collide across worktrees. (#355)

### Contributors

- @Railly
- @ahfoysal

## 0.15.1

### New Features

- **Multi-TLD proxy support**: `--tld` is now repeatable and `PORTLESS_TLD` accepts comma separated values, so one proxy can serve the same app names across multiple TLDs. Routes, TLS, service state, hosts sync, framework environment, and workspace launches now use the full configured TLD list. (#344)

### Contributors

- @ctate

## 0.15.0

### New Features

- **`portless doctor`**: New read only diagnostics command checks Node.js, the state directory, proxy liveness, route entries, hostname resolution, HTTPS CA trust, and LAN prerequisites, then prints suggested fixes. (#337)

### Bug Fixes

- **HTTP/2 Host forwarding**: Proxy now forwards HTTP/2 `:authority` as `Host` to HTTP/1.1 backends, fixing apps that depend on Host and previously saw `127.0.0.1` for browser traffic. (#328)
- **`--force` takeover cleanup**: Exit cleanup now removes only routes still owned by the exiting process, so a forced takeover does not deregister the new owner's route. (#328)

### Contributors

- @ctate

## 0.14.0

### New Features

- **ngrok sharing**: New `--ngrok` flag exposes portless apps publicly through ngrok while keeping the local `.localhost` URL. Also configurable with `PORTLESS_NGROK=1`; child processes receive `PORTLESS_NGROK_URL`, and `portless list` shows active ngrok URLs. (#323)

### Improvements

- **ngrok tunnel lifecycle**: Portless now checks for the ngrok CLI before starting an app, surfaces install and authentication guidance, removes stopped ngrok URLs from route state, and terminates tunnel processes during app cleanup. (#323)

### Contributors

- @ctate

## 0.13.1

### New Features

- **Configurable startup services**: `portless service install` now persists proxy options such as `--port`, `--no-tls`, `--lan`, `--ip`, `--tld`, `--wildcard`, `--cert`, `--key`, and `--state-dir` into launchd, systemd, and Task Scheduler. `portless service status` now reports the installed service port, HTTPS mode, TLD, LAN mode, wildcard mode, and state directory.

### Bug Fixes

- **Service reinstall port changes**: Reinstalling the startup service with a different port now stops any existing proxy on the previous port before starting the new service.
- **Service install validation**: LAN service installs now fail early on platforms that cannot publish mDNS records, and service paths such as `~` are normalized before writing native service files.

### Requirements

- **Node.js 24**: The published package now requires Node.js 24 or newer, and repository development uses pnpm 11 with a minimum release age policy. (#307)

### Contributors

- @ctate
- @skaldebane
- @ItalianScallian
- @neefrehman

## 0.13.0

### New Features

- **OS startup service**: New `portless service install`, `portless service status`, and `portless service uninstall` commands manage a native startup service for the HTTPS proxy across macOS launchd, Linux systemd, and Windows Task Scheduler. The service starts clean `.localhost` URLs after reboot, and `portless clean` removes it during cleanup. (#289)

### Bug Fixes

- **Tailscale readiness preflight**: `--tailscale` and `--funnel` now check Tailscale HTTPS and Funnel prerequisites before starting the child process, surfacing actionable errors instead of hanging during registration. (#282)

### Contributors

- @ctate
- @Anshuman71

## 0.12.0

### New Features

- **Tailscale sharing**: New `--tailscale` flag shares any portless app over your Tailscale network with zero framework config. Each app is root-mounted on its own Tailscale HTTPS port (443, 8443, 8444, ...) so no `basePath` configuration is needed. Works as a global flag, per-app flag (`portless myapp --tailscale next dev`), or env var (`PORTLESS_TAILSCALE=1`). (#262)
- **Tailscale Funnel**: New `--funnel` flag exposes apps to the public internet through Tailscale Funnel. Implies `--tailscale`. Also configurable via `PORTLESS_FUNNEL=1`. (#262)
- **`PORTLESS_TAILSCALE_URL` env var**: Child processes receive `PORTLESS_TAILSCALE_URL` containing the Tailscale HTTPS URL so apps can reference their public address. (#262)
- **Tailscale URLs in `portless list`**: The list command now shows tailnet URLs alongside local URLs when Tailscale sharing is active. (#262)

### Improvements

- **`portless prune` cleans stale Tailscale registrations**: Prune now removes orphaned `tailscale serve` entries left behind by dead CLI sessions. (#262)
- **`portless clean` removes Tailscale serve state**: Clean now tears down any Tailscale serve/funnel registrations alongside the usual CA and hosts file cleanup. (#262)

### Contributors

- @ctate

## 0.11.1

### New Features

- **`portless prune` command**: Safety net to find and kill orphaned dev servers left behind by dead CLI sessions. Reads stale route entries, checks if something is still listening on each port, and terminates the orphan.

### Bug Fixes

- **Zombie process orphaning on CLI crash**: Spawn child processes with `detached:true` on Unix so they get their own process group. Signal handlers now kill the entire group instead of just the immediate child, preventing orphaned dev servers from surviving CLI crashes or `kill -9`.

### Contributors

- @ctate

## 0.11.0

### New Features

- **Zero-arg mode**: Run bare `portless` from any project directory to auto-discover the dev script from `package.json` and start it through the proxy. No arguments, no config required. (#251)
- **Multi-app orchestration**: In monorepos, bare `portless` auto-discovers workspace packages (pnpm, npm, yarn, bun) and starts all dev scripts concurrently through the proxy. Each package gets a subdomain derived from its npm scope (e.g. `@acme/docs` becomes `docs.acme.localhost`). (#251)
- **Turborepo integration**: When `turbo.json` is present, portless delegates to `turbo run <script>` instead of spawning each app individually. Per-app `PORT`, `HOST`, and `PORTLESS_URL` are injected via a lightweight `--require` loader so turbo retains dependency ordering and task graph awareness. Set `turbo: false` in config to opt out. (#251)
- **`portless.json` config file**: Configure app name, script, port, and turbo settings without embedding portless in `package.json` scripts. Also supports a `"portless"` key in `package.json` as an inline alternative. (#251)
- **`--script` flag**: Override the default `"dev"` script for a single invocation (e.g. `portless --script start`). (#251)
- **Rsbuild support**: Auto-inject `--port` and `--host` CLI flags for Rsbuild dev server (#250)

### Bug Fixes

- **State directory moved to `~/.portless`**: All proxy state now lives in `~/.portless` instead of `/tmp/portless`, fixing repeated CA trust prompts on macOS (where `/tmp` is periodically cleaned) and a symlink local privilege escalation vulnerability (#251)
- **Duplicate macOS CA certificates**: Fix `security delete-certificate` failing with "is ambiguous" when multiple portless CA entries had accumulated in the keychain (#251)
- **CA trust marker caching**: Cache the CA fingerprint after a successful trust so subsequent proxy starts skip the OS security check and avoid re-triggering the macOS authentication dialog (#251)

### Improvements

- **Auto-trust CA on proxy auto-start**: When the proxy is auto-started and the CA is not yet trusted, portless automatically runs trust with proper sudo elevation (#251)
- **Package manager delegation**: Detects pnpm, yarn, bun, or npm and delegates script execution to the correct package manager (#251)
- **Non-server script detection**: Build-only tools (tsup, tsc, esbuild, etc.) are auto-detected and run without a proxy route. Use `proxy: false` in config for explicit control. (#251)
- **Monochrome CLI output**: Bold for headers and errors, dim for warnings and muted text, no color codes (#251)

### Contributors

- @ctate

## 0.10.3

### Bug Fixes

- **Stale TLD persisting across proxy restart**: Fix the proxy reverting to a stale TLD (e.g. `.local`) after restart because transient state markers were not cleaned up on stop (#235)

### Contributors

- @ctate

## 0.10.2

### New Features

- **Auto-inject `NODE_EXTRA_CA_CERTS`**: Child processes spawned by `portless run` now automatically receive `NODE_EXTRA_CA_CERTS` pointing to the portless CA certificate, so Node.js subprocesses trust the local CA without manual configuration (#220)

### Bug Fixes

- **Proxy startup on slow macOS `security` command**: Fix the proxy failing to start when the macOS `security` command takes longer than expected to verify CA trust (#229)
- **Lock contention with parallel commands**: Fix lock contention that could cause failures when multiple `portless` commands run simultaneously (#230)
- **`ERR_HTTP2_PROTOCOL_ERROR` during HMR**: Fix HTTP/2 stream reset flood during hot module replacement causing protocol errors (#231)
- **Proxy auto-start in non-interactive terminals**: Fix auto-start failing in non-interactive terminals (e.g. IDE task runners) and when previous proxy config exists (#232)

### Contributors

- @ctate

## 0.10.1

### New Features

- **`portless clean`**: New command stops the proxy if it is running, removes the local CA from the OS trust store when it was installed by portless, deletes allowlisted files under known state directories, and removes the portless-managed block from the hosts file. Custom `--cert` and `--key` paths are never removed. (#213)

### Improvements

- **Hosts file sync by default**: The proxy now keeps the hosts file in sync with active routes automatically (improves Safari and other setups where `.localhost` subdomains do not resolve to loopback). Set `PORTLESS_SYNC_HOSTS=0` to opt out. The managed block is removed from the hosts file when the proxy exits. (#213)

### Contributors

- @ctate

## 0.10.0

### New Features

- **LAN mode**: New `--lan` flag exposes portless services to phones and other devices on the same network via mDNS `.local` hostnames. Auto-detects the active LAN IP, follows network changes, and supports `--ip` / `PORTLESS_LAN_IP` overrides for VPN or multi-interface setups. Publishes mDNS records with platform-native tools (`dns-sd` on macOS, `avahi-publish-address` on Linux). Adds `*.local` to generated certificate SANs so HTTPS works for LAN hostnames. (#168)
- **VitePlus support**: Auto-inject `--port` for VitePlus (`vp`) dev server (#147)

### Contributors

- @gabimoncha
- @carderne

## 0.9.6

### Bug Fixes

- **WebSocket proxy memory leak**: Add socket close/end handlers to prevent memory leaks in the WebSocket proxy (#208)

### Contributors

- @ctate

## 0.9.5

### Bug Fixes

- **`--force` kills existing process**: `--force` now terminates the process that owns the conflicting route before registering a new one, instead of only removing the stale route entry (#204)
- **CA certificate included in TLS chain**: The proxy now sends the CA certificate as part of the TLS chain, fixing `UNABLE_TO_VERIFY_LEAF_SIGNATURE` errors in clients that do not have the portless CA in their trust store (#203)

### Contributors

- @ctate

## 0.9.4

### Bug Fixes

- **README missing from npm package**: The published npm package now includes its README. Previously `.gitignore` excluded the copied README during packing; an `.npmignore` override fixes this. (#197)

### Contributors

- @ctate

## 0.9.3

### Breaking Changes

- **Origin/Referer header rewriting removed**: The proxy no longer rewrites `Origin` and `Referer` headers. The feature introduced in 0.9.2 caused issues with certain backend frameworks and has been removed. (#195)

### Contributors

- @ctate

## 0.9.2

### New Features

- **Origin/Referer header rewriting**: The proxy now rewrites `Origin` and `Referer` headers for portless-managed hostnames so backend CSRF protections accept proxied requests (#189)

### Bug Fixes

- **Browser-blocked ports excluded from auto-selection**: Ports that browsers refuse to connect to (e.g. 6666, 6667) are now excluded from automatic port assignment (#192)
- **State directory preserved during sudo elevation**: Fix `portless trust` losing the state directory when elevating to sudo (#187)
- **Windows OpenSSL config detection**: Auto-detect `openssl.cnf` location on Windows when `OPENSSLDIR` points to a non-existent path (#183)

### Contributors

- @ctate

## 0.9.1

### New Features

- **Project dev dependency install**: portless can now be installed as a project dev dependency (`npm install -D portless`) in addition to the global install. The `npx`/`dlx` guard now only blocks one-off downloads, not locally installed packages. (#179)

### Bug Fixes

- **`portless trust` on fresh install**: Fix `portless trust` failing on a fresh install when no CA certificate exists yet. The command now generates the CA and server certificates automatically before trusting. (#177)

### Contributors

- @ctate

## 0.9.0

### Breaking Changes

- **HTTPS on port 443 is now the default**: The proxy defaults to HTTPS on port 443 instead of HTTP on port 1355. Auto-elevates with sudo on macOS/Linux to bind privileged ports. Use `--no-tls` for plain HTTP on port 80, or `-p 1355` for the previous unprivileged port. (#172)
- **`PORTLESS_HTTPS` env var inverted**: HTTPS is on by default; set `PORTLESS_HTTPS=0` to disable (replaces the old `PORTLESS_HTTPS=1` opt-in). (#172)

### New Features

- **HTTP-to-HTTPS redirect**: When the HTTPS proxy runs on port 443, a companion HTTP server on port 80 automatically redirects all requests to HTTPS. (#172)
- **Auto-sudo for proxy lifecycle**: `portless proxy start` auto-elevates with sudo when binding privileged ports. `portless proxy stop` does the same when the running proxy is owned by root. (#172)
- **Clean URLs**: URLs are now `https://myapp.localhost` instead of `http://myapp.localhost:1355`. No port numbers to remember. (#172)

### Contributors

- @ctate

## 0.8.0

### Breaking Changes

- **Strict subdomain routing is now the default**: Subdomains no longer automatically match parent hostnames (e.g. `api.myapp.localhost` no longer routes to `myapp.localhost`). Use the `--wildcard` flag or `PORTLESS_WILDCARD=1` env var to restore the previous behavior. (#158)

### New Features

- **`--wildcard` flag**: Opt in to wildcard subdomain routing where subdomains match registered parent hostnames. Configurable via `PORTLESS_WILDCARD` env var. (#158)

### Bug Fixes

- **Cert generation with dots in `$HOME`**: Fix TLS certificate generation failing when the home directory path contains dots (#157)
- **DNS label limit for `--name` flag**: Fix regression where long `--name` values could exceed the 63-character DNS label limit (#144)
- **Windows `DEP0190` deprecation warning**: Silence Node.js deprecation warning on Windows by replacing `shell: true` with explicit `cmd.exe /d /s /c` spawning (#160)
- **Windows duplicate `PATH` entries**: Deduplicate `PATH` environment variables in child process spawn on Windows (#155)

### Improvements

- **Removed chalk dependency**: Replaced chalk with lightweight ANSI color utilities to reduce install size (#170)
- **Automated release process**: Added CI workflow for automated npm publishing and GitHub releases (#169)

### Contributors

- @ctate
- @mynameistito

## 0.7.2

### Bug Fixes

- **`--port` injection for package runners**: Fixed `--port` injection for commands run via package runners like `npx`, `pnpm dlx`, etc. (#150)
- **TLS cert generation**: Fixed TLS cert generation for long hostnames and proxy startup races (#149)
- **Proxy crash on ECONNRESET**: Handle `ECONNRESET` errors on TLS wrapper sockets to prevent proxy crash (#127)
- **Windows `node not recognized`**: Resolved `node not recognized` error on Windows when running `portless run` (#126)

### Documentation

- Added Windows to docs requirements section (#122)

### Improvements

- Added GitHub Action for automated npm publishing (#130)

## 0.7.1

### Documentation

- Updated docs site header (#118)

## 0.7.0

### Features

- **Windows support**: Full cross-platform support for Windows. Uses `os.tmpdir()` for state directory, `netstat -ano` for port detection, `shell: true` for command spawning, `certutil` for CA trust, and `windowsHide` for daemon spawn. Includes Windows CI job in GitHub Actions. (#6)

### Bug Fixes

- **`--name` sanitization in `portless run`**: Stop replacing dots with hyphens in `--name` values. Dots are valid and intentional in hostnames like `local.metaview`. The direct form and `portless get` already preserved dots; now `run --name` is consistent. (#108)
- **worktree prefix only for linked worktrees**: Only prepend the branch name for linked worktrees, not the root worktree. Previously any non-main branch got a prefix when multiple worktrees existed, even in the primary clone. (#108)
- **Windows hosts file paths**: Use platform-aware hosts file path (`C:\Windows\System32\drivers\etc\hosts` on Windows, `/etc/hosts` on Unix) and platform-appropriate error messages (Administrator vs sudo). (#113)

## 0.6.0

### Features

- **custom TLD**: Use `--tld` to set a custom TLD (e.g. `.test`) instead of `.localhost`. Configurable via `PORTLESS_TLD` env var. The proxy auto-syncs `/etc/hosts` for custom TLDs when started with sudo. Warns about risky TLDs like `.local` (mDNS/Bonjour conflicts) and `.dev` (Google-owned, HSTS). Recommended: `.test` (IANA-reserved, no collision risk). (#93)
- **`portless get` command**: Print the URL for a service, useful for wiring services together (e.g. `BACKEND_URL=$(portless get backend)`). Applies worktree prefix detection by default; use `--no-worktree` to skip it. (#88)
- **`--name` flag for `portless run`**: Override the inferred base name while preserving the worktree prefix (e.g. `portless run --name myapp next dev` in a worktree produces `fix-ui.myapp.localhost`). (#89)

### Bug Fixes

- **HTTPS proxy trust and stop on macOS with sudo**: Fix CA trust check and `proxy stop` when the proxy was started with sudo on macOS. (#98)
- **DNS label length for worktree hostnames**: Truncate worktree-prefixed hostnames to respect the 63-character DNS label limit. (#87)

## 0.5.2

### Documentation

- Add git worktree documentation to README, docs site, and agent skill. `portless run` automatically detects linked worktrees and prefixes the URL with the branch name (e.g. `fix-ui.myapp.localhost`).
- Document worktree support in 0.5.0 changelog entry.

## 0.5.1

### Bug Fixes

- **npm README**: Copy root `README.md` into the package at publish time so it appears on npmjs.com.
- **homepage**: Point npm homepage to https://port1355.dev.

## 0.5.0

### Features

- **`portless run` subcommand**: Automatically infer the project name from `package.json`, git root, or directory name instead of specifying it manually. In git worktrees, the branch name is prepended as a subdomain prefix (e.g. `fix-ui.myapp.localhost`) so each worktree gets a unique URL with no config changes. (#55, #68)
- **`portless alias` command**: Register routes for services not spawned by portless (e.g. Docker containers with published ports). Aliases persist across stale-route cleanup. (#73)
- **`PORTLESS_URL` env var**: Child processes now receive `PORTLESS_URL` containing the public `.localhost` URL (e.g. `http://myapp.localhost:1355`) so apps can self-reference their own URL. (#56)
- **`--app-port` flag**: Specify a fixed port for the app instead of automatic assignment. Also configurable via `PORTLESS_APP_PORT` env var. Useful when integrating with tools that provide their own port. (#72)
- **wildcard subdomain routing**: Subdomains now match registered hostnames (e.g. `tenant.myapp.localhost` matches `myapp.localhost`). Exact matches take priority over wildcard matches. (#71)
- **`/etc/hosts` sync**: Automatically sync `.localhost` hostnames to `/etc/hosts` for environments where `.localhost` does not resolve to `127.0.0.1` by default. (#74)
- **multi-distro Linux CA trust**: `portless trust` now supports Arch, Fedora/RHEL/CentOS, and openSUSE in addition to Debian/Ubuntu. Falls back to command probing when `/etc/os-release` detection fails. (#45)
- **Expo and React Native support**: Auto-inject `--port` and `--host` flags for `expo start` and `react-native start`. (#42)
- **branded error and status pages**: The proxy now renders styled HTML pages for 404, 502, 508, and other status codes instead of plain text. (#70)

### Bug Fixes

- **stream errors**: Handle proxy stream errors gracefully to prevent unhandled exceptions from crashing the proxy. (#57)

## 0.4.2

### Bug Fixes

- **spawn ENOENT**: Use `/bin/sh -c` for command execution so shell scripts and version-manager shims (nvm, fnm, mise) are resolved correctly. Prepend `node_modules/.bin` to `PATH` so local project binaries (e.g. `next`, `vite`) are found without a global install. (#21, #29)
- **sudo state directory permissions**: System state directory (`/tmp/portless`) now uses world-writable + sticky-bit permissions (`1777`) so non-root processes can register routes after a sudo proxy start. Route and state files created under sudo are chowned back to the real user. (#16)
- **duplicate route names**: `addRoute` now checks for an existing live route and throws `RouteConflictError` if the hostname is already registered by a running process. Use `--force` to override. (#38)
- **TLS SHA-1 rejection**: Force SHA-256 for all CA and server certificate generation. Detect and regenerate existing SHA-1 certificates automatically. Uses the `openssl` CLI for signature algorithm checks to maintain compatibility with Node.js < 24.9. (#36)
- **per-hostname certs for `.localhost` subdomains**: Issue a per-hostname certificate with an exact SAN for every `.localhost` subdomain (including single-level like `myapp.localhost`). `*.localhost` wildcard certs are invalid because `.localhost` is a reserved TLD per RFC 2606 section 2. (#18)
- **terminal left in raw mode**: Reset `stdin.setRawMode(false)` on process exit so the terminal is not left in raw mode after SIGINT. (#51)

### Features

- **proxy loop detection**: Detect forwarding loops (e.g. a Vite dev server proxying back through portless without `changeOrigin: true`) using the `X-Portless-Hops` header. Respond with `508 Loop Detected` and a message explaining the fix. Also detects loops on WebSocket upgrades. (#48, #52)
- **`--force` flag**: Override a route registered by another process with `portless <name> --force <cmd>`.

## 0.4.1

### Bug Fixes

- Fix Vite support and add e2e tests for 11 frameworks. (#32)

## 0.4.0

### Features

- HTTP/2 + HTTPS support with auto-generated local CA and per-hostname TLS certificates. (#10)

## 0.3.0

### Bug Fixes

- Fix proxy routing issues. (#4)

## 0.2.2

### Improvements

- Block `npx` / `pnpm dlx` usage and improve agent skill. (#1, #2)

## 0.2.1

### Bug Fixes

- Fix proxy routing issue.

## 0.2.0

### Features

- Add `--port` / `-p` flag to the proxy command.

## 0.1.0

Initial release.
