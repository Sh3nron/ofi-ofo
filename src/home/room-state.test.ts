import { describe, expect, it } from "vitest"
import type { ToolContext } from "../types.ts"
import {
  HomeToolError,
  type HomeAssistantAdapter,
  type HomeAssistantState,
  type HomeTarget,
} from "./contract.ts"
import { ToolInputError } from "../tools/validate.ts"
import { tool } from "./room-state.ts"

const NOW = Date.parse("2026-01-02T12:00:00.000Z")
const iso = (ms: number) => new Date(ms).toISOString()

type StateHandler = (
  entityId: string
) => HomeAssistantState | Promise<HomeAssistantState>

/** Fake HomeAssistantAdapter: records calls and peak concurrency. */
class FakeHa implements HomeAssistantAdapter {
  readonly calls: string[] = []
  inFlight = 0
  maxInFlight = 0

  readonly handler: StateHandler

  constructor(handler: StateHandler) {
    this.handler = handler
  }

  async state(entityId: string): Promise<HomeAssistantState> {
    this.calls.push(entityId)
    this.inFlight += 1
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight)
    try {
      return await this.handler(entityId)
    } finally {
      this.inFlight -= 1
    }
  }

  async service(): Promise<void> {
    throw new Error("service must not be called by a read tool")
  }

  async snapshot(): Promise<Uint8Array> {
    throw new Error("snapshot must not be called by a read tool")
  }
}

function haState(
  state: string,
  attributes: Record<string, unknown> = {},
  lastUpdated: string | null = iso(NOW - 30_000)
): HomeAssistantState {
  return { state, attributes, lastUpdated }
}

/** Routes entity ids to fixture states; unknown ids and Errors reject. */
function router(fixtures: Record<string, HomeAssistantState | Error>): FakeHa {
  return new FakeHa((entityId) => {
    const fixture = fixtures[entityId]
    if (fixture === undefined) throw new Error(`no fixture for ${entityId}`)
    if (fixture instanceof Error) throw fixture
    return fixture
  })
}

function entityTarget(
  id: string,
  entityId: string,
  room = "Living Room"
): HomeTarget {
  return { id, name: id, room, kind: "entity", entityId }
}

function mediaTarget(
  id: string,
  roles: { playback?: string; display?: string; audio?: string },
  room = "Living Room"
): HomeTarget {
  return { id, name: id, room, kind: "media", actions: [], ...roles }
}

function makeCtx(
  targets: readonly HomeTarget[],
  ha: HomeAssistantAdapter,
  now: number | (() => number) = NOW
): ToolContext {
  return {
    home: {
      targets,
      ha,
      captureAndroid: async () => new Uint8Array(),
      events: () => ({ events: [], connected: true, gapSince: null }),
    },
    now: typeof now === "function" ? now : () => now,
  } as unknown as ToolContext
}

const SKIPPED_MESSAGE =
  "Home Assistant state read skipped to keep this room snapshot within its time budget."

interface RoleResult {
  role: string
  status: string
  state: string | null
  lastUpdated: string | null
  ageMs: number | null
  freshness: string
  attributes: Record<string, unknown>
  error?: { code: string; message: string }
}

interface TargetResult {
  id: string
  name: string
  kind: string
  status: string
  roles: RoleResult[]
  error?: { code: string; message: string }
}

interface RoomResult {
  room: string
  queriedAt: number
  queriedAtIso: string
  targets: TargetResult[]
  truncated: boolean
}

async function runRoom(
  targets: readonly HomeTarget[],
  ha: HomeAssistantAdapter,
  room: unknown = "Living Room",
  now: number | (() => number) = NOW
): Promise<RoomResult> {
  return (await tool.run(makeCtx(targets, ha, now), {
    room,
  })) as RoomResult
}

describe("home_get_room_state registration", () => {
  it("is a read tool named home_get_room_state requiring room", () => {
    expect(tool.name).toBe("home_get_room_state")
    expect(tool.effect).toBe("read")
    expect(tool.tags).toContain("home")
    expect(tool.inputSchema).toMatchObject({ required: ["room"] })
    expect(tool.description).toContain("never inferred")
    expect(tool.description).toContain("offline")
    expect(tool.description).toContain("20 device reads")
  })
})

