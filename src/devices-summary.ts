import { existsSync } from "node:fs"
import type { App } from "./app.ts"
import { buildAccessCatalog, deriveKeyAccess } from "./access.ts"
import { cachedActivityStats } from "./activity.ts"
import { homeKindLabel } from "./access-catalog.ts"
import type { HomeTarget } from "./home/contract.ts"

export type DeviceStatus = "online" | "offline" | "warning" | "unknown"

export interface DeviceSummaryRow {
  id: string
  name: string
  type: string
  kind: string
  status: DeviceStatus
  statusText: string
  callsToday: number
  agentsWithAccess: number
  detailId: string
  detailType: "adb" | "homeassistant" | "home_target" | "ssh" | "desktop"
  accessItemId?: string
  room?: string
}

type SummaryApp = Pick<
  App,
  "store" | "tools" | "ctx" | "desktop" | "sshCredentials" | "audit"
>

function credentialPresent(app: SummaryApp, loginId: string): boolean {
  try {
    return app.sshCredentials.has(loginId)
  } catch {
    return false
  }
}

function fileTargetStatus(target: HomeTarget): {
  status: DeviceStatus
  statusText: string
} {
  if (!("root" in target) || typeof target.root !== "string") {
    return { status: "unknown", statusText: "Approval needed" }
  }
  return existsSync(target.root)
    ? { status: "online", statusText: "Folder available" }
    : { status: "warning", statusText: "Folder missing" }
}

/**
 * One unified device list for the Devices screen. Physical rows fold their
 * home-target representations (`android`, `remote_desktop`) so the same phone
 * or workstation is not listed twice.
 */
export async function buildDeviceSummary(app: SummaryApp): Promise<DeviceSummaryRow[]> {
  const state = app.store.snapshot()
  const catalog = buildAccessCatalog(app)
  const keys = state.keys.filter((key) => !key.revokedAt)
  const accessByKey = new Map<string, Set<string>>(
    keys.map((key) => [
      key.id,
      new Set(
        deriveKeyAccess(key, catalog, state.home, state.ssh).items.map(
          (item) => item.id
        )
      ),
    ])
  )
  const agentsFor = (itemIds: string[]): number =>
    keys.filter((key) => {
      const owned = accessByKey.get(key.id)
      return itemIds.some((id) => owned?.has(id) ?? false)
    }).length

  const stats = await cachedActivityStats(
    app.audit.path,
    { home: state.home, ssh: state.ssh, devices: state.devices },
    { range: "24h" },
    app.audit.version
  )
  const calls = new Map(stats.byItem.map((item) => [item.id, item.calls]))
  const callsFor = (ids: string[]): number =>
    ids.reduce((total, id) => total + (calls.get(id) ?? 0), 0)

  const statusById = new Map(
    app.ctx.devices.status().map((device) => [device.id, device])
  )
  const androidTargets = state.home.targets.filter(
    (target): target is Extract<HomeTarget, { kind: "android" }> =>
      target.kind === "android"
  )
  const desktopTargets = state.home.targets.filter(
    (target): target is Extract<HomeTarget, { kind: "remote_desktop" }> =>
      target.kind === "remote_desktop"
  )
  const rows: DeviceSummaryRow[] = []

  for (const device of state.devices.adb) {
    const targetIds = androidTargets
      .filter((target) => target.deviceId === device.id)
      .map((target) => `home:${target.id}`)
    const status = statusById.get(device.id)
    const unpaired = !device.serial
    rows.push({
      id: `adb:${device.id}`,
      name: device.name || device.serial || device.id,
      type: "Android",
      kind: "android",
      status: unpaired
        ? "warning"
        : status?.online
          ? "online"
          : status?.detail === "checking"
            ? "unknown"
            : "offline",
      statusText: unpaired
        ? "Not paired yet"
        : status?.online
          ? "Online"
          : status?.detail === "checking"
            ? "Checking…"
            : "Offline",
      callsToday: callsFor([`android:${device.id}`, ...targetIds]),
      agentsWithAccess: agentsFor(["android", ...targetIds]),
      detailId: device.id,
      detailType: "adb",
      accessItemId: "android",
    })
  }

  if (state.devices.homeAssistant) {
    rows.push({
      id: "homeassistant",
      name: "Home Assistant",
      type: "Smart home",
      kind: "homeassistant",
      status: "online",
      statusText: "Configured",
      callsToday: callsFor(["homeassistant"]),
      agentsWithAccess: agentsFor(["homeassistant"]),
      detailId: "homeassistant",
      detailType: "homeassistant",
      accessItemId: "homeassistant",
    })
  }

  for (const target of state.home.targets) {
    if (target.kind === "android" || target.kind === "remote_desktop") continue
    let status: DeviceStatus = "unknown"
    let statusText = "Configured"
    if (target.kind === "nas" || target.kind === "repo" || target.kind === "workspace") {
      const file = fileTargetStatus(target)
      status = file.status
      statusText = file.statusText
    } else if (
      target.kind === "entity" ||
      target.kind === "scene" ||
      target.kind === "camera" ||
      target.kind === "media" ||
      target.kind === "speaker"
    ) {
      if (!state.devices.homeAssistant) {
        status = "warning"
        statusText = "Home Assistant not configured"
      }
    }
    rows.push({
      id: `home:${target.id}`,
      name: target.name,
      type: homeKindLabel(target.kind),
      kind: target.kind,
      status,
      statusText,
      callsToday: callsFor([`home:${target.id}`]),
      agentsWithAccess: agentsFor([`home:${target.id}`]),
      detailId: target.id,
      detailType: "home_target",
      accessItemId: `home:${target.id}`,
      room: target.room,
    })
  }

  for (const server of state.ssh.servers) {
    const logins = state.ssh.logins.filter((login) => login.serverId === server.id)
    const present = logins.filter((login) => credentialPresent(app, login.id)).length
    const status: DeviceStatus =
      logins.length === 0 || present === 0
        ? "warning"
        : present === logins.length
          ? "unknown"
          : "warning"
    rows.push({
      id: `ssh:${server.id}`,
      name: server.id,
      type: "Computer (SSH)",
      kind: "ssh",
      status,
      statusText:
        logins.length === 0
          ? "No logins yet"
          : present === logins.length
            ? "Credential added"
            : present === 0
              ? "Credential needed"
              : "Some credentials missing",
      callsToday: callsFor(logins.map((login) => `ssh:${login.id}`)),
      agentsWithAccess: agentsFor(logins.map((login) => `ssh:${login.id}`)),
      detailId: server.id,
      detailType: "ssh",
      ...(logins[0] ? { accessItemId: `ssh:${logins[0].id}` } : {}),
    })
  }

  for (const device of app.desktop.list()) {
    const targets = desktopTargets.filter((target) => target.deviceId === device.id)
    const targetIds = targets.map((target) => `home:${target.id}`)
    rows.push({
      id: `desktop:${device.id}`,
      name: device.name,
      type: "Remote desktop",
      kind: "remote_desktop",
      status: device.share ? "online" : device.paired ? "unknown" : "warning",
      statusText: device.share
        ? "Sharing now"
        : device.paired
          ? "Ready"
          : "Waiting for pairing",
      callsToday: callsFor(targetIds),
      agentsWithAccess: agentsFor(targetIds),
      detailId: device.id,
      detailType: "desktop",
      ...(targetIds[0] ? { accessItemId: targetIds[0] } : {}),
    })
  }

  return rows.sort(
    (a, b) => b.callsToday - a.callsToday || a.name.localeCompare(b.name)
  )
}
