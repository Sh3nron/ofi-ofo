import { describe, expect, it } from "vitest"
import type { HomeTarget, HomeAssistantState } from "./contract.ts"
import { HomeToolError, MEDIA_ACTIONS } from "./contract.ts"
import type { ToolContext } from "../types.ts"
import { ToolInputError } from "../tools/validate.ts"
import { tool } from "./media-control.ts"

const PLAYBACK = "media_player.living_room_app"
const AUDIO = "media_player.living_room_speaker"
const DISPLAY = "media_player.living_room_tv"

type MediaTarget = Extract<HomeTarget, { kind: "media" }>

function mediaTarget(overrides: Partial<MediaTarget> = {}): MediaTarget {
  return {
    id: "living-room",
    name: "Living room",
    room: "Living room",
    kind: "media",
    playback: PLAYBACK,
    audio: AUDIO,
    display: DISPLAY,
    actions: [...MEDIA_ACTIONS],
    sources: ["HDMI 1", "HDMI 2", "Streaming"],
    ...overrides,
  }
}

interface ServiceCall {
  domain: string
  service: string
  data: Record<string, unknown>
}

interface Harness {
  ctx: ToolContext
  serviceCalls: ServiceCall[]
  stateCalls: string[]
}

function state(
  stateText: unknown,
  attributes: Record<string, unknown> = {},
): HomeAssistantState {
  return {
    state: stateText as string,
    attributes,
    lastUpdated: "2026-12-05T12:00:00.000Z",
  }
}

function makeHarness(
  options: {
    targets?: HomeTarget[]
    states?: Record<string, HomeAssistantState>
    /** Returned verbatim by the fake state read, for malformed cases. */
    rawState?: unknown
    stateError?: Error
    serviceError?: Error
    home?: boolean
  } = {},
): Harness {
  const serviceCalls: ServiceCall[] = []
  const stateCalls: string[] = []
  const states = options.states ?? {
    [PLAYBACK]: state("playing", { source: "Streaming" }),
    [AUDIO]: state("idle", { volume_level: 0.4, is_volume_muted: false }),
    [DISPLAY]: state("on", { source: "Streaming" }),
  }

  const ctx = {
    devices: {
      adbDevices: () => [],
      adbDevice: () => null,
      homeAssistant: () => null,
      status: () => [],
    },
    ...(options.home === false
      ? {}
      : {
          home: {
            targets: options.targets ?? [mediaTarget()],
            ha: {
              state: async (entityId: string) => {
                stateCalls.push(entityId)
                if (options.stateError) throw options.stateError
                if (Object.prototype.hasOwnProperty.call(options, "rawState")) {
                  return options.rawState as HomeAssistantState
                }
                const found = states[entityId]
                if (!found) throw new Error(`no state for ${entityId}`)
                return found
              },
              service: async (
                domain: string,
                serviceName: string,
                data: Record<string, unknown>,
              ) => {
                serviceCalls.push({ domain, service: serviceName, data })
                if (options.serviceError) throw options.serviceError
              },
              snapshot: async () => new Uint8Array(),
            },
            captureAndroid: async () => new Uint8Array(),
            events: () => ({ events: [], connected: true, gapSince: null }),
          },
        }),
    exec: async () => {
      throw new Error("exec must not be used by media_control")
    },
    fetch: async () => {
      throw new Error("fetch must not be used by media_control")
    },
    now: () => Date.parse("2026-12-05T12:00:00.000Z"),
  }

  return { ctx: ctx as unknown as ToolContext, serviceCalls, stateCalls }
}

async function runError(ctx: ToolContext, input: Record<string, unknown>) {
  try {
    await tool.run(ctx, input)
  } catch (error) {
    return error
  }
  throw new Error("media_control unexpectedly succeeded")
}

describe("media_control registration", () => {
  it("registers as a write tool with required targetId/action and no arbitrary data", () => {
    expect(tool.name).toBe("media_control")
    expect(tool.effect).toBe("write")
    expect(tool.tags).toEqual(["media"])

    const schema = tool.inputSchema as {
      type?: unknown
      required?: string[]
      additionalProperties?: unknown
      properties: Record<string, { enum?: unknown; minimum?: unknown; maximum?: unknown }>
    }
    expect(schema.type).toBe("object")
    expect(schema.required).toEqual(["targetId", "action"])
    expect(schema.additionalProperties).toBe(false)
    expect(schema.properties.action?.enum).toEqual([...MEDIA_ACTIONS])
    expect(schema.properties.volume?.minimum).toBe(0)
    expect(schema.properties.volume?.maximum).toBe(100)
    expect(Object.keys(schema.properties).sort()).toEqual([
      "action",
      "source",
      "targetId",
      "volume",
    ])
  })
})

