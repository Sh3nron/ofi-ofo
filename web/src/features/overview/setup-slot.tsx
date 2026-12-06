import * as React from "react"
import { Check, PartyPopper } from "lucide-react"
import { useMutation } from "@tanstack/react-query"
import {
  Button,
  Card,
  CopyField,
  Skeleton,
  StatusPill,
  type StatusTone,
} from "@/components"
import { queryClient } from "@/lib/query"
import { cn } from "@/lib/utils"
import { relativeTime } from "@/lib/format"
import { NavButton } from "./nav-button"
import {
  dismissOnboarding,
  overviewKeys,
  useAgentKeys,
  useConnectInfo,
  useOnboarding,
  useTunnelInfo,
} from "./api"

function PromoTag({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex w-fit items-center rounded-lg border border-ink px-2.5 py-0.5 text-caption font-bold tracking-wider text-ink uppercase">
      {children}
    </span>
  )
}

function SetupStepsSkeleton({ className }: { className?: string }) {
  return (
    <Card
      tone="promo"
      className={cn("flex h-full flex-col", className)}
      aria-busy
    >
      <PromoTag>Get set up</PromoTag>
      <Skeleton className="mt-4 h-6 w-52 rounded-full" />
      <Skeleton className="mt-2 h-3 w-44 rounded-full" />
      <div className="mt-5 space-y-2.5">
        {Array.from({ length: 3 }, (_, index) => (
          <Skeleton key={index} className="h-12 w-full rounded-xl" />
        ))}
      </div>
      <Skeleton className="mt-5 h-11 w-full rounded-full" />
    </Card>
  )
}

interface StepView {
  label: string
  done: boolean
  current: boolean
  number: number
}

/**
 * The promo slot: Get set up while there is a next step, a short "You're all
 * set" confirmation, then the Remote access card. Dismissible for good.
 */
