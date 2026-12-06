import * as React from "react"
import { Activity, ChevronDown } from "lucide-react"
import {
  ActivityAreaChart,
  Button,
  Card,
  CardHeader,
  Chip,
  EmptyState,
  SegmentedControl,
  Skeleton,
  type ActivityPoint,
} from "@/components"
import { cn } from "@/lib/utils"
import { countLabel } from "@/lib/format"
import { useActivityStats, type ActivityRange } from "./api"
import { NavButton } from "./nav-button"

const RANGES: Array<{ value: ActivityRange; label: string }> = [
  { value: "24h", label: "24H" },
  { value: "7d", label: "7D" },
  { value: "30d", label: "30D" },
  { value: "all", label: "All" },
]

const RANGE_PHRASE: Record<ActivityRange, string> = {
  "24h": "in the last 24 hours",
  "7d": "in the last 7 days",
  "30d": "in the last 30 days",
  all: "in total",
}

const RANGE_SUFFIX: Record<ActivityRange, string> = {
  "24h": "/h",
  "7d": "/6h",
  "30d": "/day",
  all: "",
}

export function AgentActivityCard({ className }: { className?: string }) {
  const [range, setRange] = React.useState<ActivityRange>("24h")
  const stats = useActivityStats(range)

  const points = React.useMemo<ActivityPoint[]>(
    () =>
      (stats.data?.buckets ?? []).map((bucket) => ({
        date: new Date(bucket.at),
        calls: bucket.calls,
        errors: bucket.errors,
      })),
    [stats.data]
  )

  const total = stats.data?.total ?? 0
  const errors = stats.data?.errors ?? 0
  const summary = `${countLabel(total, "call")} ${RANGE_PHRASE[range]} · ${countLabel(errors, "error")} (dashed)`

  return (
    <Card className={cn("flex flex-col", className)}>
      <CardHeader
        title="Agent activity"
        actions={
          <>
            <Chip>
              Calls
              <ChevronDown className="size-3.5 text-ink-2" aria-hidden />
            </Chip>
            <SegmentedControl
              aria-label="Time range"
              size="sm"
              value={range}
              onValueChange={setRange}
              options={RANGES}
            />
          </>
        }
      />

      {stats.isPending ? (
        <Skeleton className="mt-5 h-64 w-full rounded-xl" />
      ) : null}

      {stats.isError ? (
        <div className="mt-6 flex flex-wrap items-center gap-3">
          <p className="text-sm text-ink-2">
            Couldn't load agent activity. Check the connection and try again.
          </p>
          <Button size="sm" onClick={() => void stats.refetch()}>
            Try Again
          </Button>
        </div>
      ) : null}

      {!stats.isPending && !stats.isError && total === 0 ? (
        <EmptyState
          compact
          className="flex-1 justify-center"
          icon={Activity}
          title="No calls yet"
          description="Connect an agent to see activity here."
          action={
            <NavButton to="/agents?new=1" variant="outline">
              Create an Agent
            </NavButton>
          }
        />
      ) : null}

      {!stats.isPending && !stats.isError && total > 0 ? (
        <ActivityAreaChart
          className="mt-3"
          data={points}
          summary={summary}
          valueSuffix={RANGE_SUFFIX[range]}
          ariaLabel={`Agent activity. ${summary}`}
        />
      ) : null}
    </Card>
  )
}
