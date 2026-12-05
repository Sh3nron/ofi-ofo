import type { ToolContext, ToolDefinition } from "../types.ts"
import {
  HomeToolError,
  requireHome,
  type HomeAssistantAdapter,
  type HomeAssistantState,
  type HomeErrorCode,
  type HomeTarget,
} from "./contract.ts"
import { schema, str, stringProperty } from "../tools/validate.ts"

/**
 * `home_get_room_state` — a read-only snapshot of the entity and media
 * targets configured for one room.
 *
 * `ctx.home.targets` is already scoped by the caller/grants, so this tool
 * only ever reads targets it was handed. The requested room must match a
 * target's room exactly (case-insensitively); a room with no matching
 * granted target simply returns no targets rather than enumerating rooms
 * the caller cannot see.
 *
 * Home Assistant entity ids are treated as private wiring: they are used to
 * make the (deduped, bounded) `ha.state` calls but are never returned.
 * Results identify targets by their configured logical id/name and media
 * attributes are attached to the logical role (`playback`, `display`,
 * `audio`) whose entity actually reported them. In particular a display
 * reporting `source: "HDMI 1"` is an input label, never a title, and an
 * `app_name` is never promoted to a title — a role only carries a
 * `media_title` attribute when that role's own entity reported one.
 */

const MAX_ROOM_LENGTH = 100
const MAX_TARGETS = 50
const MAX_CONCURRENCY = 4
/**
 * Per-call upstream work budget. The gateway kills a tool call at 120s and
 * discards everything, partial results included, so this tool must finish
 * well inside that even when every Home Assistant read takes the shared
 * adapter's full ~6s deadline: 20 reads at 4-way concurrency is ~30s of
 * upstream time. Roles beyond the budget are reported as per-role timeout
 * errors (below) instead of being read.
 */
const MAX_UPSTREAM_QUERIES = 20
/**
 * No new upstream read is started after this many milliseconds from the
 * snapshot start. Reads already running are not abandoned — `ha.state`
 * takes no cancellation signal, and the adapter owns each request's own
 * deadline — so the snapshot finishes at roughly this budget plus one
 * adapter deadline, comfortably inside the gateway timeout. The distinct
 * query cap above usually binds first; this is the backstop for an adapter
 * that is slower than expected.
 */
const SCHEDULING_BUDGET_MS = 30_000
/**
 * Hard ceiling for the serialized result, comfortably under the gateway's
 * 256 KiB result cap. Enforcement (in `run`) strips attributes from the
 * last roles backwards, then drops trailing targets, rather than letting
 * the gateway discard a snapshot the tool already paid upstream reads for.
 */
const MAX_RESULT_BYTES = 224 * 1024
const MAX_STATE_LENGTH = 64
const MAX_ATTRIBUTE_STRING_LENGTH = 300
const MAX_ATTRIBUTE_ARRAY_LENGTH = 4
const MAX_ERROR_MESSAGE_LENGTH = 200
/** An HA `lastUpdated` older than this is reported as `stale` (still shown). */
const FRESH_MS = 5 * 60_000
/** Clock skew beyond this makes a timestamp untrustworthy for freshness. */
const MAX_CLOCK_SKEW_MS = 60_000

type RoleName = "entity" | "playback" | "display" | "audio"
type RoleStatus = "on" | "off" | "offline" | "unknown" | "error"
type TargetStatus = RoleStatus | "partial"
type Freshness = "fresh" | "stale" | "unknown"

type RoomTarget =
  | Extract<HomeTarget, { kind: "entity" }>
  | Extract<HomeTarget, { kind: "media" }>

interface RoleError {
  code: HomeErrorCode
  message: string
}

interface RoleEntry {
  role: RoleName
  status: RoleStatus
  /** Raw HA state string (bounded), or null when the read failed. */
  state: string | null
  lastUpdated: string | null
  ageMs: number | null
  freshness: Freshness
  attributes: Record<string, unknown>
  error?: RoleError
}

