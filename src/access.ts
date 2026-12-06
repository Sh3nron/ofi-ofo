import { sha256 } from "./crypto.ts"
import type { App } from "./app.ts"
import type { AgentKey, ToolDefinition } from "./types.ts"
import type { HomeConfig, HomeTarget, HomeToolName } from "./home/contract.ts"
import type { SshConfig, SshGrant, SshMode } from "./ssh/config.ts"
import { SSH_MODES } from "./ssh/config.ts"
import {
  INTEGRATION_ITEMS,
  homeKindLabel,
  homeToolApplies,
  plainDescription,
} from "./access-catalog.ts"

export interface AccessToolView {
  name: string
  title: string
  description: string
  effect: "read" | "write"
}

export interface AccessSshActions {
  read: string[]
  run: string[]
  sudo: string[]
}

export interface AccessSshView {
  targetId: string
  username: string
  tier: SshMode
  server: { id: string; host: string; port: number }
  actions: Record<SshMode, Array<{ id: string }>>
}

export interface AccessItemView {
  id: string
  source: "home" | "ssh" | "integration"
  type: string
  kind: string
  name: string
  room?: string
  available: boolean
  description: string
  tools: AccessToolView[]
  ssh?: AccessSshView
}

export interface AccessCatalog {
  revision: { home: string; ssh: string }
  items: AccessItemView[]
}

export interface AccessSelection {
  id: string
  name: string
  type: string
  kind: string
  room?: string
  tools: string[]
  ssh?: AccessSshActions
}

export interface KeyAccess {
  keyId: string
  role: AgentKey["role"]
  items: AccessSelection[]
  revision: { home: string; ssh: string }
}

export interface ParsedAccess {
  role: AgentKey["role"]
  items: AccessSelection[]
  tools: string[]
  homeGrants: Map<string, string[]>
  sshGrants: Array<{
    targetId: string
    read: string[]
    run: string[]
    sudo: string[]
  }>
}

export type ParseAccessResult =
  | ({ ok: true } & ParsedAccess)
  | { ok: false; status: number; message: string }

export function revisionOf(value: unknown): string {
  return sha256(JSON.stringify(value))
}

function toolView(tool: ToolDefinition): AccessToolView {
  return {
    name: tool.name,
    title: tool.title,
    description: plainDescription(tool.description),
    effect: tool.effect,
  }
}

const SSH_TOOL: Record<SshMode, string> = {
  read: "ssh_read",
  run: "ssh_run",
  sudo: "ssh_sudo",
}

function sshActions(login: SshConfig["logins"][number]): Record<SshMode, Array<{ id: string }>> {
  const actions: Record<SshMode, Array<{ id: string }>> = {
    read: [],
    run: [],
    sudo: [],
  }
  for (const action of login.actions) actions[action.mode].push({ id: action.id })
  return actions
}

export function buildAccessCatalog(
  app: Pick<App, "tools" | "store">
): AccessCatalog {
  const home = app.store.read("home")
  const ssh = app.store.read("ssh")
  const devices = app.store.read("devices")
  const byName = new Map(app.tools.tools.map((tool) => [tool.name, tool]))
  const items: AccessItemView[] = []

  const homeItems = home.targets
    .map((target): AccessItemView => {
      const type = homeKindLabel(target.kind)
      const tools = app.tools.tools
        .filter((tool) => homeToolApplies(tool.name, target))
        .map(toolView)
      return {
        id: `home:${target.id}`,
        source: "home",
        type,
        kind: target.kind,
        name: target.name,
        room: target.room,
        available: true,
        description: `${type} in ${target.room}.`,
        tools,
      }
    })
    .sort((a, b) => {
      const smartHome = (item: AccessItemView) => (item.type === "Smart home" ? 0 : 1)
      return (
        smartHome(a) - smartHome(b) ||
        (a.room ?? "").localeCompare(b.room ?? "") ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id)
      )
    })
  items.push(...homeItems)

  const serverById = new Map(ssh.servers.map((server) => [server.id, server]))
  for (const login of ssh.logins) {
    const server = serverById.get(login.serverId)
    if (!server) continue
    const actions = sshActions(login)
    const tools: AccessToolView[] = []
    for (const mode of SSH_MODES) {
      if (actions[mode].length === 0) continue
      const tool = byName.get(SSH_TOOL[mode])
      if (tool) tools.push(toolView(tool))
    }
    items.push({
      id: `ssh:${login.id}`,
      source: "ssh",
      type: "Computer (SSH)",
      kind: "ssh",
      name: `${login.username} @ ${server.host}`,
      available: true,
      description: `An SSH login on ${server.id}.`,
      tools,
      ssh: {
        targetId: login.id,
        username: login.username,
        tier: login.tier,
        server: { id: server.id, host: server.host, port: server.port },
        actions,
      },
    })
  }

  for (const group of INTEGRATION_ITEMS) {
    const tools = group.tools
      .map((name) => byName.get(name))
      .filter((tool): tool is ToolDefinition => Boolean(tool))
      .map(toolView)
    if (tools.length === 0) continue
    const available =
      group.id === "android"
        ? devices.adb.length > 0
        : group.id === "homeassistant"
          ? Boolean(devices.homeAssistant)
          : true
    items.push({
      id: group.id,
      source: "integration",
      type: group.type,
      kind: group.kind,
      name: group.name,
      available,
      description: group.description,
      tools,
    })
  }

  return {
    revision: { home: revisionOf(home), ssh: revisionOf(ssh) },
    items,
  }
}

