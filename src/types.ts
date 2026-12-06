/** Types shared by gateway modules. */

import type {
  GatewayDeviceStatus,
  GatewayToolEffect,
} from "./protocol.ts"
import type { HomeConfig, HomeToolContext } from "./home/contract.ts"
import type { SshConfig } from "./ssh/config.ts"
import type { DesktopDevice } from "./desktop/contract.ts"
import type { DesktopService } from "./desktop/service.ts"

export type Role = "admin" | "operator" | "viewer"

/** A key another local agent (Claude Code, Codex, a script) uses. */
export interface AgentKey {
  id: string
  name: string
  /** First characters of the secret, for the UI, e.g. `ofo_7f3a`. */
  prefix: string
  /** scrypt hash of the full secret. The secret itself is never stored. */
  hash: string
  role: Exclude<Role, "admin">
  /** Tool names this key may call, or `"*"` for every enabled tool. */
  tools: "*" | string[]
  createdAt: number
  lastUsedAt?: number
  revokedAt?: number
}

export interface Session {
  id: string
  /** SHA-256 of the cookie value; the cookie itself is never stored. */
  hash: string
  createdAt: number
  expiresAt: number
  /** Last authenticated request, refreshed at most once a minute. */
  lastSeenAt?: number
}

export interface AdminAccount {
  username: string
  /** scrypt hash. */
  hash: string
  createdAt: number
}

export interface AdbDevice {
  id: string
  name: string
  host: string
  port: number
  /** Wireless-debugging serial (`host:port`) once paired. */
  serial?: string
  /** Packages the cloud may launch. Empty means none. */
  allowPackages: string[]
  createdAt: number
  pairedAt?: number
}

export interface HomeAssistantConfig {
  url: string
  /** Long-lived access token. Never returned by the HTTP API. */
  token: string
  createdAt: number
}

export interface DeviceConfig {
  adb: AdbDevice[]
  homeAssistant: HomeAssistantConfig | null
}

export interface GatewaySettings {
  bind: string
  port: number
  /** Expose the loopback MCP listener through OpenTunnel. */
  tunnelEnabled: boolean
  /** Loopback port OpenTunnel routes to; never served to the LAN. */
  tunnelPort: number
  /** Route name; the URL host becomes `<route>.<tunnelId>.opentunnel.xyz`. */
  tunnelRoute: string
  /** Manual public URL when OpenTunnel is off (your own reverse proxy). */
  publicUrl: string
  /** Tools turned off in the UI are not advertised or callable. */
  tools: Record<string, boolean>
  logLevel: "debug" | "info" | "warn" | "error"
  /** The Overview "Get set up" card can be dismissed permanently. */
  onboarding: { dismissed: boolean }
}

export interface SetupToken {
  token: string
  createdAt: number
  usedAt?: number
}

export interface GatewayState {
  version: 1
  admin: AdminAccount | null
  setupToken: SetupToken | null
  keys: AgentKey[]
  sessions: Session[]
  devices: DeviceConfig
  settings: GatewaySettings
  home: HomeConfig
  ssh: SshConfig
  desktopDevices: DesktopDevice[]
}

/** The only way modules touch persisted state. */
export interface StoreApi {
  read<K extends keyof GatewayState>(key: K): GatewayState[K]
  mutate<T>(fn: (state: GatewayState) => T): T
}

export type Caller =
  | {
      kind: "session"
      sessionId: string
      role: "admin"
      label: string
    }
  | {
      kind: "key"
      keyId: string
      name: string
      role: "operator" | "viewer"
      tools: "*" | string[]
      label: string
    }
  | { kind: "anonymous"; label: string }

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
  timedOut: boolean
}

/** Read-only access to configured devices, for tool modules. */
export interface DeviceAccess {
  adbDevices(): AdbDevice[]
  adbDevice(idOrSerial: string): AdbDevice | null
  homeAssistant(): HomeAssistantConfig | null
  status(): GatewayDeviceStatus[]
}

export interface Logger {
  debug(message: string, data?: Record<string, unknown>): void
  info(message: string, data?: Record<string, unknown>): void
  warn(message: string, data?: Record<string, unknown>): void
  error(message: string, data?: Record<string, unknown>): void
}

export interface ToolContext {
  devices: DeviceAccess
  home?: HomeToolContext
  caller?: Caller
  desktop?: DesktopService
  /** Runs a binary without a shell; args are passed as an array. */
  exec(
    command: string,
    args: string[],
    options?: { timeoutMs?: number; input?: string | Uint8Array; maxBytes?: number }
  ): Promise<ExecResult>
  fetch: typeof fetch
  now(): number
}

export interface ToolDefinition {
  name: string
  title: string
  description: string
  effect: GatewayToolEffect
  tags: string[]
  /** JSON Schema shown to the cloud model. */
  inputSchema: Record<string, unknown>
  /** Restrict a tool and describe its allowed inputs for this principal. */
  scopedInputSchema?(caller: Caller): Record<string, unknown> | null
  run(ctx: ToolContext, input: Record<string, unknown>): Promise<unknown>
}

export interface AuditEntry {
  /** Stable id for new entries; absent on older entries. */
  id?: string
  at: number
  tool: string
  effect: GatewayToolEffect
  via: "local" | "cloud"
  caller: string
  keyId?: string
  /** Access catalog item used, e.g. `home:living-tv`; never tool inputs. */
  item?: string
  ok: boolean
  durationMs: number
  error?: string
}

export interface AuditQuery {
  limit?: number
  tool?: string
  via?: "local" | "cloud"
  ok?: boolean
  since?: number
  keyId?: string
  item?: string
  dashboard?: boolean
}

export type ToolCallOutcome =
  | { ok: true; result: unknown; json: string }
  | { ok: false; error: { code: string; message: string } }

/** The OpenTunnel surface the app and routes use. */
export interface TunnelManager {
  start(): Promise<void>
  stop(): Promise<void>
  status(): TunnelStatus
  onStatus(listener: (status: TunnelStatus) => void): () => void
}

export interface TunnelStatus {
  state: "disabled" | "starting" | "online" | "offline" | "error"
  /** Public MCP URL, e.g. https://ofi-ofo.<id>.opentunnel.xyz/mcp. */
  url: string | null
  hostname: string | null
  route: string
  lastError?: string
  since: number | null
}
