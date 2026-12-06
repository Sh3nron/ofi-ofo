import type {
  AccessBody,
  AccessCatalog,
  AccessSelection,
  CatalogItem,
  KeyAccess,
  Role,
  ToolView,
} from "./types"
import { countLabel, pluralize } from "@/lib/format"

/** The SSH mode tool names, in the order the server lists them. */
export const SSH_MODES = ["read", "run", "sudo"] as const
export type SshMode = (typeof SSH_MODES)[number]

export const SSH_MODE_TOOL: Record<SshMode, string> = {
  read: "ssh_read",
  run: "ssh_run",
  sudo: "ssh_sudo",
}

export const SSH_MODE_LABEL: Record<SshMode, string> = {
  read: "Read commands",
  run: "Run commands",
  sudo: "Run as administrator",
}

export const SSH_MODE_HINT: Record<SshMode, string> = {
  read: "Commands that only look at the server.",
  run: "Commands that can change the server.",
  sudo: "Commands that run with full administrator rights.",
}

export interface DraftSshActions {
  read: string[]
  run: string[]
  sudo: string[]
}

export interface DraftItem {
  /** Explicit selected tools; never empty for a kept item. */
  tools: string[]
  ssh?: DraftSshActions
}

export interface AccessDraft {
  role: Role
  items: Record<string, DraftItem>
}

export function emptyDraft(role: Role = "viewer"): AccessDraft {
  return { role, items: {} }
}

/** Tools of one item that this role may ever use. */
export function applicableTools(item: CatalogItem, role: Role): ToolView[] {
  return item.tools.filter((tool) => role !== "viewer" || tool.effect === "read")
}

function itemById(catalog: AccessCatalog, id: string): CatalogItem | undefined {
  return catalog.items.find((item) => item.id === id)
}

function sshActionIds(item: CatalogItem, mode: SshMode, allowed: boolean): string[] {
  if (!allowed || !item.ssh) return []
  return item.ssh.actions[mode].map((action) => action.id)
}

/** A new selected item with every tool the role allows. */
function fullSelection(item: CatalogItem, role: Role): DraftItem | null {
  const tools = applicableTools(item, role)
  if (tools.length === 0) return null
  const selection: DraftItem = { tools: tools.map((tool) => tool.name) }
  if (item.ssh) {
    selection.ssh = {
      read: sshActionIds(item, "read", true),
      run: sshActionIds(item, "run", role !== "viewer"),
      sudo: sshActionIds(item, "sudo", role !== "viewer"),
    }
  }
  return selection
}

/** Rebuild the draft from the server's unified access state. */
export function draftFromAccess(access: KeyAccess, catalog: AccessCatalog): AccessDraft {
  const items: Record<string, DraftItem> = {}
  for (const selection of access.items) {
    const item = itemById(catalog, selection.id)
    if (!item) continue
    const tools = selection.tools.filter((name) =>
      item.tools.some((tool) => tool.name === name)
    )
    if (tools.length === 0) continue
    const draft: DraftItem = { tools }
    if (item.ssh) {
      const available: Record<SshMode, Set<string>> = {
        read: new Set(sshActionIds(item, "read", true)),
        run: new Set(sshActionIds(item, "run", true)),
        sudo: new Set(sshActionIds(item, "sudo", true)),
      }
      draft.ssh = {
        read: (selection.ssh?.read ?? []).filter((id) => available.read.has(id)),
        run: (selection.ssh?.run ?? []).filter((id) => available.run.has(id)),
        sudo: (selection.ssh?.sudo ?? []).filter((id) => available.sudo.has(id)),
      }
    }
    items[selection.id] = draft
  }
  return { role: access.role, items }
}

function cloneDraft(draft: AccessDraft): AccessDraft {
  const items: Record<string, DraftItem> = {}
  for (const [id, item] of Object.entries(draft.items)) {
    items[id] = {
      tools: [...item.tools],
      ...(item.ssh
        ? {
            ssh: {
              read: [...item.ssh.read],
              run: [...item.ssh.run],
              sudo: [...item.ssh.sudo],
            },
          }
        : {}),
    }
  }
  return { role: draft.role, items }
}

