import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { ExecResult, ToolContext, ToolDefinition } from "../types.ts"
import {
  ToolInputError,
  bool,
  booleanProperty,
  num,
  numberProperty,
  schema,
  str,
  stringProperty,
} from "../tools/validate.ts"
import {
  HomeToolError,
  requireHome,
  requireTarget,
  type WorkspaceArtifact,
} from "./contract.ts"

/**
 * Bounds for one `local_transcribe_recording` call. The gateway kills tool
 * calls at 120s, so the whole job — recording open, ffmpeg, whisper-cli,
 * JSON read and optional publish — works to a 110s deadline with a reserve
 * kept back for the final steps, keeping the cumulative wall time under
 * 120s by construction.
 */
export const TRANSCRIBE_SEGMENT_SECONDS = 60
export const TRANSCRIBE_DEADLINE_MS = 110_000
export const TRANSCRIBE_RESERVE_MS = 5_000
export const TRANSCRIBE_FFMPEG_TIMEOUT_MS = 30_000
/** The complete recording must fit in memory under this size (64 MiB). */
export const TRANSCRIBE_MAX_RECORDING_BYTES = 64 * 1024 * 1024
/** 60s of 16 kHz mono 16-bit WAV is ~1.9 MB; allow generous headroom. */
export const TRANSCRIBE_MAX_NORMALIZED_BYTES = 4 * 1024 * 1024
export const TRANSCRIBE_MAX_WHISPER_JSON_BYTES = 512 * 1024
export const TRANSCRIBE_MAX_SEGMENTS = 120
export const TRANSCRIBE_MAX_SEGMENT_TEXT_CHARS = 16_384
/** Start offsets are capped at seven days into a recording. */
export const TRANSCRIBE_MAX_START_SECONDS = 604_800
/**
 * The serialized inline result must stay strictly under the gateway's
 * 256 KiB result limit even when segment text is full of characters JSON
 * escapes expansively (control characters, quotes, lone surrogates) and is
 * repeated in both `transcript` and `segments`. Fuller text is kept in the
 * optional published artifact instead.
 */
export const TRANSCRIBE_MAX_SERIALIZED_BYTES = 256 * 1024 - 1
export const WHISPER_MODEL_ENV = "OFIOFO_WHISPER_MODEL"

const MAX_TARGET_ID_LENGTH = 200
const MAX_FILE_LENGTH = 512
const MAX_MODEL_PATH_LENGTH = 1_024
const EXEC_OUTPUT_MAX_BYTES = 64 * 1024
const SEGMENT_MS = TRANSCRIBE_SEGMENT_SECONDS * 1_000

/** Format an integer millisecond count as ffmpeg/warning seconds text. */
function formatSeconds(ms: number): string {
  const whole = Math.floor(ms / 1_000)
  const fraction = ms % 1_000
  if (fraction === 0) return String(whole)
  const digits = String(fraction).padStart(3, "0").replace(/0+$/, "")
  return `${whole}.${digits}`
}

/**
 * Honest coverage warning for the requested window. With startSeconds 0
 * only later audio is missing; with a later start, audio on both sides of
 * the window is missing. Either way the result never claims completeness.
 */
function windowWarning(startMs: number): string {
  if (startMs === 0) {
    return (
      "Only the first 60 seconds of the recording were transcribed; the recording " +
      "may continue beyond that segment, so this transcript is partial."
    )
  }
  return (
    `Only the 60-second window from ${formatSeconds(startMs)} to ` +
    `${formatSeconds(startMs + SEGMENT_MS)} seconds into the recording was ` +
    "transcribed; audio before and after that window was not transcribed, so " +
    "this transcript is partial."
  )
}

const FFMPEG_UNAVAILABLE_WARNING =
  "Local transcription is unavailable because ffmpeg is not installed on the " +
  "gateway. Install ffmpeg on the gateway host to enable transcription."

const WHISPER_BINARY_UNAVAILABLE_WARNING =
  "Local transcription is unavailable because whisper-cli (from whisper.cpp) " +
  "is not installed on the gateway. Install whisper.cpp so the whisper-cli " +
  "binary is available on the gateway host; the gateway will not download it."

const WHISPER_MODEL_UNAVAILABLE_WARNING =
  "Local transcription is unavailable because no whisper.cpp model is " +
  "configured. An administrator must set the OFIOFO_WHISPER_MODEL environment " +
  "variable on the gateway to the path of a locally installed ggml model " +
  "file (for example a ggml-base.bin downloaded and placed there by hand); " +
  "the gateway will not download a model."

