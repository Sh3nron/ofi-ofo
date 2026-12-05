# Operating OFI OFO

The Local Gateway is a small program you run on your own network — a spare
mini-PC, a NAS, a Proxmox LXC, a Docker host — that turns the devices around
you into tools your agents can use: an Android phone over ADB, Home
Assistant, a printer or router's HTTP API, Wake-on-LAN for a sleeping PC.

One install gives you:

- a **web dashboard** on your LAN (`http://<host>:7420`) for pairing devices,
  creating agent keys, and reading the audit log;
- an **MCP server** at `/mcp` exposing the tools below;
- an optional **OpenTunnel** connection that publishes MCP and REST at a
  stable HTTPS hostname, so Alia (running in the cloud) can reach your LAN
  tools from anywhere — through NAT, CGNAT or a firewall, with no inbound
  ports opened and no port forwarding;
- a **`/v1` REST API** guarded by per-agent keys, for Claude Code, Codex or
  scripts on your own machines.

Alia connects to the gateway exactly like any other custom MCP server:

```
URL:    https://<route>.<tunnel-id>.opentunnel.xyz/mcp
Header: Authorization: Bearer ofo_<keyId>.<secret>
```

The exact URL is shown in the dashboard's tunnel section after sign-in.
Per-bot approvals stay in Alia, on top of the gateway key's own scope.

## How it works, and where the trust boundary is

```
LAN browser ──► :7420  dashboard + /api + /mcp + /v1     (admin session or key)
                      │
                      ├── device tools (ADB, Home Assistant, HTTP, network)
                      └── audit log
                      ▲
Alia Worker ──HTTPS──┐
                     │  OpenTunnel (blind TLS; TLS ends in the gateway)
                     └── :7421 loopback /mcp + /v1        (key only)
```

- The gateway listens on **two** ports. Port **7420** serves the dashboard
  and everything else on your LAN. Port **7421** is loopback-only and serves
  `/mcp`, `/v1` and `/api/health`; OpenTunnel routes the public HTTPS hostname to it.
- **The dashboard is never published.** The loopback listener serves only
  key-authenticated `/mcp` and `/v1`, plus the unauthenticated health check.
  Dashboard pages, setup, login and admin APIs simply do not exist there.
- OpenTunnel is **blind**: it routes encrypted TLS streams by hostname (SNI)
  and cannot read the traffic — TLS terminates inside the gateway process.
  The tunnel sees the hostname and connection metadata, not your payloads.
- **The tunnel URL is not authentication.** Anyone who learns the hostname
  can reach the loopback listener, but every MCP/REST call still needs a
  valid agent key (`Authorization: Bearer ofo_…`). Treat the URL as a
  bookmark, not a secret — and the key as the secret.
- The gateway only makes **outbound** connections (to OpenTunnel). Nothing
  needs to be reachable from the internet, and most home firewalls need no
  changes at all.

## Installing

The one-line installers fetch public GitHub archives. If you only have
authenticated access to the source, clone the repo and use Docker Compose
or the direct source commands below.

### Option A — Proxmox VE (one-liner on the node shell)

Run this as root in the Proxmox node shell:

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/proxmox.sh)"
```

The script follows the usual community-scripts flow: it asks for the
container settings, downloads a Debian template, creates the LXC with
`pct create`, starts it, and runs the in-container installer over `pct exec`.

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

The script refuses to reuse an existing container ID without asking, and
never deletes anything. To test a branch or tag instead of `main`:

```bash
OFIOFO_REF=my-branch bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/my-branch/install/proxmox.sh)"
```

Inside the container the installer (Node 26, `adb`, the gateway source, a
hardened systemd unit) is idempotent — re-running it updates the gateway
without touching its data. That is also how you update a Proxmox install
later (see [Updating and uninstalling](#updating-and-uninstalling)).

### Option B — Docker on any Linux host or NAS (one-liner)

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/docker.sh)"
```

If Docker is missing, the script asks before installing it with Docker's
official `https://get.docker.com` installer. For unattended runs:

```bash
OFIOFO_ASSUME_YES=1 bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/docker.sh)"
# or, if you downloaded docker.sh first:  sudo bash docker.sh --yes
```

It fetches the repo to `/opt/ofi-ofo` (override with
`OFIOFO_INSTALL_DIR`), then runs `docker compose up -d --build`. The
compose file uses **host networking** — the gateway must see your LAN
(ADB phones, Wake-on-LAN broadcasts), so it shares the host's network and
binds port 7420 on the host directly. State lives in the named volume
`ofi-ofo-data`. The compose file contains a commented bridge-network
alternative if you would rather publish `7420:7420` and accept limited LAN
reach.

### Option C — manual / bare metal

On any Debian/Ubuntu machine (or inside a VM/LXC you created yourself),
the Proxmox in-container installer works standalone:

```bash
curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/proxmox-install.sh | bash
```

Or run the gateway directly from a checkout using Node 22.18+ in the 22.x
line, 24.x, or 26.x (the installers default to Node 26):

```bash
git clone https://github.com/Sh3nron/ofi-ofo.git
cd ofi-ofo
npm ci --omit=dev
OFIOFO_TUNNEL=1 node src/main.ts serve
```

