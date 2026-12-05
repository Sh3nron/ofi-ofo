import { assertObject, schema, str, stringProperty, ToolInputError } from "../tools/validate.ts"
import type { ToolDefinition } from "../types.ts"
import { HomeToolError, requireHome, requireTarget, type WorkspaceAccess } from "./contract.ts"

const ACTIONS = ["restore", "list_snapshots"] as const
const INPUT_KEYS = ["targetId", "action", "snapshot", "file"]
const SNAPSHOT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const MAX_FILE_PATH_LENGTH = 900
const MAX_FILE_BYTES = 8 * 1024 * 1024
const MAX_INDEX_BYTES = 8 * 1024
const MAX_SNAPSHOTS = 100

function isSnapshotName(value: unknown): value is string {
  return typeof value === "string" && value === value.trim() &&
    SNAPSHOT_PATTERN.test(value) && value.toLowerCase() !== "index.json"
}

function isFilePath(file: string): boolean {
  return !/[:\\\u0000-\u001f\u007f-\u009f]/.test(file) &&
    file.split("/").every((segment) =>
      segment && segment === segment.trim() && segment !== "." && segment !== ".." &&
      Buffer.byteLength(segment) <= 255
    )
}

async function readBackup(
  workspace: WorkspaceAccess,
  targetId: string,
  relativePath: string,
  limit: number,
  label: string
): Promise<Buffer> {
  let bytes: Buffer
  try {
    // open returns a prefix. Read one extra byte to detect oversize inputs
    // without ever publishing or parsing a silently truncated copy.
    const opened = await workspace.open(targetId, relativePath, limit + 1)
    bytes = opened.bytes
  } catch (error) {
    throw new HomeToolError(
      error instanceof HomeToolError ? error.code : "unavailable",
      `${label} was not found or could not be read.`
    )
  }
  if (bytes.byteLength > limit) {
    throw new HomeToolError("too_large", `${label} exceeds the ${limit}-byte limit.`)
  }
  return bytes
}

function parseInventory(bytes: Buffer): string[] {
  const invalid = new HomeToolError(
    "invalid",
    "The snapshot inventory must be a UTF-8 JSON array of at most 100 unique snapshot names."
  )
  let names: unknown
  try {
    names = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  } catch {
    throw invalid
  }
  if (
    !Array.isArray(names) || names.length > MAX_SNAPSHOTS ||
    !names.every(isSnapshotName) || new Set(names).size !== names.length
  ) {
    throw invalid
  }
  return names
}

export const tool: ToolDefinition = {
  name: "local_restore_file",
  title: "Restore a file from a local snapshot",
  description:
    "Copy one file from a named snapshot under an approved read-only backup workspace " +
    "(snapshots/<snapshot>/<file>) into a new private artifact. Pass a workspace " +
    "targetId, the exact snapshot name and the file path relative to that snapshot. " +
    "Files up to 8 MiB are supported; the backup and original files are never changed. " +
    "Use action=list_snapshots with only targetId to read the optional exported " +
    "snapshots/index.json inventory. There is no automatic snapshot discovery.",
  effect: "write",
  tags: ["workspace"],
  inputSchema: schema(
    {
      targetId: stringProperty("Granted workspace target configured for this backup export.", {
        minLength: 1,
        maxLength: 200,
      }),
      action: stringProperty("Restore one file (default) or read the optional snapshot inventory.", {
        enum: ACTIONS,
        default: "restore",
      }),
      snapshot: stringProperty("Exact snapshot directory name, required for restore.", {
        minLength: 1,
        maxLength: 64,
        pattern: SNAPSHOT_PATTERN.source,
      }),
      file: stringProperty("File path relative to the snapshot directory, required for restore.", {
        minLength: 1,
        maxLength: MAX_FILE_PATH_LENGTH,
      }),
    },
    ["targetId"]
  ),
  async run(ctx, input) {
    assertObject(input)
    if (Object.keys(input).some((key) => !INPUT_KEYS.includes(key))) {
      throw new ToolInputError("Only targetId, action, snapshot and file are supported.")
    }
    const action = input.action === undefined ? "restore" : str(input, "action", { values: ACTIONS })
    const targetId = str(input, "targetId", { min: 1, max: 200 })
    const home = requireHome(ctx.home)
    const target = requireTarget(home, targetId, "workspace")
    const workspace = home.workspace
    if (!workspace || !target.root) {
      throw new HomeToolError("unavailable", "This backup workspace has no configured mount.")
    }

    if (action === "list_snapshots") {
      if ("snapshot" in input || "file" in input) {
        throw new ToolInputError("list_snapshots accepts only action and targetId.")
      }
      const bytes = await readBackup(
        workspace, target.id, "snapshots/index.json", MAX_INDEX_BYTES, "The snapshot inventory"
      )
      return { targetId: target.id, snapshots: parseInventory(bytes) }
    }

    const snapshot = input.snapshot
    if (!isSnapshotName(snapshot)) {
      throw new ToolInputError(
        "snapshot must be an exact snapshot name (1–64 ASCII letters, digits, dots, " +
        "underscores or hyphens, starting with a letter or digit; index.json is reserved)."
      )
    }
    const file = str(input, "file", { min: 1, max: MAX_FILE_PATH_LENGTH })
    if (file !== input.file || !isFilePath(file)) {
      throw new ToolInputError("file must be a relative file path inside the snapshot.")
    }
    const bytes = await readBackup(
      workspace, target.id, `snapshots/${snapshot}/${file}`, MAX_FILE_BYTES, "The file in the named snapshot"
    )
    const name = file.slice(file.lastIndexOf("/") + 1)
    const artifact = await workspace.publish(target.id, name, bytes)
    return {
      targetId: target.id,
      snapshot,
      status: "published",
      artifactId: artifact.artifactId,
      name: artifact.name,
      size: artifact.size,
    }
  },
}
