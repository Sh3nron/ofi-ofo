import * as React from "react"
import { useQueryClient } from "@tanstack/react-query"
import { Search, Wrench } from "lucide-react"
import {
  Input,
  Skeleton,
  StatusPill,
  toastError,
  toastSuccess,
  toastUndo,
} from "@/components"
import { cn } from "@/lib/utils"
import { api } from "@/lib/api"
import { queryKeys } from "@/lib/query"
import { countLabel } from "@/lib/format"
import { useAgentKeys, useCatalog, useToolsList } from "./data"
import { agentCanUse, type AgentKey, type CatalogItem, type SettingsPatchResult, type ToolInfo } from "./types"
import { Note, PaneHeading, SectionCard, SwitchControl } from "./shared"

const TYPE_ORDER = [
  "Android",
  "Smart home",
  "Printer",
  "Files",
  "Photos",
  "Browser",
  "Desktop app",
  "Remote desktop",
  "Computer (SSH)",
  "Network",
  "Wake-on-LAN",
  "Gateway",
]

function fallbackType(tool: ToolInfo): string {
  const name = tool.name
  if (name.startsWith("ssh_")) return "Computer (SSH)"
  if (name.startsWith("adb_")) return "Android"
  if (name.startsWith("homeassistant_")) return "Smart home"
  if (name.startsWith("network_")) return name === "network_probe" ? "Network" : "Wake-on-LAN"
  if (name.startsWith("home_")) return "Smart home"
  if (
    name.startsWith("local_") ||
    name.startsWith("android_import") ||
    name.startsWith("photo_library") ||
    name.startsWith("nas_") ||
    name.startsWith("printer_")
  ) {
    return "Files"
  }
  if (name.startsWith("desktop_")) return "Remote desktop"
  if (name.startsWith("browser_")) return "Browser"
  return "Gateway"
}

function typeMap(catalog: readonly CatalogItem[]): Map<string, string> {
  const map = new Map<string, string>()
  // Integrations are the canonical home of shared tools; per-device items fill
  // in the home/SSH-only tools that never appear in an integration.
  const ordered = [...catalog].sort((a, b) => {
    const rank = (item: CatalogItem) => (item.source === "integration" ? 0 : item.source === "ssh" ? 1 : 2)
    return rank(a) - rank(b)
  })
  for (const item of ordered) {
    for (const tool of item.tools) {
      if (!map.has(tool.name)) map.set(tool.name, item.type)
    }
  }
  return map
}

interface Group {
  type: string
  tools: ToolInfo[]
}

function groupTools(tools: readonly ToolInfo[], catalog: readonly CatalogItem[]): Group[] {
  const mapped = typeMap(catalog)
  const groups = new Map<string, ToolInfo[]>()
  for (const tool of tools) {
    const type = mapped.get(tool.name) ?? fallbackType(tool)
    const list = groups.get(type) ?? []
    list.push(tool)
    groups.set(type, list)
  }
  const rank = (type: string) => {
    const index = TYPE_ORDER.indexOf(type)
    return index === -1 ? TYPE_ORDER.length : index
  }
  return [...groups.entries()]
    .map(([type, list]) => ({
      type,
      tools: [...list].sort((a, b) => a.title.localeCompare(b.title)),
    }))
    .sort((a, b) => rank(a.type) - rank(b.type) || a.type.localeCompare(b.type))
}

function affectedAgents(keys: readonly AgentKey[], tool: ToolInfo): AgentKey[] {
  return keys.filter((key) => agentCanUse(key, tool.name, tool.effect))
}

