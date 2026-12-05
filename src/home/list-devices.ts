import { HOME_ROOM_PATTERN, HOME_TOOLS, MEDIA_ACTIONS, requireHome } from "./contract.ts"
import type { HomeTarget } from "./contract.ts"
import type { ToolContext, ToolDefinition } from "../types.ts"
import {
  ToolInputError,
  schema,
  str,
  stringProperty,
} from "../tools/validate.ts"

const KINDS = HOME_TOOLS.home_list_devices
const MAX_ROOM_LENGTH = 100
const MAX_KIND_LENGTH = 32
const SAFE_KIND_PATTERN = /^[a-zA-Z0-9_]+$/

interface PublicDevice {
  id: string
  name: string
  room: string
  kind: HomeTarget["kind"]
  capabilities: string[]
}

/**
 * Meaningful, public capability labels for a target kind. For media these
 * are the target's configured supported actions; for entity targets the
 * optional `events` flag adds the events capability. No private field
 * (entity id, device id, player, URL, path, source list, ...) is read here
 * beyond the kind and those public-safe capability signals.
 */
function capabilitiesFor(target: HomeTarget): string[] {
  switch (target.kind) {
    case "entity":
      return target.events ? ["get_state", "events"] : ["get_state"]
    case "scene":
      return ["run"]
    case "android":
      return ["screenshot"]
    case "camera":
      return ["snapshot"]
    case "media": {
      const allowed = new Set<string>(MEDIA_ACTIONS)
      const seen = new Set<string>()
      const capabilities: string[] = []
      for (const action of target.actions ?? []) {
        if (allowed.has(action) && !seen.has(action)) {
          seen.add(action)
          capabilities.push(action)
        }
      }
      return capabilities
    }
    case "speaker":
      return ["announce"]
    case "printer":
      return ["submit_job"]
    case "nas":
      return ["find_document"]
    // Local-workstation kinds: advertise configured capabilities without
    // returning their private routing details.
    case "workspace":
      return [
        "pick_file",
        "read_artifact",
        "document_process",
        "transcribe_recording",
        "query_table",
        "video_clip",
        "archive_inspect",
        "compare_documents",
        "video_contact_sheet",
        "search_mail_archive",
        "redact_document",
        "ebook_lookup",
        ...(target.root ? ["restore_file", "verify_copy"] : []),
        ...(target.photoDeviceId ? ["import_photos"] : []),
      ]
    case "browser":
      return ["read_shared_tab", "control"]
    case "desktop":
      return ["inspect", "press_key", "type_text", "screenshot"]
    case "remote_desktop":
      return ["snapshot", "read_controls", "move", "click", "key", "type"]
    case "photos":
      return ["find_photos"]
    case "repo":
      return ["repo_review"]
    default:
      return []
  }
}

function toPublicDevice(target: HomeTarget): PublicDevice {
  return {
    id: target.id,
    name: target.name,
    room: target.room,
    kind: target.kind,
    capabilities: capabilitiesFor(target),
  }
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Room, then name (both case-insensitive), then the stable id and kind. */
function compareDevices(a: PublicDevice, b: PublicDevice): number {
  return (
    compareText(a.room.toLowerCase(), b.room.toLowerCase()) ||
    compareText(a.name.toLowerCase(), b.name.toLowerCase()) ||
    compareText(a.id, b.id) ||
    compareText(a.kind, b.kind)
  )
}

export const tool: ToolDefinition = {
  name: "home_list_devices",
  title: "List home devices",
  description:
    "List the home devices and scenes the caller is permitted to use with this tool, " +
    "from the gateway's configured device directory only. Returns each one's stable " +
    "public id, name, room, kind and capabilities; use that id with the other home " +
    "tools. Optionally filter by room (the configured room display name, matched " +
    "case-insensitively and exactly) or by kind. This is read-only: it does not scan, " +
    "probe or contact any device and reports no live state, so a listed device is " +
    "configured, not necessarily online. Capabilities describe the device; " +
    "each other home tool still requires its own grant. Internal " +
    "entity ids, device ids, links, paths and credentials are never returned.",
  effect: "read",
  tags: ["home"],
  inputSchema: schema({
    room: stringProperty(
      "Optional configured room display name to filter by, for example \"Living Room\". " +
        "Matched case-insensitively and exactly against the configured room name, " +
        "after trimming surrounding whitespace.",
      { maxLength: MAX_ROOM_LENGTH }
    ),
    kind: stringProperty(
      `Optional device kind to filter by, one of: ${KINDS.join(", ")}.`,
      {
        maxLength: MAX_KIND_LENGTH,
        pattern: SAFE_KIND_PATTERN.source,
        enum: [...KINDS],
      }
    ),
  }),
  async run(ctx: ToolContext, input: Record<string, unknown>) {
    // ctx.home.targets is already scoped by the gateway to the targets this
    // caller may use with this tool; it is the only input this tool reads.
    const home = requireHome(ctx.home)
    const room = str(input, "room", {
      required: false,
      min: 1,
      max: MAX_ROOM_LENGTH,
      pattern: HOME_ROOM_PATTERN,
    })
    const kind = str(input, "kind", {
      required: false,
      min: 1,
      max: MAX_KIND_LENGTH,
      pattern: SAFE_KIND_PATTERN,
    }).toLowerCase()
    if (kind && !(KINDS as readonly string[]).includes(kind)) {
      throw new ToolInputError(`kind must be one of: ${KINDS.join(", ")}`)
    }
    const roomNeedle = room.toLowerCase()
    const devices = home.targets
      .filter(
        (target) =>
          !roomNeedle || target.room.trim().toLowerCase() === roomNeedle
      )
      .filter((target) => !kind || target.kind === kind)
      .map(toPublicDevice)
    devices.sort(compareDevices)
    return { devices }
  },
}
