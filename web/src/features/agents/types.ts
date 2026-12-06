/** Shapes from docs/ux-build/api-contract.md that this feature uses. */

export type Role = "viewer" | "operator"

export interface AgentKey {
  id: string
  name: string
  role: Role
  tools: "*" | string[]
  createdAt: number
  lastUsedAt?: number
  revokedAt?: number
}

export interface ToolView {
  name: string
  title: string
  description: string
  effect: "read" | "write"
}

export interface SshActionsView {
  targetId: string
  username: string
  tier: "read" | "run" | "sudo"
  server: { id: string; host: string; port: number }
  actions: {
    read: Array<{ id: string }>
    run: Array<{ id: string }>
    sudo: Array<{ id: string }>
  }
}

export interface CatalogItem {
  id: string
  source: "home" | "ssh" | "integration"
  type: string
  kind: string
  name: string
  room?: string
  available: boolean
  description: string
  tools: ToolView[]
  ssh?: SshActionsView
}

export interface AccessCatalog {
  revision: { home: string; ssh: string }
  items: CatalogItem[]
}

export interface SshActionIds {
  read: string[]
  run: string[]
  sudo: string[]
}

export interface AccessSelection {
  id: string
  name: string
  type: string
  kind: string
  room?: string
  tools: string[]
  ssh?: SshActionIds
}

export interface KeyAccess {
  keyId: string
  role: Role
  items: AccessSelection[]
  revision: { home: string; ssh: string }
}

export interface CreateKeyResponse {
  key: AgentKey
  token: string
  access: KeyAccess
}

export interface RotateKeyResponse {
  key: AgentKey
  token: string
}

export interface ConnectInfo {
  lanMcpUrl: string
  publicMcpUrl: string | null
  remoteAccessOn: boolean
}

export interface AccessBody {
  role: Role
  items: Array<{
    id: string
    tools: string[]
    ssh?: SshActionIds
  }>
  homeRevision?: string
  sshRevision?: string
}

export interface AuditEntry {
  /** Stable server id; absent on entries written before ids existed. */
  id?: string
  at: number
  tool: string
  effect: "read" | "write"
  via: "local" | "cloud"
  caller: string
  keyId?: string
  item?: string
  ok: boolean
  durationMs: number
  error?: string
}

export interface AuditResponse {
  entries: AuditEntry[]
  nextBefore?: number
}

export interface ActivityBucket {
  at: number
  calls: number
  errors: number
}

export interface ActivityStats {
  range: "24h" | "7d" | "30d" | "all"
  buckets: ActivityBucket[]
  total: number
  errors: number
  previousTotal: number
  byItem: Array<{ id: string; name: string; calls: number }>
  byTool: Array<{ tool: string; calls: number }>
}

export interface KeysResponse {
  keys: AgentKey[]
}
