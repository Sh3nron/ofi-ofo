import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { HomeAssistantConfig, ToolContext } from "../types.ts"
import {
  HomeToolError,
  type HomeTarget,
} from "./contract.ts"
import { ToolInputError } from "../tools/validate.ts"
import {
  HOME_EVENT_HANDSHAKE_TIMEOUT_MS,
  createHomeEventStore,
  tool,
  type HomeEventSocketEvent,
  type HomeEventSocketLike,
  type HomeEventStore,
} from "./event-history.ts"

const TOKEN = "ha-token-for-tests"
const ROTATED_TOKEN = "ha-rotated-token-for-tests"
const T0 = Date.parse("2026-01-01T12:00:00.000Z")

type SocketListener = (event: HomeEventSocketEvent) => void

class FakeSocket implements HomeEventSocketLike {
  readonly url: string
  readonly sent: string[] = []
  closed = false
  #listeners = new Map<string, SocketListener[]>()

  constructor(url: string) {
    this.url = url
  }

  addEventListener(type: string, listener: SocketListener): void {
    const existing = this.#listeners.get(type) ?? []
    existing.push(listener)
    this.#listeners.set(type, existing)
  }

  removeEventListener(type: string, listener: SocketListener): void {
    const existing = this.#listeners.get(type) ?? []
    this.#listeners.set(
      type,
      existing.filter((candidate) => candidate !== listener)
    )
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.emit("close")
  }

  emit(type: string, data?: unknown): void {
    for (const listener of [...(this.#listeners.get(type) ?? [])]) {
      listener({ type, data })
    }
  }

  open(): void {
    this.emit("open")
  }

  message(payload: unknown): void {
    this.emit("message", typeof payload === "string" ? payload : JSON.stringify(payload))
  }

  sentJson(): Array<Record<string, unknown>> {
    return this.sent.map((entry) => JSON.parse(entry) as Record<string, unknown>)
  }
}

function haConfig(overrides: Partial<HomeAssistantConfig> = {}): HomeAssistantConfig {
  return {
    url: "http://homeassistant.local:8123",
    token: TOKEN,
    createdAt: 111,
    ...overrides,
  }
}

function entityTarget(
  overrides: Partial<Extract<HomeTarget, { kind: "entity" }>> = {}
): HomeTarget {
  return {
    id: "kitchen-light",
    name: "Kitchen light",
    room: "Kitchen",
    kind: "entity",
    entityId: "light.kitchen",
    events: true,
    ...overrides,
  } as HomeTarget
}

function doorTarget(): HomeTarget {
  return entityTarget({
    id: "front-door",
    name: "Front door",
    room: "Hallway",
    entityId: "binary_sensor.front_door",
  })
}

function defaultTargets(): HomeTarget[] {
  return [
    entityTarget(),
    doorTarget(),
    entityTarget({
      id: "disabled-light",
      name: "Disabled light",
      room: "Kitchen",
      entityId: "light.disabled",
      events: false,
    }),
    entityTarget({
      id: "bedroom-light",
      name: "Bedroom light",
      room: "Bedroom",
      entityId: "light.bedroom",
    }),
  ]
}

/** Replicates the internal source binding for seeded persisted records. */
function sourceFor(entityId: string, config: HomeAssistantConfig): string {
  const parsed = new URL(config.url)
  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:"
  const pathname = parsed.pathname.replace(/\/+$/, "")
  parsed.pathname = pathname.endsWith("/api/websocket")
    ? pathname
    : `${pathname}/api/websocket`
  const identity = `${parsed.toString()}\0${config.createdAt}`
  const digest = createHash("sha256")
    .update(identity)
    .update("\0")
    .update(entityId)
    .digest("hex")
  return `v1:${digest}`
}

interface Harness {
  dir: string
  path: string
  sockets: FakeSocket[]
  store: HomeEventStore
  config: { current: HomeAssistantConfig | null }
  targetsRef: { current: HomeTarget[] }
  now(): number
  setNow(value: number): void
  advance(ms: number): void
}

const activeHarnesses: Harness[] = []
const createdDirs: string[] = []

function makeHarness(
  options: {
    targets?: HomeTarget[]
    config?: HomeAssistantConfig | null
    now?: number
    path?: string
    socketFactory?: (url: string) => HomeEventSocketLike
  } = {}
): Harness {
  const dir = options.path
    ? join(options.path, "..")
    : mkdtempSync(join(tmpdir(), "ofi-home-events-"))
  if (!options.path) createdDirs.push(dir)
  const path = options.path ?? join(dir, "events.json")
  let currentNow = options.now ?? T0
  const sockets: FakeSocket[] = []
  const config = { current: options.config === undefined ? haConfig() : options.config }
  const targetsRef = { current: options.targets ?? defaultTargets() }
  const store = createHomeEventStore({
    path,
    homeAssistant: () => config.current,
    targets: () => targetsRef.current,
    now: () => currentNow,
    socketFactory:
      options.socketFactory ??
      ((url: string) => {
        const socket = new FakeSocket(url)
        sockets.push(socket)
        return socket
      }),
  })
  const harness: Harness = {
    dir,
    path,
    sockets,
    store,
    config,
    targetsRef,
    now: () => currentNow,
    setNow: (value) => {
      currentNow = value
    },
    advance: (ms) => {
      currentNow += ms
    },
  }
  activeHarnesses.push(harness)
  return harness
}

function driveConnected(socket: FakeSocket): void {
  socket.open()
  socket.message({ type: "auth_ok", ha_version: "2026.1" })
  socket.message({ id: 1, type: "result", success: true, result: null })
}

function stateChanged(
  entityId: string,
  from: string | null,
  to: string | null,
  at: number,
  attributes: Record<string, unknown> = {}
): Record<string, unknown> {
  const stateObject = (state: string | null) =>
    state === null
      ? null
      : {
          entity_id: entityId,
          state,
          attributes,
          last_changed: new Date(at).toISOString(),
          last_updated: new Date(at).toISOString(),
        }
  return {
    id: 1,
    type: "event",
    event: {
      event_type: "state_changed",
      data: {
        entity_id: entityId,
        old_state: stateObject(from),
        new_state: stateObject(to),
      },
      origin: "LOCAL",
      time_fired: new Date(at).toISOString(),
    },
  }
}

function readPersisted(path: string): {
  version: number
  gapSince: number | null
  events: Array<Record<string, unknown>>
} {
  return JSON.parse(readFileSync(path, "utf8")) as {
    version: number
    gapSince: number | null
    events: Array<Record<string, unknown>>
  }
}

function connectAndRecord(
  harness: Harness,
  entityId: string,
  from: string,
  to: string,
  at: number
): void {
  harness.store.refresh()
  const socket = harness.sockets[harness.sockets.length - 1]
  if (!socket) throw new Error("no socket created")
  if (socket.sentJson().length === 0) driveConnected(socket)
  socket.message(stateChanged(entityId, from, to, at))
}

beforeEach(() => {
  activeHarnesses.length = 0
  createdDirs.length = 0
})

afterEach(() => {
  vi.useRealTimers()
  for (const harness of activeHarnesses) {
    try {
      harness.store.stop()
    } catch {
      // Cleanup only.
    }
  }
  for (const dir of createdDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("no activity when nothing is configured", () => {
  it("creates no socket on construction and none for missing HA, targets, opt-in, or blank config", () => {
    vi.useFakeTimers()
    const cases: Array<{
      config: HomeAssistantConfig | null
      targets: HomeTarget[]
    }> = [
      { config: null, targets: defaultTargets() },
      { config: haConfig(), targets: [] },
      {
        config: haConfig(),
        targets: [
          entityTarget({ events: false }),
          {
            id: "evening",
            name: "Evening",
            room: "Kitchen",
            kind: "scene",
            entityId: "scene.evening",
          } as HomeTarget,
        ],
      },
      { config: haConfig({ token: "   " }), targets: defaultTargets() },
      { config: haConfig({ url: "not a url" }), targets: defaultTargets() },
      { config: haConfig({ url: "ftp://homeassistant.local:8123" }), targets: defaultTargets() },
    ]

    for (const [index, testCase] of cases.entries()) {
      const harness = makeHarness({
        config: testCase.config,
        targets: testCase.targets,
        now: T0 + index * 1000,
      })
      // Construction alone must not touch the network.
      expect(harness.sockets).toHaveLength(0)
      harness.store.refresh()
      expect(harness.sockets).toHaveLength(0)
      const history = harness.store.recent(["kitchen-light"], 0, 100)
      expect(history.events).toEqual([])
      expect(history.connected).toBe(false)
      expect(history.gapSince).toBe(T0 + index * 1000)
      vi.advanceTimersByTime(120_000)
      expect(harness.sockets).toHaveLength(0)
    }
  })

  it("survives throwing config/target getters and a throwing socket factory", () => {
    vi.useFakeTimers()
    const dir = mkdtempSync(join(tmpdir(), "ofi-home-events-"))
    createdDirs.push(dir)
    const throwingConfig = createHomeEventStore({
      path: join(dir, "a.json"),
      homeAssistant: () => {
        throw new Error("config unavailable")
      },
      targets: () => {
        throw new Error("targets unavailable")
      },
      now: () => T0,
      socketFactory: (url) => new FakeSocket(url),
    })
    activeHarnesses.push({
      dir,
      path: join(dir, "a.json"),
      sockets: [],
      store: throwingConfig,
      config: { current: null },
      targetsRef: { current: [] },
      now: () => T0,
      setNow: () => {},
      advance: () => {},
    })
    expect(() => throwingConfig.refresh()).not.toThrow()
    expect(throwingConfig.recent(["kitchen-light"], 0, 10).events).toEqual([])

    let attempts = 0
    const sockets: FakeSocket[] = []
    const flaky = createHomeEventStore({
      path: join(dir, "b.json"),
      homeAssistant: () => haConfig(),
      targets: () => defaultTargets(),
      now: () => T0,
      socketFactory: (url) => {
        attempts += 1
        if (attempts === 1) throw new Error("socket refused")
        const socket = new FakeSocket(url)
        sockets.push(socket)
        return socket
      },
    })
    activeHarnesses.push({
      dir,
      path: join(dir, "b.json"),
      sockets,
      store: flaky,
      config: { current: haConfig() },
      targetsRef: { current: defaultTargets() },
      now: () => T0,
      setNow: () => {},
      advance: () => {},
    })
    expect(() => flaky.refresh()).not.toThrow()
    expect(sockets).toHaveLength(0)
    vi.advanceTimersByTime(1000)
    expect(attempts).toBe(2)
    expect(sockets).toHaveLength(1)
  })
})

describe("websocket authentication and subscription", () => {
  it("authenticates on auth_required/open, subscribes to state_changed, answers ping, and never puts the token in the URL", () => {
    const harness = makeHarness({
      config: haConfig({ url: "https://ha.example:8123/" }),
    })
    harness.store.refresh()
    expect(harness.sockets).toHaveLength(1)
    const socket = harness.sockets[0]!
    expect(socket.url).toBe("wss://ha.example:8123/api/websocket")
    expect(socket.url).not.toContain(TOKEN)

    socket.message({ type: "auth_required", ha_version: "2026.1" })
    expect(socket.sentJson()).toEqual([{ type: "auth", access_token: TOKEN }])
    socket.open()
    expect(socket.sentJson()).toHaveLength(1)

    socket.message({ type: "auth_ok", ha_version: "2026.1" })
    expect(socket.sentJson()[1]).toEqual({
      id: 1,
      type: "subscribe_events",
      event_type: "state_changed",
    })
    expect(JSON.stringify(socket.sentJson()[1])).not.toContain(TOKEN)

    socket.message({ id: 99, type: "result", success: true, result: null })
    expect(harness.store.recent(["kitchen-light"], 0, 10).connected).toBe(false)
    expect(harness.store.recent(["kitchen-light"], 0, 10).observedSince).toBeNull()
    harness.setNow(T0 + 1000)
    socket.message({ id: 1, type: "result", success: true, result: null })
    const history = harness.store.recent(["kitchen-light"], 0, 10)
    expect(history.connected).toBe(true)
    // The service-start gap is preserved; coverage starts at the ack.
    expect(history.gapSince).toBe(T0)
    expect(history.observedSince).toBe(T0 + 1000)

    socket.message({ id: 7, type: "ping" })
    expect(socket.sentJson().at(-1)).toEqual({ type: "pong", id: 7 })
  })

  it("treats a failed subscription or auth_invalid as a disconnect with a gap", () => {
    const harness = makeHarness()
    harness.store.refresh()
    const socket = harness.sockets[0]!
    harness.setNow(T0 + 5000)
    socket.open()
    socket.message({ type: "auth_ok" })
    socket.message({ id: 1, type: "result", success: false, error: { message: "nope" } })
    let history = harness.store.recent(["kitchen-light"], 0, 10)
    expect(history.connected).toBe(false)
    expect(history.gapSince).toBe(T0 + 5000)
    expect(history.observedSince).toBeNull()
    expect(socket.closed).toBe(true)

    const second = makeHarness()
    second.store.refresh()
    const secondSocket = second.sockets[0]!
    second.setNow(T0 + 9000)
    secondSocket.open()
    secondSocket.message({ type: "auth_invalid", message: "bad token" })
    history = second.store.recent(["kitchen-light"], 0, 10)
    expect(history.connected).toBe(false)
    expect(history.gapSince).toBe(T0 + 9000)
    expect(history.observedSince).toBeNull()
  })
})

describe("recording rules", () => {
  it("records only opted-in state changes, ignores attribute-only and non-state messages, and stores no attributes", () => {
    const harness = makeHarness()
    harness.store.refresh()
    const socket = harness.sockets[0]!
    driveConnected(socket)
    const attributes = {
      friendly_name: "Kitchen",
      secret_note: "ATTRIBUTE_SECRET_MUST_NOT_BE_STORED",
      entity_picture: "/api/homeassistant/files/kitchen.jpg",
    }

    socket.message(stateChanged("light.kitchen", "off", "on", T0, attributes))
    // Attribute-only change: state strings are equal.
    socket.message(stateChanged("light.kitchen", "on", "on", T0 + 1000, {
      brightness: 42,
    }))
    // Non-state_changed event with an otherwise valid-looking payload.
    socket.message({
      id: 1,
      type: "event",
      event: {
        event_type: "call_service",
        time_fired: new Date(T0 + 2000).toISOString(),
        data: {
          entity_id: "light.kitchen",
          old_state: { entity_id: "light.kitchen", state: "on", attributes: {} },
          new_state: { entity_id: "light.kitchen", state: "off", attributes: {} },
        },
      },
    })
    socket.message(stateChanged("light.unknown", "off", "on", T0 + 3000))
    socket.message(stateChanged("light.disabled", "off", "on", T0 + 4000))
    socket.message(stateChanged("scene.evening", "off", "on", T0 + 5000))
    socket.message(
      stateChanged("binary_sensor.front_door", "off", "on", T0 + 6000, attributes)
    )
    socket.message({ id: 1, type: "result", success: true, result: null })

    const history = harness.store.recent(
      ["kitchen-light", "front-door", "disabled-light"],
      0,
      100
    )
    expect(history.events).toEqual([
      { targetId: "kitchen-light", at: T0, from: "off", to: "on" },
      { targetId: "front-door", at: T0 + 6000, from: "off", to: "on" },
    ])
    expect(Object.keys(history.events[0]!).sort()).toEqual([
      "at",
      "from",
      "targetId",
      "to",
    ])
    const exposed = JSON.stringify(history)
    expect(exposed).not.toContain("ATTRIBUTE_SECRET")
    expect(exposed).not.toContain("entity_picture")
    expect(exposed).not.toContain("light.kitchen")
    expect(exposed).not.toContain("v1:")

    const persistedText = readFileSync(harness.path, "utf8")
    if (process.platform !== "win32") expect(statSync(harness.path).mode & 0o777).toBe(0o600)
    expect(persistedText).not.toContain("ATTRIBUTE_SECRET")
    expect(persistedText).not.toContain("entity_picture")
    expect(persistedText).not.toContain("light.kitchen")
    expect(persistedText).not.toContain("homeassistant.local")
    expect(persistedText).not.toContain(TOKEN)
    expect(persistedText).toMatch(/"source":"v1:[0-9a-f]{64}"/)
  })

  it("records appearances from unknown, removals to unavailable, and drops oversized states and messages", () => {
    const harness = makeHarness()
    harness.store.refresh()
    const socket = harness.sockets[0]!
    driveConnected(socket)

    socket.message(stateChanged("light.kitchen", null, "on", T0))
    socket.message(stateChanged("light.kitchen", "on", null, T0 + 1000))
    socket.message(stateChanged("light.kitchen", "a".repeat(101), "off", T0 + 2000))
    socket.message(stateChanged("light.kitchen", "off", "b".repeat(101), T0 + 3000))
    socket.message(
      stateChanged("light.kitchen", "unavailable", "on", T0 + 4000, {
        blob: "x".repeat(200_000),
      })
    )
    socket.message(stateChanged("light.kitchen", "unavailable", "on", T0 + 5000))

    expect(harness.store.recent(["kitchen-light"], 0, 100).events).toEqual([
      { targetId: "kitchen-light", at: T0, from: "unknown", to: "on" },
      { targetId: "kitchen-light", at: T0 + 1000, from: "on", to: "unavailable" },
      { targetId: "kitchen-light", at: T0 + 5000, from: "unavailable", to: "on" },
    ])
  })
})

describe("persistence, retention, and bounds", () => {
  it("persists bounded records across restart and reports the restart gap", () => {
    const first = makeHarness()
    connectAndRecord(first, "light.kitchen", "off", "on", T0)
    connectAndRecord(first, "light.kitchen", "on", "off", T0 + 1000)
    first.setNow(T0 + 2000)
    first.store.stop()

    const second = makeHarness({ path: first.path, now: T0 + 3_600_000 })
    const history = second.store.recent(["kitchen-light"], 0, 100)
    expect(history.connected).toBe(false)
    expect(history.gapSince).toBe(T0 + 2000)
    // Restarted coverage has not begun until a subscription ack.
    expect(history.observedSince).toBeNull()
    expect(history.events).toEqual([
      { targetId: "kitchen-light", at: T0, from: "off", to: "on" },
      { targetId: "kitchen-light", at: T0 + 1000, from: "on", to: "off" },
    ])
    expect(second.sockets).toHaveLength(0)
  })

  it("starts empty on corrupt or legacy unbound files without throwing", () => {
    const corrupt = makeHarness()
    writeFileSync(corrupt.path, "not json{{{")
    const reopenedCorrupt = makeHarness({ path: corrupt.path })
    expect(() => reopenedCorrupt.store.refresh()).not.toThrow()
    expect(reopenedCorrupt.store.recent(["kitchen-light"], 0, 100).events).toEqual([])

    const legacy = makeHarness()
    writeFileSync(
      legacy.path,
      JSON.stringify({
        version: 1,
        gapSince: null,
        events: [{ targetId: "kitchen-light", at: T0, from: "off", to: "on" }],
      })
    )
    const reopenedLegacy = makeHarness({ path: legacy.path })
    // Pre-source records keyed only by targetId must never become readable.
    expect(reopenedLegacy.store.recent(["kitchen-light"], 0, 100).events).toEqual([])
  })

  it("caps persisted history at the newest 1000 records and drops records older than 7 days on load", () => {
    const config = haConfig()
    const source = sourceFor("light.kitchen", config)
    const now = T0 + 10_000
    const seeded = [
      {
        targetId: "kitchen-light",
        at: now - 8 * 24 * 60 * 60 * 1000,
        from: "off",
        to: "on",
        source,
      },
      ...Array.from({ length: 1005 }, (_item, index) => ({
        targetId: "kitchen-light",
        at: T0 + index * 10,
        from: index % 2 === 0 ? "off" : "on",
        to: index % 2 === 0 ? "on" : "off",
        source,
      })),
    ]
    const seedHarness = makeHarness({ now })
    writeFileSync(
      seedHarness.path,
      JSON.stringify({ version: 2, gapSince: now, events: seeded })
    )
    const reopened = makeHarness({ path: seedHarness.path, now })
    const history = reopened.store.recent(["kitchen-light"], 0, 1000)
    expect(history.events).toHaveLength(1000)
    expect(history.events[0]?.at).toBe(T0 + 5 * 10)
    expect(history.events.at(-1)?.at).toBe(T0 + 1004 * 10)
  })

  it("hides records past the 7-day retention window in recent()", () => {
    const harness = makeHarness()
    connectAndRecord(harness, "light.kitchen", "off", "on", T0)
    harness.advance(8 * 24 * 60 * 60 * 1000)
    expect(harness.store.recent(["kitchen-light"], 0, 100).events).toEqual([])
  })
})

describe("recent()", () => {
  it("filters by target and since, returns the most recent limit in ascending order, and returns copies", () => {
    const harness = makeHarness()
    harness.store.refresh()
    const socket = harness.sockets[0]!
    driveConnected(socket)
    socket.message(stateChanged("light.kitchen", "off", "on", T0))
    socket.message(stateChanged("binary_sensor.front_door", "off", "on", T0 + 1000))
    socket.message(stateChanged("light.kitchen", "on", "off", T0 + 2000))
    socket.message(stateChanged("light.kitchen", "off", "on", T0 + 3000))

    expect(
      harness.store.recent(["kitchen-light"], T0 + 500, 2).events
    ).toEqual([
      { targetId: "kitchen-light", at: T0 + 2000, from: "on", to: "off" },
      { targetId: "kitchen-light", at: T0 + 3000, from: "off", to: "on" },
    ])
    expect(harness.store.recent(["front-door"], 0, 100).events).toHaveLength(1)
    expect(harness.store.recent(["nope"], 0, 100).events).toEqual([])
    expect(harness.store.recent([], 0, 100).events).toEqual([])
    expect(harness.store.recent(["kitchen-light"], 0, 0).events).toEqual([])

    const first = harness.store.recent(["kitchen-light"], 0, 100)
    first.events[0]!.to = "hacked"
    expect(harness.store.recent(["kitchen-light"], 0, 100).events[0]?.to).toBe("on")
  })
})

describe("source binding", () => {
  it("does not expose history after the targetId is remapped to a different entity, and prunes it on refresh", () => {
    const harness = makeHarness()
    connectAndRecord(harness, "light.kitchen", "off", "on", T0)
    expect(harness.store.recent(["kitchen-light"], 0, 100).events).toHaveLength(1)
    const oldSocket = harness.sockets[0]!

    harness.targetsRef.current = [entityTarget({ entityId: "light.bedroom" })]
    // Filtered immediately, before any refresh.
    expect(harness.store.recent(["kitchen-light"], 0, 100).events).toEqual([])

    harness.store.refresh()
    expect(readPersisted(harness.path).events).toEqual([])
    expect(oldSocket.closed).toBe(true)
    const socket = harness.sockets.at(-1)!
    driveConnected(socket)
    socket.message(stateChanged("light.kitchen", "off", "on", T0 + 1000))
    socket.message(stateChanged("light.bedroom", "off", "on", T0 + 2000))
    expect(harness.store.recent(["kitchen-light"], 0, 100).events).toEqual([
      { targetId: "kitchen-light", at: T0 + 2000, from: "off", to: "on" },
    ])
  })

  it("does not expose history after re-pairing a different HA instance at the same URL", () => {
    const harness = makeHarness()
    connectAndRecord(harness, "light.kitchen", "off", "on", T0)
    const oldSocket = harness.sockets[0]!

    harness.config.current = haConfig({ token: ROTATED_TOKEN, createdAt: 222 })
    expect(harness.store.recent(["kitchen-light"], 0, 100).events).toEqual([])
    // Still on disk until refresh prunes it; never readable.
    expect(readPersisted(harness.path).events).toHaveLength(1)

    harness.store.refresh()
    expect(readPersisted(harness.path).events).toEqual([])
    expect(oldSocket.closed).toBe(true)
    const socket = harness.sockets.at(-1)!
    expect(socket.url).toBe(oldSocket.url)
    driveConnected(socket)
    expect(socket.sentJson()).toContainEqual({
      type: "auth",
      access_token: ROTATED_TOKEN,
    })
    socket.message(stateChanged("light.kitchen", "on", "off", T0 + 1000))
    expect(harness.store.recent(["kitchen-light"], 0, 100).events).toEqual([
      { targetId: "kitchen-light", at: T0 + 1000, from: "on", to: "off" },
    ])
  })

  it("keeps history readable across a token-only rotation for the same pairing", () => {
    const harness = makeHarness()
    connectAndRecord(harness, "light.kitchen", "off", "on", T0)

    harness.config.current = haConfig({ token: ROTATED_TOKEN })
    expect(harness.store.recent(["kitchen-light"], 0, 100).events).toHaveLength(1)

    harness.store.refresh()
    const socket = harness.sockets.at(-1)!
    driveConnected(socket)
    socket.message(stateChanged("light.kitchen", "on", "off", T0 + 1000))
    const persisted = readPersisted(harness.path)
    expect(persisted.events).toHaveLength(2)
    expect(new Set(persisted.events.map((event) => event.source)).size).toBe(1)
    expect(harness.store.recent(["kitchen-light"], 0, 100).events).toHaveLength(2)
  })

  it("prunes on removal so re-adding the same target cannot resurrect old records", () => {
    const harness = makeHarness()
    connectAndRecord(harness, "light.kitchen", "off", "on", T0)

    harness.targetsRef.current = []
    harness.store.refresh()
    expect(harness.store.recent(["kitchen-light"], 0, 100).events).toEqual([])
    expect(readPersisted(harness.path).events).toEqual([])

    harness.targetsRef.current = defaultTargets()
    harness.store.refresh()
    expect(harness.store.recent(["kitchen-light"], 0, 100).events).toEqual([])
    const socket = harness.sockets.at(-1)!
    driveConnected(socket)
    socket.message(stateChanged("light.kitchen", "on", "off", T0 + 1000))
    expect(harness.store.recent(["kitchen-light"], 0, 100).events).toEqual([
      { targetId: "kitchen-light", at: T0 + 1000, from: "on", to: "off" },
    ])
  })

  it("fails closed while the pairing is temporarily missing without destroying records, and keeps records across a rename", () => {
    const harness = makeHarness()
    connectAndRecord(harness, "light.kitchen", "off", "on", T0)

    harness.config.current = null
    expect(harness.store.recent(["kitchen-light"], 0, 100).events).toEqual([])
    expect(readPersisted(harness.path).events).toHaveLength(1)

    harness.config.current = haConfig()
    expect(harness.store.recent(["kitchen-light"], 0, 100).events).toHaveLength(1)

    harness.targetsRef.current = defaultTargets().map((target) =>
      target.id === "kitchen-light"
        ? entityTarget({ name: "Renamed light", room: "Other room" })
        : target
    )
    const socketCount = harness.sockets.length
    harness.store.refresh()
    expect(harness.sockets).toHaveLength(socketCount)
    expect(harness.store.recent(["kitchen-light"], 0, 100).events).toHaveLength(1)
  })
})

describe("reconnect, backoff, and obsolete connections", () => {
  it("reconnects with bounded exponential backoff and resets after a successful subscription", () => {
    vi.useFakeTimers()
    const harness = makeHarness()
    harness.store.refresh()
    driveConnected(harness.sockets[0]!)

    harness.setNow(T0 + 10_000)
    harness.sockets[0]!.emit("close")
    let history = harness.store.recent(["kitchen-light"], 0, 10)
    expect(history.connected).toBe(false)
    expect(history.gapSince).toBe(T0 + 10_000)
    expect(history.observedSince).toBeNull()

    for (const delay of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) {
      const before = harness.sockets.length
      vi.advanceTimersByTime(delay - 1)
      expect(harness.sockets).toHaveLength(before)
      vi.advanceTimersByTime(1)
      expect(harness.sockets).toHaveLength(before + 1)
      harness.sockets.at(-1)!.emit("close")
    }

    vi.advanceTimersByTime(30_000)
    const recovered = harness.sockets.at(-1)!
    driveConnected(recovered)
    const recoveredHistory = harness.store.recent(["kitchen-light"], 0, 10)
    expect(recoveredHistory.connected).toBe(true)
    // The most recent gap is preserved across the reconnect; coverage
    // starts at this subscription acknowledgement.
    expect(recoveredHistory.gapSince).toBe(T0 + 10_000)
    expect(recoveredHistory.observedSince).toBe(T0 + 10_000)
    recovered.emit("close")
    const before = harness.sockets.length
    vi.advanceTimersByTime(999)
    expect(harness.sockets).toHaveLength(before)
    vi.advanceTimersByTime(1)
    expect(harness.sockets).toHaveLength(before + 1)
  })

  it("preserves the most recent gap across a disconnect and reconnect while observedSince tracks the current subscription", () => {
    vi.useFakeTimers()
    const harness = makeHarness()
    let history = harness.store.recent(["kitchen-light"], 0, 10)
    expect(history.connected).toBe(false)
    expect(history.gapSince).toBe(T0)
    expect(history.observedSince).toBeNull()

    harness.store.refresh()
    const first = harness.sockets[0]!
    harness.setNow(T0 + 1000)
    driveConnected(first)
    history = harness.store.recent(["kitchen-light"], 0, 10)
    expect(history.connected).toBe(true)
    expect(history.gapSince).toBe(T0)
    expect(history.observedSince).toBe(T0 + 1000)
    first.message(stateChanged("light.kitchen", "off", "on", T0 + 1000))

    harness.setNow(T0 + 5000)
    first.emit("close")
    history = harness.store.recent(["kitchen-light"], 0, 10)
    expect(history.connected).toBe(false)
    expect(history.gapSince).toBe(T0 + 5000)
    expect(history.observedSince).toBeNull()
    expect(history.events).toHaveLength(1)

    vi.advanceTimersByTime(1000)
    expect(harness.sockets).toHaveLength(2)
    const second = harness.sockets[1]!
    harness.setNow(T0 + 9000)
    driveConnected(second)
    history = harness.store.recent(["kitchen-light"], 0, 10)
    expect(history.connected).toBe(true)
    // Evidence of the missing window survives the reconnect: a window
    // starting before observedSince is not proven empty by no events.
    expect(history.gapSince).toBe(T0 + 5000)
    expect(history.observedSince).toBe(T0 + 9000)
    expect(history.events).toHaveLength(1)
    expect(history.complete).toBe(false)

    second.message(stateChanged("light.kitchen", "on", "off", T0 + 9000))
    expect(
      harness.store.recent(["kitchen-light"], T0 + 9000, 10).events
    ).toEqual([
      { targetId: "kitchen-light", at: T0 + 9000, from: "on", to: "off" },
    ])
    expect(harness.store.recent(["kitchen-light"], T0 + 9000, 10).complete).toBe(true)
    second.message(stateChanged("light.kitchen", "off", "on", T0 + 9000))
    expect(harness.store.recent(["kitchen-light"], T0 + 9000, 1).complete).toBe(false)

    harness.setNow(T0 + 12_000)
    second.emit("close")
    history = harness.store.recent(["kitchen-light"], 0, 10)
    expect(history.connected).toBe(false)
    expect(history.gapSince).toBe(T0 + 12_000)
    expect(history.observedSince).toBeNull()
  })

  it("fails a silent handshake at the deadline, retries, and clears the deadline on ack, stop, and refresh-replace", () => {
    vi.useFakeTimers()
    const harness = makeHarness()
    harness.store.refresh()
    const silent = harness.sockets[0]!
    // Never opens and never messages.
    vi.advanceTimersByTime(HOME_EVENT_HANDSHAKE_TIMEOUT_MS - 1)
    expect(harness.sockets).toHaveLength(1)
    expect(silent.closed).toBe(false)
    vi.advanceTimersByTime(1)
    expect(silent.closed).toBe(true)
    let history = harness.store.recent(["kitchen-light"], 0, 10)
    expect(history.connected).toBe(false)
    expect(history.observedSince).toBeNull()

    vi.advanceTimersByTime(999)
    expect(harness.sockets).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(harness.sockets).toHaveLength(2)
    const subscribing = harness.sockets[1]!
    subscribing.open()
    subscribing.message({ type: "auth_ok" })
    // Authenticated but never acknowledged: the same deadline applies.
    vi.advanceTimersByTime(HOME_EVENT_HANDSHAKE_TIMEOUT_MS - 1)
    expect(subscribing.closed).toBe(false)
    vi.advanceTimersByTime(1)
    expect(subscribing.closed).toBe(true)
    // Second failure backs off by 2s.
    vi.advanceTimersByTime(1999)
    expect(harness.sockets).toHaveLength(2)
    vi.advanceTimersByTime(1)
    expect(harness.sockets).toHaveLength(3)
    const recovered = harness.sockets[2]!
    driveConnected(recovered)
    history = harness.store.recent(["kitchen-light"], 0, 10)
    expect(history.connected).toBe(true)
    expect(history.observedSince).not.toBeNull()
    // Deadline cleared on ack: no failure or retry while subscribed.
    vi.advanceTimersByTime(120_000)
    expect(harness.sockets).toHaveLength(3)
    expect(recovered.closed).toBe(false)

    // Deadline cleared on stop: a silent socket stopped early never retries.
    const stopped = makeHarness()
    stopped.store.refresh()
    const stoppedSocket = stopped.sockets[0]!
    stopped.store.stop()
    expect(stoppedSocket.closed).toBe(true)
    vi.advanceTimersByTime(120_000)
    expect(stopped.sockets).toHaveLength(1)

    // Refresh-replace arms a fresh deadline for the new attempt only.
    const replaced = makeHarness()
    replaced.store.refresh()
    const obsolete = replaced.sockets[0]!
    replaced.config.current = haConfig({
      url: "http://other-home.local:8123",
      createdAt: 4242,
    })
    replaced.store.refresh()
    expect(replaced.sockets).toHaveLength(2)
    expect(obsolete.closed).toBe(true)
    const replacement = replaced.sockets[1]!
    vi.advanceTimersByTime(HOME_EVENT_HANDSHAKE_TIMEOUT_MS)
    expect(replacement.closed).toBe(true)
    vi.advanceTimersByTime(1000)
    expect(replaced.sockets).toHaveLength(3)
  })

  it("does not retry an obsolete connection after refresh() changes the pairing", () => {
    vi.useFakeTimers()
    const harness = makeHarness()
    harness.store.refresh()
    const oldSocket = harness.sockets[0]!
    driveConnected(oldSocket)
    oldSocket.emit("close")
    expect(harness.sockets).toHaveLength(1)

    harness.config.current = haConfig({
      url: "http://other-home.local:8123",
      token: ROTATED_TOKEN,
      createdAt: 999,
    })
    harness.store.refresh()
    expect(harness.sockets).toHaveLength(2)
    const socket = harness.sockets[1]!
    expect(socket.url).toBe("ws://other-home.local:8123/api/websocket")
    driveConnected(socket)

    vi.advanceTimersByTime(120_000)
    expect(harness.sockets).toHaveLength(2)

    // Stale traffic from the obsolete socket must not affect the live one.
    oldSocket.emit("open")
    oldSocket.message(stateChanged("light.kitchen", "off", "on", T0))
    oldSocket.emit("close")
    oldSocket.emit("error")
    const history = harness.store.recent(["kitchen-light"], 0, 100)
    expect(history.connected).toBe(true)
    expect(history.gapSince).toBe(T0)
    expect(history.observedSince).toBe(T0)
    expect(history.events).toEqual([])
    vi.advanceTimersByTime(120_000)
    expect(harness.sockets).toHaveLength(2)
  })

  it("does not reconnect after stop(), even from stale socket traffic", () => {
    vi.useFakeTimers()
    const harness = makeHarness()
    harness.store.refresh()
    const socket = harness.sockets[0]!
    driveConnected(socket)
    socket.emit("close")

    harness.setNow(T0 + 50_000)
    harness.store.stop()
    vi.advanceTimersByTime(120_000)
    expect(harness.sockets).toHaveLength(1)

    socket.emit("open")
    socket.message(stateChanged("light.kitchen", "off", "on", T0))
    socket.emit("close")
    vi.advanceTimersByTime(120_000)
    expect(harness.sockets).toHaveLength(1)
    expect(harness.store.recent(["kitchen-light"], 0, 100).events).toEqual([])
  })

  it("refresh() is a no-op for an unchanged live connection and replaces the socket after a directory change", () => {
    const harness = makeHarness()
    harness.store.refresh()
    const first = harness.sockets[0]!
    driveConnected(first)
    harness.store.refresh()
    harness.store.refresh()
    expect(harness.sockets).toHaveLength(1)

    harness.targetsRef.current = [...defaultTargets(), entityTarget({
      id: "hall-light",
      name: "Hall light",
      room: "Hallway",
      entityId: "light.hall",
    })]
    harness.store.refresh()
    expect(harness.sockets).toHaveLength(2)
    expect(first.closed).toBe(true)
    const second = harness.sockets[1]!
    driveConnected(second)
    second.message(stateChanged("light.hall", "off", "on", T0))
    first.message(stateChanged("light.hall", "on", "off", T0 + 1000))
    expect(harness.store.recent(["hall-light"], 0, 100).events).toEqual([
      { targetId: "hall-light", at: T0, from: "off", to: "on" },
    ])
  })
})

interface EventsCall {
  targetIds: string[]
  since: number
  limit: number
}

function makeToolCtx(
  harness: Harness,
  scopedTargets: readonly HomeTarget[]
): { ctx: ToolContext; calls: EventsCall[] } {
  const calls: EventsCall[] = []
  const ctx = {
    home: {
      targets: scopedTargets,
      ha: {
        state: async () => {
          throw new Error("tool must not call the HA adapter")
        },
        service: async () => {
          throw new Error("tool must not call the HA adapter")
        },
        snapshot: async () => {
          throw new Error("tool must not call the HA adapter")
        },
      },
      captureAndroid: async () => {
        throw new Error("tool must not capture Android")
      },
      events: (targetIds: readonly string[], since: number, limit: number) => {
        calls.push({ targetIds: [...targetIds], since, limit })
        return harness.store.recent(targetIds, since, limit)
      },
    },
    devices: {
      adbDevices: () => [],
      adbDevice: () => null,
      homeAssistant: () => harness.config.current,
      status: () => [],
    },
    exec: async () => {
      throw new Error("tool must not exec")
    },
    fetch: globalThis.fetch,
    now: () => harness.now(),
  }
  return { ctx: ctx as unknown as ToolContext, calls }
}

async function expectUnavailable(promise: Promise<unknown>): Promise<void> {
  let caught: unknown
  try {
    await promise
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(HomeToolError)
  expect((caught as HomeToolError).code).toBe("unavailable")
}

describe("home_get_events tool", () => {
  it("registers as a read tool with only optional inputs", () => {
    expect(tool.name).toBe("home_get_events")
    expect(tool.effect).toBe("read")
    expect(tool.tags).toEqual(["home"])
    expect(tool.inputSchema.additionalProperties).toBe(false)
    expect(tool.inputSchema.required).toBeUndefined()
    expect(Object.keys(tool.inputSchema.properties as object).sort()).toEqual([
      "limit",
      "room",
      "since",
      "targetId",
    ])
  })

  it("defaults to the last 24 hours and 50 events, in ascending order, without source or entity ids", async () => {
    const harness = makeHarness()
    harness.store.refresh()
    const socket = harness.sockets[0]!
    driveConnected(socket)
    const day = 24 * 60 * 60 * 1000
    socket.message(stateChanged("light.kitchen", "off", "on", T0 - day - 1000))
    socket.message(stateChanged("light.kitchen", "on", "off", T0 - 2000))
    socket.message(stateChanged("light.kitchen", "off", "on", T0 - 1000))

    const { ctx, calls } = makeToolCtx(harness, defaultTargets())
    const result = (await tool.run(ctx, {})) as {
      events: Array<{ targetId: string; at: number; from: string; to: string }>
      connected: boolean
      gapSince: number | null
      observedSince: number | null
    }
    expect(calls).toEqual([
      {
        targetIds: ["kitchen-light", "front-door", "bedroom-light"],
        since: T0 - day,
        limit: 50,
      },
    ])
    expect(result.connected).toBe(true)
    expect(result.gapSince).toBe(T0)
    expect(result.observedSince).toBe(T0)
    expect(result.events.map((event) => event.at)).toEqual([T0 - 2000, T0 - 1000])
    expect(Object.keys(result.events[0]!).sort()).toEqual([
      "at",
      "from",
      "targetId",
      "to",
    ])
    expect(JSON.stringify(result)).not.toContain("light.kitchen")
    expect(JSON.stringify(result)).not.toContain("v1:")
  })

  it("returns the preserved gapSince and observedSince after a disconnect and reconnect", async () => {
    vi.useFakeTimers()
    const harness = makeHarness()
    harness.store.refresh()
    const first = harness.sockets[0]!
    harness.setNow(T0 + 1000)
    driveConnected(first)

    harness.setNow(T0 + 5000)
    first.emit("close")
    vi.advanceTimersByTime(1000)
    const second = harness.sockets[1]!
    harness.setNow(T0 + 9000)
    driveConnected(second)

    const { ctx } = makeToolCtx(harness, defaultTargets())
    const result = (await tool.run(ctx, { targetId: "kitchen-light" })) as {
      events: unknown[]
      connected: boolean
      gapSince: number | null
      observedSince: number | null
    }
    expect(result.connected).toBe(true)
    expect(result.gapSince).toBe(T0 + 5000)
    expect(result.observedSince).toBe(T0 + 9000)
  })

  it("scopes by room (exact, case-insensitive) and by targetId within the caller's eligible targets", async () => {
    const harness = makeHarness()
    harness.store.refresh()
    const socket = harness.sockets[0]!
    driveConnected(socket)
    socket.message(stateChanged("light.kitchen", "off", "on", T0))
    socket.message(stateChanged("binary_sensor.front_door", "off", "on", T0 + 1000))

    const { ctx } = makeToolCtx(harness, defaultTargets())
    const byRoom = (await tool.run(ctx, { room: "kitchen" })) as {
      events: Array<{ targetId: string }>
    }
    expect(byRoom.events.map((event) => event.targetId)).toEqual(["kitchen-light"])

    const partialRoom = (await tool.run(ctx, { room: "Kit" })) as {
      events: unknown[]
    }
    expect(partialRoom.events).toEqual([])

    const byRoomAndId = (await tool.run(ctx, {
      room: "KITCHEN",
      targetId: "kitchen-light",
    })) as { events: Array<{ targetId: string }> }
    expect(byRoomAndId.events.map((event) => event.targetId)).toEqual([
      "kitchen-light",
    ])

    await expectUnavailable(
      tool.run(ctx, { room: "Hallway", targetId: "kitchen-light" })
    )
    await expectUnavailable(tool.run(ctx, { targetId: "disabled-light" }))
    await expectUnavailable(tool.run(ctx, { targetId: "missing-target" }))
  })

  it("never lets a caller reach a target outside its scoped context, even if the store holds it", async () => {
    const harness = makeHarness()
    connectAndRecord(harness, "binary_sensor.front_door", "off", "on", T0)

    const scoped = [entityTarget()]
    const { ctx, calls } = makeToolCtx(harness, scoped)
    await expectUnavailable(tool.run(ctx, { targetId: "front-door" }))
    expect(calls).toEqual([])

    const result = (await tool.run(ctx, {})) as { events: unknown[] }
    expect(result.events).toEqual([])
    expect(calls[0]?.targetIds).toEqual(["kitchen-light"])
  })

  it("honours since, clamps limit to 100 with the most recent events, and returns a scoped empty result when nothing is eligible", async () => {
    const harness = makeHarness()
    harness.store.refresh()
    const socket = harness.sockets[0]!
    driveConnected(socket)
    for (let index = 0; index < 120; index += 1) {
      socket.message(
        stateChanged(
          "light.kitchen",
          index % 2 === 0 ? "off" : "on",
          index % 2 === 0 ? "on" : "off",
          T0 + index * 1000
        )
      )
    }
    const { ctx, calls } = makeToolCtx(harness, defaultTargets())
    const clamped = (await tool.run(ctx, {
      targetId: "kitchen-light",
      since: T0 + 10_000,
      limit: 500,
    })) as { events: Array<{ at: number }> }
    expect(calls.at(-1)).toEqual({
      targetIds: ["kitchen-light"],
      since: T0 + 10_000,
      limit: 100,
    })
    expect(clamped.events).toHaveLength(100)
    expect(clamped.events[0]?.at).toBe(T0 + 20_000)
    expect(clamped.events.at(-1)?.at).toBe(T0 + 119_000)

    const none = makeToolCtx(harness, [
      entityTarget({ events: false }),
      {
        id: "evening",
        name: "Evening",
        room: "Kitchen",
        kind: "scene",
        entityId: "scene.evening",
      } as HomeTarget,
    ])
    const empty = (await none.ctx.home?.events) as unknown
    expect(empty).toBeTypeOf("function")
    const emptyResult = (await tool.run(none.ctx, {})) as { events: unknown[] }
    expect(emptyResult.events).toEqual([])
    expect(none.calls).toEqual([{ targetIds: [], since: T0 - 24 * 60 * 60 * 1000, limit: 50 }])
  })

  it("rejects invalid inputs and a missing home context", async () => {
    const harness = makeHarness()
    const { ctx } = makeToolCtx(harness, defaultTargets())
    await expect(tool.run(ctx, { limit: 0 })).rejects.toThrow(ToolInputError)
    await expect(tool.run(ctx, { limit: 1.5 })).rejects.toThrow(ToolInputError)
    await expect(tool.run(ctx, { since: -1 })).rejects.toThrow(ToolInputError)
    await expect(tool.run(ctx, { since: 1.5 })).rejects.toThrow(ToolInputError)
    await expect(tool.run(ctx, { room: "x".repeat(101) })).rejects.toThrow(
      ToolInputError
    )
    await expect(tool.run(ctx, { targetId: 42 })).rejects.toThrow(ToolInputError)

    const bare = { ...ctx, home: undefined } as unknown as ToolContext
    await expect(tool.run(bare, {})).rejects.toThrow(HomeToolError)
    await expect(tool.run(bare, {})).rejects.toThrow(
      "This home tool is not configured."
    )
    expect(existsSync(harness.path)).toBe(false)
  })
})