interface TargetEntry {
  id: string
  name: string
  kind: "entity" | "media"
  status: TargetStatus
  roles: RoleEntry[]
  error?: RoleError
}

type FetchOutcome =
  | { ok: true; state: HomeAssistantState }
  | { ok: false; error: RoleError }

/**
 * Roles that were never sent upstream because the per-call budget ran out.
 * Reported as `timeout` — the read did not happen within this snapshot's
 * budget — with a message that says it was skipped, distinct from an
 * upstream request that itself timed out.
 */
const SKIPPED_ERROR_MESSAGE =
  "Home Assistant state read skipped to keep this room snapshot within its time budget."

function skippedOutcome(): FetchOutcome {
  return {
    ok: false,
    error: { code: "timeout", message: SKIPPED_ERROR_MESSAGE },
  }
}

interface RoleSpec {
  role: RoleName
  entityId: string | undefined
}

/**
 * The only HA attributes copied into a result, with the runtime type each
 * must have. Anything else Home Assistant reports — entity pictures, URLs,
 * integration-specific blobs, ids — is dropped. `media_title`, `app_name`
 * and `source` are media metadata; they always stay on the role whose
 * entity reported them and are never reinterpreted as one another.
 */
const ATTRIBUTE_TYPES = {
  // Media playback metadata.
  media_title: "string",
  media_artist: "string",
  media_album_name: "string",
  media_duration: "number",
  media_position: "number",
  app_name: "string",
  source: "string",
  volume_level: "number",
  is_volume_muted: "boolean",
  volume_muted: "boolean",
  shuffle: "boolean",
  repeat: "string",
  // Basic environmental / climate readings.
  unit_of_measurement: "string",
  device_class: "string",
  temperature: "number",
  current_temperature: "number",
  humidity: "number",
  current_humidity: "number",
  pressure: "number",
  dew_point: "number",
  illuminance: "number",
  battery_level: "number",
  battery: "number",
  hvac_mode: "string",
  hvac_action: "string",
  preset_mode: "string",
  fan_mode: "string",
  swing_mode: "string",
  target_temp_low: "number",
  target_temp_high: "number",
  // Lights and covers.
  brightness: "number",
  color_mode: "string",
  rgb_color: "number[]",
  hs_color: "number[]",
  current_position: "number",
  current_tilt_position: "number",
} as const satisfies Record<string, "string" | "number" | "boolean" | "number[]">

function sanitizeAttributes(
  attributes: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  const clean: Record<string, unknown> = {}
  if (!attributes || typeof attributes !== "object" || Array.isArray(attributes)) {
    return clean
  }
  for (const [key, kind] of Object.entries(ATTRIBUTE_TYPES)) {
    if (!(key in attributes)) continue
    const value = attributes[key]
    if (kind === "string") {
      if (typeof value !== "string") continue
      const trimmed = value.trim()
      if (trimmed && trimmed.length <= MAX_ATTRIBUTE_STRING_LENGTH) {
        clean[key] = trimmed
      }
    } else if (kind === "number") {
      if (typeof value === "number" && Number.isFinite(value)) clean[key] = value
    } else if (kind === "boolean") {
      if (typeof value === "boolean") clean[key] = value
    } else if (
      Array.isArray(value) &&
      value.length >= 1 &&
      value.length <= MAX_ATTRIBUTE_ARRAY_LENGTH &&
      value.every((item) => typeof item === "number" && Number.isFinite(item))
    ) {
      clean[key] = [...value]
    }
  }
  return clean
}

/** Map any adapter failure to a stable, leak-free per-role error. */
function roleErrorFrom(error: unknown): RoleError {
  if (error instanceof HomeToolError) {
    const message = error.message.trim().slice(0, MAX_ERROR_MESSAGE_LENGTH)
    return {
      code: error.code,
      message: message || "Home Assistant state could not be read for this role.",
    }
  }
  if (
    error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  ) {
    return {
      code: "timeout",
      message: "Home Assistant state request timed out for this role.",
    }
  }
  // Deliberately generic: adapter errors can embed entity ids, URLs or
  // provider responses that must not reach the caller.
  return {
    code: "unavailable",
    message: "Home Assistant state could not be read for this role.",
  }
}

