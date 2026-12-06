# OFI OFO dashboard API contract (UX redesign)

Status: Phase A contract. This is the single document the web app builds against.
Implemented by the backend agent; update this file if the implementation has to change.

All paths are relative to the gateway origin (`http://<host>:<port>`), except the
`/mcp` and `/v1` agent APIs, which are also reachable through the public tunnel.

## 1. Conventions

- **Format** — every JSON request and response is UTF-8 JSON. Requests with a
  body must send `content-type: application/json`. Response bodies are
  `no-store`.
- **Timestamps** — epoch milliseconds (numbers), except where a string is
  explicitly noted (CSV export time, Home Assistant entity times).
- **IDs** — opaque strings. Never parse them. Keys are `key_…`, sessions
  `session_…`, ADB devices `dev_…`, desktop devices `desk_…`, workspace
  requests `req_…`, uploads `upl_…`.
- **Ids in the access model** — access item IDs are namespaced:
  `home:<targetId>`, `ssh:<loginId>`, `android`, `homeassistant`, `network`,
  `wake-on-lan`, `gateway`. Audit `item` values add `android:<adbDeviceId>` for a
  call made to one specific phone. The `android` access item and the
  `android` audit filter also match `android:<id>` entries.
- **Dashboard auth** — a successful setup/login sets the cookie
  `ofi_ofo_session` (`HttpOnly; SameSite=Strict; Path=/`, `Secure` over TLS,
  7-day sliding TTL). Every `/api/*` route marked `session` below requires it.
  A missing/expired session is `401 {"error":"Authentication is required."}`.
  A valid session with the wrong role (never happens today) is
  `403 {"error":"Not allowed."}`. Sessions are the only dashboard credential;
  agent keys (`Authorization: Bearer …`) get `403` on dashboard routes.
- **Tunnel restriction** — the tunnel listener (the loopback port published by
  OpenTunnel) exposes only `GET /api/health`, `POST /mcp` (key auth), the
  `/v1/*` agent API (key auth), and the desktop-device protocol
  (`/api/desktop/v1/*`). Every other route, including every new route in this
  document, returns `404` on the tunnel listener. Do not build clients that
  assume otherwise.
- **Errors** — `{"error": "<human sentence>"}` with an HTTP status. Some routes
  add extra fields (noted below). Validation errors are `400`, a stale
  optimistic-concurrency revision is `409`, a missing object is `404`.
- **Revision strings** — `revision` values are SHA-256 hex digests of the
  stored JSON config. Send the revision you last read; a mismatch means another
  tab changed the config, so reload before saving.
- **Secrets** — token hashes, session hashes, Home Assistant tokens, SSH
  private keys and agent secrets never appear in any response. A raw agent
  token appears exactly once, in the `POST /api/keys` or
  `POST /api/keys/:id/rotate` response.
- **Role vocabulary** — API values stay `viewer` / `operator`; UI copy is
  **Can view** / **Can control**. A viewer may never be granted a
  `write`-effect tool (the server rejects it, it does not silently drop it).

## 2. Setup, login, account

### `GET /api/setup` — public

Tells the unclaimed/claimed state. On loopback, while unclaimed, the token is
included so the setup screen can hide the field.

```json
{
  "needsSetup": true,
  "needsLogin": false,
  "setupToken": "…"          // optional; loopback + unclaimed only
}
```

### `POST /api/setup` — public

```json
{ "token": "…", "username": "admin", "password": "…" }
```

Success `200 { "ok": true }` plus `Set-Cookie`. Errors:

- `409 {"error":"Setup has already been completed."}`
- `400 {"error":"Invalid setup token."}`
- `400 {"error":"Invalid username."}` — 2–40 chars of `A-Z a-z 0-9 . _ -`
- `400 {"error":"Password must be 10 to 200 characters."}`

### `POST /api/login` — public

```json
{ "username": "admin", "password": "…" }
```

Success `200 { "ok": true }` plus `Set-Cookie`. Errors:
`401 {"error":"Wrong username or password."}`,
`429 {"error":"Too many attempts. Wait a minute."}` (8 attempts/minute per
address + username).

### `POST /api/logout` — session

Destroys the current session. `200 { "ok": true }`, clears the cookie.

### `GET /api/session` — session

```json
{ "username": "admin", "version": "0.1.0", "startedAt": 1765000000000 }
```

### `POST /api/password` — session

```json
{ "current": "…", "next": "…" }
```

