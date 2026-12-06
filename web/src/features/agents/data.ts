import { useQuery } from "@tanstack/react-query"
import type { QueryClient } from "@tanstack/react-query"
import { api } from "@/lib/api"
import type {
  AccessCatalog,
  ActivityStats,
  AgentKey,
  AuditResponse,
  ConnectInfo,
  KeyAccess,
  KeysResponse,
} from "./types"

/**
 * Query keys live under the shared `agents` prefix so the SSE `keys` and
 * `audit` invalidations in lib/events.ts refresh them automatically.
 */
export const agentQueryKeys = {
  list: ["agents", "list"] as const,
  /**
   * Catalog and per-key access sit outside the "agents" prefix on purpose:
   * the shared SSE handler refetches every ["agents"] query on a keys event,
   * and a refetch of the access of a key that was just deleted answers 404.
   * These two are updated explicitly after save, rotate and delete.
   */
  catalog: ["agent-catalog"] as const,
  access: (id: string) => ["agent-access", id] as const,
  stats: (id: string) => ["agents", "stats", id] as const,
  audit: (id: string) => ["agents", "audit", id] as const,
  connect: ["connect"] as const,
}

export function useAgentKeys() {
  return useQuery({
    queryKey: agentQueryKeys.list,
    queryFn: ({ signal }) =>
      api
        .get<KeysResponse>("/api/keys", signal)
        .then((response) => response.keys),
  })
}

export function useAccessCatalog(enabled = true) {
  return useQuery({
    queryKey: agentQueryKeys.catalog,
    queryFn: ({ signal }) => api.get<AccessCatalog>("/api/access/catalog", signal),
    enabled,
  })
}

export function useAgentAccess(id: string, enabled = true) {
  return useQuery({
    queryKey: agentQueryKeys.access(id),
    queryFn: ({ signal }) => api.get<KeyAccess>(`/api/keys/${id}/access`, signal),
    enabled: enabled && Boolean(id),
  })
}

export function useConnectInfo(enabled = true) {
  return useQuery({
    queryKey: agentQueryKeys.connect,
    queryFn: ({ signal }) => api.get<ConnectInfo>("/api/connect", signal),
    enabled,
  })
}

export function useAgentStats(id: string, enabled = true) {
  return useQuery({
    queryKey: agentQueryKeys.stats(id),
    queryFn: ({ signal }) =>
      api.get<ActivityStats>(
        `/api/activity/stats?range=24h&keyId=${encodeURIComponent(id)}`,
        signal
      ),
    enabled: enabled && Boolean(id),
  })
}

export function useAgentAudit(id: string, enabled = true) {
  return useQuery({
    queryKey: agentQueryKeys.audit(id),
    queryFn: ({ signal }) =>
      api.get<AuditResponse>(
        `/api/audit?limit=50&keyId=${encodeURIComponent(id)}`,
        signal
      ),
    enabled: enabled && Boolean(id),
  })
}

export function findAgent(keys: AgentKey[] | undefined, id: string | undefined) {
  if (!keys || !id) return undefined
  return keys.find((key) => key.id === id)
}

/**
 * Writing grants changes the home/SSH config revision even though the device
 * list is identical. The access responses carry the revision they were built
 * with, so adopt it instead of forcing a refetch (and a false 409).
 */
export function applyAccessRevision(
  client: QueryClient,
  revision: AccessCatalog["revision"]
) {
  client.setQueryData<AccessCatalog>(agentQueryKeys.catalog, (current) =>
    current ? { ...current, revision } : current
  )
}
