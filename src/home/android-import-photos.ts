import { execFileBytes } from "../exec.ts"
import {
  numberProperty,
  schema,
  str,
  stringProperty,
  ToolInputError,
} from "../tools/validate.ts"
import type { ToolContext, ToolDefinition } from "../types.ts"
import { HomeToolError, requireHome, requireTarget } from "./contract.ts"
import type { HomeErrorCode, HomeTarget, WorkspaceArtifact } from "./contract.ts"

const CAMERA_DIR = "DCIM/Camera"
const MAX_NAME_LENGTH = 128
const PHOTO_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\.(?:[jJ][pP][eE]?[gG]|[pP][nN][gG])$/
const MAX_LIST_BYTES = 256 * 1024
const MAX_BROWSE = 100
const MAX_IMPORT = 6
const MAX_PHOTO_BYTES = 7 * 1024 * 1024
const ADB_TIMEOUT_MS = 15_000

const NO_CAMERA_DIR = 41
const NO_PHOTO = 42
const PHOTO_TOO_LARGE = 43

// Resolve the primary shared-storage root, then require a physical directory
// immediately under its DCIM folder; neither component may redirect the tool.
const ENTER_CAMERA_DIR = [
  `cd -P /storage/emulated/0 || exit ${NO_CAMERA_DIR}`,
  "storage=$PWD",
  `cd -P ./${CAMERA_DIR} && [ "$PWD" = "$storage/${CAMERA_DIR}" ] || exit ${NO_CAMERA_DIR}`,
].join("\n")

function isPhotoName(name: unknown): name is string {
  return typeof name === "string" && name.length <= MAX_NAME_LENGTH && PHOTO_NAME.test(name)
}

function resolveSerial(ctx: ToolContext, target: Extract<HomeTarget, { kind: "workspace" }>): string {
  if (!target.photoDeviceId) {
    throw new HomeToolError("unavailable", "This workspace has no Android photo source configured.")
  }
  const device = ctx.devices.adbDevices().find(({ id }) => id === target.photoDeviceId)
  const serial = device?.serial
  if (!serial || serial.length > 256 || serial.startsWith("-") || /[\s\u0000-\u001f\u007f]/.test(serial)) {
    throw new HomeToolError("unavailable", "The workspace's Android photo source is not paired.")
  }
  return serial
}

async function cameraCommand(
  ctx: ToolContext,
  serial: string,
  command: string,
  maxBytes: number
): Promise<Buffer> {
  const execBytes = (ctx as ToolContext & { execBytes?: typeof execFileBytes }).execBytes
    ?? execFileBytes
  let result: Awaited<ReturnType<typeof execFileBytes>>
  try {
    // Shell protocol with no PTY preserves binary stdout and remote exit status.
    result = await execBytes.call(ctx, "adb", [
      "-s", serial, "shell", "-T", `${ENTER_CAMERA_DIR}\n${command}`,
    ], { timeoutMs: ADB_TIMEOUT_MS, maxBytes })
  } catch {
    throw new HomeToolError("unavailable", "The Android photo operation could not be started.")
  }
  if (result.timedOut) throw new HomeToolError("timeout", "The Android photo operation timed out.")
  switch (result.code) {
    case 0:
      return result.stdout
    case NO_CAMERA_DIR:
      throw new HomeToolError("unavailable", "The Android camera folder is not available.")
    case NO_PHOTO:
      throw new HomeToolError("unavailable", "The selected camera photo is not available.")
    case PHOTO_TOO_LARGE:
      throw new HomeToolError("too_large", "The selected camera photo exceeds 7 MiB.")
    case 127:
      throw new HomeToolError("unavailable", "ADB or the required Android file utility is not available.")
    default:
      if (/device[^\n]*(?:offline|unauthorized|not found)|no devices/i.test(result.stderr)) {
        throw new HomeToolError("offline", "The paired Android device is not connected.")
      }
      throw new HomeToolError("unavailable", "The Android photo operation failed.")
  }
}

function browsePhotos(bytes: Buffer, limit: number) {
  const clipped = bytes.length > MAX_LIST_BYTES
  const listing = bytes.subarray(0, MAX_LIST_BYTES).toString("latin1")
  const end = listing.lastIndexOf("\0")
  if (!clipped && listing.length > 0 && end !== listing.length - 1) {
    throw new HomeToolError("unavailable", "The Android camera listing could not be read.")
  }
  const names = listing.slice(0, end + 1).split("\0")
    .filter((entry) => entry.startsWith("./"))
    .map((entry) => entry.slice(2))
    .filter(isPhotoName)
  return { names: names.slice(0, limit), truncated: clipped || names.length > limit }
}

