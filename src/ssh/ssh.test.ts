import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir, userInfo } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { parseSshConfig, type SshConfig } from "./config.ts"
import { SshConnection, sshInvocation } from "./connection.ts"
import { SshCredentials } from "./credentials.ts"

const hostKey = `ssh-ed25519 ${Buffer.concat([
  Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
  Buffer.alloc(32, 7),
]).toString("base64")}`

function config(host = "192.168.1.5", argv = ["/usr/bin/printf", "%s", "'$HOME; true"]): SshConfig {
  return {
    servers: [{ id: "box", host, port: 2222, hostKey }],
    logins: [{
      id: "box-login", serverId: "box", username: "ofi", tier: "read",
      actions: [{ id: "status", mode: "read", argv }],
    }],
    grants: [{ keyId: "key_example", targetId: "box-login", read: ["status"], run: [], sudo: [] }],
  }
}

it("validates fixed private targets, pins, scoped actions and literal argv", () => {
  expect(parseSshConfig(config())).toEqual(config())
  for (const host of ["example.org", "8.8.8.8", "100.64.1.1", "::ffff:127.0.0.1", "fd42::1%eth0", "127.0.0.1\n"]) {
    expect(() => parseSshConfig(config(host))).toThrow("private or loopback IP literal")
  }
  for (const host of ["127.0.0.1", "172.18.1.2", "10.9.8.7", "fd42::1", "::1"]) {
    expect(parseSshConfig(config(host)).servers[0].host).toBe(host)
  }
  for (const argv of [["sh"], ["/bin/sh", "-c", "true"], ["/usr/bin/../bin/printf"], ["/usr/bin/printf", "\u202e"], ["/usr/bin/printf", "\n"]]) {
    expect(() => parseSshConfig(config("127.0.0.1", argv))).toThrow("action")
  }
  const wrongMode = config()
  wrongMode.grants[0].read = []
  wrongMode.grants[0].sudo = ["status"]
  expect(() => parseSshConfig(wrongMode)).toThrow("grant action ID or mode")
  const wrongPin = config()
  wrongPin.servers[0].hostKey = "ssh-ed25519 fake"
  expect(() => parseSshConfig(wrongPin)).toThrow("host key")
})

it("isolates OpenSSH configuration, pins the host and quotes sudo argv", () => {
  const { servers, logins } = parseSshConfig(config())
  const args = sshInvocation(servers[0], logins[0].username, "sudo", logins[0].actions[0].argv)
  expect(args.slice(0, 7)).toEqual(["-F", "/dev/null", "-n", "-T", "-a", "-x", "-o"])
  expect(args).toEqual(expect.arrayContaining([
    "StrictHostKeyChecking=yes", "GlobalKnownHostsFile=/dev/null",
    "UserKnownHostsFile=./known_hosts", "IdentityAgent=none", "ClearAllForwardings=yes",
    "ProxyCommand=none", "ProxyJump=none", "PreferredAuthentications=publickey",
  ]))
  expect(args.slice(-3)).toEqual(["--", "192.168.1.5", "'/usr/bin/sudo' '-n' '--' '/usr/bin/printf' '%s' ''\\''$HOME; true'"])
})

const directories: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ofi-ssh-test-"))
  directories.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it("rejects an insecure vault directory and refuses malformed imports", () => {
  const dir = join(tempDir(), "vault")
  const credentials = new SshCredentials(dir)
  expect(() => credentials.import("box-login", "not a key")).toThrow("OpenSSH Ed25519")
  expect(credentials.has("box-login")).toBe(false)
  mkdirSync(dir)
  chmodSync(dir, 0o755)
  expect(() => credentials.scratch()).toThrow("mode 0700")
})

function newKey(dir: string, name: string, passphrase = "") {
  const path = join(dir, name)
  execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", passphrase, "-f", path])
  return {
    secret: readFileSync(path, "utf8"),
    publicKey: readFileSync(`${path}.pub`, "utf8").split(/\s+/).slice(0, 2).join(" "),
  }
}

