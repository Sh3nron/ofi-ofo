import type { ToolContext, ToolDefinition } from "../types.ts"
import {
  ToolInputError,
  schema,
  str,
  stringProperty,
} from "../tools/validate.ts"
import { HomeToolError, requireHome, requireTarget } from "./contract.ts"
import type { ScopedWorkspaceAccess } from "./workspace.ts"

/** Maximum decoded bytes returned by one chunk. */
export const LOCAL_READ_ARTIFACT_MAX_CHUNK_BYTES = 64 * 1024
export const LOCAL_READ_ARTIFACT_DEFAULT_CHUNK_BYTES =
  LOCAL_READ_ARTIFACT_MAX_CHUNK_BYTES

const MAX_TARGET_ID_LENGTH = 200
const MAX_ARTIFACT_ID_LENGTH = 200

function assertClosedInput(input: Record<string, unknown>): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ToolInputError("arguments must be an object")
  }
  for (const key of Object.keys(input)) {
    if (
      key !== "targetId" &&
      key !== "artifactId" &&
      key !== "offset" &&
      key !== "maxBytes"
    ) {
      throw new ToolInputError(
        `${key} is not supported; pass only targetId, artifactId, and optional offset and maxBytes. ` +
          "Paths are never accepted: artifacts are read only by the artifactId returned for this caller."
      )
    }
  }
}

function parseNonNegativeInteger(
  value: unknown,
  field: string,
  fallback: number
): number {
  if (value === undefined || value === null) return fallback
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw new ToolInputError(`${field} must be a non-negative integer`)
  }
  return value
}

function unexpectedResult(): HomeToolError {
  return new HomeToolError(
    "unavailable",
    "The workspace service returned an unexpected result."
  )
}

/**
 * Read one bounded chunk of a workspace artifact by id only.
 *
 * The caller names a granted workspace target and an artifactId previously
 * returned to this same caller (for example by `local_pick_file` after the
 * owner approved a file). No path of any kind is accepted. The shared
 * workspace service enforces that the artifact belongs to this caller and
 * this target; other callers' artifacts are indistinguishable from missing
 * ones. Chunks are decoded-byte bounded (at most 64 KiB) and base64 encoded
 * for transport: repeat with `offset` set to each result's `nextOffset`
 * until `eof` is true.
 */
export const tool: ToolDefinition = {
  name: "local_read_artifact",
  title: "Read a workspace artifact",
  description:
    "Read one bounded chunk of a workspace artifact by artifactId only. " +
    "Pass targetId (a workspace target this caller may use), the " +
    "artifactId returned to this caller (for example by local_pick_file " +
    "after the owner approved a file), and optionally offset (decoded " +
    "bytes already read, default 0) and maxBytes (decoded bytes to " +
    "return, default and maximum 64 KiB). No path is ever accepted: " +
    "only artifact ids issued to this caller for this target can be " +
    "read, and another caller's artifact looks exactly like a missing " +
    "one. The result is { targetId, artifactId, name, size, offset, " +
    "data, nextOffset, eof } where data is the base64-encoded chunk. " +
    "Repeat with offset set to nextOffset until eof is true; an offset " +
    "beyond the end of the artifact fails instead of returning an empty " +
    "chunk past the end. Artifacts expire after the gateway's bounded " +
    "retention window, after which the id no longer resolves.",
  effect: "read",
  tags: ["workspace"],
  inputSchema: schema(
    {
      targetId: stringProperty(
        "Configured workspace target id, for example from home_list_devices. Only targets of kind workspace that this caller is granted may be used; this is not a path.",
        { minLength: 1, maxLength: MAX_TARGET_ID_LENGTH }
      ),
      artifactId: stringProperty(
        "Opaque artifact id previously returned to this caller for this target, for example by local_pick_file. Never a path or file name.",
        { minLength: 1, maxLength: MAX_ARTIFACT_ID_LENGTH }
      ),
      offset: {
        type: "integer",
        description:
          "Decoded bytes already read; start of the requested chunk. Default 0. Must not exceed the artifact size.",
        minimum: 0,
      },
      maxBytes: {
        type: "integer",
        description: `Decoded bytes to return in this chunk (default and maximum ${LOCAL_READ_ARTIFACT_MAX_CHUNK_BYTES}).`,
        minimum: 1,
        maximum: LOCAL_READ_ARTIFACT_MAX_CHUNK_BYTES,
      },
    },
    ["targetId", "artifactId"]
  ),
  async run(ctx: ToolContext, input: Record<string, unknown>) {
    assertClosedInput(input)
    const home = requireHome(ctx.home)
    const targetId = str(input, "targetId", {
      min: 1,
      max: MAX_TARGET_ID_LENGTH,
    })
    const artifactId = str(input, "artifactId", {
      min: 1,
      max: MAX_ARTIFACT_ID_LENGTH,
    })
    const offset = parseNonNegativeInteger(
      input.offset,
      "offset",
      0
    )
    const maxBytes = parseNonNegativeInteger(
      input.maxBytes,
      "maxBytes",
      LOCAL_READ_ARTIFACT_DEFAULT_CHUNK_BYTES
    )
    if (maxBytes < 1) {
      throw new ToolInputError("maxBytes must be at least 1")
    }
    if (maxBytes > LOCAL_READ_ARTIFACT_MAX_CHUNK_BYTES) {
      throw new ToolInputError(
        `maxBytes must be at most ${LOCAL_READ_ARTIFACT_MAX_CHUNK_BYTES}`
      )
    }

    const target = requireTarget(home, targetId, "workspace")
    const workspace = home.workspace as
      | (Partial<ScopedWorkspaceAccess> & typeof home.workspace)
      | undefined
    if (!workspace || typeof workspace.readChunk !== "function") {
      throw new HomeToolError("unavailable", "This workspace is not configured.")
    }

    const chunk = await workspace.readChunk(
      target.id,
      artifactId,
      offset,
      maxBytes
    )

    // Narrow the service result to the public chunk shape; anything
    // malformed fails generically instead of leaking service fields.
    if (!chunk || typeof chunk !== "object" || Array.isArray(chunk)) {
      throw unexpectedResult()
    }
    const record = chunk as unknown as Record<string, unknown>
    const bytesValue = record.bytes
    const size = record.size
    const name = record.name
    const nextOffset = record.nextOffset
    if (
      !(bytesValue instanceof Uint8Array) ||
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      typeof name !== "string" ||
      !name.trim() ||
      name.trim().length > 255 ||
      /[\u0000-\u001f\u007f-\u009f/\\]/.test(name) ||
      nextOffset !== offset + bytesValue.byteLength
    ) {
      throw unexpectedResult()
    }

    return {
      targetId: target.id,
      artifactId,
      name,
      size,
      offset,
      data: Buffer.from(bytesValue).toString("base64"),
      nextOffset,
      eof: nextOffset >= size,
    }
  },
}