describe("room matching", () => {
  it("matches case-insensitively and exactly, returning configured casing", async () => {
    const ha = router({
      "light.living_room": haState("on", { brightness: 200 }),
    })
    const result = await runRoom(
      [entityTarget("lamp", "light.living_room")],
      ha,
      "  living room "
    )
    expect(result.room).toBe("Living Room")
    expect(result.queriedAt).toBe(NOW)
    expect(result.queriedAtIso).toBe(iso(NOW))
    expect(result.truncated).toBe(false)
    expect(result.targets).toHaveLength(1)
    expect(result.targets[0]).toMatchObject({
      id: "lamp",
      kind: "entity",
      status: "on",
    })
    expect(result.targets[0]?.roles[0]).toMatchObject({
      role: "entity",
      status: "on",
      state: "on",
      attributes: { brightness: 200 },
    })
    expect(ha.calls).toEqual(["light.living_room"])
  })

  it("does not match prefixes or other rooms, and reads nothing", async () => {
    const ha = router({
      "light.living_room": haState("on"),
      "light.kitchen": haState("on"),
    })
    const targets = [
      entityTarget("lamp", "light.living_room"),
      entityTarget("kitchen-light", "light.kitchen", "Kitchen"),
    ]
    const prefix = await runRoom(targets, ha, "living")
    expect(prefix.room).toBe("living")
    expect(prefix.targets).toEqual([])
    expect(prefix.truncated).toBe(false)
    expect(ha.calls).toEqual([])
  })

  it("ignores target kinds other than entity and media in the same room", async () => {
    const ha = router({ "light.living_room": haState("on") })
    const scene: HomeTarget = {
      id: "movie-scene",
      name: "movie-scene",
      room: "Living Room",
      kind: "scene",
      entityId: "scene.movie_night",
    }
    const result = await runRoom(
      [scene, entityTarget("lamp", "light.living_room")],
      ha
    )
    expect(result.targets.map((target) => target.id)).toEqual(["lamp"])
    expect(ha.calls).toEqual(["light.living_room"])
  })

  it("rejects a missing, blank, non-string or over-long room before reading", async () => {
    const ha = router({ "light.living_room": haState("on") })
    const targets = [entityTarget("lamp", "light.living_room")]
    for (const room of [undefined, null, "", "   ", 42, "x".repeat(101)]) {
      await expect(
        tool.run(makeCtx(targets, ha), { room } as Record<string, unknown>)
      ).rejects.toThrow(ToolInputError)
    }
    expect(ha.calls).toEqual([])
  })

  it("throws unavailable when the home context is not configured", async () => {
    const ctx = { now: () => NOW } as unknown as ToolContext
    await expect(tool.run(ctx, { room: "Living Room" })).rejects.toMatchObject({
      code: "unavailable",
    })
    await expect(tool.run(ctx, { room: "Living Room" })).rejects.toBeInstanceOf(
      HomeToolError
    )
  })
})