export function SetupSlot({ className }: { className?: string }) {
  const onboarding = useOnboarding()
  const keys = useAgentKeys()
  const connect = useConnectInfo()
  const tunnel = useTunnelInfo()

  const data = onboarding.data
  const steps = data?.steps
  const allDone = Boolean(
    steps?.deviceAdded && steps.agentCreated && steps.agentConnected
  )

  const activeKeys = (keys.data?.keys ?? []).filter((key) => !key.revokedAt)
  const mostRecentKey = [...activeKeys].sort(
    (a, b) =>
      (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) ||
      b.createdAt - a.createdAt
  )[0]
  const lastCall = activeKeys.reduce(
    (latest, key) => Math.max(latest, key.lastUsedAt ?? 0),
    0
  )

  const [allSetVisible, setAllSetVisible] = React.useState(false)
  const allSetShown = React.useRef(false)
  const dismissed = data?.dismissed ?? false
  const hasData = Boolean(data)
  React.useEffect(() => {
    if (allSetShown.current) return
    if (!hasData || dismissed || !allDone || lastCall === 0) return
    if (Date.now() - lastCall >= 10 * 60_000) return
    allSetShown.current = true
    setAllSetVisible(true)
  }, [hasData, dismissed, allDone, lastCall])

  React.useEffect(() => {
    if (!allSetVisible) return
    const timer = window.setTimeout(() => setAllSetVisible(false), 5000)
    return () => window.clearTimeout(timer)
  }, [allSetVisible])

  const dismiss = useMutation({
    mutationFn: dismissOnboarding,
    onSuccess: (next) => {
      queryClient.setQueryData(overviewKeys.onboarding, next)
    },
  })

  if (onboarding.isPending) return <SetupStepsSkeleton className={className} />

  if (onboarding.isError || !data) {
    return (
      <Card tone="promo" className={cn("flex h-full flex-col", className)}>
        <PromoTag>Get set up</PromoTag>
        <h2 className="text-title mt-4 leading-tight font-[650] tracking-tight text-ink">
          Couldn't load setup progress
        </h2>
        <p className="mt-1.5 text-small text-ink-2">
          Check the connection and try again.
        </p>
        <Button
          variant="white"
          className="mt-5 w-full"
          onClick={() => void onboarding.refetch()}
        >
          Try Again
        </Button>
      </Card>
    )
  }

  if (data.dismissed || (allDone && !allSetVisible)) {
    return (
      <RemoteAccessCard
        className={className}
        connect={connect}
        tunnel={tunnel}
      />
    )
  }

  if (allDone) {
    return (
      <Card
        tone="promo"
        className={cn("flex h-full flex-col", className)}
      >
        <PromoTag>Get set up</PromoTag>
        <div className="mt-4 flex items-center gap-2.5 text-ok-ink">
          <PartyPopper className="size-6" aria-hidden />
          <h2 className="text-title leading-tight font-[650] tracking-tight text-ink">
            You're all set
          </h2>
        </div>
        <p className="mt-2 text-sm text-ink-2">
          {lastCall > 0
            ? `Your agent made its first call ${relativeTime(lastCall)}.`
            : "Your agent is connected and ready to use your devices."}
        </p>
        <p className="mt-auto pt-5 text-caption text-ink-2">
          This spot now shows Remote access.
        </p>
      </Card>
    )
  }

  const rawSteps: Array<Omit<StepView, "current">> = [
    { label: "Add a device", done: steps?.deviceAdded ?? false, number: 1 },
    { label: "Create an agent", done: steps?.agentCreated ?? false, number: 2 },
    { label: "Connect your agent", done: steps?.agentConnected ?? false, number: 3 },
  ]
  const currentIndex = rawSteps.findIndex((step) => !step.done)
  const stepViews: StepView[] = rawSteps.map((step, index) => ({
    ...step,
    current: index === currentIndex,
  }))

  const nextStep =
    currentIndex === 0
      ? { label: "Add a Device", to: "/devices?add=1" }
      : currentIndex === 1
        ? { label: "Create an Agent", to: "/agents?new=1" }
        : {
            label: "Connect Your Agent",
            to: mostRecentKey ? `/agents/${mostRecentKey.id}` : "/agents",
          }

  return (
    <Card tone="promo" className={cn("flex h-full flex-col", className)}>
      <PromoTag>Get set up</PromoTag>
      <h2 className="text-title mt-4 leading-tight font-[650] tracking-tight text-ink">
        Connect your first agent
      </h2>
      <p className="mt-1.5 text-small text-ink-2">
        Three steps. Each one does the real thing.
      </p>

      <ol className="mt-4 grid gap-2.5">
        {stepViews.map((step) => (
          <li
            key={step.label}
            className={cn(
              "flex items-center gap-3 rounded-xl border px-3.5 py-3",
              step.done
                ? "border-line bg-surface-inset"
                : step.current
                  ? "border-brand/50 bg-brand/10"
                  : "border-line bg-surface-inset/60"
            )}
          >
            <span
              className={cn(
                "grid size-6 flex-none place-items-center rounded-full text-xs font-bold",
                step.done
                  ? "bg-ok text-on-accent"
                  : "border border-ink-3 text-ink-2"
              )}
              aria-hidden
            >
              {step.done ? (
                <Check className="size-3.5" strokeWidth={3} />
              ) : (
                step.number
              )}
            </span>
            <span
              className={cn(
                "text-sm",
                step.done
                  ? "text-ink-2 line-through decoration-line-2"
                  : "font-[550] text-ink"
              )}
            >
              {step.label}
              <span className="sr-only">
                {step.done ? " (done)" : step.current ? " (next step)" : ""}
              </span>
            </span>
          </li>
        ))}
      </ol>

      <div className="mt-auto pt-5">
        <NavButton to={nextStep.to} variant="white" className="w-full">
          {nextStep.label}
        </NavButton>
        <Button
          variant="ghost"
          className="mt-2 w-full text-ink-2"
          onClick={() => dismiss.mutate()}
          loading={dismiss.isPending}
        >
          Skip for Now
        </Button>
        {dismiss.isError ? (
          <p role="alert" className="mt-2 text-center text-caption text-danger-ink">
            Couldn't skip setup. Try again.
          </p>
        ) : null}
      </div>
    </Card>
  )
}

function tunnelStatusText(
  state: "disabled" | "starting" | "online" | "offline" | "error" | undefined,
  remoteOn: boolean
): string {
  switch (state) {
    case "online":
      return "The tunnel is online."
    case "starting":
      return "The tunnel is starting."
    case "offline":
      return "The tunnel is offline."
    case "error":
      return "The tunnel needs attention."
    case "disabled":
      return remoteOn
        ? "Using a public address you set in Settings."
        : "The tunnel is off."
    default:
      return "Checking the tunnel…"
  }
}