function allowsTool(key: AgentKey, name: string): boolean {
  return key.tools === "*" || key.tools.includes(name)
}

function readableByRole(key: AgentKey, tool: AccessToolView): boolean {
  return key.role !== "viewer" || tool.effect === "read"
}

/** The current unified access state of one key. */
export function deriveKeyAccess(
  key: AgentKey,
  catalog: AccessCatalog,
  home: HomeConfig,
  ssh: SshConfig
): KeyAccess {
  const selections: AccessSelection[] = []
  for (const item of catalog.items) {
    if (item.source === "home") {
      const targetId = item.id.slice("home:".length)
      const selected = item.tools.filter(
        (tool) =>
          allowsTool(key, tool.name) &&
          readableByRole(key, tool) &&
          home.grants.some(
            (grant) =>
              grant.keyId === key.id &&
              grant.tool === tool.name &&
              grant.targets.includes(targetId)
          )
      )
      if (selected.length === 0) continue
      selections.push({
        id: item.id,
        name: item.name,
        type: item.type,
        kind: item.kind,
        ...(item.room !== undefined ? { room: item.room } : {}),
        tools: selected.map((tool) => tool.name),
      })
      continue
    }

    if (item.source === "ssh" && item.ssh) {
      const grant = ssh.grants.find(
        (entry) => entry.keyId === key.id && entry.targetId === item.ssh!.targetId
      )
      const tools: string[] = []
      const actions: AccessSshActions = { read: [], run: [], sudo: [] }
      for (const mode of SSH_MODES) {
        const view = item.tools.find((tool) => tool.name === SSH_TOOL[mode])
        if (!view || !allowsTool(key, view.name) || !readableByRole(key, view)) {
          continue
        }
        const available = new Set(item.ssh.actions[mode].map((action) => action.id))
        const picked = (grant?.[mode] ?? []).filter((id) => available.has(id))
        if (picked.length === 0) continue
        tools.push(view.name)
        actions[mode] = picked
      }
      if (tools.length === 0) continue
      selections.push({
        id: item.id,
        name: item.name,
        type: item.type,
        kind: item.kind,
        tools,
        ssh: actions,
      })
      continue
    }

    const selected = item.tools.filter(
      (tool) => allowsTool(key, tool.name) && readableByRole(key, tool)
    )
    if (selected.length === 0) continue
    selections.push({
      id: item.id,
      name: item.name,
      type: item.type,
      kind: item.kind,
      tools: selected.map((tool) => tool.name),
    })
  }
  return {
    keyId: key.id,
    role: key.role,
    items: selections,
    revision: catalog.revision,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(status: number, message: string): { ok: false; status: number; message: string } {
  return { ok: false, status, message }
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const list: string[] = []
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0 || entry.length > 100) return null
    if (list.includes(entry)) return null
    list.push(entry)
  }
  return list
}

function modeActions(item: AccessItemView, mode: SshMode): string[] {
  return item.ssh?.actions[mode].map((action) => action.id) ?? []
}

/**
 * Validate a PUT access body (or the `access` field of POST /api/keys).
 * Everything is checked against the supplied catalog; nothing is written.
 */
