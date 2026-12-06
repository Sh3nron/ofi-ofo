import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Monitor, Moon, Sun, Wifi } from "lucide-react"
import {
  Button,
  ConfirmDialog,
  CopyField,
  Field,
  SegmentedControl,
  Skeleton,
  toastError,
  toastSuccess,
} from "@/components"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { api } from "@/lib/api"
import { useTheme } from "@/lib/theme"
import { cn } from "@/lib/utils"
import { formatDate, formatDuration } from "@/lib/format"
import { dashboardUrl, useConnectInfo, useOverview } from "./data"
import type { ConnectInfo, LogLevel, SettingsPatchResult } from "./types"
import { Disclosure, Note, PaneHeading, SectionCard } from "./shared"

const RESTART_KEY = "ofo.restart-required"

interface RestartInfo {
  url?: string
  message?: string
}

function readRestartInfo(): RestartInfo | null {
  try {
    const raw = sessionStorage.getItem(RESTART_KEY)
    return raw ? (JSON.parse(raw) as RestartInfo) : null
  } catch {
    return null
  }
}

function saveRestartInfo(info: RestartInfo) {
  try {
    sessionStorage.setItem(RESTART_KEY, JSON.stringify(info))
  } catch {
    /* storage may be unavailable */
  }
}

function clearRestartInfo() {
  try {
    sessionStorage.removeItem(RESTART_KEY)
  } catch {
    /* ignore */
  }
}

function ThemeSwatch({ accent }: { accent: "violet" | "neutral" }) {
  return (
    <span
      aria-hidden
      className="inline-flex items-center gap-0.5 rounded-full border border-line bg-background p-0.5"
    >
      <span className={cn("size-2.5 rounded-full", accent === "violet" ? "bg-chart-1" : "bg-ink")} />
      <span className="size-2.5 rounded-full bg-surface-2" />
      <span className="size-2.5 rounded-full bg-line-2" />
    </span>
  )
}

function useUptime(startedAt: number | undefined) {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])
  return startedAt ? Math.max(0, now - startedAt) : undefined
}

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-caption font-medium text-ink-3">{label}</dt>
      <dd className="mt-1 truncate text-headline font-[600] text-ink">{children}</dd>
    </div>
  )
}

