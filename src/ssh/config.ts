import { isIP } from "node:net"

export const SSH_MODES = ["read", "run", "sudo"] as const
export type SshMode = typeof SSH_MODES[number]

interface SshServer {
  id: string
  host: string
  port: number
  hostKey: string
}

interface SshAction {
  id: string
  mode: SshMode
  argv: string[]
}

interface SshLogin {
  id: string
  serverId: string
  username: string
  tier: SshMode
  actions: SshAction[]
}

export interface SshGrant {
  keyId: string
  targetId: string
  read: string[]
  run: string[]
  sudo: string[]
}

export interface SshConfig {
  servers: SshServer[]
  logins: SshLogin[]
  grants: SshGrant[]
}

export const isSshId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z][a-z0-9_-]{0,47}$/.test(value)

function invalid(field: string): never {
  throw new Error(`Invalid SSH configuration: ${field}.`)
}

function object(value: unknown, fields: string[], field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value) ||
      Object.keys(value).length !== fields.length || !fields.every((key) => Object.hasOwn(value, key))) {
    invalid(field)
  }
  return value as Record<string, unknown>
}

function array(value: unknown, max: number, field: string): unknown[] {
  if (!Array.isArray(value) || value.length > max) invalid(field)
  return value
}

function id(value: unknown, field: string): string {
  if (!isSshId(value)) invalid(field)
  return value
}

function unique(values: string[], field: string): void {
  if (new Set(values).size !== values.length) invalid(field)
}

function privateAddress(host: unknown): host is string {
  if (typeof host !== "string") return false
  if (isIP(host) === 6) return host === "::1" || /^f[cd][0-9a-f]{2}:[0-9a-f:]+$/i.test(host)
  if (isIP(host) !== 4) return false
  const [a, b] = host.split(".").map(Number)
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

export function isEd25519PublicKey(value: unknown): value is string {
  if (typeof value !== "string" || !/^ssh-ed25519 [A-Za-z0-9+/]{68}$/.test(value)) return false
  const blob = Buffer.from(value.slice("ssh-ed25519 ".length), "base64")
  return blob.length === 51 &&
    blob.readUInt32BE(0) === 11 &&
    blob.subarray(4, 15).toString("ascii") === "ssh-ed25519" &&
    blob.readUInt32BE(15) === 32
}

const interactive = new Set([
  "ash", "bash", "csh", "dash", "fish", "ksh", "sh", "tcsh", "zsh",
  "doas", "env", "scp", "sftp", "ssh", "sudo", "su",
])

function parseAction(value: unknown): SshAction {
  const fields = object(value, ["id", "mode", "argv"], "action fields")
  const { mode } = fields
  if (mode !== "read" && mode !== "run" && mode !== "sudo") invalid("action mode")
  const argv = array(fields.argv, 24, "action argv").map((arg) => {
    if (typeof arg !== "string" || Buffer.byteLength(arg) > 512 ||
        /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(arg) ||
        /-----BEGIN |-----END /.test(arg)) invalid("action argument")
    return arg
  })
  const [executable] = argv
  if (!executable || !/^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/.test(executable) ||
      executable.split("/").some((part) => part === "." || part === "..") ||
      interactive.has(executable.split("/").at(-1)!)) invalid("action executable")
  return { id: id(fields.id, "action ID"), mode, argv }
}

export function parseSshConfig(value: unknown): SshConfig {
  const fields = object(value, ["servers", "logins", "grants"], "top-level fields")
  const servers = array(fields.servers, 32, "servers").map((entry) => {
    const server = object(entry, ["id", "host", "port", "hostKey"], "server fields")
    const { host, port, hostKey } = server
    if (!privateAddress(host)) invalid("server must use a private or loopback IP literal")
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) invalid("server port")
    if (!isEd25519PublicKey(hostKey)) invalid("server host key (expected an Ed25519 public key without comment)")
    return { id: id(server.id, "server ID"), host, port, hostKey }
  })
  unique(servers.map(({ id }) => id), "duplicate server IDs")

  const logins = array(fields.logins, 64, "logins").map((entry): SshLogin => {
    const login = object(entry, ["id", "serverId", "username", "tier", "actions"], "login fields")
    const { serverId, username, tier } = login
    if (typeof serverId !== "string" || !servers.some(({ id }) => id === serverId)) invalid("login server ID")
    if (typeof username !== "string" || !/^[a-z_][a-z0-9_-]{0,31}$/.test(username) || username === "root") {
      invalid("login username (a named non-root account is required)")
    }
    if (tier !== "read" && tier !== "run" && tier !== "sudo") invalid("login privilege tier")
    const actions = array(login.actions, 32, "login actions").map(parseAction)
    if (actions.some(({ mode }) => mode !== tier)) invalid("all actions must match the login privilege tier")
    unique(actions.map(({ id }) => id), "duplicate action IDs")
    return { id: id(login.id, "login ID"), serverId, username, tier, actions }
  })
  unique(logins.map(({ id }) => id), "duplicate login IDs")

  const grants = array(fields.grants, 256, "grants").map((entry) => {
    const grant = object(entry, ["keyId", "targetId", ...SSH_MODES], "grant fields")
    const { keyId, targetId } = grant
    if (typeof keyId !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(keyId)) invalid("grant key ID")
    const login = logins.find(({ id }) => id === targetId)
    if (!login) invalid("grant target ID")
    const actionsFor = (mode: SshMode) => {
      const actions = array(grant[mode], 32, "granted action IDs").map((action) => {
        if (typeof action !== "string" ||
            !login.actions.some(({ id, mode: configured }) => id === action && configured === mode)) {
          invalid("grant action ID or mode")
        }
        return action
      })
      unique(actions, "duplicate granted action IDs")
      return actions
    }
    return { keyId, targetId: login.id, read: actionsFor("read"), run: actionsFor("run"), sudo: actionsFor("sudo") }
  })
  unique(grants.map(({ keyId, targetId }) => `${keyId}:${targetId}`), "duplicate key and target grants")
  return { servers, logins, grants }
}

export function sshLoginBinding(config: SshConfig, login: SshLogin): string {
  return JSON.stringify([login.username, login.tier, config.servers.find(({ id }) => id === login.serverId)])
}
