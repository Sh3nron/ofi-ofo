import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { randomToken } from "./crypto.ts"
import { parseHomeConfig } from "./home/config.ts"
import { parseSshConfig } from "./ssh/config.ts"
import type { GatewaySettings, GatewayState, StoreApi } from "./types.ts"

export const VERSION = "0.1.0"

export function dataDir(): string {
  return (
    process.env.OFIOFO_DATA_DIR?.trim() ||
    join(homedir(), ".ofi-ofo")
  )
}

function envInt(name: string, fallback: number): number {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? Math.round(value) : fallback
}

export function defaultSettings(): GatewaySettings {
  return {
    bind: process.env.OFIOFO_BIND?.trim() || "0.0.0.0",
    port: envInt("OFIOFO_PORT", 7420),
    tunnelEnabled: process.env.OFIOFO_TUNNEL === "1",
    tunnelPort: envInt("OFIOFO_TUNNEL_PORT", 7421),
    tunnelRoute:
      process.env.OFIOFO_TUNNEL_ROUTE?.trim() || "ofi-ofo",
    publicUrl: process.env.OFIOFO_PUBLIC_URL?.trim() || "",
    tools: {},
    logLevel: process.env.OFIOFO_LOG_LEVEL === "debug" ? "debug" : "info",
    onboarding: { dismissed: false },
  }
}

export function defaultState(): GatewayState {
  return {
    version: 1,
    admin: null,
    setupToken: {
      token: randomToken(24),
      createdAt: Date.now(),
    },
    keys: [],
    sessions: [],
    devices: { adb: [], homeAssistant: null },
    settings: defaultSettings(),
    home: { targets: [], grants: [] },
    ssh: { servers: [], logins: [], grants: [] },
    desktopDevices: [],
  }
}

/** Fill in anything a newer version added, without dropping user values. */
export function normalizeState(
  raw: Omit<Partial<GatewayState>, "settings"> & {
    settings?: Partial<GatewaySettings> & { auditInputs?: unknown }
  }
): GatewayState {
  const base = defaultState()
  const { auditInputs: _removed, ...settings } = { ...base.settings, ...raw.settings }
  settings.tools = { ...raw.settings?.tools }
  settings.onboarding = {
    dismissed: raw.settings?.onboarding?.dismissed === true,
  }
  return {
    version: 1,
    admin: raw.admin ?? null,
    setupToken: raw.setupToken ?? base.setupToken,
    keys: Array.isArray(raw.keys) ? raw.keys : [],
    sessions: Array.isArray(raw.sessions)
      ? raw.sessions.map(({ id, hash, createdAt, expiresAt, lastSeenAt }) => ({
          id,
          hash,
          createdAt,
          expiresAt,
          ...(typeof lastSeenAt === "number" ? { lastSeenAt } : {}),
        }))
      : [],
    devices: {
      adb: Array.isArray(raw.devices?.adb) ? raw.devices.adb : [],
      homeAssistant: raw.devices?.homeAssistant ?? null,
    },
    home: raw.home === undefined ? base.home : parseHomeConfig(raw.home),
    ssh: raw.ssh === undefined ? base.ssh : parseSshConfig(raw.ssh),
    desktopDevices: Array.isArray(raw.desktopDevices) ? raw.desktopDevices : [],
    settings,
  }
}

/**
 * One JSON file, written atomically. Mutations are synchronous: the gateway
 * is a single process serving a handful of local callers, so this keeps
 * every reader on a consistent snapshot without a lock.
 */
export class JsonStore implements StoreApi {
  readonly path: string
  #state: GatewayState

  constructor(dir = dataDir()) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.path = join(dir, "gateway.json")
    if (existsSync(this.path)) {
      let parsed: unknown
      try {
        parsed = JSON.parse(readFileSync(this.path, "utf8"))
      } catch {
        throw new Error(
          `Gateway state file ${this.path} is not valid JSON. Restore a backup of the data directory, or remove that file to start with fresh state.`
        )
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(
          `Gateway state file ${this.path} is not a JSON object. Restore a backup of the data directory, or remove that file to start with fresh state.`
        )
      }
      this.#state = normalizeState(parsed)
    } else {
      this.#state = defaultState()
    }
    // Expired sessions are dropped on boot; the rest live in memory.
    const now = Date.now()
    this.#state.sessions = this.#state.sessions.filter((s) => s.expiresAt > now)
    this.#persist(this.#state)
  }

  snapshot(): GatewayState {
    return structuredClone(this.#state)
  }

  read<K extends keyof GatewayState>(key: K): GatewayState[K] {
    return structuredClone(this.#state[key])
  }

  mutate<T>(fn: (state: GatewayState) => T): T {
    const draft = this.snapshot()
    const result = fn(draft)
    this.#persist(draft)
    this.#state = draft
    return result
  }

  #persist(state: GatewayState): void {
    const tmp = `${this.path}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, {
      mode: 0o600,
    })
    renameSync(tmp, this.path)
  }

  /** The first-run setup token, printed by the CLI and served over loopback. */
  setupToken(): string | null {
    const token = this.#state.setupToken
    if (!token || token.usedAt) return null
    return token.token
  }
}
