import { useQueries, useQuery } from "@tanstack/react-query"
import { api } from "@/lib/api"
import { queryKeys } from "@/lib/query"

export type ActivityRange = "24h" | "7d" | "30d" | "all"

export interface DeviceSummaryRow {
  id: string
  name: string
  type: string
  kind: string
  status: "online" | "offline" | "warning" | "unknown"
  statusText: string
  callsToday: number
  agentsWithAccess: number
  detailId: string
  detailType: "adb" | "homeassistant" | "home_target" | "ssh" | "desktop"
  accessItemId?: string
  room?: string
}

export interface DeviceSummaryResponse {
  devices: DeviceSummaryRow[]
}

export interface ActivityStats {
  range: ActivityRange
  buckets: Array<{ at: number; calls: number; errors: number }>
  total: number
  errors: number
  previousTotal: number
  byItem: Array<{ id: string; name: string; calls: number }>
  byTool: Array<{ tool: string; calls: number }>
}

export interface Onboarding {
  dismissed: boolean
  steps: {
    deviceAdded: boolean
    agentCreated: boolean
    agentConnected: boolean
  }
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

export interface KeysResponse {
  keys: AgentKey[]
}

export interface AccessItem {
  id: string
  name: string
  type: string
  kind: string
  room?: string
  tools: string[]
  ssh?: { read: string[]; run: string[]; sudo: string[] }
}

export interface KeyAccess {
  keyId: string
  role: "operator" | "viewer"
  items: AccessItem[]
  revision: { home: string; ssh: string }
}

export interface ConnectInfo {
  lanMcpUrl: string
  publicMcpUrl: string | null
  remoteAccessOn: boolean
}

export interface TunnelInfo {
  status: {
    state: "disabled" | "starting" | "online" | "offline" | "error"
    url: string | null
    hostname: string | null
    route: string
    lastError?: string
    since: number | null
  }
  settings: {
    tunnelEnabled: boolean
    tunnelRoute: string
    tunnelPort: number
    publicUrl: string
  }
  mcpUrl: string
}

/**
 * Feature-local keys. They deliberately start with the shared prefixes
 * (`devices`, `activity`, `agents`, `tunnel`) so the global SSE invalidation in
 * lib/events.ts also refreshes Overview.
 */
export const overviewKeys = {
  onboarding: ["onboarding"] as const,
  devices: ["devices", "summary"] as const,
  activity: (range: ActivityRange, item?: string) =>
    ["activity", "overview", range, item ?? "all"] as const,
  keys: ["agents", "overview"] as const,
  keyAccess: (id: string) => ["agents", "overview", id, "access"] as const,
  connect: ["tunnel", "connect"] as const,
  tunnel: queryKeys.tunnel,
}

function activityPath(range: ActivityRange, item?: string): string {
  const query = new URLSearchParams({ range })
  if (item) query.set("item", item)
  return `/api/activity/stats?${query.toString()}`
}

export function useOnboarding() {
  return useQuery({
    queryKey: overviewKeys.onboarding,
    queryFn: ({ signal }) => api.get<Onboarding>("/api/onboarding", signal),
  })
}

export function useDeviceSummary() {
  return useQuery({
    queryKey: overviewKeys.devices,
    queryFn: ({ signal }) =>
      api.get<DeviceSummaryResponse>("/api/devices/summary", signal),
  })
}

export function useActivityStats(range: ActivityRange, item?: string) {
  return useQuery({
    queryKey: overviewKeys.activity(range, item),
    queryFn: ({ signal }) =>
      api.get<ActivityStats>(activityPath(range, item), signal),
    enabled: !item || item.length > 0,
  })
}

/** Device card sparklines: one 24H stats call per device, in parallel. */
export function useDeviceSparklines(items: Array<string | undefined>) {
  return useQueries({
    queries: items.map((item) => ({
      queryKey: overviewKeys.activity("24h", item ?? "none"),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.get<ActivityStats>(activityPath("24h", item), signal),
      enabled: Boolean(item),
      staleTime: 60_000,
    })),
  })
}

export function useAgentKeys() {
  return useQuery({
    queryKey: overviewKeys.keys,
    queryFn: ({ signal }) => api.get<KeysResponse>("/api/keys", signal),
  })
}

export function useKeyAccesses(ids: string[]) {
  return useQueries({
    queries: ids.map((id) => ({
      queryKey: overviewKeys.keyAccess(id),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.get<KeyAccess>(`/api/keys/${encodeURIComponent(id)}/access`, signal),
    })),
  })
}

export function useConnectInfo() {
  return useQuery({
    queryKey: overviewKeys.connect,
    queryFn: ({ signal }) => api.get<ConnectInfo>("/api/connect", signal),
  })
}

export function useTunnelInfo() {
  return useQuery({
    queryKey: overviewKeys.tunnel,
    queryFn: ({ signal }) => api.get<TunnelInfo>("/api/tunnel", signal),
  })
}

export function dismissOnboarding(): Promise<Onboarding> {
  return api.put<Onboarding>("/api/onboarding", { dismissed: true })
}
