/**
 * Types the gateway advertises over MCP and through its own tools.
 *
 * This product is deliberately standalone: it speaks standard MCP, so any
 * client can connect. The names below are the only wire contract it needs.
 */

/** A tool result larger than this is rejected instead of buffered. */
export const GATEWAY_MAX_RESULT_BYTES = 256 * 1024

export type GatewayToolEffect = "read" | "write"

/** What the gateway reports about a device behind it. */
export interface GatewayDeviceStatus {
  id: string
  kind: "android" | "homeassistant" | "host"
  name: string
  online: boolean
  detail?: string
}

/** Tool names become part of a model-facing tool id, so keep them strict. */
export function isSafeGatewayToolName(name: string): boolean {
  return /^[a-z][a-z0-9_]{1,60}$/.test(name)
}
