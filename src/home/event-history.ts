import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import { dirname } from "node:path"
import type {
  HomeAssistantConfig,
  ToolDefinition,
} from "../types.ts"
import {
  HomeToolError,
  requireHome,
  type HomeEventHistory,
  type HomeTarget,
} from "./contract.ts"
import {
  num,
  numberProperty,
  schema,
  str,
  stringProperty,
} from "../tools/validate.ts"

/**
 * Bounded local history of Home Assistant `state_changed` events.
 *
 * The collector subscribes over the Home Assistant websocket, records only
 * the previous and next *state strings* for explicitly opted-in entity
 * targets (`events: true`), and persists at most {@link HOME_EVENT_MAX_COUNT}
 * events spanning the last {@link HOME_EVENT_RETENTION_MS}. Attributes and
 * whole websocket payloads are never retained or logged.
 *
 * Every stored record is also bound internally to its original source — a
 * hash of the Home Assistant instance identity plus the entity id — which is
 * never exposed in tool output. `recent()` only returns records whose source
 * still matches the current target directory and Home Assistant pairing, so
 * removing a target, remapping its id to a different entity, or re-pairing a
 * different Home Assistant instance can never make old records readable
 * through a new grant.
 */

export const HOME_EVENT_MAX_COUNT = 1000
export const HOME_EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const HOME_EVENT_MAX_STATE_LENGTH = 100
/** Deadline from starting a connection attempt until the subscription is
 * acknowledged. A socket that never connects/authenticates/subscribes is
 * failed and retried with backoff instead of stalling collection. */
export const HOME_EVENT_HANDSHAKE_TIMEOUT_MS = 8000

const MAX_MESSAGE_LENGTH = 128 * 1024
const MAX_TARGET_ID_LENGTH = 200
const MAX_ENTITY_ID_LENGTH = 200
const ENTITY_ID_PATTERN = /^[a-z0-9_]+\.[a-z0-9_]+$/i
const SOURCE_ID_PATTERN = /^v1:[0-9a-f]{64}$/
const PERSISTED_VERSION = 2
const BASE_RECONNECT_DELAY_MS = 1000
const MAX_RECONNECT_DELAY_MS = 30_000
const MAX_RECONNECT_ATTEMPT = 10
const MAX_PERSISTED_BYTES = 2 * 1024 * 1024

const DEFAULT_SINCE_MS = 24 * 60 * 60 * 1000
const DEFAULT_LIMIT = 50
const MAX_TOOL_LIMIT = 100

/** The subset of a websocket this collector needs. Node's global
 * `WebSocket` satisfies it structurally. */
export interface HomeEventSocketEvent {
  type?: string
  /** Message payload (`MessageEvent.data`); ignored unless it is text. */
  data?: unknown
}

export interface HomeEventSocketLike {
  send(data: string): void
  close(): void
  addEventListener?: (
    type: string,
    listener: (event: HomeEventSocketEvent) => void
  ) => void
  removeEventListener?: (
    type: string,
    listener: (event: HomeEventSocketEvent) => void
  ) => void
  onopen?: ((event: HomeEventSocketEvent) => void) | null
  onmessage?: ((event: HomeEventSocketEvent) => void) | null
  onclose?: ((event: HomeEventSocketEvent) => void) | null
  onerror?: ((event: HomeEventSocketEvent) => void) | null
}

export type HomeEventSocketFactory = (url: string) => HomeEventSocketLike

export interface CreateHomeEventStoreOptions {
  /** Local JSON file for bounded persisted events. Empty disables persistence. */
  path: string
  /** Currently configured Home Assistant connection, read fresh on every
   * (re)connect. `null` (or a blank url/token) means no network activity. */
  homeAssistant: () => HomeAssistantConfig | null
  /** Currently configured targets, read fresh on every (re)connect. Only
   * `kind: "entity"` targets with `events: true` are collected. */
  targets: () => readonly HomeTarget[]
  now: () => number
  /** Injectable socket factory (used by tests with a local fake). Defaults
   * to Node's global `WebSocket`. */
  socketFactory?: HomeEventSocketFactory
}

/**
 * `HomeEventHistory` plus coverage evidence for the current subscription.
 * `gapSince` is preserved across a successful reconnect (it remains the most
 * recent disconnection/service start), so it is not erased when collection
 * resumes; `observedSince` is the start of the current uninterrupted
 * subscription — set at subscription acknowledgement, `null` while
 * disconnected/connecting. A queried window beginning at or after
 * `observedSince` (within retention) was fully observed; earlier windows
 * may be missing events. Structurally compatible with the shared
 * `HomeEventHistory` contract type.
 */
