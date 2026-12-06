import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { MoreHorizontal, RefreshCw, ShieldCheck } from "lucide-react"
import {
  Button,
  ConfirmDialog,
  CopyField,
  Field,
  Sheet,
  Skeleton,
  StatusPill,
  toastError,
  toastInfo,
  toastSuccess,
} from "@/components"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { api } from "@/lib/api"
import { queryKeys } from "@/lib/query"
import { relativeTime } from "@/lib/format"
import { useTunnelInfo } from "./data"
import { REMOTE_INTRO_KEY, type SettingsPatchResult, type TunnelInfo, type TunnelState } from "./types"
import { Disclosure, Note, PaneHeading, SectionCard, SwitchControl } from "./shared"

const STATUS_COPY: Record<TunnelState, { label: string; tone: "ok" | "warn" | "bad" | "off"; text: string }> = {
  online: { label: "Online", tone: "ok", text: "Remote agents can reach this gateway from the internet." },
  starting: { label: "Starting…", tone: "warn", text: "Asking OpenTunnel for a public address." },
  offline: { label: "Offline", tone: "warn", text: "The public address isn't responding right now." },
  error: { label: "Couldn't connect", tone: "bad", text: "Remote access could not reach OpenTunnel." },
  disabled: { label: "Off", tone: "off", text: "Remote agents can't reach this gateway from the internet." },
}

function markIntroSeen() {
  try {
    localStorage.setItem(REMOTE_INTRO_KEY, "1")
  } catch {
    /* storage may be unavailable */
  }
}

function introSeen(): boolean {
  try {
    return localStorage.getItem(REMOTE_INTRO_KEY) === "1"
  } catch {
    return false
  }
}