Success `200 { "ok": true }`. All **other** sessions are destroyed; the current
one stays signed in. Errors: `401 {"error":"Current password is incorrect."}`,
`400 {"error":"Password must be 10 to 200 characters."}`.

### `GET /api/sessions` — session

Returns a **JSON array**, newest first:

```json
[
  {
    "id": "session_…",        // opaque, not the cookie secret
    "createdAt": 1765000000000,
    "lastSeenAt": 1765000300000, // optional
    "current": true
  }
]
```

### `DELETE /api/sessions/others` — session

Signs out every other session. `200 { "ok": true, "signedOut": 2 }`. The caller's
session keeps working.

## 3. Onboarding

Onboarding is derived from real state, never stored per step. Only `dismissed`
is persisted (in gateway settings).

### `GET /api/onboarding` — session

```json
{
  "dismissed": false,
  "steps": {
    "deviceAdded": true,
    "agentCreated": true,
    "agentConnected": false
  }
}
```

- `deviceAdded` — any ADB device, Home Assistant config, home target, SSH
  server/login or desktop device exists.
- `agentCreated` — any non-revoked agent key exists.
- `agentConnected` — any key has `lastUsedAt` (a revoked key still counts: the
  step was completed when it connected).

### `PUT /api/onboarding` — session

```json
{ "dismissed": true }
```

Success `200` with the same body as `GET`. `400` if `dismissed` is not a boolean.

## 4. Agents (keys)

Public key shape used everywhere (never includes `hash`, `prefix` or `token`):

```json
{
  "id": "key_…",
  "name": "Claude on laptop",
  "role": "operator",          // "operator" | "viewer"
  "tools": "*"                 // "*" or string[]
  "createdAt": 1765000000000,
  "lastUsedAt": 1765000300000, // optional
  "revokedAt": 1765000400000   // optional
}
```

### `GET /api/keys` — session

```json
{ "keys": [ /* public key objects, active and revoked */ ] }
```

### `POST /api/keys` — session

Two accepted bodies.

**Legacy (no `access`)** — unchanged behaviour:

```json
{ "name": "Nightly script", "role": "operator", "tools": "*" }
```

`tools` may now also be `[]`, which creates an agent that can call nothing.

**One-call New Agent** — `access` uses the unified access model (§5):

```json
{
  "name": "Claude on laptop",
  "access": {
    "role": "viewer",
    "items": [
      { "id": "home:living-tv", "tools": ["android_screenshot"] },
      { "id": "ssh:dev-box", "ssh": { "read": ["uptime"] } }
    ],
    "homeRevision": "…",   // optional
    "sshRevision": "…"     // optional
  }
}
```

When `access` is present it wins; top-level `role`/`tools` are ignored.
Response:

```json
{
  "key": { /* public key */ },
  "token": "ofo_key_….secret",
  "access": { /* same shape as GET /api/keys/:id/access */ }
}
```

Errors: name `400 {"error":"Name must be 1 to 60 characters."}`;
bad role `400 {"error":"Role must be operator or viewer."}`;
bad tools `400 {"error":"Tools must be \"*\" or a list of known tool names."}`;
access errors as in `PUT /api/keys/:id/access`; stale revisions `409`.

### `PATCH /api/keys/:id` — session

Partial legacy update:

```json
{ "name": "…", "role": "viewer", "tools": ["system_info"], "revoked": true }
```

All fields optional. `revoked:true` revokes, `revoked:false` restores (clears
`revokedAt`). Returns `{ "key": { … } }`. `404 {"error":"Key not found."}`.

### `DELETE /api/keys/:id` — session

Revokes (soft delete). `200 { "ok": true }`. Idempotent for an
already-revoked key.

### `POST /api/keys/:id/rotate` — session

Issues a new secret for the same key id. All grants keep working; the old token
stops working immediately.

```json
{ "key": { /* public key */ }, "token": "ofo_key_….newsecret" }
```

Errors: `404 {"error":"Key not found."}`;
`409 {"error":"Restore this agent before replacing its key."}`.

### `DELETE /api/keys/:id/permanent` — session

Hard-deletes an already-revoked key and all of its home and SSH grants.
`200 { "ok": true }`.

Errors: `404 {"error":"Key not found."}`;
`409 {"error":"Revoke this agent before deleting it."}`.

## 5. Unified access model

### 5.1 Tool catalog classification

Every registered tool belongs to exactly one catalog type. Per-target home and
SSH items list the tools that can apply to that device; integration items are
always present so no tool can be orphaned.

