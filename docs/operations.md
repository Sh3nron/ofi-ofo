# Operating OFI OFO

[Docs index](README.md) · [Architecture and API](design.md) ·
[Security](../SECURITY.md)

OFI OFO is a small program you run on your own network — a spare mini-PC, a
NAS, a Proxmox LXC, a Docker host — that turns the devices around you into
tools your agents can use: an Android phone over ADB, Home Assistant, a
printer or router's HTTP API, Wake-on-LAN for a sleeping PC.

One install gives you:

- a **web dashboard** on your LAN (`http://<host>:7420`) for adding devices,
  creating agents and choosing what each can reach, approving file requests,
  and reading the activity log;
- an **MCP server** at `/mcp` exposing the tools below;
- an optional **OpenTunnel** connection that publishes MCP and REST at a
  stable HTTPS hostname, so a cloud-hosted MCP client can reach your LAN
  tools from anywhere — through NAT, CGNAT or a firewall, with no inbound
  ports opened and no port forwarding;
- a **`/v1` REST API** guarded by per-agent keys, for Claude Code, Codex or
  scripts on your own machines.

Any MCP client connects to the gateway exactly like any other custom MCP
server:

```text
URL:    https://<route>.<tunnel-id>.opentunnel.xyz/mcp
Header: Authorization: Bearer ofo_<keyId>.<secret>
```

The exact URL is shown in **Settings › Remote access** after sign-in.
If your client has per-bot approvals, they apply on top of the gateway key's
own scope.

## How it works, and where the trust boundary is

```text
LAN browser ──► :7420  dashboard + /api + /mcp + /v1     (admin session or key)
                      │
                      ├── device tools (ADB, Home Assistant, HTTP, network)
                      └── audit log
                      ▲
Cloud agent ──HTTPS──┐
                     │  OpenTunnel (blind TLS; TLS ends in the gateway)
                     └── :7421 loopback /mcp + /v1        (key only)
```

- The gateway listens on **two** ports. Port **7420** serves the dashboard
  and the agent API on your LAN. Port **7421** is loopback-only; OpenTunnel
  routes the public HTTPS hostname to it.
- **The dashboard is never published.** The loopback listener serves
  key-authenticated `/mcp` and `/v1`, the unauthenticated health check, and
  [desktop companion](remote-desktop.md) endpoints under `/api/desktop/v1`
  with separate pairing and device credentials. Dashboard pages, setup,
  login and admin APIs simply do not exist there.
- OpenTunnel is **blind**: it routes encrypted TLS streams by hostname (SNI)
  and cannot read the traffic — TLS terminates inside the gateway process.
  The tunnel sees the hostname and connection metadata, not your payloads.
- **The tunnel URL is not authentication.** Anyone who learns the hostname
  can reach the loopback listener, but every MCP/REST call still needs a
  valid agent key (`Authorization: Bearer ofo_…`). Treat the URL as a
  bookmark, not a secret — and the key as the secret.
- The OpenTunnel connection is outbound from the gateway. No listener
  needs to be directly reachable from the internet.

## Installing

OFI OFO is public on GitHub. The one-line installers fetch the current
`main` branch over HTTPS, and you can read any script before running it by
opening its URL in a browser or downloading it first. Both scripts parse the
whole file before executing, so a truncated download does nothing. The
systemd and Docker installers are idempotent: re-running them updates the
code and restarts the service without touching keys, devices, audit history,
or the tunnel identity. They check DNS for `github.com` before downloading
unless `OFIOFO_ARCHIVE` is set.

Tested on Debian 12/13 and Ubuntu 22.04/24.04 (amd64).

Choose the path that matches the machine you want to use. If you are unsure,
start with **Option A** on any Debian or Ubuntu guest, or **Option C** if
you already run Docker.

### Option A — Debian or Ubuntu guest (systemd)

Run this **inside** a Debian or Ubuntu LXC, VM, or bare-metal host, as root.
It works on Proxmox, Incus, and ordinary systemd systems:

```bash
# Minimal Debian/Proxmox LXCs may have neither curl nor sudo.
# As root, install curl first if needed:
# apt-get update && apt-get install -y curl ca-certificates
curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/proxmox-install.sh \
  -o proxmox-install.sh
bash proxmox-install.sh
```

If you are not already root, use `sudo bash proxmox-install.sh` instead. If
`sudo` is not installed, run the commands from a root shell.

