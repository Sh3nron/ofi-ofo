import type { Caller, GatewaySettings, ToolDefinition } from "./types.ts"
import { homeTargetsFor, isHomeToolName } from "./home/config.ts"
import type { HomeConfig, HomeTarget } from "./home/contract.ts"

export interface PolicyDecision {
  allowed: boolean
  reason?: string
  targets?: HomeTarget[]
}

/** Apply the same tool policy to local and tunneled callers. */
export function canCall(
  caller: Caller,
  tool: ToolDefinition,
  settings: GatewaySettings,
  home?: HomeConfig
): PolicyDecision {
  if (settings.tools[tool.name] === false) {
    return { allowed: false, reason: "This tool is turned off in the gateway." }
  }
  if (caller.kind === "anonymous") {
    return { allowed: false, reason: "Authentication is required." }
  }
  if (caller.kind === "key") {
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
  }
  if (isHomeToolName(tool.name)) {
    const targets = home ? homeTargetsFor(home, tool.name, caller) : []
    if (!targets.length) return { allowed: false, reason: "No targets have been shared for this tool." }
    return { allowed: true, targets }
  }
  if (tool.scopedInputSchema?.(caller) === null) {
    return { allowed: false, reason: "No actions have been shared for this tool." }
  }
  return { allowed: true }
}
