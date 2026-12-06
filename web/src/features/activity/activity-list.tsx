import * as React from "react"
import { createPortal } from "react-dom"
import {
  AlertTriangle,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  ListFilter,
} from "lucide-react"
import { Link } from "react-router"
import {
  Button,
  EmptyState,
  IconTile,
  ListGroup,
  ListRow,
  SkeletonList,
  StatusPill,
} from "@/components"
import { formatDateTime, formatDuration, formatNumber, relativeTime } from "@/lib/format"
import { itemLabel } from "./types"
import type { AccessCatalog, AuditEntry, ToolInfo } from "./types"

interface ActivityListProps {
  entries: AuditEntry[]
  tools: readonly ToolInfo[]
  catalog: AccessCatalog["items"]
  loading: boolean
  hasFilters: boolean
  hasNextPage: boolean
  fetchingNext: boolean
  onLoadMore: () => void
  onClearFilters: () => void
  newCount: number
  onShowNew: () => void
  error?: string
  onRetry: () => void
}

function toolTitle(tool: string, tools: readonly ToolInfo[]): string {
  return tools.find((entry) => entry.name === tool)?.title ?? tool.replaceAll("_", " ")
}

function DetailItem({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-caption font-medium text-ink-3">{label}</dt>
      <dd className="mt-0.5 truncate text-small text-ink">{children}</dd>
    </div>
  )
}

export function ActivityList({
  entries,
  tools,
  catalog,
  loading,
  hasFilters,
  hasNextPage,
  fetchingNext,
  onLoadMore,
  onClearFilters,
  newCount,
  onShowNew,
  error,
  onRetry,
}: ActivityListProps) {
  const [expanded, setExpanded] = React.useState<Set<string>>(new Set())
  const sentinel = React.useRef<HTMLDivElement | null>(null)

  React.useEffect(() => {
    const node = sentinel.current
    if (!node || !hasNextPage) return
    const observer = new IntersectionObserver(
      (records) => {
        if (records.some((record) => record.isIntersecting) && !fetchingNext) {
          onLoadMore()
        }
      },
      { rootMargin: "240px 0px" }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasNextPage, fetchingNext, onLoadMore])

  if (loading) {
    return <SkeletonList rows={8} />
  }

  if (error) {
    return (
      <EmptyState
        icon={AlertTriangle}
        title="Couldn't load Activity"
        description={error}
        action={
          <Button variant="outline" onClick={onRetry}>
            Try Again
          </Button>
        }
      />
    )
  }

  if (entries.length === 0) {
    return hasFilters ? (
      <EmptyState
        icon={ListFilter}
        title="No calls match these filters"
        description="Try a wider time range, another agent, or all devices."
        action={
          <Button variant="outline" onClick={onClearFilters}>
            Clear Filters
          </Button>
        }
      />
    ) : (
      <EmptyState
        icon={ListFilter}
        title="No calls yet"
        description="Calls appear here live as agents use your devices. Create an agent and connect it to see activity."
        action={
          <Button variant="primary" asChild>
            <Link to="/agents">View Agents</Link>
          </Button>
        }
      />
    )
  }

  return (
    <div className="space-y-3">
      {newCount > 0
        ? createPortal(
            <div className="pointer-events-none fixed inset-x-0 top-24 z-40 flex justify-center">
              <button
                type="button"
                onClick={onShowNew}
                aria-live="polite"
                className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-accent-line bg-glass-strong px-4 py-2 text-small font-semibold text-ink shadow-popover backdrop-blur-xl transition-colors hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
              >
                <ArrowUp className="size-4" aria-hidden />
                {formatNumber(newCount)} new {newCount === 1 ? "call" : "calls"}
              </button>
            </div>,
            document.body
          )
        : null}

      <ListGroup label="Calls, newest first">
        {entries.map((entry) => {
          const signature = `${entry.at}|${entry.tool}|${entry.caller}|${entry.durationMs}|${entry.item ?? ""}`
          const isOpen = expanded.has(signature)
          const title = toolTitle(entry.tool, tools)
          const device = itemLabel(entry.item, catalog)
          return (
            <div key={signature} className="border-t border-line first:border-t-0">
              <ListRow
                className="border-t-0"
                onClick={() =>
                  setExpanded((previous) => {
                    const next = new Set(previous)
                    if (next.has(signature)) next.delete(signature)
                    else next.add(signature)
                    return next
                  })
                }
                chevron={false}
                aria-label={`${isOpen ? "Hide" : "Show"} details for ${title} by ${entry.caller}`}
                leading={
                  <IconTile
                    icon={entry.ok ? Check : AlertTriangle}
                    tone={entry.ok ? "ok" : "danger"}
                    size="sm"
                  />
                }
                title={title}
                subtitle={
                  <>
                    <span className="font-medium text-ink-2">{entry.caller}</span>
                    <span aria-hidden className="px-1.5 text-ink-3">
                      ·
                    </span>
                    {device}
                  </>
                }
                trailing={
                  <>
                    {entry.durationMs > 0 ? (
                      <span className="hidden text-caption text-ink-3 sm:inline">
                        {formatDuration(entry.durationMs)}
                      </span>
                    ) : null}
                    <span className="num hidden text-caption text-ink-3 md:inline" title={formatDateTime(entry.at)}>
                      {relativeTime(entry.at)}
                    </span>
                    <StatusPill tone={entry.ok ? "ok" : "bad"}>
                      {entry.ok ? "Succeeded" : "Failed"}
                    </StatusPill>
                    <span className="grid size-5 place-items-center text-ink-3" aria-hidden>
                      {isOpen ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
                    </span>
                  </>
                }
              />
              {isOpen ? (
                <div className="border-t border-line bg-surface-inset/40 px-4 py-3.5 sm:px-5">
                  <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3 lg:grid-cols-4">
                    <DetailItem label="Time">{formatDateTime(entry.at)}</DetailItem>
                    <DetailItem label="Agent">{entry.caller}</DetailItem>
                    <DetailItem label="Tool">
                      <span className="mono">{entry.tool}</span>
                    </DetailItem>
                    <DetailItem label="Device">{device}</DetailItem>
                    <DetailItem label="Result">
                      {entry.ok ? "Succeeded" : "Failed"}
                    </DetailItem>
                    <DetailItem label="Duration">
                      {entry.durationMs > 0 ? `${formatNumber(entry.durationMs)} ms` : "Not recorded"}
                    </DetailItem>
                    <DetailItem label="Route">
                      {entry.via === "cloud" ? "Remote access" : "This network"}
                    </DetailItem>
                    <DetailItem label="Kind">
                      {entry.effect === "write" ? "Can change things" : "Read only"}
                    </DetailItem>
                  </dl>
                  {entry.error ? (
                    <p className="mt-3 rounded-xl border border-danger/30 bg-danger-bg px-3 py-2 text-caption text-danger-ink">
                      <span className="font-semibold">Error: </span>
                      {entry.error}
                    </p>
                  ) : null}
                  <p className="mt-3 text-caption text-ink-3">
                    Tool inputs and secrets are never recorded in Activity.
                  </p>
                </div>
              ) : null}
            </div>
          )
        })}
      </ListGroup>

      <div ref={sentinel} className="flex justify-center py-2">
        {hasNextPage ? (
          <Button variant="outline" onClick={onLoadMore} loading={fetchingNext}>
            Load More
          </Button>
        ) : (
          <p className="text-caption text-ink-3">
            {entries.length === 1 ? "That's the only call in this period." : "That's every call in this period."}
          </p>
        )}
      </div>
    </div>
  )
}
