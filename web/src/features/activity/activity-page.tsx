import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Download, Trash2 } from "lucide-react"
import {
  ActivityAreaChart,
  Button,
  Card,
  CardHeader,
  Chip,
  ConfirmDialog,
  DeviceRing,
  IconTile,
  PageHeader,
  SegmentedControl,
  Skeleton,
  SkeletonChart,
  toastError,
  toastSuccess,
} from "@/components"
import { api } from "@/lib/api"
import { useEventSubscription, type AuditEvent } from "@/lib/events"
import { countLabel, formatNumber, percentChange, changeDirection, relativeTime } from "@/lib/format"
import { toolLabel, toolTitleMap } from "@/lib/tool-labels"
import {
  exportActivityCsv,
  useAccessCatalog,
  useActivityEntries,
  useActivityStats,
  useAgents,
  useTools,
} from "./data"
import { ActivityFilterBar, useActivityFilters } from "./activity-filters"
import { ActivityList } from "./activity-list"
import {
  RANGE_LABELS,
  RANGE_OPTIONS,
  auditSignature,
  type ActivityFilters,
  type AuditEntry,
} from "./types"

/** Ring and legend share the same chart token per segment index. */
const CHART_COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--chart-6)",
] as const

const CHART_DOT = [
  "bg-chart-1",
  "bg-chart-2",
  "bg-chart-3",
  "bg-chart-4",
  "bg-chart-5",
  "bg-chart-6",
] as const

/** Convert an SSE audit payload into the API entry shape. */
function toEntry(event: AuditEvent): AuditEntry | null {
  if (typeof event.at !== "number" || typeof event.tool !== "string") return null
  return {
    ...(typeof event.id === "string" ? { id: event.id } : {}),
    at: event.at,
    tool: event.tool,
    effect: event.effect === "write" ? "write" : "read",
    via: event.via === "cloud" ? "cloud" : "local",
    caller: typeof event.caller === "string" ? event.caller : "unknown",
    ...(typeof event.keyId === "string" ? { keyId: event.keyId } : {}),
    ...(typeof event.item === "string" ? { item: event.item } : {}),
    ok: event.ok === true,
    durationMs: typeof event.durationMs === "number" ? event.durationMs : 0,
    ...(typeof event.error === "string" ? { error: event.error } : {}),
  }
}

function matchesFilters(entry: AuditEntry, filters: ActivityFilters): boolean {
  if (filters.agent && entry.keyId !== filters.agent) return false
  if (filters.item) {
    const target = filters.item
    const item = entry.item ?? ""
    if (item !== target) {
      const grouped =
        (target === "android" && item.startsWith("android:")) ||
        (target === "home" && item.startsWith("home:")) ||
        (target === "ssh" && item.startsWith("ssh:"))
      if (!grouped) return false
    }
  }
  if (filters.result === "succeeded" && !entry.ok) return false
  if (filters.result === "failed" && entry.ok) return false
  return true
}