There is no build step: Node runs the TypeScript sources directly. To use
an environment file, copy `.env.example` to `.env`, edit it, and start
with `node --env-file=.env src/main.ts serve`.

### Where things live

| | Proxmox LXC / bare metal | Docker |
| --- | --- | --- |
| Code | `/opt/ofi-ofo` | image (checkout in `/opt/ofi-ofo`) |
| Data (keys, devices, audit, tunnel identity) | `/var/lib/ofi-ofo` | volume `ofi-ofo-data` at `/data` |
| Environment | `/etc/ofi-ofo.env` (0600, root) | `docker-compose.yml` |
| Service | `systemd`: `ofi-ofo` | `docker compose` service `ofi-ofo` |
| Logs | `journalctl -u ofi-ofo` | `docker compose logs -f` |

## First run

The installers finish by printing:

- the **dashboard URL**: `http://<host>:7420`;
- a **one-time setup token** for claiming the dashboard.

If you did not capture it, retrieve it (it stops working once the dashboard
is claimed):

```bash
# Proxmox node shell
pct exec <CTID> -- su -s /bin/bash ofi -c 'OFIOFO_DATA_DIR=/var/lib/ofi-ofo node /opt/ofi-ofo/src/main.ts setup-token'

# Docker
docker exec ofi-ofo node src/main.ts setup-token

# Manual
node src/main.ts setup-token
```

Open the dashboard, enter the token, and choose the admin username and
password (10–200 characters). After that the token is spent; the admin
password needs the usual care — it is stored as a scrypt hash, the session
cookie is HttpOnly + SameSite=Strict, and login attempts are rate limited.

Then, in the dashboard:

1. **Pair your devices** (ADB phone, Home Assistant) — see below.
2. **Create an agent key** named e.g. `My agent` (role and tool scope below).
   Copy the `ofo_…` token immediately: it is shown **once** and only its
   scrypt hash is stored.
3. **Copy the MCP URL** from the tunnel section. It looks like
   `https://ofi-ofo.<tunnel-id>.opentunnel.xyz/mcp`.

## Connecting Alia

In Alia, go to **Settings → Integrations → Add a custom server**, and enter:

- **URL:** the MCP URL from the dashboard (`https://…/mcp`);
- **Header:** name `Authorization`, value `Bearer ofo_<keyId>.<secret>`
  (the full token from the gateway).

Save, and your bots get the gateway's tools under the usual app-connection
rules — including per-bot approvals for write tools in Alia's connection
settings. Each bot approval is in addition to (never instead of) the
gateway key's own role and tool allowlist.

## Tools

| Tool | Effect | What it does |
| --- | --- | --- |
| `system_info` | read | Gateway host OS, arch, uptime, version |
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

Deliberately **not** in v1: phone screenshots, phone files, reading
messages, and arbitrary shell access on any device. Tools return capped
results (256 KB max), and secrets never appear in tool output.

Every tool can be turned off individually in the dashboard; a disabled tool
is neither advertised to Alia nor callable.

### Pairing an Android phone (ADB over Wi-Fi)

1. On the phone: **Settings → System → Developer options → Wireless
   debugging** → on. Keep the phone on the same LAN/Wi-Fi as the gateway.