The installer updates apt, installs the Android (`adb`), document, media, and
OpenSSH helpers, then ensures Node.js 26 is present (an existing supported
22.18+/24/26 runtime is reused), creates the `ofi` service user, a hardened
`ofi-ofo.service`, and `/etc/ofi-ofo.env`. It installs `curl` itself if it is
missing, and checks DNS for `github.com` before downloading unless
`OFIOFO_ARCHIVE` is set. State lives in `/var/lib/ofi-ofo`; the code lives
in `/opt/ofi-ofo`.

If the systemd installer is already present and you only want to update,
re-run the same two commands. The installer downloads the current source,
runs `npm ci --omit=dev` in a staging directory, and swaps it in. It then
health-checks the configured bind address and port; if the new version does
not become healthy, it automatically restores the previous code and restarts
the service.

### Option B — Proxmox VE node wrapper

Run this as root on the **Proxmox node**, outside the guest:

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/proxmox.sh)"

# unattended, with an explicit container ID:
OFIOFO_ASSUME_YES=1 OFIOFO_CTID=123 bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/proxmox.sh)"
```

The script follows the usual community-scripts flow: it asks for the
container settings, selects Debian 13 (falling back to Debian 12), downloads
the template if needed, and creates the LXC with `pct create`. With the
default start-and-install option, it starts the guest and runs the Option A
installer over `pct exec`. If you already have a Debian or Ubuntu guest,
use Option A directly.

Prompts (with defaults; use `whiptail` dialogs when available, plain prompts
otherwise):

| Setting | Default |
| --- | --- |
| Container ID | next free ID on the node |
| Hostname | `ofi-ofo` |
| CPU cores / RAM / disk | 2 / 2048 MiB / 8 GiB (512 MiB swap) |
| Network bridge | first `vmbr*` in `/etc/network/interfaces*`, else `vmbr0` |
| IPv4 | `dhcp`, or a static CIDR such as `192.168.1.50/24` plus a gateway |
| Template storage / rootfs storage | auto-detected (`vztmpl` / `rootdir` content types); you choose when the node has several |
| Root password | generated for you (strong, printed once at the end) if you leave it blank |

An advanced page then toggles: unprivileged container (default on), nesting
(default on; not required by the gateway today, harmless to leave on), start
on host boot (default on), start after create and install immediately
(default on), and tags (default `ofi;ofo`).

For unattended runs, set `OFIOFO_ASSUME_YES=1` to accept every default and
`OFIOFO_CTID` to choose the container ID (otherwise the next free ID is
used). Download the script and run `bash proxmox.sh --help` for the full
list of arguments and variables.

The script refuses to reuse an existing container ID without asking, and
never deletes anything. To test a branch or tag instead of `main`:

```bash
OFIOFO_REF=my-branch bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/my-branch/install/proxmox.sh)"
```

Inside the container the installer (Node 26, `adb`, the gateway source, a
hardened systemd unit) is idempotent — re-running it updates the gateway
without touching its data. That is also how you update a Proxmox install
later (see [Updating and uninstalling](#updating-and-uninstalling)).

### Option C — Docker on any Linux host or NAS

The Docker installer checks for Docker Engine and the Compose v2 plugin,
asks before installing Docker with Docker's official
`https://get.docker.com` script, then runs Compose from `/opt/ofi-ofo`:

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/docker.sh)"

# LAN-only first run:
OFIOFO_TUNNEL=0 bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/docker.sh)"
```

For unattended runs:

```bash
OFIOFO_ASSUME_YES=1 bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/docker.sh)"
# or, after downloading the file:  sudo bash docker.sh --yes
```

It fetches the repo to `/opt/ofi-ofo` (override with
`OFIOFO_INSTALL_DIR`), then runs `docker compose up -d --build` and waits for
the health endpoint. When supplied, `OFIOFO_TUNNEL` and `OFIOFO_BIND` are
saved to `<install-dir>/.env` (mode 0644) for the first start and kept on
updates; an existing `.env` is never overwritten. The Compose project is
fixed as `ofi-ofo` and the volume as `ofi-ofo-data`, independent of the
checkout or install directory. The compose file uses **host networking** — the gateway
must see your LAN (ADB phones, Wake-on-LAN broadcasts), so it shares the
host's network and binds port 7420 on the host directly. The compose file
contains a commented bridge-network alternative if you would rather publish
`7420:7420` and accept limited LAN reach.

On update, the installer health-checks the configured dashboard bind and port
and automatically restores the previous code if the new version fails.

To run Compose from a checkout instead:

```bash
git clone https://github.com/Sh3nron/ofi-ofo.git
cd ofi-ofo
docker compose up -d --build --wait
# LAN-only:
OFIOFO_TUNNEL=0 docker compose up -d --build --wait
# if Docker needs sudo:
sudo env OFIOFO_TUNNEL=0 docker compose up -d --build --wait
docker compose exec -T ofi-ofo node src/main.ts setup-token
```

### Option D — direct source run

Use Node.js 22.18 or newer in the 22.x line, 24.x, or 26.x, with npm. Install
`adb` for Android tools, `openssh-client` on Debian/Ubuntu for SSH actions,
and any other helpers needed by the
[workstation tools](local-workstation.md#runtime-packaging).

```bash
git clone https://github.com/Sh3nron/ofi-ofo.git
cd ofi-ofo
npm ci --omit=dev
npm start -- serve --bind 127.0.0.1
```

Open `http://127.0.0.1:7420/` on the gateway. To reach the dashboard from a
trusted LAN, start with `--bind 0.0.0.0` instead. The source run leaves
OpenTunnel off by default; enable it in the dashboard or set
`OFIOFO_TUNNEL=1` before the first start. There is no build step or systemd
unit installed by these commands. For an environment file, copy
[`.env.example`](../.env.example) to `.env`, edit it, and start with
`node --env-file=.env src/main.ts serve`.