| Type | Item ID | Tools |
|---|---|---|
| Android | `android` | `adb_devices`, `adb_status`, `adb_packages`, `adb_launch_app`, `adb_input`, `adb_open_url` |
| Smart home | `homeassistant` | `homeassistant_ping`, `homeassistant_states`, `homeassistant_get_state`, `homeassistant_history`, `homeassistant_call_service` |
| Network | `network` | `network_probe` |
| Wake-on-LAN | `wake-on-lan` | `network_wake_on_lan` |
| Gateway | `gateway` | `system_info`, `http_request` |
| Computer (SSH) | `ssh:<loginId>` | `ssh_read`, `ssh_run`, `ssh_sudo` (only modes the login offers) |

Home targets (`home:<targetId>`) use exactly the tools in `HOME_TOOLS` for their
kind:

| Target kind | Type label | Tools |
|---|---|---|
| `entity` | Smart home | `home_list_devices`, `home_get_room_state`, `home_get_events` (only when `events:true`) |
| `scene` | Smart home | `home_list_devices`, `home_run_scene` |
| `camera` | Smart home | `home_list_devices`, `camera_snapshot` |
| `media` | Smart home | `home_list_devices`, `home_get_room_state`, `media_control` |
| `speaker` | Smart home | `home_list_devices`, `home_announce` |
| `android` | Android | `home_list_devices`, `android_screenshot`, `android_read_screen` |
| `printer` | Printer | `home_list_devices`, `printer_submit_job` |
| `nas` | Files | `home_list_devices`, `nas_find_document` |
| `workspace` | Files | `home_list_devices`, `local_pick_file`, `local_read_artifact`, `local_document_process`, `local_transcribe_recording`, `local_query_table`, `local_video_clip`, `local_restore_file`, `android_import_photos`, `local_archive_inspect`, `local_compare_documents`, `local_video_contact_sheet`, `local_search_mail_archive`, `local_verify_copy`, `local_redact_document`, `local_ebook_lookup` |
| `repo` | Files | `home_list_devices`, `local_repo_review` |
| `browser` | Browser | `home_list_devices`, `browser_read_shared_tab`, `browser_control` |
| `desktop` | Desktop app | `home_list_devices`, `desktop_assist` |
| `remote_desktop` | Remote desktop | `home_list_devices`, `desktop_snapshot`, `desktop_read_controls`, `desktop_move`, `desktop_click`, `desktop_key`, `desktop_type` |
| `photos` | Photos | `home_list_devices`, `photo_library_find` |

`home_list_devices` is repeated deliberately: it can read any granted home
target, so it is granted per target the agent receives. A tool name may
therefore appear under several *items* but never under more than one item
*type*.

### 5.2 Shapes

**Tool view**

```json
{
  "name": "printer_submit_job",
  "title": "Submit print job",
  "description": "Print a document on the configured printer.", // one plain sentence
  "effect": "write"                                            // "read" | "write"
}
```

**Catalog item**

```json
{
  "id": "home:living-tv",
  "source": "home",              // "home" | "ssh" | "integration"
  "type": "Android",             // human label
  "kind": "android",             // target kind or integration/ssh kind
  "name": "Living room TV",
  "room": "Living Room",         // home items only
  "available": true,             // false for integration groups not configured yet
  "description": "A configured device in Living Room.",
  "tools": [ /* tool views, all effects */ ],
  "ssh": {                       // ssh items only
    "targetId": "dev-box",
    "username": "ofi_reader",
    "tier": "read",              // "read" | "run" | "sudo"
    "server": { "id": "lxc", "host": "192.168.50.47", "port": 22 },
    "actions": {
      "read": [{ "id": "uptime" }],
      "run": [],
      "sudo": []
    }
  }
}
```

**Access selection** (the thing the UI edits)

```json
{
  "id": "home:living-tv",
  "name": "Living room TV",
  "type": "Android",
  "kind": "android",
  "room": "Living Room",
  "tools": ["home_list_devices", "android_screenshot"],
  "ssh": { "read": [], "run": [], "sudo": [] } // ssh items only
}
```

An access selection means: this item is ticked; `tools` is the chosen subset.
Omitted `tools` in a PUT means "every tool of this item that the role allows".
`ssh` omitted means "every action of every mode whose tool is selected".

### 5.3 `GET /api/access/catalog` — session

Every item that could be granted, plus the current revisions:

```json
{
  "revision": { "home": "sha256…", "ssh": "sha256…" },
  "items": [ /* catalog items, catalog order */ ]
}
```