const WHISPER_MODEL_LOAD_WARNING =
  "Local transcription is unavailable because whisper-cli could not load the " +
  "configured model. Check that OFIOFO_WHISPER_MODEL points to a readable " +
  "local ggml model file on the gateway host."

interface TranscriptSegment {
  startSeconds: number
  endSeconds: number
  text: string
}

interface TranscribeResult {
  targetId: string
  file: string
  status: "ok" | "unavailable"
  /** Always true: at most one 60-second window is ever transcribed. */
  partial: true
  complete: false
  /** Requested window start offset into the recording, in seconds. */
  startSeconds: number
  /** Requested window end (start + 60); may lie beyond the recording. */
  endSeconds: number
  segmentSeconds: number
  transcript: string
  segments: TranscriptSegment[]
  warnings: string[]
  artifact: WorkspaceArtifact | null
}

function unavailable(
  targetId: string,
  file: string,
  startMs: number,
  warnings: string[]
): TranscribeResult {
  return {
    targetId,
    file,
    status: "unavailable",
    partial: true,
    complete: false,
    startSeconds: startMs / 1_000,
    endSeconds: (startMs + SEGMENT_MS) / 1_000,
    segmentSeconds: TRANSCRIBE_SEGMENT_SECONDS,
    transcript: "",
    segments: [],
    warnings: [windowWarning(startMs), ...warnings],
    artifact: null,
  }
}

/**
 * Read the administrator-configured whisper.cpp model path. Only the gateway
 * host environment is trusted: callers can never supply a model path, a
 * binary name or extra arguments, so this tool cannot be aimed at arbitrary
 * local files or commands. Returns null when unset or unusable as a path.
 */
function readWhisperModel(): string | null {
  const raw = process.env[WHISPER_MODEL_ENV]
  if (typeof raw !== "string") return null
  const model = raw.trim()
  if (!model || model.length > MAX_MODEL_PATH_LENGTH) return null
  if (model.startsWith("-")) return null
  if (/[\u0000-\u001f\u007f]/.test(model)) return null
  return model
}

function asciiAt(bytes: Buffer, offset: number, text: string): boolean {
  if (bytes.byteLength < offset + text.length) return false
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false
  }
  return true
}

function bytesAt(bytes: Buffer, offset: number, magic: readonly number[]): boolean {
  if (bytes.byteLength < offset + magic.length) return false
  return magic.every((byte, index) => bytes[offset + index] === byte)
}

/**
 * ISO-BMFF (mp4/m4a/mov/3gp…): walk a few top-level boxes near the front of
 * the file (size + type pairs) looking for ftyp/styp/moov/mdat. Free/skip
 * boxes are stepped over; anything else is not recognised as BMFF here.
 */
function isBmff(bytes: Buffer): boolean {
  const limit = Math.min(bytes.byteLength, 64 * 1024)
  let offset = 0
  for (let box = 0; box < 16; box += 1) {
    if (offset + 8 > limit) break
    const type = bytes.subarray(offset + 4, offset + 8).toString("latin1")
    if (type === "ftyp" || type === "styp" || type === "moov" || type === "mdat") {
      return true
    }
    if (type !== "free" && type !== "skip" && type !== "wide" && type !== "pnot") {
      break
    }
    const size = bytes.readUInt32BE(offset)
    if (size < 8 || size === 0xffffffff) break
    offset += size
  }
  return false
}

/**
 * Recognise a recording container/codec from its leading bytes and return
 * the single ffmpeg demuxer name allowed for it, or null. Playlists and
 * manifests (m3u/m3u8, DASH MPD XML, ffconcat scripts, …) deliberately have
 * no signature here: they are instructions to fetch or reference other
 * files, not recordings, and are rejected before ffmpeg ever runs.
 */
