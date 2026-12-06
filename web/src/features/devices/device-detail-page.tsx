import * as React from "react"
import { Link, useLocation, useNavigate, useParams } from "react-router"
import { useQueries, useQueryClient } from "@tanstack/react-query"
import {
  ChevronRight,
  KeyRound,
  MonitorSmartphone,
  ShieldCheck,
} from "lucide-react"
import {
  Button,
  Card,
  CardHeader,
  Chip,
  ConfirmDialog,
  EmptyState,
  IconTile,
  ListGroup,
  ListRow,
  PageHeader,
  SkeletonList,
  SkeletonPage,
  StatusPill,
  toastError,
  toastSuccess,
} from "@/components"
import { api } from "@/lib/api"
import { formatNumber, relativeTime } from "@/lib/format"
import { connectionLabel, useToolTitles } from "@/lib/tool-labels"
import {
  deviceKeys,
  useAgentKeys,
  useDesktopDevices,
  useDeviceActivity,
  useDeviceSummary,
  useDevicesConfig,
  useHomeConfig,
  useLiveDeviceStatus,
  useSshConfig,
} from "./api"
import { DeviceSparkline, deviceAccessItemIds, deviceItemIds } from "./device-card"
import { deviceVisual, roleLabel, statusTone } from "./device-visuals"
import {
  AndroidAllowlistCard,
  DesktopSettingsCard,
  HomeAssistantSettingsCard,
  HomeTargetSettingsCard,
  SshSettingsCard,
} from "./device-settings"
import { messageOf } from "./form-utils"
import type {
  DeviceSummaryRow,
  HomeResponse,
  KeyAccessView,
  PublicAgentKey,
  SshResponse,
} from "./types"

export function DeviceDetailPage() {
  const params = useParams<{ id: string }>()
  const summary = useDeviceSummary()
  const id = params.id ? decodeURIComponent(params.id) : ""

  const row = React.useMemo(() => {
    const rows = summary.data?.devices ?? []
    const exact = rows.filter((entry) => entry.detailId === id)
    if (exact.length <= 1) return exact[0]
    // Opaque ids are prefixed; if a home target id collides, trust the prefix.
    const preferred = id.startsWith("dev_")
      ? exact.find((entry) => entry.detailType === "adb")
      : id.startsWith("desk_")
        ? exact.find((entry) => entry.detailType === "desktop")
        : undefined
    return preferred ?? exact[0]
  }, [summary.data, id])

  if (summary.isLoading) return <SkeletonPage />
  if (summary.isError) {
    return (
      <>
        <PageHeader title="Device" back={{ to: "/devices", label: "Devices" }} />
        <Card padding="none">
          <EmptyState
            icon={MonitorSmartphone}
            title="Couldn’t load this device"
            description={messageOf(summary.error)}
            action={
              <Button variant="outline" onClick={() => void summary.refetch()}>
                Try Again
              </Button>
            }
          />
        </Card>
      </>
    )
  }
  if (!row) {
    return (
      <>
        <PageHeader title="Device" back={{ to: "/devices", label: "Devices" }} />
        <Card padding="none">
          <EmptyState
            icon={MonitorSmartphone}
            title="Device not found"
            description="It may have been removed."
            action={
              <Button asChild variant="outline">
                <Link to="/devices">Back to Devices</Link>
              </Button>
            }
          />
        </Card>
      </>
    )
  }

  return <DeviceDetail row={row} />
}