async function fetchOne(
  ha: HomeAssistantAdapter,
  entityId: string
): Promise<FetchOutcome> {
  try {
    const state = await ha.state(entityId)
    if (!state || typeof state !== "object" || typeof state.state !== "string") {
      return {
        ok: false,
        error: {
          code: "unavailable",
          message: "Home Assistant returned an unusable state for this role.",
        },
      }
    }
    return { ok: true, state }
  } catch (error) {
    return { ok: false, error: roleErrorFrom(error) }
  }
}

/**
 * Read each distinct entity once, with at most MAX_CONCURRENCY requests in
 * flight. One device serving several roles (or targets) costs one request;
 * every role then reports from that same snapshot under its own label.
 *
 * Entities are started strictly in list order (the caller decides that
 * order). A read is only started while the scheduling budget lasts
 * (`now() - startedAt < SCHEDULING_BUDGET_MS`); reads already running are
 * awaited to completion under the adapter's own per-request deadline —
 * `ha.state` has no cancellation signal to abandon them with. Entities
 * still queued after the budget expires are recorded as skipped timeouts
 * without touching upstream.
 */
async function fetchDeduped(
  ha: HomeAssistantAdapter,
  entityIds: readonly string[],
  startedAt: number,
  now: () => number
): Promise<Map<string, FetchOutcome>> {
  const results = new Map<string, FetchOutcome>()
  let next = 0
  async function worker(): Promise<void> {
    while (next < entityIds.length) {
      const entityId = entityIds[next]
      next += 1
      if (entityId === undefined) continue
      if (now() - startedAt >= SCHEDULING_BUDGET_MS) {
        results.set(entityId, skippedOutcome())
        continue
      }
      results.set(entityId, await fetchOne(ha, entityId))
    }
  }
  const workers = Math.min(MAX_CONCURRENCY, entityIds.length)
  await Promise.all(Array.from({ length: workers }, () => worker()))
  return results
}

function freshnessParts(
  lastUpdated: string | null,
  queriedAt: number
): Pick<RoleEntry, "lastUpdated" | "ageMs" | "freshness"> {
  const unknown = { lastUpdated: null, ageMs: null, freshness: "unknown" as const }
  if (typeof lastUpdated !== "string") return unknown
  const trimmed = lastUpdated.trim()
  if (!trimmed || trimmed.length > MAX_STATE_LENGTH) return unknown
  const parsed = Date.parse(trimmed)
  if (!Number.isFinite(parsed)) return unknown
  const age = queriedAt - parsed
  if (age < -MAX_CLOCK_SKEW_MS) {
    // A timestamp far in the future cannot be trusted for freshness, but
    // the value itself is still HA's own report, so keep it visible.
    return { lastUpdated: trimmed, ageMs: null, freshness: "unknown" }
  }
  const ageMs = Math.max(0, age)
  return {
    lastUpdated: trimmed,
    ageMs,
    freshness: ageMs <= FRESH_MS ? "fresh" : "stale",
  }
}

/** "off" is a reported power state; "unavailable" from HA means offline. */
function roleStatusFromState(state: string): RoleStatus {
  const normalized = state.trim().toLowerCase()
  if (normalized === "unavailable") return "offline"
  if (normalized === "unknown" || normalized === "") return "unknown"
  if (normalized === "off") return "off"
  return "on"
}

/**
 * Scheduling priority depth for the upstream budget: every target's primary
 * role (`entity` / `playback`) is scheduled before any target's `display`,
 * and every `display` before any `audio`. Allocation therefore spreads
 * across targets fairly instead of exhausting the budget on the first few
 * media setups' secondary roles.
 */
function roleDepth(role: RoleName): number {
  if (role === "display") return 1
  if (role === "audio") return 2
  return 0
}

function roleSpecsFor(target: RoomTarget): RoleSpec[] {
  if (target.kind === "entity") {
    return [{ role: "entity", entityId: target.entityId }]
  }
  return [
    { role: "playback", entityId: target.playback },
    { role: "display", entityId: target.display },
    { role: "audio", entityId: target.audio },
  ]
}

