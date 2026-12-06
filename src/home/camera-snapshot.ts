import type { ToolDefinition } from "../types.ts"
import {
  ToolInputError,
  schema,
  str,
  stringProperty,
} from "../tools/validate.ts"
import { homeImage, requireHome, requireTarget } from "./contract.ts"

const MAX_TARGET_ID_LENGTH = 200

/**
 * One still image from a configured camera. The caller picks a target by
 * its gateway id only: no entity id, URL or stream is accepted, so this
 * tool cannot be pointed at an arbitrary camera endpoint. The shared
 * Home Assistant adapter is responsible for requesting the current frame
 * with caching disabled; this tool makes exactly one snapshot call.
 */
export const tool: ToolDefinition = {
  name: "camera_snapshot",
  title: "Take a camera snapshot",
  description:
    "Take one still snapshot from a configured camera target and return it " +
    "as a base64 PNG or JPEG image. Pass targetId, the id of a camera target " +
    "the caller is allowed to use (for example from home_list_devices); do " +
    "not pass a URL, entity id or stream, and none will be accepted. This is " +
    "a one-shot still, not a video stream, and it does not start or stop " +
    "recording. The result is { targetId, image: { mimeType, data, " +
    "capturedAt } }; capturedAt is the time the gateway retrieved the image " +
    "after Home Assistant returned it, not a guaranteed sensor capture " +
    "time. If the camera or Home Assistant fails, or the returned bytes are " +
    "not a PNG or JPEG within the size limit, the call fails and no image " +
    "is returned.",
  effect: "read",
  tags: ["home", "camera"],
  inputSchema: schema(
    {
      targetId: stringProperty(
        "Configured camera target id, for example front-door. This is the gateway target id, not a Home Assistant entity id, a URL or a stream address.",
        { minLength: 1, maxLength: MAX_TARGET_ID_LENGTH }
      ),
    },
    ["targetId"]
  ),
  async run(ctx, input) {
    const home = requireHome(ctx.home)

    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new ToolInputError("arguments must be an object")
    }
    for (const key of Object.keys(input)) {
      if (key !== "targetId") {
        throw new ToolInputError(
          `${key} is not supported; pass only targetId`
        )
      }
    }

    const targetId = str(input, "targetId", {
      min: 1,
      max: MAX_TARGET_ID_LENGTH,
    })
    const target = requireTarget(home, targetId, "camera")

    const bytes = await home.ha.snapshot(target.entityId)
    // Stamp the image when the gateway has retrieved it, after the adapter
    // returns. This is a retrieval time, not a guaranteed sensor capture
    // time. homeImage rejects oversized and non-PNG/JPEG bytes; those
    // errors deliberately propagate instead of returning a placeholder.
    return {
      targetId: target.id,
      image: homeImage(bytes, ctx.now()),
    }
  },
}