export type HomeEventHistoryWithCoverage = HomeEventHistory & {
  observedSince: number | null
}

export interface HomeEventStore {
  /** Re-read the current Home Assistant pairing and target directory.
   * Call after any Home config or Home Assistant pairing write, and once at
   * startup with the authoritative directory: connects when newly eligible,
   * prunes records whose internal source no longer matches the current
   * directory/pairing, closes obsolete sockets without retrying them, stays
   * idle when nothing is configured, and restarts a stopped store. Safe to
   * call repeatedly; it never throws for bad configuration or sockets. */
  refresh(): void
  /** Cancel any pending reconnect, close the socket, and record the gap. */
  stop(): void
  recent(
    targetIds: readonly string[],
    since: number,
    limit: number
  ): HomeEventHistoryWithCoverage
}

interface StoredEvent {
  targetId: string
  at: number
  from: string
  to: string
  /** Internal-only source binding (HA instance identity + entity id hash).
   * Persisted so records survive restart bound to their source, but never
   * returned by `recent()` or the tool. */
  source: string
  seq: number
}

type Phase = "idle" | "connecting" | "authenticating" | "subscribing" | "connected"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function boundedState(value: unknown): string | null {
  if (typeof value === "string") {
    return value.length <= HOME_EVENT_MAX_STATE_LENGTH ? value : null
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  if (typeof value === "boolean") return String(value)
  return null
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value === "string" && value) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  if (typeof value === "number" && Number.isFinite(value)) return value
  return null
}

function eligibleEntityMap(
  targets: readonly HomeTarget[]
): Map<string, string> {
  const byEntityId = new Map<string, string>()
  if (!Array.isArray(targets)) return byEntityId
  const seenTargetIds = new Set<string>()
  for (const target of targets as unknown[]) {
    if (!isRecord(target)) continue
    if (target.kind !== "entity" || target.events !== true) continue
    const targetId = target.id
    const entityId = target.entityId
    if (
      typeof targetId !== "string" ||
      targetId.length < 1 ||
      targetId.length > MAX_TARGET_ID_LENGTH ||
      typeof entityId !== "string" ||
      entityId.length < 1 ||
      entityId.length > MAX_ENTITY_ID_LENGTH ||
      !ENTITY_ID_PATTERN.test(entityId)
    ) {
      continue
    }
    if (seenTargetIds.has(targetId) || byEntityId.has(entityId)) continue
    seenTargetIds.add(targetId)
    byEntityId.set(entityId, targetId)
  }
  return byEntityId
}

interface ResolvedHomeAssistant {
  url: string
  token: string
  /** Pairing identity derived from the websocket url plus the pairing's
   * `createdAt` epoch. A token-only rotation keeps the same identity (the
   * same instance); re-pairing (a new `createdAt`) or pointing at another
   * url is a different source. The token itself is never part of it. */
  identity: string
}

function sourceIdFor(haIdentity: string, entityId: string): string {
  const digest = createHash("sha256")
    .update(haIdentity)
    .update("\0")
    .update(entityId)
    .digest("hex")
  return `v1:${digest}`
}

function resolveHomeAssistant(
  config: HomeAssistantConfig | null
): ResolvedHomeAssistant | null {
  if (!config || typeof config.url !== "string" || typeof config.token !== "string") {
    return null
  }
  const token = config.token.trim()
  const rawUrl = config.url.trim()
  if (!token || !rawUrl) return null
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  const protocol =
    parsed.protocol === "http:" || parsed.protocol === "ws:"
      ? "ws:"
      : parsed.protocol === "https:" || parsed.protocol === "wss:"
        ? "wss:"
        : null
  if (!protocol) return null
  parsed.protocol = protocol
  parsed.username = ""
  parsed.password = ""
  parsed.search = ""
  parsed.hash = ""
  const pathname = parsed.pathname.replace(/\/+$/, "")
  parsed.pathname = pathname.endsWith("/api/websocket")
    ? pathname
    : `${pathname}/api/websocket`
  const url = parsed.toString()
  const createdAt =
    typeof config.createdAt === "number" && Number.isFinite(config.createdAt)
      ? config.createdAt
      : 0
  return { url, token, identity: `${url}\0${createdAt}` }
}

