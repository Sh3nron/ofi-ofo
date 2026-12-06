import * as React from "react"
import { Navigate, useLocation } from "react-router"
import { WifiOff } from "lucide-react"
import { rememberRoute, consumeReturnRoute } from "@/lib/api"
import { useSetupInfo } from "@/lib/queries"
import { Button } from "@/components/button"
import { Brand } from "./top-bar"

/**
 * Boot gate: GET /api/setup decides Setup, Sign In, or the app. The last
 * dashboard route is remembered so sign-in returns people to where they were
 * (HIG: restore state). /__kit bypasses auth in development only.
 */
export function AuthGate({ children }: { children: React.ReactNode }) {
  const location = useLocation()
  const setup = useSetupInfo()
  const returnTarget = React.useRef<string | null>(null)

  const devKit =
    import.meta.env.DEV && location.pathname.startsWith("/__kit")
  if (devKit) return <>{children}</>

  if (setup.isPending) {
    return (
      <div className="grid min-h-screen place-items-center px-6">
        <div className="flex flex-col items-center gap-5">
          <Brand />
          <div className="flex items-center gap-2 text-sm text-ink-2" role="status">
            <span className="size-2 animate-pulse rounded-full bg-brand" aria-hidden />
            Opening your gateway…
          </div>
        </div>
      </div>
    )
  }

  if (setup.isError) {
    return (
      <div className="grid min-h-screen place-items-center px-6">
        <div className="w-full max-w-md rounded-3xl border border-line bg-card p-7 text-center">
          <div className="mx-auto grid size-12 place-items-center rounded-2xl bg-warn-bg text-warn-ink">
            <WifiOff className="size-6" aria-hidden />
          </div>
          <h1 className="mt-4 text-title font-[650] text-ink">
            Can't reach the gateway
          </h1>
          <p className="mt-2 text-sm text-ink-2">
            {setup.error instanceof Error
              ? setup.error.message
              : "Check that the gateway is running at this address, then try again."}
          </p>
          <Button
            variant="primary"
            className="mt-5"
            onClick={() => void setup.refetch()}
          >
            Try Again
          </Button>
        </div>
      </div>
    )
  }

  const { needsSetup, needsLogin } = setup.data
  const path = location.pathname
  const onSetup = path === "/setup"
  const onSignin = path === "/signin"
  const onAuthScreen = onSetup || onSignin

  if (needsSetup && !onSetup) {
    return <Navigate to="/setup" replace />
  }

  if (needsLogin && !onSignin) {
    if (!onAuthScreen) rememberRoute(`${path}${location.search}`)
    return <Navigate to="/signin" replace />
  }

  if (!needsSetup && !needsLogin && onAuthScreen) {
    if (returnTarget.current === null) {
      returnTarget.current = consumeReturnRoute()
    }
    return <Navigate to={returnTarget.current} replace />
  }

  return <>{children}</>
}
