import { describe, expect, it } from "vitest"
import type { ToolContext } from "../types.ts"
import { assertEntityId, tools, trimAttributes } from "./homeassistant.ts"
import { ToolInputError } from "./validate.ts"

const TOKEN = "ha-token-for-tests"
const NOT_CONFIGURED =
  "Home Assistant is not configured. Add its URL and a long-lived token in the gateway dashboard."

interface CapturedCall {
  url: string
  init?: RequestInit
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function makeFetch(handler: (url: string, init?: RequestInit) => Response): {
  calls: CapturedCall[]
  fetchImpl: typeof fetch
} {
  const calls: CapturedCall[] = []
  const fetchImpl = (async (
    input: unknown,
    init?: RequestInit
  ): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : String((input as { url?: unknown } | null)?.url ?? input)
    calls.push({ url, init })
    return handler(url, init)
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

function makeCtx(
  fetchImpl: typeof fetch,
  options: {
    configured?: boolean
    url?: string
    now?: number
  } = {}
): ToolContext {
  const configured = options.configured ?? true
  const ctx = {
    devices: {
      adbDevices: () => [],
      adbDevice: () => null,
      homeAssistant: () =>
        configured
          ? {
              url: options.url ?? "http://homeassistant.local:8123",
              token: TOKEN,
              createdAt: 1,
            }
          : null,
      status: () => [],
    },
    fetch: fetchImpl,
    now: () => options.now ?? Date.parse("2024-01-02T12:00:00.000Z"),
  }
  return ctx as unknown as ToolContext
}

function tool(name: string) {
  const found = tools.find((candidate) => candidate.name === name)
  if (!found) throw new Error(`${name} is not registered`)
  return found
}

function headerValue(init: RequestInit | undefined, name: string): string {
  const headers = init?.headers as Record<string, string> | undefined
  return headers?.[name] ?? ""
}

describe("assertEntityId", () => {
  it("accepts and trims valid entity ids", () => {
    expect(assertEntityId("light.kitchen")).toBe("light.kitchen")
    expect(assertEntityId("  sensor.living_room_temperature  ")).toBe(
      "sensor.living_room_temperature"
    )
    expect(assertEntityId("Light.Kitchen_2")).toBe("Light.Kitchen_2")
    expect(assertEntityId(`light.${"a".repeat(194)}`)).toHaveLength(200)
  })

  it("rejects malformed and over-long entity ids", () => {
    const invalid = [
      "",
      "   ",
      "light",
      "light.",
      ".kitchen",
      "light.kitchen.extra",
      "light-kitchen",
      "light kitchen",
      "light.kitchen!",
      `light.${"a".repeat(195)}`,
    ]
    for (const value of invalid) {
      expect(() => assertEntityId(value)).toThrow(ToolInputError)
    }
    expect(() => assertEntityId(42 as unknown as string)).toThrow(
      ToolInputError
    )
  })
})

describe("trimAttributes", () => {
  it("returns an empty object for non-object attributes", () => {
    expect(trimAttributes(undefined)).toEqual({})
    expect(trimAttributes(null)).toEqual({})
    expect(trimAttributes("attributes")).toEqual({})
    expect(trimAttributes(42)).toEqual({})
    expect(trimAttributes(["friendly_name"])).toEqual({})
  })

  it("keeps primitives and short primitive arrays and drops noisy values", () => {
    const result = trimAttributes({
      friendly_name: "Kitchen",
      icon: "mdi:lightbulb",
      entity_picture: "/api/homeassistant/files/kitchen.jpg",
      attribution: "Example attribution",
      brightness: 200,
      on: true,
      nothing: null,
      modes: ["color_temp", "hs"],
      scores: [1, 2, 3],
      long_text: "x".repeat(301),
      exact_text: "y".repeat(300),
      mixed: [{ value: 1 }],
      nested: { a: 1, b: "short" },
      big_nested: { text: "z".repeat(500) },
      long_list: Array.from({ length: 100 }, (_item, index) => 1000 + index),
    })
    expect(result).toEqual({
      friendly_name: "Kitchen",
      icon: "mdi:lightbulb",
      brightness: 200,
      on: true,
      nothing: null,
      modes: ["color_temp", "hs"],
      scores: [1, 2, 3],
      exact_text: "y".repeat(300),
      nested: { a: 1, b: "short" },
    })
  })
})

describe("homeassistant tool registration", () => {
  it("registers the five tools with the right effects and tags", () => {
    expect(tools.map((entry) => entry.name)).toEqual([
      "homeassistant_ping",
      "homeassistant_states",
      "homeassistant_get_state",
      "homeassistant_history",
      "homeassistant_call_service",
    ])
    for (const entry of tools) {
      expect(entry.tags).toEqual(["homeassistant"])
      expect(entry.description).toContain("Home Assistant")
      expect(entry.description).toContain("LAN")
    }
    expect(tool("homeassistant_ping").effect).toBe("read")
    expect(tool("homeassistant_states").effect).toBe("read")
    expect(tool("homeassistant_get_state").effect).toBe("read")
    expect(tool("homeassistant_history").effect).toBe("read")
    expect(tool("homeassistant_call_service").effect).toBe("write")
    expect(tool("homeassistant_call_service").description).toContain(
      "changes real devices"
    )
    expect(tool("homeassistant_call_service").description).toContain(
      "lights, locks, covers or climate"
    )
    expect(tool("homeassistant_call_service").description).toContain(
      "Ask the user first"
    )
  })
})

describe("homeassistant configuration", () => {
  it("throws the not-configured error from every tool without fetching", async () => {
    const { calls, fetchImpl } = makeFetch(() => {
      throw new Error("fetch must not be called")
    })
    const ctx = makeCtx(fetchImpl, { configured: false })
    const cases: Array<[string, Record<string, unknown>]> = [
      ["homeassistant_ping", {}],
      ["homeassistant_states", {}],
      ["homeassistant_get_state", { entityId: "light.kitchen" }],
      ["homeassistant_history", { entityId: "light.kitchen" }],
      [
        "homeassistant_call_service",
        { domain: "light", service: "turn_on", entityId: "light.kitchen" },
      ],
    ]
    for (const [name, input] of cases) {
      await expect(tool(name).run(ctx, input)).rejects.toThrow(NOT_CONFIGURED)
    }
    expect(calls).toEqual([])
  })
})

describe("homeassistant_ping", () => {
  it("checks the API, strips a trailing slash and sends auth headers", async () => {
    const { calls, fetchImpl } = makeFetch(() =>
      jsonResponse({ message: "API running." })
    )
    const ctx = makeCtx(fetchImpl, {
      url: "http://homeassistant.local:8123/",
    })
    await expect(tool("homeassistant_ping").run(ctx, {})).resolves.toEqual({
      ok: true,
      message: "API running.",
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe("http://homeassistant.local:8123/api/")
    expect(calls[0]?.init?.method).toBe("GET")
    expect(headerValue(calls[0]?.init, "Authorization")).toBe(`Bearer ${TOKEN}`)
    expect(headerValue(calls[0]?.init, "content-type")).toBe("application/json")
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal)
  })

  it("surfaces non-2xx answers without leaking the token", async () => {
    const { fetchImpl } = makeFetch(
      () => new Response("unauthorized", { status: 401 })
    )
    const ctx = makeCtx(fetchImpl)
    let message = ""
    try {
      await tool("homeassistant_ping").run(ctx, {})
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toBe("Home Assistant answered 401: unauthorized")
    expect(message).not.toContain(TOKEN)
    expect(message).not.toContain("Authorization")
  })
})

const STATES = [
  {
    entity_id: "light.kitchen",
    state: "on",
    attributes: {
      friendly_name: "Kitchen",
      entity_picture: "/api/homeassistant/files/kitchen.jpg",
      icon: "mdi:lightbulb",
      brightness: 200,
    },
    last_changed: "2024-01-02T11:00:00.000Z",
  },
  {
    entity_id: "sensor.temperature",
    state: "21.5",
    attributes: { friendly_name: "Temperature" },
    last_changed: "2024-01-02T11:05:00.000Z",
  },
  {
    entity_id: "light.bedroom",
    state: "off",
    attributes: { friendly_name: "Bedroom lamp" },
    last_changed: "2024-01-02T10:00:00.000Z",
  },
  {
    entity_id: "climate.living_room",
    state: "heat",
    attributes: { friendly_name: "Living room thermostat" },
    last_changed: "2024-01-02T09:00:00.000Z",
  },
]

describe("homeassistant_states", () => {
  it("sorts entities and trims attributes", async () => {
    const { calls, fetchImpl } = makeFetch(() => jsonResponse(STATES))
    const ctx = makeCtx(fetchImpl)
    const result = (await tool("homeassistant_states").run(ctx, {})) as {
      count: number
      total: number
      entities: Array<{
        entityId: string
        state: string
        name?: string
        lastChanged?: string
        attributes: Record<string, unknown>
      }>
    }
    expect(calls[0]?.url).toBe("http://homeassistant.local:8123/api/states")
    expect(result.count).toBe(4)
    expect(result.total).toBe(4)
    expect(result.entities.map((entity) => entity.entityId)).toEqual([
      "climate.living_room",
      "light.bedroom",
      "light.kitchen",
      "sensor.temperature",
    ])
    expect(result.entities[2]).toEqual({
      entityId: "light.kitchen",
      state: "on",
      name: "Kitchen",
      lastChanged: "2024-01-02T11:00:00.000Z",
      attributes: {
        friendly_name: "Kitchen",
        icon: "mdi:lightbulb",
        brightness: 200,
      },
    })
  })

  it("filters by exact domain and case-insensitive search and caps with limit", async () => {
    const { fetchImpl } = makeFetch(() => jsonResponse(STATES))
    const ctx = makeCtx(fetchImpl)

    const byDomain = (await tool("homeassistant_states").run(ctx, {
      domain: "light",
    })) as {
      count: number
      total: number
      entities: Array<{ entityId: string }>
    }
    expect(byDomain.total).toBe(2)
    expect(byDomain.entities.map((entity) => entity.entityId)).toEqual([
      "light.bedroom",
      "light.kitchen",
    ])

    const bySearch = (await tool("homeassistant_states").run(ctx, {
      search: "BEDROOM LAMP",
    })) as { total: number; entities: Array<{ entityId: string }> }
    expect(bySearch.total).toBe(1)
    expect(bySearch.entities[0]?.entityId).toBe("light.bedroom")

    const limited = (await tool("homeassistant_states").run(ctx, {
      domain: "light",
      limit: 1,
    })) as { count: number; total: number; entities: unknown[] }
    expect(limited.count).toBe(1)
    expect(limited.total).toBe(2)
  })

  it("defaults to 50 entities and clamps larger limits to 100", async () => {
    const many = Array.from({ length: 120 }, (_item, index) => ({
      entity_id: `sensor.sensor_${index}`,
      state: String(index),
      attributes: {},
      last_changed: "2024-01-02T11:00:00.000Z",
    }))
    const { fetchImpl } = makeFetch(() => jsonResponse(many))
    const ctx = makeCtx(fetchImpl)
    const defaulted = (await tool("homeassistant_states").run(ctx, {})) as {
      count: number
      total: number
    }
    expect(defaulted.count).toBe(50)
    expect(defaulted.total).toBe(120)
    const clamped = (await tool("homeassistant_states").run(ctx, {
      limit: 500,
    })) as { count: number; total: number }
    expect(clamped.count).toBe(100)
    expect(clamped.total).toBe(120)
  })

  it("rejects invalid domain, search and limit inputs before fetching", async () => {
    const { calls, fetchImpl } = makeFetch(() => jsonResponse(STATES))
    const ctx = makeCtx(fetchImpl)
    await expect(
      tool("homeassistant_states").run(ctx, { domain: "light.bad!" })
    ).rejects.toThrow(ToolInputError)
    await expect(
      tool("homeassistant_states").run(ctx, { limit: 0 })
    ).rejects.toThrow(ToolInputError)
    await expect(
      tool("homeassistant_states").run(ctx, { limit: 1.5 })
    ).rejects.toThrow(ToolInputError)
    expect(calls).toEqual([])
  })
})

describe("homeassistant_get_state", () => {
  it("returns one normalized entity", async () => {
    const { calls, fetchImpl } = makeFetch(() =>
      jsonResponse({
        entity_id: "light.kitchen",
        state: "on",
        attributes: {
          friendly_name: "Kitchen",
          entity_picture: "/hidden.jpg",
          brightness: 180,
        },
        last_changed: "2024-01-02T11:00:00.000Z",
      })
    )
    const ctx = makeCtx(fetchImpl)
    await expect(
      tool("homeassistant_get_state").run(ctx, {
        entityId: "light.kitchen",
      })
    ).resolves.toEqual({
      entityId: "light.kitchen",
      state: "on",
      name: "Kitchen",
      lastChanged: "2024-01-02T11:00:00.000Z",
      attributes: { friendly_name: "Kitchen", brightness: 180 },
    })
    expect(calls[0]?.url).toBe(
      "http://homeassistant.local:8123/api/states/light.kitchen"
    )
  })

  it("turns a 404 into a friendly missing-entity error", async () => {
    const { fetchImpl } = makeFetch(
      () => new Response("not found", { status: 404 })
    )
    const ctx = makeCtx(fetchImpl)
    await expect(
      tool("homeassistant_get_state").run(ctx, {
        entityId: "light.nope",
      })
    ).rejects.toThrow("Home Assistant has no entity called light.nope.")
  })

  it("rejects a bad entity id before fetching", async () => {
    const { calls, fetchImpl } = makeFetch(() => jsonResponse({}))
    const ctx = makeCtx(fetchImpl)
    await expect(
      tool("homeassistant_get_state").run(ctx, { entityId: "nope" })
    ).rejects.toThrow(ToolInputError)
    expect(calls).toEqual([])
  })
})

describe("homeassistant_history", () => {
  it("requests the period before now and maps points", async () => {
    const { calls, fetchImpl } = makeFetch(() =>
      jsonResponse([
        [
          {
            entity_id: "light.kitchen",
            state: "off",
            last_changed: "2024-01-01T12:00:00.000Z",
          },
          {
            entity_id: "light.kitchen",
            state: "on",
            last_changed: "2024-01-01T13:00:00.000Z",
          },
        ],
      ])
    )
    const ctx = makeCtx(fetchImpl)
    await expect(
      tool("homeassistant_history").run(ctx, {
        entityId: "light.kitchen",
      })
    ).resolves.toEqual({
      entityId: "light.kitchen",
      points: [
        { state: "off", at: "2024-01-01T12:00:00.000Z" },
        { state: "on", at: "2024-01-01T13:00:00.000Z" },
      ],
    })
    expect(calls[0]?.url).toBe(
      "http://homeassistant.local:8123/api/history/period/2024-01-01T12:00:00.000Z?filter_entity_id=light.kitchen&minimal_response=true"
    )
  })

  it("caps long histories at 100 evenly spaced points including the ends", async () => {
    const entries = Array.from({ length: 250 }, (_item, index) => ({
      entity_id: "sensor.temperature",
      state: String(index),
      last_changed: `t${index}`,
    }))
    const { fetchImpl } = makeFetch(() => jsonResponse([entries]))
    const ctx = makeCtx(fetchImpl)
    const result = (await tool("homeassistant_history").run(ctx, {
      entityId: "sensor.temperature",
      hours: 6,
    })) as { points: Array<{ state: string; at: string }> }
    expect(result.points).toHaveLength(100)
    expect(result.points[0]).toEqual({ state: "0", at: "t0" })
    expect(result.points[99]).toEqual({ state: "249", at: "t249" })
  })

  it("rejects hours outside 1 to 168 before fetching", async () => {
    const { calls, fetchImpl } = makeFetch(() => jsonResponse([]))
    const ctx = makeCtx(fetchImpl)
    await expect(
      tool("homeassistant_history").run(ctx, {
        entityId: "light.kitchen",
        hours: 0,
      })
    ).rejects.toThrow(ToolInputError)
    await expect(
      tool("homeassistant_history").run(ctx, {
        entityId: "light.kitchen",
        hours: 169,
      })
    ).rejects.toThrow(ToolInputError)
    expect(calls).toEqual([])
  })
})

describe("homeassistant_call_service", () => {
  it("posts the entity and service data and reports changed entities", async () => {
    const { calls, fetchImpl } = makeFetch(() =>
      jsonResponse([
        { entity_id: "light.kitchen", state: "on" },
        { id: "light.hallway" },
      ])
    )
    const ctx = makeCtx(fetchImpl, {
      url: "http://homeassistant.local:8123/",
    })
    await expect(
      tool("homeassistant_call_service").run(ctx, {
        domain: "light",
        service: "turn_on",
        entityId: "light.kitchen",
        data: { brightness: 200 },
      })
    ).resolves.toEqual({
      changed: 2,
      entities: ["light.kitchen", "light.hallway"],
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe(
      "http://homeassistant.local:8123/api/services/light/turn_on"
    )
    expect(calls[0]?.init?.method).toBe("POST")
    expect(headerValue(calls[0]?.init, "Authorization")).toBe(`Bearer ${TOKEN}`)
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      entity_id: "light.kitchen",
      brightness: 200,
    })
  })

  it("caps reported entities at 100", async () => {
    const changed = Array.from({ length: 120 }, (_item, index) => ({
      entity_id: `light.light_${index}`,
    }))
    const { fetchImpl } = makeFetch(() => jsonResponse(changed))
    const ctx = makeCtx(fetchImpl)
    const result = (await tool("homeassistant_call_service").run(ctx, {
      domain: "light",
      service: "turn_on",
    })) as { changed: number; entities: string[] }
    expect(result.changed).toBe(100)
    expect(result.entities).toHaveLength(100)
    expect(result.entities[0]).toBe("light.light_0")
  })

  it("rejects invalid services, entities and oversized data before fetching", async () => {
    const { calls, fetchImpl } = makeFetch(() => jsonResponse([]))
    const ctx = makeCtx(fetchImpl)
    const run = tool("homeassistant_call_service").run.bind(
      tool("homeassistant_call_service")
    )
    await expect(
      run(ctx, { domain: "light.bad", service: "turn_on" })
    ).rejects.toThrow(ToolInputError)
    await expect(
      run(ctx, { domain: "light", service: "turn on" })
    ).rejects.toThrow(ToolInputError)
    await expect(
      run(ctx, {
        domain: "light",
        service: "turn_on",
        entityId: "kitchen",
      })
    ).rejects.toThrow(ToolInputError)
    await expect(
      run(ctx, {
        domain: "light",
        service: "turn_on",
        data: Object.fromEntries(
          Array.from({ length: 31 }, (_item, index) => [`k${index}`, index])
        ),
      })
    ).rejects.toThrow(ToolInputError)
    await expect(
      run(ctx, {
        domain: "light",
        service: "turn_on",
        data: { text: "x".repeat(8193) },
      })
    ).rejects.toThrow(ToolInputError)
    expect(calls).toEqual([])
  })
})
