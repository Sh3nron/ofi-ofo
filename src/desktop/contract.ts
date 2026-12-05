import { ToolInputError, schema } from "../tools/validate.ts"

export interface DesktopDevice {
  id: string
  name: string
  credentialHash: string
  // Pending enrollment only. Once redeemed, the credential is a device token.
  pairUntil?: number
}

export const DESKTOP_DEVICE_ID = /^desk_[a-zA-Z0-9_-]{12}$/
export const DESKTOP_KEY_ID = /^key_[a-zA-Z0-9_-]{12}$/
export const DESKTOP_LEASE_ID = /^[a-zA-Z0-9_-]{24}$/
export const DESKTOP_FRAME_ID = /^[a-zA-Z0-9_-]{24}$/
export const DESKTOP_KEYS = [
  "enter", "escape", "tab", "backspace", "delete", "space",
  "up", "down", "left", "right", "home", "end", "pageup", "pagedown",
] as const
export const DESKTOP_BUTTONS = ["left", "right", "middle"] as const
export const LABELED_CONTROL_ROLES = [
  "button", "toggle_button", "check_box", "radio_button", "menu_button", "menu_item",
  "tab", "link", "switch",
] as const
export const UNLABELED_CONTROL_ROLES = ["entry", "combo_box", "spin_button", "slider"] as const
export const DESKTOP_OPERATIONS = {
  desktop_snapshot: "snapshot",
  desktop_read_controls: "read_controls",
  desktop_move: "move",
  desktop_click: "click",
  desktop_key: "key",
  desktop_type: "type",
} as const

export type DesktopToolName = keyof typeof DESKTOP_OPERATIONS
export type DesktopOperation = typeof DESKTOP_OPERATIONS[DesktopToolName]
export type ShareMode = "view" | "control"

export type DesktopCommand =
  | { action: "snapshot" | "read_controls" }
  | { action: "move"; frameId: string; x: number; y: number }
  | { action: "click"; frameId: string; x: number; y: number; button: string }
  | { action: "key"; key: string }
  | { action: "type"; text: string }

const coordinate = { type: "integer", minimum: 0, maximum: 4095 }
const pointer = {
  frameId: { type: "string", pattern: DESKTOP_FRAME_ID.source, description: "Most recent snapshot's frameId." },
  x: { ...coordinate, description: "X pixel in the snapshot, measured from the left." },
  y: { ...coordinate, description: "Y pixel in the snapshot, measured from the top." },
}

const COMMAND_FIELDS: Record<DesktopOperation, Record<string, unknown>> = {
  snapshot: {},
  read_controls: {},
  move: pointer,
  click: { ...pointer, button: { type: "string", enum: DESKTOP_BUTTONS } },
  key: { key: { type: "string", enum: DESKTOP_KEYS } },
  type: { text: { type: "string", minLength: 1, maxLength: 120, pattern: "^[ -~]+$" } },
}

export function desktopSchema(action: DesktopOperation): Record<string, unknown> {
  const fields = { targetId: { type: "string", minLength: 1, maxLength: 60 }, ...COMMAND_FIELDS[action] }
  return schema(fields, Object.keys(fields))
}

export function exact(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field))
}

function inRange(value: unknown, limit: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < limit
}

export function parseDesktopInput(action: DesktopOperation, args: Record<string, unknown>): {
  targetId: string
  command: DesktopCommand
} {
  if (!exact(args, ["targetId", ...Object.keys(COMMAND_FIELDS[action])]) ||
    typeof args.targetId !== "string" || !/^[a-z][a-z0-9_-]{0,59}$/.test(args.targetId)) {
    throw new ToolInputError("Provide the target ID and only the documented arguments.")
  }
  const { targetId } = args
  if (action === "snapshot" || action === "read_controls") return { targetId, command: { action } }
  if (action === "key") {
    if (!DESKTOP_KEYS.some((key) => key === args.key)) throw new ToolInputError("Unsupported key.")
    return { targetId, command: { action, key: args.key as string } }
  }
  if (action === "type") {
    if (typeof args.text !== "string" || !args.text || args.text.length > 120 || /[^ -~]/.test(args.text)) {
      throw new ToolInputError("Type 1 to 120 printable ASCII characters.")
    }
    return { targetId, command: { action, text: args.text } }
  }
  const { frameId, x, y } = args
  if (typeof frameId !== "string" || !DESKTOP_FRAME_ID.test(frameId) || !inRange(x, 4096) || !inRange(y, 4096)) {
    throw new ToolInputError("Supply the latest frameId and integer screenshot coordinates.")
  }
  if (action === "move") return { targetId, command: { action, frameId, x, y } }
  if (!DESKTOP_BUTTONS.some((button) => button === args.button)) {
    throw new ToolInputError("Unsupported pointer button.")
  }
  return { targetId, command: { action, frameId, x, y, button: args.button as string } }
}

export function desktopReadOnly(action: DesktopOperation): boolean {
  return action === "snapshot" || action === "read_controls"
}
