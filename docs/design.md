# OFI OFO — design

Status: early (0.1.x). One foot in, one foot out.

[Docs index](README.md) · [Operator guide](operations.md) ·
[Security policy](../SECURITY.md)

OFI OFO is a small, self-hosted program that turns the network around you
into MCP tools: a spare phone over ADB, Home Assistant, a printer, a router,
a NAS. It runs on a mini-PC, a NAS, a Proxmox LXC or a Docker host, and
can publish its MCP and REST endpoints through OpenTunnel. A cloud agent gets one
foot in your network and one foot out.

One install gives the user:

- a **web dashboard** on the LAN for adding devices, creating agents and
  choosing what each one can reach, approving file requests, and reading the
  activity log;
- an **MCP server** at `/mcp` exposing typed tools;
- an optional **OpenTunnel** connection that publishes the gateway API at a
  stable HTTPS hostname without inbound port forwarding;
- an **`/v1` REST API** with per-agent keys, for Claude Code, Codex or a
  script running on the same machine.

Any MCP client reaches the gateway as a normal custom MCP connection:

```text
URL:    https://<route>.<tunnel-id>.opentunnel.xyz/mcp
Header: Authorization: Bearer ofo_<keyId>.<secret>
```

That reuses the MCP client's normal connection, approval, audit and tool
discovery paths. There is no custom relay protocol and no inbound port.

## Architecture

```text
LAN browser ──► :7420 dashboard + /v1 + /mcp        (admin session or key)
                    │
                    ├── device modules (ADB, Home Assistant, HTTP, network)
                    └── audit ledger
                    ▲
Cloud agent ──HTTPS──┐
                    │  OpenTunnel (blind TLS, TLS ends in the gateway)
                    └── :7421 loopback /mcp + /v1   (key only, never the dashboard)
```

The **dashboard is never published**. OpenTunnel routes the loopback listener,
and that listener serves key-authenticated `/mcp` and `/v1`, credential-scoped
desktop companion endpoints under `/api/desktop/v1`, and `/api/health`.
Every dashboard, setup, login and admin route is a 404 there. The companion's
one-time pairing and device credentials cannot authenticate MCP or REST calls.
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
- **Cloud:** a cloud-hosted MCP client authenticates with one of those keys
  and inherits its role and allowlist. Any per-bot approvals the client has
  apply on top of that scope. The
  gateway's own audit records caller, tool, outcome and duration.
- **Tool defaults:** every tool is enabled unless turned off in the dashboard.
  Write tools are marked `effect: "write"`.
- **Tool output:** The gateway does not return configured credentials or key
  hashes. Tool results are capped at 256 KiB.
- **SSRF guard:** `http_request` blocks cloud metadata endpoints and non-HTTP
  schemes; private LAN addresses are the point of the tool.

