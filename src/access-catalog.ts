import type { AdbDevice } from "./types.ts"
import { HOME_TOOLS } from "./home/contract.ts"
import type { HomeTarget } from "./home/contract.ts"
import { isHomeToolName } from "./home/config.ts"

/** Human type label for each home target kind. */
export function homeKindLabel(kind: HomeTarget["kind"]): string {
  switch (kind) {
    case "entity":
    case "scene":
    case "camera":
    case "media":
    case "speaker":
      return "Smart home"
    case "android":
      return "Android"
    case "printer":
      return "Printer"
    case "nas":
    case "workspace":
    case "repo":
      return "Files"
    case "browser":
      return "Browser"
    case "desktop":
      return "Desktop app"
    case "remote_desktop":
      return "Remote desktop"
    case "photos":
      return "Photos"
  }
}

export interface IntegrationItem {
  id: string
  type: string
  kind: string
  name: string
  description: string
  tools: string[]
}

/**
 * Tools that are not per-target. They are always present in the catalog so
 * every registered tool can be granted; `available` tells the UI whether the
 * underlying service is configured.
 */
export const INTEGRATION_ITEMS: readonly IntegrationItem[] = [
  {
    id: "android",
    type: "Android",
    kind: "android",
    name: "Android phones",
    description: "Phones and tablets the gateway reaches over ADB.",
    tools: [
      "adb_devices",
      "adb_status",
      "adb_packages",
      "adb_launch_app",
      "adb_input",
      "adb_open_url",
    ],
  },
  {
    id: "homeassistant",
    type: "Smart home",
    kind: "homeassistant",
    name: "Home Assistant",
    description: "The Home Assistant instance on your network.",
    tools: [
      "homeassistant_ping",
      "homeassistant_states",
      "homeassistant_get_state",
      "homeassistant_history",
      "homeassistant_call_service",
    ],
  },
  {
    id: "network",
    type: "Network",
    kind: "network",
    name: "Network",
    description: "Check whether a host and port answer on this network.",
    tools: ["network_probe"],
  },
  {
    id: "wake-on-lan",
    type: "Wake-on-LAN",
    kind: "wake-on-lan",
    name: "Wake-on-LAN",
    description: "Wake a sleeping machine with a magic packet.",
    tools: ["network_wake_on_lan"],
  },
  {
    id: "gateway",
    type: "Gateway",
    kind: "gateway",
    name: "Gateway",
    description: "The gateway host itself, including outbound HTTP requests.",
    tools: ["system_info", "http_request"],
  },
]

/** Whether a home tool can act on this target, including the events opt-in. */
export function homeToolApplies(tool: string, target: HomeTarget): boolean {
  if (!isHomeToolName(tool)) return false
  const kinds: readonly string[] = HOME_TOOLS[tool]
  if (!kinds.includes(target.kind)) return false
  return tool !== "home_get_events" ||
    (target.kind === "entity" && target.events === true)
}

/** One plain sentence from a tool's longer model-facing description. */
export function plainDescription(description: string): string {
  const normalized = description.replace(/\s+/g, " ").trim()
  const first = normalized.split(/(?<=[.!?])\s+/)[0] ?? normalized
  return first.length > 200 ? `${first.slice(0, 197)}…` : first
}

/**
 * The legacy group a tool belongs to. Used for audit entries written before
 * per-item attribution, and as the fallback when a call has no target.
 */
export function toolGroupId(tool: string): string {
  if (tool.startsWith("ssh_")) return "ssh"
  if (tool.startsWith("adb_")) return "android"
  if (tool.startsWith("homeassistant_")) return "homeassistant"
  if (tool === "network_probe") return "network"
  if (tool === "network_wake_on_lan") return "wake-on-lan"
  if (isHomeToolName(tool)) return "home"
  return "gateway"
}

const HOME_TARGET_ID = /^[a-z][a-z0-9_-]{0,59}$/
const SSH_TARGET_ID = /^[a-z][a-z0-9_-]{0,47}$/

/**
 * Attribute one tool call to a catalog item without recording any input.
 * Only validated configured ids are stored; everything else falls back to the
 * tool's group.
 */
export function auditItemForCall(
  tool: string,
  args: Record<string, unknown>,
  adbDevices: readonly AdbDevice[]
): string {
  if (tool.startsWith("ssh_")) {
    const target = args.targetId
    return typeof target === "string" && SSH_TARGET_ID.test(target)
      ? `ssh:${target}`
      : "ssh"
  }
  if (tool.startsWith("adb_")) {
    const wanted = args.device
    if (typeof wanted === "string") {
      const device = adbDevices.find(
        (candidate) => candidate.id === wanted || candidate.serial === wanted
      )
      if (device) return `android:${device.id}`
    }
    return "android"
  }
  if (tool.startsWith("homeassistant_")) return "homeassistant"
  if (tool === "network_probe") return "network"
  if (tool === "network_wake_on_lan") return "wake-on-lan"
  if (isHomeToolName(tool)) {
    const target = args.targetId
    return typeof target === "string" && HOME_TARGET_ID.test(target)
      ? `home:${target}`
      : "home"
  }
  return "gateway"
}

/**
 * Match an audit entry item against a filter. Group filters (`android`,
 * `home`, `ssh`) also match their namespaced entries; a namespaced filter is
 * exact.
 */
export function itemMatches(entryItem: string | undefined, filter: string): boolean {
  if (!entryItem) return false
  if (entryItem === filter) return true
  if (filter === "android") return entryItem.startsWith("android:")
  if (filter === "home") return entryItem.startsWith("home:")
  if (filter === "ssh") return entryItem.startsWith("ssh:")
  return false
}

/** Human label for an audit item id, for Activity filters and chart legends. */
export function itemLabel(
  id: string,
  home: { targets: readonly HomeTarget[] },
  sshLogins: readonly { id: string; username: string; serverId: string }[],
  servers: readonly { id: string; host: string }[],
  adbDevices: readonly AdbDevice[]
): string {
  if (id === "android") return "Android"
  if (id.startsWith("android:")) {
    const device = adbDevices.find((entry) => entry.id === id.slice("android:".length))
    return device?.name || "Android"
  }
  if (id.startsWith("home:")) {
    const target = home.targets.find((entry) => entry.id === id.slice("home:".length))
    return target?.name || "Home device"
  }
  if (id === "home") return "Home devices"
  if (id === "homeassistant") return "Home Assistant"
  if (id === "network") return "Network"
  if (id === "wake-on-lan") return "Wake-on-LAN"
  if (id === "gateway") return "Gateway"
  if (id === "ssh") return "SSH servers"
  if (id.startsWith("ssh:")) {
    const login = sshLogins.find((entry) => entry.id === id.slice("ssh:".length))
    if (!login) return "SSH server"
    const server = servers.find((entry) => entry.id === login.serverId)
    return `${login.username} @ ${server?.host ?? login.serverId}`
  }
  return id
}
