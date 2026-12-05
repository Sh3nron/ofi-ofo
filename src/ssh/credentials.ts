import { spawnSync } from "node:child_process"
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { isEd25519PublicKey, isSshId } from "./config.ts"

const MAX_KEY_BYTES = 8192
const PRIVATE_KEY = /^-----BEGIN OPENSSH PRIVATE KEY-----\n(?:[A-Za-z0-9+/=]{1,100}\n)+-----END OPENSSH PRIVATE KEY-----\n?$/

export const sshEnvironment = { PATH: "/usr/bin:/bin", LANG: "C" }

export class SshCredentialError extends Error {}

export class SshCredentials {
  readonly #directory: string

  constructor(directory: string) {
    this.#directory = directory
  }

  #path(targetId: string): string {
    if (!isSshId(targetId)) throw new SshCredentialError("Invalid SSH login ID.")
    return join(this.#directory, `${targetId}.key`)
  }

  #verifyDirectory(): void {
    const info = lstatSync(this.#directory)
    if (!info.isDirectory() || (info.mode & 0o7777) !== 0o700 || info.uid !== process.getuid?.()) {
      throw new SshCredentialError("The SSH credential directory must be owned by the gateway with mode 0700.")
    }
  }

  has(targetId: string): boolean {
    try {
      this.#verifyDirectory()
      lstatSync(this.#path(targetId))
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
      throw error
    }
  }

  read(targetId: string): string {
    this.#verifyDirectory()
    const file = openSync(this.#path(targetId), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = fstatSync(file)
      if (!info.isFile() || (info.mode & 0o7777) !== 0o600 || info.uid !== process.getuid?.() ||
          info.nlink !== 1 || info.size > MAX_KEY_BYTES) {
        throw new SshCredentialError("The SSH credential file must be a private gateway-owned file with mode 0600.")
      }
      const key = readFileSync(file, "utf8")
      if (key.length > MAX_KEY_BYTES || !PRIVATE_KEY.test(key)) {
        throw new SshCredentialError("The stored SSH credential is invalid.")
      }
      return key
    } finally {
      closeSync(file)
    }
  }

  scratch(): string {
    try {
      mkdirSync(this.#directory, { mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
    this.#verifyDirectory()
    return mkdtempSync(join(this.#directory, "operation-"))
  }

  import(targetId: string, input: unknown): void {
    if (typeof input !== "string" || input.length > MAX_KEY_BYTES) {
      throw new SshCredentialError("Provide an unencrypted OpenSSH Ed25519 private key.")
    }
    const key = input.replace(/\r\n/g, "\n")
    if (!PRIVATE_KEY.test(key)) {
      throw new SshCredentialError("Provide an unencrypted OpenSSH Ed25519 private key.")
    }
    const path = this.#path(targetId)
    const dir = this.scratch()
    try {
      const identity = join(dir, "identity")
      writeFileSync(identity, key.endsWith("\n") ? key : `${key}\n`, { flag: "wx", mode: 0o600 })
      const result = spawnSync("/usr/bin/ssh-keygen", ["-y", "-P", "", "-f", "./identity"], {
        cwd: dir,
        env: sshEnvironment,
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
        timeout: 2000,
        killSignal: "SIGKILL",
        maxBuffer: MAX_KEY_BYTES,
      })
      if (result.error) throw new SshCredentialError("The gateway could not validate the private key with ssh-keygen.")
      const publicKey = result.stdout?.split(/\s+/).slice(0, 2).join(" ")
      if (result.status !== 0 || !isEd25519PublicKey(publicKey)) {
        throw new SshCredentialError("Provide a valid unencrypted OpenSSH Ed25519 private key.")
      }
      renameSync(identity, path)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  revoke(targetId: string): void {
    if (this.has(targetId)) unlinkSync(this.#path(targetId))
  }
}
