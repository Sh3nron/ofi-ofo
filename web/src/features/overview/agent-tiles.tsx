import { Link } from "react-router"
import { ArrowRight, Bot, KeyRound, TriangleAlert } from "lucide-react"
import {
  Button,
  Card,
  EmptyState,
  IconTile,
  Skeleton,
} from "@/components"
import { cn } from "@/lib/utils"
import { countLabel, formatNumber, relativeTime } from "@/lib/format"
import {
  useAgentKeys,
  useKeyAccesses,
  type AgentKey,
  type KeyAccess,
} from "./api"
import { TILE_TONES } from "./device-visual"
import { NavButton } from "./nav-button"

function byMostRecentUse(a: AgentKey, b: AgentKey): number {
  return (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || b.createdAt - a.createdAt
}

function accessSummary(
  key: AgentKey,
  access: KeyAccess | undefined,
  accessFailed: boolean
): string {
  const role = key.role === "operator" ? "Can control" : "Can view"
  if (access) {
    const devices = access.items.filter((item) => item.id !== "gateway").length
    return `${role} · ${
      devices === 0 ? "No devices" : countLabel(devices, "device")
    }`
  }
  if (accessFailed) {
    return `${role} · ${
      key.tools === "*" ? "All tools" : countLabel(key.tools.length, "tool")
    }`
  }
  return role
}

function SeeAllTile({ count }: { count: number }) {
  return (
    <Card padding="none" className="h-full">
      <Link
        to="/agents"
        className="flex h-full flex-col items-center justify-center gap-1 rounded-2xl p-4 text-center transition-colors hover:bg-surface-2/40"
      >
        <ArrowRight className="size-5 text-ink" aria-hidden />
        <span className="text-body font-[650] text-ink">See all agents</span>
        <span className="text-caption text-ink-2">
          {formatNumber(count)} active
        </span>
      </Link>
    </Card>
  )
}

export function AgentTiles({ className }: { className?: string }) {
  const keys = useAgentKeys()
  const active = (keys.data?.keys ?? [])
    .filter((key) => !key.revokedAt)
    .sort(byMostRecentUse)
  const top = active.slice(0, 4)
  const accesses = useKeyAccesses(top.map((key) => key.id))

  const grid = cn(
    "grid grid-cols-1 gap-5 min-[1100px]:grid-cols-5",
    className
  )

  if (keys.isPending) {
    return (
      <div className={grid} aria-busy aria-label="Loading agents">
        {Array.from({ length: 5 }, (_, index) => (
          <Skeleton key={index} className="h-24 w-full rounded-2xl" />
        ))}
      </div>
    )
  }

  if (keys.isError) {
    return (
      <div className={grid}>
        <Card className="min-[1100px]:col-span-4">
          <EmptyState
            compact
            icon={TriangleAlert}
            title="Couldn't load agents"
            description="Check the connection and try again."
            action={
              <Button variant="outline" onClick={() => void keys.refetch()}>
                Try Again
              </Button>
            }
          />
        </Card>
        <SeeAllTile count={0} />
      </div>
    )
  }

  if (active.length === 0) {
    return (
      <div className={grid}>
        <Card className="min-[1100px]:col-span-4">
          <EmptyState
            compact
            icon={Bot}
            title="No agents yet"
            description="Agents use a key to reach your devices."
            action={
              <NavButton to="/agents?new=1" variant="outline">
                New Agent
              </NavButton>
            }
          />
        </Card>
        <SeeAllTile count={0} />
      </div>
    )
  }

  return (
    <div className={grid}>
      {top.map((key, index) => {
        const access = accesses[index]
        const summary = accessSummary(
          key,
          access?.data,
          Boolean(access?.isError)
        )
        return (
          <Card key={key.id} padding="none" className="h-full">
            <Link
              to={`/agents/${encodeURIComponent(key.id)}`}
              className="flex h-full items-center gap-3.5 rounded-2xl p-4 transition-colors hover:bg-surface-2/40"
            >
              <IconTile
                icon={KeyRound}
                tone={TILE_TONES[index % TILE_TONES.length]}
              />
              <div className="min-w-0">
                <p className="truncate text-body font-[650] text-ink">
                  {key.name}
                </p>
                <p className="truncate text-caption text-ink-2">{summary}</p>
                <p className="mt-0.5 text-caption text-ink-3">
                  {key.lastUsedAt
                    ? `Used ${relativeTime(key.lastUsedAt)}`
                    : "Never used"}
                </p>
              </div>
            </Link>
          </Card>
        )
      })}
      <SeeAllTile count={active.length} />
    </div>
  )
}
