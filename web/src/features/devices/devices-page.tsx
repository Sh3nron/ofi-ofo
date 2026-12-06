import * as React from "react"
import { useSearchParams } from "react-router"
import { MonitorSmartphone, Plus } from "lucide-react"
import {
  Button,
  Card,
  EmptyState,
  PageHeader,
  SegmentedControl,
  SkeletonCard,
} from "@/components"
import { useDeviceSummary, useHomeConfig, useLiveDeviceStatus, useSshConfig } from "./api"
import { DeviceCard, deviceItemIds } from "./device-card"
import { needsAttention } from "./device-visuals"
import { AddDeviceSheet } from "./add-device-sheet"
import type { DeviceSummaryRow } from "./types"

type Filter = "all" | "online" | "attention"

function describeError(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : "The gateway could not list devices."
}

export function DevicesPage() {
  const [params, setParams] = useSearchParams()
  const summary = useDeviceSummary()
  const home = useHomeConfig()
  const ssh = useSshConfig()
  const live = useLiveDeviceStatus()
  const [filter, setFilter] = React.useState<Filter>("all")

  const addOpen = params.get("add") === "1"
  const setAddOpen = React.useCallback(
    (open: boolean) => {
      const next = new URLSearchParams(params)
      if (open) next.set("add", "1")
      else next.delete("add")
      setParams(next, { replace: true })
    },
    [params, setParams]
  )

  const rows = React.useMemo(
    () => summary.data?.devices ?? [],
    [summary.data]
  )
  const online = rows.filter((row) => row.status === "online").length
  const attention = rows.filter(needsAttention).length
  const filtered = React.useMemo(() => {
    if (filter === "online") return rows.filter((row) => row.status === "online")
    if (filter === "attention") return rows.filter(needsAttention)
    return rows
  }, [rows, filter])

  function liveFor(row: DeviceSummaryRow) {
    if (row.detailType !== "adb") return undefined
    // An unpaired phone has no serial to scan yet: keep "Not paired yet".
    if (row.statusText === "Not paired yet") return undefined
    return live[row.detailId]
  }

  return (
    <>
      <PageHeader
        title="Devices"
        subtitle="Everything your agents can reach on this network."
        actions={
          <>
            <SegmentedControl
              aria-label="Filter devices"
              options={[
                { value: "all", label: `All ${rows.length}` },
                { value: "online", label: `Online ${online}` },
                { value: "attention", label: `Needs attention ${attention}` },
              ]}
              value={filter}
              onValueChange={(value) => setFilter(value as Filter)}
              size="sm"
            />
            {rows.length === 0 ? null : (
              <Button variant="primary" onClick={() => setAddOpen(true)}>
                <Plus className="size-4" aria-hidden />
                Add Device
              </Button>
            )}
          </>
        }
      />

      {summary.isLoading ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3" aria-busy>
          {Array.from({ length: 6 }, (_, index) => (
            <SkeletonCard key={index} chart lines={2} />
          ))}
        </div>
      ) : summary.isError ? (
        <Card padding="none">
          <EmptyState
            icon={MonitorSmartphone}
            title="Couldn’t load devices"
            description={describeError(summary.error)}
            action={
              <Button variant="outline" onClick={() => void summary.refetch()}>
                Try Again
              </Button>
            }
          />
        </Card>
      ) : rows.length === 0 ? (
        <Card padding="none">
          <EmptyState
            icon={MonitorSmartphone}
            title="No devices yet"
            description="Add one to let agents use it."
            tone="violet"
            action={
              <Button variant="primary" onClick={() => setAddOpen(true)}>
                <Plus className="size-4" aria-hidden />
                Add Device
              </Button>
            }
          />
        </Card>
      ) : filtered.length === 0 ? (
        <Card padding="none">
          <EmptyState
            icon={MonitorSmartphone}
            compact
            tone={filter === "attention" ? "ok" : "neutral"}
            title={
              filter === "attention"
                ? "Nothing needs attention"
                : "No devices are online right now"
            }
            description={
              filter === "attention"
                ? "Every device is online."
                : "Check that the devices are powered on and on this network."
            }
            action={
              <Button variant="outline" onClick={() => setFilter("all")}>
                Show All Devices
              </Button>
            }
          />
        </Card>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3 fade-in">
          {filtered.map((row) => (
            <DeviceCard
              key={row.id}
              row={row}
              live={liveFor(row)}
              itemIds={deviceItemIds(row, home.data, ssh.data)}
            />
          ))}
        </div>
      )}

      <AddDeviceSheet open={addOpen} onOpenChange={setAddOpen} />
    </>
  )
}
