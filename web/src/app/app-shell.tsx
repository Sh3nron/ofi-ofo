import * as React from "react"
import { Outlet, useLocation } from "react-router"
import { useEventStream } from "@/lib/events"
import { rememberRoute } from "@/lib/api"
import { AppChromeProvider } from "./chrome-context"
import { TopBar } from "./top-bar"

/**
 * Frame + top bar for every signed-in screen. Mounting useEventStream here
 * keeps one SSE connection open for invalidation while any screen is visible;
 * feature subscriptions share it.
 */
export function AppShell() {
  const location = useLocation()
  useEventStream()

  React.useEffect(() => {
    rememberRoute(`${location.pathname}${location.search}`)
  }, [location.pathname, location.search])

  return (
    <div className="app-frame">
      <div className="app-shell">
        <AppChromeProvider>
          <TopBar />
          <main id="main" className="min-h-[560px] fade-in">
            <Outlet />
          </main>
        </AppChromeProvider>
      </div>
    </div>
  )
}