function detectRecordingDemuxers(bytes: Buffer): string | null {
  if (
    asciiAt(bytes, 0, "RIFF") || asciiAt(bytes, 0, "RIFX") || asciiAt(bytes, 0, "RF64")
  ) {
    if (asciiAt(bytes, 8, "WAVE")) return "wav"
    if (asciiAt(bytes, 8, "AVI ")) return "avi"
    return null
  }
  if (asciiAt(bytes, 0, "FORM") && (asciiAt(bytes, 8, "AIFF") || asciiAt(bytes, 8, "AIFC"))) {
    return "aiff"
  }
  if (asciiAt(bytes, 0, "fLaC")) return "flac"
  if (asciiAt(bytes, 0, "OggS")) return "ogg"
  if (asciiAt(bytes, 0, "ID3")) return "mp3"
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && ((bytes[1] as number) & 0xe0) === 0xe0) {
    const second = bytes[1] as number
    const layerBits = (second >> 1) & 0x3
    // ADTS AAC: 12-bit sync, layer bits 00. MPEG audio: non-reserved
    // version bits (01 is reserved) and non-zero layer bits.
    if (layerBits === 0 && (second & 0xf0) === 0xf0) return "aac"
    const versionBits = (second >> 3) & 0x3
    if (versionBits !== 0x1 && layerBits !== 0) return "mp3"
    return null
  }
  if (bytesAt(bytes, 0, [0x1a, 0x45, 0xdf, 0xa3])) return "matroska"
  if (
    bytesAt(bytes, 0, [
      0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11,
      0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62, 0xce, 0x6c,
    ])
  ) {
    return "asf"
  }
  if (asciiAt(bytes, 0, ".RMF")) return "rm"
  if (asciiAt(bytes, 0, "#!AMR-WB") || asciiAt(bytes, 0, "#!AMR")) return "amr"
  if (asciiAt(bytes, 0, ".snd")) return "au"
  if (asciiAt(bytes, 0, "caff")) return "caf"
  if (bytesAt(bytes, 0, [0x00, 0x00, 0x01, 0xba])) return "mpeg"
  for (const packetSize of [188, 192]) {
    if (
      bytes.byteLength >= packetSize * 2 &&
      bytes[0] === 0x47 &&
      bytes[packetSize] === 0x47 &&
      (bytes.byteLength < packetSize * 3 || bytes[packetSize * 2] === 0x47)
    ) {
      return "mpegts"
    }
  }
  if (isBmff(bytes)) return "mov"
  return null
}

/**
 * Fixed ffmpeg argv: protocols are restricted to file/pipe and the demuxer
 * to the single recording format recognised from the file's signature (so
 * playlists, manifests, concat scripts and network references can never be
 * followed), then the seekable private input copy is decoded, the
 * requested 60-second window taken with accurate output seeking, video
 * dropped, and mono 16 kHz 16-bit WAV written for whisper.cpp. Nothing
 * caller-controlled reaches this list; the only variable parts are the
 * generated private temp paths, the detected demuxer, and the validated
 * numeric start offset.
 */
function ffmpegArgs(
  inputPath: string,
  wavPath: string,
  demuxers: string,
  startMs: number
): string[] {
  return [
    "-protocol_whitelist", "file,pipe",
    "-format_whitelist", demuxers,
    "-nostdin",
    "-v", "error",
    "-threads", "1",
    "-i", inputPath,
    ...(startMs > 0 ? ["-ss", formatSeconds(startMs)] : []),
    "-t", String(TRANSCRIBE_SEGMENT_SECONDS),
    "-vn",
    "-ac", "1",
    "-ar", "16000",
    "-c:a", "pcm_s16le",
    "-f", "wav",
    "-y", wavPath,
  ]
}

/**
 * Fixed whisper-cli argv: local model from the administrator environment,
 * JSON segment output to the generated private prefix, no console prints.
 * The recording audio never leaves the gateway: no download, no cloud
 * transcription endpoint, no fetch of any kind.
 */
function whisperArgs(modelPath: string, wavPath: string, outPrefix: string): string[] {
  return [
    "-m", modelPath,
    "-f", wavPath,
    "-oj",
    "-of", outPrefix,
    "-np",
  ]
}

/** Missing-binary detection used only as a signal; stderr is never echoed. */
function isMissingBinary(result: ExecResult): boolean {
  if (result.code === 127) return true
  return /ENOENT|no such file|not found/i.test(result.stderr)
}

function isMissingBinaryError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /ENOENT|no such file|not found/i.test(error.message)
  )
}

/** Model-load failures are reported generically; stderr may name local paths. */
function isModelLoadFailure(stderr: string): boolean {
  return /failed to load model|load[^.]*model[^.]*fail|model[^.]*not found|no such file[^.]*model|unable to (load|open)[^.]*model|cannot open[^.]*model/i.test(
    stderr
  )
}

/**
 * Parse a whisper.cpp JSON timestamp ("HH:MM:SS,mmm", also accepting a
 * shorter "MM:SS,mmm" and a dot separator) into milliseconds, or null.
 */
