import { lazy, Suspense, type ComponentType, type ReactNode } from "react"
import {
  createBrowserRouter,
  Navigate,
  Outlet,
  RouterProvider,
} from "react-router"
import { AppShell } from "./app-shell"
import { AuthGate } from "./auth-gate"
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

function lazyPage(node: ReactNode, fallback: ReactNode = <PageFallback />) {
  return <Suspense fallback={fallback}>{node}</Suspense>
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

/** AuthGate needs the router context, so it wraps the route tree here. */
function GateLayout() {
  return (
    <AuthGate>
      <Outlet />
    </AuthGate>
  )
}

/**
 * Data router (not declarative `<Routes>`): `useBlocker` in the agent access
 * editor needs it to guard browser Back/Forward. Every screen is still a lazy
 * route with the same auth gate and shell.
 */
const router = createBrowserRouter([
  {
    element: <GateLayout />,
    children: [
      { path: "/setup", element: lazyPage(<SetupPage />, null) },
      { path: "/signin", element: lazyPage(<SignInPage />, null) },
      {
        element: <AppShell />,
        children: [
          { index: true, element: <Navigate to="/overview" replace /> },
          { path: "/overview", element: lazyPage(<OverviewPage />) },
          { path: "/agents", element: lazyPage(<AgentsPage />) },
          { path: "/agents/:id", element: lazyPage(<AgentDetailPage />) },
          { path: "/devices", element: lazyPage(<DevicesPage />) },
          { path: "/devices/:id", element: lazyPage(<DeviceDetailPage />) },
          { path: "/requests", element: lazyPage(<RequestsPage />) },
          { path: "/activity", element: lazyPage(<ActivityPage />) },
          { path: "/settings/:pane?", element: lazyPage(<SettingsPage />) },
          { path: "*", element: <NotFound /> },
        ],
      },
      ...(import.meta.env.DEV
        ? [
            {
              path: "/__kit",
              element: lazyPage(
                <DevKit />,
                <div className="p-10 text-ink-2">Loading kit…</div>
              ),
            },
          ]
        : []),
    ],
  },
])

export function AppRoutes() {
  return <RouterProvider router={router} />
}