function tunnelPill(state: string | undefined): {
  tone: StatusTone
  label: string
} {
  switch (state) {
    case "online":
      return { tone: "ok", label: "Tunnel online" }
    case "starting":
      return { tone: "warn", label: "Tunnel starting" }
    case "offline":
      return { tone: "bad", label: "Tunnel offline" }
    case "error":
      return { tone: "bad", label: "Tunnel error" }
    default:
      return { tone: "off", label: "Tunnel off" }
  }
}

function RemoteAccessCard({
  className,
  connect,
  tunnel,
}: {
  className?: string
  connect: ReturnType<typeof useConnectInfo>
  tunnel: ReturnType<typeof useTunnelInfo>
}) {
  const remoteOn = connect.data?.remoteAccessOn ?? false
  const publicUrl = connect.data?.publicMcpUrl ?? null
  const pill = tunnelPill(tunnel.data?.status.state)

  return (
    <Card tone="promo" className={cn("flex h-full flex-col", className)}>
      <PromoTag>Remote access</PromoTag>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <h2 className="text-title leading-tight font-[650] tracking-tight text-ink">
          Remote access
        </h2>
        {connect.isPending ? null : (
          <StatusPill tone={remoteOn ? "ok" : "off"} dot>
            {remoteOn ? "On" : "Off"}
          </StatusPill>
        )}
      </div>

      {connect.isError ? (
        <>
          <p className="mt-2 text-sm text-ink-2">
            Couldn't check remote access. Check the connection and try again.
          </p>
          <Button
            variant="white"
            className="mt-auto w-full"
            onClick={() => {
              void connect.refetch()
              void tunnel.refetch()
            }}
          >
            Try Again
          </Button>
        </>
      ) : connect.isPending ? (
        <div className="mt-auto space-y-2 pt-5" aria-busy>
          <Skeleton className="h-3 w-40 rounded-full" />
          <Skeleton className="h-12 w-full rounded-xl" />
        </div>
      ) : remoteOn && publicUrl ? (
        <>
          <p className="mt-2 text-sm text-ink-2">
            Agents can connect from anywhere with this address.
          </p>
          <div className="mt-4">
            <CopyField
              value={publicUrl}
              label="Copy the public MCP URL"
              copyLabel="Copy"
            />
          </div>
          <div className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-2 pt-4">
            {tunnel.isPending ? null : (
              <StatusPill tone={pill.tone} dot>
                {pill.label}
              </StatusPill>
            )}
            <NavButton
              to="/settings/remote-access"
              variant="ghost"
              size="sm"
              className="ml-auto"
            >
              Settings
            </NavButton>
          </div>
          <p className="mt-2 text-caption text-ink-2">
            {tunnelStatusText(tunnel.data?.status.state, remoteOn)}
          </p>
        </>
      ) : remoteOn ? (
        <>
          <p className="mt-2 text-sm text-ink-2">
            Remote access is on, but the public address isn't ready yet.
          </p>
          <div className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-2 pt-4">
            {tunnel.isPending ? null : (
              <StatusPill tone={pill.tone} dot>
                {pill.label}
              </StatusPill>
            )}
          </div>
          <p className="mt-2 text-caption text-ink-2">
            {tunnelStatusText(tunnel.data?.status.state, remoteOn)}
          </p>
          <NavButton
            to="/settings/remote-access"
            variant="white"
            className="mt-4 w-full"
          >
            Remote Access Settings
          </NavButton>
        </>
      ) : (
        <>
          <p className="mt-2 text-sm text-ink-2">
            Remote access is off. Agents can only connect on this network.
          </p>
          <p className="mt-1.5 text-caption text-ink-2">
            {tunnelStatusText(tunnel.data?.status.state, remoteOn)}
          </p>
          <p className="mt-3 text-caption text-ink-2">
            Turn it on when an agent needs to connect from outside.
          </p>
          <NavButton
            to="/settings/remote-access"
            variant="white"
            className="mt-auto w-full"
          >
            Set Up Remote Access
          </NavButton>
        </>
      )}
    </Card>
  )
}