### Advanced: offline or pinned installs

Set `OFIOFO_REF` to a branch, tag, or commit instead of `main` when you
want a specific revision. The value is validated and used to fetch both the
installer and the source archive at that ref:

```bash
OFIOFO_REF=my-branch bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/my-branch/install/proxmox-install.sh)"
```

If the guest or host cannot reach GitHub, make an archive from a checkout you
trust and pass its absolute path to the systemd or Docker installer. The
archive must be a gzip tarball with one top-level source directory:

```bash
archive="$(pwd)/ofi-ofo-source.tar.gz"
git archive --format=tar.gz --prefix=ofi-ofo/ -o "$archive" HEAD
sudo env OFIOFO_ARCHIVE="$archive" bash install/proxmox-install.sh
sudo env OFIOFO_ARCHIVE="$archive" bash install/docker.sh
```

### Where things live

| | systemd installer | Docker | Direct source run |
| --- | --- | --- | --- |
| Code | `/opt/ofi-ofo` | Your checkout, or `/opt/ofi-ofo` from the installer | Your checkout |
| Data (keys, devices, audit, tunnel identity) | `/var/lib/ofi-ofo` | Compose volume `ofi-ofo-data` at `/data` | `~/.ofi-ofo` by default |
| Environment | `/etc/ofi-ofo.env` (0600, root) | `docker-compose.yml` plus `<install-dir>/.env` (0644) | Shell environment or `.env` passed with `--env-file` |
| Service | systemd unit `ofi-ofo` | Compose service `ofi-ofo` | Foreground process |
| Logs | `journalctl -u ofi-ofo` | `docker compose logs -f` | Terminal |

## First run

The installers finish by printing:

- the **dashboard URL**: `http://<host>:7420`;
- a **one-time setup token** for claiming the dashboard.

If you did not capture it, retrieve it (it stops working once the dashboard
is claimed):

```bash
# Inside a guest or host installed with the systemd installer (as root)
su -s /bin/bash ofi -c 'OFIOFO_DATA_DIR=/var/lib/ofi-ofo node /opt/ofi-ofo/src/main.ts setup-token'

# Docker
docker exec ofi-ofo node src/main.ts setup-token

# Direct source run (from the checkout, with the same user and environment)
node src/main.ts setup-token
```

Open the dashboard, enter the token, and choose the admin username and
password (10–200 characters). After that the token is spent; the admin
password needs the usual care — it is stored as a scrypt hash, the session
cookie is HttpOnly + SameSite=Strict, and login attempts are rate limited.

Then, in the dashboard:

The **Get set up** card on the Overview walks through the same steps:

1. **Add your devices** under **Devices › Add Device** (Android phone or TV,
   Home Assistant, a computer over SSH, printers, folders…) — see below.
2. **Create an agent** under **Agents › New Agent**: name it, choose
   **Can view** or **Can control**, and tick the devices it may use (roles
   and scope below). Copy the `ofo_…` key immediately: it is shown **once**
   and only its scrypt hash is stored. The same sheet shows ready-to-paste
   client configs and turns green on the agent's first call.
3. **Connect a client.** On the LAN, use `http://<host>:7420/mcp`; for a
   cloud client, copy the HTTPS MCP URL from **Settings › Remote access**.
   It looks like
   `https://ofi-ofo.<tunnel-id>.opentunnel.xyz/mcp`.

