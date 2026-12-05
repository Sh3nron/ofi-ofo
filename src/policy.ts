import type { Caller, GatewaySettings, ToolDefinition } from "./types.ts"

export interface PolicyDecision {
  allowed: boolean
  reason?: string
}

/**
 * Who may run what. Cloud callers reach the gateway as the
 * gateway's own connection, so per-bot approvals stay in the client; here they are
 * allowed every enabled tool. Local keys are narrower and never widen.
 */
export function canCall(
  caller: Caller,
  tool: ToolDefinition,
  settings: GatewaySettings
): PolicyDecision {
  if (settings.tools[tool.name] === false) {
    return { allowed: false, reason: "This tool is turned off in the gateway." }
  }
  switch (caller.kind) {
    case "session":
      return { allowed: true }
    case "bot":
      return { allowed: true }
    case "key": {
      if (caller.tools !== "*" && !caller.tools.includes(tool.name)) {
        return {
          allowed: false,
          reason: `This key is not allowed to use ${tool.name}.`,
        }
      }
      if (caller.role === "viewer" && tool.effect !== "read") {
        return {
          allowed: false,
          reason: "A read-only key cannot run a tool that changes things.",
        }
      }
      return { allowed: true }
    }
    default:
      return { allowed: false, reason: "Authentication is required." }
  }
}