describe("per-target errors, offline vs off", () => {
  it("keeps going when one target fails and never leaks adapter details", async () => {
    const secretError = new Error(
      "boom reading sensor.living_room_temperature token=supersecret"
    )
    const ha = router({
      "light.living_room": haState("on", {
        brightness: 128,
        entity_picture: "/api/homeassistant/files/lamp.jpg",
        friendly_name: "Lamp",
      }),
      "switch.living_room_plug": haState("off"),
      "sensor.living_room_humidity": haState("unavailable"),
      "sensor.living_room_temperature":
        haState("21.5", { unit_of_measurement: "°C", device_class: "temperature" }),
      "sensor.living_room_fault": secretError,
      "binary_sensor.living_room_motion": haState("unknown", {
        device_class: "motion",
      }),
    })
    const targets = [
      entityTarget("lamp", "light.living_room"),
      entityTarget("plug", "switch.living_room_plug"),
      entityTarget("humidity", "sensor.living_room_humidity"),
      entityTarget("temperature", "sensor.living_room_temperature"),
      entityTarget("faulty", "sensor.living_room_fault"),
      entityTarget("motion", "binary_sensor.living_room_motion"),
    ]

    const result = await runRoom(targets, ha)

    expect(result.targets.map((target) => [target.id, target.status])).toEqual([
      ["lamp", "on"],
      ["plug", "off"],
      ["humidity", "offline"],
      ["temperature", "on"],
      ["faulty", "error"],
      ["motion", "unknown"],
    ])
    // Off is a reported power state; unavailable in HA is offline. The
    // numeric sensor reports its reading as its state.
    expect(result.targets[1]?.roles[0]).toMatchObject({
      status: "off",
      state: "off",
    })
    expect(result.targets[2]?.roles[0]).toMatchObject({
      status: "offline",
      state: "unavailable",
    })
    expect(result.targets[3]?.roles[0]).toMatchObject({
      status: "on",
      state: "21.5",
      attributes: { unit_of_measurement: "°C", device_class: "temperature" },
    })
    const faulty = result.targets[4]?.roles[0]
    expect(faulty).toMatchObject({
      status: "error",
      state: null,
      freshness: "unknown",
      attributes: {},
      error: {
        code: "unavailable",
        message: "Home Assistant state could not be read for this role.",
      },
    })
    expect(result.targets[0]?.roles[0]?.attributes).toEqual({
      brightness: 128,
    })
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain("sensor.living_room_fault")
    expect(serialized).not.toContain("supersecret")
    expect(serialized).not.toContain("light.living_room")
    expect(serialized).not.toContain("entity_picture")
    expect(serialized).not.toContain("friendly_name")
  })

  it("turns a malformed HA state into a per-role error, not a failed room", async () => {
    const ha = new FakeHa((entityId) => {
      if (entityId === "light.bad") {
        return {
          state: 42,
          attributes: null,
          lastUpdated: 123,
        } as unknown as HomeAssistantState
      }
      return { state: "on", attributes: null, lastUpdated: null } as unknown as HomeAssistantState
    })
    const result = await runRoom(
      [
        entityTarget("bad", "light.bad"),
        entityTarget("lamp", "light.living_room"),
      ],
      ha
    )
    expect(result.targets[0]).toMatchObject({
      id: "bad",
      status: "error",
      roles: [
        {
          status: "error",
          error: { code: "unavailable" },
        },
      ],
    })
    expect(result.targets[1]?.roles[0]?.attributes).toEqual({})
  })
})

describe("freshness", () => {
  it("reports age and freshness from lastUpdated", async () => {
    const ha = router({
      "sensor.fresh": haState("on", {}, iso(NOW - 30_000)),
      "sensor.stale": haState("on", {}, iso(NOW - 3_600_000)),
      "sensor.no_time": haState("on", {}, null),
      "sensor.garbage": haState("on", {}, "not-a-date"),
      "sensor.future": haState("on", {}, iso(NOW + 120_000)),
    })
    const result = await runRoom(
      [
        entityTarget("fresh", "sensor.fresh"),
        entityTarget("stale", "sensor.stale"),
        entityTarget("no-time", "sensor.no_time"),
        entityTarget("garbage", "sensor.garbage"),
        entityTarget("future", "sensor.future"),
      ],
      ha
    )
    const roles = result.targets.map((target) => target.roles[0])
    expect(roles[0]).toMatchObject({
      lastUpdated: iso(NOW - 30_000),
      ageMs: 30_000,
      freshness: "fresh",
    })
    expect(roles[1]).toMatchObject({
      ageMs: 3_600_000,
      freshness: "stale",
    })
    expect(roles[2]).toMatchObject({
      lastUpdated: null,
      ageMs: null,
      freshness: "unknown",
    })
    expect(roles[3]).toMatchObject({
      lastUpdated: null,
      ageMs: null,
      freshness: "unknown",
    })
    // Far-future timestamps are kept visible but not trusted for freshness.
    expect(roles[4]).toMatchObject({
      lastUpdated: iso(NOW + 120_000),
      ageMs: null,
      freshness: "unknown",
    })
  })
})