function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== "string") return null
  const match = /^(?:(\d+):)?([0-5]?\d):([0-5]\d)(?:[.,](\d{1,3}))?$/.exec(
    value.trim()
  )
  if (!match) return null
  const hours = match[1] === undefined ? 0 : Number(match[1])
  const minutes = Number(match[2])
  const seconds = Number(match[3])
  const millis = match[4] === undefined ? 0 : Number(match[4].padEnd(3, "0"))
  const total = ((hours * 60 + minutes) * 60 + seconds) * 1_000 + millis
  return Number.isFinite(total) ? total : null
}

interface ParsedTranscription {
  segments: TranscriptSegment[]
  skipped: number
  truncated: boolean
}

/**
 * Validate whisper.cpp's JSON `transcription` array into bounded segments.
 * Timestamps come from the millisecond `offsets` when usable, otherwise
 * from the `timestamps.from`/`to` strings; a segment with neither, with an
 * inverted or out-of-window range, or with no text is skipped rather than
 * given invented timestamps. Ends are clamped to the transcribed window
 * and all timestamps are offset onto the recording's original timeline.
 */
function parseTranscription(value: unknown, offsetMs: number): ParsedTranscription {
  if (!Array.isArray(value)) {
    throw new HomeToolError(
      "unavailable",
      "whisper-cli returned an unreadable transcription."
    )
  }
  const segments: TranscriptSegment[] = []
  let skipped = 0
  let truncated = false
  let lastStartMs = -1

  for (const entry of value) {
    if (segments.length >= TRANSCRIBE_MAX_SEGMENTS) {
      truncated = true
      break
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      skipped += 1
      continue
    }
    const record = entry as Record<string, unknown>
    const textValue = record.text
    if (typeof textValue !== "string") {
      skipped += 1
      continue
    }
    let text = textValue.replace(/\s+/g, " ").trim()
    if (!text) {
      skipped += 1
      continue
    }

    let fromMs: number | null = null
    let toMs: number | null = null
    const offsets = record.offsets
    if (offsets && typeof offsets === "object" && !Array.isArray(offsets)) {
      const offsetRecord = offsets as Record<string, unknown>
      if (
        typeof offsetRecord.from === "number" &&
        Number.isFinite(offsetRecord.from) &&
        typeof offsetRecord.to === "number" &&
        Number.isFinite(offsetRecord.to)
      ) {
        fromMs = Math.round(offsetRecord.from)
        toMs = Math.round(offsetRecord.to)
      }
    }
    if (fromMs === null || toMs === null) {
      const timestamps = record.timestamps
      if (
        timestamps &&
        typeof timestamps === "object" &&
        !Array.isArray(timestamps)
      ) {
        const timestampRecord = timestamps as Record<string, unknown>
        fromMs = parseTimestampMs(timestampRecord.from)
        toMs = parseTimestampMs(timestampRecord.to)
      }
    }
    if (
      fromMs === null ||
      toMs === null ||
      fromMs < 0 ||
      toMs <= fromMs ||
      fromMs >= SEGMENT_MS ||
      fromMs < lastStartMs
    ) {
      skipped += 1
      continue
    }
    const startMs = fromMs
    const endMs = Math.min(toMs, SEGMENT_MS)
    if (endMs <= startMs) {
      skipped += 1
      continue
    }

    if (text.length > TRANSCRIBE_MAX_SEGMENT_TEXT_CHARS) {
      text = text.slice(0, TRANSCRIBE_MAX_SEGMENT_TEXT_CHARS)
      truncated = true
    }
    segments.push({
      startSeconds: (offsetMs + startMs) / 1_000,
      endSeconds: (offsetMs + endMs) / 1_000,
      text,
    })
    lastStartMs = startMs
  }

  return { segments, skipped, truncated }
}

/** Derive a safe artifact filename from the opened recording's name. */
function transcriptArtifactName(openedName: string): string {
  const base = path.basename(openedName)
  const dot = base.lastIndexOf(".")
  const stemRaw = dot > 0 ? base.slice(0, dot) : base
  const stem = stemRaw
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/[\u0000-\u001f\u007f]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
  const safeStem = stem && stem !== "." && stem !== ".." ? stem : "recording"
  return `${safeStem}.transcript.txt`
}

