import type { Caller } from "../types.ts"
import { HOME_ROOM_PATTERN, HOME_TOOLS, MEDIA_ACTIONS } from "./contract.ts"
import type { HomeConfig, HomeTarget, HomeToolName, MediaAction } from "./contract.ts"
import { resolvePrinterIppUrl } from "./print-job.ts"
import { DESKTOP_DEVICE_ID } from "../desktop/contract.ts"

const TARGET_ID = /^[a-z][a-z0-9_-]{0,59}$/
const ENTITY_ID = /^[a-z][a-z0-9_]{0,39}\.[a-z0-9_]{1,80}$/
const MAX_TARGETS = 100
const MAX_GRANTS = 1000

export function isHomeToolName(tool: string): tool is HomeToolName {
  return Object.hasOwn(HOME_TOOLS, tool)
}

function matchesTool(tool: HomeToolName, target: HomeTarget): boolean {
  const kinds: readonly string[] = HOME_TOOLS[tool]
  return kinds.includes(target.kind) &&
    (tool !== "home_get_events" || (target.kind === "entity" && target.events === true))
}

export function homeTargetsFor(config: HomeConfig, tool: HomeToolName, caller: Caller): HomeTarget[] {
  if (caller.kind === "anonymous") return []
  const ids = caller.kind === "key"
    ? new Set(config.grants
        .filter((grant) => grant.keyId === caller.keyId && grant.tool === tool)
        .flatMap((grant) => grant.targets))
    : null
  return config.targets.filter((target) =>
    matchesTool(tool, target) && (ids === null || ids.has(target.id))
  )
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`)
  }
  return value as Record<string, unknown>
}

function text(value: unknown, label: string, max = 80): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`${label} must be a non-empty string of up to ${max} characters.`)
  }
  return value.trim()
}

function entity(value: unknown, label: string, domains?: readonly string[]): string {
  const id = text(value, label, 121)
  if (!ENTITY_ID.test(id) || (domains && !domains.includes(id.split(".")[0]))) {
    throw new Error(`${label} must be a ${domains?.join(" or ") ?? "Home Assistant"} entity ID.`)
  }
  return id
}

function array(value: unknown, label: string, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) {
    throw new Error(`${label} must be an array with at most ${max} items.`)
  }
  return value
}

function localRoot(value: unknown, label: string): string {
  const root = text(value, label, 1024)
  if (!root.startsWith("/") || root === "/" || root.split("/").includes("..")) {
    throw new Error(`${label} needs a specific absolute path.`)
  }
  return root
}

function endpoint(value: unknown, label: string): URL {
  let url: URL
  try { url = new URL(text(value, label, 500)) } catch { throw new Error(`${label} needs an HTTP(S) URL.`) }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${label} needs an HTTP(S) URL without credentials, a query, or a fragment.`)
  }
  return url
}

function companionTokenEnv(value: unknown, label: string): string {
  const name = text(value, label, 100)
  if (!/^OFIOFO_COMPANION_[A-Z0-9_]+$/.test(name)) {
    throw new Error(`${label} must name an OFIOFO_COMPANION_ environment variable.`)
  }
  return name
}

