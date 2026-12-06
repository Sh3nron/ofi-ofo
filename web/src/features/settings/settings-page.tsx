import * as React from "react"
import { useNavigate, useParams } from "react-router"
import { Cog, FileJson, Globe2, UserRound, Wrench } from "lucide-react"
import { IconTile, ListGroup, ListRow, PageHeader } from "@/components"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import type { LucideIcon } from "lucide-react"
import { SETTINGS_PANES, PANE_STORAGE_KEY, isSettingsPane, type SettingsPane } from "./types"
import { GeneralPane } from "./general-pane"
import { RemoteAccessPane } from "./remote-access-pane"
import { ToolsPane } from "./tools-pane"
import { AccountPane } from "./account-pane"
import { AdvancedPane } from "./advanced-pane"

const PANE_ICON: Record<SettingsPane, LucideIcon> = {
  general: Cog,
  "remote-access": Globe2,
  tools: Wrench,
  account: UserRound,
  advanced: FileJson,
}

const PANE_TONE: Record<SettingsPane, "violet" | "cyan" | "pink" | "amber" | "neutral"> = {
  general: "violet",
  "remote-access": "cyan",
  tools: "amber",
  account: "pink",
  advanced: "neutral",
}

function readStoredPane(): SettingsPane {
  try {
    const stored = localStorage.getItem(PANE_STORAGE_KEY)
    return isSettingsPane(stored ?? undefined) ? (stored as SettingsPane) : "general"
  } catch {
    return "general"
  }
}

function PaneBody({ pane }: { pane: SettingsPane }) {
  switch (pane) {
    case "general":
      return <GeneralPane />
    case "remote-access":
      return <RemoteAccessPane />
    case "tools":
      return <ToolsPane />
    case "account":
      return <AccountPane />
    case "advanced":
      return <AdvancedPane />
  }
}

export function SettingsPage() {
  const params = useParams()
  const navigate = useNavigate()
  const rawPane = params.pane
  const [remembered] = React.useState<SettingsPane>(readStoredPane)
  const active: SettingsPane = isSettingsPane(rawPane) ? rawPane : remembered

  React.useEffect(() => {
    if (!isSettingsPane(rawPane)) {
      navigate(`/settings/${active}`, { replace: true })
    }
  }, [rawPane, active, navigate])

  React.useEffect(() => {
    try {
      localStorage.setItem(PANE_STORAGE_KEY, active)
    } catch {
      /* storage may be unavailable */
    }
  }, [active])

  return (
    <>
      <PageHeader
        title="Settings"
        subtitle="This gateway, your account, and the advanced configuration behind the Agents screen."
      />

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[236px_minmax(0,1fr)] lg:items-start">
        <nav aria-label="Settings" className="hidden lg:sticky lg:top-4 lg:block">
          <ListGroup label="Settings panes">
            {SETTINGS_PANES.map((pane) => {
              const Icon = PANE_ICON[pane.key]
              return (
                <ListRow
                  key={pane.key}
                  to={`/settings/${pane.key}`}
                  selected={active === pane.key}
                  chevron={false}
                  leading={<IconTile icon={Icon} tone={PANE_TONE[pane.key]} size="sm" />}
                  title={pane.label}
                />
              )
            })}
          </ListGroup>
        </nav>

        <div className="flex min-w-0 items-center gap-3 lg:hidden">
          <span className="flex-none text-caption font-semibold text-ink-2">Section</span>
          <Select value={active} onValueChange={(value) => navigate(`/settings/${value}`)}>
            <SelectTrigger
              aria-label="Settings section"
              className="h-10 w-full rounded-xl border-line-2 bg-surface-inset px-3.5 text-small"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="rounded-xl border-line-2 bg-popover text-ink">
              {SETTINGS_PANES.map((pane) => (
                <SelectItem key={pane.key} value={pane.key}>
                  {pane.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="min-w-0" key={active}>
          <PaneBody pane={active} />
        </div>
      </div>
    </>
  )
}
