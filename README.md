# OFI OFO

**One foot in, one foot out.**

A small, self-hosted gateway that turns the devices on your own network into
MCP tools: an Android phone over ADB, Home Assistant, a printer or router
behind HTTP, Wake-on-LAN, and plain network probes. It runs on a spare
mini-PC, a NAS, a Proxmox LXC or a Docker host, and publishes only its MCP
endpoint through [OpenTunnel](https://opentunnel.xyz) — no inbound ports, no
port forwarding, no public dashboard.

A cloud agent gets one foot in your network and one foot out in the cloud.

```
LAN browser ──► :7420  dashboard + /api + /mcp + /v1      (admin session or key)
                      ├── ADB, Home Assistant, HTTP, network tools
                      └── audit log
                      ▲
Cloud agent ──HTTPS──┐
                     │  OpenTunnel (blind TLS; TLS ends inside the gateway)
                     └── :7421 loopback /mcp + /v1        (key only)
```

Alia is the primary client, but the endpoint is standard MCP: Claude Code,
Codex, Cursor or a local script can use the same `/mcp` or `/v1` API.

> **Status:** private pre-release. The repository stays private while the
> product is being built out. The public one-liners in `install/` only work
> once the repository is public; see [Installing](#installing) for the
> private-repository path.

## What it is

- **Gateway process** — Node, no build step (Node's type stripping runs the
  TypeScript sources directly), one JSON state file, one audit log.
- **Dashboard** on the LAN — first-run setup, agent keys and roles, device
  pairing, tool permissions, audit, tunnel controls.
- **MCP server** at `/mcp` — stateless Streamable HTTP, JSON-Schema tool
  manifests, read/write annotations.
- **REST API** at `/v1` — the same tools for scripts, with per-agent keys.
- **OpenTunnel client** in-process — creates/reuses the tunnel, routes only
  the loopback listener, and reports the public URL to the dashboard.
- **Installers** — Proxmox LXC and Docker/NAS, plus a hardened systemd unit.

## Requirements

- Node.js **>= 22** (the installers use Node 26). No build step.
- `adb` on `PATH` for the Android tools (Debian/Ubuntu:
  `android-tools-adb`; the Docker image bundles it).
- Outbound internet for OpenTunnel and, at install time, for `npm install`.

## Quick start from a checkout

```bash
git clone git@github.com:Sh3nron/ofi-ofo.git
cd ofi-ofo
npm install
OFIOFO_TUNNEL=1 node src/main.ts serve
```

On first run the gateway prints a one-time **setup token**. Open
`http://<host>:7420/`, enter the token, and choose the admin username and
password. Then create an agent key and connect an MCP client with the
dashboard's tunnel URL.

The packaged installers can do all of that for you: see
[docs/operations.md](docs/operations.md).

## Connect an agent

1. In the dashboard, **Agents → Create key**. Choose `operator` (or `viewer`
   for read-only) and copy the one-time `ofo_…` token.
2. Point the client at the tunnel URL from the dashboard:

```
URL:    https://<route>.<tunnel-id>.opentunnel.xyz/mcp
Header: Authorization: Bearer ofo_<keyId>.<secret>
```

For Alia: **Settings → Integrations → Add connection → Custom server**, then
the URL and header above. For a local script, use the same key against
`http://127.0.0.1:7420/v1`.

The tunnel URL is not authentication. Anyone who learns it still needs a key.

## CLI

```
ofi-ofo [serve] [--port 7420] [--bind 0.0.0.0]
ofi-ofo status
ofi-ofo setup-token
ofi-ofo key create <name> [--role operator|viewer] [--tools a,b,c]
ofi-ofo key list
ofi-ofo key revoke <keyId>
ofi-ofo doctor
```

`serve` is the default. The other commands are offline helpers against the
same state file; the installers use `setup-token` to print the first-run
token.

```bash
# The key the cloud agent will use (shown once):
node src/main.ts key create "My agent" --role operator

# A narrower key for a local script:
node src/main.ts key create codex --role operator --tools system_info,network_probe

# Diagnostics:
node src/main.ts status
node src/main.ts doctor
```

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `OFIOFO_DATA_DIR` | `~/.ofi-ofo` | State: `gateway.json`, `audit.jsonl`, tunnel identity |
| `OFIOFO_PORT` | `7420` | Dashboard + LAN API port |
| `OFIOFO_BIND` | `0.0.0.0` | Dashboard bind address |
| `OFIOFO_TUNNEL` | unset (off) | Set `1` to publish via OpenTunnel |
| `OFIOFO_TUNNEL_PORT` | `7421` | Loopback-only MCP/REST listener port |
| `OFIOFO_TUNNEL_ROUTE` | `ofi-ofo` | Route name: `https://<route>.<tunnel-id>.opentunnel.xyz/` |
| `OFIOFO_PUBLIC_URL` | empty | Manual public URL when the tunnel is off |
| `OFIOFO_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |

`--port`/`--bind` on `serve` override the persisted settings (they are written
into the state file). The installers also set `XDG_CONFIG_HOME`,
`XDG_DATA_HOME` and `XDG_STATE_HOME` so the OpenTunnel identity lives next to
`gateway.json`; the gateway itself does not read them. See `.env.example`.

## Project layout

```
bin/ofi-ofo.mjs        Package bin: imports src/main.ts.
src/
  main.ts                   CLI (serve/status/setup-token/key/doctor).
  app.ts                    Wiring: store, tools, tunnel, both listeners.
  protocol.ts               MCP/device manifest types and limits.
  store.ts                  JSON state (gateway.json), defaults, env parsing.
  auth.ts                   Sessions, agent keys (ofo_…), caller resolution.
  crypto.ts                 scrypt/SHA-256 helpers, token/id generation.
  policy.ts                 canCall(): role + allowlist + tool on/off.
  audit.ts                  Append-only audit.jsonl.
  tunnel.ts                 OpenTunnel manager + status mapping.
  devices.ts                DeviceAccess: configured ADB phones, HA config.
  logger.ts                 Tiny structured logger.
  mcp/server.ts             Stateless Streamable-HTTP MCP dispatch.
  tools/                    registry, execution pipeline, validation, and the
                            system/network/http/adb/homeassistant tool modules.
  http/                     Router, static serving, security headers, routes.
  web/                      Dashboard (index.html, app.css, app.js).
install/                    Proxmox and Docker installers.
docs/design.md              Design and security model.
docs/operations.md          Operator guide: install, update, troubleshoot.
```

State is one JSON file (`gateway.json`, atomic, 0600 in a 0700 directory)
plus an append-only `audit.jsonl`. All mutations go through the synchronous
`JsonStore`; the gateway is a single process, so snapshot reads are always
consistent.

Two listeners run in one process: the LAN listener (dashboard, `/api`, `/v1`,
`/mcp`) and the loopback tunnel listener (`/mcp`, `/v1`, `/api/health` only).
Every dashboard, setup, login and admin route is a 404 on the tunnel listener;
see `allowed()` in `src/http/server.ts`.

## HTTP and MCP surface

All bodies are JSON; errors are `{ "error": string }`. The full contract is
in [docs/design.md](docs/design.md). The parts other programs use:

```bash
# Health and setup
curl http://127.0.0.1:7420/api/health
curl http://127.0.0.1:7420/api/setup

# REST /v1 with an agent key
KEY='ofo_<keyId>.<secret>'
curl -H "Authorization: Bearer $KEY" http://127.0.0.1:7420/v1/status
curl -H "Authorization: Bearer $KEY" http://127.0.0.1:7420/v1/tools
curl -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"host":"printer.local","port":9100}' \
  http://127.0.0.1:7420/v1/tools/network_probe

# MCP /mcp (stateless Streamable HTTP)
curl -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  http://127.0.0.1:7420/mcp
curl -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  http://127.0.0.1:7420/mcp
curl -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"system_info","arguments":{}}}' \
  http://127.0.0.1:7420/mcp
