/** Shapes of the Activity API (docs/ux-build/api-contract.md §8). */

export type ActivityRange = "24h" | "7d" | "30d" | "all"
export type ResultFilter = "succeeded" | "failed"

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

export interface AuditPage {
  entries: AuditEntry[]
  nextBefore?: number
}

export interface ActivityBucket {
  at: number
  calls: number
  errors: number
}

export interface ActivityStats {
  range: ActivityRange
  buckets: ActivityBucket[]
  total: number
  errors: number
  previousTotal: number
  byItem: Array<{ id: string; name: string; calls: number }>
  byTool: Array<{ tool: string; calls: number }>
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

export interface ToolInfo {
  name: string
  title: string
  description: string
  effect: "read" | "write"
  enabled: boolean
}

export interface ActivityFilters {
  range: ActivityRange
  agent?: string
  item?: string
  result?: ResultFilter
}

export const RANGE_OPTIONS: ReadonlyArray<{ value: ActivityRange; label: string }> = [
  { value: "24h", label: "24H" },
  { value: "7d", label: "7D" },
  { value: "30d", label: "30D" },
  { value: "all", label: "All" },
]

export const RANGE_LABELS: Record<ActivityRange, string> = {
  "24h": "Last 24 hours",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  all: "Any time",
}

const RANGE_MS: Record<Exclude<ActivityRange, "all">, number> = {
  "24h": 24 * 3600_000,
  "7d": 7 * 24 * 3600_000,
  "30d": 30 * 24 * 3600_000,
}

/** Wall-clock start for a quick range, matching the audit `since` filter. */
export function rangeSince(range: ActivityRange, now = Date.now()): number | undefined {
  if (range === "all") return undefined
  return now - RANGE_MS[range]
}

export function isActivityRange(value: string | null): value is ActivityRange {
  return value === "24h" || value === "7d" || value === "30d" || value === "all"
}

/** Stable identity for an audit entry. New entries carry a server id; older
 * entries fall back to the timestamp and call shape. */
export function auditSignature(entry: AuditEntry): string {
  if (entry.id) return `id:${entry.id}`
  return [
    entry.at,
    entry.tool,
    entry.caller,
    entry.ok ? "ok" : "err",
    entry.durationMs,
    entry.item ?? "",
  ].join("|")
}

/** Optional legacy groups that can appear in old entries. */
const LEGACY_ITEM_LABELS: Record<string, string> = {
  home: "Home devices",
  ssh: "SSH servers",
  android: "Android",
  homeassistant: "Home Assistant",
  network: "Network",
  "wake-on-lan": "Wake-on-LAN",
  gateway: "Gateway",
}

export function itemLabel(id: string | undefined, catalog: readonly CatalogItem[]): string {
  if (!id) return "Gateway"
  const known = catalog.find((item) => item.id === id)
  if (known) return known.name
  const legacy = LEGACY_ITEM_LABELS[id]
  if (legacy) return legacy
  if (id.startsWith("home:")) return id.slice("home:".length).replace(/[-_]/g, " ")
  if (id.startsWith("ssh:")) return `SSH ${id.slice("ssh:".length)}`
  if (id.startsWith("android:")) return "Android"
  return id
}
