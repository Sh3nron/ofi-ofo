import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { expect, it } from "vitest"
import { createApp, startApp, type RunningApp } from "../app.ts"
import { createAgentKey } from "../auth.ts"
import { JsonStore } from "../store.ts"
import { parseSshConfig } from "./config.ts"
import { sshInvocation } from "./connection.ts"

const fixtureImage = process.env.OFIOFO_TEST_SUDO_IMAGE
const marker = "/usr/local/bin/ofi-sudo-marker"

function podman(...args: string[]) {
  return execFileSync("podman", ["--remote=false", ...args], { encoding: "utf8", timeout: 10_000 }).trim()
}

function keyPair(dir: string, name: string) {
  const file = join(dir, name)
  execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", file])
  return {
    privateKey: readFileSync(file, "utf8"),
    publicKey: readFileSync(`${file}.pub`, "utf8").split(/\s+/).slice(0, 2).join(" "),
  }
}

async function waitForLoopbackSsh(port: number) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const connected = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: "127.0.0.1", port })
      const done = (ready: boolean) => { socket.destroy(); resolve(ready) }
      socket.setTimeout(200, () => done(false))
      socket.once("error", () => done(false))
      socket.once("data", (chunk: Buffer) => done(chunk.toString().startsWith("SSH-2.0-")))
    })
    if (connected) return
    await delay(100)
  }
  throw new Error("The disposable SSH server did not start on loopback.")
}

it.runIf(Boolean(fixtureImage))("runs configured sudo noninteractively inside rootless Podman and denies both kinds of unapproved calls", async () => {
  expect(podman("info", "--format", "{{.Host.Security.Rootless}}")).toBe("true")
  const dir = mkdtempSync(join(tmpdir(), "ofi-sudo-fixture-"))
  const container = `ofi-sudo-test-${process.pid}-${Date.now()}`
  let running: RunningApp | undefined
  try {
    const allowed = keyPair(dir, "allowed")
    const denied = keyPair(dir, "denied")
    podman(
      "run", "--detach", "--rm", "--pull=never", "--name", container,
      "--network", "bridge", "--publish", "127.0.0.1::22/tcp",
      "--env", `OFI_ALLOWED_PUBKEY=${allowed.publicKey}`,
      "--env", `OFI_DENIED_PUBKEY=${denied.publicKey}`,
      fixtureImage!,
    )
    const binding = podman("port", container, "22/tcp")
    expect(binding).toMatch(/^127\.0\.0\.1:[0-9]+$/)
    const port = Number(binding.split(":")[1])
    await waitForLoopbackSsh(port)
    const hostKey = podman("exec", container, "cat", "/run/sshd/host.pub").split(/\s+/).slice(0, 2).join(" ")

    const store = new JsonStore(dir)
    const first = await createAgentKey(store, { name: "Allowed operator", role: "operator", tools: ["ssh_sudo"] })
    const second = await createAgentKey(store, { name: "Denied operator", role: "operator", tools: ["ssh_sudo"] })
    store.mutate((state) => {
      Object.assign(state.settings, { bind: "127.0.0.1", port: 0, tunnelPort: 0, tunnelEnabled: false, logLevel: "error" })
      state.ssh = parseSshConfig({
        servers: [{ id: "container", host: "127.0.0.1", port, hostKey }],
        logins: ["allowed", "denied"].map((id) => ({
          id, serverId: "container", username: `ofi_${id}`, tier: "sudo",
          actions: [{ id: "marker", mode: "sudo", argv: [marker] }],
        })),
        grants: [
          { keyId: first.key.id, targetId: "allowed", read: [], run: [], sudo: ["marker"] },
          { keyId: second.key.id, targetId: "denied", read: [], run: [], sudo: ["marker"] },
        ],
      })
    })
    const app = createApp({ store })
    app.sshCredentials.import("allowed", allowed.privateKey)
    app.sshCredentials.import("denied", denied.privateKey)
    running = await startApp(app)
    const tunnelUrl = running.tunnelUrl

    async function call(token: string, targetId: string) {
      const response = await fetch(`${tunnelUrl}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "ssh_sudo", arguments: { targetId, actionId: "marker" } },
        }),
      })
      expect(response.status).toBe(200)
      return await response.json()
    }

    expect(await call(first.token, "denied")).toMatchObject({
      result: { isError: true, content: [{ text: "This SSH action is not shared." }] },
    })
    expect(podman("exec", container, "cat", "/var/log/ofi-fixture-sshd.log")).not.toContain("Accepted publickey")

    expect(await call(first.token, "allowed")).toMatchObject({
      result: { isError: false, structuredContent: { stdout: "ofi-sudo-uid=0\n" } },
    })
    expect(await call(second.token, "denied")).toMatchObject({
      result: { isError: true, content: [{ text: expect.stringContaining("SSH connection or action failed") }] },
    })
    const sshLog = podman("exec", container, "cat", "/var/log/ofi-fixture-sshd.log")
    expect(sshLog).toContain("Accepted publickey for ofi_allowed")
    expect(sshLog).toContain("Accepted publickey for ofi_denied")
    const sudoLog = podman("exec", container, "cat", "/var/log/ofi-fixture-sudo.log")
    expect(sudoLog).toMatch(/ofi_allowed .*USER=root .*COMMAND=\/usr\/local\/bin\/ofi-sudo-marker/)

    // The gateway deliberately drops stderr. Repeat the exact invocation on
    // this disposable account to distinguish sudoers denial from another
    // remote command failure without exposing any diagnostics to the agent.
    const inspection = join(dir, "inspect-denial")
    mkdirSync(inspection, { mode: 0o700 })
    writeFileSync(join(inspection, "identity"), denied.privateKey, { mode: 0o600 })
    const [server] = store.read("ssh").servers
    const args = sshInvocation(server, "ofi_denied", "sudo", [marker])
    const alias = args.find((arg) => arg.startsWith("HostKeyAlias="))!.split("=")[1]
    writeFileSync(join(inspection, "known_hosts"), `${alias} ${server.hostKey}\n`, { mode: 0o600 })
    const remote = spawnSync("/usr/bin/ssh", args, {
      cwd: inspection, env: { PATH: "/usr/bin:/bin", LANG: "C" }, encoding: "utf8", timeout: 5000,
    })
    expect(remote.error).toBeUndefined()
    expect(remote.status).toBe(1)
    expect(remote.stdout).toBe("")
    expect(remote.stderr).toMatch(/a password is required|ofi_denied is not in the sudoers file|ofi_denied .*not allowed to/)
    const policy = spawnSync("podman", [
      "--remote=false", "exec", container, "/usr/bin/sudo", "-l", "-U", "ofi_denied", "--", marker,
    ], {
      encoding: "utf8", timeout: 5000,
    })
    expect(policy.error).toBeUndefined()
    expect(policy.status).toBe(1)
  } finally {
    try {
      await running?.close()
    } finally {
      try {
        podman("rm", "--force", "--ignore", container)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  }
}, 30_000)