async function readPhoto(ctx: ToolContext, serial: string, name: string): Promise<Buffer> {
  // The allowlisted basename is the only input in this fixed script. Verify
  // the opened descriptor's path and size before emitting any of its bytes,
  // then bound the read even if the photo grows while it is being copied.
  const command = [
    `name='${name}'`,
    'photo="./$name"',
    `[ ! -L "$photo" ] && [ -f "$photo" ] || exit ${NO_PHOTO}`,
    `exec 3< "$photo" || exit ${NO_PHOTO}`,
    'fd="/proc/$$/fd/3"',
    `[ -f "$fd" ] && [ "$(readlink "$fd")" = "$PWD/$name" ] || exit ${NO_PHOTO}`,
    `size=$(stat -L -c %s "$fd") || exit ${NO_PHOTO}`,
    `case "$size" in ''|*[!0-9]*) exit ${NO_PHOTO};; esac`,
    `[ "$size" -le ${MAX_PHOTO_BYTES} ] || exit ${PHOTO_TOO_LARGE}`,
    `printf '%s\\000' "$size"`,
    `head -c ${MAX_PHOTO_BYTES + 1} <&3`,
  ].join("\n")
  const bytes = await cameraCommand(ctx, serial, command, MAX_PHOTO_BYTES + 16)
  const separator = bytes.indexOf(0)
  const size = separator >= 1 && separator <= 7
    ? bytes.subarray(0, separator).toString("latin1")
    : ""
  const photo = bytes.subarray(separator + 1)
  if (photo.length > MAX_PHOTO_BYTES) {
    throw new HomeToolError("too_large", "The selected camera photo exceeds 7 MiB.")
  }
  if (!/^[1-9][0-9]*$/.test(size) || Number(size) !== photo.length) {
    throw new HomeToolError("unavailable", "The selected camera photo was empty or changed during transfer.")
  }
  const signature = name.toLowerCase().endsWith(".png") ? "89504e470d0a1a0a" : "ffd8ff"
  if (!photo.subarray(0, signature.length / 2).equals(Buffer.from(signature, "hex"))) {
    throw new HomeToolError("unsupported", "The selected file is not a matching JPEG or PNG photo.")
  }
  return photo
}

export const tool: ToolDefinition = {
  name: "android_import_photos",
  title: "Import photos from the phone",
  description:
    "Browse JPEG and PNG names in DCIM/Camera on the paired Android device configured for this workspace. " +
    "To copy photos, use action import with up to six explicit names (7 MiB per file). " +
    "Returns an artifact for each successful copy in the same workspace and an error for each failed file. " +
    "Phone originals are kept.",
  effect: "write",
  tags: ["android", "workspace"],
  inputSchema: schema(
    {
      targetId: stringProperty("Workspace target granted for android_import_photos.", { minLength: 1, maxLength: 200 }),
      action: stringProperty("Browse names or import explicitly selected photos.", { enum: ["browse", "import"] }),
      limit: numberProperty("Browse only: maximum names to return (default 50).", {
        type: "integer", minimum: 1, maximum: MAX_BROWSE,
      }),
      names: {
        type: "array",
        description: "Import only: exact JPEG or PNG basenames, without paths.",
        minItems: 1,
        maxItems: MAX_IMPORT,
        uniqueItems: true,
        items: { type: "string", maxLength: MAX_NAME_LENGTH, pattern: PHOTO_NAME.source },
      },
    },
    ["targetId", "action"]
  ),
  async run(ctx, input) {
    const targetId = str(input, "targetId", { min: 1, max: 200 })
    const action = input.action
    if (action !== "browse" && action !== "import") {
      throw new ToolInputError("action must be browse or import.")
    }
    const allowed = ["targetId", "action", action === "browse" ? "limit" : "names"]
    if (Object.keys(input).some((key) => !allowed.includes(key))) {
      throw new ToolInputError("These fields are not allowed for this action.")
    }
    const home = requireHome(ctx.home)
    const target = requireTarget(home, targetId, "workspace")

    if (action === "browse") {
      const limit = "limit" in input ? input.limit : 50
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_BROWSE) {
        throw new ToolInputError(`limit must be a whole number between 1 and ${MAX_BROWSE}.`)
      }
      const serial = resolveSerial(ctx, target)
      const listing = await cameraCommand(ctx, serial, "find . -mindepth 1 -maxdepth 1 -type f -print0", MAX_LIST_BYTES + 1)
      return { targetId, ...browsePhotos(listing, limit) }
    }

    const names = input.names
    if (!Array.isArray(names) || names.length < 1 || names.length > MAX_IMPORT ||
        !Array.from(names).every(isPhotoName) || new Set(names).size !== names.length) {
      throw new ToolInputError(`names must contain 1 to ${MAX_IMPORT} distinct JPEG or PNG basenames.`)
    }
    const workspace = home.workspace
    if (!workspace) throw new HomeToolError("unavailable", "This workspace is not available.")
    const serial = resolveSerial(ctx, target)
    const imported: WorkspaceArtifact[] = []
    const errors: Array<{ name: string; code: HomeErrorCode; message: string }> = []
    for (const name of names as string[]) {
      try {
        const photo = await readPhoto(ctx, serial, name)
        imported.push(await workspace.publish(targetId, name, photo))
      } catch (error) {
        const failure = error instanceof HomeToolError ? error
          : new HomeToolError("unavailable", "The selected camera photo could not be saved.")
        errors.push({ name, code: failure.code, message: failure.message })
      }
    }
    return { targetId, imported, errors }
  },
}
