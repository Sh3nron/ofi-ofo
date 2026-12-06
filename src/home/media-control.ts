import {
  MEDIA_ACTIONS,
  HomeToolError,
  requireHome,
  requireTarget,
  type MediaAction,
} from "./contract.ts"
import type { ToolDefinition } from "../types.ts"
import {
  ToolInputError,
  numberProperty,
  schema,
  str,
  stringProperty,
} from "../tools/validate.ts"

const MAX_TARGET_ID_LENGTH = 256
const MAX_SOURCE_LENGTH = 200
const MAX_CONFIRMATION_STATE_LENGTH = 100
const MAX_CONFIRMATION_SOURCE_LENGTH = 100
const MAX_ERROR_MESSAGE_LENGTH = 200

const ALLOWED_INPUT_KEYS = new Set(["targetId", "action", "volume", "source"])

type MediaRole = "playback" | "audio" | "display"

/**
 * Fixed role routing. An action is only ever sent to the endpoint configured
 * for its role on the selected target; there is deliberately no fallback to
 * a different endpoint on the same (or any other) target.
 */
const ROLE_BY_ACTION: Record<MediaAction, MediaRole> = {
  play: "playback",
  pause: "playback",
  set_volume: "audio",
  mute: "audio",
  unmute: "audio",
  power_on: "display",
  power_off: "display",
  select_source: "display",
}

/** Fixed Home Assistant `media_player` service for each action. */
const SERVICE_BY_ACTION: Record<MediaAction, string> = {
  play: "media_play",
  pause: "media_pause",
  set_volume: "volume_set",
  mute: "volume_mute",
  unmute: "volume_mute",
  power_on: "turn_on",
  power_off: "turn_off",
  select_source: "select_source",
}

interface MediaConfirmation {
  state: string
  volumeLevel?: number
  isVolumeMuted?: boolean
  source?: string
}

function present(input: Record<string, unknown>, key: string): boolean {
  const value = input[key]
  if (value === undefined || value === null) return false
  if (typeof value === "string" && value.trim() === "") return false
  return true
}

function parseVolume(input: Record<string, unknown>): number {
  const value = input.volume
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > 100
  ) {
    throw new ToolInputError(
      "volume is required for set_volume and must be an integer between 0 and 100",
    )
  }
  return value
}

function boundedText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.slice(0, maxLength)
}

function boundedVolumeLevel(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  if (value < 0 || value > 1) return undefined
  return Number(value.toFixed(3))
}

function boundedErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const collapsed = message.replace(/\s+/g, " ").trim()
  return (collapsed || "unknown error").slice(0, MAX_ERROR_MESSAGE_LENGTH)
}

/**
 * Keep internal routing details out of the public response: a downstream
 * error message must not echo the routed endpoint's entity id or the raw
 * Home Assistant service name that was called.
 */
function scrubInternalDetail(
  detail: string,
  entityId: string,
  service: string,
): string {
  return detail
    .split(entityId)
    .join("that endpoint")
    .split(`media_player.${service}`)
    .join("that action")
    .split(service)
    .join("that action")
}

/**
 * Reduce a routed endpoint's state to a small confirmation snapshot.
 *
 * Only state-like fields are kept, each independently validated and bounded.
 * In particular this never copies programme/film titles, artists, content
 * ids, pictures or source lists: `home_get_room_state` is responsible for
 * status reporting, and an app or HDMI input often cannot identify a title
 * anyway.
 */
function confirmationFrom(rawState: unknown): MediaConfirmation | null {
  // Reject falsey or malformed confirmations outright rather than reporting
  // them as confirmed: the read must be a plain object carrying a usable
  // state string and a plain-object attributes record.
  if (!rawState || typeof rawState !== "object" || Array.isArray(rawState)) {
    return null
  }
  const candidate = rawState as {
    state?: unknown
    attributes?: unknown
  }
  const stateText = boundedText(candidate.state, MAX_CONFIRMATION_STATE_LENGTH)
  if (!stateText) return null
  // Home Assistant's sentinel states mean there is no usable state to report.
  const loweredState = stateText.toLowerCase()
  if (loweredState === "unavailable" || loweredState === "unknown") return null

  if (
    !candidate.attributes ||
    typeof candidate.attributes !== "object" ||
    Array.isArray(candidate.attributes)
  ) {
    return null
  }
  const attributes = candidate.attributes as Record<string, unknown>

  const confirmation: MediaConfirmation = { state: stateText }

  const volumeLevel = boundedVolumeLevel(attributes.volume_level)
  if (volumeLevel !== undefined) confirmation.volumeLevel = volumeLevel

  if (typeof attributes.is_volume_muted === "boolean") {
    confirmation.isVolumeMuted = attributes.is_volume_muted
  }

  const source = boundedText(attributes.source, MAX_CONFIRMATION_SOURCE_LENGTH)
  if (source !== undefined) confirmation.source = source

  return confirmation
}

