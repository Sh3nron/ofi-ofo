import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { ToolContext, ToolDefinition } from "../types.ts"
import { assertObject, num, numberProperty, schema, str, stringProperty, ToolInputError } from "../tools/validate.ts"
import { HOME_IMAGE_MAX_BYTES, HomeToolError, homeImage, requireHome, requireTarget } from "./contract.ts"
import { detectVideoContainer, type DetectedVideoContainer } from "./local-video-clip.ts"
import { WORKSPACE_MAX_OPEN_BYTES } from "./workspace.ts"

const MAX_FRAMES = 12
const DEFAULT_FRAMES = 6
const CELL_WIDTH = 320
const CELL_HEIGHT = 180
const GAP = 4
const BACKGROUND = "0x171717"
const MAX_JPEG_BYTES = 2 * 1024 * 1024
const MAX_DECODE_PIXELS = 9_000_000
const MAX_SINGLE_ALLOCATION = 128 * 1024 * 1024
const PROBE_TIMEOUT_MS = 5_000
const RENDER_TIMEOUT_MS = 45_000
const CAPTURE_BYTES = 16 * 1024

const DEMUXERS: Record<DetectedVideoContainer, string> = {
  mp4: "mov",
  mov: "mov",
  m4v: "mov",
  "3gp": "mov",
  mkv: "matroska",
  webm: "matroska",
  avi: "avi",
  "mpeg-ts": "mpegts",
  mpeg: "mpeg",
  flv: "flv",
  asf: "asf",
  ogg: "ogg",
}

function parseInput(input: Record<string, unknown>) {
  try {
    assertObject(input)
    if (Object.keys(input).some((key) => !["targetId", "file", "frameCount"].includes(key))) {
      throw new ToolInputError("Only targetId, file, and frameCount are accepted.")
    }
    const targetId = str(input, "targetId", { min: 1, max: 200 })
    const file = str(input, "file", { min: 1, max: 1024 })
    if (
      /^[a-z][a-z0-9+.-]*:/i.test(file) ||
      /[\\\u0000-\u001f\u007f-\u009f]/.test(file) ||
      file.split("/").some((segment) => !segment || segment === "." || segment === "..")
    ) {
      throw new ToolInputError("file must be a workspace-relative path or shared artifact reference.")
    }
    if ("frameCount" in input && typeof input.frameCount !== "number") {
      throw new ToolInputError("frameCount must be a whole number.")
    }
    const frameCount = num(input, "frameCount", { integer: true, min: 1, max: MAX_FRAMES, fallback: DEFAULT_FRAMES })
    return { targetId, file, frameCount }
  } catch (error) {
    if (error instanceof ToolInputError) throw new HomeToolError("invalid", error.message)
    throw error
  }
}

function inputOptions(container: DetectedVideoContainer): string[] {
  const demuxer = DEMUXERS[container]
  const options = [
    "-protocol_whitelist", "file,pipe",
    "-format_whitelist", demuxer,
    "-f", demuxer,
    "-probesize", "5000000",
    "-analyzeduration", "5000000",
  ]
  // QuickTime aliases/data references must not open another local file either.
  if (demuxer === "mov") options.push("-enable_drefs", "0", "-use_absolute_path", "0")
  return options
}

function positiveDuration(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d+(?:\.\d+)?$/.test(value)) return null
  const seconds = Number(value)
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null
}

async function probeDuration(
  exec: ToolContext["exec"], options: string[], inputPath: string
): Promise<number | null> {
  try {
    const result = await exec("ffprobe", [
      "-v", "error",
      "-max_alloc", String(MAX_SINGLE_ALLOCATION),
      ...options,
      "-threads", "2", "-max_pixels", String(MAX_DECODE_PIXELS),
      "-select_streams", "V:0",
      "-show_entries", "stream=duration:format=duration",
      "-of", "json",
      inputPath,
    ], { timeoutMs: PROBE_TIMEOUT_MS, maxBytes: CAPTURE_BYTES })
    if (result.timedOut || result.code !== 0) return null
    const data = JSON.parse(result.stdout)
    const stream = data?.streams?.[0]
    return stream
      ? positiveDuration(stream.duration) ?? positiveDuration(data.format?.duration)
      : null
  } catch {
    // ffprobe is optional; actual rendered timestamps are obtained separately.
    return null
  }
}