describe("media roles", () => {
  it("attributes the streamer title to playback only; a TV on HDMI has no title", async () => {
    const ha = router({
      "media_player.living_room_tv": haState("on", {
        source: "HDMI 1",
        app_name: "HDMI 1",
        volume_level: 0.4,
        is_volume_muted: false,
        source_list: ["HDMI 1", "HDMI 2"],
        entity_picture: "/api/homeassistant/files/tv.jpg",
        friendly_name: "TV",
      }),
      "media_player.living_room_streamer": haState("playing", {
        media_title: "Example Film",
        media_duration: 5_400,
        app_name: "StreamerApp",
        volume_level: 0.8,
        is_volume_muted: false,
      }),
    })
    const result = await runRoom(
      [
        mediaTarget("living-room-media", {
          playback: "media_player.living_room_streamer",
          display: "media_player.living_room_tv",
        }),
      ],
      ha
    )

    expect(result.targets).toHaveLength(1)
    const media = result.targets[0]
    expect(media).toMatchObject({ status: "on", kind: "media" })
    expect(media).not.toHaveProperty("title")
    expect(media).not.toHaveProperty("mediaTitle")
    expect(media).not.toHaveProperty("nowPlaying")
    expect(media?.roles.map((role) => role.role)).toEqual([
      "playback",
      "display",
    ])

    const playback = media?.roles[0]
    const display = media?.roles[1]
    expect(playback).toMatchObject({ status: "on", state: "playing" })
    expect(playback?.attributes).toEqual({
      media_title: "Example Film",
      media_duration: 5_400,
      app_name: "StreamerApp",
      volume_level: 0.8,
      is_volume_muted: false,
    })
    // The display's HDMI input is a source label, never a title, and the
    // streamer's title is not copied onto the display role.
    expect(display?.attributes).toEqual({
      app_name: "HDMI 1",
      source: "HDMI 1",
      volume_level: 0.4,
      is_volume_muted: false,
    })
    expect(display?.attributes).not.toHaveProperty("media_title")

    const serialized = JSON.stringify(result)
    expect(serialized.match(/Example Film/g)).toHaveLength(1)
    expect(serialized).not.toContain("media_player.living_room_tv")
    expect(serialized).not.toContain("media_player.living_room_streamer")
    expect(serialized).not.toContain("source_list")
  })

  it("never promotes app_name or source to a title", async () => {
    const ha = router({
      "media_player.streamer": haState("playing", {
        app_name: "StreamerApp",
        source: "HDMI 1",
        volume_level: 0.5,
      }),
      "media_player.tv": haState("on", { source: "HDMI 1" }),
    })
    const result = await runRoom(
      [
        mediaTarget("media", {
          playback: "media_player.streamer",
          display: "media_player.tv",
        }),
      ],
      ha
    )
    for (const target of result.targets) {
      for (const role of target.roles) {
        expect(role.attributes).not.toHaveProperty("media_title")
      }
    }
    expect(result.targets[0]?.roles[0]?.attributes).toMatchObject({
      app_name: "StreamerApp",
      source: "HDMI 1",
    })
  })

  it("reports partial when one media role is offline but another is playing", async () => {
    const ha = router({
      "media_player.streamer": haState("playing", {
        media_title: "Example Film",
        app_name: "StreamerApp",
      }),
      "media_player.tv": haState("unavailable"),
      "media_player.speaker": new Error("speaker unreachable at media_player.speaker"),
    })
    const result = await runRoom(
      [
        mediaTarget("media", {
          playback: "media_player.streamer",
          display: "media_player.tv",
          audio: "media_player.speaker",
        }),
      ],
      ha
    )
    const media = result.targets[0]
    expect(media?.status).toBe("partial")
    expect(media?.roles.map((role) => [role.role, role.status])).toEqual([
      ["playback", "on"],
      ["display", "offline"],
      ["audio", "error"],
    ])
    expect(media?.roles[0]?.attributes).toMatchObject({
      media_title: "Example Film",
    })
    expect(JSON.stringify(result)).not.toContain("media_player.speaker")
  })

  it("derives off and offline only when no role reports the opposite", async () => {
    const timeout = new Error("timed out reading media_player.broken")
    timeout.name = "TimeoutError"
    const ha = router({
      "media_player.off_playback": haState("off"),
      "media_player.off_display": haState("off"),
      "media_player.dead_playback": haState("unavailable"),
      "media_player.dead_display": haState("unavailable"),
      "media_player.broken": timeout,
      "media_player.broken_display": new Error("nope"),
    })
    const result = await runRoom(
      [
        mediaTarget("off-media", {
          playback: "media_player.off_playback",
          display: "media_player.off_display",
        }),
        mediaTarget("dead-media", {
          playback: "media_player.dead_playback",
          display: "media_player.dead_display",
        }),
        mediaTarget("broken-media", {
          playback: "media_player.broken",
          display: "media_player.broken_display",
        }),
      ],
      ha
    )
    expect(result.targets.map((target) => target.status)).toEqual([
      "off",
      "offline",
      "error",
    ])
    expect(result.targets[2]?.roles[0]?.error).toEqual({
      code: "timeout",
      message: "Home Assistant state request timed out for this role.",
    })
  })

  it("reports a media target with no configured roles without reading anything", async () => {
    const ha = router({ "light.living_room": haState("on") })
    const result = await runRoom(
      [
        mediaTarget("empty-media", {}),
        entityTarget("lamp", "light.living_room"),
      ],
      ha
    )
    expect(result.targets[0]).toMatchObject({
      id: "empty-media",
      status: "unknown",
      roles: [],
      error: { code: "unavailable" },
    })
    expect(result.targets[1]).toMatchObject({ id: "lamp", status: "on" })
    expect(ha.calls).toEqual(["light.living_room"])
  })

  it("omits unconfigured media roles instead of inventing them", async () => {
    const ha = router({
      "media_player.speaker": haState("idle", { volume_level: 0.2 }),
    })
    const result = await runRoom(
      [mediaTarget("speaker-only", { audio: "media_player.speaker" })],
      ha
    )
    expect(result.targets[0]?.roles.map((role) => role.role)).toEqual(["audio"])
    expect(result.targets[0]?.roles[0]?.attributes).toEqual({
      volume_level: 0.2,
    })
    expect(ha.calls).toEqual(["media_player.speaker"])
  })
})

