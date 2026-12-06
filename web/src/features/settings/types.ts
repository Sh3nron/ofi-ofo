/** Shapes used by the Settings panes (docs/ux-build/api-contract.md §2, §5, §6, §9). */

export type LogLevel = "debug" | "info" | "warn" | "error"

export interface GatewaySettings {
  bind: string
  port: number
  tunnelEnabled: boolean
  tunnelPort: number
  tunnelRoute: string
  publicUrl: string
  tools: Record<string, boolean>
  logLevel: LogLevel
}

export interface OverviewInfo {
  version: string
  startedAt: number
  counts: { keys: number; devices: number; tools: number; totalTools: number }
  settings: GatewaySettings
}

export type TunnelState = "disabled" | "starting" | "online" | "offline" | "error"

export interface TunnelStatus {
  state: TunnelState
  url: string | null
  hostname: string | null
  route: string
  since: number | null
  lastError?: string
}

export interface TunnelInfo {
  status: TunnelStatus
  settings: {
    tunnelEnabled: boolean
    tunnelRoute: string
    tunnelPort: number
    publicUrl: string
  }
  mcpUrl: string | null
}

export interface ToolInfo {
  name: string
  title: string
  description: string
  effect: "read" | "write"
  enabled: boolean
}

export interface AgentKey {
  id: string
  name: string
  role: "operator" | "viewer"
  tools: "*" | string[]
  createdAt: number
  lastUsedAt?: number
  revokedAt?: number
}

export interface CatalogTool {
  name: string
  title: string
  description: string
  effect: "read" | "write"
}

export interface CatalogItem {
  id: string
  source?: "home" | "ssh" | "integration"
  type: string
  kind: string
  name: string
  room?: string
  available?: boolean
  description?: string
  tools: CatalogTool[]
}

export interface AccessCatalog {
  revision: { home: string; ssh: string }
  items: CatalogItem[]
}

export interface SessionEntry {
  id: string
  createdAt: number
  lastSeenAt?: number
  current: boolean
}

export interface OnboardingInfo {
  dismissed: boolean
  steps: { deviceAdded: boolean; agentCreated: boolean; agentConnected: boolean }
}

export interface HomeInfo {
  config: {
    targets: unknown[]
    grants: unknown[]
  }
  revision: string
  keys: Array<{ id: string; name: string; role: string }>
  android: Array<{ id: string; name: string }>
  desktop: Array<{ id: string; name: string }>
}

export interface SshLogin {
  id: string
  serverId: string
  username: string
  tier: "read" | "run" | "sudo"
  actions: Array<{ id: string; mode: "read" | "run" | "sudo" }>
}

export interface SshInfo {
  config: {
    servers: unknown[]
    logins: SshLogin[]
    grants: unknown[]
  }
  revision: string
  keys: Array<{ id: string; name: string; role: string; tools: "*" | string[] }>
  credentials: Array<{ targetId: string; present: boolean }>
}

export interface ConnectInfo {
  lanMcpUrl: string
  publicMcpUrl: string | null
  remoteAccessOn: boolean
}

export interface SettingsPatchResult {
  settings: GatewaySettings
  restartRequired: boolean
}

export const SETTINGS_PANES = [
  { key: "general", label: "General", short: "General" },
  { key: "remote-access", label: "Remote access", short: "Remote" },
  { key: "tools", label: "Tools", short: "Tools" },
  { key: "account", label: "Account", short: "Account" },
  { key: "advanced", label: "Advanced", short: "Advanced" },
] as const

export type SettingsPane = (typeof SETTINGS_PANES)[number]["key"]

export function isSettingsPane(value: string | undefined): value is SettingsPane {
  return SETTINGS_PANES.some((pane) => pane.key === value)
}

export const PANE_STORAGE_KEY = "ofo.settings-pane"
export const REMOTE_INTRO_KEY = "ofo.remote-intro-seen"

/** "Can view" / "Can control" is the only place role vocabulary reaches copy. */
export function roleLabel(role: "operator" | "viewer"): string {
  return role === "viewer" ? "Can view" : "Can control"
}

/** Whether a live agent can use a tool, from its role and tool list alone. */
export function agentCanUse(
  key: AgentKey,
  toolName: string,
  effect: "read" | "write"
): boolean {
  if (key.revokedAt) return false
  if (key.role === "viewer" && effect === "write") return false
  if (key.tools === "*") return true
  return key.tools.includes(toolName)
}
