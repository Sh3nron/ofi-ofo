import { useQuery } from "@tanstack/react-query"
import { api } from "@/lib/api"
import { queryKeys } from "@/lib/query"
import type {
  AccessCatalog,
  AgentKey,
  ConnectInfo,
  HomeInfo,
  OnboardingInfo,
  OverviewInfo,
  SessionEntry,
  SshInfo,
  ToolInfo,
  TunnelInfo,
} from "./types"

export function useOverview() {
  return useQuery({
    queryKey: queryKeys.overview,
    queryFn: ({ signal }) => api.get<OverviewInfo>("/api/overview", signal),
    refetchInterval: 60_000,
  })
}

export function useTunnelInfo() {
  return useQuery({
    queryKey: queryKeys.tunnel,
    queryFn: ({ signal }) => api.get<TunnelInfo>("/api/tunnel", signal),
    // The state is also pushed over SSE; polling keeps "starting" honest if
    // the event stream is reconnecting.
    refetchInterval: 5_000,
  })
}

export function useToolsList() {
  return useQuery({
    queryKey: queryKeys.tools,
    queryFn: ({ signal }) => api.get<{ tools: ToolInfo[] }>("/api/tools", signal),
    staleTime: 5 * 60_000,
  })
}

export function useAgentKeys() {
  return useQuery({
    queryKey: queryKeys.agents(),
    queryFn: ({ signal }) => api.get<{ keys: AgentKey[] }>("/api/keys", signal),
    staleTime: 60_000,
  })
}

export function useCatalog() {
  return useQuery({
    queryKey: ["settings", "catalog"],
    queryFn: ({ signal }) => api.get<AccessCatalog>("/api/access/catalog", signal),
    staleTime: 60_000,
  })
}

export function useSessions() {
  return useQuery({
    queryKey: ["settings", "sessions"],
    queryFn: ({ signal }) => api.get<SessionEntry[]>("/api/sessions", signal),
  })
}

export function useOnboarding() {
  return useQuery({
    queryKey: ["settings", "onboarding"],
    queryFn: ({ signal }) => api.get<OnboardingInfo>("/api/onboarding", signal),
    retry: false,
  })
}

export function useHomeConfig() {
  return useQuery({
    queryKey: ["settings", "home"],
    queryFn: ({ signal }) => api.get<HomeInfo>("/api/home", signal),
  })
}

export function useSshConfig() {
  return useQuery({
    queryKey: ["settings", "ssh"],
    queryFn: ({ signal }) => api.get<SshInfo>("/api/ssh", signal),
  })
}

export function useConnectInfo() {
  return useQuery({
    queryKey: ["settings", "connect"],
    queryFn: ({ signal }) => api.get<ConnectInfo>("/api/connect", signal),
    staleTime: 30_000,
  })
}

/** Build a human-friendly URL for a bind address + port. */
export function dashboardUrl(bind: string, port: number, lanMcpUrl?: string): string {
  const loopback = bind === "127.0.0.1" || bind === "localhost" || bind === "::1"
  if (loopback) return `http://127.0.0.1:${port}`
  const hostFrom = (value: string | undefined): string | null => {
    if (!value) return null
    try {
      const host = new URL(value).hostname
      return host === "127.0.0.1" || host === "localhost" || host === "::1" ? null : host
    } catch {
      return null
    }
  }
  const lanHost =
    hostFrom(lanMcpUrl) ??
    (window.location.hostname && !["127.0.0.1", "localhost", "::1"].includes(window.location.hostname)
      ? window.location.hostname
      : null)
  if (lanHost) return `http://${lanHost}:${port}`
  return `http://<this computer’s LAN address>:${port}`
}
