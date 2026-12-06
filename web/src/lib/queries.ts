import { useQuery } from "@tanstack/react-query"
import { api, type SessionInfo, type SetupInfo } from "./api"
import { queryKeys } from "./query"

/** Boot information: first-run setup, sign-in needed, or authenticated. */
export function useSetupInfo() {
  return useQuery({
    queryKey: queryKeys.setup,
    queryFn: ({ signal }) => api.get<SetupInfo>("/api/setup", signal),
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
  })
}

/** Username/version for the account menu. Only call when signed in. */
export function useSessionInfo(enabled = true) {
  return useQuery({
    queryKey: queryKeys.session,
    queryFn: ({ signal }) => api.get<SessionInfo>("/api/session", signal),
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
  })
}

interface PendingRequestsResponse {
  requests: Array<{ requestId: string }>
}

/** Pending workspace requests for the bell badge. */
export function usePendingRequestsCount(enabled = true) {
  const query = useQuery({
    queryKey: queryKeys.requests,
    queryFn: ({ signal }) =>
      api.get<PendingRequestsResponse>("/api/workspace/requests", signal),
    enabled,
    staleTime: 10_000,
    // The workspace service is optional; a 404 or 503 just means no bell.
    retry: false,
  })
  return {
    ...query,
    count: query.data?.requests?.length ?? 0,
  }
}
