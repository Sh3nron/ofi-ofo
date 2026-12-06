# SSH access

OFI OFO lets an agent select an owner-approved SSH action by `targetId` and
`actionId`. The route is **cloud agent → authenticated HTTPS MCP through
OpenTunnel → OFI OFO → private OpenSSH server**. Use the gateway's OpenTunnel
MCP URL and agent bearer key from the Agents dashboard.

OpenTunnel requires a TLS ClientHello with SNI to select the route. Native SSH
does not send one. Keep the SSH server and dashboard private; publish only the
gateway's existing OpenTunnel route, with no public port 22, SSH tunnel,
port forwarding, or separately published dashboard. SSH configuration and
credential changes are served only on the private dashboard listener and
require an owner session.

## Set up a private login

1. Confirm the gateway can reach the server at a private IP (RFC 1918 IPv4, ULA
   IPv6, or loopback). Use a literal address. Get the server's
   `ssh_host_ed25519_key.pub` directly from its trusted console or deployment
   configuration. Copy the first two fields, `ssh-ed25519` and the base64 public
   key, without the comment. The gateway checks this exact pin on every
   connection and rejects a mismatch.
2. On the server, dedicate a named non-root account to the privilege tier,
   especially for an LXC maintainer account. Use a separate account and
   separate key pair for each tier wherever possible. Provision a dedicated
   unencrypted Ed25519 OpenSSH login key pair, for example with
   `ssh-keygen -t ed25519 -N '' -f ./ofi-reader` on a trusted system. Install
   only its `.pub` key in that account's `authorized_keys`, with `restrict`
   and, where appropriate, a `from=` restriction for the gateway IP. A
   server-side command allowlist provides another boundary. Make sure
   account-writable files and environment cannot replace or influence approved
   executables. The account's login shell must support POSIX quoting.
3. In **Settings › Advanced › SSH access**, save the server, the login, its
   fixed actions, and agent grants. Use the key IDs shown under the editor.
   Create or update each agent in **Agents** with the necessary `ssh_*` tool
   permissions.
   Even an “All tools” key needs an exact SSH grant.
4. Select the saved login profile and use **Import or rotate key** to upload
   the private key file from the local dashboard or a trusted private HTTPS
   connection to the dashboard. Keep the key out of the JSON editor and
   agents' prompts. The Docker image includes OpenSSH client utilities; a
    Debian/Ubuntu install needs `openssh-client` for `/usr/bin/ssh` and
    `/usr/bin/ssh-keygen`.

This example shows a single read profile. Replace the host key and key ID
placeholders before saving:

```json
{
  "servers": [
    { "id": "backup-lxc", "host": "192.168.20.31", "port": 22, "hostKey": "ssh-ed25519 REPLACE_WITH_PIN" }
  ],
  "logins": [
    {
      "id": "backup-reader",
      "serverId": "backup-lxc",
      "username": "ofi_reader",
      "tier": "read",
      "actions": [
        { "id": "uptime", "mode": "read", "argv": ["/usr/bin/uptime"] }
      ]
    }
  ],
  "grants": [
    { "keyId": "REPLACE_WITH_KEY_ID", "targetId": "backup-reader", "read": ["uptime"], "run": [], "sudo": [] }
  ]
}
```

## Choose and grant actions

| Tool | Access |
| --- | --- |
| `ssh_read` | Viewer or operator key with a `read` grant. Runs an owner-vetted read action on a `read` login. This is an owner declaration, not an operating-system read-only sandbox. |
| `ssh_run` | Operator key with a `run` grant. Runs a fixed non-sudo action on a `run` login. |
| `ssh_sudo` | Operator key with a `sudo` grant. Runs a fixed action on a `sudo` login via the remote `/usr/bin/sudo -n --` command. |

The login's `tier` and every action's `mode` must match. Use an absolute
executable path followed by literal arguments, one string per argument. The
agent cannot supply or override a host, username, credential, command, argument,
or environment. `tools/list` shows only its approved target and action IDs;
for example, `ssh_read` accepts `{"targetId":"backup-reader","actionId":"uptime"}`.

For sudo in an LXC, the owner must explicitly configure the remote account and
restricted sudoers rule. For example, if `/usr/bin/systemctl` is correct for
that server, a rule edited with remote `visudo` could be:

```sudoers
ofi_maintainer ALL=(root) NOPASSWD: /usr/bin/systemctl restart backup.service
```

The matching `sudo` action's `argv` would be
`["/usr/bin/systemctl", "restart", "backup.service"]`. Grant only a command
and exact arguments you have reviewed, using a root-controlled unit or
wrapper that an unprivileged account cannot modify. Do not grant wildcard
sudoers commands or use shells, interpreters, editors, generic administrative
programs, or commands that expose credentials in the allowlist. A missing
sudoers rule or password requirement fails without a prompt. OFI OFO does not
create accounts, install server packages, or edit sudoers.

## Output, rotation and revocation

* Successful actions return only bounded UTF-8 stdout (up to 16 KiB). The
  gateway rejects oversized or unsafe text output, keeps stderr private, and
  stops waiting after 20 seconds. Disconnecting does not guarantee the server
  stopped an already-started command.
* Keep secrets out of command arguments and output. The audit log records
  tool, caller and outcome without argv, output, or credentials. The
  gateway stores importable keys under `ssh-credentials/` in its data
  directory (directory mode `0700`, atomic key files mode `0600`). Do not
  share this directory through a filesystem or workspace tool. Restrict data
  directory backups as you would the private keys themselves.
* To rotate, install the replacement public key on the server, import its
  matching private key into the same login profile, verify an approved
  action, then remove the old public key server-side. **Remove key** disables
  new calls to that profile at the gateway. Remove the corresponding server
  public key to revoke the SSH credential on the server too. To revoke a
  single agent's access, remove its grant or revoke its gateway bearer key.
* Before changing or removing a login's server, host pin, username or tier,
  remove the login credential. Before changing a shared command or login
  binding, remove its existing grants or use a new ID and grant it separately.

## Verify sudo in a disposable container

From the repo root on Linux with local rootless Podman and OpenSSH client
utilities installed, build and run the opt-in fixture:

```sh
podman --remote=false build --pull=missing \
  -t localhost/ofi-ssh-sudo-fixture:local \
  -f src/ssh/fixtures/sudo.Containerfile src/ssh/fixtures
OFIOFO_TEST_SUDO_IMAGE=localhost/ofi-ssh-sudo-fixture:local \
  npm test -- src/ssh/sudo.test.ts
podman --remote=false image rm localhost/ofi-ssh-sudo-fixture:local
```

The test generates throwaway keys and starts a rootless container on an
ephemeral `127.0.0.1` port. Through the gateway's tunnel-side MCP listener,
it verifies three results: a granted action with an exact sudoers entry
returns a marker with container UID 0; a key without the target grant
cannot reach sudo; and a granted action using a login without a matching
sudoers rule fails without a prompt. The fixture accounts and sudoers
file exist only in the container. The test removes the running container
and generated keys on completion. This covers the Linux/OpenSSH/sudo
path in a disposable fixture; it does not exercise a Proxmox guest or the
sudoers rules on your server.
