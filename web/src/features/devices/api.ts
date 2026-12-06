import { useMemo, useState } from "react"
import { useQueries, useQuery } from "@tanstack/react-query"
import { api } from "@/lib/api"
import { queryClient, queryKeys } from "@/lib/query"
import { useEventSubscription } from "@/lib/events"
import type {
  ActivityStats,
  AdbScanDevice,
  AuditEntry,
  DesktopDevice,
  DevicesConfigResponse,
  DeviceSummaryRow,
  HomeResponse,
  KeyAccessView,
  PublicAgentKey,
  SshResponse,
  WorkspaceRequestView,
  WorkspaceRequestsResponse,
} from "./types"

/**
 * Query keys all sit under `devices`, `agents`, `activity` or `requests` so the
 * shell's SSE invalidation reaches them without touching lib code.
 */
export const deviceKeys = {
  summary: ["devices", "summary"] as const,
  config: ["devices", "config"] as const,
  packages: (id: string) => ["devices", "packages", id] as const,
  home: ["devices", "home"] as const,
  ssh: ["devices", "ssh"] as const,
  desktop: ["devices", "desktop"] as const,
  scan: ["devices", "scan"] as const,
  keys: ["agents", "keys"] as const,
  keyAccess: (id: string) => ["agents", "access", id] as const,
  activity: (item: string) => ["activity", "device", item] as const,
  // Kept under `devices` so the audit event does not refetch every card's
  // 24-hour shape on every call; status/device mutations still refresh it.
  stats: (item: string) => ["devices", "stats", item] as const,
}

/* ── Devices ───────────────────────────────────────────────────────── */

export function useDeviceSummary() {
  return useQuery({
    queryKey: deviceKeys.summary,
    queryFn: ({ signal }) =>
      api.get<{ devices: DeviceSummaryRow[] }>("/api/devices/summary", signal),
    staleTime: 10_000,
  })
}

export function useDevicesConfig(enabled = true) {
  return useQuery({
    queryKey: deviceKeys.config,
    queryFn: ({ signal }) =>
      api.get<DevicesConfigResponse>("/api/devices", signal),
    enabled,
  })
}

export function useDevicePackages(deviceId: string, enabled = true) {
  return useQuery({
    queryKey: deviceKeys.packages(deviceId),
    queryFn: ({ signal }) =>
      api.get<{
        packages: Array<{ package: string; label?: string }>
        total: number
        truncated: boolean
      }>(
        `/api/devices/adb/${encodeURIComponent(deviceId)}/packages`,
        signal
      ),
    enabled,
    retry: false,
    staleTime: 60_000,
  })
}

export function useAdbScan(enabled: boolean) {
  return useQuery({
    queryKey: deviceKeys.scan,
    queryFn: ({ signal }) =>
      api.get<{ devices: AdbScanDevice[] }>("/api/devices/adb/scan", signal),
    enabled,
    retry: false,
    staleTime: 10_000,
  })
}

/* ── Home, SSH, desktop ────────────────────────────────────────────── */

export function useHomeConfig(enabled = true) {
  return useQuery({
    queryKey: deviceKeys.home,
    queryFn: ({ signal }) => api.get<HomeResponse>("/api/home", signal),
    enabled,
  })
}

export function useSshConfig(enabled = true) {
  return useQuery({
    queryKey: deviceKeys.ssh,
    queryFn: ({ signal }) => api.get<SshResponse>("/api/ssh", signal),
    enabled,
  })
}

export function useDesktopDevices(enabled = true) {
  return useQuery({
    queryKey: deviceKeys.desktop,
    queryFn: ({ signal }) =>
      api.get<{ devices: DesktopDevice[] }>("/api/desktop/devices", signal),
    enabled,
  })
}

/* ── Agents and their access ───────────────────────────────────────── */

export function useAgentKeys() {
  return useQuery({
    queryKey: deviceKeys.keys,
    queryFn: ({ signal }) =>
      api.get<{ keys: PublicAgentKey[] }>("/api/keys", signal),
  })
}

