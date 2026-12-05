import { describe, expect, it } from "vitest"
import type { ToolContext } from "../types.ts"
import {
  HomeToolError,
  type HomeTarget,
  type HomeToolContext,
} from "./contract.ts"
import { tool } from "./run-scene.ts"
import { ToolInputError } from "../tools/validate.ts"

type ServiceCall = [domain: string, service: string, data: Record<string, unknown>]

const SCENE_TARGET: HomeTarget = {
  id: "evening",
  name: "Evening",
  room: "Living room",
  kind: "scene",
  entityId: "scene.evening",
}

const SCRIPT_TARGET: HomeTarget = {
  id: "movie-night",
  name: "Movie night",
  room: "Living room",
  kind: "scene",
  entityId: "script.movie_night",
}

function makeHome(
  options: {
    targets?: HomeTarget[]
    service?: (domain: string, service: string, data: Record<string, unknown>) => Promise<void>
  } = {}
): { home: HomeToolContext; calls: ServiceCall[] } {
  const calls: ServiceCall[] = []
  const home: HomeToolContext = {
    targets: options.targets ?? [SCENE_TARGET, SCRIPT_TARGET],
    ha: {
      state: async () => {
        throw new Error("state must not be called")
      },
      service: async (domain, service, data) => {
        calls.push([domain, service, data])
        if (options.service) await options.service(domain, service, data)
      },
      snapshot: async () => {
        throw new Error("snapshot must not be called")
      },
    },
    captureAndroid: async () => {
      throw new Error("captureAndroid must not be called")
    },
    events: () => {
      throw new Error("events must not be called")
    },
  }
  return { home, calls }
}

function makeCtx(home?: HomeToolContext): ToolContext {
  return {
    devices: {
      adbDevices: () => [],
      adbDevice: () => null,
      homeAssistant: () => null,
      status: () => [],
    },
    ...(home ? { home } : {}),
    exec: async () => {
      throw new Error("exec must not be called")
    },
    fetch: async () => {
      throw new Error("fetch must not be called")
    },
    now: () => 1_700_000_000_000,
  } as unknown as ToolContext
}

describe("home_run_scene registration", () => {
  it("advertises a write tool with a closed schema requiring only targetId", () => {
    expect(tool.name).toBe("home_run_scene")
    expect(tool.effect).toBe("write")
    expect(tool.tags).toEqual(["scene"])
    expect(tool.inputSchema).toEqual({
      type: "object",
      properties: {
        targetId: {
          type: "string",
          description: expect.stringContaining("configured scene target"),
          minLength: 1,
          maxLength: 200,
        },
      },
      required: ["targetId"],
      additionalProperties: false,
    })
  })
})

describe("home_run_scene", () => {
  it("maps a scene target to scene.turn_on and reports acceptance", async () => {
    const { home, calls } = makeHome()
    const result = await tool.run(makeCtx(home), { targetId: "evening" })

    expect(calls).toEqual([
      ["scene", "turn_on", { entity_id: "scene.evening" }],
    ])
    expect(result).toEqual({
      status: "accepted",
      accepted: true,
      targetId: "evening",
      name: "Evening",
    })
  })

  it("maps a script-backed scene target to script.turn_on", async () => {
    const { home, calls } = makeHome()
    const result = await tool.run(makeCtx(home), { targetId: "movie-night" })

    expect(calls).toEqual([
      ["script", "turn_on", { entity_id: "script.movie_night" }],
    ])
    expect(result).toMatchObject({
      status: "accepted",
      accepted: true,
      targetId: "movie-night",
    })
  })

  it("does not claim completion in the result", async () => {
    const { home } = makeHome()
    const result = (await tool.run(makeCtx(home), {
      targetId: "evening",
    })) as Record<string, unknown>

    expect(result["status"]).toBe("accepted")
    expect(result["completed"]).toBeUndefined()
    expect(result["done"]).toBeUndefined()
  })

  it("rejects an unavailable target without calling any service", async () => {
    const { home, calls } = makeHome()
    const error = await tool
      .run(makeCtx(home), { targetId: "missing" })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(HomeToolError)
    expect(error).toMatchObject({
      code: "unavailable",
      message: "That target is not available.",
    })
    expect(calls).toEqual([])
  })

  it("rejects a target id scoped to a different kind", async () => {
    const entityTarget: HomeTarget = {
      id: "kitchen-light",
      name: "Kitchen light",
      room: "Kitchen",
      kind: "entity",
      entityId: "light.kitchen",
    }
    const { home, calls } = makeHome({ targets: [entityTarget] })

    await expect(
      tool.run(makeCtx(home), { targetId: "kitchen-light" })
    ).rejects.toMatchObject({ code: "unavailable" })
    expect(calls).toEqual([])
  })

  it("rejects arbitrary service, domain and data arguments at runtime", async () => {
    const { home, calls } = makeHome()
    const ctx = makeCtx(home)
    const attempts: Array<Record<string, unknown>> = [
      { targetId: "evening", service: "turn_off" },
      { targetId: "evening", domain: "light", service: "turn_on" },
      {
        targetId: "evening",
        domain: "scene",
        service: "turn_on",
        data: { entity_id: "scene.other" },
      },
      { targetId: "evening", entityId: "scene.other" },
      { targetId: "evening", entity_id: "scene.other" },
    ]

    for (const input of attempts) {
      await expect(tool.run(ctx, input)).rejects.toBeInstanceOf(ToolInputError)
    }
    expect(calls).toEqual([])
  })

  it("requires targetId", async () => {
    const { home, calls } = makeHome()

    await expect(tool.run(makeCtx(home), {})).rejects.toBeInstanceOf(
      ToolInputError
    )
    await expect(
      tool.run(makeCtx(home), { targetId: "  " })
    ).rejects.toBeInstanceOf(ToolInputError)
    expect(calls).toEqual([])
  })

  it("rejects a configured entity that is neither scene nor script", async () => {
    const badTarget: HomeTarget = {
      id: "bad",
      name: "Bad",
      room: "Living room",
      kind: "scene",
      entityId: "light.evening",
    }
    const { home, calls } = makeHome({ targets: [badTarget] })

    const error = await tool
      .run(makeCtx(home), { targetId: "bad" })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(HomeToolError)
    expect(error).toMatchObject({ code: "invalid" })
    expect(calls).toEqual([])
  })

  it("passes upstream HomeToolError failures through without retrying", async () => {
    const upstream = new HomeToolError(
      "offline",
      "Home Assistant is offline."
    )
    const { home, calls } = makeHome({
      service: async () => {
        throw upstream
      },
    })

    const error = await tool
      .run(makeCtx(home), { targetId: "evening" })
      .catch((caught: unknown) => caught)

    expect(error).toBe(upstream)
    expect(calls).toEqual([
      ["scene", "turn_on", { entity_id: "scene.evening" }],
    ])
  })

  it("reports unconfigured home tools as unavailable without calling any service", async () => {
    await expect(
      tool.run(makeCtx(undefined), { targetId: "evening" })
    ).rejects.toMatchObject({
      code: "unavailable",
      message: "This home tool is not configured.",
    })
  })
})