function withItem(
  draft: AccessDraft,
  id: string,
  item: DraftItem | null
): AccessDraft {
  const next = cloneDraft(draft)
  if (item) next.items[id] = item
  else delete next.items[id]
  return next
}

/** Body for POST /api/keys (access) and PUT /api/keys/:id/access. */
export function toAccessBody(
  draft: AccessDraft,
  catalog: AccessCatalog
): AccessBody {
  const items: AccessBody["items"] = []
  for (const item of catalog.items) {
    const selection = draft.items[item.id]
    if (!selection) continue
    let tools = selection.tools.filter(
      (name) =>
        item.tools.some((tool) => tool.name === name) &&
        (draft.role !== "viewer" ||
          item.tools.find((tool) => tool.name === name)?.effect === "read")
    )
    if (item.ssh) {
      const actions: DraftSshActions = { read: [], run: [], sudo: [] }
      for (const mode of SSH_MODES) {
        const toolName = SSH_MODE_TOOL[mode]
        if (!tools.includes(toolName)) continue
        const available = sshActionIds(item, mode, true)
        const picked =
          selection.ssh?.[mode] !== undefined
            ? selection.ssh[mode].filter((id) => available.includes(id))
            : available
        if (picked.length === 0) continue
        actions[mode] = picked
      }
      tools = tools.filter((name) => {
        const mode = SSH_MODES.find((entry) => SSH_MODE_TOOL[entry] === name)
        return mode === undefined || actions[mode].length > 0
      })
      if (tools.length === 0) continue
      items.push({ id: item.id, tools, ssh: actions })
    } else {
      if (tools.length === 0) continue
      items.push({ id: item.id, tools })
    }
  }
  return { role: draft.role, items }
}

/** Tick or untick a device. "indeterminate" clicks select everything. */
export function toggleItem(
  draft: AccessDraft,
  catalog: AccessCatalog,
  itemId: string,
  nextChecked: boolean
): AccessDraft {
  const item = itemById(catalog, itemId)
  if (!item) return draft
  if (!nextChecked) return withItem(draft, itemId, null)
  const selection = fullSelection(item, draft.role)
  return selection ? withItem(draft, itemId, selection) : draft
}

export function selectAll(
  draft: AccessDraft,
  catalog: AccessCatalog
): AccessDraft {
  const items: Record<string, DraftItem> = {}
  for (const item of catalog.items) {
    if (!item.available) continue
    const selection = fullSelection(item, draft.role)
    if (selection) items[item.id] = selection
  }
  return { role: draft.role, items }
}

export function selectNone(draft: AccessDraft): AccessDraft {
  return { role: draft.role, items: {} }
}

/** Tick or untick one tool inside an already selected device. */
export function setItemTool(
  draft: AccessDraft,
  catalog: AccessCatalog,
  itemId: string,
  toolName: string,
  nextChecked: boolean
): AccessDraft {
  const item = itemById(catalog, itemId)
  if (!item) return draft
  const current = draft.items[itemId] ?? { tools: [] }
  const tool = item.tools.find((entry) => entry.name === toolName)
  if (!tool) return draft
  if (nextChecked && draft.role === "viewer" && tool.effect === "write") return draft

  const tools = nextChecked
    ? [...new Set([...current.tools, toolName])]
    : current.tools.filter((name) => name !== toolName)
  let next: DraftItem = { tools, ...(current.ssh ? { ssh: current.ssh } : {}) }

  if (item.ssh) {
    const mode = SSH_MODES.find((entry) => SSH_MODE_TOOL[entry] === toolName)
    if (mode) {
      const actions: DraftSshActions = {
        read: [...(current.ssh?.read ?? [])],
        run: [...(current.ssh?.run ?? [])],
        sudo: [...(current.ssh?.sudo ?? [])],
      }
      actions[mode] = nextChecked
        ? sshActionIds(item, mode, draft.role !== "viewer" || mode === "read")
        : []
      const ssh: DraftSshActions = {
        read: current.ssh?.read ?? [],
        run: current.ssh?.run ?? [],
        sudo: current.ssh?.sudo ?? [],
      }
      ssh[mode] = actions[mode]
      next = { tools, ssh }
    } else {
      next = {
        tools,
        ssh: {
          read: current.ssh?.read ?? [],
          run: current.ssh?.run ?? [],
          sudo: current.ssh?.sudo ?? [],
        },
      }
    }
  }

  if (next.tools.length === 0) return withItem(draft, itemId, null)
  return withItem(draft, itemId, next)
}