describe("media_control fixed role routing", () => {
  it.each([
    {
      action: "play",
      input: {},
      role: "playback",
      entityId: PLAYBACK,
      service: "media_play",
      data: { entity_id: PLAYBACK },
    },
    {
      action: "pause",
      input: {},
      role: "playback",
      entityId: PLAYBACK,
      service: "media_pause",
      data: { entity_id: PLAYBACK },
    },
    {
      action: "set_volume",
      input: { volume: 40 },
      role: "audio",
      entityId: AUDIO,
      service: "volume_set",
      data: { entity_id: AUDIO, volume_level: 0.4 },
    },
    {
      action: "mute",
      input: {},
      role: "audio",
      entityId: AUDIO,
      service: "volume_mute",
      data: { entity_id: AUDIO, is_volume_muted: true },
    },
    {
      action: "unmute",
      input: {},
      role: "audio",
      entityId: AUDIO,
      service: "volume_mute",
      data: { entity_id: AUDIO, is_volume_muted: false },
    },
    {
      action: "power_on",
      input: {},
      role: "display",
      entityId: DISPLAY,
      service: "turn_on",
      data: { entity_id: DISPLAY },
    },
    {
      action: "power_off",
      input: {},
      role: "display",
      entityId: DISPLAY,
      service: "turn_off",
      data: { entity_id: DISPLAY },
    },
    {
      action: "select_source",
      input: { source: "HDMI 1" },
      role: "display",
      entityId: DISPLAY,
      service: "select_source",
      data: { entity_id: DISPLAY, source: "HDMI 1" },
    },
  ])(
    "routes $action only to its $role endpoint",
    async ({ action, input, role, entityId, service, data }) => {
      const harness = makeHarness()
      const result = (await tool.run(harness.ctx, {
        targetId: "living-room",
        action,
        ...input,
      })) as {
        status: string
        targetId: string
        action: string
        role: string
        confirmationStatus: string
        confirmation: { state: string } | null
      }

      expect(harness.serviceCalls).toEqual([
        { domain: "media_player", service, data },
      ])
      // Confirmation is read from the routed endpoint only — never another
      // endpoint on the same target.
      expect(harness.stateCalls).toEqual([entityId])
      expect(result).toMatchObject({
        status: "accepted",
        targetId: "living-room",
        action,
        role,
        confirmationStatus: "confirmed",
      })
      // The public response identifies the target by its stable targetId and
      // role only — never the internal entity id or raw HA service name.
      expect(Object.keys(result).sort()).toEqual([
        "action",
        "confirmation",
        "confirmationStatus",
        "role",
        "status",
        "targetId",
      ])
      const serialized = JSON.stringify(result)
      expect(serialized).not.toContain(entityId)
      expect(serialized).not.toContain(`media_player.${service}`)
      expect(result.confirmation?.state).toBeTruthy()
    },
  )

  it("converts integer volume 0-100 to the 0-1 fraction", async () => {
    for (const [volume, expected] of [
      [0, 0],
      [1, 0.01],
      [37, 0.37],
      [100, 1],
    ] as const) {
      const harness = makeHarness()
      await tool.run(harness.ctx, {
        targetId: "living-room",
        action: "set_volume",
        volume,
      })
      expect(harness.serviceCalls).toEqual([
        {
          domain: "media_player",
          service: "volume_set",
          data: { entity_id: AUDIO, volume_level: expected },
        },
      ])
    }
  })
})