Order: home targets (Home Assistant kinds first, then the rest, alphabetical by
room/name), SSH logins (server, then username), then integration items in this
order: `android`, `homeassistant`, `network`, `wake-on-lan`, `gateway`.
Integration items are always returned; `available` says whether the underlying
service/device is configured.

### 5.4 `GET /api/keys/:id/access` — session

The current state of one key in the unified model:

```json
{
  "keyId": "key_…",
  "role": "operator",
  "items": [ /* access selections, catalog order */ ],
  "revision": { "home": "sha256…", "ssh": "sha256…" }
}
```

A key created as `tools:"*"` is represented as every integration item ticked
with all its role-applicable tools, plus exactly the home/SSH items it holds
grants for. A key with no access returns `items: []`. A revoked key is still
readable. `404 {"error":"Key not found."}`.

### 5.5 `PUT /api/keys/:id/access` — session

Atomically replaces this key's `role`, `tools`, home grants and SSH grants. No
other key's grants change.

```json
{
  "role": "operator",
  "items": [
    { "id": "home:living-tv", "tools": ["home_list_devices", "android_screenshot"] },
    { "id": "ssh:dev-box", "tools": ["ssh_read"], "ssh": { "read": ["uptime"], "run": [], "sudo": [] } }
  ],
  "homeRevision": "sha256…",   // optional; 409 if stale
  "sshRevision": "sha256…"     // optional; 409 if stale
}
```

Response `200`:

```json
{ "key": { /* public key */ }, "access": { /* same as GET …/access */ } }
```

Rules and errors:

- `400 {"error":"Access must be a JSON object."}`
- `400 {"error":"Role must be operator or viewer."}`
- `400 {"error":"Items must be a list."}` / too many (>200) items
- `400 {"error":"Unknown access item: xyz."}`
- `400 {"error":"An access item is repeated."}`
- `400 {"error":"Choose at least one tool for Living room TV, or leave tools out to allow all of them."}`
- `400 {"error":"That tool does not apply to Living room TV."}`
- `400 {"error":"A viewer cannot use tools that change things. Choose Can control or remove android_screenshot."}`
- `400 {"error":"That SSH action does not apply to dev-box."}`
- `400 {"error":"A viewer cannot be given SSH run or sudo actions."}`
- `400 {"error":"SSH actions need the matching SSH tool selected."}`
- `409 {"error":"Devices changed since the access editor opened. Reload and try again."}`
- `409 {"error":"Restore this agent before changing its access."}` for a revoked key.
- `404 {"error":"Key not found."}`

Semantics:

- `items: []` is legal and produces `tools: []`; the agent can call nothing.
- Viewer selections are limited to `effect:"read"` tools and SSH `read` actions.
  An explicit write tool is an error, not a silent drop.
- The server derives `key.tools` as the union of every selected tool. It is
  never `"*"` after this call.
- Home grants are written per selected tool and target; SSH grants per selected
  login, with arrays filtered to the selected SSH mode tools.

## 6. Devices

### `GET /api/devices` — session

```json
{
  "adb": [
    {
      "id": "dev_…", "name": "Living room TV", "host": "192.168.1.20",
      "port": 5555, "serial": "192.168.1.20:5555",
      "allowPackages": ["com.netflix.ninja"], "createdAt": 1765000000000,
      "pairedAt": 1765000000000
    }
  ],
  "homeAssistant": { "url": "http://homeassistant.local:8123", "configured": true }
}
```

`serial`, `pairedAt` are optional. The Home Assistant token is never returned.

### `GET /api/devices/adb/scan` — session

Runs `adb devices -l`; `200 { "devices": [{ "serial": "…", "state": "device", "model": "…" }] }`.
`502 {"error":"…"}` when adb is missing/fails.

### `POST /api/devices/adb` — session

```json
{ "name": "Living room TV", "host": "192.168.1.20", "port": 5555 }
```

`200 { "device": { … }, "connected": true, "message": "connected to …" }`.
Validation errors mention the field (`Invalid device name.`, `Invalid host.`,
`Invalid port.`).

### `POST /api/devices/adb/pair` — session

```json
{ "host": "192.168.1.20", "pairPort": 37000, "code": "123456",
  "connectPort": 5555, "name": "Living room TV" }
```

`code` is exactly six digits. All fields except `name`/`connectPort` are
required. Returns `{ "device": …, "connected": boolean, "message": "…" }`.