/** Tick or untick one SSH action. Ticking the first action picks its mode tool. */
export function setSshAction(
  draft: AccessDraft,
  catalog: AccessCatalog,
  itemId: string,
  mode: SshMode,
  actionId: string,
  nextChecked: boolean
): AccessDraft {
  const item = itemById(catalog, itemId)
  if (!item || !item.ssh) return draft
  if (nextChecked && draft.role === "viewer" && mode !== "read") return draft
  const current: DraftItem = draft.items[itemId] ?? {
    tools: [],
    ssh: { read: [], run: [], sudo: [] },
  }
  const ssh: DraftSshActions = {
    read: [...(current.ssh?.read ?? [])],
    run: [...(current.ssh?.run ?? [])],
    sudo: [...(current.ssh?.sudo ?? [])],
  }
  const currentMode = ssh[mode]
  ssh[mode] = nextChecked
    ? [...new Set([...currentMode, actionId])]
    : currentMode.filter((id) => id !== actionId)

  const modeTool = SSH_MODE_TOOL[mode]
  const tools = new Set(current.tools)
  if (ssh[mode].length > 0) tools.add(modeTool)
  else tools.delete(modeTool)

  if (tools.size === 0) return withItem(draft, itemId, null)
  return withItem(draft, itemId, { tools: [...tools], ssh })
}

/**
 * Change Can view / Can control. Switching to Can view removes every tool
 * that changes things, so the server never has to reject the draft.
 */
export function changeRole(
  draft: AccessDraft,
  catalog: AccessCatalog,
  role: Role
): { draft: AccessDraft; droppedTitles: string[] } {
  if (draft.role === role) return { draft, droppedTitles: [] }
  const droppedTitles: string[] = []
  const next = cloneDraft({ role, items: {} })
  for (const [id, selection] of Object.entries(draft.items)) {
    const item = itemById(catalog, id)
    if (!item) continue
    const allowed = new Set(applicableTools(item, role).map((tool) => tool.name))
    const kept = selection.tools.filter((name) => allowed.has(name))
    for (const name of selection.tools) {
      if (allowed.has(name)) continue
      const title = item.tools.find((tool) => tool.name === name)?.title
      if (title) droppedTitles.push(title)
    }
    if (kept.length === 0) continue
    const ssh: DraftSshActions | undefined = item.ssh
      ? {
          read: [...(selection.ssh?.read ?? [])],
          run: role === "viewer" ? [] : [...(selection.ssh?.run ?? [])],
          sudo: role === "viewer" ? [] : [...(selection.ssh?.sudo ?? [])],
        }
      : undefined
    next.items[id] = ssh ? { tools: kept, ssh } : { tools: kept }
  }
  return { draft: next, droppedTitles: [...new Set(droppedTitles)] }
}

export interface ItemCheckState {
  selected: boolean
  state: boolean | "indeterminate"
  chosen: number
  total: number
}

export function itemCheckState(
  draft: AccessDraft,
  item: CatalogItem
): ItemCheckState {
  const applicable = applicableTools(item, draft.role)
  const selection = draft.items[item.id]
  const chosen = selection
    ? applicable.filter((tool) => selection.tools.includes(tool.name)).length
    : 0
  if (!selection || chosen === 0) {
    return { selected: false, state: false, chosen: 0, total: applicable.length }
  }
  return {
    selected: true,
    state: chosen === applicable.length ? true : "indeterminate",
    chosen,
    total: applicable.length,
  }
}

