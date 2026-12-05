import { execFile } from "node:child_process"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { promisify, TextDecoder } from "node:util"
import type { SshConfig, SshMode } from "./config.ts"
import { SshCredentials, sshEnvironment } from "./credentials.ts"

const execute = promisify(execFile)
const MAX_OUTPUT_BYTES = 16 * 1024
const TIMEOUT_MS = 20_000
const HOST_ALIAS = "ofi-approved-host"

export class SshToolError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export function sshInvocation(
  server: SshConfig["servers"][number],
  username: string,
  mode: SshMode,
  argv: string[],
): string[] {
  // OpenSSH passes its remote command through the login shell. Quote every
  // owner-specified argument independently and append no agent-supplied data.
  const words = mode === "sudo" ? ["/usr/bin/sudo", "-n", "--", ...argv] : argv
  const command = words.map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(" ")
  return [
    "-F", "/dev/null", "-n", "-T", "-a", "-x",
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", "HostKeyAlgorithms=ssh-ed25519",
    "-o", `HostKeyAlias=${HOST_ALIAS}`,
    "-o", "UserKnownHostsFile=./known_hosts",
    "-o", "GlobalKnownHostsFile=/dev/null",
    "-o", "UpdateHostKeys=no",
    "-o", "IdentitiesOnly=yes",
    "-o", "IdentityAgent=none",
    "-o", "PreferredAuthentications=publickey",
    "-o", "ClearAllForwardings=yes",
    "-o", "PermitLocalCommand=no",
    "-o", "ControlMaster=no",
    "-o", "ProxyCommand=none",
    "-o", "ProxyJump=none",
    "-o", "ConnectTimeout=5",
    "-o", "ConnectionAttempts=1",
    "-o", "LogLevel=ERROR",
    "-i", "./identity", "-l", username, "-p", String(server.port), "--", server.host, command,
  ]
}

export class SshConnection {
  readonly #credentials: SshCredentials
  #active = 0

  constructor(credentials: SshCredentials) {
    this.#credentials = credentials
  }

  async run(
    server: SshConfig["servers"][number],
    login: SshConfig["logins"][number],
    action: SshConfig["logins"][number]["actions"][number],
  ): Promise<string> {
    if (this.#active >= 4) throw new SshToolError("offline", "The gateway is busy with SSH actions.")
    this.#active += 1
    let dir: string | undefined
    try {
      let key: string
      try {
        key = this.#credentials.read(login.id)
        dir = this.#credentials.scratch()
        writeFileSync(join(dir, "identity"), key, { flag: "wx", mode: 0o600 })
        writeFileSync(join(dir, "known_hosts"), `${HOST_ALIAS} ${server.hostKey}\n`, { flag: "wx", mode: 0o600 })
      } catch {
        throw new SshToolError("unavailable", "The SSH login credential is unavailable.")
      }
      let stdout: Buffer
      try {
        ({ stdout } = await execute("/usr/bin/ssh", sshInvocation(server, login.username, action.mode, action.argv), {
          cwd: dir,
          env: sshEnvironment,
          encoding: "buffer",
          timeout: TIMEOUT_MS,
          killSignal: "SIGKILL",
          maxBuffer: MAX_OUTPUT_BYTES,
        }))
      } catch (error) {
        const { code, killed } = error as NodeJS.ErrnoException & { killed?: boolean }
        if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          throw new SshToolError("too_large", "The SSH action exceeded the output limit.")
        }
        if (killed) throw new SshToolError("timeout", "The SSH action timed out.")
        throw new SshToolError("offline", "SSH connection or action failed; check the pin, key, account and remote logs.")
      }
      const outputError = new SshToolError("unsupported", "The SSH action returned unsafe or non-text output.")
      let text: string
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(stdout)
      } catch {
        throw outputError
      }
      if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text.replace(/\r?\n|\t/g, "")) ||
          /-----BEGIN [^\r\n]*PRIVATE KEY-----/.test(text) ||
          key.split("\n").slice(1, -2).some((line) => line.length >= 24 && text.includes(line))) {
        throw outputError
      }
      return text
    } finally {
      this.#active -= 1
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  }
}