### `POST /api/devices/adb/:id/allow` — session

```json
{ "packages": ["com.netflix.ninja"] }
```

Replaces the app allowlist (max 100). `200 { "device": { … } }`,
`404 {"error":"Device not found"}`.

### `DELETE /api/devices/adb/:id` — session

Disconnects and removes the device. `200 { "ok": true }`.

### `PUT /api/devices/homeassistant` — session

```json
{ "url": "http://homeassistant.local:8123", "token": "long-lived token" }
```

`token` may be omitted when one is already stored. `200
{ "homeAssistant": { "url": "…", "configured": true } }`.

### `DELETE /api/devices/homeassistant` — session

`200 { "ok": true }`.

### `GET /api/devices/summary` — session

One unified list for the Devices screen. Sources: ADB devices, Home Assistant,
home targets, SSH servers, desktop devices. Home targets of kind `android` and
`remote_desktop` are folded into their physical ADB/desktop rows to avoid
duplicates; their calls and access are included in those rows.

```json
{
  "devices": [
    {
      "id": "adb:dev_…",             // unique row id
      "name": "Living room TV",
      "type": "Android",             // human label
      "kind": "android",             // android | homeassistant | <target kind> | ssh | remote_desktop
      "status": "online",            // "online" | "offline" | "warning" | "unknown"
      "statusText": "Online",        // always plain words, never colour alone
      "callsToday": 142,             // last 24 hours
      "agentsWithAccess": 2,
      "detailId": "dev_…",           // id for the detail screen
      "detailType": "adb",           // adb | homeassistant | home_target | ssh | desktop
      "accessItemId": "android",     // catalog item to open in the access editor
      "room": "Living Room"          // optional, home targets
    }
  ]
}
```

Order: `callsToday` descending, then `name`. Status meaning:

- ADB: `online`/`offline`/`warning` (unpaired) from the existing device scan
  cache, `unknown` while the first scan is in flight.
- Home Assistant: `online` when configured (the gateway cannot cheaply verify
  every HA state; `statusText` is `"Configured"`).
- Home target: `android`/`remote_desktop` follow the physical device; file
  targets report `Folder available`/`Folder missing`; HA kinds report
  `Configured` or `Home Assistant not configured`; everything else
  `Configured`.
- SSH server: `unknown` with `Credential added`, or `warning` with
  `Credential needed` / `Some credentials missing`.
- Desktop device: `online` `Sharing now`, `unknown` `Ready`, or `warning`
  `Waiting for pairing`.

### `GET /api/devices/adb/:id/packages` — session

Installed third-party apps (the Android allowlist checklist):

```json
{
  "packages": [{ "package": "com.netflix.ninja" }],
  "total": 1,
  "truncated": false
}
```

`label` is optional and normally omitted (the platform does not give labels
cheaply). `404 {"error":"Device not found"}`, `409 {"error":"Connect this phone
first, then load its apps."}`, `502 {"error":"adb could not list apps: …"}`.
The list is capped at 500 packages.

### Desktop pairing

- `GET /api/desktop/devices` — session →
  `{ "devices": [{ "id": "desk_…", "name": "Studio Mac", "paired": true,
  "share": { "mode": "view", "keyId": "key_…" } }] }` (`share` may be `null`).
- `POST /api/desktop/pair` — session `{ "name": "Studio Mac" }` → `201
  { "deviceId": "desk_…", "pairCode": "ofo_desktop_pair_…", "expiresAt": ms }`.
  `409` at the 50-device limit, `400` for a bad name.
- `DELETE /api/desktop/devices/:id` — session → `200 { "ok": true }` / `404`.
- `POST /api/desktop/devices/:id/release` — session → `200 { "ok": true }`.
- Device protocol (desktop credentials, not the dashboard cookie; available on
  the tunnel): `POST /api/desktop/v1/enroll` (`desktop-pair` auth),
  `POST /api/desktop/v1/start|poll|result|release` (`desktop-device` auth).
  These are for the companion app only; the dashboard never calls them.

### Home targets (Advanced)

- `GET /api/home` — session →

```json
{
  "config": { "targets": [ /* HomeTarget */ ], "grants": [ /* {keyId,tool,targets} */ ] },
  "revision": "sha256…",
  "keys": [{ "id": "key_…", "name": "…", "role": "viewer" }],
  "android": [{ "id": "dev_…", "name": "…" }],
  "desktop": [{ "id": "desk_…", "name": "…" }]
}
```