export function GeneralPane() {
  const overview = useOverview()
  const connect = useConnectInfo()
  const queryClient = useQueryClient()
  const { theme, setTheme, scheme } = useTheme()
  const settings = overview.data?.settings
  const uptime = useUptime(overview.data?.startedAt)

  const loopback = Boolean(settings && ["127.0.0.1", "localhost", "::1"].includes(settings.bind))
  const [bindChoice, setBindChoice] = React.useState<"loopback" | "lan">(loopback ? "loopback" : "lan")
  const [port, setPort] = React.useState(settings ? String(settings.port) : "")
  const [savedBind, setSavedBind] = React.useState(settings?.bind ?? "127.0.0.1")
  const [savedPort, setSavedPort] = React.useState(settings?.port ?? 7420)
  const [confirmOpen, setConfirmOpen] = React.useState(false)
  const [restart, setRestart] = React.useState<RestartInfo | null>(() => readRestartInfo())
  const [logError, setLogError] = React.useState<string | null>(null)
  const initialized = React.useRef(false)
  const restartRef = React.useRef<HTMLDivElement | null>(null)

  React.useEffect(() => {
    if (!restart?.url) return
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches
    restartRef.current?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" })
  }, [restart])

  const candidateBind = bindChoice === "loopback" ? "127.0.0.1" : "0.0.0.0"
  const portNumber = Number(port)
  const portValid = Number.isInteger(portNumber) && portNumber >= 1024 && portNumber <= 65535
  const dirty = portValid && (candidateBind !== savedBind || portNumber !== savedPort)

  // Seed the draft once from the server. Later background refetches must not
  // overwrite a value the person is in the middle of typing.
  React.useEffect(() => {
    if (!settings || initialized.current) return
    initialized.current = true
    setSavedBind(settings.bind)
    setSavedPort(settings.port)
    setBindChoice(["127.0.0.1", "localhost", "::1"].includes(settings.bind) ? "loopback" : "lan")
    setPort(String(settings.port))
  }, [settings])

  const newUrl = dashboardUrl(candidateBind, portValid ? portNumber : savedPort, connect.data?.lanMcpUrl)
  const currentUrl = dashboardUrl(savedBind, savedPort, connect.data?.lanMcpUrl)

  const saveAddress = useMutation({
    mutationFn: () =>
      api.put<SettingsPatchResult>("/api/settings", {
        bind: candidateBind,
        port: portNumber,
      }),
    onSuccess: async (data) => {
      setConfirmOpen(false)
      setSavedBind(data.settings.bind)
      setSavedPort(data.settings.port)
      setBindChoice(["127.0.0.1", "localhost", "::1"].includes(data.settings.bind) ? "loopback" : "lan")
      setPort(String(data.settings.port))
      void queryClient.invalidateQueries({ queryKey: ["overview"] })
      void queryClient.invalidateQueries({ queryKey: ["tunnel"] })
      // The LAN address only appears in /api/connect after the setting is
      // stored, so read it again before naming the address to bookmark.
      let address = newUrl
      try {
        const fresh = await queryClient.fetchQuery({
          queryKey: ["settings", "connect"],
          queryFn: ({ signal }) => api.get<ConnectInfo>("/api/connect", signal),
          staleTime: 0,
        })
        address = dashboardUrl(candidateBind, portNumber, fresh.lanMcpUrl)
      } catch {
        /* keep the predicted address */
      }
      toastSuccess("Dashboard address saved.", "Restart the gateway to use the new address.")
      if (data.restartRequired) {
        const info = {
          url: address,
          message: "The gateway is still listening on the old address until it restarts.",
        }
        setRestart(info)
        saveRestartInfo(info)
      }
    },
    onError: (error) => {
      setConfirmOpen(false)
      toastError("Couldn't save the dashboard address.", error instanceof Error ? error.message : undefined)
    },
  })

  const saveLogLevel = useMutation({
    mutationFn: (logLevel: LogLevel) =>
      api.put<SettingsPatchResult>("/api/settings", { logLevel }),
    onSuccess: (data) => {
      setLogError(null)
      void queryClient.invalidateQueries({ queryKey: ["overview"] })
      toastSuccess(
        data.settings.logLevel === "debug" ? "Detailed logging is on." : "Normal logging is on.",
        data.restartRequired ? "Restart the gateway to apply it." : undefined
      )
      if (data.restartRequired) {
        const info = { url: currentUrl, message: "Restart the gateway to apply the new log detail." }
        setRestart(info)
        saveRestartInfo(info)
      }
    },
    onError: (error) => {
      setLogError(error instanceof Error ? error.message : "Couldn't change log detail.")
    },
  })

  const logValue: "normal" | "detailed" = settings?.logLevel === "debug" ? "detailed" : "normal"

  return (
    <div className="space-y-5">
      <PaneHeading
        title="General"
        description="How this gateway behaves for the person using it. Appearance follows the system; permissions live with each agent."
      />

      {restart ? (
        <div ref={restartRef} className="scroll-mt-4">
        <Note
          tone="warn"
          role="status"
          title="Restart required"
          action={
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setRestart(null)
                clearRestartInfo()
              }}
            >
              Dismiss
            </Button>
          }
        >
          {restart.message ?? "Restart the gateway to apply the new address."}
          {restart.url ? (
            <div className="mt-2.5">
              <CopyField value={restart.url} label="Copy the new dashboard address" />
            </div>
          ) : null}
        </Note>
        </div>
      ) : null}

      <SectionCard
        title="This gateway"
        description="Version and uptime for the machine running OFI OFO."
      >
        {overview.isPending ? (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {Array.from({ length: 4 }, (_, index) => (
              <Skeleton key={index} className="h-12 w-full rounded-xl" />
            ))}
          </div>
        ) : overview.isError ? (
          <Note tone="danger" title="Couldn't load gateway details">
            {overview.error instanceof Error ? overview.error.message : "Try refreshing the page."}
          </Note>
        ) : (
          <dl className="grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label="Version">{overview.data.version}</Stat>
            <Stat label="Uptime">
              {uptime !== undefined ? formatDuration(uptime) : "—"}
              <span className="block text-caption font-normal text-ink-3">
                Started {formatDate(overview.data.startedAt)}
              </span>
            </Stat>
            <Stat label="Open at">
              <span className="mono text-small">{window.location.origin}</span>
            </Stat>
            <Stat label="Agents">
              {overview.data.counts.keys}
              <span className="block text-caption font-normal text-ink-3">
                {overview.data.counts.tools} of {overview.data.counts.totalTools} tools available
              </span>
            </Stat>
          </dl>
        )}
      </SectionCard>

      <SectionCard
        title="Appearance"
        description="The palette family. Light and dark follow this computer's system setting."
      >
        <SegmentedControl
          aria-label="Theme"
          value={theme}
          onValueChange={(next) => setTheme(next)}
          options={[
            {
              value: "violet",
              label: (
                <span className="inline-flex items-center gap-2">
                  <ThemeSwatch accent="violet" />
                  Violet
                </span>
              ),
            },
            {
              value: "neutral",
              label: (
                <span className="inline-flex items-center gap-2">
                  <ThemeSwatch accent="neutral" />
                  Neutral
                </span>
              ),
            },
          ]}
        />
        <p className="text-caption text-ink-2">
          {scheme === "dark" ? (
            <Moon className="mr-1.5 inline size-3.5 align-[-2px]" aria-hidden />
          ) : (
            <Sun className="mr-1.5 inline size-3.5 align-[-2px]" aria-hidden />
          )}
          This computer is using {scheme} appearance. There is no separate light/dark switch; the
          dashboard changes with the system.
        </p>
      </SectionCard>

      <SectionCard
        title="Who can open this dashboard"
        description="This only controls the dashboard itself. Agents always connect through their own keys."
      >
        {overview.isPending ? (
          <Skeleton className="h-24 w-full rounded-xl" />
        ) : (
          <div className="space-y-4">
            <RadioGroup
              value={bindChoice}
              onValueChange={(value) => setBindChoice(value as "loopback" | "lan")}
              aria-label="Who can open this dashboard"
            >
              <div className="grid gap-2.5">
                <label
                  htmlFor="bind-loopback"
                  className="flex cursor-pointer items-start gap-3 rounded-xl border border-line bg-surface-inset/40 p-3.5 transition-colors hover:border-line-2 has-[[data-state=checked]]:border-brand/50 has-[[data-state=checked]]:bg-brand-soft"
                >
                  <RadioGroupItem id="bind-loopback" value="loopback" aria-label="This computer only" className="mt-0.5" />
                  <span className="min-w-0">
                    <span className="block text-small font-semibold text-ink">This computer only</span>
                    <span className="mt-0.5 block text-caption text-ink-2">
                      Open the dashboard at <span className="mono">127.0.0.1</span>. Nothing on the
                      network can reach it.
                    </span>
                  </span>
                </label>
                <label
                  htmlFor="bind-lan"
                  className="flex cursor-pointer items-start gap-3 rounded-xl border border-line bg-surface-inset/40 p-3.5 transition-colors hover:border-line-2 has-[[data-state=checked]]:border-brand/50 has-[[data-state=checked]]:bg-brand-soft"
                >
                  <RadioGroupItem id="bind-lan" value="lan" aria-label="Any device on my network" className="mt-0.5" />
                  <span className="min-w-0">
                    <span className="block text-small font-semibold text-ink">Any device on my network</span>
                    <span className="mt-0.5 block text-caption text-ink-2">
                      Open it from phones, tablets and other computers on your LAN at{" "}
                      <span className="mono">0.0.0.0</span>. Anyone who can reach the address still
                      needs the password.
                    </span>
                  </span>
                </label>
              </div>
            </RadioGroup>

            <Disclosure summary="Advanced: dashboard port">
              <Field
                label="Port"
                type="number"
                inputMode="numeric"
                min={1024}
                max={65535}
                value={port}
                onChange={(event) => setPort(event.target.value)}
                error={port !== "" && !portValid ? "Use a port between 1024 and 65535." : undefined}
                hint="Changing the port moves the dashboard to a new address after a restart."
              />
            </Disclosure>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-caption text-ink-3">
                Currently at <span className="mono">{window.location.origin}</span>
              </p>
              <Button
                variant="primary"
                disabled={!dirty || !portValid}
                onClick={() => setConfirmOpen(true)}
              >
                Save Address
              </Button>
            </div>
            <p className="text-caption text-ink-3">
              <Wifi className="mr-1 inline size-3.5 align-[-2px]" aria-hidden />
              Changing the address or port needs a gateway restart, so you will be asked to confirm.
            </p>
          </div>
        )}
      </SectionCard>

      <SectionCard
        title="Log detail"
        description="How much the gateway writes to its log. Detailed helps when something isn't working."
      >
        <SegmentedControl
          aria-label="Log detail"
          value={logValue}
          onValueChange={(next) =>
            saveLogLevel.mutate(next === "detailed" ? "debug" : "info")
          }
          options={[
            { value: "normal", label: "Normal" },
            { value: "detailed", label: "Detailed" },
          ]}
          size="sm"
        />
        <p className="text-caption text-ink-2">
          {logValue === "detailed"
            ? "Detailed writes debug information too. It uses more disk and is meant for troubleshooting."
            : "Normal records routine calls and errors. Choose Detailed when diagnosing a problem."}
        </p>
        {logError ? (
          <Note tone="danger" title="Couldn't change log detail">
            {logError}
          </Note>
        ) : null}
        <p className="text-caption text-ink-3">
          <Monitor className="mr-1 inline size-3.5 align-[-2px]" aria-hidden />
          A new log level takes effect after the gateway restarts.
        </p>
      </SectionCard>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Change the dashboard address?"
        message={
          <>
            {newUrl.startsWith("http://<") ? (
              <>The dashboard will open at this computer’s LAN address on port {portNumber} after you restart.</>
            ) : (
              <>
                The dashboard will open at <span className="mono text-ink">{newUrl}</span> after you
                restart.
              </>
            )}{" "}
            {newUrl.includes("<")
              ? "The exact network address appears here after saving; bookmark it before restarting."
              : "Bookmark it first: this page and other open tabs on the old address stop working."}
            {candidateBind === "0.0.0.0" ? (
              <span className="mt-2 block">
                Any device on your network that reaches this address and signs in can open the
                dashboard.
              </span>
            ) : null}
          </>
        }
        confirmLabel="Save Address"
        destructive={false}
        loading={saveAddress.isPending}
        onConfirm={() => saveAddress.mutate()}
      />
    </div>
  )
}
