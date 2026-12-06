import type { ToolDefinition } from "../types.ts"
import {
  ToolInputError,
  schema,
  str,
  stringProperty,
} from "../tools/validate.ts"
import { HomeToolError, requireHome, requireTarget } from "./contract.ts"

const MAX_TARGET_ID_LENGTH = 200
const SCENE_ENTITY_ID_PATTERN = /^(scene|script)\.[a-z0-9_]+$/i

function assertClosedInput(input: Record<string, unknown>): void {
  for (const key of Object.keys(input)) {
    if (key !== "targetId") {
      throw new ToolInputError(`Unexpected argument: ${key}.`)
    }
  }
}

/**
 * Validate the configured entity id for a scene target and return the
 * Home Assistant domain to call. Only `scene.*` and `script.*` entities
 * may be run through this tool; the service itself is never caller-chosen.
 */
function sceneDomainFor(entityId: string): string {
  const trimmed = entityId.trim()
  const match = SCENE_ENTITY_ID_PATTERN.exec(trimmed)
  if (!match?.[1]) {
    throw new HomeToolError(
      "invalid",
      "That scene target is configured with an unsupported entity id."
    )
  }
  return match[1].toLowerCase()
}

export const tool: ToolDefinition = {
  name: "home_run_scene",
  title: "Run a scene",
  description:
    "Run a configured Home Assistant scene or script by its target id. " +
    "This asks Home Assistant to turn on the configured scene.* or script.* entity, which changes real devices and automations in the home. " +
    "The caller chooses only the target; the domain and the turn_on service are fixed from the configured entity id. " +
    "A successful result means Home Assistant accepted the request, not that every device reached its final state.",
  effect: "write",
  tags: ["scene"],
  inputSchema: schema(
    {
      targetId: stringProperty(
        "Id of a configured scene target, as returned by home_list_devices. This is the only accepted argument.",
        { minLength: 1, maxLength: MAX_TARGET_ID_LENGTH }
      ),
    },
    ["targetId"]
  ),
  async run(ctx, input) {
    assertClosedInput(input)
    const targetId = str(input, "targetId", {
      min: 1,
      max: MAX_TARGET_ID_LENGTH,
    })
    const home = requireHome(ctx.home)
    const target = requireTarget(home, targetId, "scene")
    const entityId = target.entityId.trim()
    const domain = sceneDomainFor(entityId)

    await home.ha.service(domain, "turn_on", { entity_id: entityId })

    return {
      status: "accepted",
      accepted: true,
      targetId: target.id,
      name: target.name,
    }
  },
}
