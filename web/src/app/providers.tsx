import type { ReactNode } from "react"
import { QueryClientProvider } from "@tanstack/react-query"
import { BrowserRouter } from "react-router"
import { queryClient } from "@/lib/query"
import { AppToaster } from "@/components/toast"

/** Query cache, history router and the single toast viewport. */
export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        {children}
        <AppToaster />
      </BrowserRouter>
    </QueryClientProvider>
  )
}