function target(raw: unknown, index: number): HomeTarget {
  const label = `Target ${index + 1}`
  const data = object(raw, label)
  const id = text(data.id, `${label} ID`, 60)
  if (!TARGET_ID.test(id)) throw new Error(`${label} ID must use lowercase letters, digits, hyphens or underscores and start with a letter.`)
  const room = text(data.room, `${label} room`)
  if (!HOME_ROOM_PATTERN.test(room)) {
    throw new Error(`${label} room contains unsupported characters.`)
  }
  const common = { id, name: text(data.name, `${label} name`), room }
  switch (data.kind) {
    case "entity": {
      if (data.events !== undefined && typeof data.events !== "boolean") {
        throw new Error(`${label} events must be a boolean.`)
      }
      return { ...common, kind: "entity", entityId: entity(data.entityId, label), events: data.events === true }
    }
    case "scene":
      return { ...common, kind: "scene", entityId: entity(data.entityId, label, ["scene", "script"]) }
    case "android":
      return { ...common, kind: "android", deviceId: text(data.deviceId, `${label} paired Android ID`, 100) }
    case "camera":
      return { ...common, kind: "camera", entityId: entity(data.entityId, label, ["camera"]) }
    case "media": {
      const roles: Pick<Extract<HomeTarget, { kind: "media" }>, "playback" | "display" | "audio"> = {}
      for (const role of ["playback", "display", "audio"] as const) {
        if (data[role] !== undefined) roles[role] = entity(data[role], `${label} ${role}`, ["media_player"])
      }
      if (Object.keys(roles).length === 0) throw new Error(`${label} needs a playback, display, or audio entity.`)
      const actions = array(data.actions, `${label} actions`, MEDIA_ACTIONS.length).map((action) => {
        if (!MEDIA_ACTIONS.includes(action as MediaAction)) throw new Error(`${label} contains an unsupported media action.`)
        return action as MediaAction
      })
      const sources = data.sources === undefined ? undefined
        : array(data.sources, `${label} sources`, 30).map((source) => text(source, `${label} source`))
      return { ...common, kind: "media", ...roles, actions: [...new Set(actions)], ...(sources ? { sources } : {}) }
    }
    case "speaker": {
      const players = array(data.players, `${label} players`, 8)
        .map((player) => entity(player, `${label} player`, ["media_player"]))
      if (!players.length) throw new Error(`${label} needs at least one player.`)
      return { ...common, kind: "speaker", players: [...new Set(players)], ttsEntity: entity(data.ttsEntity, label, ["tts"]) }
    }
    case "printer": {
      const url = text(data.url, `${label} IPP URL`, 500)
      try {
        return { ...common, kind: "printer", url: resolvePrinterIppUrl(url).ippUri }
      } catch (error) {
        throw new Error(`${label}: ${error instanceof Error ? error.message : "Invalid IPP URL."}`)
      }
    }
    case "nas": {
      return { ...common, kind: "nas", root: localRoot(data.root, `${label} mount path`) }
    }
    case "workspace": {
      const photoDeviceId = data.photoDeviceId === undefined
        ? undefined
        : text(data.photoDeviceId, `${label} paired Android photo device ID`, 100)
      if (photoDeviceId !== undefined && photoDeviceId !== data.photoDeviceId) {
        throw new Error(`${label} photoDeviceId must use the exact paired Android device ID.`)
      }
      return {
        ...common,
        kind: "workspace",
        ...(data.root === undefined ? {} : { root: localRoot(data.root, `${label} workspace directory`) }),
        ...(photoDeviceId === undefined ? {} : { photoDeviceId }),
      }
    }
    case "repo":
      return { ...common, kind: "repo", root: localRoot(data.root, `${label} Git checkout`) }
    case "desktop": {
      const windowId = text(data.windowId, `${label} X11 window ID`, 10)
      if (!/^0x[0-9a-f]{1,8}$/i.test(windowId)) throw new Error(`${label} needs a hexadecimal X11 window ID.`)
      return { ...common, kind: "desktop", windowId }
    }
    case "remote_desktop": {
      const deviceId = text(data.deviceId, `${label} paired desktop ID`, 60)
      if (!DESKTOP_DEVICE_ID.test(deviceId)) throw new Error(`${label} needs a paired desktop device ID.`)
      return { ...common, kind: "remote_desktop", deviceId }
    }
    case "browser": {
      const url = endpoint(data.endpoint, `${label} browser companion`)
      if (url.protocol !== "https:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
        throw new Error(`${label} needs HTTPS when the browser companion is off-host.`)
      }
      const origins = array(data.origins, `${label} origins`, 20).map((value) => {
        const origin = endpoint(value, `${label} allowed origin`)
        if (origin.pathname !== "/") throw new Error(`${label} origins must not contain a path.`)
        return origin.origin
      })
      if (!origins.length) throw new Error(`${label} needs at least one allowed origin.`)
      return {
        ...common, kind: "browser", endpoint: url.href,
        tokenEnv: companionTokenEnv(data.tokenEnv, `${label} token variable`),
        origins: [...new Set(origins)],
      }
    }
    case "photos": {
      const albumId = text(data.albumId, `${label} album ID`, 80)
      if (!/^[0-9a-f-]{36}$/i.test(albumId)) throw new Error(`${label} needs an Immich album UUID.`)
      return {
        ...common, kind: "photos", url: endpoint(data.url, `${label} Immich URL`).href,
        tokenEnv: companionTokenEnv(data.tokenEnv, `${label} token variable`), albumId,
      }
    }
    default:
      throw new Error(`${label} has an unknown kind.`)
  }
}

export function parseHomeConfig(value: unknown): HomeConfig {
  const body = object(value, "Home configuration")
  const targets = array(body.targets, "Targets", MAX_TARGETS).map(target)
  const byId = new Map(targets.map((entry) => [entry.id, entry]))
  if (byId.size !== targets.length) throw new Error("Target IDs must be unique.")
  const trackedEntities = new Set<string>()
  for (const entry of targets) {
    if (entry.kind !== "entity" || !entry.events) continue
    if (trackedEntities.has(entry.entityId)) {
      throw new Error("Enable event history for only one target per Home Assistant entity.")
    }
    trackedEntities.add(entry.entityId)
  }

  const grants = array(body.grants, "Grants", MAX_GRANTS).map((raw, index) => {
    const label = `Grant ${index + 1}`
    const data = object(raw, label)
    const keyId = text(data.keyId, `${label} key ID`, 100)
    const tool = text(data.tool, `${label} tool`)
    if (!isHomeToolName(tool)) throw new Error(`${label} names an unknown home tool.`)
    const ids = array(data.targets, `${label} targets`, MAX_TARGETS).map((id) => {
      const targetId = text(id, `${label} target`, 60)
      const entry = byId.get(targetId)
      if (!entry || !matchesTool(tool, entry)) {
        throw new Error(`${label} refers to an unknown or incompatible target.`)
      }
      return targetId
    })
    if (!ids.length) throw new Error(`${label} needs at least one target.`)
    return { keyId, tool, targets: [...new Set(ids)] }
  })
  return { targets, grants }
}