## Connecting an MCP client

Any MCP client that supports **Streamable HTTP** with custom headers can use
the gateway. A client's config needs two fields:

- **URL:** `http://<host>:7420/mcp` on the LAN, or the HTTPS `/mcp` URL from
  **Settings › Remote access**;
- **Header:** `Authorization: Bearer ofo_<keyId>.<secret>` — the full token
  from the gateway, including the `ofo_` prefix and the dot.

In your client, add a custom (remote) MCP server with those two fields, then
save. For clients configured with JSON, the entry looks like this:

```json
{
  "mcpServers": {
    "ofi-ofo": {
      "url": "http://<host>:7420/mcp",
      "headers": { "Authorization": "Bearer ofo_<keyId>.<secret>" }
    }
  }
}
```

The dashboard's **New Agent** sheet shows ready-to-paste versions of this with
your real URL and key. If your client has per-bot approvals for write tools,
each approval is in addition to (never instead of) the gateway key's own role
and tool allowlist.

Some clients drop native image blocks when the same reply also contains
`structuredContent`. Screenshot-driven desktop control needs a client that
keeps image content.

## Tools

The gateway registers **55 tools**. A caller's live list (`tools/list` over
MCP or `GET /v1/tools` over REST) reflects its key scope and role, the
enabled tools, and applicable target or action grants.

### Gateway and device tools

| Tool | Effect | What it does |
| --- | --- | --- |
| `system_info` | read | Gateway hostname, OS, architecture, uptime and Node version |
| `network_probe` | read | DNS + TCP reachability and latency to a host:port |
| `network_wake_on_lan` | write | Wake-on-LAN magic packet to a MAC on the LAN |
| `http_request` | write* | Guarded HTTP(S) request to a URL (routers, printers, NAS APIs) |
| `adb_devices` | read | Configured phones and whether each is online |
| `adb_status` | read | Phone model, Android version, battery, screen state |
| `adb_packages` | read | Installed packages on a phone, optionally filtered |
| `adb_launch_app` | write | Launch an allowlisted package on a phone |
| `adb_input` | write | Tap, swipe, type text or press a key on a phone |
| `adb_open_url` | write | Open a URL in the phone's browser |
| `homeassistant_ping` | read | Home Assistant connection check |
| `homeassistant_states` | read | Entity states, filtered by domain or search |
| `homeassistant_get_state` | read | One entity's state |
| `homeassistant_history` | read | Recent state history for one entity |
| `homeassistant_call_service` | write | Call a Home Assistant service (lights, switches, …) |

\* `http_request` GET/HEAD calls only read, but the tool is classified as
write overall because POST/PUT/PATCH/DELETE can change device state.

### [Named home tools](home-tools.md)

| Tool | Effect | What it does |
| --- | --- | --- |
| `home_list_devices` | read | List configured targets shared with the caller |
| `home_get_room_state` | read | Read state from configured room devices |
| `home_get_events` | read | Read bounded history of configured entity state changes |
| `home_run_scene` | write | Run a configured Home Assistant scene or script |
| `android_screenshot` | read | Capture a still screenshot from a granted Android device |
| `android_read_screen` | read | Read the foreground Android UI hierarchy with password and editable-field values omitted |
| `camera_snapshot` | read | Capture a still from a configured camera |
| `media_control` | write | Control the configured playback, audio or display device |
| `home_announce` | write | Send a short Home Assistant text-to-speech announcement |
| `printer_submit_job` | write | Submit a PDF to a configured IPP printer |
| `nas_find_document` | read | Search supported documents in an approved NAS folder |

### [Workstation and workspace tools](local-workstation.md)

