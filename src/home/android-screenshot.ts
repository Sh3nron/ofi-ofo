import type { ToolDefinition } from "../types.ts"
import { schema, str, stringProperty } from "../tools/validate.ts"
import { homeImage, requireHome, requireTarget } from "./contract.ts"

/**
 * Single still screenshot from a configured Android target.
 *
 * The caller supplies only the scoped target id. The configured device id
 * behind that target is resolved here and handed to the home adapter's
 * bounded capture transport; no ADB command, arguments, serial or shell
 * input is accepted from the caller.
 */
export const tool: ToolDefinition = {
  name: "android_screenshot",
  title: "Android screenshot",
  description:
    "Capture a single still screenshot from a configured Android device. " +
    "Pass the targetId of an Android target granted for this tool; the result is " +
    "{ targetId, image }, where image is PNG or JPEG data of at most 160 KiB. " +
    "One still image per call only: no continuous capture, video or streaming, " +
    "and no arbitrary ADB commands or arguments can be supplied.",
  effect: "read",
  tags: ["android"],
  inputSchema: schema(
    {
      targetId: stringProperty(
        "Id of the configured Android target to capture from, granted for android_screenshot.",
        { minLength: 1, maxLength: 200 }
      ),
    },
    ["targetId"]
  ),
  async run(ctx, input) {
    const home = requireHome(ctx.home)
    const targetId = str(input, "targetId", { min: 1, max: 200 })
    const target = requireTarget(home, targetId, "android")
    const bytes = await home.captureAndroid(target.deviceId)
    const image = homeImage(bytes, ctx.now())
    return { targetId, image }
  },
}
