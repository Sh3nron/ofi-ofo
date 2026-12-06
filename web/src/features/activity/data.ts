import { useInfiniteQuery, useQuery } from "@tanstack/react-query"
import { api } from "@/lib/api"
import { queryKeys } from "@/lib/query"
import type {
  AccessCatalog,
  ActivityFilters,
  ActivityStats,
  AgentKey,
  AuditPage,
  ToolInfo,
} from "./types"
import { rangeSince } from "./types"

const PAGE_SIZE = 100

export function auditQueryString(filters: ActivityFilters): URLSearchParams {
  const params = new URLSearchParams()
  if (filters.agent) params.set("keyId", filters.agent)
  if (filters.item) params.set("item", filters.item)
  if (filters.result) params.set("ok", filters.result === "succeeded" ? "true" : "false")
  const since = rangeSince(filters.range)
  if (since !== undefined) params.set("since", String(since))
  return params
}

/** Paginated activity, newest first, using the `before` cursor beyond the ring. */
export function useActivityEntries(filters: ActivityFilters) {
  return useInfiniteQuery({
    queryKey: queryKeys.activity({ ...filters, view: "entries" }),
    queryFn: ({ signal, pageParam }) => {
      const params = auditQueryString(filters)
      params.set("limit", String(PAGE_SIZE))
      if (pageParam !== undefined) params.set("before", String(pageParam))
      return api.get<AuditPage>(`/api/audit?${params.toString()}`, signal)
    },
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => last.nextBefore,
    refetchOnWindowFocus: false,
  })
}

export function useActivityStats(filters: ActivityFilters) {
  return useQuery({
    queryKey: queryKeys.activity({
      range: filters.range,
      agent: filters.agent ?? null,
      item: filters.item ?? null,
      result: filters.result ?? null,
      view: "stats",
    }),
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({ range: filters.range })
      if (filters.agent) params.set("keyId", filters.agent)
      if (filters.item) params.set("item", filters.item)
      if (filters.result) {
        params.set("ok", filters.result === "succeeded" ? "true" : "false")
      }
      return api.get<ActivityStats>(`/api/activity/stats?${params.toString()}`, signal)
    },
    refetchOnWindowFocus: false,
  })
}

export function useAgents() {
  return useQuery({
    queryKey: queryKeys.agents(),
    queryFn: ({ signal }) => api.get<{ keys: AgentKey[] }>("/api/keys", signal),
    staleTime: 60_000,
  })
}

export function useTools() {
  return useQuery({
    queryKey: queryKeys.tools,
    queryFn: ({ signal }) => api.get<{ tools: ToolInfo[] }>("/api/tools", signal),
    staleTime: 5 * 60_000,
  })
}

export function useAccessCatalog() {
  return useQuery({
    queryKey: ["access", "catalog"],
    queryFn: ({ signal }) => api.get<AccessCatalog>("/api/access/catalog", signal),
    staleTime: 60_000,
  })
}

export function exportActivityCsv(filters: ActivityFilters) {
  const params = auditQueryString(filters)
  const url = `/api/audit/export.csv${params.toString() ? `?${params.toString()}` : ""}`
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = "activity.csv"
  anchor.rel = "noopener"
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
}
