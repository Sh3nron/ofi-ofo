import { Link } from "react-router"
import { ArrowRight } from "lucide-react"
import { Card, IconTile, Sparkline, StatusPill } from "@/components"
import { Skeleton } from "@/components/skeletons"
import { formatNumber, pluralize } from "@/lib/format"
import { useDeviceSeries } from "./api"
import { deviceVisual, statusColor, statusTone } from "./device-visuals"
import type {
  DeviceStatusValue,
  DeviceSummaryRow,
  HomeResponse,
  SshResponse,
} from "./types"

/** Catalog items whose calls belong to this summary row. */
export function deviceItemIds(
  row: DeviceSummaryRow,
  home?: HomeResponse,
  ssh?: SshResponse
): string[] {
  switch (row.detailType) {
    case "adb": {
      const targets = (home?.config.targets ?? [])
        .filter(
          (target) => target.kind === "android" && target.deviceId === row.detailId
        )
        .map((target) => `home:${target.id}`)
      return [`android:${row.detailId}`, ...targets]
    }
    case "homeassistant":
      return ["homeassistant"]
    case "home_target":
      return [`home:${row.detailId}`]
    case "ssh": {
      const logins = (ssh?.config.logins ?? [])
        .filter((login) => login.serverId === row.detailId)
        .map((login) => `ssh:${login.id}`)
      return logins.length > 0 ? logins : row.accessItemId ? [row.accessItemId] : []
    }
    case "desktop": {
      const targets = (home?.config.targets ?? [])
        .filter(
          (target) =>
            target.kind === "remote_desktop" && target.deviceId === row.detailId
        )
        .map((target) => `home:${target.id}`)
      return targets.length > 0 ? targets : row.accessItemId ? [row.accessItemId] : []
    }
  }
}

/** Access items a key can hold for this row (the reverse “Agents with access”). */
export function deviceAccessItemIds(
  row: DeviceSummaryRow,
  home?: HomeResponse,
  ssh?: SshResponse
): string[] {
  switch (row.detailType) {
    case "adb": {
      const targets = (home?.config.targets ?? [])
        .filter(
          (target) => target.kind === "android" && target.deviceId === row.detailId
        )
        .map((target) => `home:${target.id}`)
      return ["android", ...targets]
    }
    case "homeassistant":
      return ["homeassistant"]
    case "home_target":
      return [`home:${row.detailId}`]
    case "ssh": {
      const logins = (ssh?.config.logins ?? [])
        .filter((login) => login.serverId === row.detailId)
        .map((login) => `ssh:${login.id}`)
      return logins.length > 0 ? logins : row.accessItemId ? [row.accessItemId] : []
    }
    case "desktop": {
      const targets = (home?.config.targets ?? [])
        .filter(
          (target) =>
            target.kind === "remote_desktop" && target.deviceId === row.detailId
        )
        .map((target) => `home:${target.id}`)
      return targets.length > 0 ? targets : row.accessItemId ? [row.accessItemId] : []
    }
  }
}

export interface DeviceCardProps {
  row: DeviceSummaryRow
  live?: { online: boolean; detail?: string }
  itemIds: string[]
}

export function DeviceCard({ row, live, itemIds }: DeviceCardProps) {
  const visual = deviceVisual(row.kind)
  const status: DeviceStatusValue = live
    ? live.online
      ? "online"
      : live.detail === "checking"
        ? "unknown"
        : "offline"
    : row.status
  const statusText = live
    ? live.online
      ? "Online"
      : live.detail === "checking"
        ? "Checking…"
        : "Offline"
    : row.statusText

  return (
    <Link
      to={`/devices/${encodeURIComponent(row.detailId)}`}
      className="group block rounded-2xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
    >
      <Card className="flex h-full min-h-60 flex-col transition-colors group-hover:border-line-2 group-hover:bg-surface-2/40">
        <div className="flex items-start gap-3">
          <IconTile icon={visual.icon} tone={visual.tone} size="md" />
          <div className="min-w-0 flex-1">
            <div className="text-caption text-ink-2">{row.type}</div>
            <div className="truncate text-headline font-[650] tracking-tight text-ink">
              {row.name}
            </div>
          </div>
          <ArrowRight
            className="mt-0.5 size-4 flex-none text-ink-3 transition-colors group-hover:text-ink"
            aria-hidden
          />
        </div>

        <div className="mt-4 flex items-baseline gap-2">
          <span className="num text-number font-bold tracking-tight text-ink">
            {formatNumber(row.callsToday)}
          </span>
          <span className="text-caption text-ink-2">{pluralize(row.callsToday, "call")} today</span>
        </div>

        <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <StatusPill tone={statusTone(status)}>{statusText}</StatusPill>
          <span className="text-caption text-ink-2">
            Used by {row.agentsWithAccess}{" "}
            {pluralize(row.agentsWithAccess, "agent")}
          </span>
        </div>

        <div className="mt-auto pt-3">
          <DeviceSparkline
            itemIds={itemIds}
            status={status}
            label={`Calls on ${row.name} over the last 24 hours`}
          />
        </div>
      </Card>
    </Link>
  )
}

export function DeviceSparkline({
  itemIds,
  status,
  label,
}: {
  itemIds: string[]
  status: DeviceStatusValue
  label: string
}) {
  const series = useDeviceSeries(itemIds)
  if (series.loading) {
    return <Skeleton className="h-14 w-full rounded-xl" />
  }
  if (!series.data.some((value) => value > 0)) {
    return (
      <div className="grid h-14 place-items-center rounded-xl border border-dashed border-line text-caption text-ink-3">
        No calls in the last 24 hours
      </div>
    )
  }
  return (
    <Sparkline
      data={series.data}
      height={56}
      color={statusColor(status)}
      label={label}
    />
  )
}