export function parseAccessRequest(
  value: unknown,
  catalog: AccessCatalog
): ParseAccessResult {
  if (!isRecord(value)) return fail(400, "Access must be a JSON object.")
  const role = value.role
  if (role !== "viewer" && role !== "operator") {
    return fail(400, "Role must be operator or viewer.")
  }
  if (!Array.isArray(value.items)) return fail(400, "Items must be a list.")
  if (value.items.length > 200) return fail(400, "Too many access items.")

  const byId = new Map(catalog.items.map((item) => [item.id, item]))
  const seen = new Set<string>()
  const items: AccessSelection[] = []
  const selectedTools = new Set<string>()
  const homeGrants = new Map<string, string[]>()
  const sshGrants: ParsedAccess["sshGrants"] = []

  for (const raw of value.items) {
    if (!isRecord(raw)) return fail(400, "Each access item must be a JSON object.")
    const id = raw.id
    if (typeof id !== "string" || id.length === 0) {
      return fail(400, "Each access item needs an id.")
    }
    if (seen.has(id)) return fail(400, "An access item is repeated.")
    seen.add(id)
    const item = byId.get(id)
    if (!item) return fail(400, `Unknown access item: ${id}.`)

    let tools: string[]
    if (raw.tools === undefined) {
      tools = item.tools
        .filter((tool) => role !== "viewer" || tool.effect === "read")
        .map((tool) => tool.name)
    } else {
      const parsed = stringList(raw.tools)
      if (!parsed) {
        return fail(400, `Tools for ${item.name} must be a list of tool names.`)
      }
      if (parsed.length === 0) {
        return fail(
          400,
          `Choose at least one tool for ${item.name}, or leave tools out to allow all of them.`
        )
      }
      for (const name of parsed) {
        const tool = item.tools.find((entry) => entry.name === name)
        if (!tool) {
          return fail(400, `That tool does not apply to ${item.name}.`)
        }
        if (role === "viewer" && tool.effect !== "read") {
          return fail(
            400,
            `A viewer cannot use tools that change things. Choose Can control or remove ${name}.`
          )
        }
      }
      tools = parsed
    }

    if (tools.length === 0) {
      return fail(400, `Can view cannot use ${item.name}. Choose Can control instead.`)
    }

    if (item.source === "ssh" && item.ssh) {
      if (raw.ssh !== undefined && !isRecord(raw.ssh)) {
        return fail(400, `SSH actions for ${item.name} must be a JSON object.`)
      }
      const requested = (raw.ssh ?? {}) as Record<string, unknown>
      const actions: AccessSshActions = { read: [], run: [], sudo: [] }
      for (const mode of SSH_MODES) {
        const toolName = SSH_TOOL[mode]
        const modeSelected = tools.includes(toolName)
        const available = modeActions(item, mode)
        if (requested[mode] === undefined) {
          if (modeSelected) actions[mode] = [...available]
          continue
        }
        const parsed = stringList(requested[mode])
        if (!parsed) {
          return fail(400, `SSH ${mode} actions for ${item.name} must be a list.`)
        }
        if (parsed.length > 0 && !modeSelected) {
          return fail(400, "SSH actions need the matching SSH tool selected.")
        }
        for (const action of parsed) {
          if (!available.includes(action)) {
            return fail(400, `That SSH action does not apply to ${item.name}.`)
          }
        }
        if (role === "viewer" && mode !== "read" && parsed.length > 0) {
          return fail(400, "A viewer cannot be given SSH run or sudo actions.")
        }
        if (modeSelected) actions[mode] = parsed
      }
      const usableTools = tools.filter((name) => {
        const mode = SSH_MODES.find((entry) => SSH_TOOL[entry] === name)
        return mode === undefined || actions[mode].length > 0
      })
      if (usableTools.length === 0 || SSH_MODES.every((mode) => actions[mode].length === 0)) {
        return fail(400, `Choose at least one action for ${item.name}.`)
      }
      tools = usableTools
      sshGrants.push({
        targetId: item.ssh.targetId,
        read: actions.read,
        run: actions.run,
        sudo: actions.sudo,
      })
      items.push({
        id: item.id,
        name: item.name,
        type: item.type,
        kind: item.kind,
        tools,
        ssh: actions,
      })
    } else {
      if (raw.ssh !== undefined) {
        return fail(400, "SSH actions only apply to SSH devices.")
      }
      items.push({
        id: item.id,
        name: item.name,
        type: item.type,
        kind: item.kind,
        ...(item.room !== undefined ? { room: item.room } : {}),
        tools,
      })
      if (item.source === "home") {
        const targetId = item.id.slice("home:".length)
        for (const name of tools) {
          const targets = homeGrants.get(name) ?? []
          if (!targets.includes(targetId)) targets.push(targetId)
          homeGrants.set(name, targets)
        }
      }
    }

    for (const name of tools) selectedTools.add(name)
  }

  return {
    ok: true,
    role,
    items,
    tools: [...selectedTools].sort(),
    homeGrants,
    sshGrants,
  }
}

/** Replace one key's grants; other keys' grants are untouched. */
export function writeAccessGrants(
  state: {
    home: HomeConfig
    ssh: SshConfig
  },
  keyId: string,
  parsed: ParsedAccess
): void {
  state.home.grants = state.home.grants.filter((grant) => grant.keyId !== keyId)
  for (const [tool, targets] of parsed.homeGrants) {
    state.home.grants.push({
      keyId,
      tool: tool as HomeToolName,
      targets: [...targets],
    })
  }
  const grants: SshGrant[] = parsed.sshGrants.map((grant) => ({
    keyId,
    targetId: grant.targetId,
    read: [...grant.read],
    run: [...grant.run],
    sudo: [...grant.sudo],
  }))
  state.ssh.grants = state.ssh.grants
    .filter((grant) => grant.keyId !== keyId)
    .concat(grants)
}

/** The catalog item id for a home target. */
export function homeItemId(target: Pick<HomeTarget, "id">): string {
  return `home:${target.id}`
}
