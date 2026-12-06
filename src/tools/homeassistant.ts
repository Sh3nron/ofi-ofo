import type { ToolContext, ToolDefinition } from "../types.ts"
import {
  ToolInputError,
  num,
  numberProperty,
  objectProperty,
  record,
  schema,
  str,
  stringProperty,
} from "./validate.ts"

const NOT_CONFIGURED_MESSAGE =
  "Home Assistant is not configured. Add its URL and a long-lived token in the gateway dashboard."
const REQUEST_TIMEOUT_MS = 15_000
const MAX_ENTITY_ID_LENGTH = 200
const ENTITY_ID_PATTERN = /^[a-z0-9_]+\.[a-z0-9_]+$/i
const DOMAIN_PATTERN = /^[a-z0-9_]+$/i
const SERVICE_NAME_PATTERN = /^[a-z0-9_]{1,60}$/i
const MAX_ATTRIBUTE_STRING_LENGTH = 300
const MAX_ATTRIBUTE_OBJECT_LENGTH = 400
const DEFAULT_STATES_LIMIT = 50
const MAX_STATES_LIMIT = 100
const MAX_HISTORY_POINTS = 100
const MAX_SERVICE_DATA_KEYS = 30
const MAX_SERVICE_DATA_BYTES = 8 * 1024
const MAX_SERVICE_ENTITIES = 100

const DROPPED_ATTRIBUTES = new Set(["entity_picture", "attribution"])

const HOME_ASSISTANT_NOTE =
  "This tool talks to the user's Home Assistant instance on their LAN."

interface ResolvedHomeAssistantConfig {
  baseUrl: string
  token: string
}

interface NormalizedEntity {
  entityId: string
  state: string
  name?: string
  lastChanged?: string
  attributes: Record<string, unknown>
}

interface HistoryPoint {
  state: string
  at: string
}

/**
 * Validate a Home Assistant entity id such as `light.kitchen`. The id is
 * trimmed and returned unchanged apart from that trimming.
 */
export function assertEntityId(value: string): string {
  if (typeof value !== "string") {
    throw new ToolInputError("entityId must be a string")
  }
  const trimmed = value.trim()
  if (!trimmed) throw new ToolInputError("entityId is required")
  if (trimmed.length > MAX_ENTITY_ID_LENGTH) {
    throw new ToolInputError(
      `entityId must be at most ${MAX_ENTITY_ID_LENGTH} characters`
    )
  }
  if (!ENTITY_ID_PATTERN.test(trimmed)) {
    throw new ToolInputError(
      "entityId must look like domain.name, for example light.kitchen"
    )
  }
  return trimmed
}

function serializedLength(value: unknown): number | null {
  try {
    const serialized = JSON.stringify(value)
    return typeof serialized === "string" ? serialized.length : null
  } catch {
    return null
  }
}

function isShortPrimitiveArray(value: unknown[]): boolean {
  for (const item of value) {
    if (
      item === null ||
      typeof item === "boolean" ||
      typeof item === "number"
    ) {
      continue
    }
    if (
      typeof item === "string" &&
      item.length <= MAX_ATTRIBUTE_STRING_LENGTH
    ) {
      continue
    }
    return false
  }
  const length = serializedLength(value)
  return length !== null && length <= MAX_ATTRIBUTE_OBJECT_LENGTH
}

/**
 * Reduce Home Assistant entity attributes to the values that are useful to a
 * model: primitives and short primitive arrays are kept, strings longer than
 * 300 characters are dropped, arrays of non-primitives are dropped, and
 * objects are kept only when they serialize to at most 400 characters.
 * `entity_picture` and `attribution` are always dropped; `icon` is kept.
 */
export function trimAttributes(attrs: unknown): Record<string, unknown> {
  if (!attrs || typeof attrs !== "object" || Array.isArray(attrs)) return {}
  const trimmed: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(attrs as Record<string, unknown>)) {
    if (DROPPED_ATTRIBUTES.has(key)) continue
    if (
      value === null ||
      typeof value === "boolean" ||
      typeof value === "number"
    ) {
      trimmed[key] = value
      continue
    }
    if (typeof value === "string") {
      if (value.length <= MAX_ATTRIBUTE_STRING_LENGTH) trimmed[key] = value
      continue
    }
    if (Array.isArray(value)) {
      if (isShortPrimitiveArray(value)) trimmed[key] = value
      continue
    }
    if (typeof value === "object") {
      const length = serializedLength(value)
      if (length !== null && length <= MAX_ATTRIBUTE_OBJECT_LENGTH) {
        trimmed[key] = value
      }
    }
  }
  return trimmed
}