function DeviceDetail({ row }: { row: DeviceSummaryRow }) {
  const navigate = useNavigate()
  const location = useLocation()
  const queryClient = useQueryClient()
  const home = useHomeConfig()
  const ssh = useSshConfig()
  const devices = useDevicesConfig(row.detailType === "adb" || row.detailType === "homeassistant")
  const desktop = useDesktopDevices(row.detailType === "desktop")
  const keys = useAgentKeys()
  const live = useLiveDeviceStatus()
  const toolTitles = useToolTitles()
  const [removeOpen, setRemoveOpen] = React.useState(false)
  const [removing, setRemoving] = React.useState(false)

  const activityItems = React.useMemo(
    () => deviceItemIds(row, home.data, ssh.data),
    [row, home.data, ssh.data]
  )
  const accessItems = React.useMemo(
    () => deviceAccessItemIds(row, home.data, ssh.data),
    [row, home.data, ssh.data]
  )
  const activity = useDeviceActivity(activityItems, 8)
  const agents = useAgentsWithAccess(accessItems)

  const visual = deviceVisual(row.kind)
  const liveStatus =
    row.detailType === "adb" && row.statusText !== "Not paired yet"
      ? live[row.detailId]
      : undefined
  const status = liveStatus
    ? liveStatus.online
      ? "online"
      : liveStatus.detail === "checking"
        ? "unknown"
        : "offline"
    : row.status
  const statusText = liveStatus
    ? liveStatus.online
      ? "Online"
      : liveStatus.detail === "checking"
        ? "Checking…"
        : "Offline"
    : row.statusText

  const pairState = location.state as
    | {
        pairCode?: string
        pairExpiresAt?: number
      }
    | null
    | undefined

  async function removeDevice() {
    setRemoving(true)
    try {
      switch (row.detailType) {
        case "adb":
          await api.delete(`/api/devices/adb/${encodeURIComponent(row.detailId)}`)
          break
        case "homeassistant":
          await api.delete("/api/devices/homeassistant")
          break
        case "desktop":
          await api.delete(`/api/desktop/devices/${encodeURIComponent(row.detailId)}`)
          break
        case "home_target": {
          if (!home.data) throw new Error("The home configuration is not loaded yet.")
          const targetId = row.detailId
          const config = {
            targets: home.data.config.targets.filter(
              (target) => target.id !== targetId
            ),
            grants: home.data.config.grants
              .map((grant) => ({
                ...grant,
                targets: grant.targets.filter((id) => id !== targetId),
              }))
              .filter((grant) => grant.targets.length > 0),
          }
          await api.put("/api/home", {
            revision: home.data.revision,
            config,
          })
          break
        }
        case "ssh": {
          if (!ssh.data) throw new Error("The SSH configuration is not loaded yet.")
          const logins = ssh.data.config.logins.filter(
            (login) => login.serverId === row.detailId
          )
          const loginIds = new Set(logins.map((login) => login.id))
          let revision = ssh.data.revision
          for (const login of logins) {
            const present = ssh.data.credentials.some(
              (credential) =>
                credential.targetId === login.id && credential.present
            )
            if (!present) continue
            const updated = await api.delete<SshResponse>(
              `/api/ssh/logins/${encodeURIComponent(login.id)}/credential`,
              { revision }
            )
            revision = updated.revision
          }
          const config = {
            servers: ssh.data.config.servers.filter(
              (server) => server.id !== row.detailId
            ),
            logins: ssh.data.config.logins.filter(
              (login) => !loginIds.has(login.id)
            ),
            grants: ssh.data.config.grants.filter(
              (grant) => !loginIds.has(grant.targetId)
            ),
          }
          await api.put("/api/ssh", { revision, config })
          break
        }
      }
      await queryClient.invalidateQueries({ queryKey: ["devices"] })
      await queryClient.invalidateQueries({ queryKey: ["agents"] })
      await queryClient.invalidateQueries({ queryKey: ["activity"] })
      toastSuccess("Device removed.")
      setRemoveOpen(false)
      navigate("/devices", { replace: true })
    } catch (error) {
      toastError("Couldn’t remove the device.", messageOf(error))
    } finally {
      setRemoving(false)
    }
  }

  const removeMessage = (
    <>
      This disconnects it and removes it from this gateway.{" "}
      {row.agentsWithAccess > 0
        ? `${row.agentsWithAccess} ${row.agentsWithAccess === 1 ? "agent loses" : "agents lose"} access.`
        : "No agents have access."}{" "}
      The device itself is not changed.
    </>
  )

  return (
    <>
      <PageHeader
        title={row.name}
        subtitle={[row.type, row.room].filter(Boolean).join(" · ")}
        back={{ to: "/devices", label: "Devices" }}
        leading={<IconTile icon={visual.icon} tone={visual.tone} size="lg" />}
        actions={
          <>
            <StatusPill tone={statusTone(status)}>{statusText}</StatusPill>
            <Button variant="danger" onClick={() => setRemoveOpen(true)}>
              Remove Device…
            </Button>
          </>
        }
      />

      <div className="grid gap-5 lg:grid-cols-12 fade-in">
        <div className="grid content-start gap-5 lg:col-span-8">
          <Card>
            <CardHeader
              title="Agents with access"
              subtitle="These agents can use this device. Open an agent to change what it can do."
              actions={
                <Chip appearance="ghost" asChild>
                  <Link to="/agents">
                    All Agents
                    <ChevronRight className="size-4" aria-hidden />
                  </Link>
                </Chip>
              }
            />
            <div className="mt-4">
              {agents.loading ? (
                <SkeletonList rows={2} />
              ) : agents.items.length === 0 ? (
                <div className="rounded-2xl border border-line bg-surface-2/40 px-4 py-6 text-center">
                  <p className="text-small font-semibold text-ink">
                    No agents can use this device yet.
                  </p>
                  <p className="mt-1 text-caption text-ink-2">
                    Choose an agent and tick this device in its Access settings.
                  </p>
                  <Button asChild size="sm" variant="outline" className="mt-3">
                    <Link to="/agents">See Agents</Link>
                  </Button>
                </div>
              ) : (
                <ListGroup label="Agents with access">
                  {agents.items.map(({ key }) => (
                    <ListRow
                      key={key.id}
                      to={`/agents/${encodeURIComponent(key.id)}`}
                      title={key.name}
                      subtitle={`${roleLabel(key.role)} · ${
                        key.lastUsedAt
                          ? `used ${relativeTime(key.lastUsedAt)}`
                          : "never used"
                      }`}
                      leading={<IconTile icon={KeyRound} tone="violet" size="sm" />}
                    />
                  ))}
                </ListGroup>
              )}
            </div>
          </Card>

          <Card>
            <CardHeader
              title="Recent activity"
              subtitle="The latest calls agents made to this device."
              actions={
                <Chip appearance="ghost" asChild>
                  <Link to="/activity">
                    See all Activity
                    <ChevronRight className="size-4" aria-hidden />
                  </Link>
                </Chip>
              }
            />
            <div className="mt-4">
              {activity.loading ? (
                <SkeletonList rows={3} />
              ) : activity.entries.length === 0 ? (
                <div className="rounded-2xl border border-line bg-surface-2/40 px-4 py-6 text-center">
                  <p className="text-small font-semibold text-ink">
                    No calls yet.
                  </p>
                  <p className="mt-1 text-caption text-ink-2">
                    Activity appears here after an agent uses this device.
                  </p>
                </div>
              ) : (
                <ListGroup label="Recent activity">
                  {activity.entries.map((entry) => (
                    <ListRow
                      key={entry.id ?? `${entry.at}-${entry.tool}-${entry.caller}-${entry.ok}`}
                      title={toolTitles.label(entry.tool)}
                      subtitle={`${entry.caller} · ${relativeTime(entry.at)} · ${connectionLabel(entry.via)}`}
                      leading={
                        <IconTile
                          icon={ShieldCheck}
                          tone={entry.ok ? "ok" : "danger"}
                          size="sm"
                        />
                      }
                      trailing={
                        <StatusPill tone={entry.ok ? "ok" : "bad"} dot={false}>
                          {entry.ok ? "OK" : "Failed"}
                        </StatusPill>
                      }
                    >
                      {entry.error ? (
                        <p className="mt-1 line-clamp-2 text-caption text-danger-ink">
                          {entry.error}
                        </p>
                      ) : null}
                    </ListRow>
                  ))}
                </ListGroup>
              )}
            </div>
          </Card>

          {row.detailType === "adb" ? (
            <AndroidAllowlistCard
              row={row}
              device={devices.data?.adb.find(
                (device) => device.id === row.detailId
              )}
            />
          ) : null}

          {row.detailType === "homeassistant" ? (
            <HomeAssistantSettingsCard devices={devices.data} />
          ) : null}

          {row.detailType === "ssh" && ssh.data ? (
            <SshSettingsCard row={row} ssh={ssh.data} />
          ) : null}

          {row.detailType === "desktop" ? (
            <DesktopSettingsCard
              row={row}
              devices={desktop.data?.devices}
              keys={keys.data?.keys}
              pairCode={pairState?.pairCode}
              pairExpiresAt={pairState?.pairExpiresAt}
              onRevoked={() => navigate("/devices", { replace: true })}
            />
          ) : null}

          {row.detailType === "home_target" ? (
            <HomeTargetSettingsCard row={row} home={home.data} />
          ) : null}
        </div>

        <aside className="grid content-start gap-5 lg:col-span-4">
          <Card>
            <p className="text-caption text-ink-2">Last 24 hours</p>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="num text-number font-bold tracking-tight text-ink">
                {formatNumber(row.callsToday)}
              </span>
              <span className="text-caption text-ink-2">
                {row.callsToday === 1 ? "call" : "calls"}
              </span>
            </div>
            <div className="mt-3">
              <DeviceSparkline
                itemIds={activityItems}
                status={status}
                label={`Calls on ${row.name} over the last 24 hours`}
              />
            </div>
            <dl className="mt-4 grid gap-2.5 border-t border-line pt-4">
              <InfoRow label="Type" value={row.type} />
              {row.room ? <InfoRow label="Room" value={row.room} /> : null}
              <GlanceDetails
                row={row}
                home={home.data}
                ssh={ssh.data}
                devices={devices.data}
                desktop={desktop.data?.devices}
                keys={keys.data?.keys}
              />
              <InfoRow label="Used by" value={`${row.agentsWithAccess} ${row.agentsWithAccess === 1 ? "agent" : "agents"}`} />
            </dl>
          </Card>

          <Card tone="promo">
            <p className="text-title font-[650] text-ink">Need to limit access?</p>
            <p className="mt-1.5 text-small text-ink-2">
              Access lives on the agent, not the device. Open an agent to choose
              Can view or Can control for each device it can reach.
            </p>
            <Button asChild variant="outline" className="mt-4">
              <Link to="/agents">Go to Agents</Link>
            </Button>
          </Card>
        </aside>
      </div>

      <ConfirmDialog
        open={removeOpen}
        onOpenChange={setRemoveOpen}
        title={`Remove “${row.name}”?`}
        message={removeMessage}
        confirmLabel="Remove Device"
        onConfirm={() => void removeDevice()}
        loading={removing}
      />
    </>
  )
}

function InfoRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline gap-2">
      <dt className="min-w-20 text-caption text-ink-2">{label}</dt>
      <dd className="min-w-0 flex-1 text-small text-ink">{value}</dd>
    </div>
  )
}

function GlanceDetails({
  row,
  home,
  ssh,
  devices,
  desktop,
  keys,
}: {
  row: DeviceSummaryRow
  home: HomeResponse | undefined
  ssh: SshResponse | undefined
  devices: { adb: Array<{ id: string; host: string; port: number; serial?: string }>; homeAssistant: { url: string | null } } | undefined
  desktop: Array<{ id: string; paired: boolean; share: { mode: string; keyId: string } | null }> | undefined
  keys: PublicAgentKey[] | undefined
}) {
  if (row.detailType === "adb") {
    const device = devices?.adb.find((entry) => entry.id === row.detailId)
    if (!device) return null
    return (
      <>
        <InfoRow
          label="Address"
          value={<span className="mono">{`${device.host}:${device.port}`}</span>}
        />
        <InfoRow
          label="Serial"
          value={
            device.serial ? (
              <span className="mono break-all">{device.serial}</span>
            ) : (
              <StatusPill tone="warn">Not paired yet</StatusPill>
            )
          }
        />
      </>
    )
  }
  if (row.detailType === "homeassistant") {
    return (
      <InfoRow
        label="Address"
        value={<span className="mono break-all">{devices?.homeAssistant.url ?? "—"}</span>}
      />
    )
  }
  if (row.detailType === "ssh") {
    const server = ssh?.config.servers.find((entry) => entry.id === row.detailId)
    if (!server) return null
    return (
      <InfoRow
        label="Address"
        value={<span className="mono">{`${server.host}:${server.port}`}</span>}
      />
    )
  }
  if (row.detailType === "desktop") {
    const device = desktop?.find((entry) => entry.id === row.detailId)
    if (!device) return null
    const agent = device.share
      ? keys?.find((key) => key.id === device.share?.keyId)?.name
      : undefined
    return (
      <>
        <InfoRow label="Paired" value={device.paired ? "Yes" : "Waiting for the app"} />
        {device.share ? (
          <InfoRow
            label="Shared with"
            value={
              <>
                {agent ?? device.share.keyId}{" "}
                <span className="text-ink-2">
                  ({device.share.mode === "control" ? "Can control" : "View only"})
                </span>
              </>
            }
          />
        ) : null}
      </>
    )
  }
  const target = home?.config.targets.find((entry) => entry.id === row.detailId)
  if (!target) return null
  if (target.kind === "workspace") {
    return (
      <InfoRow
        label="Folder"
        value={
          target.root ? (
            <span className="mono break-all">{target.root}</span>
          ) : (
            "Uploaded files only"
          )
        }
      />
    )
  }
  if (target.kind === "nas" || target.kind === "repo") {
    return (
      <InfoRow
        label="Folder"
        value={<span className="mono break-all">{target.root}</span>}
      />
    )
  }
  if (target.kind === "printer") {
    return (
      <InfoRow
        label="Address"
        value={<span className="mono break-all">{target.url}</span>}
      />
    )
  }
  if ("entityId" in target) {
    return (
      <InfoRow
        label="Entity"
        value={<span className="mono break-all">{target.entityId}</span>}
      />
    )
  }
  return null
}

/**
 * The reverse of the agent access editor: which agents hold one of this
 * device's access items. One access request per active agent is cached; a
 * handful of agents is normal, so this stays cheap without copying the
 * server's derivation rules into the browser.
 */
function useAgentsWithAccess(itemIds: string[]) {
  const keys = useAgentKeys()
  const active = React.useMemo(
    () => (keys.data?.keys ?? []).filter((key) => !key.revokedAt),
    [keys.data]
  )
  const queries = useQueries({
    queries: active.map((key) => ({
      queryKey: deviceKeys.keyAccess(key.id),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.get<KeyAccessView>(
          `/api/keys/${encodeURIComponent(key.id)}/access`,
          signal
        ),
      staleTime: 20_000,
    })),
  })

  return {
    loading: keys.isLoading || queries.some((query) => query.isLoading),
    items: active
      .map((key, index) => ({ key, access: queries[index]?.data }))
      .filter(
        (
          entry
        ): entry is { key: PublicAgentKey; access: KeyAccessView } =>
          Boolean(entry.access) &&
          Boolean(
            entry.access?.items.some((item) => itemIds.includes(item.id))
          )
      ),
  }
}