describe.runIf(process.env.OFIOFO_TEST_SSHD === "1")("disposable loopback OpenSSH", () => {
  it("pins the host, handles scoped literal commands, bounds output and rotates/revokes keys", async () => {
    const dir = tempDir()
    const first = newKey(dir, "first")
    const second = newKey(dir, "second")
    const host = newKey(dir, "host")
    const encrypted = newKey(dir, "encrypted", "only-a-test-password")
    const vault = join(dir, "vault")
    const credentials = new SshCredentials(vault)
    credentials.import("box-login", first.secret)
    expect(() => credentials.import("box-login", encrypted.secret)).toThrow("valid unencrypted")
    expect(credentials.read("box-login")).toBe(first.secret)
    expect(statSync(vault).mode & 0o777).toBe(0o700)
    expect(statSync(join(vault, "box-login.key")).mode & 0o777).toBe(0o600)

    const probe = createServer()
    await new Promise<void>((resolve, reject) => probe.once("error", reject).listen(0, "127.0.0.1", resolve))
    const address = probe.address()
    if (!address || typeof address === "string") throw new Error("Expected a loopback port")
    const { port } = address
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    writeFileSync(join(dir, "authorized_keys"), `restrict ${first.publicKey}\n`, { mode: 0o600 })
    const username = userInfo().username
    const settings = join(dir, "sshd_config")
    writeFileSync(settings, [
      "ListenAddress 127.0.0.1", `Port ${port}`, `HostKey ${join(dir, "host")}`,
      `PidFile ${join(dir, "sshd.pid")}`, `AuthorizedKeysFile ${join(dir, "authorized_keys")}`,
      "UsePAM yes", "StrictModes no", "PasswordAuthentication no", "KbdInteractiveAuthentication no",
      `AllowUsers ${username}`, "DisableForwarding yes", "PermitTTY no", "PermitRootLogin no",
    ].join("\n"))
    const daemon: ChildProcess = spawn("/usr/bin/sshd", ["-D", "-e", "-f", settings], { stdio: ["ignore", "ignore", "pipe"] })
    const closed = new Promise<void>((resolve) => daemon.once("close", () => resolve()))
    try {
      await new Promise<void>((resolve, reject) => {
        daemon.once("error", reject)
        daemon.once("exit", (code) => reject(new Error(`Loopback sshd exited with status ${code}.`)))
        daemon.stderr?.on("data", (chunk: Buffer) => {
          if (chunk.toString().includes("Server listening on 127.0.0.1")) resolve()
        })
      })
      const connection = new SshConnection(credentials)
      const { servers: [server], logins: [login] } = parseSshConfig(config("127.0.0.1"))
      Object.assign(server, { port, hostKey: host.publicKey })
      login.username = username
      const action = login.actions[0]
      await expect(connection.run(server, login, action)).resolves.toBe("'$HOME; true")
      await expect(connection.run({ ...server, hostKey }, login, action)).rejects.toMatchObject({ code: "offline" })
      await expect(connection.run(server, login, { ...action, argv: ["/usr/bin/printf", "%20000s", ""] }))
        .rejects.toMatchObject({ code: "too_large" })
      await expect(connection.run(server, login, { ...action, argv: ["/usr/bin/printf", "\\033[2J"] }))
        .rejects.toMatchObject({ code: "unsupported" })
      credentials.import("box-login", second.secret)
      await expect(connection.run(server, login, action)).rejects.toMatchObject({ code: "offline" })
      writeFileSync(join(dir, "authorized_keys"), `restrict ${second.publicKey}\n`)
      await expect(connection.run(server, login, action)).resolves.toBe("'$HOME; true")
      chmodSync(join(vault, "box-login.key"), 0o644)
      await expect(connection.run(server, login, action)).rejects.toMatchObject({ code: "unavailable" })
      credentials.revoke("box-login")
      expect(credentials.has("box-login")).toBe(false)
      await expect(connection.run(server, login, action)).rejects.toMatchObject({ code: "unavailable" })
    } finally {
      daemon.kill()
      await closed
    }
  }, 15_000)
})