function renderFilters(frameCount: number, columns: number, rows: number, duration: number | null): string {
  const interval = (duration === null ? 1 : Math.max(0.001, duration / frameCount)).toFixed(6)
  return [
    "setpts=PTS-STARTPTS",
    `select='if(isnan(prev_selected_t),1,gt(floor(t/${interval}),floor(prev_selected_t/${interval})))'`,
    `trim=end_frame=${frameCount}`,
    `scale=w='max(2,trunc(min(${CELL_WIDTH},${CELL_HEIGHT}*dar)/2)*2)':` +
      `h='max(2,trunc(min(${CELL_HEIGHT},${CELL_WIDTH}/dar)/2)*2)'`,
    `pad=${CELL_WIDTH}:${CELL_HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=${BACKGROUND}`,
    "setsar=1",
    "metadata=mode=add:key=ofi_sheet:value=1",
    // Only frame metadata emitted by the filter goes to stdout, independent
    // of source tags and FFmpeg's human-readable diagnostics on stderr.
    "metadata=mode=print:key=ofi_sheet:file='pipe\\:1':direct=1",
    `tile=${columns}x${rows}:nb_frames=${frameCount}:padding=${GAP}:margin=${GAP}:color=${BACKGROUND}`,
  ].join(",")
}

function renderedTimestamps(stdout: string, limit: number): Array<number | null> {
  const timestamps: Array<number | null> = []
  for (const match of stdout.matchAll(/^frame:\s*(\d+)\s+pts:\S+\s+pts_time:(\S+)[ \t]*$/gm)) {
    if (Number(match[1]) !== timestamps.length || timestamps.length >= limit) {
      throw new HomeToolError("unavailable", "ffmpeg returned inconsistent contact sheet frame metadata.")
    }
    const seconds = Number(match[2])
    timestamps.push(Number.isFinite(seconds) && seconds >= 0 ? seconds : null)
  }
  return timestamps
}