function requireConfig(ctx: ToolContext): ResolvedHomeAssistantConfig {
  const config = ctx?.devices?.homeAssistant?.()
  const url = typeof config?.url === "string" ? config.url.trim() : ""
  const token = typeof config?.token === "string" ? config.token.trim() : ""
  if (!config || !url || !token) {
    throw new Error(NOT_CONFIGURED_MESSAGE)
  }
  const baseUrl = url.replace(/\/+$/, "")
  if (!baseUrl) throw new Error(NOT_CONFIGURED_MESSAGE)
  return { baseUrl, token }
}

async function haFetch(
  ctx: ToolContext,
  config: ResolvedHomeAssistantConfig,
  path: string,
  init: { method?: string; body?: string } = {}
): Promise<Response> {
  const fetchFn = ctx?.fetch ?? globalThis.fetch
  return fetchFn(`${config.baseUrl}${path}`, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${config.token}`,
      "content-type": "application/json",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    ...(init.body !== undefined ? { body: init.body } : {}),
  })
}

function isOkResponse(response: Response): boolean {
  if (typeof response.status === "number") {
    return response.status >= 200 && response.status < 300
  }
  return response.ok
}

async function throwForNonOk(
  response: Response,
  config: ResolvedHomeAssistantConfig
): Promise<never> {
  let text = ""
  if (typeof response.text === "function") {
    try {
      const body: unknown = await response.text()
      text = typeof body === "string" ? body : ""
    } catch {
      text = ""
    }
  }
  if (!text && typeof response.json === "function") {
    try {
      const body: unknown = await response.json()
      if (typeof body === "string") {
        text = body
      } else if (body !== undefined && body !== null) {
        text = JSON.stringify(body) ?? ""
      }
    } catch {
      // The body may already have been consumed by the text() read above.
    }
  }
  const safeText = config.token
    ? text.split(config.token).join("[redacted]")
    : text
  throw new Error(
    `Home Assistant answered ${response.status}: ${safeText.slice(0, 200)}`
  )
}

async function assertOk(
  response: Response,
  config: ResolvedHomeAssistantConfig
): Promise<void> {
  if (!isOkResponse(response)) {
    await throwForNonOk(response, config)
  }
}

async function readJson(response: Response): Promise<unknown> {
  if (typeof response.text === "function") {
    let text: unknown
    try {
      text = await response.text()
    } catch {
      text = ""
    }
    if (typeof text === "string" && text.trim()) {
      try {
        return JSON.parse(text) as unknown
      } catch {
        return text
      }
    }
    if (typeof response.json === "function") {
      try {
        return await response.json()
      } catch {
        return null
      }
    }
    return null
  }
  if (typeof response.json === "function") {
    try {
      return await response.json()
    } catch {
      return null
    }
  }
  return null
}

async function requestJson(
  ctx: ToolContext,
  config: ResolvedHomeAssistantConfig,
  path: string,
  init: { method?: string; body?: string } = {}
): Promise<unknown> {
  const response = await haFetch(ctx, config, path, init)
  await assertOk(response, config)
  return readJson(response)
}

function friendlyNameOf(raw: Record<string, unknown>): string | undefined {
  const attributes = raw.attributes
  if (
    !attributes ||
    typeof attributes !== "object" ||
    Array.isArray(attributes)
  ) {
    return undefined
  }
  const friendlyName = (attributes as Record<string, unknown>).friendly_name
  return typeof friendlyName === "string" && friendlyName
    ? friendlyName
    : undefined
}

function normalizedEntity(
  raw: unknown,
  fallbackEntityId?: string
): NormalizedEntity | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const recordRaw = raw as Record<string, unknown>
  const rawEntityId = recordRaw.entity_id ?? recordRaw.entityId
  const entityId =
    typeof rawEntityId === "string" && rawEntityId
      ? rawEntityId
      : fallbackEntityId
  if (!entityId) return null
  const rawState = recordRaw.state
  const state =
    typeof rawState === "string"
      ? rawState
      : rawState === undefined || rawState === null
        ? "unknown"
        : String(rawState)
  const name = friendlyNameOf(recordRaw)
  const rawLastChanged =
    recordRaw.last_changed ?? recordRaw.last_updated ?? recordRaw.lastChanged
  const lastChanged =
    typeof rawLastChanged === "string" && rawLastChanged
      ? rawLastChanged
      : undefined
  return {
    entityId,
    state,
    ...(name ? { name } : {}),
    ...(lastChanged ? { lastChanged } : {}),
    attributes: trimAttributes(recordRaw.attributes),
  }
}

function sampleEvenly<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items
  if (max <= 0) return []
  if (max === 1) {
    const first = items[0]
    return first === undefined ? [] : [first]
  }
  const sampled: T[] = []
  for (let index = 0; index < max; index += 1) {
    const itemIndex = Math.floor((index * (items.length - 1)) / (max - 1))
    const item = items[itemIndex]
    if (item !== undefined) sampled.push(item)
  }
  return sampled
}

function extractServiceEntities(result: unknown): string[] {
  const entries: unknown[] = Array.isArray(result)
    ? result
    : result && typeof result === "object"
      ? [result]
      : []
  const entities: string[] = []
  for (const entry of entries) {
    if (entities.length >= MAX_SERVICE_ENTITIES) break
    if (typeof entry === "string" && entry) {
      entities.push(entry)
      continue
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    const recordEntry = entry as Record<string, unknown>
    const entityId = recordEntry.entity_id
    const id = recordEntry.id
    if (typeof entityId === "string" && entityId) {
      entities.push(entityId)
    } else if (typeof id === "string" && id) {
      entities.push(id)
    }
  }
  return entities
}

export const tools: ToolDefinition[] = [
  {
    name: "homeassistant_ping",
    title: "Check the Home Assistant connection",
    description:
      "Check the connection to the user's Home Assistant instance on their LAN. " +
      `${HOME_ASSISTANT_NOTE} Use this first when Home Assistant tools are not answering, to confirm the configured URL and token work.`,
    effect: "read",
    tags: ["homeassistant"],
    inputSchema: schema({}),
    async run(ctx) {
      const config = requireConfig(ctx)
      const data = await requestJson(ctx, config, "/api/")
      let message = "API running."
      if (typeof data === "string" && data) {
        message = data
      } else if (data && typeof data === "object" && !Array.isArray(data)) {
        const candidate = (data as Record<string, unknown>).message
        if (typeof candidate === "string" && candidate) {
          message = candidate
        }
      }
      return { ok: true, message }
    },
  },
  {
    name: "homeassistant_states",
    title: "List Home Assistant devices",
    description:
      "List entities and their current states from the user's Home Assistant instance on their LAN. " +
      `${HOME_ASSISTANT_NOTE} Filter by domain (the part before the dot in an entity id, for example light, sensor or climate) or by a case-insensitive search of the entity id and friendly name, then pass a returned entityId to homeassistant_get_state or homeassistant_history.`,
    effect: "read",
    tags: ["homeassistant"],
    inputSchema: schema(
      {
        domain: stringProperty(
          "Home Assistant domain to filter by, for example light, sensor or climate. Matches the part before the dot exactly.",
          { maxLength: 100, pattern: "^[a-zA-Z0-9_]+$" }
        ),
        search: stringProperty(
          "Case-insensitive text matched against the entity id and its friendly name.",
          { maxLength: 200 }
        ),
        limit: numberProperty(
          `Maximum entities to return (default ${DEFAULT_STATES_LIMIT}, maximum ${MAX_STATES_LIMIT}).`,
          { minimum: 1, maximum: MAX_STATES_LIMIT, integer: true }
        ),
      },
      []
    ),
    async run(ctx, input) {
      const config = requireConfig(ctx)
      const domain = str(input, "domain", {
        required: false,
        max: 100,
        pattern: DOMAIN_PATTERN,
      }).toLowerCase()
      const search = str(input, "search", { required: false, max: 200 })
      const requestedLimit = num(input, "limit", {
        fallback: DEFAULT_STATES_LIMIT,
        integer: true,
        min: 1,
      })
      const limit = Math.min(MAX_STATES_LIMIT, requestedLimit)

      const data = await requestJson(ctx, config, "/api/states")
      if (!Array.isArray(data)) {
        throw new Error(
          "Home Assistant returned an unexpected states response."
        )
      }
      const entities = data
        .map((raw) => normalizedEntity(raw))
        .filter((entity): entity is NormalizedEntity => entity !== null)
      const needle = search.toLowerCase()
      const filtered = entities.filter((entity) => {
        if (domain) {
          const entityDomain = entity.entityId.split(".")[0] ?? ""
          if (entityDomain.toLowerCase() !== domain) return false
        }
        if (needle) {
          const inEntityId = entity.entityId.toLowerCase().includes(needle)
          const inName = entity.name?.toLowerCase().includes(needle)
          if (!inEntityId && !inName) return false
        }
        return true
      })
      filtered.sort((a, b) =>
        a.entityId < b.entityId ? -1 : a.entityId > b.entityId ? 1 : 0
      )
      const limited = filtered.slice(0, limit)
      return {
        count: limited.length,
        total: filtered.length,
        entities: limited,
      }
    },
  },
  {
    name: "homeassistant_get_state",
    title: "Check a Home Assistant device",
    description:
      "Get the current state and trimmed attributes of one entity from the user's Home Assistant instance on their LAN. " +
      `${HOME_ASSISTANT_NOTE} Use homeassistant_states first if you do not know the exact entity id.`,
    effect: "read",
    tags: ["homeassistant"],
    inputSchema: schema(
      {
        entityId: stringProperty(
          "Full Home Assistant entity id, for example light.kitchen or sensor.living_room_temperature.",
          {
            maxLength: MAX_ENTITY_ID_LENGTH,
            pattern: "^[a-zA-Z0-9_]+\\.[a-zA-Z0-9_]+$",
          }
        ),
      },
      ["entityId"]
    ),
    async run(ctx, input) {
      const config = requireConfig(ctx)
      const entityId = assertEntityId(
        str(input, "entityId", { max: MAX_ENTITY_ID_LENGTH })
      )
      const response = await haFetch(
        ctx,
        config,
        `/api/states/${encodeURIComponent(entityId)}`
      )
      if (response.status === 404) {
        throw new Error(`Home Assistant has no entity called ${entityId}.`)
      }
      await assertOk(response, config)
      const data = await readJson(response)
      const entity = normalizedEntity(data, entityId)
      if (!entity) {
        throw new Error(`Home Assistant has no entity called ${entityId}.`)
      }
      return entity
    },
  },
  {
    name: "homeassistant_history",
    title: "Read Home Assistant history",
    description:
      "Get recent state history for one entity from the user's Home Assistant instance on their LAN. " +
      `${HOME_ASSISTANT_NOTE} Returns at most ${MAX_HISTORY_POINTS} evenly spaced points over the requested period, so use it for trends rather than every transition.`,
    effect: "read",
    tags: ["homeassistant"],
    inputSchema: schema(
      {
        entityId: stringProperty(
          "Full Home Assistant entity id, for example light.kitchen or sensor.living_room_temperature.",
          {
            maxLength: MAX_ENTITY_ID_LENGTH,
            pattern: "^[a-zA-Z0-9_]+\\.[a-zA-Z0-9_]+$",
          }
        ),
        hours: numberProperty(
          "How far back in hours to read history (default 24, minimum 1, maximum 168).",
          { minimum: 1, maximum: 168 }
        ),
      },
      ["entityId"]
    ),
    async run(ctx, input) {
      const config = requireConfig(ctx)
      const entityId = assertEntityId(
        str(input, "entityId", { max: MAX_ENTITY_ID_LENGTH })
      )
      const hours = num(input, "hours", {
        fallback: 24,
        min: 1,
        max: 168,
      })
      const nowMs = typeof ctx.now === "function" ? ctx.now() : Date.now()
      const start = new Date(nowMs - hours * 3_600_000).toISOString()
      const data = await requestJson(
        ctx,
        config,
        `/api/history/period/${start}?filter_entity_id=${encodeURIComponent(entityId)}&minimal_response=true`
      )
      if (!Array.isArray(data)) {
        throw new Error(
          "Home Assistant returned an unexpected history response."
        )
      }
      const points: HistoryPoint[] = []
      for (const group of data) {
        const entries: unknown[] = Array.isArray(group) ? group : [group]
        for (const entry of entries) {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            continue
          }
          const recordEntry = entry as Record<string, unknown>
          const entryEntityId = recordEntry.entity_id
          if (
            typeof entryEntityId === "string" &&
            entryEntityId.toLowerCase() !== entityId.toLowerCase()
          ) {
            continue
          }
          const rawState = recordEntry.state
          if (rawState === undefined || rawState === null) continue
          const state =
            typeof rawState === "string" ? rawState : String(rawState)
          const rawAt =
            recordEntry.last_changed ??
            recordEntry.last_updated ??
            recordEntry.lastChanged ??
            recordEntry.at
          if (typeof rawAt !== "string" || !rawAt) continue
          points.push({ state, at: rawAt })
        }
      }
      return {
        entityId,
        points: sampleEvenly(points, MAX_HISTORY_POINTS),
      }
    },
  },
  {
    name: "homeassistant_call_service",
    title: "Run a Home Assistant action",
    description:
      "Call a Home Assistant service on the user's Home Assistant instance on their LAN; this changes real devices. " +
      `${HOME_ASSISTANT_NOTE} Ask the user first before calling this for lights, locks, covers or climate devices, and confirm the exact entity and service when the request is ambiguous. For example, domain light with service turn_on and an entityId switches that light on.`,
    effect: "write",
    tags: ["homeassistant"],
    inputSchema: schema(
      {
        domain: stringProperty(
          "Home Assistant service domain, for example light, switch, cover or climate.",
          { maxLength: 60, pattern: "^[a-zA-Z0-9_]{1,60}$" }
        ),
        service: stringProperty(
          "Home Assistant service name, for example turn_on, turn_off or set_temperature.",
          { maxLength: 60, pattern: "^[a-zA-Z0-9_]{1,60}$" }
        ),
        entityId: stringProperty(
          "Optional full entity id to target, for example light.kitchen. Omit it for a service that applies to every matching entity.",
          {
            maxLength: MAX_ENTITY_ID_LENGTH,
            pattern: "^[a-zA-Z0-9_]+\\.[a-zA-Z0-9_]+$",
          }
        ),
        data: objectProperty(
          "Optional extra service data as a JSON object, at most 30 keys and at most 8 KB when encoded as JSON. For example brightness for a light or temperature for climate.",
          { additionalProperties: true }
        ),
      },
      ["domain", "service"]
    ),
    async run(ctx, input) {
      const config = requireConfig(ctx)
      const domain = str(input, "domain", {
        pattern: SERVICE_NAME_PATTERN,
      })
      const service = str(input, "service", {
        pattern: SERVICE_NAME_PATTERN,
      })
      const entityIdInput = str(input, "entityId", {
        required: false,
        max: MAX_ENTITY_ID_LENGTH,
      })
      const entityId = entityIdInput ? assertEntityId(entityIdInput) : undefined
      const data = record(input, "data", {
        required: false,
        maxKeys: MAX_SERVICE_DATA_KEYS,
      })
      let serializedData = ""
      try {
        serializedData = JSON.stringify(data) ?? ""
      } catch {
        throw new ToolInputError("data must be JSON serializable")
      }
      if (
        !serializedData ||
        new TextEncoder().encode(serializedData).byteLength >
          MAX_SERVICE_DATA_BYTES
      ) {
        throw new ToolInputError(
          `data must be at most ${MAX_SERVICE_DATA_BYTES} bytes when encoded as JSON`
        )
      }
      const body = {
        ...(entityId ? { entity_id: entityId } : {}),
        ...data,
      }
      const result = await requestJson(
        ctx,
        config,
        `/api/services/${encodeURIComponent(domain)}/${encodeURIComponent(service)}`,
        { method: "POST", body: JSON.stringify(body) }
      )
      const entities = extractServiceEntities(result)
      return { changed: entities.length, entities }
    },
  },
]