```

`GET /mcp` is 405 (no server-initiated stream); `DELETE /mcp` is 204.
Notifications get 202 with no body.

## Tools

| Tool | Effect | Purpose |
| --- | --- | --- |
| `system_info` | read | Host OS/arch/uptime, gateway version |
| `network_probe` | read | DNS + TCP reachability/latency to host:port |
| `network_wake_on_lan` | write | Wake-on-LAN magic packet |
| `http_request` | write* | Guarded HTTP(S) request (LAN targets allowed, cloud metadata blocked) |
| `adb_devices` | read | Configured phones and online state |
| `adb_status` | read | Model, Android version, battery, screen |
| `adb_packages` | read | Installed packages (filterable, capped at 200) |
| `adb_launch_app` | write | Launch an allowlisted package |
| `adb_input` | write | Tap/swipe/text/key events |
| `adb_open_url` | write | Open a URL in the phone browser |
| `homeassistant_ping` | read | HA connection check |
| `homeassistant_states` | read | Entity states by domain/search |
| `homeassistant_get_state` | read | Single entity state |
| `homeassistant_history` | read | Recent state history |
| `homeassistant_call_service` | write | Call an HA service |

\* Classified `write` because non-GET methods change device state; GET/HEAD
only read. Screenshots, phone files, messages and arbitrary shells are out of
scope for this version.

## Installing

### Private repository (today)

The repository is private, so the raw-GitHub one-liners in `install/` do not
work yet. Use one of these:

**Docker / NAS — clone and build locally**

```bash
git clone git@github.com:Sh3nron/ofi-ofo.git /opt/ofi-ofo
cd /opt/ofi-ofo
docker compose up -d --build
```

The build only needs the local checkout and public npm packages. Ship an
image instead if the NAS has no Git:

```bash
docker build -t ofi-ofo:0.1.0 .
docker save ofi-ofo:0.1.0 | ssh nas 'docker load'
```

**Proxmox — create an LXC, push a checkout, install**

The Proxmox one-liner fetches from GitHub, so for a private repository create
the container first and run the in-container installer from a local copy
(push the checkout into the container, then run
`bash install/proxmox-install.sh` from `/opt/ofi-ofo`).

### Public (after release)

```bash
# Proxmox node shell
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/proxmox.sh)"