export function ActivityPage() {
  const queryClient = useQueryClient()
  const { filters, update, clear, hasFilters } = useActivityFilters()

  const entriesQuery = useActivityEntries(filters)
  const statsQuery = useActivityStats(filters)
  const agentsQuery = useAgents()
  const toolsQuery = useTools()
  const catalogQuery = useAccessCatalog()

  const [clearOpen, setClearOpen] = React.useState(false)
  const [live, setLive] = React.useState<AuditEntry[]>([])
  const [pending, setPending] = React.useState<AuditEntry[]>([])
  const [scrolled, setScrolled] = React.useState(false)

  const pageCount = entriesQuery.data?.pages.length ?? 0

  const queryEntries = React.useMemo(
    () => entriesQuery.data?.pages.flatMap((page) => page.entries) ?? [],
    [entriesQuery.data]
  )

  const entries = React.useMemo(() => {
    const seen = new Set(queryEntries.map(auditSignature))
    const fresh: AuditEntry[] = []
    for (const entry of [...pending, ...live]) {
      const signature = auditSignature(entry)
      if (seen.has(signature)) continue
      seen.add(signature)
      fresh.push(entry)
    }
    return [...fresh, ...queryEntries]
  }, [queryEntries, live, pending])

  // Reset the live buffer when the query changes shape (filters, clear).
  const filterKey = `${filters.range}|${filters.agent ?? ""}|${filters.item ?? ""}|${filters.result ?? ""}`
  React.useEffect(() => {
    setLive([])
    setPending([])
  }, [filterKey])

  React.useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 240)
    onScroll()
    window.addEventListener("scroll", onScroll, { passive: true })
    return () => window.removeEventListener("scroll", onScroll)
  }, [])

  useEventSubscription("audit", (event) => {
    const entry = toEntry(event)
    if (!entry || !matchesFilters(entry, filters)) return
    // Once older pages are loaded, inserting above them would shift what the
    // person is reading; buffer and offer a "new calls" chip instead.
    if (pageCount > 1 || scrolled) {
      setPending((previous) => [entry, ...previous].slice(0, 100))
    } else {
      setLive((previous) => [entry, ...previous].slice(0, 100))
    }
  })

  const clearMutation = useMutation({
    mutationFn: () => api.delete<{ ok: boolean }>("/api/audit"),
    onSuccess: () => {
      setLive([])
      setPending([])
      setClearOpen(false)
      void queryClient.invalidateQueries({ queryKey: ["activity"] })
      toastSuccess("Activity cleared.", "Every recorded call was removed. Agents and access are unchanged.")
    },
    onError: (error) => {
      toastError("Couldn't clear Activity.", error instanceof Error ? error.message : undefined)
    },
  })

  const stats = statsQuery.data
  const chartData = React.useMemo(
    () =>
      (stats?.buckets ?? []).map((bucket) => ({
        date: new Date(bucket.at),
        calls: bucket.calls,
        errors: bucket.errors,
      })),
    [stats?.buckets]
  )

  const comparison = stats && stats.range !== "all" ? percentChange(stats.total, stats.previousTotal) : null
  const direction = stats ? changeDirection(stats.total, stats.previousTotal) : "flat"
  const previousLabel =
    stats?.range === "24h"
      ? "the previous 24 hours"
      : stats?.range === "7d"
        ? "the previous 7 days"
        : "the previous 30 days"
  const largeChange = Boolean(
    stats &&
      stats.previousTotal > 0 &&
      Math.abs(stats.total - stats.previousTotal) / stats.previousTotal >= 10
  )
  const comparisonText =
    stats && stats.range !== "all"
      ? stats.previousTotal > 0
        ? largeChange
          ? ` · up from ${countLabel(stats.previousTotal, "call")} in ${previousLabel}`
          : ` · ${comparison} vs ${previousLabel}`
        : stats.total > 0
          ? ` · no calls in ${previousLabel}`
          : ""
      : ""
  const summary = stats
    ? `${countLabel(stats.total, "call")} · ${countLabel(stats.errors, "error")}${comparisonText}`
    : undefined

  const resultLabel =
    filters.result === "failed"
      ? "Failed"
      : filters.result === "succeeded"
        ? "Succeeded"
        : null

  const ringSegments = React.useMemo(() => {
    const items = stats?.byItem ?? []
    // Six distinct chart colours: five named devices plus one grouped Other.
    const top = items.slice(0, 5)
    const rest = items.slice(5).reduce((sum, item) => sum + item.calls, 0)
    return rest > 0 ? [...top, { id: "__other", name: `Other (${items.length - 5})`, calls: rest }] : top
  }, [stats?.byItem])

  const topTools = React.useMemo(() => {
    const titles = toolTitleMap(toolsQuery.data?.tools)
    return (stats?.byTool ?? []).slice(0, 5).map((entry) => ({
      ...entry,
      title: toolLabel(entry.tool, titles),
    }))
  }, [stats?.byTool, toolsQuery.data])

  function showNew() {
    setLive((previous) => [...pending, ...previous].slice(0, 100))
    setPending([])
    window.scrollTo({ top: 0, behavior: "smooth" })
  }

  return (
    <>
      <PageHeader
        title="Activity"
        subtitle="Every call your agents make through this gateway, live. Inputs and secrets are never recorded."
        actions={
          <>
            <Button
              variant="outline"
              disabled={Boolean(stats && stats.total === 0 && entries.length === 0)}
              onClick={() => exportActivityCsv(filters)}
            >
              <Download className="size-4" aria-hidden />
              Export CSV
            </Button>
            <Button
              variant="danger"
              disabled={Boolean(stats && stats.total === 0 && entries.length === 0)}
              onClick={() => setClearOpen(true)}
            >
              <Trash2 className="size-4" aria-hidden />
              Clear Activity…
            </Button>
          </>
        }
      />

      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <ActivityFilterBar
            filters={filters}
            update={update}
            clear={clear}
            hasFilters={hasFilters}
            agents={agentsQuery.data?.keys ?? []}
            catalog={catalogQuery.data?.items ?? []}
            seenItems={stats?.byItem ?? []}
          />
          <p className="text-caption text-ink-3" aria-live="polite">
            {entriesQuery.isFetching && !entriesQuery.isFetchingNextPage
              ? "Updating…"
              : `${formatNumber(entries.length)} ${entries.length === 1 ? "call" : "calls"} shown`}
          </p>
        </div>

        {statsQuery.isError ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warn/30 bg-warn-bg px-3.5 py-2.5 text-small text-warn-ink"
          >
            <span>The chart and device totals couldn't load. The list below still works.</span>
            <Button size="sm" variant="outline" onClick={() => void statsQuery.refetch()}>
              Try Again
            </Button>
          </div>
        ) : null}

        {filters.result ? (
          <p className="-mt-3 text-caption text-ink-3" aria-live="polite">
            The chart, device breakdown and totals now show {resultLabel?.toLowerCase()} calls
            only, like the list below.
          </p>
        ) : null}

        <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
          <Card className="flex flex-col lg:col-span-2">
            <CardHeader
              title={resultLabel ? `${resultLabel} calls over time` : "Calls over time"}
              subtitle={
                resultLabel
                  ? `${RANGE_LABELS[filters.range]} · ${resultLabel} only`
                  : RANGE_LABELS[filters.range]
              }
              actions={
                <SegmentedControl
                  aria-label="Time range"
                  size="sm"
                  options={RANGE_OPTIONS.map((option) => ({
                    value: option.value,
                    label: option.label,
                  }))}
                  value={filters.range}
                  onValueChange={(range) => update({ range })}
                />
              }
            />
            <div className="mt-4">
              {statsQuery.isPending ? (
                <SkeletonChart className="border-0 bg-transparent p-0" />
              ) : (
                <ActivityAreaChart
                  data={chartData}
                  summary={summary}
                  aspectRatio="1000 / 320"
                  valueSuffix={filters.range === "all" ? "" : filters.range === "24h" ? "/h" : ""}
                  ariaLabel={`Agent activity. ${summary ?? "No calls in this period."}`}
                />
              )}
            </div>
            {topTools.length > 0 ? (
              <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-line pt-3">
                <span className="text-caption font-semibold text-ink-2">Most used</span>
                {topTools.slice(0, 4).map((tool) => (
                  <Chip key={tool.tool} size="sm" className="gap-2">
                    <span className="max-w-48 truncate">{tool.title}</span>
                    <span className="num font-semibold text-ink-2">{formatNumber(tool.calls)}</span>
                  </Chip>
                ))}
              </div>
            ) : null}
          </Card>

          <Card className="flex flex-col">
            <CardHeader
              title={
                resultLabel ? `${resultLabel} calls by device` : "Calls by device"
              }
              subtitle={
                stats
                  ? `${formatNumber(stats.total)} total ${resultLabel ? `${resultLabel.toLowerCase()} ` : ""}in this period`
                  : "Loading activity…"
              }
            />
            {statsQuery.isPending ? (
              <Skeleton className="mx-auto mt-4 h-48 w-48 rounded-full" />
            ) : stats && stats.total > 0 ? (
              <>
                <div className="mt-2">
                  <DeviceRing
                    segments={ringSegments.map((segment, index) => ({
                      label: segment.name,
                      value: segment.calls,
                      color: CHART_COLORS[index % CHART_COLORS.length],
                    }))}
                    total={stats.total}
                    centerLabel="calls"
                    trendLabel={
                      stats.range !== "all" && stats.previousTotal > 0
                        ? largeChange
                          ? `${formatNumber(stats.previousTotal)} before`
                          : `${comparison} vs previous`
                        : undefined
                    }
                    trendDirection={direction}
                    size={180}
                    showLegend={false}
                    className="mx-auto"
                  />
                </div>
                <ul className="mt-3 space-y-1">
                  {ringSegments.map((segment, index) => {
                    const percent = stats.total > 0 ? Math.round((segment.calls / stats.total) * 100) : 0
                    return (
                      <li key={segment.id} className="flex min-w-0 items-center gap-2 text-small">
                        <span
                          aria-hidden
                          className={`size-2 flex-none rounded-full ${CHART_DOT[index % CHART_DOT.length]}`}
                        />
                        <span className="min-w-0 flex-1 truncate text-ink-2">{segment.name}</span>
                        <span className="num flex-none font-semibold text-ink">{percent}%</span>
                      </li>
                    )
                  })}
                </ul>
                <p className="mt-auto pt-3 text-caption text-ink-3">
                  Colors match the ring. Percentages are shares of every call in this period.
                </p>
              </>
            ) : (
              <p className="py-10 text-center text-sm text-ink-2">No calls in this period yet.</p>
            )}
          </Card>
        </div>

        <div className="space-y-3">
          <div className="flex flex-wrap items-end justify-between gap-2">
            <div>
              <h2 className="text-title leading-tight font-[650] tracking-tight">Calls</h2>
              <p className="mt-0.5 text-small text-ink-2">
                {hasFilters
                  ? "Filtered calls, newest first. Expand a row for details."
                  : "Newest first. Expand a row for details."}
              </p>
            </div>
            {entriesQuery.data?.pages.length && entriesQuery.data.pages[0]?.entries[0] ? (
              <p className="text-caption text-ink-3">
                Latest {relativeTime(entriesQuery.data.pages[0].entries[0].at)}
              </p>
            ) : null}
          </div>

          <ActivityList
            entries={entries}
            tools={toolsQuery.data?.tools ?? []}
            catalog={catalogQuery.data?.items ?? []}
            loading={entriesQuery.isPending}
            hasFilters={hasFilters}
            hasNextPage={Boolean(entriesQuery.hasNextPage)}
            fetchingNext={entriesQuery.isFetchingNextPage}
            onLoadMore={() => void entriesQuery.fetchNextPage()}
            onClearFilters={clear}
            newCount={pending.length}
            onShowNew={showNew}
            error={
              entriesQuery.isError
                ? entriesQuery.error instanceof Error
                  ? entriesQuery.error.message
                  : "Try again in a moment."
                : undefined
            }
            onRetry={() => void entriesQuery.refetch()}
          />
        </div>
      </div>

      <ConfirmDialog
        open={clearOpen}
        onOpenChange={setClearOpen}
        title="Clear Activity?"
        message="This removes every recorded call from this gateway. Agents, devices and access are not affected. This can't be undone."
        confirmLabel="Clear Activity"
        destructive
        loading={clearMutation.isPending}
        icon={<IconTile icon={Trash2} tone="danger" size="md" />}
        onConfirm={() => clearMutation.mutate()}
      />
    </>
  )
}