export function useKeyAccess(keyId: string, enabled = true) {
  return useQuery({
    queryKey: deviceKeys.keyAccess(keyId),
    queryFn: ({ signal }) =>
      api.get<KeyAccessView>(
        `/api/keys/${encodeURIComponent(keyId)}/access`,
        signal
      ),
    enabled,
  })
}

/* ── Activity ──────────────────────────────────────────────────────── */

/** Newest-first recent calls for one or more catalog items. */
export function useDeviceActivity(itemIds: readonly string[], limit = 8) {
  const queries = useQueries({
    queries: itemIds.map((item) => ({
      queryKey: deviceKeys.activity(item),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.get<{ entries: AuditEntry[]; nextBefore?: number }>(
          `/api/audit?item=${encodeURIComponent(item)}&limit=${limit}`,
          signal
        ),
      staleTime: 15_000,
    })),
  })

  const entries = useMemo(() => {
    const seen = new Set<string>()
    const merged: AuditEntry[] = []
    for (const query of queries) {
      for (const entry of query.data?.entries ?? []) {
        const key =
          entry.id ??
          `${entry.at}:${entry.tool}:${entry.keyId ?? entry.caller}:${entry.ok}`
        if (seen.has(key)) continue
        seen.add(key)
        merged.push(entry)
      }
    }
    return merged.sort((a, b) => b.at - a.at).slice(0, limit)
  }, [queries, limit])

  return {
    entries,
    loading: queries.some((query) => query.isLoading),
  }
}

/** 24 hourly call counts for a device, summed across its catalog items. */
export function useDeviceSeries(itemIds: readonly string[]) {
  const queries = useQueries({
    queries: itemIds.map((item) => ({
      queryKey: deviceKeys.stats(item),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.get<ActivityStats>(
          `/api/activity/stats?range=24h&item=${encodeURIComponent(item)}`,
          signal
        ),
      staleTime: 60_000,
    })),
  })

  const data = useMemo(() => {
    const totals = new Array<number>(24).fill(0)
    let any = false
    for (const query of queries) {
      const buckets = query.data?.buckets
      if (!buckets) continue
      any = true
      buckets.forEach((bucket, index) => {
        if (index < totals.length) {
          totals[index] = (totals[index] ?? 0) + bucket.calls
        }
      })
    }
    return { data: any ? totals : new Array<number>(24).fill(0), any }
  }, [queries])

  return {
    data: data.data,
    loading: queries.some((query) => query.isLoading),
  }
}

/* ── Workspace requests ────────────────────────────────────────────── */

/**
 * Pending workspace requests for the bell and the Requests page. The SSE
 * `requests` event carries the full list, so the cache updates instantly and
 * the event's own query invalidation keeps a failed write recoverable.
 */
export function useWorkspaceRequests(enabled = true) {
  const query = useQuery({
    queryKey: queryKeys.requests,
    queryFn: ({ signal }) =>
      api.get<WorkspaceRequestsResponse>("/api/workspace/requests", signal),
    enabled,
    retry: false,
    staleTime: 10_000,
  })

  useEventSubscription("requests", (payload) => {
    const requests = Array.isArray(payload.requests)
      ? (payload.requests as WorkspaceRequestView[])
      : []
    queryClient.setQueryData<WorkspaceRequestsResponse>(queryKeys.requests, {
      requests,
    })
  })

  return query
}

/* ── Live device status ────────────────────────────────────────────── */

export interface LiveStatus {
  online: boolean
  detail?: string
}

/**
 * Latest `status` event keyed by ADB device id. The event also invalidates the
 * summary query, but keeping the last payload avoids a visible delay.
 */
export function useLiveDeviceStatus() {
  const [statuses, setStatuses] = useState<Record<string, LiveStatus>>({})
  useEventSubscription("status", (payload) => {
    const devices = Array.isArray(payload) ? payload : payload.devices
    if (!Array.isArray(devices)) return
    setStatuses((current) => {
      const next = { ...current }
      for (const device of devices) {
        if (!device || typeof device.id !== "string") continue
        next[device.id] = {
          online: Boolean(device.online),
          ...(typeof device.detail === "string" ? { detail: device.detail } : {}),
        }
      }
      return next
    })
  })
  return statuses
}