function toRoleEntry(
  spec: RoleSpec,
  outcomes: ReadonlyMap<string, FetchOutcome>,
  queriedAt: number
): RoleEntry {
  const entityId = (spec.entityId ?? "").trim()
  const failed = (error: RoleError): RoleEntry => ({
    role: spec.role,
    status: "error",
    state: null,
    lastUpdated: null,
    ageMs: null,
    freshness: "unknown",
    attributes: {},
    error,
  })

  if (!entityId) {
    return failed({
      code: "unavailable",
      message: "This role has no configured Home Assistant entity.",
    })
  }
  const outcome = outcomes.get(entityId)
  if (!outcome) {
    // No outcome means this entity was never scheduled: the distinct-query
    // budget ran out while allocating it. (Entities scheduled but cut off
    // by the scheduling deadline get a skipped outcome from the pool.)
    return failed({ code: "timeout", message: SKIPPED_ERROR_MESSAGE })
  }
  if (!outcome.ok) return failed(outcome.error)

  const { state } = outcome
  const rawState = state.state.trim().slice(0, MAX_STATE_LENGTH)
  return {
    role: spec.role,
    status: roleStatusFromState(rawState),
    state: rawState,
    ...freshnessParts(state.lastUpdated ?? null, queriedAt),
    attributes: sanitizeAttributes(state.attributes),
  }
}

/**
 * Collapse role statuses into one target status without inventing a power
 * state: a target is "partial" when some roles reported on/off and others
 * could not, "offline"/"error" only when no role reported a power state
 * and every failure is of that kind.
 */
function targetStatusFromRoles(roles: readonly RoleEntry[]): TargetStatus {
  if (roles.length === 0) return "unknown"
  const known = roles.filter(
    (role) => role.status === "on" || role.status === "off"
  )
  if (known.length === 0) {
    if (roles.every((role) => role.status === "offline")) return "offline"
    if (roles.every((role) => role.status === "error")) return "error"
    return "unknown"
  }
  if (known.length < roles.length) return "partial"
  return known.some((role) => role.status === "on") ? "on" : "off"
}

function nowMs(ctx: ToolContext): number {
  const value = typeof ctx.now === "function" ? Number(ctx.now()) : Number.NaN
  return Number.isFinite(value) ? value : Date.now()
}