export function RemoteAccessPane() {
  const tunnel = useTunnelInfo()
  const queryClient = useQueryClient()
  const [introOpen, setIntroOpen] = React.useState(false)
  const [stopOpen, setStopOpen] = React.useState(false)
  const [override, setOverride] = React.useState<boolean | null>(null)

  const settings = tunnel.data?.settings
  const status = tunnel.data?.status
  const enabled = override ?? settings?.tunnelEnabled ?? false

  const [port, setPort] = React.useState(settings ? String(settings.tunnelPort) : "")
  const [route, setRoute] = React.useState(settings?.tunnelRoute ?? "")
  const [publicUrl, setPublicUrl] = React.useState(settings?.publicUrl ?? "")
  const [advancedError, setAdvancedError] = React.useState<string | null>(null)
  const [restartNote, setRestartNote] = React.useState<string | null>(null)
  const initialized = React.useRef(false)

  const savedPort = settings?.tunnelPort ?? 7421
  const savedRoute = settings?.tunnelRoute ?? "ofi-ofo"
  const savedPublicUrl = settings?.publicUrl ?? ""
  const portNumber = Number(port)
  const portValid = Number.isInteger(portNumber) && portNumber >= 1024 && portNumber <= 65535
  const routeValid = /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/.test(route)
  const publicUrlValid =
    publicUrl.trim() === "" ||
    (() => {
      try {
        const url = new URL(publicUrl.trim())
        return url.protocol === "http:" || url.protocol === "https:"
      } catch {
        return false
      }
    })()
  const advancedDirty =
    portValid &&
    routeValid &&
    publicUrlValid &&
    (portNumber !== savedPort || route !== savedRoute || publicUrl.trim() !== savedPublicUrl)

  // Seed the advanced form once. The tunnel poll refreshes every few seconds
  // and must not overwrite a value the person is typing.
  React.useEffect(() => {
    if (!settings || initialized.current) return
    initialized.current = true
    setPort(String(settings.tunnelPort))
    setRoute(settings.tunnelRoute)
    setPublicUrl(settings.publicUrl)
  }, [settings])

  const toggle = useMutation({
    mutationFn: (next: boolean) =>
      api.put<SettingsPatchResult>("/api/settings", { tunnelEnabled: next }),
    onSuccess: (data, next) => {
      setOverride(null)
      queryClient.setQueryData<TunnelInfo>(queryKeys.tunnel, (previous) =>
        previous
          ? { ...previous, settings: { ...previous.settings, tunnelEnabled: next } }
          : previous
      )
      void queryClient.invalidateQueries({ queryKey: ["tunnel"] })
      void queryClient.invalidateQueries({ queryKey: ["overview"] })
      if (next) {
        toastInfo(
          "Remote access is on.",
          data.settings.tunnelEnabled
            ? "Your public MCP address appears here when the tunnel connects."
            : undefined
        )
      } else {
        toastSuccess("Remote access stopped.", "Agents using the public URL were disconnected.")
      }
    },
    onError: (error) => {
      setOverride(null)
      toastError(
        "Couldn't change Remote access.",
        error instanceof Error ? error.message : "Try again in a moment."
      )
    },
  })

  const restart = useMutation({
    mutationFn: () => api.post<{ status: unknown }>("/api/tunnel/restart"),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["tunnel"] })
      toastInfo("Restarting Remote access…", "The public address returns when the tunnel reconnects.")
    },
    onError: (error) => {
      toastError("Couldn't restart Remote access.", error instanceof Error ? error.message : undefined)
    },
  })

  const saveAdvanced = useMutation({
    mutationFn: () =>
      api.put<SettingsPatchResult>("/api/settings", {
        tunnelPort: portNumber,
        tunnelRoute: route,
        publicUrl: publicUrl.trim(),
      }),
    onSuccess: (data) => {
      const next = data.settings
      setAdvancedError(null)
      setPort(String(next.tunnelPort))
      setRoute(next.tunnelRoute)
      setPublicUrl(next.publicUrl)
      queryClient.setQueryData<TunnelInfo>(queryKeys.tunnel, (previous) =>
        previous
          ? {
              ...previous,
              settings: {
                ...previous.settings,
                tunnelPort: next.tunnelPort,
                tunnelRoute: next.tunnelRoute,
                publicUrl: next.publicUrl,
              },
            }
          : previous
      )
      setRestartNote(
        data.restartRequired
          ? "Restart the gateway to apply the new tunnel port or route. The public URL changes after the restart."
          : null
      )
      void queryClient.invalidateQueries({ queryKey: ["tunnel"] })
      void queryClient.invalidateQueries({ queryKey: ["overview"] })
      toastSuccess("Remote access settings saved.")
    },
    onError: (error) => {
      setAdvancedError(error instanceof Error ? error.message : "Couldn't save these settings.")
    },
  })

  function applyToggle(next: boolean) {
    setOverride(next)
    toggle.mutate(next)
  }

  function onSwitchChange(next: boolean) {
    if (next) {
      if (!introSeen()) setIntroOpen(true)
      else applyToggle(true)
    } else {
      setStopOpen(true)
    }
  }

  const state =
    enabled && status?.state === "disabled"
      ? "starting"
      : (status?.state ?? (enabled ? "starting" : "disabled"))
  const copy = STATUS_COPY[state] ?? STATUS_COPY.disabled
  const mcpUrl = tunnel.data?.mcpUrl ?? null
  const manualUrl = state !== "online" && Boolean(settings?.publicUrl)

  return (
    <div className="space-y-5">
      <PaneHeading
        title="Remote access"
        description="Let agents outside your network reach this gateway through a public HTTPS address."
      />

      <SectionCard
        title="Remote access"
        description="One switch. Turning it on publishes only the MCP endpoint, never this dashboard."
        actions={
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" aria-label="More Remote access actions">
                <MoreHorizontal className="size-4" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="rounded-2xl border-line-2 bg-popover p-1.5 text-ink">
              <DropdownMenuItem
                className="gap-2 rounded-xl px-2.5 py-2 text-sm"
                disabled={!enabled || restart.isPending}
                onSelect={() => restart.mutate()}
              >
                <RefreshCw className="size-4" aria-hidden />
                Restart Remote Access
              </DropdownMenuItem>
              <DropdownMenuSeparator className="bg-line" />
              <DropdownMenuItem
                className="gap-2 rounded-xl px-2.5 py-2 text-sm"
                disabled={!mcpUrl}
                onSelect={() => {
                  if (mcpUrl) void navigator.clipboard?.writeText(mcpUrl).catch(() => {})
                }}
              >
                Copy Public MCP URL
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        }
      >
        {tunnel.isPending ? (
          <Skeleton className="h-16 w-full rounded-xl" />
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-surface-inset/40 px-4 py-3.5">
              <div className="flex min-w-0 items-start gap-3">
                <SwitchControl
                  checked={enabled}
                  onCheckedChange={onSwitchChange}
                  disabled={toggle.isPending}
                  label="Remote access"
                  className="mt-1"
                />
                <span className="min-w-0">
                  <span className="block text-small font-semibold text-ink">
                    {enabled ? "Remote access is on" : "Remote access is off"}
                  </span>
                  <span className="mt-0.5 block text-caption text-ink-2">
                    Only <span className="mono">/mcp</span> and the agent API are published. This
                    dashboard, setup and sign-in stay private.
                  </span>
                </span>
              </div>
              <StatusPill tone={copy.tone}>{copy.label}</StatusPill>
            </div>

            <p className="text-small text-ink-2">{copy.text}</p>
            {state === "online" && status?.since ? (
              <p className="text-caption text-ink-3">Online since {relativeTime(status.since)}.</p>
            ) : null}

            {state === "error" || (state === "offline" && status?.lastError) ? (
              <Note
                tone="danger"
                title="Remote access couldn't connect"
                action={
                  <Button size="sm" variant="outline" onClick={() => restart.mutate()} loading={restart.isPending}>
                    Try Restart
                  </Button>
                }
              >
                {status?.lastError
                  ? status.lastError
                  : "OpenTunnel didn't answer. Check this machine's internet connection, then restart Remote access."}
              </Note>
            ) : null}

            <div className="space-y-2">
              <p className="text-small font-semibold text-ink">Public MCP URL</p>
              {mcpUrl ? (
                <>
                  <CopyField value={mcpUrl} label="Copy the public MCP URL" />
                  <p className="text-caption text-ink-2">
                    {manualUrl
                      ? "This address comes from the manual Public URL setting; the tunnel itself is off."
                      : "Give this address and an agent key to an app that isn't on this network."}
                  </p>
                </>
              ) : (
                <div className="rounded-xl border border-dashed border-line-2 px-4 py-3 text-small text-ink-2">
                  {enabled
                    ? state === "starting"
                      ? "Your public address appears here once the tunnel connects."
                      : "No public address yet. Restart Remote access to try again, or set a manual Public URL under Advanced."
                    : "Turn on Remote access to get a public address. With it off, agents can only connect from this network."}
                </div>
              )}
            </div>
          </>
        )}
      </SectionCard>

      <SectionCard
        title="Connection details"
        description="Advanced: the local listener OpenTunnel forwards to, and an optional address from your own reverse proxy."
      >
        <Disclosure summary="Advanced">
          <div className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label="Tunnel port"
                type="number"
                inputMode="numeric"
                min={1024}
                max={65535}
                value={port}
                onChange={(event) => setPort(event.target.value)}
                error={port !== "" && !portValid ? "Use a port between 1024 and 65535." : undefined}
                hint="The loopback MCP listener, separate from the dashboard port."
              />
              <Field
                label="Route"
                value={route}
                onChange={(event) => setRoute(event.target.value)}
                error={route !== "" && !routeValid ? "Use lowercase letters, numbers and hyphens." : undefined}
                hint={
                  <>
                    The host becomes <span className="mono">&lt;route&gt;.&lt;id&gt;.opentunnel.xyz</span>.
                  </>
                }
              />
            </div>
            <Field
              label="Manual public URL"
              optional
              type="url"
              value={publicUrl}
              onChange={(event) => setPublicUrl(event.target.value)}
              error={
                publicUrl.trim() !== "" && !publicUrlValid
                  ? "Use an http:// or https:// address, or leave this empty."
                  : undefined
              }
              placeholder="https://gateway.example.com"
              hint={
                <>
                  Only for your own reverse proxy when OpenTunnel is off. Agents connect to{" "}
                  <span className="mono">&lt;url&gt;/mcp</span>.
                </>
              }
            />
            {restartNote ? (
              <Note tone="warn" title="Restart required" role="status">
                {restartNote}
              </Note>
            ) : null}
            {advancedError ? (
              <Note tone="danger" title="Couldn't save these settings">
                {advancedError}
              </Note>
            ) : null}
            <div className="flex justify-end">
              <Button
                variant="primary"
                disabled={!advancedDirty || saveAdvanced.isPending}
                loading={saveAdvanced.isPending}
                onClick={() => saveAdvanced.mutate()}
              >
                Save Connection Details
              </Button>
            </div>
          </div>
        </Disclosure>
      </SectionCard>

      <Sheet
        open={introOpen}
        onOpenChange={setIntroOpen}
        title="Turn on Remote access?"
        leading="none"
        size="sm"
      >
        <div className="space-y-4">
          <div className="flex items-start gap-3 rounded-xl border border-brand/30 bg-brand-soft p-3.5">
            <ShieldCheck className="mt-0.5 size-5 flex-none text-brand-2" aria-hidden />
            <p className="text-small text-ink">
              A public HTTPS address lets agents outside your network reach this gateway. Only the
              MCP endpoint becomes public.
            </p>
          </div>
          <ul className="space-y-2 text-small text-ink-2">
            <li>• This dashboard, setup and sign-in are never published.</li>
            <li>• Agents still need their own key and the access you granted them.</li>
            <li>• Turn it off at any time; agents using the public URL disconnect.</li>
          </ul>
          <Button
            variant="primary"
            className="w-full"
            onClick={() => {
              markIntroSeen()
              setIntroOpen(false)
              applyToggle(true)
            }}
          >
            Continue
          </Button>
          <p className="text-center text-caption text-ink-3">
            You can review this later under Remote access.
          </p>
        </div>
      </Sheet>

      <ConfirmDialog
        open={stopOpen}
        onOpenChange={setStopOpen}
        title="Stop Remote access?"
        message="Agents using the public URL will disconnect immediately. Agents on this network, and the dashboard, keep working."
        confirmLabel="Stop Remote Access"
        destructive
        loading={toggle.isPending}
        onConfirm={() => {
          setStopOpen(false)
          applyToggle(false)
        }}
      />
    </div>
  )
}