| Tool | Effect | What it does |
| --- | --- | --- |
| `browser_read_shared_tab` | read | List shared tabs or read one tab's snapshot or screenshot |
| `browser_control` | write | Operate a shared browser tab within allowed origins |
| `desktop_assist` | write | Inspect, capture or send limited keyboard input to a configured local X11 window |
| `local_pick_file` | read | Ask the dashboard owner to approve one file for the caller |
| `local_read_artifact` | read | Read the caller's workspace artifact in chunks |
| `local_query_table` | read | Query a CSV or SQLite file with structured selections |
| `local_document_process` | write | Merge PDFs, extract PDF text or run OCR into a new artifact |
| `local_transcribe_recording` | read | Transcribe a bounded recording window using local Whisper |
| `local_video_clip` | write | Publish a short MP4 clip from a workspace video |
| `local_repo_review` | read | Read bounded Git status and diffs from a configured checkout |
| `photo_library_find` | read | Find assets and optionally preview one thumbnail in a configured Immich album |
| `local_restore_file` | write | Copy one file from an exact named backup snapshot into a new artifact |
| `android_import_photos` | write | List or copy selected JPEG/PNG originals from the paired phone's camera folder |
| `local_archive_inspect` | write | List a supported ZIP/TAR or publish one selected regular member |
| `local_compare_documents` | read | Compare lines in two UTF-8 or text-layer PDF documents |
| `local_video_contact_sheet` | write | Sample video frames and publish a JPEG contact sheet |
| `local_search_mail_archive` | read | Search a local MBOX export with bounded plain-text results |
| `local_verify_copy` | read | Compare relative directory inventories and file contents on Linux |
| `local_redact_document` | write | Publish a redacted text copy or rasterized PDF |
| `local_ebook_lookup` | read | Find phrase matches in a local EPUB's reading order |

### [Remote desktop tools](remote-desktop.md)

| Tool | Effect | What it does |
| --- | --- | --- |
| `desktop_snapshot` | read | Capture the shared primary desktop and return an image and frame ID |
| `desktop_read_controls` | read | Read visible control roles and labels in one locally approved Linux X11 window |
| `desktop_move` | write | Move the pointer to a position from the latest frame |
| `desktop_click` | write | Click a position from the latest frame |
| `desktop_key` | write | Send one supported navigation or editing key |
| `desktop_type` | write | Type short printable ASCII text |

### [Approved SSH actions](ssh-access.md)

| Tool | Effect | What it does |
| --- | --- | --- |
| `ssh_read` | read | Run an owner-vetted read action on a private SSH login |
| `ssh_run` | write | Run an owner-approved non-sudo action on a private SSH login |
| `ssh_sudo` | write | Run an explicitly approved passwordless sudo action on a private SSH login |

Tool effects are the registered policy classifications. For example,
`android_import_photos` and `local_archive_inspect` are `write` even for
their listing operations. Every tool can be turned off individually in the
dashboard. Tool results are capped at 256 KiB.

### Pairing an Android phone (ADB over Wi-Fi)

1. On the phone: **Settings → System → Developer options → Wireless
   debugging** → on. Keep the phone on the same LAN/Wi-Fi as the gateway.
2. In **Devices**, choose **Add device → Android phone or TV** and start
   pairing. Enter:
   - the **pairing port** and the **6-digit code** shown in the phone's
     *Pair device with pairing code* dialog — these are used once to pair;
   - the **connect port** shown on the main Wireless debugging screen —
     the different, everyday port used to connect after pairing.

   Pairing port and connect port are different numbers, and both rotate when
   Wireless debugging is toggled or the phone reboots — if a phone shows
   "offline", re-check the connect port first (see Troubleshooting).
3. Set the phone's **launch allowlist** in the dashboard: only packages on
   that list can be opened with `adb_launch_app`.
4. Turn off battery optimisation for Wireless debugging if the phone keeps
   dropping off the network.

A USB-attached phone visible to `adb devices` on the gateway host can also
be added by its serial (dashboard scan), but Wi-Fi pairing is the intended
path for NAT-friendly installs — including Docker with host networking,
where the phone simply reaches the host's LAN address.

### Home Assistant