export const tool: ToolDefinition = {
  name: "home_get_room_state",
  title: "Home room state",
  description:
    "Get a read-only snapshot of the devices configured for one room of the user's home, such as lights, climate, sensors and media. " +
    "The room argument must match a configured room exactly (case-insensitive); only targets the caller may use are considered. " +
    "Each target reports per-role state: a media target reports its playback, display and audio roles separately, and media metadata such as a title, app, source or volume is reported only on the role whose device reported it — a title is never inferred from an input/source label or an app name. " +
    "A device that is off is reported as off, a device Home Assistant cannot reach is reported as offline, and a failed read for one role does not fail the whole room. " +
    "Reads are budgeted (at most 20 device reads per room, allocated primary roles first) so a slow Home Assistant cannot delay the snapshot past its deadline; roles beyond the budget are reported as timeout errors. " +
    "Home Assistant entity ids are never returned.",
  effect: "read",
  tags: ["home"],
  inputSchema: schema(
    {
      room: stringProperty(
        "Room name to look up, for example \"Living Room\". Must match a configured room exactly; letter case does not matter.",
        { maxLength: MAX_ROOM_LENGTH, minLength: 1 }
      ),
    },
    ["room"]
  ),
  async run(ctx, input) {
    const home = requireHome(ctx.home)
    const requestedRoom = str(input, "room", {
      max: MAX_ROOM_LENGTH,
      min: 1,
    })
    const queriedAt = nowMs(ctx)

    const needle = requestedRoom.toLowerCase()
    const seenIds = new Set<string>()
    const matched: RoomTarget[] = []
    for (const target of home.targets) {
      if (target.kind !== "entity" && target.kind !== "media") continue
      if (seenIds.has(target.id)) continue
      if ((target.room ?? "").trim().toLowerCase() !== needle) continue
      seenIds.add(target.id)
      matched.push(target)
    }

    const targets = matched.slice(0, MAX_TARGETS)
    let truncated = matched.length > targets.length
    // Canonical casing comes from the configuration, not the caller's text.
    const room = (matched[0]?.room ?? "").trim() || requestedRoom

    // Collect the distinct entities behind every role of the targets we
    // will report, then read each exactly once. Scheduling order is fair
    // and deterministic: primary roles (`entity`/`playback`) across all
    // targets first, then `display`, then `audio` (see roleDepth), target
    // order breaking ties. Only the first MAX_UPSTREAM_QUERIES distinct
    // entities are scheduled; roles backed by the rest are reported as
    // skipped timeouts, so the upstream work of one snapshot is bounded
    // no matter how many targets the room has.
    const occurrences: Array<{
      depth: number
      targetIndex: number
      entityId: string
    }> = []
    targets.forEach((target, targetIndex) => {
      for (const spec of roleSpecsFor(target)) {
        const entityId = (spec.entityId ?? "").trim()
        if (!entityId) continue
        occurrences.push({
          depth: roleDepth(spec.role),
          targetIndex,
          entityId,
        })
      }
    })
    occurrences.sort(
      (a, b) => a.depth - b.depth || a.targetIndex - b.targetIndex
    )
    const seenEntities = new Set<string>()
    const scheduledIds: string[] = []
    for (const occurrence of occurrences) {
      if (seenEntities.has(occurrence.entityId)) continue
      seenEntities.add(occurrence.entityId)
      if (scheduledIds.length < MAX_UPSTREAM_QUERIES) {
        scheduledIds.push(occurrence.entityId)
      }
    }
    const outcomes = await fetchDeduped(home.ha, scheduledIds, queriedAt, () =>
      nowMs(ctx)
    )

    const entries: TargetEntry[] = targets.map((target) => {
      const specs = roleSpecsFor(target).filter(
        (spec) => spec.entityId !== undefined
      )
      const roles = specs.map((spec) => toRoleEntry(spec, outcomes, queriedAt))
      const entry: TargetEntry = {
        id: target.id,
        name: target.name,
        kind: target.kind,
        status: targetStatusFromRoles(roles),
        roles,
      }
      if (roles.length === 0) {
        entry.error = {
          code: "unavailable",
          message:
            "This media target has no playback, display or audio role configured.",
        }
      }
      return entry
    })

    const queriedAtIso = new Date(queriedAt).toISOString()
    const buildResult = () => ({
      room,
      queriedAt,
      queriedAtIso,
      targets: entries,
      truncated,
    })

    // Guarantee the serialized result fits the gateway's 256 KiB cap with
    // margin (MAX_RESULT_BYTES), without losing the snapshot to it. The
    // per-attribute caps alone do not prove this: 50 targets x 3 roles of
    // maximal whitelisted attributes — all possibly reporting one shared
    // entity's snapshot — can exceed the cap several times over. Degrade
    // in priority order instead: first strip attributes from the last
    // roles backwards (state and status are the core snapshot and are
    // kept), then drop trailing targets and flag `truncated`.
    let result = buildResult()
    while (Buffer.byteLength(JSON.stringify(result), "utf8") > MAX_RESULT_BYTES) {
      let stripped = false
      for (let t = entries.length - 1; t >= 0 && !stripped; t -= 1) {
        const roles = entries[t]?.roles ?? []
        for (let r = roles.length - 1; r >= 0; r -= 1) {
          const role = roles[r]
          if (role && Object.keys(role.attributes).length > 0) {
            role.attributes = {}
            stripped = true
            break
          }
        }
      }
      if (stripped) {
        result = buildResult()
        continue
      }
      if (entries.length === 0) break
      entries.pop()
      truncated = true
      result = buildResult()
    }
    return result
  },
}