export const tool: ToolDefinition = {
  name: "media_control",
  title: "Control media playback",
  description:
    "Control one configured media target through Home Assistant; this changes real devices. " +
    "Play and pause go only to the target's playback endpoint, volume and mute only to its audio " +
    "endpoint, and power and source selection only to its display endpoint — there is no fallback " +
    "to a different endpoint. set_volume requires volume as an integer from 0 to 100. " +
    "select_source requires a source from that target's allowlisted sources. Returns an accepted " +
    "status plus a bounded confirmation snapshot from the routed endpoint when it can be read; " +
    "it does not report programme or film titles — use home_get_room_state for status.",
  effect: "write",
  tags: ["media"],
  inputSchema: schema(
    {
      targetId: stringProperty(
        "Configured media target id, as returned by home_list_devices.",
        { minLength: 1, maxLength: MAX_TARGET_ID_LENGTH },
      ),
      action: stringProperty(
        "Media action to perform. play/pause use the playback endpoint, " +
          "set_volume/mute/unmute use the audio endpoint, and " +
          "power_on/power_off/select_source use the display endpoint.",
        { enum: [...MEDIA_ACTIONS] },
      ),
      volume: numberProperty(
        "Required only for set_volume: integer volume from 0 to 100. " +
          "It is converted to Home Assistant's 0-1 volume_level fraction.",
        { integer: true, minimum: 0, maximum: 100 },
      ),
      source: stringProperty(
        "Required only for select_source: a source exactly as allowlisted " +
          "for this target, for example HDMI 1. Arbitrary sources are rejected.",
        { minLength: 1, maxLength: MAX_SOURCE_LENGTH },
      ),
    },
    ["targetId", "action"],
  ),
  async run(ctx, input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new ToolInputError("arguments must be an object")
    }
    for (const key of Object.keys(input)) {
      if (!ALLOWED_INPUT_KEYS.has(key)) {
        throw new ToolInputError(
          `media_control does not accept a ${key.slice(0, 60)} argument`,
        )
      }
    }

    const home = requireHome(ctx?.home)
    const targetId = str(input, "targetId", { max: MAX_TARGET_ID_LENGTH })
    const action = str(input, "action", {
      values: MEDIA_ACTIONS,
    }) as MediaAction

    let volume: number | undefined
    let source: string | undefined

    if (action === "set_volume") {
      if (present(input, "source")) {
        throw new ToolInputError("source is only valid with select_source")
      }
      volume = parseVolume(input)
    } else if (action === "select_source") {
      if (present(input, "volume")) {
        throw new ToolInputError("volume is only valid with set_volume")
      }
      source = str(input, "source", { max: MAX_SOURCE_LENGTH })
    } else {
      if (present(input, "volume")) {
        throw new ToolInputError("volume is only valid with set_volume")
      }
      if (present(input, "source")) {
        throw new ToolInputError("source is only valid with select_source")
      }
    }

    const target = requireTarget(home, targetId, "media")

    if (!Array.isArray(target.actions) || !target.actions.includes(action)) {
      throw new HomeToolError(
        "unsupported",
        `That media target does not allow the ${action} action.`,
      )
    }

    const role = ROLE_BY_ACTION[action]
    const configuredEntity =
      role === "playback"
        ? target.playback
        : role === "audio"
          ? target.audio
          : target.display
    const entityId =
      typeof configuredEntity === "string" ? configuredEntity.trim() : ""
    if (!entityId) {
      throw new HomeToolError(
        "unsupported",
        `That media target has no ${role} endpoint configured for ${action}; ` +
          "media_control will not fall back to a different endpoint.",
      )
    }

    if (action === "select_source") {
      if (!Array.isArray(target.sources) || target.sources.length === 0) {
        throw new HomeToolError(
          "unsupported",
          "That media target has no allowlisted sources for select_source.",
        )
      }
      if (source === undefined || !target.sources.includes(source)) {
        throw new HomeToolError(
          "unsupported",
          `Source ${String(source).slice(0, MAX_SOURCE_LENGTH)} is not ` +
            "allowlisted for that media target.",
        )
      }
    }

    const service = SERVICE_BY_ACTION[action]
    const data: Record<string, unknown> = { entity_id: entityId }
    if (action === "set_volume") {
      data.volume_level = (volume as number) / 100
    } else if (action === "mute") {
      data.is_volume_muted = true
    } else if (action === "unmute") {
      data.is_volume_muted = false
    } else if (action === "select_source") {
      data.source = source
    }

    try {
      await home.ha.service("media_player", service, data)
    } catch (error) {
      if (error instanceof HomeToolError) throw error
      throw new HomeToolError(
        "unavailable",
        "Home Assistant did not accept that media action for that target: " +
          scrubInternalDetail(boundedErrorMessage(error), entityId, service),
      )
    }

    let confirmation: MediaConfirmation | null = null
    let confirmationStatus: "confirmed" | "unavailable" = "unavailable"
    try {
      confirmation = confirmationFrom(await home.ha.state(entityId))
      if (confirmation) confirmationStatus = "confirmed"
    } catch {
      confirmation = null
      confirmationStatus = "unavailable"
    }

    // Public shape only: the stable targetId and role identify where the
    // action went without exposing the internal entity id or raw service.
    return {
      status: "accepted",
      targetId: target.id,
      action,
      role,
      confirmationStatus,
      confirmation,
    }
  },
}