export const tool: ToolDefinition = {
  name: "local_transcribe_recording",
  title: "Transcribe a recording locally",
  description:
    "Transcribe one 60-second window of one recording already selected in the " +
    "caller's workspace (pass targetId of a workspace target and the workspace " +
    "file, either a relative file name or an artifact:<UUID> selector; no other " +
    "paths, commands, model or language options are accepted). Pass startSeconds " +
    "(default 0) to choose the window start — for example 0, 60, 120, … to " +
    "transcribe a long interview in chunks; returned segment timestamps are " +
    "offset onto the recording's original timeline. The recording bytes are " +
    "opened through the scoped workspace, must carry a recognised recording " +
    "signature, and are copied to a private generated temporary file and " +
    "processed entirely on this gateway: local ffmpeg, restricted to the " +
    "file/pipe protocols and the single demuxer matching the signature (so " +
    "playlists, manifests and concat references are never followed), " +
    "normalizes the window to mono 16 kHz WAV, then the local whisper-cli " +
    "binary transcribes it using the administrator-configured whisper.cpp " +
    "model from the OFIOFO_WHISPER_MODEL environment variable. Nothing is " +
    "downloaded and no cloud transcription service is contacted. The result " +
    "is honest about scope: partial is always true and complete is always " +
    "false, because only the requested 60-second window is transcribed and " +
    "audio outside it is missing. The serialized result is bounded under " +
    "256 KiB; any fuller transcript is kept in the optional published " +
    "artifact. On success it returns transcript text plus timestamped " +
    "segments; if ffmpeg, whisper-cli or the configured model is unavailable " +
    "it returns status \"unavailable\" with an explanation instead of a " +
    "fabricated transcript. Total wall time is bounded below 120 seconds. " +
    "Pass publishArtifact: true to also publish the full transcript text as a " +
    "workspace artifact (a .transcript.txt file) when transcription succeeds.",
  effect: "read",
  tags: ["home", "workspace", "transcribe"],
  inputSchema: schema(
    {
      targetId: stringProperty(
        "Configured workspace target id from the home targets. Only targets of kind workspace can be used.",
        { minLength: 1, maxLength: MAX_TARGET_ID_LENGTH }
      ),
      file: stringProperty(
        "Selector for the one recording to transcribe, as selected in the workspace: either an artifact:<UUID> selector (for example artifact:123e4567-e89b-42d3-a456-426614174000) or a relative file name under the workspace. Absolute paths, parent-directory steps and malformed artifact selectors are rejected; the scoped workspace decides what can be opened.",
        { minLength: 1, maxLength: MAX_FILE_LENGTH }
      ),
      startSeconds: numberProperty(
        "Start offset of the 60-second window to transcribe, in seconds from the start of the recording (default 0). Fractional values are rounded to milliseconds. Segment timestamps in the result are offset by this amount onto the original timeline.",
        { minimum: 0, maximum: TRANSCRIBE_MAX_START_SECONDS }
      ),
      publishArtifact: booleanProperty(
        "When true, publish the full transcript text as a .transcript.txt workspace artifact on success and return it in artifact. The inline result is separately bounded under 256 KiB. Defaults to false.",
        {}
      ),
    },
    ["targetId", "file"]
  ),
  async run(ctx: ToolContext, input: Record<string, unknown>) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new ToolInputError("arguments must be an object")
    }
    for (const key of Object.keys(input)) {
      if (
        key !== "targetId" &&
        key !== "file" &&
        key !== "startSeconds" &&
        key !== "publishArtifact"
      ) {
        throw new ToolInputError(
          `${key} is not supported; pass only targetId, file, startSeconds and publishArtifact`
        )
      }
    }
    const targetId = str(input, "targetId", {
      min: 1,
      max: MAX_TARGET_ID_LENGTH,
    })
    const file = str(input, "file", { min: 1, max: MAX_FILE_LENGTH })
    if (
      /[\u0000-\u001f\u007f\\]/.test(file) ||
      file.startsWith("/") ||
      file.split("/").includes("..")
    ) {
      throw new ToolInputError("file has an unexpected format")
    }
    // Workspace artifact selectors are explicit: artifact:<UUID> is passed
    // to the scoped workspace untouched, but a malformed selector (missing
    // or non-UUID id, extra path steps) is rejected here rather than being
    // reinterpreted as a file name.
    if (
      file.startsWith("artifact:") &&
      !/^artifact:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(file)
    ) {
      throw new ToolInputError("file has an unexpected format")
    }
    const startSeconds = num(input, "startSeconds", {
      fallback: 0,
      min: 0,
      max: TRANSCRIBE_MAX_START_SECONDS,
    })
    const startMs = Math.round(startSeconds * 1_000)
    if (!Number.isSafeInteger(startMs)) {
      throw new ToolInputError("startSeconds has an unexpected format")
    }
    const publishArtifact = bool(input, "publishArtifact", { fallback: false })

    const now = (): number => {
      try {
        const value =
          typeof ctx.now === "function" ? ctx.now() : Date.now()
        return Number.isFinite(value) ? value : Date.now()
      } catch {
        return Date.now()
      }
    }
    const deadline = now() + TRANSCRIBE_DEADLINE_MS
    const remainingMs = (): number => deadline - now()

    const home = requireHome(ctx.home)
    const target = requireTarget(home, targetId, "workspace")
    if (!home.workspace) {
      throw new HomeToolError(
        "unavailable",
        "Workspace access is not configured for this tool."
      )
    }
    const workspace = home.workspace

    // The model is administrator configuration, checked before any file is
    // opened so an unconfigured gateway fails honestly and cheaply.
    const modelPath = readWhisperModel()
    if (modelPath === null) {
      return unavailable(target.id, file, startMs, [WHISPER_MODEL_UNAVAILABLE_WARNING])
    }

    // Read one byte past the limit as a truncation sentinel: getting it
    // back proves the recording exceeds the bound and is rejected whole
    // rather than transcribed from a silently cut prefix.
    let opened: { name: string; bytes: Buffer }
    try {
      const result = await workspace.open(
        target.id,
        file,
        TRANSCRIBE_MAX_RECORDING_BYTES + 1
      )
      if (!result || !(result.bytes instanceof Uint8Array)) {
        throw new Error("workspace returned no recording bytes")
      }
      opened = {
        name:
          typeof result.name === "string" && result.name
            ? result.name
            : file,
        bytes: Buffer.from(result.bytes),
      }
    } catch (error) {
      if (error instanceof HomeToolError) throw error
      throw new HomeToolError(
        "unavailable",
        "That recording could not be opened."
      )
    }
    if (opened.bytes.byteLength === 0) {
      throw new HomeToolError("invalid", "The recording is empty.")
    }
    if (opened.bytes.byteLength > TRANSCRIBE_MAX_RECORDING_BYTES) {
      throw new HomeToolError(
        "too_large",
        "The recording is above the 64 MiB limit for local transcription."
      )
    }
    // Signature gate: only recognised recording bytes proceed, and only
    // with their matching demuxer allowed below. Playlists, manifests,
    // concat scripts and other text/XML inputs are rejected here so a
    // malicious selected file cannot make ffmpeg fetch a network URL or
    // reference other local files.
    const demuxers = detectRecordingDemuxers(opened.bytes)
    if (demuxers === null) {
      throw new HomeToolError(
        "unsupported",
        "That file is not a recognised recording."
      )
    }

    // Private generated temp paths only: a fresh mkdtemp directory (0700)
    // with fixed file names inside. No caller-supplied name ever becomes a
    // filesystem path, and the directory is removed on every outcome.
    let dir: string
    try {
      dir = await mkdtemp(path.join(os.tmpdir(), "ofi-transcribe-"))
      await chmod(dir, 0o700).catch(() => {})
    } catch {
      throw new HomeToolError(
        "unavailable",
        "A private temporary workspace is not available."
      )
    }
    const inputPath = path.join(dir, "recording.input")
    const wavPath = path.join(dir, "segment.wav")
    const outPrefix = path.join(dir, "transcript")
    const jsonPath = `${outPrefix}.json`

    try {
      if (typeof ctx.exec !== "function") {
        return unavailable(target.id, file, startMs, [FFMPEG_UNAVAILABLE_WARNING])
      }

      try {
        await writeFile(inputPath, opened.bytes, { mode: 0o600 })
      } catch {
        throw new HomeToolError(
          "unavailable",
          "The recording could not be staged for local transcription."
        )
      }

      // --- ffmpeg: normalize the requested 60-second window to WAV ---
      const ffmpegTimeoutMs = Math.min(
        TRANSCRIBE_FFMPEG_TIMEOUT_MS,
        remainingMs() - TRANSCRIBE_RESERVE_MS
      )
      if (ffmpegTimeoutMs <= 0) {
        throw new HomeToolError(
          "timeout",
          "Local transcription exceeded its time budget."
        )
      }
      let ffmpegResult: ExecResult
      try {
        ffmpegResult = await ctx.exec(
          "ffmpeg",
          ffmpegArgs(inputPath, wavPath, demuxers, startMs),
          {
            timeoutMs: ffmpegTimeoutMs,
            maxBytes: EXEC_OUTPUT_MAX_BYTES,
          }
        )
      } catch (error) {
        if (isMissingBinaryError(error)) {
          return unavailable(target.id, file, startMs, [FFMPEG_UNAVAILABLE_WARNING])
        }
        throw new HomeToolError(
          "unavailable",
          "ffmpeg could not be run on the gateway."
        )
      }
      if (ffmpegResult.timedOut) {
        throw new HomeToolError(
          "timeout",
          "Local transcription exceeded its time budget."
        )
      }
      if (isMissingBinary(ffmpegResult)) {
        return unavailable(target.id, file, startMs, [FFMPEG_UNAVAILABLE_WARNING])
      }
      if (ffmpegResult.code !== 0) {
        // ffmpeg stderr can contain local paths; it is never propagated.
        throw new HomeToolError(
          "unavailable",
          "The recording could not be decoded by ffmpeg."
        )
      }
      let wavStat
      try {
        wavStat = await stat(wavPath)
      } catch {
        throw new HomeToolError(
          "unavailable",
          "ffmpeg did not produce normalized audio for the recording."
        )
      }
      if (!wavStat.isFile() || wavStat.size === 0) {
        throw new HomeToolError(
          "unavailable",
          "ffmpeg did not produce normalized audio for the recording."
        )
      }
      if (wavStat.size > TRANSCRIBE_MAX_NORMALIZED_BYTES) {
        throw new HomeToolError(
          "too_large",
          "The normalized audio segment exceeds the size limit."
        )
      }

      // --- whisper-cli: local model, JSON segment output to a private file ---
      const whisperTimeoutMs = remainingMs() - TRANSCRIBE_RESERVE_MS
      if (whisperTimeoutMs <= 0) {
        throw new HomeToolError(
          "timeout",
          "Local transcription exceeded its time budget."
        )
      }
      let whisperResult: ExecResult
      try {
        whisperResult = await ctx.exec(
          "whisper-cli",
          whisperArgs(modelPath, wavPath, outPrefix),
          {
            timeoutMs: whisperTimeoutMs,
            maxBytes: EXEC_OUTPUT_MAX_BYTES,
          }
        )
      } catch (error) {
        if (isMissingBinaryError(error)) {
          return unavailable(target.id, file, startMs, [
            WHISPER_BINARY_UNAVAILABLE_WARNING,
          ])
        }
        throw new HomeToolError(
          "unavailable",
          "whisper-cli could not be run on the gateway."
        )
      }
      if (whisperResult.timedOut) {
        throw new HomeToolError(
          "timeout",
          "Local transcription exceeded its time budget."
        )
      }
      if (isMissingBinary(whisperResult)) {
        return unavailable(target.id, file, startMs, [
          WHISPER_BINARY_UNAVAILABLE_WARNING,
        ])
      }
      if (whisperResult.code !== 0) {
        if (isModelLoadFailure(whisperResult.stderr)) {
          return unavailable(target.id, file, startMs, [WHISPER_MODEL_LOAD_WARNING])
        }
        throw new HomeToolError(
          "unavailable",
          "whisper-cli could not transcribe the recording."
        )
      }

      let jsonBytes: Buffer
      try {
        const jsonStat = await stat(jsonPath)
        if (!jsonStat.isFile() || jsonStat.size === 0) {
          throw new Error("whisper-cli produced no JSON output")
        }
        if (jsonStat.size > TRANSCRIBE_MAX_WHISPER_JSON_BYTES) {
          throw new HomeToolError(
            "too_large",
            "The whisper-cli transcription output exceeds the size limit."
          )
        }
        jsonBytes = await readFile(jsonPath)
      } catch (error) {
        if (error instanceof HomeToolError) throw error
        throw new HomeToolError(
          "unavailable",
          "whisper-cli did not produce a transcription."
        )
      }
      if (jsonBytes.byteLength > TRANSCRIBE_MAX_WHISPER_JSON_BYTES) {
        throw new HomeToolError(
          "too_large",
          "The whisper-cli transcription output exceeds the size limit."
        )
      }
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(jsonBytes.toString("utf8"))
      } catch {
        throw new HomeToolError(
          "unavailable",
          "whisper-cli returned an unreadable transcription."
        )
      }
      if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
        throw new HomeToolError(
          "unavailable",
          "whisper-cli returned an unreadable transcription."
        )
      }
      const {
        segments: fullSegments,
        skipped,
        truncated,
      } = parseTranscription(
        (parsedJson as Record<string, unknown>).transcription,
        startMs
      )
      const fullTranscript = fullSegments.map((segment) => segment.text).join(" ")

      const baseWarnings: string[] = [windowWarning(startMs)]
      if (skipped > 0) {
        baseWarnings.push(
          "Some whisper segments were skipped because their timestamps or text were invalid."
        )
      }
      if (truncated) {
        baseWarnings.push(
          "The transcript reached its size limit and was cut short."
        )
      }
      if (fullSegments.length === 0) {
        baseWarnings.push(
          startMs === 0
            ? "No speech was recognized in the first 60 seconds of the recording."
            : "No speech was recognized in that 60-second window of the recording."
        )
      }

      // The optional artifact always carries the fuller transcript text;
      // the inline result below is fitted separately to the serialized
      // size budget.
      let artifact: WorkspaceArtifact | null = null
      let publishFailed = false
      let publishSkippedEmpty = false
      if (publishArtifact) {
        if (fullTranscript) {
          try {
            artifact = await workspace.publish(
              target.id,
              transcriptArtifactName(opened.name),
              Buffer.from(fullTranscript, "utf8")
            )
          } catch {
            artifact = null
            publishFailed = true
          }
        } else {
          publishSkippedEmpty = true
        }
      }

      const buildCandidate = (
        inlineSegments: TranscriptSegment[],
        serializedTruncated: boolean
      ): TranscribeResult => {
        const warnings = [...baseWarnings]
        if (serializedTruncated) {
          warnings.push(
            artifact
              ? "The inline transcript was truncated to fit the result size limit; the full transcript is in the published artifact."
              : "The inline transcript was truncated to fit the result size limit."
          )
        }
        if (publishFailed) {
          warnings.push(
            "The transcript was produced but could not be published as a workspace artifact."
          )
        }
        if (publishSkippedEmpty) {
          warnings.push(
            "No transcript artifact was published because no speech was recognized."
          )
        }
        return {
          targetId: target.id,
          file,
          status: "ok",
          partial: true,
          complete: false,
          startSeconds: startMs / 1_000,
          endSeconds: (startMs + SEGMENT_MS) / 1_000,
          segmentSeconds: TRANSCRIBE_SEGMENT_SECONDS,
          transcript: inlineSegments.map((segment) => segment.text).join(" "),
          segments: inlineSegments,
          warnings,
          artifact,
        }
      }
      const serializedBytes = (candidate: TranscribeResult): number =>
        Buffer.byteLength(JSON.stringify(candidate), "utf8")

      // Fit the inline segments to the serialized budget by measuring the
      // actual JSON encoding: character counts alone cannot bound this,
      // because JSON escapes some characters six-fold and the transcript
      // repeats every segment's text. Segments are dropped from the end;
      // a single remaining segment is shortened by binary search over its
      // code points, with a final drop loop as a safety net.
      let inlineSegments = [...fullSegments]
      let candidate = buildCandidate(inlineSegments, false)
      while (serializedBytes(candidate) > TRANSCRIBE_MAX_SERIALIZED_BYTES) {
        if (inlineSegments.length > 1) {
          inlineSegments.pop()
          candidate = buildCandidate(inlineSegments, true)
          continue
        }
        if (inlineSegments.length === 1) {
          const only = inlineSegments[0] as TranscriptSegment
          const codePoints = [...only.text]
          let lo = 0
          let hi = codePoints.length
          while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2)
            const trial = buildCandidate(
              [{ ...only, text: codePoints.slice(0, mid).join("") }],
              true
            )
            if (serializedBytes(trial) <= TRANSCRIBE_MAX_SERIALIZED_BYTES) {
              lo = mid
            } else {
              hi = mid - 1
            }
          }
          inlineSegments = [{ ...only, text: codePoints.slice(0, lo).join("") }]
          candidate = buildCandidate(inlineSegments, true)
          while (
            serializedBytes(candidate) > TRANSCRIBE_MAX_SERIALIZED_BYTES &&
            inlineSegments[0]?.text
          ) {
            const current = inlineSegments[0] as TranscriptSegment
            const points = [...current.text]
            points.pop()
            inlineSegments = [{ ...current, text: points.join("") }]
            candidate = buildCandidate(inlineSegments, true)
          }
        }
        break
      }
      return candidate
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  },
}