- `PUT /api/home` — session `{ "revision": "…", "config": { … } }` → same shape
  as GET. `409 {"error":"Home configuration changed. Reload it before saving."}`;
  validation messages describe the offending target/grant.

`HomeTarget` fields: `id` (lowercase `[a-z][a-z0-9_-]{0,59}`), `name`, `room`,
`kind`, plus kind-specific fields: `entityId` (entity/scene/camera), `events`
(entity), `deviceId` (android/remote_desktop), `playback`/`display`/`audio`/
`actions`/`sources` (media), `players`/`ttsEntity` (speaker), `url` (printer/
photos), `root` (nas/workspace/repo), `photoDeviceId` (workspace), `endpoint`/
`tokenEnv`/`origins` (browser), `windowId` (desktop), `tokenEnv`/`albumId`
(photos). See `src/home/contract.ts` for the exact union.

### SSH (Advanced)

- `GET /api/ssh` — session →

```json
{
  "config": {
    "servers": [{ "id": "lxc", "host": "192.168.50.47", "port": 22, "hostKey": "ssh-ed25519 …" }],
    "logins": [{ "id": "reader", "serverId": "lxc", "username": "ofi_reader", "tier": "read",
                 "actions": [{ "id": "uptime", "mode": "read", "argv": ["/usr/bin/uptime"] }] }],
    "grants": [{ "keyId": "key_…", "targetId": "reader", "read": ["uptime"], "run": [], "sudo": [] }]
  },
  "revision": "sha256…",
  "keys": [{ "id": "key_…", "name": "…", "role": "viewer", "tools": ["…"] }],
  "credentials": [{ "targetId": "reader", "present": true }]
}
```

- `PUT /api/ssh` — session `{ "revision": "…", "config": { … } }` → same shape.
  `409 {"error":"SSH configuration changed. Reload it first."}`. New grants
  require an active key with the matching role and `ssh_<mode>` tool.
- `PUT /api/ssh/logins/:id/credential` — session `{ "revision": "…", "privateKey": "-----BEGIN…" }`
  → same shape as GET. `404 {"error":"SSH login not found."}`.
- `DELETE /api/ssh/logins/:id/credential` — session, same body without
  `privateKey` → same shape.

Private keys are never echoed or stored in `gateway.json`.

## 7. Requests (workspace files)

Request view (also used by SSE and the bell):

```json
{
  "requestId": "req_…",
  "targetId": "workspace",
  "targetName": "Workspace",
  "hasRoot": true,
  "message": "Pick the latest invoice",
  "requestedBy": "Claude on laptop",
  "createdAt": 1765000000000,
  "expiresAt": 1765086400000
}
```

- `GET /api/workspace/requests` — session →
  `{ "requests": [ /* request view */ ] }` (oldest first).
- `POST /api/workspace/requests/:id/approve` — session
  `{ "artifactId"?: "…", "relativePath"?: "…" }` → `{ "request": { … } }`
  (`{ requestId, status:"approved", targetId, artifactId, name, size }`).
  `403` if access to the target changed; `404` if gone/expired.
- `POST /api/workspace/requests/:id/deny` — session `{}` →
  `{ "request": { "requestId": "req_…", "status": "denied", "targetId": "…" } }`.
- `POST /api/workspace/uploads` — session `{ "requestId"?: "…", "targetId"?: "…" }`
  → `{ "upload": { "uploadId": "upl_…", "chunkMaxBytes": 262144,
  "maxBytes": 16777216, "expiresAt": ms } }`. One of the two ids is required.
- `POST /api/workspace/uploads/:id/chunks` — session
  `{ "offset": 0, "data": "<canonical base64 ≤256 KiB>" }` →
  `{ "upload": { "uploadId": "…", "offset": 0, "size": 262144 } }`.
- `POST /api/workspace/uploads/:id/complete` — session `{ "name": "invoice.pdf" }`
  → `{ "artifact": { "artifactId": "art_…", "name": "invoice.pdf", "size": 1234 } }`.
- `DELETE /api/workspace/uploads/:id` — session → `{ "ok": true }`.

## 8. Activity

Audit entry shape:

```json
{
  "id": "aud_…",                // stable id; absent on older entries
  "at": 1765000000000,
  "tool": "printer_submit_job",
  "effect": "write",
  "via": "cloud",              // "local" | "cloud"
  "caller": "Claude on laptop",
  "keyId": "key_…",            // optional
  "item": "home:office-printer", // optional; new entries always carry it
  "ok": true,
  "durationMs": 84,
  "error": "…"                 // optional
}
```

