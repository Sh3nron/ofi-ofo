import { describe, expect, it } from "vitest"
import type { ToolContext } from "../types.ts"
import type { HomeTarget, HomeToolContext } from "./contract.ts"
import { HomeToolError } from "./contract.ts"
import {
  ANNOUNCE_MAX_PLAYERS,
  ANNOUNCE_MAX_TEXT_LENGTH,
  tool,
} from "./announce.ts"
import { ToolInputError } from "../tools/validate.ts"

const TTS_ENTITY = "tts.google_translate"
const KITCHEN = "media_player.kitchen"
const HALLWAY = "media_player.hallway"
const BEDROOM = "media_player.bedroom"
const PLAYER_FAILURE = "That speaker did not accept the announcement."

interface HaCall {
  domain: string
  service: string
  data: Record<string, unknown>
}

interface PlayerResult {
  index: number
  status: "accepted" | "failed"
  error?: string
}

interface AnnounceResult {
  targetId: string
  accepted: number
  failed: number
  players: PlayerResult[]
}

function speakerTarget(players: string[]): HomeTarget {
  return {
    id: "downstairs",
    name: "Downstairs speakers",
    room: "Hallway",
    kind: "speaker",
    players,
    ttsEntity: TTS_ENTITY,
  }
}

function makeCtx(
  options: {
    targets?: HomeTarget[]
    failPlayers?: ReadonlySet<string>
    delayMs?: number
  } = {}
): { ctx: ToolContext; calls: HaCall[]; maxActive: () => number } {
  const calls: HaCall[] = []
  const failPlayers = options.failPlayers ?? new Set<string>()
  let active = 0
  let peakActive = 0

  const home: HomeToolContext = {
    targets: options.targets ?? [speakerTarget([KITCHEN, HALLWAY, BEDROOM])],
    ha: {
      state: async () => {
        throw new Error("announce must not read entity state")
      },
      service: async (domain, service, data) => {
        calls.push({ domain, service, data: { ...data } })
        active += 1
        peakActive = Math.max(peakActive, active)
        try {
          if (options.delayMs) {
            await new Promise((resolve) =>
              setTimeout(resolve, options.delayMs)
            )
          }
          const player = String(data.media_player_entity_id)
          if (failPlayers.has(player)) {
            // Deliberately echo the message and entity id: the tool must
            // never forward this text to the caller or the audit log.
            throw new Error(
              `HA failed for ${player}: "${String(data.message)}"`
            )
          }
        } finally {
          active -= 1
        }
      },
      snapshot: async () => {
        throw new Error("announce must not take snapshots")
      },
    },
    captureAndroid: async () => new Uint8Array(),
    events: () => ({ events: [], connected: true, gapSince: null }),
  }

  const ctx = {
    home,
    devices: {
      adbDevices: () => [],
      adbDevice: () => null,
      homeAssistant: () => null,
      status: () => [],
    },
    exec: async () => {
      throw new Error("announce must not exec")
    },
    fetch: async () => {
      throw new Error("announce must not fetch directly")
    },
    now: () => 1_700_000_000_000,
  }

  return { ctx: ctx as unknown as ToolContext, calls, maxActive: () => peakActive }
}

async function run(
  ctx: ToolContext,
  input: Record<string, unknown>
): Promise<AnnounceResult> {
  return (await tool.run(ctx, input)) as AnnounceResult
}

async function thrownMessage(
  ctx: ToolContext,
  input: Record<string, unknown>
): Promise<Error> {
  try {
    await tool.run(ctx, input)
  } catch (error) {
    return error as Error
  }
  throw new Error("expected run to throw")
}

describe("home_announce registration", () => {
  it("is a write tool called home_announce with only targetId and text", () => {
    expect(tool.name).toBe("home_announce")
    expect(tool.effect).toBe("write")
    expect(tool.tags).toEqual(["home"])
    expect(tool.inputSchema).toMatchObject({
      type: "object",
      required: ["targetId", "text"],
      additionalProperties: false,
      properties: {
        targetId: { type: "string" },
        text: { type: "string", maxLength: ANNOUNCE_MAX_TEXT_LENGTH },
      },
    })
    const properties = tool.inputSchema.properties as Record<string, unknown>
    expect(Object.keys(properties).sort()).toEqual(["targetId", "text"])
  })
})

