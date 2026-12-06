import { useEffect, useRef, useSyncExternalStore } from "react"
import { queryClient } from "./query"

/**
 * Live gateway events.
 *
 * One EventSource is shared by every component that calls the hook (a module
 * singleton with reference counting), so adding a subscription in a feature
 * never opens a second connection. EventSource reconnects on its own; we add a
 * backoff for the closed case and refetch everything after a reconnect because
 * events that happened while offline were missed.
 */

export interface AuditEvent {
  id?: string
  at?: number
  tool?: string
  keyId?: string
  keyName?: string
  device?: string
  result?: "ok" | "error" | string
  error?: string
  [key: string]: unknown
}

export interface DeviceStatus {
  id: string
  online: boolean
  detail?: string
}

export type StatusEvent =
  | DeviceStatus[]
  | { devices: DeviceStatus[]; [key: string]: unknown }

export interface TunnelEvent {
  state?: string
  url?: string
  publicUrl?: string
  mcpUrl?: string
  [key: string]: unknown
}

export interface HelloEvent {
  [key: string]: unknown
}

export interface RequestsEvent {
  /** Pending count from the API contract's SSE payload. */
  count?: number
  requests?: unknown[]
  [key: string]: unknown
}

export interface KeysEvent {
  [key: string]: unknown
}

export interface EventPayloads {
  hello: HelloEvent
  audit: AuditEvent
  status: StatusEvent
  tunnel: TunnelEvent
  requests: RequestsEvent
  keys: KeysEvent
}

export type ConnectionStatus = "connecting" | "online" | "offline"

type Listener<T> = (payload: T) => void

const listeners: { [K in keyof EventPayloads]: Set<Listener<EventPayloads[K]>> } = {
  hello: new Set(),
  audit: new Set(),
  status: new Set(),
  tunnel: new Set(),
  requests: new Set(),
  keys: new Set(),
}

const statusListeners = new Set<() => void>()

let source: EventSource | null = null
let status: ConnectionStatus = "connecting"
let references = 0
let retry = 0
let retryTimer: ReturnType<typeof setTimeout> | null = null
let openedOnce = false

function setStatus(next: ConnectionStatus) {
  if (status === next) return
  status = next
  for (const listener of statusListeners) listener()
}

function invalidateFor(type: keyof EventPayloads) {
  const qc = queryClient
  switch (type) {
    case "audit":
      void qc.invalidateQueries({ queryKey: ["activity"] })
      void qc.invalidateQueries({ queryKey: ["agents"] })
      void qc.invalidateQueries({ queryKey: ["overview"] })
      break
    case "status":
      void qc.invalidateQueries({ queryKey: ["devices"] })
      void qc.invalidateQueries({ queryKey: ["overview"] })
      break
    case "tunnel":
      void qc.invalidateQueries({ queryKey: ["tunnel"] })
      void qc.invalidateQueries({ queryKey: ["overview"] })
      break
    case "requests":
      void qc.invalidateQueries({ queryKey: ["requests"] })
      void qc.invalidateQueries({ queryKey: ["overview"] })
      break
    case "keys":
      void qc.invalidateQueries({ queryKey: ["agents"] })
      void qc.invalidateQueries({ queryKey: ["overview"] })
      break
    case "hello":
      break
  }
}

function emit<K extends keyof EventPayloads>(type: K, payload: EventPayloads[K]) {
  invalidateFor(type)
  for (const listener of listeners[type]) {
    try {
      ;(listener as Listener<EventPayloads[K]>)(payload)
    } catch {
      /* a bad subscriber must not stop the stream */
    }
  }
}

function open() {
  if (source || typeof window === "undefined") return
  setStatus("connecting")
  try {
    source = new EventSource("/api/events")
  } catch {
    setStatus("offline")
    scheduleReconnect()
    return
  }

  source.addEventListener("open", () => {
    retry = 0
    setStatus("online")
    if (openedOnce) {
      // Catch up on anything missed while the connection was down.
      void queryClient.invalidateQueries()
    }
    openedOnce = true
  })

  source.addEventListener("hello", (event) => {
    setStatus("online")
    emit("hello", safeParse<HelloEvent>(event))
  })

  source.addEventListener("audit", (event) => {
    emit("audit", safeParse<AuditEvent>(event))
  })
  source.addEventListener("status", (event) => {
    emit("status", safeParse<StatusEvent>(event))
  })
  source.addEventListener("tunnel", (event) => {
    emit("tunnel", safeParse<TunnelEvent>(event))
  })
  source.addEventListener("requests", (event) => {
    emit("requests", safeParse<RequestsEvent>(event))
  })
  source.addEventListener("keys", (event) => {
    emit("keys", safeParse<KeysEvent>(event))
  })

  source.addEventListener("error", () => {
    setStatus("offline")
    if (source?.readyState === EventSource.CLOSED) {
      closeSource()
      scheduleReconnect()
    }
  })
}

function safeParse<T>(event: MessageEvent<string>): T {
  try {
    return JSON.parse(event.data) as T
  } catch {
    return {} as T
  }
}

function scheduleReconnect() {
  if (retryTimer || references === 0) return
  const delay = Math.min(30_000, 1_000 * 2 ** retry)
  retry += 1
  retryTimer = setTimeout(() => {
    retryTimer = null
    if (references > 0) open()
  }, delay)
}

function closeSource() {
  if (!source) return
  source.close()
  source = null
}

function acquire() {
  references += 1
  if (references === 1) open()
}

function release() {
  references = Math.max(0, references - 1)
  if (references === 0) {
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
    closeSource()
    setStatus("connecting")
  }
}

function subscribeStatus(listener: () => void) {
  statusListeners.add(listener)
  return () => statusListeners.delete(listener)
}

export function subscribeToEvent<K extends keyof EventPayloads>(
  type: K,
  listener: Listener<EventPayloads[K]>
): () => void {
  listeners[type].add(listener)
  return () => listeners[type].delete(listener)
}

export interface EventStream {
  status: ConnectionStatus
  /** Subscribe to one typed event. Returns an unsubscribe function. */
  subscribe: typeof subscribeToEvent
  reconnect: () => void
}

export function useEventStream(): EventStream {
  useEffect(() => {
    acquire()
    return release
  }, [])

  const connection = useSyncExternalStore(
    subscribeStatus,
    () => status,
    () => "connecting" as ConnectionStatus
  )

  return {
    status: connection,
    subscribe: subscribeToEvent,
    reconnect() {
      closeSource()
      retry = 0
      setStatus("connecting")
      if (references > 0) open()
    },
  }
}

/** Subscribe to one live event for the lifetime of a component. */
export function useEventSubscription<K extends keyof EventPayloads>(
  type: K,
  handler: Listener<EventPayloads[K]>
) {
  const handlerRef = useRef(handler)
  handlerRef.current = handler

  useEffect(() => {
    return subscribeToEvent(type, (payload) => handlerRef.current(payload))
  }, [type])
}
