<p align="center">
  <img src="docs/assets/brand-mark.svg" alt="OFI OFO" width="88" height="88">
</p>

<h1 align="center">OFI OFO</h1>

<p align="center">
  <strong>Your network, as MCP tools.</strong><br>
  One foot in, one foot out.
</p>

<p align="center">
  <a href="https://github.com/Sh3nron/ofi-ofo/actions/workflows/ci.yml"><img src="https://github.com/Sh3nron/ofi-ofo/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Sh3nron/ofi-ofo" alt="License"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#60-second-path-to-your-first-mcp-call">First MCP call</a> ·
  <a href="docs/operations.md">Operator guide</a> ·
  <a href="docs/design.md">Architecture &amp; API</a> ·
  <a href="docs/README.md">All docs</a>
</p>

OFI OFO is a self-hosted [MCP](https://modelcontextprotocol.io/) gateway for
the devices on your own network. Run it on a spare mini-PC, a NAS, a Proxmox
LXC, or a Docker host. Pair the things you already own, then give each agent
a key that can reach only the tools you choose.

It runs as one Node process with a web dashboard. Agents connect over
standard **Streamable HTTP MCP** at `/mcp` or a small REST API at `/v1`.
Every call is checked against the key's role, tool allowlist, and (for home,
workstation, and SSH tools) per-target or per-action grants, then recorded in
an audit log.
There is no arbitrary shell, and no inbound port is required: an optional
outbound [OpenTunnel](https://opentunnel.xyz) connection gives cloud clients
a stable HTTPS URL.

**Who it is for:** homelabs and single-owner networks that want an AI agent
to check a phone, read a sensor, print a PDF, search a NAS, or run one
approved SSH action — without exposing the whole LAN to the internet.

**Who it is not for:** multi-tenant hosting, untrusted users, or a public
shell. Run it on a trusted LAN and treat its keys like passwords.

> **Status: 0.1.0.** The gateway, installers, and main device tools are
> covered by automated tests. Companions and desktop capture have narrower
> verification, described in [the guides](docs/README.md). Expect a young
> project and pin a known commit for important deployments.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/overview-violet-dark.png">
    <img src="docs/assets/overview-violet.png" alt="OFI OFO dashboard in the Violet light theme: top navigation, the most-used device cards with 24-hour sparklines, an activity-by-device ring, the Remote access card, an agent activity chart, and agent tiles." width="960">
  </picture>
</p>

## What you can connect

OFI OFO ships **55 built-in tools**. The dashboard manages devices, agents
and what each one can reach, tool switches, file requests, and the activity
log. The
[full tool list](docs/operations.md#tools) is the reference.

| Device or service | What an agent can do |
| --- | --- |
| **Android** over ADB | Check status, launch allowlisted apps, send input, and — with separate grants — read the screen, take screenshots, or import camera photos. |
| **Home Assistant** | Read entity state and history, call services, run scenes, announce on speakers, and control media. |
| **Printers, routers, NAS devices** | Submit an IPP print job, call guarded HTTP APIs, search approved NAS documents, or probe DNS/TCP reachability. |
| **Wake-on-LAN hosts** | Wake a sleeping machine on the local network. |
| **Private OpenSSH servers** | Run fixed, owner-approved [SSH actions](docs/ssh-access.md) with separate read, run, and sudo grants. |
| **Workstations and desktops** | Work with files and media through [workspace tools](docs/local-workstation.md), or supervise a time-limited [remote desktop share](docs/remote-desktop.md). |

[Home access](docs/home-tools.md) gives an assistant named rooms and devices:
read room state and recent changes, run scenes, capture stills, control
playback, announce a message, submit a print job, or find a document on an
approved NAS mount.

## Dashboard

The dashboard is served by the gateway at `http://<gateway-ip>:7420/`. Open
it once after installing and it walks you through the rest.

**First run.** Create the owner account (on the gateway itself the setup code
is filled in for you; from another device, paste the code from
`ofi-ofo setup-token`). The Overview then shows **Get set up**: add a device,
create an agent, connect it. Each step does the real thing and ticks itself
off when it happens; you can skip it and reopen it later from the account
menu.

**Adding an agent.** **New Agent** is one short sheet: name it, choose
**Can view** or **Can control**, and tick the devices it may use (new agents
start with view-only and nothing ticked). The last step shows the `ofo_…` key
once, with ready-to-paste configs for common MCP clients, and turns green when
the agent makes its first call.

<table>
  <tr>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screens/get-set-up-dark.png"><img src="docs/assets/screens/get-set-up.png" alt="First run: the Overview with the Get set up card (add a device, create an agent, connect it) and empty states that each offer a next step." width="470"></picture></td>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screens/new-agent-access-dark.png"><img src="docs/assets/screens/new-agent-access.png" alt="New Agent, Access step: Can view or Can control, a list of devices to tick, and a summary sentence of what the agent will be able to do." width="470"></picture></td>
  </tr>
  <tr>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screens/agent-ready-dark.png"><img src="docs/assets/screens/agent-ready.png" alt="Agent Ready: the one-time key with a Copy Key button, client config tabs, and a Connected confirmation after the agent's first call." width="470"></picture></td>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screens/agent-access-dark.png"><img src="docs/assets/screens/agent-access.png" alt="An agent's page: its Access (devices it can use), Can view or Can control, last-24-hour activity, and Replace Key and Revoke Key." width="470"></picture></td>
  </tr>
  <tr>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screens/devices-requests-dark.png"><img src="docs/assets/screens/devices-requests.png" alt="Devices with live status, calls today and how many agents use each one, with the Requests popover open showing a file request with Deny and Allow Once." width="470"></picture></td>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screens/activity-dark.png"><img src="docs/assets/screens/activity.png" alt="Activity: filters for agent, device, result and time, calls over time, calls by device, and the list of calls." width="470"></picture></td>
  </tr>
</table>

The six areas:

- **Overview** — the most-used devices, activity by device, the Get set up or
  Remote access card, calls over time, and recently used agents.
- **Agents** — every agent with a plain summary of its access. Open one to
  change its Access (before saving, the dashboard says what will stop
  working), see its activity, replace its key, or revoke it. Reversible
  changes offer Undo; revoking asks first.
- **Devices** — phones, Home Assistant, computers over SSH, remote desktops,
  printers, folders and more, each with status and the agents that can use
  it. **Add Device** starts by asking what you are adding.
- **Requests** — file requests from agents, approved or denied from the bell
  in the top bar on any page.
- **Activity** — every call, with filters that apply immediately, charts,
  and CSV export.
- **Settings** — General (dashboard address, Appearance), Remote access
  (one switch for the public MCP URL), Tools (global switches), Account
  (password and signed-in sessions), and Advanced (raw Home and SSH JSON for
  power users).

**Agents and Access.** An agent is one MCP client identity with its own
`ofo_…` key, shown once when it is created. Its Access is a level —
**Can view** (read-only tools) or **Can control** (read and write) — plus the
devices it may use. Each device can be narrowed to specific tools or, for SSH,
specific read, run and sudo actions. The dashboard turns those choices into
the key's role, tool allowlist and per-target grants in one save. Revoking the
key ends its access immediately.

**Themes.** Two palettes, Violet (the default) and Neutral, each with light
and dark variants. Light or dark follows the operating system; choose the
palette under **Settings › General › Appearance** and this browser remembers
it. Reduced motion, reduced transparency and increased contrast preferences
are honored in every palette.

<p align="center">
  <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screens/overview-neutral-dark.png"><img src="docs/assets/screens/overview-neutral.png" alt="The Overview in the Neutral palette: graphite surfaces without the violet glow." width="640"></picture>
</p>

<p align="center">
  <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screens/settings-dark.png"><img src="docs/assets/screens/settings.png" alt="Settings › General: gateway details, the Violet or Neutral appearance choice, and who can open the dashboard." width="640"></picture>
</p>

## Install

Pick the path that matches the machine you want to run it on. The public
one-line installers fetch the current `main` branch. The systemd and Docker
installers are idempotent, leave your data alone when they update code, and
roll back a failed update. Tested on Debian 12/13 and Ubuntu 22.04/24.04
(amd64).

### Debian or Ubuntu LXC, VM, or host (systemd)

Run this **inside the guest** as root. It works on Proxmox, Incus, a VM, or
bare metal:

```sh
# On a minimal Debian/Proxmox LXC, install curl first:
# apt-get update && apt-get install -y curl ca-certificates
curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/proxmox-install.sh -o ofi-ofo-install.sh
bash ofi-ofo-install.sh        # as root; otherwise: sudo bash ofi-ofo-install.sh
```

Minimal Debian/Proxmox LXCs often have neither `curl` nor `sudo`; run the
commands as root and install `curl` and `ca-certificates` first if needed.

The installer ensures a supported Node.js (26 by default, reusing an
existing 22.18+, 24, or 26 runtime), `adb`, the document and media helpers,
and a hardened `ofi-ofo` systemd service. State lives in `/var/lib/ofi-ofo`.

### Proxmox VE node wrapper

Run this in the **Proxmox node shell** as root. It creates a Debian LXC,
starts it, and runs the installer above inside it:

```sh
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/proxmox.sh)"
```

The prompts cover container ID, hostname, CPU/RAM/disk, bridge, IPv4, and
storage. The defaults are sensible; read the
[operator guide](docs/operations.md#option-b--proxmox-ve-node-wrapper) for
every prompt.

### Docker on Linux or a NAS

The installer asks before installing Docker, then runs Compose from
`/opt/ofi-ofo`:

```sh
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/docker.sh)"

# LAN-only first run (recommended before you claim the dashboard):
OFIOFO_TUNNEL=0 bash -c "$(curl -fsSL https://raw.githubusercontent.com/Sh3nron/ofi-ofo/main/install/docker.sh)"
```

Compose deliberately uses **host networking**, because ADB, Wake-on-LAN, and
other LAN features need the host's network. State lives in the fixed
`ofi-ofo-data` volume under the fixed `ofi-ofo` Compose project, regardless
of the install directory. When supplied, `OFIOFO_TUNNEL` and `OFIOFO_BIND`
are saved to `/opt/ofi-ofo/.env` (mode 0644) for Compose and kept on updates;
the dashboard port remains 7420. To turn the tunnel off
after the fact, use **Settings › Remote access** in the dashboard.

Prefer to run Compose yourself?

```sh
git clone https://github.com/Sh3nron/ofi-ofo.git
cd ofi-ofo
docker compose up -d --build --wait
# LAN-only:
OFIOFO_TUNNEL=0 docker compose up -d --build --wait
# if Docker needs sudo:
sudo env OFIOFO_TUNNEL=0 docker compose up -d --build --wait
docker compose exec -T ofi-ofo node src/main.ts setup-token
```

### From source

Use Node.js **22.18 or newer on the 22.x line, 24.x, or 26.x**. Install
`adb` if you want Android tools, and `openssh-client` for SSH actions:

```sh
git clone https://github.com/Sh3nron/ofi-ofo.git
cd ofi-ofo
npm ci --omit=dev
npm start -- serve --bind 127.0.0.1
```

There is no build step. State lives in `~/.ofi-ofo` by default, and the
tunnel starts off. The process prints the dashboard URL and a one-time setup
token. Use `--bind 0.0.0.0` only when you want LAN access.

### Open the dashboard

Open **`http://<gateway-ip>:7420/`** and enter the setup token to create the
admin account. If you missed the token, retrieve it:

```sh
# systemd installer (as root)
su -s /bin/bash ofi -c 'OFIOFO_DATA_DIR=/var/lib/ofi-ofo node /opt/ofi-ofo/src/main.ts setup-token'

# Docker
docker exec ofi-ofo node src/main.ts setup-token

# source checkout
node src/main.ts setup-token
```

The [first-run section](docs/operations.md#first-run) covers the rest,
including where each install keeps its data.

## 60-second path to your first MCP call

1. **Claim the dashboard.** Open `http://<gateway-ip>:7420/`, paste the setup
   token, and choose an admin username and password (10–200 characters).
2. **Create a narrow agent.** Go to **Agents → New Agent**, name it
   `My agent`, choose **Can view**, tick **Gateway**, and copy the `ofo_…` key
   when it appears. It is shown once. Use *Fine-tune individual tools* if you
   want only **Check the gateway**.
3. **Add the MCP server.** In your client, add a **Streamable HTTP** server:
   - URL: `http://<gateway-ip>:7420/mcp`
   - Header: `Authorization: Bearer ofo_<keyId>.<secret>`

   For a cloud client, use the HTTPS MCP URL from **Settings › Remote
   access** instead.
4. **Ask for a tool.** Call `system_info`, or check the key against REST from
   the gateway host:

   ```sh
   export OFIOFO_KEY='ofo_<keyId>.<secret>'
   curl --fail --silent --show-error \
     -H "Authorization: Bearer $OFIOFO_KEY" \
     http://127.0.0.1:7420/v1/tools
   ```

The key sees only the tools in its allowlist. `viewer` keys can call read
tools; `operator` keys can also call write tools. Home and workstation tools
need a per-device grant in the agent's **Access**. See
[keys and roles](docs/operations.md#keys-and-roles) and
[connecting an MCP client](docs/operations.md#connecting-an-mcp-client).

## Security model

- **Two listeners.** The dashboard, admin API, MCP, and REST share port
  `7420` on the address you bind (LAN by default). The tunnel listener on
  `127.0.0.1:7421` serves only key-authenticated MCP/REST, companion
  endpoints, and a health check. Dashboard, setup, and login routes do not
  exist there.
- **The tunnel URL is not a credential.** OpenTunnel routes encrypted TLS by
  hostname and cannot read the traffic; the TLS connection ends inside the
  gateway. Anyone with the URL still needs a valid `ofo_…` key.
- **Scoped, revocable keys.** Keys are stored as scrypt hashes and shown
  once. Each has a role (`viewer` or `operator`), a tool allowlist, and a
  revocation flag. Home and SSH tools add per-target and per-action grants.
- **Secrets stay local.** Admin passwords and key secrets are hashed; the
  Home Assistant token and SSH keys live in the gateway's private data
  directory, not in the dashboard responses or audit log.
- **Bounded and audited.** Tool results are capped at 256 KiB. The audit log
  records caller, tool, outcome, and duration — not arguments — rotating at
  5 MiB with one previous file.

The [security model](docs/design.md#security-model) has the full details.
Keep port `7420` on a trusted VLAN and restrict it at the firewall when you
can.

## Documentation

- [Operator guide](docs/operations.md) — install, first run, keys, tools,
  troubleshooting, updates, and uninstall.
- [Home access](docs/home-tools.md) — named rooms, devices, targets, and
  grants.
- [Local workstation tools](docs/local-workstation.md) — workspaces,
  documents, media, browser, photos, and Git.
- [Remote desktop](docs/remote-desktop.md) — pair a workstation and supervise
  a time-limited view or control share.
- [SSH access](docs/ssh-access.md) — fixed, owner-approved actions.
- [Architecture and API](docs/design.md) — process layout, security model,
  HTTP contract, and MCP behavior.
- [Documentation index](docs/README.md) — everything, grouped by task.

## Development

```sh
nvm use            # optional; .nvmrc selects Node 26
npm ci
npm run check      # JavaScript and Bash syntax, TypeScript checks, tests

# Dashboard sources (only needed to change the UI; the built files are committed)
npm run web:install
npm run web:check        # TypeScript + design-system lint
npm run web:build        # writes src/web, which the gateway serves
npm run check:all        # root check, web check, and stale-build check
```

Node runs the TypeScript directly, so there is no compile step for the
gateway. Start with [`src/app.ts`](src/app.ts) for gateway wiring,
[`src/tools/`](src/tools/) for device integrations, or [`web/`](web/) for the
React dashboard sources (`src/web/` is its committed build output). The
[contributor guide](CONTRIBUTING.md) covers isolated development, the Vite dev
proxy, CI, and where to make changes.

## Contributing and security

Issues and pull requests are welcome. Please read
[CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities through
[private vulnerability reporting](https://github.com/Sh3nron/ofi-ofo/security/advisories/new),
not a public issue — see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
