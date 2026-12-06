import { lazy, Suspense, type ComponentType } from "react"
import { Navigate, Route, Routes } from "react-router"
import { AppShell } from "./app-shell"
import {
  ActivityPlaceholder,
  AgentDetailPlaceholder,
  AgentsPlaceholder,
  DeviceDetailPlaceholder,
  DevicesPlaceholder,
  OverviewPlaceholder,
  RequestsPlaceholder,
  SettingsPlaceholder,
  SetupPlaceholder,
  SignInPlaceholder,
} from "./placeholders"
import { EmptyState } from "@/components/empty-state"
import { Card } from "@/components/card"
import { Compass } from "lucide-react"

// @vite-ignore keeps the development kit out of the production bundle; the
// route below is only registered when import.meta.env.DEV is true.
const DevKit = lazy(
  () =>
    // @ts-expect-error Vite resolves this dev-only source path at runtime
    import(/* @vite-ignore */ "/src/app/dev-kit.tsx") as Promise<{
      default: ComponentType
    }>
)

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
 * Every route is declared here. Feature agents replace their placeholder
 * element and nothing else — no shell or provider edits.
 */
export function AppRoutes() {
  return (
    <Routes>
      {/* Auth screens live outside the app shell. */}
      <Route path="/setup" element={<SetupPlaceholder />} />
      <Route path="/signin" element={<SignInPlaceholder />} />

      <Route element={<AppShell />}>
        <Route index element={<Navigate to="/overview" replace />} />
        <Route path="/overview" element={<OverviewPlaceholder />} />
        <Route path="/agents" element={<AgentsPlaceholder />} />
        <Route path="/agents/:id" element={<AgentDetailPlaceholder />} />
        <Route path="/devices" element={<DevicesPlaceholder />} />
        <Route path="/devices/:id" element={<DeviceDetailPlaceholder />} />
        <Route path="/requests" element={<RequestsPlaceholder />} />
        <Route path="/activity" element={<ActivityPlaceholder />} />
        <Route path="/settings/:pane?" element={<SettingsPlaceholder />} />
        <Route path="*" element={<NotFound />} />

        {/* ROUTES: features register below */}
        {/* Replace the placeholder elements above with the real screens, or
         * add a new <Route path="…" element={<FeaturePage />} /> here. Import
         * only from web/src/features/<your-feature>/. */}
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