function agentNames(agents: readonly AgentKey[]): string {
  const names = agents.map((agent) => agent.name)
  if (names.length <= 1) return names.join("")
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`
}

function plainDescription(description: string): string {
  const normalized = description.replace(/\s+/g, " ").trim()
  const first = normalized.split(/(?<=[.!?])\s+/)[0] ?? normalized
  return first.length > 200 ? `${first.slice(0, 197)}…` : first
}

function ToolRow({
  tool,
  enabled,
  pending,
  agents,
  onToggle,
}: {
  tool: ToolInfo
  enabled: boolean
  pending: boolean
  agents: AgentKey[]
  onToggle: (next: boolean) => void
}) {
  return (
    <li className="flex items-start gap-4 py-3.5">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-small font-semibold text-ink">{tool.title}</span>
          <span className="mono text-caption text-ink-3">{tool.name}</span>
          <StatusPill tone="off" dot={false}>
            {tool.effect === "write" ? "Can change things" : "Read only"}
          </StatusPill>
        </div>
        <p className="mt-1 text-caption text-ink-2">{plainDescription(tool.description)}</p>
        <p className="mt-1 text-caption text-ink-3">
          {agents.length > 0
            ? `Used by ${countLabel(agents.length, "agent")}`
            : "No agent has access to this"}
        </p>
        {!enabled ? (
          <p className="mt-1 text-caption font-medium text-warn-ink">
            Off
            {agents.length > 0
              ? ` — ${agentNames(agents)} can no longer use this until it is turned back on.`
              : ". No agent had access to it."}
          </p>
        ) : null}
      </div>
      <div className="flex flex-none items-center gap-2 pt-0.5">
        <SwitchControl
          checked={enabled}
          disabled={pending}
          onCheckedChange={onToggle}
          label={`${tool.title} for every agent`}
        />
        <span className={cn("w-7 text-caption font-semibold", enabled ? "text-ok-ink" : "text-ink-2")}>
          {enabled ? "On" : "Off"}
        </span>
      </div>
    </li>
  )
}

export function ToolsPane() {
  const toolsQuery = useToolsList()
  const keysQuery = useAgentKeys()
  const catalogQuery = useCatalog()
  const queryClient = useQueryClient()
  const [overrides, setOverrides] = React.useState<Record<string, boolean>>({})
  const [pending, setPending] = React.useState<Set<string>>(new Set())
  const [search, setSearch] = React.useState("")

  const keys = keysQuery.data?.keys ?? []
  const tools = React.useMemo(() => toolsQuery.data?.tools ?? [], [toolsQuery.data])
  const groups = React.useMemo(
    () => groupTools(tools, catalogQuery.data?.items ?? []),
    [tools, catalogQuery.data]
  )

  const filtered = React.useMemo(() => {
    const needle = search.trim().toLowerCase()
    if (!needle) return groups
    return groups
      .map((group) => ({
        type: group.type,
        tools: group.tools.filter((tool) =>
          [tool.name, tool.title, tool.description].some((value) =>
            value.toLowerCase().includes(needle)
          )
        ),
      }))
      .filter((group) => group.tools.length > 0)
  }, [groups, search])

  const enabledFor = (tool: ToolInfo) => overrides[tool.name] ?? tool.enabled

  async function setTool(tool: ToolInfo, next: boolean) {
    const agents = affectedAgents(keys, tool)
    setOverrides((previous) => ({ ...previous, [tool.name]: next }))
    setPending((previous) => new Set(previous).add(tool.name))
    try {
      await api.put<SettingsPatchResult>("/api/settings", { tools: { [tool.name]: next } })
      queryClient.setQueryData<{ tools: ToolInfo[] }>(queryKeys.tools, (previous) =>
        previous
          ? { tools: previous.tools.map((entry) => (entry.name === tool.name ? { ...entry, enabled: next } : entry)) }
          : previous
      )
      setOverrides((previous) => {
        const copy = { ...previous }
        delete copy[tool.name]
        return copy
      })
      void queryClient.invalidateQueries({ queryKey: ["overview"] })
      if (next) {
        toastSuccess(`“${tool.title}” is available again.`)
      } else {
        toastUndo(`“${tool.title}” is off for every agent.`, {
          description:
            agents.length > 0
              ? `Affected: ${agents.map((agent) => agent.name).join(", ")}.`
              : "No agent had access to it.",
          onUndo: () => void setTool(tool, true),
        })
      }
    } catch (error) {
      setOverrides((previous) => {
        const copy = { ...previous }
        delete copy[tool.name]
        return copy
      })
      toastError(
        `Couldn't change “${tool.title}”.`,
        error instanceof Error ? error.message : "Try again in a moment."
      )
    } finally {
      setPending((previous) => {
        const copy = new Set(previous)
        copy.delete(tool.name)
        return copy
      })
    }
  }

  return (
    <div className="space-y-5">
      <PaneHeading
        title="Tools"
        description="The gateway-wide switches. Turning one off stops every agent; access per agent is set on each Agent."
      />

      <Note tone="info" title="Off is immediate">
        A tool that is off disappears for every agent, even ones that were granted it. Access you set
        per agent is unchanged and comes back when you turn the tool on again.
      </Note>

      <div className="relative max-w-md">
        <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
        <Input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search tools"
          aria-label="Search tools"
          className="pl-10"
          size="sm"
        />
      </div>

      {toolsQuery.isPending ? (
        <div className="space-y-3" aria-busy>
          {Array.from({ length: 3 }, (_, index) => (
            <Skeleton key={index} className="h-40 w-full rounded-2xl" />
          ))}
        </div>
      ) : toolsQuery.isError ? (
        <Note tone="danger" title="Couldn't load tools">
          {toolsQuery.error instanceof Error ? toolsQuery.error.message : "Try refreshing the page."}
        </Note>
      ) : filtered.length === 0 ? (
        <SectionCard title="No tools match that search" description="Try a different word, or clear the search.">
          <p className="text-small text-ink-2">
            <Wrench className="mr-1.5 inline size-4 align-[-3px]" aria-hidden />
            {search ? `Nothing matches “${search}”.` : "No tools are registered."}
          </p>
        </SectionCard>
      ) : (
        filtered.map((group) => (
          <SectionCard
            key={group.type}
            title={group.type}
            description={`${countLabel(group.tools.length, "tool")} in this group`}
          >
            <ul className="-mt-1 divide-y divide-line">
              {group.tools.map((tool) => (
                <ToolRow
                  key={tool.name}
                  tool={tool}
                  enabled={enabledFor(tool)}
                  pending={pending.has(tool.name)}
                  agents={affectedAgents(keys, tool)}
                  onToggle={(next) => void setTool(tool, next)}
                />
              ))}
            </ul>
          </SectionCard>
        ))
      )}
    </div>
  )
}