function sshActionCount(item: CatalogItem): number {
  if (!item.ssh) return 0
  return SSH_MODES.reduce(
    (sum, mode) => sum + item.ssh!.actions[mode].length,
    0
  )
}

export function chosenSshActionCount(selection: DraftItem | undefined): number {
  if (!selection?.ssh) return 0
  return (
    selection.ssh.read.length +
    selection.ssh.run.length +
    selection.ssh.sudo.length
  )
}

/** "Smart home · 4 of 5 tools" / "Computer (SSH) · 3 actions". */
export function itemSubtitle(item: CatalogItem, draft: AccessDraft): string {
  if (!item.available) return `${item.type} · Not configured yet`
  if (item.ssh) {
    const total = sshActionCount(item)
    const selection = draft.items[item.id]
    const chosen = chosenSshActionCount(selection)
    const noun = pluralize(total, "action")
    if (!selection) return `${item.type} · ${total} ${noun}`
    return chosen === total
      ? `${item.type} · ${total} ${noun}`
      : `${item.type} · ${chosen} of ${total} ${noun}`
  }
  const applicable = applicableTools(item, draft.role)
  const selection = draft.items[item.id]
  const chosen = selection
    ? applicable.filter((tool) => selection.tools.includes(tool.name)).length
    : 0
  if (applicable.length === 0) {
    return `${item.type} · Needs Can control`
  }
  const noun = pluralize(applicable.length, "tool")
  if (!selection) return `${item.type} · ${applicable.length} ${noun}`
  return chosen === applicable.length
    ? `${item.type} · ${applicable.length} ${noun}`
    : `${item.type} · ${chosen} of ${applicable.length} ${noun}`
}

export interface ToolDiff {
  item: CatalogItem
  removed: ToolView[]
  added: ToolView[]
  removedActions: Record<SshMode, number>
  addedActions: Record<SshMode, number>
}

function diffDraft(
  baseline: AccessDraft,
  draft: AccessDraft,
  catalog: AccessCatalog
): {
  roleChanged: boolean
  removedItems: CatalogItem[]
  addedItems: CatalogItem[]
  tools: ToolDiff[]
} {
  const removedItems: CatalogItem[] = []
  const addedItems: CatalogItem[] = []
  const tools: ToolDiff[] = []
  const ids = new Set([
    ...Object.keys(baseline.items),
    ...Object.keys(draft.items),
  ])
  for (const id of ids) {
    const item = itemById(catalog, id)
    if (!item) continue
    const before = baseline.items[id]
    const after = draft.items[id]
    if (before && !after) removedItems.push(item)
    else if (!before && after) addedItems.push(item)
    else if (before && after) {
      const removed = item.tools.filter(
        (tool) => before.tools.includes(tool.name) && !after.tools.includes(tool.name)
      )
      const added = item.tools.filter(
        (tool) => !before.tools.includes(tool.name) && after.tools.includes(tool.name)
      )
      const removedActions: Record<SshMode, number> = { read: 0, run: 0, sudo: 0 }
      const addedActions: Record<SshMode, number> = { read: 0, run: 0, sudo: 0 }
      if (item.ssh) {
        for (const mode of SSH_MODES) {
          const was = new Set(before.ssh?.[mode] ?? [])
          const now = new Set(after.ssh?.[mode] ?? [])
          for (const action of was) if (!now.has(action)) removedActions[mode] += 1
          for (const action of now) if (!was.has(action)) addedActions[mode] += 1
        }
      }
      if (
        removed.length ||
        added.length ||
        SSH_MODES.some(
          (mode) => removedActions[mode] || addedActions[mode]
        )
      ) {
        tools.push({ item, removed, added, removedActions, addedActions })
      }
    }
  }
  return {
    roleChanged: baseline.role !== draft.role,
    removedItems,
    addedItems,
    tools,
  }
}