`item` is the catalog item the call was attributed to (`home:<targetId>`,
`ssh:<loginId>`, `android:<adbDeviceId>`, `homeassistant`, `network`,
`wake-on-lan`, `gateway`, or the legacy group `home`/`ssh`/`android` for old
entries). It never contains tool inputs or secrets.

`id` is a stable opaque string (`aud_…`) assigned when a new entry is
appended. Entries written before ids existed have no `id`; clients fall back
to their timestamp/shape signature for those. The same value is sent on the
SSE `audit` event, so live rows de-duplicate against the fetched page.

### `GET /api/audit` — session

Query parameters (all optional):

- `limit` — 1…500, default 100.
- `tool` — exact tool name.
- `via` — `local` | `cloud`.
- `ok` — `true` | `false`.
- `since` — epoch ms, inclusive.
- `keyId` — exact agent key id.
- `item` — catalog item id. `android`, `home`, `ssh` match their
  namespaced entries too; `home:living-tv` is exact.
- `before` — epoch ms, **exclusive** cursor. When present, the file history is
  read (current `audit.jsonl` and `audit.jsonl.1`), not just the 500-entry ring.

Response:

```json
{
  "entries": [ /* audit entries, newest first */ ],
  "nextBefore": 1764999990000
}
```

`nextBefore` is present only when a full page was returned; pass it as the next
`before` to continue. Entries older than the 500-entry ring are available this
way up to the rotated files.

### `GET /api/audit/export.csv` — session

Same filters as `GET /api/audit` (`tool`, `via`, `ok`, `since`, `keyId`,
`item`; no `limit`/`before`). Returns `text/csv; charset=utf-8` with
`content-disposition: attachment; filename="activity.csv"`, at most 50,000
rows, newest first. Header:

```
time,at,tool,effect,via,caller,keyId,item,ok,durationMs,error
```

`time` is ISO-8601. Fields are RFC 4180 quoted; values that begin with
`= + - @` are prefixed with `'` so spreadsheet apps do not execute them.

### `GET /api/activity/stats` — session

Query parameters:

- `range` — `24h` | `7d` | `30d` | `all` (default `24h`).
- `keyId` — optional exact agent key id.
- `item` — optional catalog item id (same matching as `/api/audit`).
- `ok` — optional `true` | `false`; limits buckets, totals, `byItem` and
  `byTool` to succeeded or failed calls. The Activity Result filter sends it,
  so every chart follows the list. Invalid value →
  `400 {"error":"ok must be true or false."}`.

Response:

```json
{
  "range": "24h",
  "buckets": [{ "at": 1764993600000, "calls": 12, "errors": 1 }],
  "total": 1284,
  "errors": 23,
  "previousTotal": 1146,
  "byItem": [{ "id": "home:living-tv", "name": "Living room TV", "calls": 142 }],
  "byTool": [{ "tool": "android_screenshot", "calls": 96 }]
}
```

- Bucket size: 24h → 1 hour (24 buckets), 7d → 6 hours (28), 30d → 1 day (30),
  `all` → adaptive, at most 60 buckets, ending at the current bucket.
  `at` is the bucket start. Empty buckets are included.
- `previousTotal` is the call count in the immediately preceding window of the
  same length (24h/7d/30d). It is `0` for `all`.
- `byItem` / `byTool` cover the selected window, sorted by calls descending.
  Older entries without `item` are attributed by tool group (Home devices,
  SSH servers, Android, Home Assistant, Network, Wake-on-LAN, Gateway).
- Invalid `range` → `400 {"error":"range must be 24h, 7d, 30d or all."}`.

### `DELETE /api/audit` — session

Clears the in-memory ring and truncates `audit.jsonl`. `200 { "ok": true }`.

## 9. Overview, tools, settings, tunnel, connect

### `GET /api/overview` — session

```json
{
  "version": "0.1.0",
  "startedAt": 1765000000000,
  "tunnel": { "state": "disabled", "url": null, "hostname": null, "route": "ofi-ofo", "since": null },
  "counts": { "keys": 3, "devices": 4, "tools": 52, "totalTools": 55 },
  "recent": [ /* 10 audit entries */ ],
  "settings": { "bind": "0.0.0.0", "port": 7420, "tunnelEnabled": false,
                "tunnelPort": 7421, "tunnelRoute": "ofi-ofo", "publicUrl": "",
                "tools": {}, "logLevel": "info" }
}
```