In Home Assistant: **Profile → Security → Long-lived access tokens → Create
token**. In the gateway dashboard, choose **Devices → Add device → Home
Assistant**, enter the Home Assistant URL
(`http://homeassistant.local:8123` or the host's LAN IP) and paste the token.
The token is stored only in the gateway's data file and is never returned by
the API or shown again — if you lose it, mint a new one in Home Assistant
and paste it into the dashboard.

## Keys and roles

Three kinds of caller exist, narrowest first:

- **Agent key, `viewer` role** — bearer token `ofo_…`; may call only tools
  whose effect is `read`, and only within its tool allowlist.
- **Agent key, `operator` role** — may also call `write` tools, still only
  within its allowlist. This is the usual choice for an assistant that acts
  on your devices.
- **Admin session** — the dashboard login (username + password). Full
  access, including key and device management.

In the dashboard each key is an **Agent**; its role is shown as **Can view**
(`viewer`) or **Can control** (`operator`), and its allowlist and target
grants live under that agent's **Access**.

Each key carries a **tool allowlist**: either `*` (every enabled tool) or an
explicit list of tool names. Prefer scoped keys: give each client only the
tools it needs, and give local scripts (Claude Code, Codex) their own keys
so you can revoke one without disturbing the others. A client inherits
exactly the scope of the key pasted into its header, plus any per-bot
approval rules of its own on top.

Key tokens are `ofo_<keyId>.<secret>`, shown once at creation, stored as
scrypt hashes, and revocable in the dashboard or with
`key revoke <keyId>` while the service is stopped. Changing an
admin password signs out other sessions.

## Security notes

- **Dashboard never published.** Only the loopback listener (`:7421`)
  goes through OpenTunnel. It serves key-authenticated MCP/REST, scoped
  desktop companion endpoints, and a health check; the dashboard (`:7420`)
  is LAN-only. Keep the gateway on a trusted LAN/VLAN and, if your firewall
  allows, restrict inbound 7420 to your management devices.
- **The tunnel URL is not a credential.** Hostname knowledge gets an
  attacker to a key-checking endpoint on a box that also answers your
  whole LAN's tools — so protect the `ofo_…` keys like passwords, scope
  them narrowly, and revoke promptly.
- **Secrets at rest.** Admin passwords and key secrets are scrypt-hashed.
  The Home Assistant token is stored in `gateway.json` (mode 0600), and
  imported SSH private keys are kept in a separate restricted directory.
  Treat backups of the data directory or volume as sensitive.
- **Tool results are capped** (256 KiB). The audit log records caller,
  tool, outcome, and duration, without capturing arguments. It rotates
  at 5 MiB and keeps one previous file. Existing files from earlier
  releases may still contain arguments if capture was enabled.
- **Separate access for sensitive targets.** Android screen reads,
  screenshots and camera photo imports require their own target grants.
  Foreground screen content can include visible messages or notifications;
  there is no general mailbox, phone file browser or arbitrary shell tool.
  SSH runs only commands fixed and approved by the owner.
- **Hardening where the platform allows it:** the systemd unit runs as the
  unprivileged `ofi` user with `NoNewPrivileges`, `ProtectSystem=strict`,
  `ProtectHome`, `PrivateTmp` and `UMask=0077`; the Docker image runs as
  UID 10001 under `tini`.
- **Updates:** keep the gateway current — it accumulates keys to your LAN
  devices by design. Re-running an installer updates code without touching
  data (below).

## Troubleshooting

### Dashboard page does not load

Check in order: the service is up (`systemctl status ofi-ofo`, or
`docker compose ps` / `docker logs ofi-ofo`), you are using the right
host IP and port 7420, and a firewall/host rule is not blocking inbound
7420 from your browser's network. `curl http://127.0.0.1:7420/api/health`
on the gateway host itself distinguishes "gateway down" from "network
path blocked". For a Proxmox LXC, confirm the container's IP
(`pct exec <CTID> -- hostname -I`) — DHCP leases change.

### Gateway exits at startup with a state-file error

The gateway refuses to start when `gateway.json` is not valid JSON or is not
a JSON object, and prints the file path. Restore a backup of the data
directory, or remove that file to start with fresh state — removing it also
discards keys, devices, and the tunnel identity.

### Tunnel shows offline / error

Open **Settings › Remote access** (or `journalctl -u ofi-ofo` /
`docker compose logs`) and look for the tunnel error:

- **No outbound internet/DNS from the gateway host** — the tunnel cannot
  start. The gateway needs outbound HTTPS (and DNS) to reach OpenTunnel;
  fix the host's network first.
- **Route conflict** — another gateway is already using the same tunnel
   route name. Give this gateway a unique route in dashboard settings and
   restart the tunnel.
- **Tunnel disabled** — re-enable it in the dashboard. The **Restart tunnel**
  action reconnects without restarting the whole gateway.

While the tunnel is offline the dashboard and LAN `/v1` API keep working;
only cloud access is affected.

### Your MCP client cannot connect, or gets 401/403

- The header value must be exactly `Bearer ofo_<keyId>.<secret>` — full
  token, including the `ofo_` prefix and the dot. Tokens are shown once;
  if you lost it, create a new key (you cannot recover the old secret).
- The key may be **revoked**, or scoped so its allowlist/role denies the
  tool (a `viewer` key calling a write tool gets a policy refusal).
- The URL must end in `/mcp` and use the current tunnel hostname from the
  dashboard — tunnel IDs are per-install and change if the tunnel identity
  (data directory) is reset.
- Still failing? Call the LAN listener directly to isolate tunnel vs key
  problems:
  `curl -H "Authorization: Bearer ofo_…" http://<host>:7420/v1/status`

### ADB phone will not pair or shows "offline"

- **Pair port ≠ connect port.** Pairing uses the transient pairing port +
  6-digit code from the *Pair device with pairing code* dialog. Everyday
  connections use the connect port on the main Wireless debugging screen.
- Both ports rotate when Wireless debugging is toggled and may change
  after a reboot — refresh the connect port in the dashboard.
- Phone and gateway must be on the same LAN (the gateway connects *to* the
  phone). Guest Wi-Fi client isolation and VLAN boundaries are the usual
  culprits; `network_probe` from the gateway to the phone's host:port tells
  you whether the path exists at all.
- "Device offline" from `adb`: remove and re-pair the phone, and confirm
  the phone still trusts this gateway (accept any debugging prompt on the
  phone screen).

### Home Assistant tools fail

- Use a **long-lived access token**, not your HA password. Create a fresh
  one under Profile → Security if the old one was revoked; the gateway
  cannot show you the stored token.
- The URL must be reachable **from the gateway host** (test with the
  dashboard's `network_probe` or a browser on that host). `homeassistant.local`
  mDNS names often do not resolve inside containers/LXCs — use the LAN IP.
- Self-signed HTTPS certificates for the HA URL will fail verification;
  prefer the plain-HTTP LAN URL or a properly certificated one.

### Firewall / VLAN problems

- **Inbound:** only the dashboard needs it, and only from your LAN: allow
  TCP 7420 to the gateway from trusted management networks. Nothing needs
  to be reachable from the internet.
- **Outbound:** the gateway needs outbound DNS + HTTPS to OpenTunnel.
  Restrictive egress rules should allow it, or the tunnel stays offline.
- **Wake-on-LAN across subnets:** magic packets are broadcasts — they do
  not cross VLANs/routers. Put the gateway on the same subnet as the machine
  being woken, or use its directed broadcast address if your network
  forwards them.
- **Docker bridge alternative:** with bridge networking the container is
  behind NAT, so ADB/WoL to physical LAN devices generally breaks. That is
  why the shipped compose file uses host networking.

### CLI diagnostics

```bash
# Inside a guest or host installed with the systemd installer (as root)
su -s /bin/bash ofi -c 'OFIOFO_DATA_DIR=/var/lib/ofi-ofo node /opt/ofi-ofo/src/main.ts doctor'
# Docker
docker exec ofi-ofo node src/main.ts doctor
# Direct source run (from the checkout, with the same user and environment)
node src/main.ts doctor
```

`doctor` reports Node and ADB availability, the data directory, setup and
Home Assistant status, and whether the dashboard and tunnel ports are free.
Ports in use are expected when the gateway is running. `status` prints the
saved settings and the number of keys and devices without probing ports.

The CLI is also available as `./bin/ofi-ofo.mjs` in a checkout:

| Command | Purpose |
| --- | --- |
| `serve [--port <port>] [--bind <address>]` | Start the gateway. `serve` is the default when no command is given or when the first argument is a flag; supplied flags are saved. |
| `status` / `doctor` | Inspect state or run diagnostics. |
| `setup-token` | Retrieve the initial token before the dashboard is claimed. |
| `key create <name> [--role operator\|viewer] [--tools a,b,c]` | Create an agent key and print its token once. |
| `key list` / `key revoke <keyId>` | List or revoke agent keys. |

`key create` accepts `--role operator|viewer` and a comma-separated `--tools`
list. An unknown role, an empty `--tools`, or an unknown tool name is
rejected before a key is created.

Prefer the dashboard for key management while the gateway is running. The
CLI key commands edit the state file offline; stop the gateway before using them.

## Updating and uninstalling

Updates replace the **code** only. Keys, devices, audit history and the
tunnel identity live in the data directory/volume and are never touched by
an update. The systemd and Docker installers health-check the configured
dashboard bind and port; if the new code does not become healthy, they
automatically restore the previous code from a `*.backup.<timestamp>`
directory and restart it.

### Debian or Ubuntu systemd installer

Re-run the same installer as root inside the guest or host. For example, from
the Proxmox node:

```bash
pct exec <CTID> -- bash -lc "curl -fsSL 'https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/proxmox-install.sh' | bash"
```

Add `OFIOFO_REF=<branch-or-tag>` (as an env assignment before `bash`,
or exported inside the container) to track something other than `main`.

### Docker

Re-run the one-liner, or update from your checkout:

```bash
cd ofi-ofo        # your Git checkout
git pull --ff-only
docker compose up -d --build
```

### Direct source run

```bash
git pull --ff-only
npm ci --omit=dev
# Restart with the same user, environment and data directory.
```

### Backup first

Stop the gateway, then back up the active data directory or the
`ofi-ofo-data` Compose volume, as listed under
[Where things live](#where-things-live). Backups can include Home Assistant
tokens and SSH private keys. Preserve the gateway user's ownership and file
permissions when restoring.

### Uninstall

**Debian or Ubuntu systemd installer:**

```bash
systemctl disable --now ofi-ofo
rm -f /etc/systemd/system/ofi-ofo.service /etc/ofi-ofo.env
systemctl daemon-reload
rm -rf /opt/ofi-ofo
# keep or delete your data deliberately:
rm -rf /var/lib/ofi-ofo          # deletes keys, devices, tunnel identity
userdel ofi                          # optional
# and on the Proxmox node, when finished with the container entirely:
pct destroy <CTID>
```

**Docker:**

```bash
cd /opt/ofi-ofo        # or your checkout / install directory
docker compose down        # add -v to also delete the fixed ofi-ofo-data volume
rm -rf /opt/ofi-ofo
```

The Compose project is fixed as `ofi-ofo` and its volume as `ofi-ofo-data`,
so `docker compose down -v` removes the same state wherever the checkout
lives. Docker itself is left installed; remove it with your distro's usual
procedure if you no longer need it.

## Environment variables

Most settings below seed `gateway.json` when it is first created. An existing
state file takes precedence; change saved settings in the dashboard. The data
directory is selected on each launch.

| Variable | Default | Meaning |
| --- | --- | --- |
| `OFIOFO_DATA_DIR` | `~/.ofi-ofo` | State directory (`gateway.json`, audit log, tunnel identity) |
| `OFIOFO_BIND` | `0.0.0.0` | Dashboard/API bind address |
| `OFIOFO_PORT` | `7420` | Dashboard/API port |
| `OFIOFO_TUNNEL` | off (`1` enables) | Publish `/mcp`, `/v1`, and scoped desktop companion endpoints through OpenTunnel |
| `OFIOFO_TUNNEL_PORT` | `7421` | Loopback tunnel listener port |
| `OFIOFO_TUNNEL_ROUTE` | `ofi-ofo` | Stable route name in the public hostname |
| `OFIOFO_PUBLIC_URL` | empty | Public base URL to advertise when OpenTunnel is off; agents use `<url>/mcp`. |
| `OFIOFO_LOG_LEVEL` | `info` | `debug` or `info` from the environment; the dashboard also offers `warn` and `error` |

Tool-specific variables are read at call time:

| Variable | Meaning |
| --- | --- |
| `OFIOFO_WHISPER_MODEL` | Absolute path to a local ggml model for `local_transcribe_recording`; unset disables that tool with an `unavailable` result. |
| `OFIOFO_COMPANION_*` | Gateway-side secret named by a browser or photos target's `tokenEnv`. The target config stores only the variable name, never the value. |

Installer variables (run each script with `--help` for its exact list):

| Variable | Installer | Meaning |
| --- | --- | --- |
| `OFIOFO_REF` | all | Branch, tag, or commit to install (default `main`). |
| `OFIOFO_ARCHIVE` | systemd, Docker | Absolute path to a local `ofi-ofo` `.tar.gz` instead of downloading from GitHub. |
| `OFIOFO_INSTALL_DIR` | Docker | Install directory (default `/opt/ofi-ofo`; must be absolute). |
| `OFIOFO_TUNNEL` | Docker | `0` for a LAN-only first run, `1` to publish through OpenTunnel (default `1`). Saved to `<install-dir>/.env`. |
| `OFIOFO_BIND` | Docker | Dashboard bind address (default `0.0.0.0`). Saved to `<install-dir>/.env`. |
| `OFIOFO_ASSUME_YES` | Docker, Proxmox wrapper | `1` to accept prompts/defaults without asking. |
| `OFIOFO_CTID` | Proxmox wrapper | Container ID for unattended runs (default: next free ID). |
| `NO_COLOR` | all | Non-empty value disables terminal colour. |

The Docker installer writes only `OFIOFO_TUNNEL` and `OFIOFO_BIND` to
`<install-dir>/.env`; the Compose dashboard port remains fixed at 7420.

The systemd installer and the shipped Compose file enable OpenTunnel for
fresh installs. To keep a checkout-based Compose deployment local, use
`OFIOFO_TUNNEL=0 docker compose up -d --build`.