# Docker host / NAS
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/docker.sh)"
```

See [docs/operations.md](docs/operations.md) for paths, tokens, updates and
troubleshooting.

## Security notes

- The tunnel listener answers only key-authenticated `/mcp` and `/v1`, plus
  `/api/health`; setup, login, sessions and admin routes are 404 there.
- Keys are stored as scrypt hashes and shown once. `viewer` keys cannot see
  or call write tools.
- `http_request` blocks cloud metadata endpoints and embedded credentials,
  and does not follow redirects. Private/LAN addresses are allowed by design.
- Tool results are capped at 256 KB; calls time out. Home Assistant tokens
  never leave the process and are scrubbed from errors.
- The tunnel URL is not authentication. Treat the key as the secret and the
  URL as a bookmark.

## Tests

```bash
npm test            # vitest, src/**/*.test.ts
npm run typecheck   # tsc --noEmit
npm run dev         # node --watch src/main.ts
```

Covered: MCP dispatch, tunnel status mapping, ADB parsing/policy, network
tools, HTTP guards, setup/login/keys/admin, devices, Home Assistant tools and
a full HTTP/MCP integration test.

## Development notes

- Node type stripping runs the sources as-is: no `enum`/`namespace`, and
  relative imports carry `.ts` extensions.
- `src/protocol.ts` holds the MCP/device manifest types; there is no
  cross-repository wire contract anymore.
- The OpenTunnel profile (`ofi-ofo`) is stable per install so the public
  hostname survives restarts; changing the route requires a restart.
- Docker runs as uid 10001 with `HOME=/data` so adb keys persist on the
  volume.

## Roadmap

- Android screenshots and MCP image content.
- A local approval queue for `ask`-mode keys.
- A published image and a Home Assistant add-on.
- mDNS discovery for printers and NAS devices.
