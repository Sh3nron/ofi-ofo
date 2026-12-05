import { isSafeGatewayToolName } from "../protocol.ts"
import { canCall } from "../policy.ts"
import type { Caller, GatewaySettings, ToolDefinition } from "../types.ts"
import type { HomeConfig } from "../home/contract.ts"

/** Every tool the process knows, and which ones the settings expose. */
export class ToolRegistry {
  readonly tools: readonly ToolDefinition[]
  #byName: Map<string, ToolDefinition>

  constructor(tools: ToolDefinition[]) {
    const seen = new Set<string>()
    for (const tool of tools) {
      if (!isSafeGatewayToolName(tool.name)) {
        throw new Error(
          `Tool name "${tool.name}" must be lowercase letters, digits and underscores.`
        )
      }
      if (seen.has(tool.name)) throw new Error(`Duplicate tool ${tool.name}`)
      seen.add(tool.name)
    }
    this.tools = [...tools].sort((a, b) => a.name.localeCompare(b.name))
    this.#byName = new Map(this.tools.map((tool) => [tool.name, tool]))
  }

  find(name: string): ToolDefinition | null {
    return this.#byName.get(name) ?? null
  }

  availableTo(caller: Caller, settings: GatewaySettings, home?: HomeConfig): ToolDefinition[] {
    return this.tools.filter((tool) => canCall(caller, tool, settings, home).allowed)
  }
}
