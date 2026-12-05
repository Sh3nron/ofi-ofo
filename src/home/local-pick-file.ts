import type { ToolContext, ToolDefinition } from "../types.ts"
import {
  ToolInputError,
  schema,
  str,
  stringProperty,
} from "../tools/validate.ts"
import { HomeToolError, requireHome, requireTarget } from "./contract.ts"

/** Friendly owner-facing request text bound, in characters after trimming. */
export const LOCAL_PICK_MAX_MESSAGE_LENGTH = 300

const MAX_TARGET_ID_LENGTH = 200
const MAX_ID_LENGTH = 200
const MAX_ARTIFACT_NAME_LENGTH = 255

const WAITING_MESSAGE =
  "Waiting for the owner to pick a file in Settings → Workspace requests. " +
  "Submit this same targetId and message again later to check whether a file was approved."

function assertClosedInput(input: Record<string, unknown>): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ToolInputError("arguments must be an object")
  }
  for (const key of Object.keys(input)) {
    if (key !== "targetId" && key !== "message") {
      throw new ToolInputError(
        `${key} is not supported; pass only targetId and message. ` +
          "Paths, origins and approval fields are never accepted: " +
          "only the signed-in owner can approve a request in the dashboard."
      )
    }
  }
}

function unexpectedResult(): HomeToolError {
  // Deliberately generic: a malformed service result may carry local paths,
  // origins or other fields that must never reach the caller.
  return new HomeToolError(
    "unavailable",
    "The workspace service returned an unexpected result."
  )
}

function cleanId(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (
    !trimmed ||
    trimmed.length > MAX_ID_LENGTH ||
    /[\s\u0000-\u001f\u007f-\u009f/\\]/.test(trimmed)
  ) {
    return null
  }
  return trimmed
}

function cleanArtifactName(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (
    !trimmed ||
    trimmed.length > MAX_ARTIFACT_NAME_LENGTH ||
    trimmed === "." ||
    trimmed === ".." ||
    /[\u0000-\u001f\u007f-\u009f/\\]/.test(trimmed)
  ) {
    return null
  }
  return trimmed
}

/**
 * Validate and narrow whatever the shared workspace service returned to the
 * two public shapes. Extra fields (paths, roots, origins, ...) are dropped,
 * never forwarded, and a malformed result fails generically.
 */
function normalizePickResult(
  targetId: string,
  result: unknown
): Record<string, unknown> {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw unexpectedResult()
  }
  const record = result as Record<string, unknown>

  if (record.status === "waiting") {
    const requestId = cleanId(record.requestId)
    if (!requestId) throw unexpectedResult()
    return { targetId, status: "waiting", requestId, message: WAITING_MESSAGE }
  }

  if (record.status !== undefined && record.status !== "approved") {
    throw unexpectedResult()
  }

  const artifactId = cleanId(record.artifactId)
  const name = cleanArtifactName(record.name)
  const size = record.size
  if (
    !artifactId ||
    !name ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size < 0
  ) {
    throw unexpectedResult()
  }
  return { targetId, status: "approved", artifactId, name, size }
}

/**
 * Ask the owner to pick one file for a granted workspace target.
 *
 * The caller names only the configured target and a short friendly message.
 * No path, filename, origin or approval field is accepted, so a caller can
 * never reach an arbitrary file or approve its own request: the shared
 * gateway workspace service records a pending request, and only the
 * signed-in owner can approve it in the dashboard (Settings → Workspace
 * requests). This tool never blocks waiting for that decision — it returns
 * the pending request immediately, and the caller polls by submitting the
 * exact same targetId and message again (the service de-duplicates the
 * pending request instead of creating a second one). An approved result
 * carries only the artifact id, display name and size; the file itself stays
 * in gateway-managed workspace storage and is retrieved only by artifact id
 * through a separately scoped tool.
 */
export const tool: ToolDefinition = {
  name: "local_pick_file",
  title: "Pick a local file",
  description:
    "Ask the owner to pick one file for a granted workspace target. This " +
    "is a read tool: it only opens a request and discloses nothing; the " +
    "dashboard administrator separately approves any disclosure. " +
    "Pass targetId (a workspace target this caller may use) and a short " +
    "friendly message of at most 300 characters explaining what file is " +
    "needed; the message is shown to the owner with the request. Do not " +
    "try to supply a file path, file name, origin or any approval field: " +
    "none are accepted, and a caller can never approve its own request. " +
    "Only the signed-in owner can approve, in the dashboard under " +
    "Settings → Workspace requests, by picking a file there. This call " +
    "does not block: if no approved file is ready it immediately returns " +
    "{ targetId, status: \"waiting\", requestId, message }. To check " +
    "later, submit this tool again with the exact same targetId and " +
    "message; the gateway de-duplicates the pending request instead of " +
    "creating a new one. When the owner has approved a file, the result " +
    "is { targetId, status: \"approved\", artifactId, name, size } and " +
    "nothing else: no paths or origins are ever returned. The picked " +
    "file stays in gateway-managed workspace storage; retrieve its " +
    "contents later only by artifactId with a separately scoped read " +
    "tool, never by path. That read tool requires its own " +
    "local_read_artifact grant for the target; approval of this request " +
    "does not grant download access.",
  effect: "read",
  tags: ["workspace"],
  inputSchema: schema(
    {
      targetId: stringProperty(
        "Configured workspace target id, for example from home_list_devices. Only targets of kind workspace that this caller is granted may be used; this is not a path.",
        { minLength: 1, maxLength: MAX_TARGET_ID_LENGTH }
      ),
      message: stringProperty(
        "Short friendly message shown to the owner with the request, for example \"Please pick Maya's invoice PDF.\" At most 300 characters after trimming.",
        { minLength: 1, maxLength: LOCAL_PICK_MAX_MESSAGE_LENGTH }
      ),
    },
    ["targetId", "message"]
  ),
  async run(ctx: ToolContext, input: Record<string, unknown>) {
    assertClosedInput(input)
    const home = requireHome(ctx.home)
    const targetId = str(input, "targetId", {
      min: 1,
      max: MAX_TARGET_ID_LENGTH,
    })
    const message = str(input, "message", {
      min: 1,
      max: LOCAL_PICK_MAX_MESSAGE_LENGTH,
    })

    // Strong scope first: only a workspace target granted to this caller for
    // this tool (home.targets is already caller-scoped by the gateway) may
    // be named, and the request is rejected before the workspace service is
    // touched for anything else.
    const target = requireTarget(home, targetId, "workspace")
    if (!home.workspace || typeof home.workspace.pick !== "function") {
      throw new HomeToolError("unavailable", "This workspace is not configured.")
    }

    // Exactly one non-blocking pick call per invocation. Re-submitting the
    // same targetId and message is the polling protocol: the shared service
    // de-duplicates the pending request for this caller/target/message.
    const result = await home.workspace.pick(target.id, message)
    return normalizePickResult(target.id, result)
  },
}