export const tool: ToolDefinition = {
  name: "local_video_contact_sheet",
  title: "Create a local video contact sheet",
  description:
    "Sample the first video stream of a workspace video into a JPEG contact sheet and publish it " +
    "to the same workspace. Pass targetId, file (workspace-relative path or shared artifact reference), " +
    "and optionally frameCount (1–12, default 6). Returns the artifact, grid dimensions and actual " +
    "frame timestamps. Runs locally with a fixed ffmpeg pipeline; URLs and playlists are not accepted.",
  effect: "write",
  tags: ["workspace"],
  inputSchema: schema({
    targetId: stringProperty("A workspace target granted for this tool.", { minLength: 1, maxLength: 200 }),
    file: stringProperty("A workspace-relative video path or shared artifact reference.", { minLength: 1, maxLength: 1024 }),
    frameCount: numberProperty("Maximum number of frames to sample; default 6.", {
      type: "integer", minimum: 1, maximum: MAX_FRAMES, default: DEFAULT_FRAMES,
    }),
  }, ["targetId", "file"]),

  async run(ctx: ToolContext, input: Record<string, unknown>) {
    const parsed = parseInput(input)
    const home = requireHome(ctx.home)
    const target = requireTarget(home, parsed.targetId, "workspace")
    const workspace = home.workspace
    if (!workspace || typeof ctx.exec !== "function") {
      throw new HomeToolError("unavailable", "Workspace access or local command transport is not configured.")
    }

    let bytes: Buffer
    try {
      const opened = await workspace.open(target.id, parsed.file, WORKSPACE_MAX_OPEN_BYTES)
      bytes = opened.bytes
    } catch (error) {
      if (error instanceof HomeToolError) throw error
      throw new HomeToolError("unavailable", "The workspace video could not be read.")
    }
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
      throw new HomeToolError("invalid", "The workspace video is empty or unreadable.")
    }
    if (bytes.length > WORKSPACE_MAX_OPEN_BYTES) {
      throw new HomeToolError("too_large", "The workspace video exceeds the 16 MiB input limit.")
    }
    const container = detectVideoContainer(bytes)
    if (!container) {
      throw new HomeToolError("unsupported", "The source is not a recognized video container. Playlists are not supported.")
    }

    let tempDir: string | undefined
    try {
      tempDir = await mkdtemp(path.join(os.tmpdir(), "ofi-video-sheet-"))
      const inputPath = path.join(tempDir, "input.bin")
      const outputPath = path.join(tempDir, "sheet.jpg")
      await writeFile(inputPath, bytes, { flag: "wx", mode: 0o600 })
      const options = inputOptions(container)
      const durationSeconds = await probeDuration(ctx.exec, options, inputPath)
      const columns = Math.min(3, parsed.frameCount)
      const rows = Math.ceil(parsed.frameCount / columns)
      const filters = renderFilters(parsed.frameCount, columns, rows, durationSeconds)
      const result = await ctx.exec("ffmpeg", [
        "-hide_banner", "-nostdin", "-loglevel", "error",
        "-max_alloc", String(MAX_SINGLE_ALLOCATION), "-filter_threads", "1",
        ...options,
        "-threads", "2", "-max_pixels", String(MAX_DECODE_PIXELS), "-reinit_filter", "0",
        "-i", inputPath,
        "-map", "0:V:0", "-an", "-sn", "-dn", "-map_metadata", "-1",
        "-vf", filters,
        "-frames:v", "1", "-c:v", "mjpeg", "-threads", "1", "-q:v", "4",
        "-fs", String(MAX_JPEG_BYTES), "-f", "image2", "-update", "1", outputPath,
      ], { timeoutMs: RENDER_TIMEOUT_MS, maxBytes: CAPTURE_BYTES })
      if (result.timedOut) {
        throw new HomeToolError("timeout", "ffmpeg did not finish the contact sheet within 45 seconds.")
      }
      if (result.code === 127) {
        throw new HomeToolError("unavailable", "ffmpeg is not available on the gateway PATH.")
      }
      if (result.code !== 0) {
        throw new HomeToolError("invalid", "ffmpeg could not render the contact sheet. Check that the source has a supported, decodable video stream.")
      }
      const output = await stat(outputPath).catch(() => null)
      if (output && output.size > MAX_JPEG_BYTES) {
        throw new HomeToolError("too_large", "The contact sheet exceeds the 2 MiB JPEG limit.")
      }
      const timestampsSeconds = renderedTimestamps(result.stdout, parsed.frameCount)
      if (!output?.isFile() || !timestampsSeconds.length) {
        throw new HomeToolError("invalid", "The source produced no contact sheet video frames.")
      }
      const jpeg = await readFile(outputPath)
      if (jpeg.length > MAX_JPEG_BYTES) {
        throw new HomeToolError("too_large", "The contact sheet exceeds the 2 MiB JPEG limit.")
      }
      if (
        !jpeg.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ||
        !jpeg.subarray(-2).equals(Buffer.from([0xff, 0xd9]))
      ) {
        throw new HomeToolError("unavailable", "ffmpeg did not return a complete JPEG contact sheet.")
      }

      const name = `video-contact-sheet-${randomUUID()}.jpg`
      const artifact = await workspace.publish(target.id, name, jpeg)
      if (!artifact?.artifactId) {
        throw new HomeToolError("unavailable", "The workspace did not return a contact sheet artifact identifier.")
      }
      return {
        status: "published",
        targetId: target.id,
        artifactId: artifact.artifactId,
        artifact: { artifactId: artifact.artifactId, name: artifact.name, size: artifact.size },
        sourceContainer: container,
        durationSeconds,
        sheet: {
          mimeType: "image/jpeg",
          columns,
          rows,
          width: columns * CELL_WIDTH + (columns + 1) * GAP,
          height: rows * CELL_HEIGHT + (rows + 1) * GAP,
          frameCount: timestampsSeconds.length,
          timestampsSeconds,
        },
        ...(jpeg.length <= HOME_IMAGE_MAX_BYTES ? { preview: homeImage(jpeg, ctx.now()) } : {}),
      }
    } catch (error) {
      if (error instanceof HomeToolError) throw error
      throw new HomeToolError("unavailable", "The contact sheet could not be staged, rendered, or published.")
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
  },
}