See the [contributor guide](../CONTRIBUTING.md#find-the-right-entry-point)
for the repository layout.

## Named home targets

The [home tool configuration](home-tools.md) stores a device directory and
per-key grants alongside gateway state. Tool execution projects only the
targets permitted for the current caller and tool into `ToolContext.home`.
Local Home Assistant access, image capture and MCP serialization stay in the
shared adapter or transport layer; `src/home/` tool modules choose logical
targets and implement their device-specific behavior. The event collector
runs independently of MCP sessions and only collects configured state changes.

When adding a home tool, register its eligible target kinds in
`src/home/contract.ts` and its implementation in `src/tools/index.ts`. Use the
projected `ToolContext.home.targets`; do not resolve caller-supplied URLs,
paths, device IDs, or service names in an adapter. Test the behavior with
fake device responses and test grants at the actual MCP/REST boundary.

## HTTP contract

All bodies are JSON. Dashboard, setup, and auth errors are
`{ "error": string }` with a 4xx/5xx status. A failed
`POST /v1/tools/:tool` returns
`{ "ok": false, "error": { "code", "message" } }`, with the status mapped
from the code: `unknown_tool` 404, `denied` 403, `invalid` 400, `timeout`
504, `too_large` 413, `unavailable` 404, `unsupported` 422, `offline` 503,
otherwise 500. Oversized JSON bodies are rejected with 413. MCP failures are
either a JSON-RPC error or a tool result with `isError: true`.

### Public

| Route | Body / query | Response |
| --- | --- | --- |
| `GET /api/health` | | `{ ok, version }` |
| `GET /api/setup` | | `{ needsSetup, needsLogin, setupToken? }` (token only on loopback) |
| `POST /api/setup` | `{ token, username, password }` | `{ ok }` + session cookie |
| `POST /api/login` | `{ username, password }` | `{ ok }` + session cookie |
| `POST /api/logout` | | `{ ok }` |

### Session (admin)

The core admin routes are below. The dashboard also uses the unified access
model (`/api/access/catalog`, `/api/keys/:id/access`), key rotation and
permanent delete, activity stats and CSV export, onboarding, sessions, the
devices summary and connect info. Every dashboard route, with request and
response shapes and SSE events, is documented in
[docs/ux-build/api-contract.md](ux-build/api-contract.md).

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
| `GET /api/tunnel` | | `{ status, settings, mcpUrl }` |
| `POST /api/tunnel/start` | | `{ status }` |
| `POST /api/tunnel/stop` | | `{ status }` |
| `POST /api/tunnel/restart` | | `{ status }` |

Settings: `bind`, `port`, `tunnelEnabled`, `tunnelPort`, `tunnelRoute`,
`publicUrl`, `logLevel`, `tools`. Changing `bind`, `port`,
`tunnelPort`, `tunnelRoute`, or `logLevel` requires a restart; the response
says so.
`mcpUrl` is the tunnel MCP URL while the tunnel is online, or
`<OFIOFO_PUBLIC_URL>/mcp` when the tunnel is off and a public URL is set.

### Key (LAN or tunnel)

| Route | Body / query | Response |
| --- | --- | --- |
| `GET /v1/status` | | `{ ok, version, tunnel, tools }` |
| `GET /v1/tools` | | `{ tools: [{ name, title, description, inputSchema, effect }] }` |
| `POST /v1/tools/:tool` | tool arguments | `{ ok: true, result }` or `{ ok: false, error: { code, message } }` |
| `GET /v1/audit` | `limit` | `{ entries }` (only this caller's calls) |

On the dashboard listener, a signed-in admin session may also call `/v1`
routes; the tunnel listener requires an agent key. `/v1` is rate-limited to
120 requests per minute per key or session, and excess requests get `429`
with `{ "error": "Too many requests." }`.

Audit history is scoped to the key ID, so renaming a key does not change
its history. Entries from older releases without key IDs are available in
the admin audit view only. The gateway records call metadata, not arguments.

### MCP

`POST /mcp` is a stateless Streamable HTTP MCP endpoint:

- `initialize` → protocol version echoed, capabilities
  `{ tools: { listChanged: false } }`, and
  `serverInfo: { name: "ofi-ofo", version }`.
- `notifications/*` → `202` with no body.
- `tools/list` → manifest with `readOnlyHint` derived from `effect`.
- `tools/call` → `{ content, structuredContent?, isError }`. `content`
  contains a text block and, for supported image results, a native image
  block. See [MCP image results](local-workstation.md#mcp-image-results).
- `ping`, `resources/list`, `prompts/list` are answered defensively.
- `GET /mcp` → `405` (no server-initiated stream), `DELETE /mcp` → `204`.

## Tools (v1)

See the [registered tool list](operations.md#tools) for each tool's effect
and links to the home, workspace, remote desktop, and SSH contracts.

## Install

See [Installing](operations.md#installing) for the Debian/Ubuntu systemd
installer, the Proxmox node wrapper, Docker Compose, and direct source runs.
All official installers use the public GitHub repository over HTTPS; an
offline or pinned install is covered under
[advanced installation](operations.md#advanced-offline-or-pinned-installs).
