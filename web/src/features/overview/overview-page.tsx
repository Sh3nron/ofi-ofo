import { useEventSubscription } from "@/lib/events"
import { queryClient } from "@/lib/query"
import { AgentActivityCard } from "./agent-activity-card"
import { AgentTiles } from "./agent-tiles"
import { ActivityByDeviceCard } from "./activity-by-device-card"
import { DevicesCard } from "./devices-card"
import { overviewKeys } from "./api"
import { SetupSlot } from "./setup-slot"

/**
 * The dashboard's landing screen: most-used devices, activity by device, the
 * onboarding / remote-access promo slot, agent activity and the agent row.
 *
 * The shared SSE hook refreshes the known prefixes; onboarding is not a shared
 * key, so this screen watches keys/status/audit and invalidates it itself.
 */
export function OverviewPage() {
  useEventSubscription("audit", () => {
    void queryClient.invalidateQueries({ queryKey: overviewKeys.onboarding })
    void queryClient.invalidateQueries({ queryKey: overviewKeys.devices })
  })
  useEventSubscription("keys", () => {
    void queryClient.invalidateQueries({ queryKey: overviewKeys.onboarding })
  })
  useEventSubscription("status", () => {
    void queryClient.invalidateQueries({ queryKey: overviewKeys.onboarding })
    void queryClient.invalidateQueries({ queryKey: overviewKeys.devices })
  })

  return (
    <>
      <div className="grid grid-cols-1 gap-5 min-[1100px]:grid-cols-12">
        <DevicesCard className="min-[1100px]:col-span-8" />
        <ActivityByDeviceCard className="min-[1100px]:col-span-4" />
        <SetupSlot className="min-[1100px]:col-span-3" />
        <AgentActivityCard className="min-[1100px]:col-span-9" />
      </div>
      <AgentTiles className="mt-5" />
    </>
  )
}