describe("media_control input validation", () => {
  it.each([
    [{ action: "play" }, "missing targetId"],
    [{ targetId: "living-room" }, "missing action"],
    [
      { targetId: "living-room", action: "skip" },
      "unknown action",
    ],
    [
      { targetId: "living-room", action: "play", entityId: PLAYBACK },
      "arbitrary entityId",
    ],
    [
      {
        targetId: "living-room",
        action: "play",
        data: { entity_id: AUDIO },
      },
      "arbitrary data object",
    ],
    [
      { targetId: "living-room", action: "play", volume: 10 },
      "volume on play",
    ],
    [
      { targetId: "living-room", action: "play", source: "HDMI 1" },
      "source on play",
    ],
    [
      { targetId: "living-room", action: "power_on", source: "HDMI 1" },
      "source on power_on",
    ],
    [
      { targetId: "living-room", action: "set_volume", volume: 10, source: "HDMI 1" },
      "source on set_volume",
    ],
    [
      { targetId: "living-room", action: "select_source", source: "HDMI 1", volume: 10 },
      "volume on select_source",
    ],
  ])("rejects %s (%s) before any Home Assistant call", async (input, _label) => {
    const harness = makeHarness()
    const error = await runError(harness.ctx, input)
    expect(error).toBeInstanceOf(ToolInputError)
    expect(harness.serviceCalls).toEqual([])
    expect(harness.stateCalls).toEqual([])
  })

  it.each([
    undefined,
    null,
    "40",
    33.5,
    -1,
    101,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ])("rejects set_volume volume=%s without calling Home Assistant", async (volume) => {
    const harness = makeHarness()
    const error = await runError(harness.ctx, {
      targetId: "living-room",
      action: "set_volume",
      ...(volume === undefined ? {} : { volume }),
    })
    expect(error).toBeInstanceOf(ToolInputError)
    expect(harness.serviceCalls).toEqual([])
    expect(harness.stateCalls).toEqual([])
  })

  it("rejects select_source without a source", async () => {
    const harness = makeHarness()
    const error = await runError(harness.ctx, {
      targetId: "living-room",
      action: "select_source",
    })
    expect(error).toBeInstanceOf(ToolInputError)
    expect(harness.serviceCalls).toEqual([])
    expect(harness.stateCalls).toEqual([])
  })
})

describe("media_control absent capability and no wrong-device fallback", () => {
  it("rejects an action the target does not allow, calling nothing", async () => {
    const harness = makeHarness({
      targets: [mediaTarget({ actions: ["play"] })],
    })
    const error = await runError(harness.ctx, {
      targetId: "living-room",
      action: "pause",
    })
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unsupported")
    expect(harness.serviceCalls).toEqual([])
    expect(harness.stateCalls).toEqual([])
  })

  it.each([
    {
      label: "playback",
      target: () => mediaTarget({ playback: undefined }),
      input: { targetId: "living-room", action: "play" },
    },
    {
      label: "audio",
      target: () => mediaTarget({ audio: undefined }),
      input: { targetId: "living-room", action: "set_volume", volume: 10 },
    },
    {
      label: "display for power",
      target: () => mediaTarget({ display: undefined }),
      input: { targetId: "living-room", action: "power_on" },
    },
    {
      label: "display for select_source",
      target: () => mediaTarget({ display: "   " }),
      input: {
        targetId: "living-room",
        action: "select_source",
        source: "HDMI 1",
      },
    },
  ])(
    "never falls back when the $label endpoint is absent",
    async ({ target, input }) => {
      const harness = makeHarness({ targets: [target()] })
      const error = await runError(harness.ctx, input)
      expect(error).toBeInstanceOf(HomeToolError)
      expect((error as HomeToolError).code).toBe("unsupported")
      expect((error as Error).message).toContain("will not fall back")
      // Even though the other two endpoints are configured, nothing is
      // called — silently using a different device would be wrong.
      expect(harness.serviceCalls).toEqual([])
      expect(harness.stateCalls).toEqual([])
    },
  )

  it("rejects a source that is not allowlisted for the target", async () => {
    const harness = makeHarness()
    const error = await runError(harness.ctx, {
      targetId: "living-room",
      action: "select_source",
      source: "Xbox",
    })
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unsupported")
    expect((error as Error).message).toContain("not allowlisted")
    expect(harness.serviceCalls).toEqual([])
    expect(harness.stateCalls).toEqual([])
  })

  it("rejects select_source when the target has no allowlisted sources", async () => {
    const sourceCases: Array<string[] | undefined> = [undefined, []]
    for (const sources of sourceCases) {
      const harness = makeHarness({
        targets: [mediaTarget({ sources })],
      })
      const error = await runError(harness.ctx, {
        targetId: "living-room",
        action: "select_source",
        source: "HDMI 1",
      })
      expect(error).toBeInstanceOf(HomeToolError)
      expect((error as HomeToolError).code).toBe("unsupported")
      expect(harness.serviceCalls).toEqual([])
      expect(harness.stateCalls).toEqual([])
    }
  })

  it("does not act on a target of the wrong kind or an unknown target", async () => {
    const harness = makeHarness({
      targets: [
        {
          id: "living-room-light",
          name: "Living room light",
          room: "Living room",
          kind: "entity",
          entityId: "light.living_room",
        },
        mediaTarget(),
      ],
    })

    for (const targetId of ["living-room-light", "no-such-target"]) {
      const error = await runError(harness.ctx, { targetId, action: "play" })
      expect(error).toBeInstanceOf(HomeToolError)
      expect((error as HomeToolError).code).toBe("unavailable")
    }
    expect(harness.serviceCalls).toEqual([])
    expect(harness.stateCalls).toEqual([])
  })

  it("is unavailable when no home context is configured", async () => {
    const harness = makeHarness({ home: false })
    const error = await runError(harness.ctx, {
      targetId: "living-room",
      action: "play",
    })
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unavailable")
    expect(harness.serviceCalls).toEqual([])
    expect(harness.stateCalls).toEqual([])
  })
})

