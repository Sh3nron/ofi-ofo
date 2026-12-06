import * as React from "react"
import { useSearchParams } from "react-router"
import { ChevronDown, RotateCcw } from "lucide-react"
import { Chip, Input, Popover, PopoverAnchor, PopoverContent } from "@/components"
import { cn } from "@/lib/utils"
import type {
  AccessCatalog,
  ActivityFilters,
  AgentKey,
  ResultFilter,
} from "./types"
import { RANGE_LABELS, RANGE_OPTIONS, isActivityRange } from "./types"

function readFilters(params: URLSearchParams): ActivityFilters {
  const range = params.get("range")
  const result = params.get("result")
  return {
    range: isActivityRange(range) ? range : "24h",
    ...(params.get("agent") ? { agent: params.get("agent") as string } : {}),
    ...(params.get("item") ? { item: params.get("item") as string } : {}),
    ...(result === "succeeded" || result === "failed"
      ? { result: result as ResultFilter }
      : {}),
  }
}

/**
 * Filters live in the query string so a filtered view can be linked and the
 * browser Back button steps through filter changes.
 */
export function useActivityFilters() {
  const [params, setParams] = useSearchParams()
  const filters = readFilters(params)

  const update = React.useCallback(
    (patch: Partial<Record<"range" | "agent" | "item" | "result", string | undefined>>) => {
      const next = new URLSearchParams(params)
      for (const [key, value] of Object.entries(patch)) {
        if (!value) next.delete(key)
        else next.set(key, value)
      }
      setParams(next)
    },
    [params, setParams]
  )

  const clear = React.useCallback(() => {
    const next = new URLSearchParams(params)
    for (const key of ["agent", "item", "result"]) next.delete(key)
    setParams(next)
  }, [params, setParams])

  const hasFilters = Boolean(filters.agent || filters.item || filters.result)

  return { filters, update, clear, hasFilters }
}

interface FilterMenuProps {
  label: string
  valueLabel: string
  active: boolean
  children: React.ReactNode
  width?: "sm" | "md" | "lg"
}

const CloseMenuContext = React.createContext<() => void>(() => {})

function FilterMenu({ label, valueLabel, active, children, width = "md" }: FilterMenuProps) {
  const [open, setOpen] = React.useState(false)
  const triggerRef = React.useRef<HTMLButtonElement | null>(null)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor className="inline-flex">
        <Chip asChild appearance={active ? "selected" : "solid"}>
          <button
            ref={triggerRef}
            type="button"
            onClick={() => setOpen((value) => !value)}
            aria-haspopup="dialog"
            aria-expanded={open}
          >
            <span className={cn(active ? "" : "text-ink-2")}>{label}</span>
            <span className="sr-only"> filter </span>
            <span className="max-w-40 truncate font-semibold">{valueLabel}</span>
            <ChevronDown className="size-3.5 opacity-70" aria-hidden />
          </button>
        </Chip>
      </PopoverAnchor>
      <PopoverContent
        width={width}
        align="start"
        className="gap-1.5"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          triggerRef.current?.focus()
        }}
      >
        <div className="px-1 pb-1 text-caption font-semibold text-ink-2">{label}</div>
        <CloseMenuContext.Provider value={() => setOpen(false)}>{children}</CloseMenuContext.Provider>
      </PopoverContent>
    </Popover>
  )
}

interface OptionProps {
  selected: boolean
  onClick: () => void
  title: React.ReactNode
  detail?: React.ReactNode
}

function Option({ selected, onClick, title, detail }: OptionProps) {
  const closeMenu = React.useContext(CloseMenuContext)
  return (
    <button
      type="button"
      onClick={() => {
        onClick()
        closeMenu()
      }}
      aria-pressed={selected}
      className={cn(
        "flex w-full items-start gap-2 rounded-xl px-2.5 py-2 text-left text-small transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-brand",
        selected ? "bg-brand-soft text-ink" : "text-ink-2"
      )}
    >
      <span
        aria-hidden
        className={cn(
          "mt-1.5 size-2 flex-none rounded-full",
          selected ? "bg-brand" : "border border-line-2"
        )}
      />
      <span className="min-w-0 flex-1">
        <span className={cn("block truncate", selected ? "font-semibold text-ink" : "font-medium")}>
          {title}
        </span>
        {detail ? <span className="block truncate text-caption text-ink-3">{detail}</span> : null}
      </span>
    </button>
  )
}

export interface ActivityFilterBarProps {
  filters: ActivityFilters
  update: ReturnType<typeof useActivityFilters>["update"]
  clear: () => void
  hasFilters: boolean
  agents: readonly AgentKey[]
  catalog: AccessCatalog["items"]
  seenItems: readonly { id: string; name: string }[]
}