describe("attribute whitelist", () => {
  it("keeps only typed, bounded useful attributes", async () => {
    const ha = router({
      "climate.living_room": haState("heat", {
        current_temperature: 21.5,
        temperature: 22.5,
        humidity: 48,
        hvac_mode: "heat",
        hvac_action: "heating",
        unit_of_measurement: "°C",
        device_class: "climate",
        friendly_name: "Thermostat",
        entity_picture: "/api/homeassistant/files/thermostat.jpg",
        supported_features: 123,
        custom_token: "supersecret",
      }),
      "media_player.streamer": haState("playing", {
        media_title: "y".repeat(300),
        source: "x".repeat(301),
        app_name: 42,
        media_duration: Number.POSITIVE_INFINITY,
        volume_level: "loud",
        shuffle: false,
        rgb_color: [255, 0, 128],
        hs_color: [1, "blue"],
        entity_picture: "/api/homeassistant/files/streamer.jpg",
      }),
    })
    const result = await runRoom(
      [
        entityTarget("thermostat", "climate.living_room"),
        mediaTarget("streamer", { playback: "media_player.streamer" }),
      ],
      ha
    )
    expect(result.targets[0]?.roles[0]?.attributes).toEqual({
      current_temperature: 21.5,
      temperature: 22.5,
      humidity: 48,
      hvac_mode: "heat",
      hvac_action: "heating",
      unit_of_measurement: "°C",
      device_class: "climate",
    })
    expect(result.targets[1]?.roles[0]?.attributes).toEqual({
      media_title: "y".repeat(300),
      shuffle: false,
      rgb_color: [255, 0, 128],
    })
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain("supersecret")
    expect(serialized).not.toContain("custom_token")
    expect(serialized).not.toContain("supported_features")
  })
})

