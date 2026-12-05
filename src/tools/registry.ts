import { isSafeGatewayToolName } from ".././protocol.ts"
import type { GatewayToolManifest } from ".././protocol.ts"
import type { GatewaySettings, ToolDefinition } from "../types.ts"

/** Every tool the process knows, and which ones the settings expose. */
export class ToolRegistry {
  readonly tools: ToolDefinition[]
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

  enabled(settings: GatewaySettings): ToolDefinition[] {
    return this.tools.filter((tool) => settings.tools[tool.name] !== false)
  }

  manifest(settings: GatewaySettings): GatewayToolManifest[] {
    return this.enabled(settings).map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      effect: tool.effect,
      tags: tool.tags,
    }))
  }

  /** Tool names a key may pick from, for the dashboard's key editor. */
  catalog(): {
    name: string
    title: string
    description: string
    effect: string
  }[] {
    return this.tools.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      effect: tool.effect,
    }))
  }
}
