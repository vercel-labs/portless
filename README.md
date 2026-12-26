# portless

<p>
  <a href="https://vercel.com/labs#labs-products"><img alt="Vercel Labs Product" src="https://img.shields.io/badge/LABS-PRODUCT-0a0a0a.svg?style=for-the-badge&amp;logo=Vercel&amp;labelColor=000000" height="28"></a>
  <a href="https://www.npmjs.com/package/portless"><img alt="npm version: portless" src="https://img.shields.io/npm/v/portless.svg?style=for-the-badge&amp;labelColor=000000" height="28"></a>
  <a href="https://github.com/vercel-labs/portless/blob/main/LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/github/license/vercel-labs/portless.svg?style=for-the-badge&amp;labelColor=000000" height="28"></a>
  <a href="https://www.npmjs.com/package/portless"><img alt="npm downloads per month: portless" src="https://img.shields.io/npm/dm/portless.svg?style=for-the-badge&amp;labelColor=000000&amp;label=npm%20downloads" height="28"></a>
  <a href="https://skills.sh/vercel-labs/portless"><img alt="skills.sh" src="https://skills.sh/b/vercel-labs/portless?style=for-the-badge" height="28"></a>
</p>

Portless gives local dev servers stable, named `.localhost` URLs. It assigns each server an available port and runs a local reverse proxy that routes requests by hostname. Your bookmarks and test scripts keep working even when the app gets a different port.

For a Next.js project named `myapp`, the `dev` script change looks like this:

```diff
- "dev": "next dev"                  # http://localhost:3000
+ "dev": "portless run next dev"     # https://myapp.localhost
```

## Install

Portless requires Node.js 24 or later and runs on macOS, Linux, and Windows.

```bash
npm install -g portless
```

## Quick start

From a project with a `dev` script in `package.json`, run:

```bash
portless
```

Portless starts the proxy if needed, then runs your `dev` script and prints a URL such as `https://myapp.localhost`.

By default, the proxy serves HTTPS on port 443. The first HTTPS run adds a local certificate authority to your system trust store and may prompt for `sudo` on macOS and Linux. See [HTTPS setup](https://portless.sh/https), or pass `--no-tls` to use HTTP.

To choose the hostname yourself, pass a name and the dev server command. For example, from a Next.js project:

```bash
portless myapp next dev
```

With the default proxy settings, open `https://myapp.localhost`.

To use the proxy whenever you run `npm run dev`, prefix the command in your `dev` script with `portless run`. To pin the version for your project, use `npm install -D portless` and commit the lockfile.

## Use from a framework dev server

A framework integration can register its own route through the `portless/sdk` entry, without wrapping the dev server in `portless run`:

```ts
import { registerRoute } from "portless/sdk";

const route = await registerRoute({ port: 3000 });
console.log(route.url); // https://myapp.localhost

await route.close();
```

The SDK starts the proxy when it is not running, registers the port under the project name, and removes the route on `close()`. See the [SDK guide](https://portless.sh/sdk) for options and the route handle.

## Common workflows

| Task                                     | How                                                                                                                                                                                                                                     |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run two branches side by side            | Use `portless run` to give a linked [Git worktree](https://portless.sh/configuration#worktree-hostnames) its own URL, such as `https://fix-ui.myapp.localhost`.                                                                         |
| Start apps in a monorepo                 | Run `portless` from the workspace root. Use [`portless.json`](https://portless.sh/configuration#monorepo) to override app names or scripts.                                                                                             |
| Start an optional service on first use   | Run [`portless run --lazy`](https://portless.sh#lazy-start) to register the URL now and start the command on its first request.                                                                                                         |
| Name a server that's already running     | With the proxy running, use [`portless alias api 8080`](https://portless.sh/commands#alias-static-routes) for a local HTTP server on port 8080. See [Docker Compose](https://portless.sh/commands#docker-compose) for Compose services. |
| Look up app URLs                         | Use [`portless list`](https://portless.sh/commands#list-routes) to see active routes or [`portless get myapp`](https://portless.sh/commands#get-a-service-url) to print a URL by name.                                                  |
| Run a server on its own loopback address | Use [`portless run --app-host 127.0.0.2`](https://portless.sh/commands#run-an-app) when services each need their own address instead of sharing `127.0.0.1`.                                                                            |
| Open a dev server on another device      | Use [LAN mode](https://portless.sh/commands#lan-mode) on macOS or Linux, or share through [a tunnel](https://portless.sh/commands#run-an-app) such as [localtunnel](https://portless.sh/commands#share-with-localtunnel).               |
| Stop the proxy when idle                 | Start with [`portless proxy start --idle-exit`](https://portless.sh/commands#idle-exit) or `PORTLESS_IDLE_EXIT=1` to stop the proxy after the last app exits.                                                                           |

Run [`portless doctor`](https://portless.sh/commands#doctor) if a URL doesn't load. If a route hostname will not resolve, the command that registered it warns and points to [`portless hosts sync`](https://portless.sh/commands#hosts).

## For AI agents

Install the [Portless skill](https://skills.sh/vercel-labs/portless) to teach your agent how to start dev servers and find their URLs:

```bash
npx skills add vercel-labs/portless
```

Add the [MCP server](https://portless.sh/commands#mcp-server) to let a client list routes, look up URLs, and wait for an app to be ready. Clients that support MCP Tasks can receive long-running calls as tasks, and `--task-grace-ms` sets how long a call can run before the server returns a task. Destructive and network-changing tool calls ask for confirmation through form elicitation when the client supports it; `--elicit` chooses the categories. Clients on MCP `2026-07-28` can also poll or stream route and readiness change events. Use the CLI to start dev servers.

```json
{ "mcpServers": { "portless": { "command": "portless", "args": ["mcp"] } } }
```

Clients that support [Skills over MCP](https://modelcontextprotocol.io/extensions/skills/overview) can load the bundled `portless` and `oauth` skills from the MCP server in every tool profile.

## Documentation

- [Getting started](https://portless.sh) and [why use named URLs](https://portless.sh/why)
- [Command reference](https://portless.sh/commands)
- [SDK](https://portless.sh/sdk)
- [Configuration](https://portless.sh/configuration)
- [Changelog](CHANGELOG.md)

## Contributing

Use Node.js 24 or later and pnpm 11. From the repository root, run `pnpm install`, then `pnpm --filter portless build` and `pnpm --filter portless test` for the CLI in `packages/portless`. See [the docs workspace](apps/docs/README.md) for site development and [AGENTS.md](AGENTS.md) for change and release requirements.

## Community tools

These companion tools are maintained independently by their authors, not by Vercel.

- [portless-manager](https://github.com/SiyeolBaek/portless-manager): SwiftBar menu bar companion for macOS
- [portless-studio](https://github.com/keven-bardales/portless-studio): standalone local dashboard for active routes
- [PortlessBar](https://github.com/akshitkrnagpal/portlessbar): native macOS menu bar companion for active routes

## License

[Apache-2.0](LICENSE)