describe("home_announce", () => {
  it("hands the announcement to every configured player via fixed tts.speak only", async () => {
    const { ctx, calls } = makeCtx()

    const result = await run(ctx, {
      targetId: "downstairs",
      text: "  Dinner is ready  ",
    })

    expect(calls).toEqual([
      {
        domain: "tts",
        service: "speak",
        data: {
          entity_id: TTS_ENTITY,
          media_player_entity_id: KITCHEN,
          message: "Dinner is ready",
        },
      },
      {
        domain: "tts",
        service: "speak",
        data: {
          entity_id: TTS_ENTITY,
          media_player_entity_id: HALLWAY,
          message: "Dinner is ready",
        },
      },
      {
        domain: "tts",
        service: "speak",
        data: {
          entity_id: TTS_ENTITY,
          media_player_entity_id: BEDROOM,
          message: "Dinner is ready",
        },
      },
    ])
    // "accepted" is exact: a resolved tts.speak call means the TTS
    // upstream accepted the request, not that anything was played aloud.
    // The exact-object match also proves there is no announced/truncated
    // field left on the public result.
    expect(result).toEqual({
      targetId: "downstairs",
      accepted: 3,
      failed: 0,
      players: [
        { index: 0, status: "accepted" },
        { index: 1, status: "accepted" },
        { index: 2, status: "accepted" },
      ],
    })
    // Neither the entity ids nor the message text are echoed back.
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain("media_player.")
    expect(serialized).not.toContain("tts.")
    expect(serialized).not.toContain("Dinner is ready")
  })

  it("reports partial success with a generic error and no retry", async () => {
    const secretText = "the gate code is under the mat"
    const { ctx, calls } = makeCtx({ failPlayers: new Set([HALLWAY]) })

    const result = await run(ctx, {
      targetId: "downstairs",
      text: secretText,
    })

    // Exactly one attempt per player: the failed speaker is not retried.
    expect(calls).toHaveLength(3)
    expect(
      calls.filter((call) => call.data.media_player_entity_id === HALLWAY)
    ).toHaveLength(1)
    expect(result.accepted).toBe(2)
    expect(result.failed).toBe(1)
    expect(result.players).toEqual([
      { index: 0, status: "accepted" },
      { index: 1, status: "failed", error: PLAYER_FAILURE },
      { index: 2, status: "accepted" },
    ])
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain(secretText)
    expect(serialized).not.toContain("media_player.")
    expect(serialized).not.toContain("HA failed")
  })

  it("throws a generic error when every player fails", async () => {
    const secretText = "a message that must not leak"
    const { ctx, calls } = makeCtx({
      failPlayers: new Set([KITCHEN, HALLWAY, BEDROOM]),
    })

    const error = await thrownMessage(ctx, {
      targetId: "downstairs",
      text: secretText,
    })

    expect(error).toBeInstanceOf(HomeToolError)
    expect(error.message).toBe("No speaker accepted the announcement.")
    expect(error.message).not.toContain(secretText)
    expect(error.message).not.toContain("media_player.")
    expect(error.message).not.toContain("HA failed")
    expect(calls).toHaveLength(3)
  })

  it("rejects text longer than 300 code points instead of truncating it", async () => {
    const { ctx, calls } = makeCtx({ targets: [speakerTarget([KITCHEN])] })
    const text = `${"x".repeat(ANNOUNCE_MAX_TEXT_LENGTH)}TAIL-BEYOND-THE-LIMIT`

    const error = await thrownMessage(ctx, { targetId: "downstairs", text })

    // Rejected outright: nothing is spoken with altered meaning, and the
    // error names only the field — never any of the caller's text.
    expect(error).toBeInstanceOf(ToolInputError)
    expect(error.message).toBe("text must be at most 300 characters")
    expect(error.message).not.toContain("TAIL")
    expect(calls).toEqual([])
  })

  it("counts the 300-character limit in Unicode code points", async () => {
    const { ctx, calls } = makeCtx({ targets: [speakerTarget([KITCHEN])] })
    // 299 ASCII chars + one astral emoji = 300 code points (301 UTF-16
    // units): exactly at the limit, so it is accepted unchanged.
    const text = `${"a".repeat(ANNOUNCE_MAX_TEXT_LENGTH - 1)}😀`

    const result = await run(ctx, { targetId: "downstairs", text })

    expect(calls).toHaveLength(1)
    expect(calls[0]?.data.message).toBe(text)
    expect(result.accepted).toBe(1)

    // One more emoji is 301 code points: rejected, nothing sent.
    const over = makeCtx({ targets: [speakerTarget([KITCHEN])] })
    const error = await thrownMessage(over.ctx, {
      targetId: "downstairs",
      text: `${text}😀`,
    })
    expect(error).toBeInstanceOf(ToolInputError)
    expect(over.calls).toEqual([])
  })

  it("rejects missing, blank, or non-string text without calling HA", async () => {
    const cases: Array<Record<string, unknown>> = [
      { targetId: "downstairs" },
      { targetId: "downstairs", text: "" },
      { targetId: "downstairs", text: "   " },
      { targetId: "downstairs", text: 42 },
      { targetId: "downstairs", text: { spoken: "secret-object-text" } },
      { text: "hello" },
      { targetId: " ", text: "hello" },
    ]
    for (const input of cases) {
      const { ctx, calls } = makeCtx()
      const error = await thrownMessage(ctx, input)
      expect(error.message).not.toContain("secret-object-text")
      expect(calls).toEqual([])
    }
  })

  it("rejects targets outside the grant without calling HA", async () => {
    const sceneTarget: HomeTarget = {
      id: "movie_night",
      name: "Movie night",
      room: "Living room",
      kind: "scene",
      entityId: "scene.movie_night",
    }
    const cases: Array<Record<string, unknown>> = [
      // A speaker target that is not granted to this caller.
      { targetId: "upstairs", text: "hello" },
      // A raw entity id is not a target id.
      { targetId: KITCHEN, text: "hello" },
      // The TTS entity cannot be addressed as a target either.
      { targetId: TTS_ENTITY, text: "hello" },
      // A granted non-speaker target cannot announce.
      { targetId: "movie_night", text: "hello" },
    ]
    for (const input of cases) {
      const { ctx, calls } = makeCtx({
        targets: [speakerTarget([KITCHEN]), sceneTarget],
      })
      const error = await thrownMessage(ctx, input)
      expect(error).toBeInstanceOf(HomeToolError)
      expect(error.message).toBe("That target is not available.")
      expect(calls).toEqual([])
    }
  })

  it("rejects caller-supplied players, entities, groups and services", async () => {
    // Runtime closed-input check, consistent with other write tools: any
    // field other than targetId/text is an error before anything runs,
    // so a caller can never steer the announcement outside the grant.
    const extras: Array<Record<string, unknown>> = [
      { players: ["media_player.evil"] },
      { entityId: "media_player.evil" },
      { media_player_entity_id: "media_player.evil" },
      { group: "media_player.evil" },
      { ttsEntity: "tts.evil" },
      { domain: "media_player", service: "volume_set" },
      { volume: 1 },
      { language: "en" },
    ]
    for (const extra of extras) {
      const { ctx, calls } = makeCtx()
      const error = await thrownMessage(ctx, {
        targetId: "downstairs",
        text: "hello everyone",
        ...extra,
      })
      expect(error).toBeInstanceOf(ToolInputError)
      expect(error.message).toMatch(/^Unexpected argument: /)
      expect(calls).toEqual([])
    }
  })

  it("bounds fanout: caps attempted players and concurrency, one status each", async () => {
    // Aligned with the shared config cap on players per speaker target.
    expect(ANNOUNCE_MAX_PLAYERS).toBe(8)
    const players = Array.from(
      { length: ANNOUNCE_MAX_PLAYERS + 5 },
      (_unused, index) => `media_player.speaker_${index}`
    )
    const { ctx, calls, maxActive } = makeCtx({
      targets: [speakerTarget(players)],
      delayMs: 2,
    })

    const result = await run(ctx, { targetId: "downstairs", text: "hi" })

    expect(calls).toHaveLength(ANNOUNCE_MAX_PLAYERS)
    expect(maxActive()).toBeLessThanOrEqual(4)
    expect(result.players).toHaveLength(players.length)
    expect(result.accepted).toBe(ANNOUNCE_MAX_PLAYERS)
    expect(result.failed).toBe(5)
    expect(result.players[ANNOUNCE_MAX_PLAYERS]).toEqual({
      index: ANNOUNCE_MAX_PLAYERS,
      status: "failed",
      error: PLAYER_FAILURE,
    })
    expect(result.players[players.length - 1]).toEqual({
      index: players.length - 1,
      status: "failed",
      error: PLAYER_FAILURE,
    })
  })

  it("attempts once per unique player when the config repeats one", async () => {
    const { ctx, calls } = makeCtx({
      targets: [speakerTarget([KITCHEN, KITCHEN, `  ${HALLWAY}  `])],
    })

    const result = await run(ctx, { targetId: "downstairs", text: "hi" })

    expect(calls.map((call) => call.data.media_player_entity_id)).toEqual([
      KITCHEN,
      HALLWAY,
    ])
    expect(result.players).toEqual([
      { index: 0, status: "accepted" },
      { index: 1, status: "accepted" },
    ])
  })

  it("fails generically when no home tool context is configured", async () => {
    const { ctx, calls } = makeCtx()
    const unconfigured = { ...ctx, home: undefined } as unknown as ToolContext

    const error = await thrownMessage(unconfigured, {
      targetId: "downstairs",
      text: "hello",
    })

    expect(error).toBeInstanceOf(HomeToolError)
    expect(error.message).toBe("This home tool is not configured.")
    expect(error.message).not.toContain("hello")
    expect(calls).toEqual([])
  })

  it("fails generically for a speaker target with no usable players", async () => {
    const { ctx, calls } = makeCtx({
      targets: [speakerTarget([])],
    })

    const error = await thrownMessage(ctx, {
      targetId: "downstairs",
      text: "hello",
    })

    expect(error).toBeInstanceOf(HomeToolError)
    expect(error.message).toBe("No speaker accepted the announcement.")
    expect(error.message).not.toContain("hello")
    expect(calls).toEqual([])
  })
})
