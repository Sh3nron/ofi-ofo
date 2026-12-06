import { QueryClient } from "@tanstack/react-query"
import { ApiError } from "./api"

/**
 * Sensible defaults for a live dashboard:
 * - short stale window so SSE invalidation, not polling, drives freshness
 * - one retry, but never for auth or missing items
 * - mutations never retry (they are not idempotent)
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 20_000,
      gcTime: 5 * 60_000,
      retry(failureCount, error) {
        if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
          return false
        }
        return failureCount < 1
      },
      refetchOnWindowFocus: true,
    },
    mutations: {
      retry: false,
    },
  },
})

export const queryKeys = {
  setup: ["setup"] as const,
  session: ["session"] as const,
  overview: ["overview"] as const,
  agents: (filter?: string) => ["agents", filter ?? "all"] as const,
  agent: (id: string) => ["agents", "detail", id] as const,
  devices: (filter?: string) => ["devices", filter ?? "all"] as const,
  device: (id: string) => ["devices", "detail", id] as const,
  activity: (filters?: Record<string, unknown>) =>
    ["activity", filters ?? {}] as const,
  requests: ["requests"] as const,
  settings: ["settings"] as const,
  tools: ["tools"] as const,
  tunnel: ["tunnel"] as const,
}