function defaultSocketFactory(url: string): HomeEventSocketLike {
  const ctor = (globalThis as { WebSocket?: unknown }).WebSocket
  if (typeof ctor !== "function") {
    throw new Error("WebSocket is not available in this runtime")
  }
  const socket = new (ctor as new (url: string) => unknown)(url)
  return socket as HomeEventSocketLike
}

function messageText(data: unknown): string | null {
  if (typeof data === "string") return data
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(data)
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(
      data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
    )
  }
  return null
}

export function createHomeEventStore(
  options: CreateHomeEventStoreOptions
): HomeEventStore {
  const path = typeof options.path === "string" ? options.path : ""
  const socketFactory = options.socketFactory ?? defaultSocketFactory

  function safeNow(): number {
    let value: number
    try {
      value = options.now()
    } catch {
      return Date.now()
    }
    return typeof value === "number" && Number.isFinite(value) ? value : Date.now()
  }

  function safeConfig(): ResolvedHomeAssistant | null {
    let config: HomeAssistantConfig | null
    try {
      config = options.homeAssistant()
    } catch {
      return null
    }
    return resolveHomeAssistant(config)
  }

  function safeEligible(): Map<string, string> {
    let targets: readonly HomeTarget[]
    try {
      targets = options.targets()
    } catch {
      return new Map()
    }
    return eligibleEntityMap(targets)
  }

  let events: StoredEvent[] = []
  let nextSeq = 0
  let evictedThrough: number | null = null
  // Most recent disconnection (or service start). Preserved across a
  // successful reconnect so missing history is never silently erased.
  let gapSince: number | null = safeNow()
  // Start of the current uninterrupted subscription (ack time); null while
  // disconnected or still connecting/authenticating/subscribing.
  let observedSince: number | null = null
  let connected = false
  let phase: Phase = "idle"
  let stopped = false

  let socket: HomeEventSocketLike | null = null
  let socketDead = true
  let generation = 0
  let authSent = false
  let subscribeId: number | null = null
  let nextMessageId = 1
  let activeKey: string | null = null
  let activeToken: string | null = null
  let activeEligible = new Map<string, string>()
  let activeSourceByEntity = new Map<string, string>()
  let lastKnown = new Map<string, string>()

  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let handshakeTimer: ReturnType<typeof setTimeout> | null = null
  let reconnectAttempt = 0
  let scheduledKey: string | null = null

  function pruneEvents(nowMs: number): void {
    const cutoff = nowMs - HOME_EVENT_RETENTION_MS
    events = events
      .filter((event) => event.at >= cutoff)
      .sort((a, b) => a.at - b.at || a.seq - b.seq)
    if (events.length > HOME_EVENT_MAX_COUNT) {
      const overflow = events.length - HOME_EVENT_MAX_COUNT
      evictedThrough = Math.max(evictedThrough ?? 0, events[overflow - 1].at)
      events = events.slice(overflow)
    }
  }

  interface SourceDirectory {
    resolved: ResolvedHomeAssistant | null
    byTarget: Map<string, string>
    byEntity: Map<string, { targetId: string; source: string }>
  }

  function directoryFor(
    resolved: ResolvedHomeAssistant | null,
    eligible: Map<string, string>
  ): SourceDirectory {
    const byTarget = new Map<string, string>()
    const byEntity = new Map<string, { targetId: string; source: string }>()
    if (resolved) {
      for (const [entityId, targetId] of eligible) {
        const source = sourceIdFor(resolved.identity, entityId)
        byTarget.set(targetId, source)
        byEntity.set(entityId, { targetId, source })
      }
    }
    return { resolved, byTarget, byEntity }
  }

  function currentDirectory(): SourceDirectory {
    return directoryFor(safeConfig(), safeEligible())
  }

  function rebuildLastKnown(): void {
    lastKnown = new Map()
    for (const event of events) lastKnown.set(event.targetId, event.to)
  }

  /** Drop stored records that are not bound to the given current directory.
   * Returns true when anything was dropped (callers then persist). */
  function pruneToDirectory(byTarget: ReadonlyMap<string, string>): boolean {
    const retained = events.filter(
      (event) => byTarget.get(event.targetId) === event.source
    )
    if (retained.length === events.length) return false
    events = retained
    rebuildLastKnown()
    return true
  }

  function persist(): void {
    if (!path) return
    const temporaryPath = `${path}.${randomUUID()}.tmp`
    try {
      pruneEvents(safeNow())
      const text = JSON.stringify({
        version: PERSISTED_VERSION,
        gapSince,
        evictedThrough,
        events: events.map((event) => ({
          targetId: event.targetId,
          at: event.at,
          from: event.from,
          to: event.to,
          source: event.source,
        })),
      })
      const directory = dirname(path)
      if (directory && directory !== ".") {
        mkdirSync(directory, { recursive: true, mode: 0o700 })
      }
      writeFileSync(temporaryPath, text, { mode: 0o600, flag: "wx" })
      renameSync(temporaryPath, path)
    } catch {
      // Persistence is best-effort: in-memory history keeps working and the
      // next change retries. File contents are never logged.
      try { rmSync(temporaryPath, { force: true }) } catch { /* best effort */ }
    }
  }

  function load(): void {
    const startedAt = safeNow()
    gapSince = startedAt
    lastKnown = new Map()
    if (!path) return
    let raw: string
    let fd: number | undefined
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const info = fstatSync(fd)
      if (!info.isFile() || info.size > MAX_PERSISTED_BYTES) return
      raw = readFileSync(fd, "utf8")
    } catch {
      return
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
    if (raw.length > MAX_PERSISTED_BYTES) return
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    // Only source-bound (v2) records are accepted. Anything else — including
    // pre-source records keyed only by a reusable targetId — is dropped so it
    // can never become readable through a later grant.
    if (
      !isRecord(parsed) ||
      parsed.version !== PERSISTED_VERSION ||
      !Array.isArray(parsed.events)
    ) {
      return
    }
    const persistedGap = finiteNumber(parsed.gapSince)
    evictedThrough = finiteNumber(parsed.evictedThrough)
    const cutoff = startedAt - HOME_EVENT_RETENTION_MS
    const candidates: Array<{ event: StoredEvent; index: number }> = []
    parsed.events.forEach((entry, index) => {
      if (!isRecord(entry)) return
      const { targetId, at, source } = entry
      const from = boundedState(entry.from)
      const to = boundedState(entry.to)
      if (
        typeof targetId !== "string" ||
        targetId.length < 1 ||
        targetId.length > MAX_TARGET_ID_LENGTH ||
        from === null ||
        to === null ||
        typeof source !== "string" ||
        !SOURCE_ID_PATTERN.test(source) ||
        typeof at !== "number" ||
        !Number.isFinite(at) ||
        at < cutoff
      ) {
        return
      }
      candidates.push({ event: { targetId, at, from, to, source, seq: 0 }, index })
    })
    candidates.sort((a, b) => a.event.at - b.event.at || a.index - b.index)
    const overflow = candidates.length - HOME_EVENT_MAX_COUNT
    if (overflow > 0) {
      evictedThrough = Math.max(evictedThrough ?? 0, candidates[overflow - 1].event.at)
    }
    const retained = candidates.slice(-HOME_EVENT_MAX_COUNT)
    events = retained.map((candidate, seq) => ({ ...candidate.event, seq }))
    nextSeq = events.length
    for (const event of events) lastKnown.set(event.targetId, event.to)
    // Preserve the most recent gap across restart. Files from a run that
    // ended connected have a numeric last-disconnect gap; only a missing/
    // invalid one (e.g. an older file that persisted null) falls back to
    // this service start. `observedSince` is deliberately not persisted:
    // restarted coverage only begins at the next subscription ack.
    gapSince = persistedGap !== null && persistedGap >= 0 ? persistedGap : startedAt
  }

  load()

  function connectionKey(
    resolved: ResolvedHomeAssistant,
    eligible: Map<string, string>
  ): string {
    const pairs = [...eligible.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([entityId, targetId]) => `${entityId}=${targetId}`)
      .join(",")
    // The pairing identity (url + createdAt) and the token participate only
    // in this in-memory comparison key, so a re-pairing or token rotation
    // forces a fresh connection. Neither is persisted or logged.
    return `${resolved.identity}\0${resolved.token}\0${pairs}`
  }

  function pruneLastKnown(eligible: Map<string, string>): void {
    const allowed = new Set(eligible.values())
    for (const targetId of [...lastKnown.keys()]) {
      if (!allowed.has(targetId)) lastKnown.delete(targetId)
    }
  }

  function cancelReconnectTimer(): void {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    scheduledKey = null
  }

  function unrefTimer(timer: ReturnType<typeof setTimeout> | null): void {
    const candidate = timer as { unref?: () => void } | null
    if (candidate && typeof candidate.unref === "function") candidate.unref()
  }

  function clearHandshakeTimer(): void {
    if (handshakeTimer !== null) {
      clearTimeout(handshakeTimer)
      handshakeTimer = null
    }
  }

  /** Fail this attempt if it has not reached a subscription ack within
   * {@link HOME_EVENT_HANDSHAKE_TIMEOUT_MS} of `connect()`. Cleared on
   * success, on failure, on `stop()`, and whenever `refresh()` tears down
   * or replaces the connection (a replacement attempt arms a fresh one). */
  function armHandshakeTimer(gen: number): void {
    clearHandshakeTimer()
    handshakeTimer = setTimeout(() => {
      handshakeTimer = null
      if (stopped || gen !== generation || socketDead || phase === "connected") {
        return
      }
      handleFailure(gen)
    }, HOME_EVENT_HANDSHAKE_TIMEOUT_MS)
    unrefTimer(handshakeTimer)
  }

  function closeQuietly(value: HomeEventSocketLike | null): void {
    if (!value) return
    try {
      value.close()
    } catch {
      // The socket is already gone; its close/error path must not throw here.
    }
  }

  function recordEvent(
    targetId: string,
    at: number,
    from: string,
    to: string,
    source: string
  ): void {
    lastKnown.set(targetId, to)
    if (from === to) return
    events.push({ targetId, at, from, to, source, seq: nextSeq })
    nextSeq += 1
    pruneEvents(safeNow())
    persist()
  }

  function handleStateChanged(rawEvent: unknown): void {
    if (!isRecord(rawEvent) || rawEvent.event_type !== "state_changed") return
    if (!isRecord(rawEvent.data)) return
    const data = rawEvent.data
    const entityId = data.entity_id
    if (typeof entityId !== "string") return
    const targetId = activeEligible.get(entityId)
    if (!targetId) return
    const source = activeSourceByEntity.get(entityId)
    if (!source) return

    const oldState = isRecord(data.old_state) ? data.old_state : null
    const newState = isRecord(data.new_state) ? data.new_state : null

    let from: string
    if (oldState && typeof oldState.state === "string") {
      if (oldState.state.length > HOME_EVENT_MAX_STATE_LENGTH) return
      from = oldState.state
    } else if (oldState) {
      const converted = boundedState(oldState.state)
      from = converted ?? lastKnown.get(targetId) ?? "unknown"
    } else {
      from = lastKnown.get(targetId) ?? "unknown"
    }

    let to: string
    if (!newState) {
      // Entity removed: record the conventional terminal state. An event
      // with neither side carries no usable transition.
      if (!oldState) return
      to = "unavailable"
    } else if (typeof newState.state === "string") {
      if (newState.state.length > HOME_EVENT_MAX_STATE_LENGTH) return
      to = newState.state
    } else {
      const converted = boundedState(newState.state)
      if (converted === null) return
      to = converted
    }

    const at =
      parseTimestamp(rawEvent.time_fired) ??
      (newState ? parseTimestamp(newState.last_changed) : null) ??
      (newState ? parseTimestamp(newState.last_updated) : null) ??
      safeNow()

    // Attributes are deliberately never read beyond this point: only the
    // bounded previous/next state strings become a stored event, stamped
    // with the source snapshot taken when this connection was opened.
    recordEvent(targetId, at, from, to, source)
  }

  function scheduleReconnect(failedKey: string | null): void {
    if (stopped || reconnectTimer !== null) return
    scheduledKey = failedKey
    const delay = Math.min(
      MAX_RECONNECT_DELAY_MS,
      BASE_RECONNECT_DELAY_MS * 2 ** reconnectAttempt
    )
    reconnectAttempt = Math.min(reconnectAttempt + 1, MAX_RECONNECT_ATTEMPT)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      scheduledKey = null
      if (stopped) return
      reconnectFromTimer()
    }, delay)
    unrefTimer(reconnectTimer)
  }

  function handleFailure(gen: number): void {
    if (gen !== generation || socketDead) return
    clearHandshakeTimer()
    socketDead = true
    connected = false
    observedSince = null
    phase = "idle"
    gapSince = safeNow()
    const failedKey = activeKey
    const failedSocket = socket
    socket = null
    subscribeId = null
    activeToken = null
    activeKey = null
    persist()
    closeQuietly(failedSocket)
    scheduleReconnect(failedKey)
  }

  function sendPayload(
    gen: number,
    payload: Record<string, unknown>
  ): boolean {
    if (gen !== generation || socketDead || !socket) return false
    try {
      socket.send(JSON.stringify(payload))
      return true
    } catch {
      handleFailure(gen)
      return false
    }
  }

  function sendAuth(gen: number): void {
    if (authSent || !activeToken) return
    authSent = true
    phase = "authenticating"
    sendPayload(gen, { type: "auth", access_token: activeToken })
  }

  function handleMessage(gen: number, rawData: unknown): void {
    if (gen !== generation || socketDead) return
    const text = messageText(rawData)
    if (text === null || text.length > MAX_MESSAGE_LENGTH) return
    let message: unknown
    try {
      message = JSON.parse(text)
    } catch {
      return
    }
    if (!isRecord(message)) return

    switch (message.type) {
      case "auth_required":
        if (!authSent) sendAuth(gen)
        return
      case "auth_ok": {
        if (phase !== "connecting" && phase !== "authenticating") return
        phase = "subscribing"
        subscribeId = nextMessageId
        nextMessageId += 1
        sendPayload(gen, {
          id: subscribeId,
          type: "subscribe_events",
          event_type: "state_changed",
        })
        return
      }
      case "auth_invalid":
        handleFailure(gen)
        return
      case "result": {
        if (subscribeId === null || message.id !== subscribeId) return
        if (message.success === true) {
          clearHandshakeTimer()
          connected = true
          phase = "connected"
          // Coverage starts at this acknowledgement. The most recent gap
          // is deliberately preserved (not erased) so callers can tell a
          // fully observed window from one that merely returned no events.
          observedSince = safeNow()
          reconnectAttempt = 0
          persist()
        } else {
          handleFailure(gen)
        }
        return
      }
      case "ping": {
        const payload: Record<string, unknown> = { type: "pong" }
        if (typeof message.id === "number" || typeof message.id === "string") {
          payload.id = message.id
        }
        sendPayload(gen, payload)
        return
      }
      case "event": {
        if (phase !== "connected") return
        if (
          message.id !== undefined &&
          subscribeId !== null &&
          message.id !== subscribeId
        ) {
          return
        }
        handleStateChanged(message.event)
        return
      }
      default:
        // Every other message type is ignored by design.
        return
    }
  }

  function attachHandlers(gen: number, value: HomeEventSocketLike): void {
    const onOpen = () => {
      if (gen !== generation || socketDead) return
      if (!authSent) {
        phase = "authenticating"
        sendAuth(gen)
      }
    }
    const onMessage = (event: HomeEventSocketEvent) => {
      handleMessage(gen, event?.data)
    }
    const onClose = () => {
      handleFailure(gen)
    }
    const onError = () => {
      handleFailure(gen)
    }
    if (typeof value.addEventListener === "function") {
      value.addEventListener("open", onOpen)
      value.addEventListener("message", onMessage)
      value.addEventListener("close", onClose)
      value.addEventListener("error", onError)
      return
    }
    value.onopen = onOpen
    value.onmessage = onMessage
    value.onclose = onClose
    value.onerror = onError
  }

  function connect(
    key: string,
    resolved: ResolvedHomeAssistant,
    eligible: Map<string, string>
  ): void {
    cancelReconnectTimer()
    clearHandshakeTimer()
    generation += 1
    const gen = generation
    observedSince = null
    activeKey = key
    activeToken = resolved.token
    activeEligible = new Map(eligible)
    const directory = directoryFor(resolved, eligible)
    activeSourceByEntity = new Map(
      [...directory.byEntity.entries()].map(([entityId, entry]) => [
        entityId,
        entry.source,
      ])
    )
    // Opening a connection under a new pairing/directory is the moment old
    // source-mismatched records are physically pruned, not just filtered.
    if (pruneToDirectory(directory.byTarget)) persist()
    authSent = false
    subscribeId = null
    nextMessageId = 1
    phase = "connecting"
    connected = false
    socketDead = false
    armHandshakeTimer(gen)

    let created: HomeEventSocketLike
    try {
      created = socketFactory(resolved.url)
    } catch {
      socket = null
      handleFailure(gen)
      return
    }
    socket = created
    try {
      attachHandlers(gen, created)
    } catch {
      handleFailure(gen)
    }
  }

  function reconnectFromTimer(): void {
    // Re-read pairing and directory at fire time: a timer scheduled for an
    // obsolete connection must never retry it after a config/pairing write.
    // (`stop()`/`refresh()` also cancel the timer itself; this re-check is
    // the backstop if cancellation raced.)
    if (stopped) return
    const resolved = safeConfig()
    const eligible = safeEligible()
    pruneLastKnown(eligible)
    if (resolved) {
      const directory = directoryFor(resolved, eligible)
      if (pruneToDirectory(directory.byTarget)) persist()
    }
    if (!resolved || eligible.size === 0) {
      activeEligible = eligible
      return
    }
    connect(connectionKey(resolved, eligible), resolved, eligible)
  }

  function disconnectIntentionally(): void {
    const wasConnected = phase === "connected"
    clearHandshakeTimer()
    generation += 1
    socketDead = true
    phase = "idle"
    connected = false
    observedSince = null
    if (wasConnected || gapSince === null) gapSince = safeNow()
    subscribeId = null
    activeToken = null
    activeKey = null
    const oldSocket = socket
    socket = null
    if (wasConnected || oldSocket) {
      persist()
      closeQuietly(oldSocket)
    }
  }

  function refresh(): void {
    stopped = false
    const resolved = safeConfig()
    const eligible = safeEligible()
    pruneLastKnown(eligible)
    // With an authoritative pairing, physically prune records bound to a
    // removed/remapped target or a previous pairing. With no pairing at
    // all there is no authoritative source, so records are only filtered
    // out by `recent()` (fail-closed) and retained in case the same
    // pairing is restored.
    if (resolved) {
      const directory = directoryFor(resolved, eligible)
      if (pruneToDirectory(directory.byTarget)) persist()
    }

    if (!resolved || eligible.size === 0) {
      cancelReconnectTimer()
      reconnectAttempt = 0
      disconnectIntentionally()
      return
    }

    const key = connectionKey(resolved, eligible)

    if (reconnectTimer !== null) {
      // Configuration is unchanged: keep waiting out the backoff instead
      // of resetting it on every refresh.
      if (scheduledKey === key) return
      cancelReconnectTimer()
      reconnectAttempt = 0
      connect(key, resolved, eligible)
      return
    }

    if (socket && !socketDead && activeKey === key) return

    if (socket && !socketDead) {
      // Replacing this connection clears its handshake deadline with it;
      // `connect()` below arms a fresh one for the new attempt.
      clearHandshakeTimer()
      generation += 1
      socketDead = true
      if (connected) gapSince = safeNow()
      phase = "idle"
      connected = false
      observedSince = null
      subscribeId = null
      activeToken = null
      activeKey = null
      const oldSocket = socket
      socket = null
      closeQuietly(oldSocket)
    }
    reconnectAttempt = 0
    connect(key, resolved, eligible)
  }

  function stop(): void {
    stopped = true
    cancelReconnectTimer()
    clearHandshakeTimer()
    const wasConnected = phase === "connected"
    generation += 1
    socketDead = true
    phase = "idle"
    connected = false
    observedSince = null
    if (wasConnected || gapSince === null) gapSince = safeNow()
    subscribeId = null
    activeToken = null
    activeKey = null
    const oldSocket = socket
    socket = null
    if (wasConnected || oldSocket || events.length) persist()
    closeQuietly(oldSocket)
  }

  function recent(
    targetIds: readonly string[],
    since: number,
    limit: number
  ): HomeEventHistoryWithCoverage {
    const nowMs = safeNow()
    const requestedSince = finiteNumber(since) ?? 0
    const retentionStart = nowMs - HOME_EVENT_RETENTION_MS
    const effectiveSince = Math.max(requestedSince, retentionStart)
    const wanted = new Set<string>()
    if (Array.isArray(targetIds)) {
      for (const targetId of targetIds) {
        if (typeof targetId === "string" && targetId) wanted.add(targetId)
      }
    }
    const boundedLimit =
      typeof limit === "number" && Number.isFinite(limit)
        ? Math.max(0, Math.min(HOME_EVENT_MAX_COUNT, Math.floor(limit)))
        : 0
    if (boundedLimit === 0 || wanted.size === 0) {
      return { events: [], connected, gapSince, observedSince, complete: false }
    }
    // Fail-closed source check against the *current* pairing/directory,
    // recomputed here rather than trusting the connection snapshot: a
    // record is readable only when its internal source still equals the
    // source now bound to that targetId. Remapped ids, removed targets,
    // disabled targets, and a changed pairing therefore expose nothing —
    // even before the next `refresh()` prunes them.
    const directory = currentDirectory()
    const matched = events.filter(
      (event) =>
        event.at >= effectiveSince &&
        wanted.has(event.targetId) &&
        directory.byTarget.get(event.targetId) === event.source
    )
    const selected = matched.slice(-boundedLimit)
    return {
      events: selected.map((event) => ({
        targetId: event.targetId,
        at: event.at,
        from: event.from,
        to: event.to,
      })),
      connected,
      gapSince,
      observedSince,
      complete: connected && observedSince !== null &&
        requestedSince >= observedSince && requestedSince >= retentionStart && requestedSince <= nowMs &&
        (evictedThrough === null || requestedSince > evictedThrough) &&
        [...wanted].every((id) => directory.byTarget.has(id)) &&
        matched.length <= boundedLimit,
    }
  }

  return { refresh, stop, recent }
}

