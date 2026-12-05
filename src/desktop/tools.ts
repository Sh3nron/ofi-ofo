import { callerForKey } from "../auth.ts"
import { HomeToolError, requireHome, requireTarget } from "../home/contract.ts"
import { canCall } from "../policy.ts"
import type { StoreApi, ToolDefinition } from "../types.ts"
import { DESKTOP_OPERATIONS, desktopReadOnly, desktopSchema, parseDesktopInput, type DesktopToolName } from "./contract.ts"
import { DesktopService } from "./service.ts"

const descriptions: Record<DesktopToolName, [title: string, description: string]> = {
  desktop_snapshot: ["Take a desktop snapshot", "Capture the primary desktop display during a temporary locally approved share. Returns a native image and frame ID."],
  desktop_read_controls: ["Read controls in a shared desktop window", "Read visible control roles and labels from one locally approved, active Linux X11 window through native AT-SPI. Does not return control values, passwords, or clipboard data. Requires the workstation user's separate window opt-in."],
  desktop_move: ["Move the desktop pointer", "Move the pointer to a pixel from the latest snapshot during a temporary locally approved control share."],
  desktop_click: ["Click on the desktop", "Send one mouse click at a pixel from the latest snapshot during a temporary locally approved control share."],
  desktop_key: ["Press a desktop key", "Send one supported navigation or editing key, without modifiers, during a temporary locally approved control share."],
  desktop_type: ["Type on the desktop", "Type up to 120 printable ASCII characters in the focused application during a temporary locally approved control share. Does not press Enter."],
}

export const desktopTools = (Object.keys(DESKTOP_OPERATIONS) as DesktopToolName[]).map((name): ToolDefinition => {
  const action = DESKTOP_OPERATIONS[name]
  const [title, description] = descriptions[name]
  return {
    name, title, description, effect: desktopReadOnly(action) ? "read" : "write",
    tags: ["home", "desktop"],
    inputSchema: desktopSchema(action),
    async run(ctx, args) {
      const home = requireHome(ctx.home)
      const { targetId, command } = parseDesktopInput(action, args)
      const target = requireTarget(home, targetId, "remote_desktop")
      if (!ctx.desktop || !home.principal?.startsWith("key:")) {
        throw new HomeToolError("unavailable", "Use the agent key approved on the workstation.")
      }
      return ctx.desktop.request(target.deviceId, home.principal.slice(4), name, targetId, command)
    },
  }
})

export function createDesktopService(store: StoreApi): DesktopService {
  return new DesktopService(store, ({ deviceId, keyId, tool, targetId }) => {
    if (!store.read("desktopDevices").some((device) => device.id === deviceId && device.pairUntil === undefined)) {
      return false
    }
    const key = store.read("keys").find((key) => key.id === keyId)
    const definition = desktopTools.find((candidate) => candidate.name === tool)
    if (!key || key.revokedAt || !definition) return false
    const decision = canCall(callerForKey(key), definition, store.read("settings"), store.read("home"))
    return decision.allowed && !!decision.targets?.some((target) =>
      target.kind === "remote_desktop" && target.deviceId === deviceId &&
      (targetId === undefined || target.id === targetId),
    )
  })
}