/** Number of discrete edits, shown in the SaveBar. */
export function countChanges(
  baseline: AccessDraft | null,
  draft: AccessDraft,
  catalog: AccessCatalog
): number {
  if (!baseline) return 0
  const diff = diffDraft(baseline, draft, catalog)
  let count = diff.roleChanged ? 1 : 0
  count += diff.removedItems.length + diff.addedItems.length
  for (const change of diff.tools) {
    count += change.removed.length + change.added.length
    for (const mode of SSH_MODES) {
      const modeTool = SSH_MODE_TOOL[mode]
      // A removed/added mode tool already counts as one change; do not count
      // each action of that mode as another.
      if (!change.removed.some((tool) => tool.name === modeTool)) {
        count += change.removedActions[mode]
      }
      if (!change.added.some((tool) => tool.name === modeTool)) {
        count += change.addedActions[mode]
      }
    }
  }
  return count
}

function lowerFirst(value: string): string {
  const trimmed = value.replace(/\.$/, "")
  return trimmed.charAt(0).toLowerCase() + trimmed.slice(1)
}

function joinAnd(values: string[]): string {
  if (values.length === 0) return ""
  if (values.length === 1) return values[0] ?? ""
  if (values.length === 2) return `${values[0]} and ${values[1]}`
  return `${values.slice(0, 2).join(", ")} and ${values.length - 2} more`
}

/** Device names in a sentence: three at most, then "and N more". */
function joinNames(values: string[]): string {
  if (values.length === 0) return ""
  if (values.length === 1) return values[0] ?? ""
  if (values.length === 2) return `${values[0]} and ${values[1]}`
  if (values.length === 3) return `${values[0]}, ${values[1]} and ${values[2]}`
  return `${values.slice(0, 3).join(", ")} and ${values.length - 3} more`
}

/**
 * One sentence naming what the pending change will stop (or start).
 * Shown in the SaveBar and in the "Access saved" toast.
 */
export function describeChanges(
  baseline: AccessDraft | null,
  draft: AccessDraft,
  catalog: AccessCatalog,
  agentName: string
): string {
  if (!baseline) return ""
  const diff = diffDraft(baseline, draft, catalog)
  const removedVerbTitles: string[] = []
  const addedVerbTitles: string[] = []
  let removedActions = 0
  let addedActions = 0
  for (const change of diff.tools) {
    removedVerbTitles.push(...change.removed.map((tool) => lowerFirst(tool.title)))
    addedVerbTitles.push(...change.added.map((tool) => lowerFirst(tool.title)))
    for (const mode of SSH_MODES) {
      removedActions += change.removedActions[mode]
      addedActions += change.addedActions[mode]
    }
  }

  if (diff.roleChanged && draft.role === "viewer") {
    return `${agentName} will only be able to look, not act.`
  }
  if (removedVerbTitles.length > 0) {
    return `${agentName} will no longer be able to ${joinAnd(removedVerbTitles)}.`
  }
  if (diff.removedItems.length > 0) {
    return `${agentName} will no longer be able to use ${joinAnd(
      diff.removedItems.map((item) => item.name)
    )}.`
  }
  if (removedActions > 0) {
    return `${agentName} will no longer be able to run ${pluralize(
      removedActions,
      "SSH action"
    )}.`
  }
  if (addedVerbTitles.length > 0) {
    return `${agentName} will be able to ${joinAnd(addedVerbTitles)}.`
  }
  if (diff.addedItems.length > 0) {
    return `${agentName} will be able to use ${joinAnd(
      diff.addedItems.map((item) => item.name)
    )}.`
  }
  if (addedActions > 0) {
    return `${agentName} will be able to run ${pluralize(
      addedActions,
      "more SSH action"
    )}.`
  }
  if (diff.roleChanged) {
    return `${agentName} will be able to act on its devices.`
  }
  return "The new access will apply immediately."
}