### `GET /api/tools` — session

```json
{ "tools": [{ "name": "…", "title": "…", "description": "…", "effect": "read", "enabled": true }] }
```

### `PUT /api/settings` — session

Partial patch: `{ "bind"?, "port"?, "tunnelEnabled"?, "tunnelPort"?,
"tunnelRoute"?, "publicUrl"?, "logLevel"?, "tools"? }` where `tools` is
`{ "<toolName>": boolean }`. Response `{ "settings": { … }, "restartRequired":
boolean }`. Invalid values `400 {"error":"Invalid …"}`. `tunnelEnabled` starts or
stops the tunnel immediately.

### `GET /api/tunnel` — session

```json
{
  "status": { "state": "online", "url": "https://…", "hostname": "…", "route": "ofi-ofo", "since": 1765000000000 },
  "settings": { "tunnelEnabled": true, "tunnelRoute": "ofi-ofo", "tunnelPort": 7421, "publicUrl": "" },
  "mcpUrl": "https://…/mcp"
}
```

`mcpUrl` falls back to `<publicUrl>/mcp` when the tunnel is offline.

- `POST /api/tunnel/start` / `stop` / `restart` — session → `202`/`200`
  `{ "status": { … } }`.

### `GET /api/connect` — session

Ready-to-paste client config for the New Agent screen:

```json
{
  "lanMcpUrl": "http://192.168.1.10:7420/mcp",
  "publicMcpUrl": "https://ofi-ofo.<id>.opentunnel.xyz/mcp", // or null
  "remoteAccessOn": true
}
```

`lanMcpUrl` uses the configured bind address; when bound to `0.0.0.0`/`::` it
uses the first non-internal IPv4 address, falling back to `127.0.0.1`.
`publicMcpUrl` prefers the live tunnel URL, then the manual `publicUrl`.
`remoteAccessOn` is true when the tunnel switch is on or a manual public URL is
configured.

## 10. Server-sent events

### `GET /api/events` — session

`text/event-stream`, `retry: 3000`, a `: ping` comment every 20 s. On connect:

```
event: hello
data: {"version":"0.1.0"}
```

Events:

| Event | Payload |
|---|---|
| `hello` | `{ "version": string }` |
| `audit` | an audit entry (shape in §8), including `keyId` and `item` |
| `status` | `{ "devices": [{ "id", "kind", "name", "online", "detail" }] }` |
| `tunnel` | `{ "state", "url", "hostname", "route", "lastError"?, "since" }` |
| `requests` | `{ "count": number, "requests": [ /* request view §7 */ ] }` — sent on connect, whenever a request is created, approved, denied or expires |
| `keys` | `{ "count": number, "changed": "created"\|"updated"\|"revoked"\|"restored"\|"rotated"\|"deleted" }` — refetch `GET /api/keys` on receipt |

## 11. Agent API (unchanged, summarized)

These are not dashboard routes. They require `Authorization: Bearer ofo_key_….secret`
and are reachable on the main and tunnel listeners.

- `POST /mcp` — MCP Streamable HTTP (JSON-RPC; `initialize`, `tools/list`,
  `tools/call`, notifications). `GET /mcp` → `405`, `DELETE /mcp` → `204`.
- `GET /v1/status` → `{ ok, version, tunnel, tools: string[] }`.
- `GET /v1/tools` → `{ tools: [{ name, title, description, inputSchema, effect }] }`
  (only tools this caller may use).
- `POST /v1/tools/:tool` with `{…arguments}` → `{ ok:true, result }` or
  `{ ok:false, error:{ code, message } }`. Rate limit 120/min per caller.
- `GET /v1/audit?limit=` → `{ entries }` for that key (or dashboard session).

## 12. Status code summary

| Status | Meaning |
|---|---|
| 200 | success |
| 201 | desktop pair created |
| 202 | tunnel start/restart queued |
| 204 | empty success (`DELETE /mcp`) |
| 400 | invalid body/field/range |
| 401 | no/expired session, bad login, bad setup token |
| 403 | authenticated but not allowed (agent key on a dashboard route, changed grant) |
| 404 | missing object, unknown route, or a dashboard route on the tunnel listener |
| 409 | revision conflict, already-claimed setup, wrong lifecycle (rotate revoked, delete active) |
| 413 | request body or result too large |
| 422 | the device cannot perform the requested action |
| 429 | rate limited |
| 502 | adb/upstream failure |
| 503 | device offline / service unavailable |
| 504 | upstream timeout |
