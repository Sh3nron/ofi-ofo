# OFI OFO — design

Status: pre-release. One foot in, one foot out.

OFI OFO is a small, self-hosted program that turns the network around you
into MCP tools: a spare phone over ADB, Home Assistant, a printer, a router,
a NAS. It runs on a mini-PC, a NAS, a Proxmox LXC or a Docker host, and
publishes only its MCP endpoint through OpenTunnel. A cloud agent gets one
foot in your network and one foot out.

One install gives the user:

- a **web dashboard** on the LAN for pairing devices, creating agent keys,
  roles and tool permissions, and reading the audit log;
- an **MCP server** at `/mcp` exposing typed tools;
- an **OpenTunnel** connection that publishes only the MCP listener at a
  stable HTTPS hostname, so a NAT, CGNAT or restrictive firewall never
  matters and no inbound port is opened;
- an **`/v1` REST API** with per-agent keys, for Claude Code, Codex or a
  script running on the same machine.

An MCP client (Alia is the primary one) reaches the gateway as a normal custom MCP connection:

```
URL:    https://<route>.<tunnel-id>.opentunnel.xyz/mcp
Header: Authorization: Bearer ofo_<keyId>.<secret>
```

That reuses the MCP client's normal connection, approval, audit and tool
discovery paths. There is no custom relay protocol and no inbound port.

## Architecture

```
LAN browser ──► :7420 dashboard + /v1 + /mcp        (admin session or key)
                    │
                    ├── device modules (ADB, Home Assistant, HTTP, network)
                    └── audit ledger
                    ▲
Alia Worker ──HTTPS──┐
                    │  OpenTunnel (blind TLS, TLS ends in the gateway)
                    └── :7421 loopback /mcp + /v1   (key only, never the dashboard)
```

The **dashboard is never published**. OpenTunnel routes the loopback listener,
and that listener answers only key-authenticated `/mcp` and `/v1` plus
`/api/health`; every dashboard, setup, login and admin route is a 404 there.
The tunnel server is blind: it routes on SNI and cannot read plaintext or the
certificate key. Tunnel URLs are not authentication, so every MCP/REST call
needs a key.

## Security model

- **Admin:** username + password (scrypt), HttpOnly `SameSite=Strict` cookie.
  First run is claimed with a one-time setup token printed by the CLI and
  available over loopback. Login is rate limited.
- **Agent keys:** `ofo_<keyId>.<secret>`, stored as a scrypt hash. Shown once.
  Each key has a role (`operator` or `viewer`), a tool allowlist (or `*`) and
  a revoked flag. `viewer` keys can only call `read` tools.
- **Cloud:** Alia authenticates with one of those keys and inherits its role
  and allowlist. Per-bot approvals remain in Alia's app-tool rules. The
  gateway's own audit records caller, tool, outcome and duration.
- **Tool defaults:** every tool is enabled unless turned off in the dashboard.
  Write tools are marked `effect: "write"`.
- **No secrets in output:** Home Assistant tokens and key hashes never leave
  the process. Tool results are capped at 256 KB.
- **SSRF guard:** `http_request` blocks cloud metadata endpoints and non-HTTP
  schemes; private LAN addresses are the point of the tool.

## Files

| Area | Files | Owner |
| --- | --- | --- |
| Contract and types | `src/protocol.ts`, `src/types.ts` | spine |
| Store, crypto, auth, policy, audit | `src/store.ts`, `crypto.ts`, `auth.ts`, `policy.ts`, `audit.ts` | spine |
| HTTP spine | `src/app.ts`, `src/main.ts`, `src/http/http.ts`, `http/server.ts`, `http/static.ts` | spine |
| Setup, login, keys | `src/http/routes/{setup,auth,keys}.ts` | auth agent |
| Devices | `src/devices.ts`, `src/http/routes/devices.ts` | devices agent |
| MCP | `src/mcp/server.ts`, `src/http/routes/mcp.ts` | MCP agent |
| Tunnel | `src/tunnel.ts`, `src/http/routes/tunnel.ts` | tunnel agent |
| System/network/HTTP tools | `src/tools/{system,network,http}.ts` | tools agent |
| ADB tools | `src/tools/adb.ts` | ADB agent |
| Home Assistant tools | `src/tools/homeassistant.ts` | HA agent |
| Dashboard | `src/web/{index.html,app.css,app.js}` | UI agent |
| Admin + `/v1` | `src/http/routes/{admin,v1}.ts` | API agent |
| Installers, Docker, docs | `install/*`, `Dockerfile`, `docker-compose.yml`, `README.md`, `docs/operations.md` | install agent |

## HTTP contract

All bodies are JSON. Errors are `{ "error": string }` with a 4xx/5xx status.

### Public

| Route | Body / query | Response |
| --- | --- | --- |
| `GET /api/health` | | `{ ok, version }` |
| `GET /api/setup` | | `{ needsSetup, needsLogin, setupToken? }` (token only on loopback) |
| `POST /api/setup` | `{ token, username, password }` | `{ ok }` + session cookie |
| `POST /api/login` | `{ username, password }` | `{ ok }` + session cookie |
| `POST /api/logout` | | `{ ok }` |

### Session (admin)

