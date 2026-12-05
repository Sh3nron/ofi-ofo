# Contributing to OFI OFO

## Set up a development checkout

Use Node 26 (`nvm use`), Node 24, or Node 22.18 or later in the 22.x line. Install dependencies with `npm ci` so the checkout uses the committed lockfile. Update `package-lock.json` alongside any dependency changes.

For a local instance that won't use your regular gateway state or contact OpenTunnel:

```sh
export OFIOFO_DATA_DIR="$(mktemp -d)"
export OFIOFO_TUNNEL=0
npm run dev -- --bind 127.0.0.1
```

The dashboard is at <http://127.0.0.1:7420/>. If a gateway is already running, set `OFIOFO_PORT` and `OFIOFO_TUNNEL_PORT` to unused ports before starting the development instance.

## Find the right entry point

| Path | Responsibility |
| --- | --- |
| [`bin/ofi-ofo.mjs`](bin/ofi-ofo.mjs), [`src/main.ts`](src/main.ts) | CLI and process lifecycle |
| [`src/app.ts`](src/app.ts), [`src/store.ts`](src/store.ts) | Gateway wiring and persistent state |
| [`src/http/`](src/http/), [`src/mcp/`](src/mcp/) | HTTP routes and MCP dispatch |
| [`src/tools/`](src/tools/), [`src/devices.ts`](src/devices.ts) | Tool registry, execution, and device access |
| [`src/web/`](src/web/) | Dashboard HTML, CSS, and browser JavaScript |
| [`install/`](install/) | Docker and Proxmox installers |

Runtime imports use explicit `.ts` extensions and `import type` for type-only imports. Node executes these files directly, so use TypeScript syntax that Node can erase. Tests live beside the code they cover, with end-to-end HTTP/MCP coverage in [`src/integration.test.ts`](src/integration.test.ts).

## Before opening a pull request

- Run `npm run check`. Use `npm test -- src/path/to/file.test.ts` to iterate on one test file.
- If you change an installer, run `shellcheck install/*.sh`. CI checks syntax for each script and runs ShellCheck.
- If you change deployment files, run `docker compose config --quiet` and smoke-test the image on a Linux Docker host. Use a fresh Compose project or volume to avoid changing an existing installation.
- Include a short description of the behavior change and how you verified it. Remove setup tokens, bearer keys, device addresses, and other sensitive data from logs and screenshots.

CI runs on pull requests and pushes to `main`. It checks the advertised Node release lines, invokes the CLI directly, and starts the Docker Compose service with OpenTunnel disabled to verify the dashboard, health endpoint, and state initialization.
