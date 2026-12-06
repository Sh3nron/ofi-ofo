import { Link } from "react-router"
import {
  ArrowRight,
  Clock,
  MonitorSmartphone,
  SlidersHorizontal,
} from "lucide-react"
import {
  Button,
  Card,
  CardHeader,
  Chip,
  EmptyState,
  IconTile,
  Skeleton,
  Sparkline,
  StatusPill,
} from "@/components"
import { cn } from "@/lib/utils"
import { formatNumber, pluralize } from "@/lib/format"
import { useDeviceSparklines, useDeviceSummary } from "./api"
import { NavButton } from "./nav-button"
import {
  TILE_TONES,
  deviceIcon,
  deviceSparkColor,
  deviceStatusTone,
} from "./device-visual"

const CHART_POINTS = 24

function DevicesSkeleton() {
  return (
    <div className="mt-5 grid flex-1 gap-4 sm:grid-cols-3">
      {Array.from({ length: 3 }, (_, index) => (
        <div
          key={index}
          className="rounded-xl border border-line bg-surface-2/50 p-4"
          aria-hidden
        >
          <div className="flex items-center gap-3">
            <Skeleton className="size-11 flex-none rounded-xl" />
            <div className="min-w-0 flex-1">
              <Skeleton className="h-3 w-16 rounded-full" />
              <Skeleton className="mt-2 h-4 w-28 rounded-full" />
            </div>
          </div>
          <Skeleton className="mt-4 h-7 w-24 rounded-full" />
          <Skeleton className="mt-3 h-5 w-20 rounded-full" />
          <Skeleton className="mt-4 h-16 w-full rounded-xl" />
        </div>
      ))}
    </div>
  )
}

export function DevicesCard({ className }: { className?: string }) {
  const summary = useDeviceSummary()
  const devices = summary.data?.devices ?? []
  const top = devices.slice(0, 3)
  const sparklines = useDeviceSparklines(
    top.map((device) => device.accessItemId)
  )

  return (
    <Card className={cn("flex flex-col", className)}>
      <CardHeader
        title="Devices"
        subtitle="Most used today"
        actions={
          <>
            <Chip asChild>
              <Link to="/devices">
                <SlidersHorizontal className="size-3.5" aria-hidden />
                All devices
              </Link>
            </Chip>
            <Chip asChild>
              <Link to="/devices">
                <Clock className="size-3.5" aria-hidden />
                Last 24 hours
              </Link>
            </Chip>
            <Chip appearance="ghost" asChild>
              <Link to="/devices">
                See all
                <ArrowRight className="size-3.5" aria-hidden />
              </Link>
            </Chip>
          </>
        }
      />

      {summary.isPending ? <DevicesSkeleton /> : null}

      {summary.isError ? (
        <div className="mt-6 flex flex-wrap items-center gap-3">
          <p className="text-sm text-ink-2">
            Couldn't load devices. Check the connection and try again.
          </p>
          <Button size="sm" onClick={() => void summary.refetch()}>
            Try Again
          </Button>
        </div>
      ) : null}

      {!summary.isPending && !summary.isError && devices.length === 0 ? (
        <EmptyState
          compact
          className="flex-1 justify-center"
          icon={MonitorSmartphone}
          title="No devices yet"
          description="Add a device so your agents have something to use."
          action={
            <NavButton to="/devices?add=1" variant="outline">
              Add a Device
            </NavButton>
          }
        />
      ) : null}

      {top.length > 0 ? (
        <div className="mt-5 grid flex-1 gap-4 sm:grid-cols-3">
          {top.map((device, index) => {
            const Icon = deviceIcon(device.kind)
            const spark = sparklines[index]
            const series =
              spark?.data?.buckets.map((bucket) => bucket.calls) ??
              Array.from({ length: CHART_POINTS }, () => 0)
            return (
              <Link
                key={device.id}
                to={`/devices/${encodeURIComponent(device.detailId)}`}
                className="group relative flex min-w-0 flex-col rounded-xl border border-line bg-surface-2/50 p-4 transition-colors hover:border-line-2 hover:bg-surface-2/80"
              >
                <ArrowRight
                  className="absolute top-4 right-4 size-4 text-ink-3 transition-colors group-hover:text-ink"
                  aria-hidden
                />
                <div className="flex min-w-0 items-center gap-3 pr-6">
                  <IconTile
                    icon={Icon}
                    tone={TILE_TONES[index % TILE_TONES.length]}
                  />
                  <div className="min-w-0">
                    <p className="truncate text-caption text-ink-2">
                      {device.type}
                    </p>
                    <p className="truncate text-body font-[650] text-ink">
                      {device.name}
                    </p>
                  </div>
                </div>

                <p className="text-number mt-3.5 leading-none font-[650] tracking-title text-ink">
                  {formatNumber(device.callsToday)}{" "}
                  <span className="text-small font-medium tracking-normal text-ink-2">
                    {pluralize(device.callsToday, "call")} today
                  </span>
                </p>

                <div className="mt-2">
                  <StatusPill tone={deviceStatusTone(device.status)} dot>
                    {device.statusText}
                  </StatusPill>
                </div>

                <div className="mt-auto pt-3">
                  {spark?.isPending ? (
                    <Skeleton className="h-16 w-full rounded-xl" />
                  ) : series.some((value) => value > 0) ? (
                    <Sparkline
                      data={series}
                      height={64}
                      color={deviceSparkColor(device.status)}
                      label={`Calls for ${device.name} over the last 24 hours`}
                    />
                  ) : (
                    <div className="grid h-16 place-items-center rounded-xl border border-dashed border-line text-caption text-ink-3">
                      No calls in the last 24 hours
                    </div>
                  )}
                </div>
              </Link>
            )
          })}
        </div>
      ) : null}
    </Card>
  )
}
