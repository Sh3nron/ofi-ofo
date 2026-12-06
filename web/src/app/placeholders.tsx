import { useParams } from "react-router"
import {
  Activity,
  Bot,
  LayoutDashboard,
  MonitorSmartphone,
  Settings,
  ShieldCheck,
  Sparkles,
} from "lucide-react"
import { Brand } from "./top-bar"
import { Card } from "@/components/card"
import { EmptyState } from "@/components/empty-state"
import { PageHeader } from "@/components/page-header"
import { Button } from "@/components/button"
import { StatusPill } from "@/components/status-pill"

interface PlaceholderProps {
  title: string
  subtitle: string
  note?: string
  icon?: typeof Bot
}

function Placeholder({
  title,
  subtitle,
  note = "This screen is being built in Phase B.",
  icon = Sparkles,
}: PlaceholderProps) {
  return (
    <>
      <PageHeader title={title} subtitle={subtitle} />
      <Card padding="none">
        <EmptyState
          icon={icon}
          title="Foundation ready"
          description={
            <>
              {note} The shell, tokens and shared components are live; the
              feature agent will register this route here.
            </>
          }
          action={
            <Button variant="outline" disabled>
              Coming in Phase B
            </Button>
          }
        />
      </Card>
    </>
  )
}

export function SetupPlaceholder() {
  return (
    <div className="grid min-h-screen place-items-center px-6 py-10">
      <Card className="w-full max-w-[460px] p-8">
        <Brand />
        <div className="mt-5 flex items-center gap-2">
          <StatusPill tone="ok">Foundation ready</StatusPill>
        </div>
        <h1 className="mt-4 text-[26px] font-bold tracking-title text-ink">
          Set up your gateway
        </h1>
        <p className="mt-2 text-sm text-ink-2">
          The first-run account screen is built by the Auth agent in Phase B.
          API wiring is ready through <span className="mono">/api/setup</span>.
        </p>
        <div className="mt-6 flex items-center gap-2 text-caption text-ink-3">
          <ShieldCheck className="size-4" aria-hidden />
          This route is outside the app shell on purpose.
        </div>
      </Card>
    </div>
  )
}

export function SignInPlaceholder() {
  return (
    <div className="grid min-h-screen place-items-center px-6 py-10">
      <Card className="w-full max-w-[460px] p-8">
        <Brand />
        <h1 className="mt-5 text-[26px] font-bold tracking-title text-ink">
          Welcome back
        </h1>
        <p className="mt-2 text-sm text-ink-2">
          The sign-in screen is built by the Auth agent in Phase B. It will
          return you to the screen you were last on.
        </p>
        <div className="mt-6 flex items-center gap-2 text-caption text-ink-3">
          <ShieldCheck className="size-4" aria-hidden />
          POST /api/login sets the same-origin session cookie.
        </div>
      </Card>
    </div>
  )
}

export function OverviewPlaceholder() {
  return (
    <Placeholder
      title="Overview"
      subtitle="What your agents are doing right now."
      icon={LayoutDashboard}
      note="Overview and the Get set up card are built by the Auth/Overview agent."
    />
  )
}

export function AgentsPlaceholder() {
  return (
    <Placeholder
      title="Agents"
      subtitle="Apps and scripts that can use your devices. Each has its own key."
      icon={Bot}
      note="The agents list, New Agent sheet and access editor are built by the Agents agent."
    />
  )
}

export function AgentDetailPlaceholder() {
  const { id } = useParams<{ id: string }>()
  return (
    <Placeholder
      title="Agent"
      subtitle={`Agent detail for “${id ?? "unknown"}”`}
      icon={Bot}
      note="The agent detail page, access editor and key controls are built by the Agents agent."
    />
  )
}

export function DevicesPlaceholder() {
  return (
    <Placeholder
      title="Devices"
      subtitle="Everything your agents can reach on this network."
      icon={MonitorSmartphone}
      note="Devices, Add Device and the Requests flow are built by the Devices agent."
    />
  )
}

export function DeviceDetailPlaceholder() {
  const { id } = useParams<{ id: string }>()
  return (
    <Placeholder
      title="Device"
      subtitle={`Device detail for “${id ?? "unknown"}”`}
      icon={MonitorSmartphone}
      note="Device detail and the Agents with access list are built by the Devices agent."
    />
  )
}

export function RequestsPlaceholder() {
  return (
    <Placeholder
      title="Requests"
      subtitle="Workspace files your agents are waiting to use."
      icon={ShieldCheck}
      note="The Requests list and the bell popover are built by the Devices agent."
    />
  )
}

export function ActivityPlaceholder() {
  return (
    <Placeholder
      title="Activity"
      subtitle="Every call an agent made, with filters that apply immediately."
      icon={Activity}
      note="Activity filters, charts and CSV export are built by the Activity agent."
    />
  )
}

export function SettingsPlaceholder() {
  const { pane } = useParams<{ pane?: string }>()
  const label = pane ? pane.charAt(0).toUpperCase() + pane.slice(1) : "General"
  return (
    <Placeholder
      title={`Settings · ${label}`}
      subtitle="General, Remote access, Tools, Account and Advanced."
      icon={Settings}
      note="Settings panes and the Appearance control are built by the Activity/Settings agent."
    />
  )
}