describe("deduplication and bounded concurrency", () => {
  it("reads a shared entity once even when several roles reference it", async () => {
    const ha = router({
      "media_player.streamer": haState("playing", {
        media_title: "Example Film",
        app_name: "StreamerApp",
      }),
      "light.living_room": haState("on"),
    })
    const result = await runRoom(
      [
        entityTarget("streamer-entity", "media_player.streamer"),
        mediaTarget("media", {
          playback: "media_player.streamer",
          display: "media_player.streamer",
        }),
        entityTarget("lamp", "light.living_room"),
      ],
      ha
    )
    expect(
      ha.calls.filter((entityId) => entityId === "media_player.streamer")
    ).toHaveLength(1)
    expect(ha.calls).toHaveLength(2)
    // Each role still reports the shared snapshot under its own label.
    expect(result.targets[0]?.roles[0]?.attributes).toMatchObject({
      media_title: "Example Film",
    })
    expect(result.targets[1]?.roles.map((role) => role.role)).toEqual([
      "playback",
      "display",
    ])
    expect(result.targets[1]?.roles[1]?.attributes).toMatchObject({
      media_title: "Example Film",
    })
  })

  it("bounds concurrent HA reads while still running them in parallel", async () => {
    const ha = new FakeHa(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15))
      return haState("on")
    })
    const targets = Array.from({ length: 10 }, (_item, index) =>
      entityTarget(`target-${index}`, `sensor.sensor_${index}`)
    )
    const result = await runRoom(targets, ha)
    expect(result.targets).toHaveLength(10)
    expect(ha.calls).toHaveLength(10)
    expect(ha.maxInFlight).toBeLessThanOrEqual(4)
    expect(ha.maxInFlight).toBeGreaterThan(1)
  })
})

describe("bounded size", () => {
  it("caps reported targets and flags truncation", async () => {
    const fixtures: Record<string, HomeAssistantState> = {}
    const targets: HomeTarget[] = []
    for (let index = 0; index < 55; index += 1) {
      fixtures[`sensor.sensor_${index}`] = haState("on")
      targets.push(entityTarget(`target-${index}`, `sensor.sensor_${index}`))
    }
    const ha = router(fixtures)
    const result = await runRoom(targets, ha)
    expect(result.truncated).toBe(true)
    expect(result.targets).toHaveLength(50)
    expect(result.targets[0]?.id).toBe("target-0")
    expect(result.targets[49]?.id).toBe("target-49")
    // Only 20 distinct upstream reads are scheduled (see budget tests);
    // the remaining reported targets carry skipped-timeout roles.
    expect(ha.calls).toEqual(
      Array.from({ length: 20 }, (_item, index) => `sensor.sensor_${index}`)
    )
    expect(result.targets[0]).toMatchObject({ status: "on" })
    expect(result.targets[19]).toMatchObject({ status: "on" })
    expect(result.targets[20]?.roles[0]).toMatchObject({
      status: "error",
      error: { code: "timeout", message: SKIPPED_MESSAGE },
    })
    expect(result.targets[20]).toMatchObject({ status: "error" })
  })
})