2. In the dashboard's ADB section, start pairing and enter:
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
token**. In the gateway dashboard, enter the Home Assistant URL
(`http://homeassistant.local:8123` or the host's LAN IP) and paste the token.
The token is stored only in the gateway's data file and is never returned by
the API or shown again — if you lose it, mint a new one in Home Assistant
and paste it into the dashboard.

## Keys and roles

Three kinds of caller exist, narrowest first:

- **Agent key, `viewer` role** — bearer token `ofo_…`; may call only tools
  whose effect is `read`, and only within its tool allowlist.
- **Agent key, `operator` role** — may also call `write` tools, still only
  within its allowlist. This is the usual choice for the key Alia uses.
- **Admin session** — the dashboard login (username + password). Full
  access, including key and device management.

Each key carries a **tool allowlist**: either `*` (every enabled tool) or an
explicit list of tool names. Prefer scoped keys: give Alia only the tools
your bots need, and give local scripts (Claude Code, Codex) their own keys
so you can revoke one without disturbing the others. Alia inherits exactly
the scope of the key pasted into its custom-server header, plus Alia's own
per-bot approval rules on top.

Key tokens are `ofo_<keyId>.<secret>`, shown once at creation, stored as
scrypt hashes, and revocable in the dashboard or with
`key revoke <keyId>` while the service is stopped. Changing an
admin password signs out other sessions.

## Security notes

- **Dashboard never published.** Only the key-authenticated loopback
  listener (`:7421`) goes through OpenTunnel; the dashboard (`:7420`) is
  LAN-only. Keep the gateway on a trusted LAN/VLAN and, if your firewall
  allows, restrict inbound 7420 to your management devices.
- **The tunnel URL is not a credential.** Hostname knowledge gets an
  attacker to a key-checking endpoint on a box that also answers your
  whole LAN's tools — so protect the `ofo_…` keys like passwords, scope
  them narrowly, and revoke promptly.
- **Secrets at rest.** Admin passwords and key secrets are scrypt-hashed.
  The Home Assistant token is stored in plaintext inside the data file
  (`gateway.json`, mode 0600, directory 0700) because the gateway must
  present it — so treat backups of the data directory/volume as sensitive,
  and keep them on trusted storage only.
- **Tool results are capped** (256 KB) and the audit log records caller,
  tool, outcome and duration — but not tool inputs, unless you explicitly
  turn that on in settings. `http_request` blocks cloud metadata endpoints
  and non-HTTP schemes; reaching private LAN addresses is its purpose.
- **No screenshots, files, messages or shells in v1.** ADB tools are
  limited to status, package listing and allowlisted launches/input;
  `http_request` is guarded; there is no generic command execution.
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

### Tunnel shows offline / error

Open the dashboard's tunnel section (or `journalctl -u ofi-ofo` /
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
only cloud (Alia) access is affected.

### Alia cannot connect, or gets 401/403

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
# Proxmox (from the node)      Docker                         Manual
pct exec <CTID> -- su -s /bin/bash ofi -c 'OFIOFO_DATA_DIR=/var/lib/ofi-ofo node /opt/ofi-ofo/src/main.ts doctor'
docker exec ofi-ofo node src/main.ts doctor
node src/main.ts doctor
```

`doctor` reports Node and ADB availability, the data directory, setup and
Home Assistant status, and whether the dashboard and tunnel ports are free.
Ports in use are expected when the gateway is running. `status` prints the
saved settings and the number of keys and devices without probing ports.

The CLI is also available as `./bin/ofi-ofo.mjs` in a checkout:

| Command | Purpose |
| --- | --- |
| `serve [--port <port>] [--bind <address>]` | Start the gateway. This is the default command; supplied bind and port flags are saved. |
| `status` / `doctor` | Inspect state or run diagnostics. |
| `setup-token` | Retrieve the initial token before the dashboard is claimed. |
| `key create <name> [--role operator\|viewer] [--tools a,b,c]` | Create an agent key and print its token once. |
| `key list` / `key revoke <keyId>` | List or revoke agent keys. |

Prefer the dashboard for key management while the gateway is running. The
CLI key commands edit the state file offline; stop the gateway before using them.

## Updating and uninstalling

Updates replace the **code** only. Keys, devices, audit history and the
tunnel identity live in the data directory/volume and are never touched by
an update. If anything goes wrong mid-update, the installers keep the
previous code in a `*.backup.<timestamp>` directory next to the install
until the new version passes its health check.

### Proxmox LXC

Re-run the in-container installer (from the node, or inside the container
with `pct enter`):

```bash
pct exec <CTID> -- bash -lc "curl -fsSL 'https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/proxmox-install.sh' | bash"
```

Add `OFIOFO_REF=<branch-or-tag>` (as an env assignment before `bash`,
or exported inside the container) to track something other than `main`.

### Docker

Re-run the one-liner (same `OFIOFO_REF` rules), or from the checkout:

```bash
cd /opt/ofi-ofo   # wherever you installed it; git pull first if it is a clone
docker compose up -d --build
```

### Manual

```bash
git pull
npm ci --omit=dev
# then restart the process (systemctl restart ofi-ofo, or your supervisor)
```

### Backup first

Stop the gateway, then tar the data directory (`/var/lib/ofi-ofo`, or
the `ofi-ofo-data` volume). `gateway.json` contains the Home Assistant
token in plaintext — store backups accordingly. Restoring the data
directory (with the same permissions: owned by `ofi`, mode 0700) on a
fresh install brings back keys, devices, settings and tunnel identity.

### Uninstall

**Proxmox LXC / bare metal:**

```bash
systemctl disable --now ofi-ofo
rm /etc/systemd/system/ofi-ofo.service /etc/ofi-ofo.env
rm -rf /opt/ofi-ofo
# keep or delete your data deliberately:
rm -rf /var/lib/ofi-ofo          # deletes keys, devices, tunnel identity
userdel ofi                          # optional
# and on the Proxmox node, when finished with the container entirely:
pct destroy <CTID>
```

**Docker:**

```bash
cd /opt/ofi-ofo
docker compose down        # add -v to also delete the data volume (keys, devices, identity)
rm -rf /opt/ofi-ofo
```

Docker itself is left installed; remove it with your distro's usual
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
| `OFIOFO_TUNNEL` | off (`1` enables) | Publish `/mcp` + `/v1` through OpenTunnel |
| `OFIOFO_TUNNEL_PORT` | `7421` | Loopback tunnel listener port |
| `OFIOFO_TUNNEL_ROUTE` | `ofi-ofo` | Stable route name in the public hostname |
| `OFIOFO_PUBLIC_URL` | empty | Manual public URL when OpenTunnel is off (your own reverse proxy) |
| `OFIOFO_LOG_LEVEL` | `info` | Set `debug` for verbose logging |

The Docker and Proxmox installers enable OpenTunnel for fresh installs.
To keep a fresh Compose deployment local, use `OFIOFO_TUNNEL=0 docker compose up -d --build`.
