import { Activity, ArrowRight } from "lucide-react"
import {
  Button,
  Card,
  Chip,
  DeviceRing,
  EmptyState,
  Skeleton,
} from "@/components"
import { cn } from "@/lib/utils"
import { changeDirection, countLabel, percentChange } from "@/lib/format"
import { useActivityStats } from "./api"
import { NavButton } from "./nav-button"

const MAX_SEGMENTS = 3

function RingSkeleton() {
  return (
    <div className="mt-4" aria-busy aria-label="Loading device activity">
      <Skeleton className="mx-auto size-56 rounded-full" />
      <div className="mt-5 grid grid-cols-2 gap-3">
        {Array.from({ length: 4 }, (_, index) => (
          <Skeleton key={index} className="h-6 w-full rounded-full" />
        ))}
      </div>
    </div>
  )
}

export function ActivityByDeviceCard({ className }: { className?: string }) {
  const stats = useActivityStats("24h")
  const items = (stats.data?.byItem ?? []).filter((item) => item.calls > 0)
  const deviceCount = items.filter(
    (item) =>
      item.id.startsWith("home:") ||
      item.id.startsWith("ssh:") ||
      item.id.startsWith("android")
  ).length
  const top = items.slice(0, MAX_SEGMENTS)
  const rest = items.slice(MAX_SEGMENTS)
  const restCalls = rest.reduce((sum, item) => sum + item.calls, 0)
  const segments = [
    ...top.map((item) => ({ label: item.name, value: item.calls })),
    ...(rest.length > 0
      ? [{ label: `Other (${rest.length})`, value: restCalls }]
      : []),
  ]
  const total = stats.data?.total ?? 0
  const previous = stats.data?.previousTotal ?? 0
  const hasData = total > 0 && segments.length > 0

  const trend =
    total > 0
      ? previous === 0
        ? { label: "First activity", direction: "up" as const }
        : {
            label: `${percentChange(total, previous)} vs yesterday`,
            direction: changeDirection(total, previous),
          }
      : null

  return (
    <Card className={cn("flex flex-col", className)}>
      <div className="flex items-start gap-3">
        <Chip
          appearance="solid"
          className="size-10 flex-none justify-center px-0 font-semibold"
        >
          <span className="sr-only">Devices with calls: </span>
          {deviceCount}
        </Chip>
        <div className="min-w-0 flex-1 text-center">
          <h2 className="text-title leading-tight font-[650] tracking-tight text-ink">
            Activity by device
          </h2>
          <p className="mt-0.5 text-small text-ink-2">Calls today</p>
        </div>
        <NavButton
          to="/activity"
          variant="ghost"
          size="icon"
          className="flex-none text-ink-2"
          aria-label="Open activity"
        >
          <ArrowRight className="size-4" aria-hidden />
        </NavButton>
      </div>

      {stats.isPending ? <RingSkeleton /> : null}

      {stats.isError ? (
        <div className="mt-6 flex flex-wrap items-center gap-3">
          <p className="text-sm text-ink-2">
            Couldn't load device activity. Check the connection and try again.
          </p>
          <Button size="sm" onClick={() => void stats.refetch()}>
            Try Again
          </Button>
        </div>
      ) : null}

      {!stats.isPending && !stats.isError && !hasData ? (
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

      {hasData ? (
        <div className="mt-2 flex flex-1 flex-col justify-center">
          <DeviceRing
            size={200}
            segments={segments}
            total={total}
            centerLabel="calls today"
            trendLabel={trend?.label}
            trendDirection={trend?.direction}
            ariaLabel={`Activity by device today: ${segments
              .map((segment) => `${segment.label}, ${countLabel(segment.value, "call")}`)
              .join("; ")}. ${countLabel(total, "call")} in total.`}
          />
        </div>
      ) : null}
    </Card>
  )
}