export function ActivityFilterBar({
  filters,
  update,
  clear,
  hasFilters,
  agents,
  catalog,
  seenItems,
}: ActivityFilterBarProps) {
  const [agentQuery, setAgentQuery] = React.useState("")
  const [itemQuery, setItemQuery] = React.useState("")

  const deviceOptions = React.useMemo(() => {
    const byId = new Map<string, string>()
    for (const item of catalog) byId.set(item.id, item.room ? `${item.name} · ${item.room}` : item.name)
    for (const seen of seenItems) if (!byId.has(seen.id)) byId.set(seen.id, seen.name)
    return [...byId.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [catalog, seenItems])

  const filteredAgents = agents.filter((agent) =>
    agent.name.toLowerCase().includes(agentQuery.trim().toLowerCase())
  )
  const filteredDevices = deviceOptions.filter((item) =>
    item.name.toLowerCase().includes(itemQuery.trim().toLowerCase())
  )

  const agentName = agents.find((agent) => agent.id === filters.agent)?.name
  const deviceName = deviceOptions.find((item) => item.id === filters.item)?.name
  const resultLabel =
    filters.result === "succeeded" ? "Succeeded" : filters.result === "failed" ? "Failed" : "All results"

  function chooseAgent(id: string | undefined) {
    update({ agent: id })
    setAgentQuery("")
  }

  function chooseItem(id: string | undefined) {
    update({ item: id })
    setItemQuery("")
  }

  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Activity filters">
      <FilterMenu
        label="Agent"
        valueLabel={agentName ?? "All agents"}
        active={Boolean(filters.agent)}
      >
        <Input
          size="sm"
          value={agentQuery}
          onChange={(event) => setAgentQuery(event.target.value)}
          placeholder="Search agents"
          aria-label="Search agents"
          className="mb-1"
        />
        <div className="flex max-h-64 flex-col overflow-y-auto">
          <Option
            selected={!filters.agent}
            onClick={() => chooseAgent(undefined)}
            title="All agents"
          />
          {filteredAgents.map((agent) => (
            <Option
              key={agent.id}
              selected={filters.agent === agent.id}
              onClick={() => chooseAgent(agent.id)}
              title={
                <span className="flex items-center gap-2">
                  {agent.name}
                  {agent.revokedAt ? (
                    <span className="text-caption font-normal text-ink-3">Revoked</span>
                  ) : null}
                </span>
              }
              detail={agent.role === "viewer" ? "Can view" : "Can control"}
            />
          ))}
          {filteredAgents.length === 0 ? (
            <p className="px-2.5 py-3 text-caption text-ink-2">No agents match that search.</p>
          ) : null}
        </div>
      </FilterMenu>

      <FilterMenu
        label="Device"
        valueLabel={deviceName ?? "All devices"}
        active={Boolean(filters.item)}
        width="lg"
      >
        <Input
          size="sm"
          value={itemQuery}
          onChange={(event) => setItemQuery(event.target.value)}
          placeholder="Search devices"
          aria-label="Search devices"
          className="mb-1"
        />
        <div className="flex max-h-64 flex-col overflow-y-auto">
          <Option
            selected={!filters.item}
            onClick={() => chooseItem(undefined)}
            title="All devices"
          />
          {filteredDevices.map((item) => (
            <Option
              key={item.id}
              selected={filters.item === item.id}
              onClick={() => chooseItem(item.id)}
              title={item.name}
              detail={item.id}
            />
          ))}
          {filteredDevices.length === 0 ? (
            <p className="px-2.5 py-3 text-caption text-ink-2">No devices match that search.</p>
          ) : null}
        </div>
      </FilterMenu>

      <FilterMenu label="Result" valueLabel={resultLabel} active={Boolean(filters.result)} width="sm">
        <div className="flex flex-col">
          {[
            { value: undefined, label: "All results" },
            { value: "succeeded" as const, label: "Succeeded" },
            { value: "failed" as const, label: "Failed" },
          ].map((option) => (
            <Option
              key={option.value ?? "all"}
              selected={filters.result === option.value}
              onClick={() => update({ result: option.value })}
              title={option.label}
            />
          ))}
        </div>
      </FilterMenu>

      <FilterMenu
        label="Time"
        valueLabel={RANGE_LABELS[filters.range]}
        active={filters.range !== "24h"}
        width="sm"
      >
        <div className="flex flex-col">
          {RANGE_OPTIONS.map((option) => (
            <Option
              key={option.value}
              selected={filters.range === option.value}
              onClick={() => update({ range: option.value })}
              title={RANGE_LABELS[option.value]}
            />
          ))}
        </div>
      </FilterMenu>

      {hasFilters ? (
        <button
          type="button"
          onClick={clear}
          className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1.5 text-caption font-semibold text-ink-2 transition-colors hover:bg-surface-2 hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
        >
          <RotateCcw className="size-3.5" aria-hidden />
          Clear filters
        </button>
      ) : null}
    </div>
  )
}