| Route | Body / query | Response |
| --- | --- | --- |
| `GET /api/session` | | `{ username, version, startedAt }` |
| `POST /api/password` | `{ current, next }` | `{ ok }` |
| `GET /api/keys` | | `{ keys: [{ id, name, role, tools, createdAt, lastUsedAt?, revokedAt? }] }` |
| `POST /api/keys` | `{ name, role, tools }` | `{ key, token }` (token shown once) |
| `PATCH /api/keys/:id` | `{ name?, role?, tools?, revoked? }` | `{ key }` |
| `DELETE /api/keys/:id` | | `{ ok }` |
| `GET /api/devices` | | `{ adb, homeAssistant: { url, configured } }` |
| `POST /api/devices/adb` | `{ name, host, port }` | `{ device, connected, message }` |
| `POST /api/devices/adb/pair` | `{ name?, host, pairPort, code, connectPort? }` | `{ device, connected, message }` |
| `POST /api/devices/adb/:id/allow` | `{ packages }` | `{ device }` |
| `DELETE /api/devices/adb/:id` | | `{ ok }` |
| `GET /api/devices/adb/scan` | | `{ devices: [{ serial, state, model? }] }` |
| `PUT /api/devices/homeassistant` | `{ url, token? }` | `{ homeAssistant: { url, configured } }` |
| `DELETE /api/devices/homeassistant` | | `{ ok }` |
| `GET /api/overview` | | `{ version, startedAt, tunnel, counts, recent, settings }` |
| `GET /api/tools` | | `{ tools: [{ name, title, description, effect, enabled }] }` |
| `PUT /api/settings` | partial settings | `{ settings, restartRequired }` |
| `GET /api/audit` | `limit, tool, via, ok, since` | `{ entries }` |
| `DELETE /api/audit` | | `{ ok }` |
| `GET /api/events` | | SSE: `hello`, `audit`, `status`, `tunnel` |
| `GET /api/tunnel` | | `{ status, settings }` |
| `POST /api/tunnel/start` | | `{ status }` |
| `POST /api/tunnel/stop` | | `{ status }` |
| `POST /api/tunnel/restart` | | `{ status }` |

Settings: `bind`, `port`, `tunnelEnabled`, `tunnelPort`, `tunnelRoute`,
`publicUrl`, `auditInputs`, `logLevel`, `tools`. Changing `bind`, `port`,
`tunnelPort` or `tunnelRoute` requires a restart; the response says so.

### Key (LAN or tunnel)

| Route | Body / query | Response |
| --- | --- | --- |
| `GET /v1/status` | | `{ ok, version, tunnel, tools }` |
| `GET /v1/tools` | | `{ tools: [{ name, title, description, inputSchema, effect }] }` |
| `POST /v1/tools/:tool` | tool arguments | `{ ok: true, result }` or `{ ok: false, error: { code, message } }` |
| `GET /v1/audit` | `limit` | `{ entries }` (only this caller's calls) |

### MCP

`POST /mcp` is a stateless Streamable HTTP MCP endpoint:

- `initialize` → protocol version echoed, capabilities `{ tools: {} }`,
  `serverInfo: { name: "ofi-ofo", version }`.
- `notifications/*` → `202` with no body.
- `tools/list` → manifest with `readOnlyHint` derived from `effect`.
- `tools/call` → `{ content: [{ type: "text", text }], structuredContent?, isError }`.
- `ping`, `resources/list`, `prompts/list` are answered defensively.
- `GET /mcp` → `405` (no server-initiated stream), `DELETE /mcp` → `204`.

## Tools (v1)

| Tool | Effect | What it does |
| --- | --- | --- |
| `system_info` | read | OS, host, uptime, gateway version, interfaces |
| `network_probe` | read | DNS + TCP reachability and latency to a host:port |
| `network_wake_on_lan` | write | Magic packet to a MAC on the LAN |
| `http_request` | read/write | Guarded HTTP(S) request, for routers, printers, APIs |
| `adb_devices` | read | Configured phones and their state |
| `adb_status` | read | Model, Android version, battery, screen state |
| `adb_packages` | read | Installed packages, optionally filtered |
| `adb_launch_app` | write | Launch an allowlisted package |
| `adb_input` | write | Tap, swipe, type text, key events |
| `adb_open_url` | write | Open a URL in the phone's browser |
| `homeassistant_ping` | read | Connection check |
| `homeassistant_states` | read | Entities filtered by domain or search |
| `homeassistant_get_state` | read | One entity |
| `homeassistant_history` | read | Recent state history for one entity |
| `homeassistant_call_service` | write | Call a Home Assistant service |

Screen capture, phone files, messages and arbitrary shells are deliberately
out of scope for v1.

## Install

```bash
# Proxmox node shell: creates and provisions the LXC, then installs inside it
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/proxmox.sh)"

# Any Docker host or NAS
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/docker.sh)"
```

The Proxmox script follows the community-scripts flow: whiptail prompts for
CPU, RAM, disk, hostname, storage, bridge, IPv4 and an advanced page
(unprivileged, nesting, start on boot), downloads the Debian template, creates
the container with `pct create`, starts it, and runs the in-container
installer over `pct exec`. The container installer installs Node, ADB and the
gateway, writes a hardened systemd unit and prints the dashboard URL and
one-time setup token.

## Manual run

```bash
node src/main.ts serve
```

First run prints a setup token; open `http://<host>:7420/`, claim the
dashboard, create a key named e.g. "My agent", then add the custom MCP connection in
the client with the `/mcp` URL and `Authorization: Bearer <key>`.
