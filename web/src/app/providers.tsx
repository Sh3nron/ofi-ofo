import type { ReactNode } from "react"
import { QueryClientProvider } from "@tanstack/react-query"
import { queryClient } from "@/lib/query"
import { AppToaster } from "@/components/toast"

/**
 * Query cache and the single toast viewport. The router is created in
 * app/routes.tsx (data router) and mounted by `AppRoutes`.
 */
export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      {children}
      <AppToaster />
    </QueryClientProvider>
  )
}