describe("upstream query budget", () => {
  it("schedules at most 20 distinct reads, primary roles across targets first", async () => {
    const ha = new FakeHa(() => haState("on"))
    const targets: HomeTarget[] = []
    for (let index = 0; index < 10; index += 1) {
      targets.push(
        mediaTarget(`media-${index}`, {
          playback: `media_player.m${index}_playback`,
          display: `media_player.m${index}_display`,
          audio: `media_player.m${index}_audio`,
        })
      )
    }
    const result = await runRoom(targets, ha)

    // 10 media targets x 3 roles = 30 distinct entities, but the budget
    // is 20 reads. Scheduling is fair round-robin by role depth: every
    // playback, then every display, then audio — so audio never starts
    // and even the last target reports playback and display.
    const expectedCalls = [
      ...Array.from({ length: 10 }, (_i, index) => `media_player.m${index}_playback`),
      ...Array.from({ length: 10 }, (_i, index) => `media_player.m${index}_display`),
    ]
    expect(ha.calls).toEqual(expectedCalls)

    for (const target of result.targets) {
      expect(target.status).toBe("partial")
      expect(target.roles.map((role) => role.role)).toEqual([
        "playback",
        "display",
        "audio",
      ])
      expect(target.roles[2]).toMatchObject({
        status: "error",
        state: null,
        error: { code: "timeout", message: SKIPPED_MESSAGE },
      })
    }
    expect(result.targets[9]?.roles[0]).toMatchObject({ status: "on" })
    expect(result.targets[9]?.roles[1]).toMatchObject({ status: "on" })
  })

  it("does not spend budget twice on a shared entity", async () => {
    const ha = new FakeHa(() => haState("on"))
    const targets: HomeTarget[] = []
    for (let index = 0; index < 5; index += 1) {
      targets.push(entityTarget(`shared-${index}`, "sensor.shared"))
    }
    for (let index = 6; index <= 25; index += 1) {
      targets.push(entityTarget(`sensor-${index}`, `sensor.sensor_${index}`))
    }
    const result = await runRoom(targets, ha)

    // 21 distinct entities (the shared one counts once): the shared read
    // plus sensors 6..24 fit the budget of 20; sensor 25 is skipped.
    expect(ha.calls).toHaveLength(20)
    expect(ha.calls.filter((id) => id === "sensor.shared")).toHaveLength(1)
    expect(ha.calls).not.toContain("sensor.sensor_25")
    for (let index = 0; index < 5; index += 1) {
      expect(result.targets[index]).toMatchObject({ status: "on" })
    }
    expect(result.targets[result.targets.length - 1]?.roles[0]).toMatchObject({
      status: "error",
      error: { code: "timeout", message: SKIPPED_MESSAGE },
    })
  })

  it("starts no new reads after the 30s scheduling budget, without abandoning running ones", async () => {
    let clock = NOW
    // Each read advances the fake clock by 9s before resolving. The first
    // four reads start at 0s/9s/18s/27s — inside the budget — so that
    // batch completes normally; every later start sees >= 30s elapsed
    // and is skipped instead of sent upstream.
    const ha = new FakeHa(() => {
      clock += 9_000
      return haState("on")
    })
    const targets = Array.from({ length: 8 }, (_item, index) =>
      entityTarget(`target-${index}`, `sensor.sensor_${index}`)
    )
    const result = await runRoom(targets, ha, "Living Room", () => clock)

    expect(ha.calls).toEqual([
      "sensor.sensor_0",
      "sensor.sensor_1",
      "sensor.sensor_2",
      "sensor.sensor_3",
    ])
    expect(
      result.targets.slice(0, 4).map((target) => target.status)
    ).toEqual(["on", "on", "on", "on"])
    for (const target of result.targets.slice(4)) {
      expect(target).toMatchObject({ status: "error" })
      expect(target.roles[0]).toMatchObject({
        status: "error",
        error: { code: "timeout", message: SKIPPED_MESSAGE },
      })
    }
  })
})

describe("output size budget", () => {
  it("keeps the serialized result under the gateway cap by stripping late attributes first", async () => {
    const long = "x".repeat(300)
    const bigAttributes = {
      media_title: long,
      media_artist: long,
      media_album_name: long,
      app_name: long,
      source: long,
      repeat: long,
      unit_of_measurement: long,
      device_class: long,
      media_duration: 5_400,
      media_position: 42,
      volume_level: 0.5,
      is_volume_muted: false,
      shuffle: false,
      brightness: 200,
    }
    // 50 media targets x 3 roles, every role backed by the same entity:
    // a single upstream read whose maximal whitelisted attributes would
    // otherwise be copied into 150 roles.
    const ha = new FakeHa(() => haState("playing", bigAttributes))
    const targets: HomeTarget[] = Array.from({ length: 50 }, (_item, index) =>
      mediaTarget(`media-${index}`, {
        playback: "media_player.big",
        display: "media_player.big",
        audio: "media_player.big",
      })
    )
    const result = await runRoom(targets, ha)

    expect(ha.calls).toEqual(["media_player.big"])
    expect(result.targets).toHaveLength(50)
    expect(result.truncated).toBe(false)
    const bytes = Buffer.byteLength(JSON.stringify(result), "utf8")
    expect(bytes).toBeLessThanOrEqual(224 * 1024)
    expect(bytes).toBeLessThan(256 * 1024)

    // Early roles keep their full attributes; stripping works backwards,
    // so the last roles lose attributes but keep state and status.
    expect(result.targets[0]?.roles[0]?.attributes).toMatchObject({
      media_title: long,
    })
    const lastTarget = result.targets[result.targets.length - 1]
    expect(lastTarget).toMatchObject({ status: "on" })
    expect(lastTarget?.roles[2]).toMatchObject({
      status: "on",
      state: "playing",
      attributes: {},
    })
    expect(lastTarget?.roles[0]?.attributes).toEqual({})
  })
})