export const tool: ToolDefinition = {
  name: "home_get_events",
  title: "See recent home changes",
  description:
    "Get recent state-change events (previous and next state only, never attributes) for configured Home Assistant entity targets that have events enabled. " +
    "History is collected locally by this gateway over a Home Assistant websocket subscription and persisted for at most 7 days (1000 events); it is not backfilled for periods when the collector was disconnected or not yet connected. " +
    "`observedSince` is the start of the current uninterrupted subscription (null while disconnected). `complete` is true only if the requested window fits the connection coverage, retention, and result limit. If false, an empty result does not prove nothing happened. " +
    "Optionally narrow by exact `room` (case-insensitive) or one `targetId`, by epoch-millisecond `since` (default the last 24 hours), and by `limit` (default 50, maximum 100).",
  effect: "read",
  tags: ["home"],
  inputSchema: schema(
    {
      room: stringProperty(
        "Only include events from eligible targets in this room. Exact room name, case-insensitive.",
        { maxLength: 100 }
      ),
      targetId: stringProperty(
        "Only include events from this eligible target id (an entity target with events enabled, in scope for the caller).",
        { maxLength: MAX_TARGET_ID_LENGTH }
      ),
      since: numberProperty(
        "Epoch milliseconds; only events at or after this time are returned. Defaults to 24 hours ago. History older than 7 days is not retained.",
        { minimum: 0, integer: true }
      ),
      limit: numberProperty(
        `Maximum events to return; the most recent matching entries are returned in chronological order (default ${DEFAULT_LIMIT}, maximum ${MAX_TOOL_LIMIT}).`,
        { minimum: 1, maximum: MAX_TOOL_LIMIT, integer: true }
      ),
    },
    []
  ),
  async run(ctx, input) {
    const home = requireHome(ctx.home)
    const nowMs =
      typeof ctx.now === "function" && Number.isFinite(ctx.now())
        ? ctx.now()
        : Date.now()

    const room = str(input, "room", { required: false, max: 100 })
    const targetId = str(input, "targetId", {
      required: false,
      max: MAX_TARGET_ID_LENGTH,
    })

    let selected = home.targets.filter(
      (target): target is Extract<HomeTarget, { kind: "entity" }> =>
        target.kind === "entity" && target.events === true
    )
    if (room) {
      const wantedRoom = room.toLowerCase()
      selected = selected.filter(
        (target) => target.room.toLowerCase() === wantedRoom
      )
    }
    if (targetId) {
      const match = selected.find((target) => target.id === targetId)
      if (!match) {
        throw new HomeToolError("unavailable", "That target is not available.")
      }
      selected = [match]
    }

    const since = num(input, "since", {
      fallback: nowMs - DEFAULT_SINCE_MS,
      integer: true,
      min: 0,
    })
    const requestedLimit = num(input, "limit", {
      fallback: DEFAULT_LIMIT,
      integer: true,
      min: 1,
    })
    const limit = Math.min(MAX_TOOL_LIMIT, requestedLimit)

    const targetIds = selected.map((target) => target.id)
    const history = home.events(targetIds, since, limit)
    if (!history || !Array.isArray(history.events)) {
      throw new HomeToolError(
        "unavailable",
        "Home event history is not available."
      )
    }

    const allowed = new Set(targetIds)
    const scopedEvents = history.events
      .filter(
        (event) =>
          event &&
          typeof event.targetId === "string" &&
          allowed.has(event.targetId)
      )
      .map((event) => ({
        targetId: event.targetId,
        at: event.at,
        from: event.from,
        to: event.to,
      }))
    const boundedEvents =
      scopedEvents.length > limit ? scopedEvents.slice(-limit) : scopedEvents

    const observedRaw = history.observedSince
    return {
      events: boundedEvents,
      connected: history.connected === true,
      gapSince:
        typeof history.gapSince === "number" &&
        Number.isFinite(history.gapSince)
          ? history.gapSince
          : null,
      observedSince:
        typeof observedRaw === "number" && Number.isFinite(observedRaw)
          ? observedRaw
          : null,
      complete: history.complete === true && scopedEvents.length <= limit,
    }
  },
}
