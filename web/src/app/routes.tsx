import { lazy, Suspense, type ComponentType } from "react"
import { Navigate, Route, Routes } from "react-router"
import { AppShell } from "./app-shell"
import { EmptyState } from "@/components/empty-state"
import { Card } from "@/components/card"
import { Compass } from "lucide-react"
import { SkeletonPage } from "@/components/skeletons"

// @vite-ignore keeps the development kit out of the production bundle; the
// route below is only registered when import.meta.env.DEV is true.
const DevKit = lazy(
  () =>
    // @ts-expect-error Vite resolves this dev-only source path at runtime
    import(/* @vite-ignore */ "/src/app/dev-kit.tsx") as Promise<{
      default: ComponentType
    }>
)

// Each feature owns web/src/features/<name>/index.tsx and exports its pages
// as named exports. This file is not edited by feature agents.
const page = <K extends string>(
  load: () => Promise<Record<K, ComponentType>>,
  name: K
) => lazy(() => load().then((module) => ({ default: module[name] })))

const loadAuth = () => import("@/features/auth")
const loadOverview = () => import("@/features/overview")
const loadAgents = () => import("@/features/agents")
const loadDevices = () => import("@/features/devices")
const loadActivity = () => import("@/features/activity")
const loadSettings = () => import("@/features/settings")

const SetupPage = page(loadAuth, "SetupPage")
const SignInPage = page(loadAuth, "SignInPage")
const OverviewPage = page(loadOverview, "OverviewPage")
const AgentsPage = page(loadAgents, "AgentsPage")
const AgentDetailPage = page(loadAgents, "AgentDetailPage")
const DevicesPage = page(loadDevices, "DevicesPage")
const DeviceDetailPage = page(loadDevices, "DeviceDetailPage")
const RequestsPage = page(loadDevices, "RequestsPage")
const ActivityPage = page(loadActivity, "ActivityPage")
const SettingsPage = page(loadSettings, "SettingsPage")

function PageFallback() {
  return <SkeletonPage />
}

function NotFound() {
  return (
    <Card padding="none">
      <EmptyState
        icon={Compass}
        title="That page doesn't exist"
        description="Check the address, or go back to Overview."
        action={
          <a
            href="/overview"
            className="inline-flex h-11 items-center rounded-full bg-brand px-5 text-sm font-semibold text-on-accent"
          >
            Go to Overview
          </a>
        }
      />
    </Card>
  )
}

/**
 * Every route is declared here and lazily loads its feature module.
 * Feature agents export pages from features/<name>/index.tsx instead of
 * editing this file.
 */
export function AppRoutes() {
  return (
    <Routes>
      {/* Auth screens live outside the app shell. */}
      <Route path="/setup" element={<Suspense fallback={null}><SetupPage /></Suspense>} />
      <Route path="/signin" element={<Suspense fallback={null}><SignInPage /></Suspense>} />

      <Route element={<AppShell />}>
        <Route index element={<Navigate to="/overview" replace />} />
        <Route path="/overview" element={<Suspense fallback={<PageFallback />}><OverviewPage /></Suspense>} />
        <Route path="/agents" element={<Suspense fallback={<PageFallback />}><AgentsPage /></Suspense>} />
        <Route path="/agents/:id" element={<Suspense fallback={<PageFallback />}><AgentDetailPage /></Suspense>} />
        <Route path="/devices" element={<Suspense fallback={<PageFallback />}><DevicesPage /></Suspense>} />
        <Route path="/devices/:id" element={<Suspense fallback={<PageFallback />}><DeviceDetailPage /></Suspense>} />
        <Route path="/requests" element={<Suspense fallback={<PageFallback />}><RequestsPage /></Suspense>} />
        <Route path="/activity" element={<Suspense fallback={<PageFallback />}><ActivityPage /></Suspense>} />
        <Route path="/settings/:pane?" element={<Suspense fallback={<PageFallback />}><SettingsPage /></Suspense>} />
        <Route path="*" element={<NotFound />} />
      </Route>

      {import.meta.env.DEV ? (
        <Route
          path="/__kit"
          element={
            <Suspense fallback={<div className="p-10 text-ink-2">Loading kit…</div>}>
              <DevKit />
            </Suspense>
          }
        />
      ) : null}
    </Routes>
  )
}