describe("media_control bounded confirmation", () => {
  it("confirms an app playback endpoint by state/source without claiming a title", async () => {
    const harness = makeHarness({
      states: {
        [PLAYBACK]: state("playing", {
          source: "Streaming App",
          media_title: "A Secret Film Title",
          media_artist: "A Secret Artist",
          media_content_id: "secret-content-id",
          entity_picture: "/api/homeassistant/files/secret.jpg",
          source_list: ["Streaming App", "HDMI 1"],
          supported_features: 12345,
        }),
      },
    })

    const result = await tool.run(harness.ctx, {
      targetId: "living-room",
      action: "play",
    })

    expect(result).toMatchObject({
      status: "accepted",
      confirmationStatus: "confirmed",
      confirmation: { state: "playing", source: "Streaming App" },
    })
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain("Secret Film")
    expect(serialized).not.toContain("Secret Artist")
    expect(serialized).not.toContain("secret-content-id")
    expect(serialized).not.toContain("entity_picture")
    expect(serialized).not.toContain("source_list")
    expect(harness.stateCalls).toEqual([PLAYBACK])
  })

  it("confirms an HDMI display source without claiming a title", async () => {
    const harness = makeHarness({
      states: {
        [DISPLAY]: state("on", {
          source: "HDMI 1",
          media_title: "Whatever Is On HDMI",
          source_list: ["HDMI 1", "HDMI 2", "Streaming"],
        }),
      },
    })

    const result = await tool.run(harness.ctx, {
      targetId: "living-room",
      action: "select_source",
      source: "HDMI 1",
    })

    expect(result).toMatchObject({
      status: "accepted",
      confirmationStatus: "confirmed",
      confirmation: { state: "on", source: "HDMI 1" },
    })
    expect(JSON.stringify(result)).not.toContain("Whatever Is On HDMI")
    expect(harness.stateCalls).toEqual([DISPLAY])
  })

  it("keeps only well-formed volume/mute confirmation fields, bounded", async () => {
    const harness = makeHarness({
      states: {
        [AUDIO]: state("idle", {
          volume_level: 0.4567,
          is_volume_muted: true,
          source: "x".repeat(500),
        }),
      },
    })
    const result = (await tool.run(harness.ctx, {
      targetId: "living-room",
      action: "mute",
    })) as {
      confirmation: {
        state: string
        volumeLevel?: number
        isVolumeMuted?: boolean
        source?: string
      }
    }
    expect(result.confirmation.volumeLevel).toBe(0.457)
    expect(result.confirmation.isVolumeMuted).toBe(true)
    expect(result.confirmation.source).toHaveLength(100)
  })

  it("drops malformed confirmation attributes and truncates a long state", async () => {
    const harness = makeHarness({
      states: {
        [PLAYBACK]: state("p".repeat(500), {
          volume_level: 1.5,
          is_volume_muted: "yes",
          source: 42,
          media_title: "Hidden Title",
        }),
      },
    })
    const result = (await tool.run(harness.ctx, {
      targetId: "living-room",
      action: "pause",
    })) as { confirmation: Record<string, unknown> }
    expect(result.confirmation).toEqual({ state: "p".repeat(100) })
    expect(JSON.stringify(result)).not.toContain("Hidden Title")
  })

  it("distinguishes an accepted service call whose confirmation read fails", async () => {
    const harness = makeHarness({ stateError: new Error("state unavailable") })
    const result = await tool.run(harness.ctx, {
      targetId: "living-room",
      action: "power_on",
    })

    expect(result).toMatchObject({
      status: "accepted",
      confirmationStatus: "unavailable",
      confirmation: null,
    })
    expect(harness.serviceCalls).toEqual([
      {
        domain: "media_player",
        service: "turn_on",
        data: { entity_id: DISPLAY },
      },
    ])
    expect(harness.stateCalls).toEqual([DISPLAY])
  })

  it("keeps legitimate falsy values in a well-formed confirmation", async () => {
    const harness = makeHarness({
      states: {
        [AUDIO]: state("idle", { volume_level: 0, is_volume_muted: false }),
      },
    })
    const result = (await tool.run(harness.ctx, {
      targetId: "living-room",
      action: "unmute",
    })) as { confirmation: Record<string, unknown> | null }
    expect(result.confirmation).toEqual({
      state: "idle",
      volumeLevel: 0,
      isVolumeMuted: false,
    })
  })

  it.each([
    null,
    undefined,
    false,
    0,
    "",
    "playing",
    [],
    {},
    { attributes: {} },
    { state: "playing" },
    { state: "playing", attributes: null },
    { state: "playing", attributes: false },
    { state: "playing", attributes: "junk" },
    { state: "playing", attributes: [] },
  ])(
    "rejects a falsey/malformed confirmation read (%s) as unavailable, still accepted",
    async (rawState) => {
      const harness = makeHarness({ rawState })
      const result = await tool.run(harness.ctx, {
        targetId: "living-room",
        action: "play",
      })
      expect(result).toMatchObject({
        status: "accepted",
        targetId: "living-room",
        action: "play",
        role: "playback",
        confirmationStatus: "unavailable",
        confirmation: null,
      })
      expect(harness.serviceCalls).toEqual([
        {
          domain: "media_player",
          service: "media_play",
          data: { entity_id: PLAYBACK },
        },
      ])
      expect(harness.stateCalls).toEqual([PLAYBACK])
    },
  )

  it.each([
    "",
    "   ",
    null,
    undefined,
    false,
    0,
    42,
    {},
    [],
    "unavailable",
    "unknown",
  ])(
    "rejects a falsey/malformed confirmation state (%s) as unavailable, still accepted",
    async (stateValue) => {
      const harness = makeHarness({
        rawState: { state: stateValue, attributes: {} },
      })
      const result = await tool.run(harness.ctx, {
        targetId: "living-room",
        action: "pause",
      })
      expect(result).toMatchObject({
        status: "accepted",
        confirmationStatus: "unavailable",
        confirmation: null,
      })
      expect(harness.serviceCalls).toEqual([
        {
          domain: "media_player",
          service: "media_pause",
          data: { entity_id: PLAYBACK },
        },
      ])
      expect(harness.stateCalls).toEqual([PLAYBACK])
    },
  )
})

describe("media_control Home Assistant failure", () => {
  it("surfaces a rejected service call and does not attempt confirmation", async () => {
    const harness = makeHarness({
      serviceError: new Error(
        `Home Assistant is unreachable for media_player.volume_set on ${AUDIO}`,
      ),
    })
    const error = await runError(harness.ctx, {
      targetId: "living-room",
      action: "set_volume",
      volume: 25,
    })

    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unavailable")
    // The public error must not echo the internal endpoint or raw service.
    expect((error as Error).message).not.toContain("media_player.volume_set")
    expect((error as Error).message).not.toContain(AUDIO)
    expect((error as Error).message).toContain("unreachable")
    expect(harness.serviceCalls).toEqual([
      {
        domain: "media_player",
        service: "volume_set",
        data: { entity_id: AUDIO, volume_level: 0.25 },
      },
    ])
    expect(harness.stateCalls).toEqual([])
  })
})