/** The live summary sentence under the editor. */
export function summarySentence(
  draft: AccessDraft,
  catalog: AccessCatalog,
  agentName: string
): string {
  const selected = catalog.items.filter((item) => draft.items[item.id])
  if (selected.length === 0) {
    return `${agentName} can't use any devices yet. Tick the ones it should reach.`
  }
  const tools = new Set<string>()
  for (const item of selected) {
    for (const name of draft.items[item.id]?.tools ?? []) tools.add(name)
  }
  const verb = draft.role === "viewer" ? "view" : "control"
  const names = selected.map((item) => item.name)
  if (selected.length === 1) {
    return `${agentName} can ${verb} ${names[0]} with ${countLabel(
      tools.size,
      "tool"
    )}.`
  }
  return `${agentName} can ${verb} ${selected.length} devices with ${countLabel(
    tools.size,
    "tool"
  )}: ${joinNames(names)}.`
}

/** "Can control · 3 devices" for the agents list. */
export function listAccessSummary(
  access: KeyAccess | undefined,
  catalog: AccessCatalog | undefined
): string {
  if (!access || !catalog) return "Loading access…"
  const roleLabel = access.role === "viewer" ? "Can view" : "Can control"
  const items = access.items
    .map((selection: AccessSelection) => catalog.items.find((item) => item.id === selection.id))
    .filter((item): item is CatalogItem => Boolean(item))
  if (items.length === 0) return "No access yet"
  if (items.length === 1) return `${roleLabel} · ${items[0]?.name ?? "1 device"}`
  return `${roleLabel} · ${items.length} devices`
}

/** "ofo_key_1f3a9…v2Lp8sT" — masked in the one-time token field. */
export function maskToken(token: string): string {
  if (token.length <= 24) return token
  return `${token.slice(0, 15)}…${token.slice(-6)}`
}

export function toolTitleMap(catalog: AccessCatalog): Map<string, string> {
  const titles = new Map<string, string>()
  for (const item of catalog.items) {
    for (const tool of item.tools) {
      if (!titles.has(tool.name)) titles.set(tool.name, tool.title)
    }
  }
  return titles
}

export interface ToolGroup {
  type: string
  tools: Array<{ tool: ToolView; itemIds: string[] }>
}

/** Fine-tune groups: every tool, grouped by device type. */
export function groupToolsByType(catalog: AccessCatalog): ToolGroup[] {
  const groups: ToolGroup[] = []
  const byType = new Map<string, ToolGroup>()
  for (const item of catalog.items) {
    let group = byType.get(item.type)
    if (!group) {
      group = { type: item.type, tools: [] }
      byType.set(item.type, group)
      groups.push(group)
    }
    for (const tool of item.tools) {
      let entry = group.tools.find((candidate) => candidate.tool.name === tool.name)
      if (!entry) {
        entry = { tool, itemIds: [] }
        group.tools.push(entry)
      }
      if (!entry.itemIds.includes(item.id)) entry.itemIds.push(item.id)
    }
  }
  return groups
}

export interface GroupToolState {
  state: boolean | "indeterminate"
  /** Selected devices of this type that have the tool. */
  selectedItems: number
}

export function groupToolState(
  draft: AccessDraft,
  tool: ToolView,
  itemIds: string[]
): GroupToolState {
  const selected = itemIds
    .map((id) => draft.items[id])
    .filter((selection): selection is DraftItem => Boolean(selection))
  if (selected.length === 0) {
    return { state: false, selectedItems: 0 }
  }
  const chosen = selected.filter((selection) =>
    selection.tools.includes(tool.name)
  ).length
  return {
    state:
      chosen === 0 ? false : chosen === selected.length ? true : "indeterminate",
    selectedItems: selected.length,
  }
}

/** Toggle a fine-tune tool for every selected device of that type. */
export function setGroupTool(
  draft: AccessDraft,
  catalog: AccessCatalog,
  tool: ToolView,
  itemIds: string[],
  nextChecked: boolean
): AccessDraft {
  let next = draft
  for (const id of itemIds) {
    if (!next.items[id]) continue
    next = setItemTool(next, catalog, id, tool.name, nextChecked)
  }
  return next
}
