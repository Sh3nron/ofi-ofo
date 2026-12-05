import { existsSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ExecResult, ToolContext } from "../types.ts"
import { ToolInputError } from "../tools/validate.ts"
import {
  HomeToolError,
  type HomeTarget,
  type WorkspaceAccess,
  type WorkspaceArtifact,
} from "./contract.ts"
import {
  TRANSCRIBE_DEADLINE_MS,
  TRANSCRIBE_FFMPEG_TIMEOUT_MS,
  TRANSCRIBE_MAX_RECORDING_BYTES,
  TRANSCRIBE_MAX_SEGMENTS,
  TRANSCRIBE_MAX_SERIALIZED_BYTES,
  TRANSCRIBE_MAX_START_SECONDS,
  TRANSCRIBE_MAX_WHISPER_JSON_BYTES,
  TRANSCRIBE_RESERVE_MS,
  tool,
} from "./local-transcribe-recording.ts"

const MODEL_PATH = "/models/ggml-tiny.bin"
/** Fake recording bytes carrying a recognisable WAV signature. */
const RECORDING_BYTES = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.alloc(4),
  Buffer.from("WAVE"),
  Buffer.from("fake-recording-bytes"),
])
const WAV_BYTES = Buffer.from("RIFF fake wav bytes for whisper-cli")

const WORKSPACE_TARGET: HomeTarget = {
  id: "desk",
  name: "Desk",
  room: "Office",
  kind: "workspace",
}

const CAMERA_TARGET: HomeTarget = {
  id: "front-door",
  name: "Front Door",
  room: "Entrance",
  kind: "camera",
  entityId: "camera.front_door",
}

interface Segment {
  startSeconds: number
  endSeconds: number
  text: string
}

interface TranscribeResult {
  targetId: string
  file: string
  status: string
  partial: boolean
  complete: boolean
  startSeconds: number
  endSeconds: number
  segmentSeconds: number
  transcript: string
  segments: Segment[]
  warnings: string[]
  artifact: WorkspaceArtifact | null
}

interface ExecCall {
  command: string
  args: string[]
  options?: Parameters<ToolContext["exec"]>[2]
  stdinFileBytes?: Buffer
}

interface OpenCall {
  targetId: string
  file: string
  maxBytes: number
}

interface PublishCall {
  targetId: string
  name: string
  bytes: Buffer
}

const SUCCESS_JSON = {
  transcription: [
    {
      offsets: { from: 0, to: 1200 },
      timestamps: { from: "00:00:00,000", to: "00:00:01,200" },
      text: " Hello   world ",
    },
    {
      timestamps: { from: "00:00:01,500", to: "00:00:03,250" },
      text: "second\nsegment",
    },
  ],
}

interface HarnessOptions {
  targets?: readonly HomeTarget[]
  withHome?: boolean
  withWorkspace?: boolean
  omitExec?: boolean
  recordingBytes?: Buffer
  openedName?: string
  openError?: unknown
  publishError?: unknown
  now?: () => number
  onClockAdvance?: (clock: { value: number }) => void
  ffmpeg?: (
    call: ExecCall
  ) => ExecResult | Promise<ExecResult>
  whisper?: (
    call: ExecCall
  ) => ExecResult | Promise<ExecResult>
  whisperJson?: unknown
}

interface Harness {
  ctx: ToolContext
  execCalls: ExecCall[]
  openCalls: OpenCall[]
  publishCalls: PublishCall[]
  fetchCalls: number
  clock: { value: number }
  tempDirs: string[]
}

function wavPathFrom(call: ExecCall): string {
  return call.args[call.args.length - 1] as string
}

function outPrefixFrom(call: ExecCall): string {
  return call.args[(call.args.indexOf("-of") + 1)] as string
}

function inputPathFrom(call: ExecCall): string {
  return call.args[call.args.indexOf("-i") + 1] as string
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const execCalls: ExecCall[] = []
  const openCalls: OpenCall[] = []
  const publishCalls: PublishCall[] = []
  const tempDirs: string[] = []
  const clock = { value: 1_000_000 }
  let fetchCalls = 0

  const workspace: WorkspaceAccess | undefined =
    options.withWorkspace === false
      ? undefined
      : {
          open: async (targetId, file, maxBytes) => {
            openCalls.push({ targetId, file, maxBytes })
            if (options.openError) throw options.openError
            return {
              name: options.openedName ?? "meeting.m4a",
              bytes: options.recordingBytes ?? RECORDING_BYTES,
            }
          },
          publish: async (targetId, name, bytes) => {
            const buffer = Buffer.from(bytes)
            publishCalls.push({ targetId, name, bytes: buffer })
            if (options.publishError) throw options.publishError
            return { artifactId: "art-1", name, size: buffer.byteLength }
          },
          pick: async () => {
            throw new Error("pick must not be called by local_transcribe_recording")
          },
        }

  const exec: ToolContext["exec"] = async (command, args, execOptions) => {
    const call: ExecCall = { command, args: [...args], options: execOptions }
    execCalls.push(call)
    if (command === "ffmpeg") {
      const inputPath = inputPathFrom(call)
      tempDirs.push(path.dirname(inputPath))
      call.stdinFileBytes = await readFile(inputPath)
      if (options.ffmpeg) return options.ffmpeg(call)
      await writeFile(wavPathFrom(call), WAV_BYTES)
      return { code: 0, stdout: "", stderr: "", timedOut: false }
    }
    if (command === "whisper-cli") {
      if (options.whisper) return options.whisper(call)
      const payload =
        options.whisperJson === undefined
          ? SUCCESS_JSON
          : options.whisperJson
      const content =
        typeof payload === "string" ? payload : JSON.stringify(payload)
      await writeFile(`${outPrefixFrom(call)}.json`, content)
      return { code: 0, stdout: "", stderr: "", timedOut: false }
    }
    throw new Error(`unexpected command ${command}`)
  }

  const home =
    options.withHome === false
      ? undefined
      : {
          targets: options.targets ?? [WORKSPACE_TARGET, CAMERA_TARGET],
          ha: {
            state: async () => {
              throw new Error("ha.state must not be called")
            },
            service: async () => {
              throw new Error("ha.service must not be called")
            },
            snapshot: async () => {
              throw new Error("ha.snapshot must not be called")
            },
          },
          captureAndroid: async () => {
            throw new Error("captureAndroid must not be called")
          },
          events: () => {
            throw new Error("events must not be called")
          },
          ...(workspace ? { workspace } : {}),
        }

  const ctx = {
    devices: {
      adbDevices: () => [],
      adbDevice: () => null,
      homeAssistant: () => null,
      status: () => [],
    },
    ...(home ? { home } : {}),
    ...(options.omitExec ? {} : { exec }),
    fetch: (async () => {
      fetchCalls += 1
      throw new Error("fetch must not be called by local_transcribe_recording")
    }) as unknown as typeof fetch,
    now: options.now ?? (() => clock.value),
  } as unknown as ToolContext

  return {
    ctx,
    execCalls,
    openCalls,
    publishCalls,
    get fetchCalls() {
      return fetchCalls
    },
    clock,
    tempDirs,
  }
}

async function run(
  ctx: ToolContext,
  input: Record<string, unknown>
): Promise<TranscribeResult> {
  return (await tool.run(ctx, input)) as TranscribeResult
}

async function expectHomeError(
  promise: Promise<unknown>,
  code: HomeToolError["code"]
): Promise<HomeToolError> {
  const error: unknown = await promise.then(
    () => null,
    (caught: unknown) => caught
  )
  expect(error).toBeInstanceOf(HomeToolError)
  expect((error as HomeToolError).code).toBe(code)
  return error as HomeToolError
}

beforeEach(() => {
  vi.stubEnv("OFIOFO_WHISPER_MODEL", MODEL_PATH)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("local_transcribe_recording registration", () => {
  it("is a read tool accepting only targetId, file, startSeconds and publishArtifact", () => {
    expect(tool.name).toBe("local_transcribe_recording")
    expect(tool.effect).toBe("read")
    expect(tool.tags).toContain("transcribe")

    const inputSchema = tool.inputSchema as {
      type?: unknown
      properties?: Record<string, unknown>
      required?: unknown
      additionalProperties?: unknown
    }
    expect(inputSchema.type).toBe("object")
    expect(Object.keys(inputSchema.properties ?? {})).toEqual([
      "targetId",
      "file",
      "startSeconds",
      "publishArtifact",
    ])
    expect(inputSchema.required).toEqual(["targetId", "file"])
    expect(inputSchema.additionalProperties).toBe(false)

    expect(tool.description).toContain("60-second window")
    expect(tool.description).toContain("startSeconds")
    expect(tool.description).toContain("artifact:<UUID>")
    expect(tool.description).toContain("whisper-cli")
    expect(tool.description).toContain("OFIOFO_WHISPER_MODEL")
    expect(tool.description).toContain("Nothing is downloaded")
    expect(tool.description).toContain("no cloud")
    expect(tool.description).toContain("file/pipe")
  })
})

describe("local_transcribe_recording success", () => {
  it("transcribes the first segment via fixed ffmpeg and whisper-cli argv on private temp paths", async () => {
    const harness = makeHarness()
    const result = await run(harness.ctx, {
      targetId: "desk",
      file: "meeting.m4a",
    })

    expect(harness.openCalls).toEqual([
      {
        targetId: "desk",
        file: "meeting.m4a",
        maxBytes: TRANSCRIBE_MAX_RECORDING_BYTES + 1,
      },
    ])
    expect(harness.execCalls.map((call) => call.command)).toEqual([
      "ffmpeg",
      "whisper-cli",
    ])

    const ffmpegCall = harness.execCalls[0] as ExecCall
    const inputPath = inputPathFrom(ffmpegCall)
    const wavPath = wavPathFrom(ffmpegCall)
    expect(path.dirname(inputPath)).toBe(path.dirname(wavPath))
    expect(path.dirname(inputPath).startsWith(path.join(os.tmpdir(), "ofi-transcribe-"))).toBe(true)
    expect(path.basename(inputPath)).toBe("recording.input")
    expect(path.basename(wavPath)).toBe("segment.wav")
    expect(ffmpegCall.args).toEqual([
      "-protocol_whitelist", "file,pipe",
      "-format_whitelist", "wav",
      "-nostdin",
      "-v", "error",
      "-threads", "1",
      "-i", inputPath,
      "-t", "60",
      "-vn",
      "-ac", "1",
      "-ar", "16000",
      "-c:a", "pcm_s16le",
      "-f", "wav",
      "-y", wavPath,
    ])
    expect(ffmpegCall.options?.timeoutMs).toBe(TRANSCRIBE_FFMPEG_TIMEOUT_MS)
    // The complete recording was staged at the private input path.
    expect(ffmpegCall.stdinFileBytes).toEqual(RECORDING_BYTES)

    const whisperCall = harness.execCalls[1] as ExecCall
    const outPrefix = outPrefixFrom(whisperCall)
    expect(path.dirname(outPrefix)).toBe(path.dirname(wavPath))
    expect(whisperCall.args).toEqual([
      "-m", MODEL_PATH,
      "-f", wavPath,
      "-oj",
      "-of", outPrefix,
      "-np",
    ])
    expect(whisperCall.options?.timeoutMs).toBeLessThanOrEqual(
      TRANSCRIBE_DEADLINE_MS - TRANSCRIBE_RESERVE_MS
    )
    expect(whisperCall.options?.timeoutMs).toBeGreaterThan(0)

    expect(result).toEqual({
      targetId: "desk",
      file: "meeting.m4a",
      status: "ok",
      partial: true,
      complete: false,
      startSeconds: 0,
      endSeconds: 60,
      segmentSeconds: 60,
      transcript: "Hello world second segment",
      segments: [
        { startSeconds: 0, endSeconds: 1.2, text: "Hello world" },
        { startSeconds: 1.5, endSeconds: 3.25, text: "second segment" },
      ],
      warnings: [
        "Only the first 60 seconds of the recording were transcribed; the recording may continue beyond that segment, so this transcript is partial.",
      ],
      artifact: null,
    })
    expect(harness.publishCalls).toEqual([])
    expect(harness.fetchCalls).toBe(0)
    // Neither the model path nor temp paths leak into the result.
    expect(JSON.stringify(result)).not.toContain(MODEL_PATH)
    expect(JSON.stringify(result)).not.toContain(path.dirname(wavPath))
    // Private temp directory removed afterwards.
    expect(existsSync(path.dirname(wavPath))).toBe(false)
  })

  it("bounds whisper's timeout by the cumulative deadline after ffmpeg time", async () => {
    let fakeNow = 1_000_000
    const harness = makeHarness({
      now: () => fakeNow,
      ffmpeg: async (call) => {
        fakeNow += 40_000
        await writeFile(wavPathFrom(call), WAV_BYTES)
        return { code: 0, stdout: "", stderr: "", timedOut: false }
      },
    })
    const result = await run(harness.ctx, {
      targetId: "desk",
      file: "meeting.m4a",
    })
    expect(result.status).toBe("ok")
    const whisperCall = harness.execCalls[1] as ExecCall
    expect(whisperCall.options?.timeoutMs).toBe(
      TRANSCRIBE_DEADLINE_MS - TRANSCRIBE_RESERVE_MS - 40_000
    )
  })

  it("publishes a transcript artifact only when publishArtifact is requested", async () => {
    const harness = makeHarness()
    const result = await run(harness.ctx, {
      targetId: "desk",
      file: "meeting.m4a",
      publishArtifact: true,
    })

    expect(harness.publishCalls).toHaveLength(1)
    expect(harness.publishCalls[0]?.targetId).toBe("desk")
    expect(harness.publishCalls[0]?.name).toBe("meeting.transcript.txt")
    expect(harness.publishCalls[0]?.bytes.toString("utf8")).toBe(
      "Hello world second segment"
    )
    expect(result.artifact).toEqual({
      artifactId: "art-1",
      name: "meeting.transcript.txt",
      size: Buffer.byteLength("Hello world second segment"),
    })
    expect(result.status).toBe("ok")
  })

  it("still returns the transcript when publishing fails", async () => {
    const harness = makeHarness({ publishError: new Error("workspace full") })
    const result = await run(harness.ctx, {
      targetId: "desk",
      file: "meeting.m4a",
      publishArtifact: true,
    })

    expect(result.status).toBe("ok")
    expect(result.transcript).toBe("Hello world second segment")
    expect(result.artifact).toBeNull()
    expect(result.warnings.join(" ")).toContain("could not be published")
  })

  it("reports no speech honestly for an empty whisper transcription", async () => {
    const harness = makeHarness({ whisperJson: { transcription: [] } })
    const result = await run(harness.ctx, {
      targetId: "desk",
      file: "meeting.m4a",
      publishArtifact: true,
    })

    expect(result.status).toBe("ok")
    expect(result.transcript).toBe("")
    expect(result.segments).toEqual([])
    expect(result.partial).toBe(true)
    expect(result.warnings.join(" ")).toContain("No speech was recognized")
    expect(harness.publishCalls).toEqual([])
  })

  it("skips invalid whisper segments instead of inventing timestamps and clamps ends to the segment", async () => {
    const harness = makeHarness({
      whisperJson: {
        transcription: [
          { offsets: { from: 0, to: 1000 }, text: "keep me" },
          { timestamps: { from: "00:00:01,000", to: "00:00:02,000" }, text: "   " },
          { timestamps: { from: "00:00:05,000", to: "00:00:04,000" }, text: "inverted" },
          { text: "no timing at all" },
          { timestamps: { from: "00:00:59,000", to: "00:01:05,000" }, text: "clamped end" },
          { timestamps: { from: "00:01:01,000", to: "00:01:02,000" }, text: "outside" },
        ],
      },
    })
    const result = await run(harness.ctx, {
      targetId: "desk",
      file: "meeting.m4a",
    })

    expect(result.segments).toEqual([
      { startSeconds: 0, endSeconds: 1, text: "keep me" },
      { startSeconds: 59, endSeconds: 60, text: "clamped end" },
    ])
    expect(result.transcript).toBe("keep me clamped end")
    expect(result.warnings.join(" ")).toContain("skipped")
  })

  it("caps the number of segments and reports truncation", async () => {
    const many = Array.from(
      { length: TRANSCRIBE_MAX_SEGMENTS + 5 },
      (_, index) => ({
        offsets: { from: index * 100, to: index * 100 + 50 },
        text: `segment ${index}`,
      })
    )
    const harness = makeHarness({ whisperJson: { transcription: many } })
    const result = await run(harness.ctx, {
      targetId: "desk",
      file: "meeting.m4a",
    })

    expect(result.segments).toHaveLength(TRANSCRIBE_MAX_SEGMENTS)
    expect(result.warnings.join(" ")).toContain("cut short")
  })
})

describe("local_transcribe_recording unavailable outcomes", () => {
  it("returns an honest unavailable result when OFIOFO_WHISPER_MODEL is unset, without opening or executing anything", async () => {
    vi.stubEnv("OFIOFO_WHISPER_MODEL", "")
    const harness = makeHarness()
    const result = await run(harness.ctx, {
      targetId: "desk",
      file: "meeting.m4a",
    })

    expect(result.status).toBe("unavailable")
    expect(result.partial).toBe(true)
    expect(result.complete).toBe(false)
    expect(result.transcript).toBe("")
    expect(result.segments).toEqual([])
    expect(result.artifact).toBeNull()
    expect(result.warnings.join(" ")).toContain("OFIOFO_WHISPER_MODEL")
    expect(result.warnings.join(" ")).toContain("will not download")
    expect(harness.openCalls).toEqual([])
    expect(harness.execCalls).toEqual([])
  })

  it("rejects an unusable model env value (leading dash) as unavailable", async () => {
    vi.stubEnv("OFIOFO_WHISPER_MODEL", "-m-evil")
    const harness = makeHarness()
    const result = await run(harness.ctx, {
      targetId: "desk",
      file: "meeting.m4a",
    })

    expect(result.status).toBe("unavailable")
    expect(harness.openCalls).toEqual([])
    expect(harness.execCalls).toEqual([])
  })

  it("returns unavailable when ffmpeg is missing (exit 127) and cleans up", async () => {
    const harness = makeHarness({
      ffmpeg: async () => ({
        code: 127,
        stdout: "",
        stderr: "spawn ffmpeg ENOENT",
        timedOut: false,
      }),
    })
    const result = await run(harness.ctx, {
      targetId: "desk",
      file: "meeting.m4a",
    })

    expect(result.status).toBe("unavailable")
    expect(result.warnings.join(" ")).toContain("ffmpeg is not installed")
    expect(result.segments).toEqual([])
    expect(harness.execCalls.map((call) => call.command)).toEqual(["ffmpeg"])
    expect(JSON.stringify(result)).not.toContain("ENOENT")
    for (const dir of harness.tempDirs) {
      expect(existsSync(dir)).toBe(false)
    }
  })

  it("returns unavailable when whisper-cli is missing (exit 127)", async () => {
    const harness = makeHarness({
      whisper: async () => ({
        code: 127,
        stdout: "",
        stderr: "spawn whisper-cli ENOENT",
        timedOut: false,
      }),
    })
    const result = await run(harness.ctx, {
      targetId: "desk",
      file: "meeting.m4a",
    })

    expect(result.status).toBe("unavailable")
    expect(result.warnings.join(" ")).toContain("whisper-cli")
    expect(result.warnings.join(" ")).toContain("not installed")
    expect(harness.execCalls.map((call) => call.command)).toEqual([
      "ffmpeg",
      "whisper-cli",
    ])
  })

  it("returns unavailable when whisper-cli cannot be spawned (ENOENT throw)", async () => {
    const harness = makeHarness({
      whisper: async () => {
        throw new Error("spawn whisper-cli ENOENT")
      },
    })
    const result = await run(harness.ctx, {
      targetId: "desk",
      file: "meeting.m4a",
    })

    expect(result.status).toBe("unavailable")
    expect(result.warnings.join(" ")).toContain("whisper-cli")
  })

  it("returns a generic model-unavailable outcome when the configured model fails to load, without leaking paths", async () => {
    const harness = makeHarness({
      whisper: async () => ({
        code: 1,
        stdout: "",
        stderr: `error: failed to load model from ${MODEL_PATH} in /secret/dir`,
        timedOut: false,
      }),
    })
    const result = await run(harness.ctx, {
      targetId: "desk",
      file: "meeting.m4a",
    })

    expect(result.status).toBe("unavailable")
    expect(result.warnings.join(" ")).toContain("could not load the configured model")
    expect(result.warnings.join(" ")).toContain("OFIOFO_WHISPER_MODEL")
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain(MODEL_PATH)
    expect(serialized).not.toContain("/secret/dir")
    expect(serialized).not.toContain("failed to load model from")
  })

  it("returns unavailable when no exec function is available for ffmpeg", async () => {
    const harness = makeHarness({ omitExec: true })
    const result = await run(harness.ctx, {
      targetId: "desk",
      file: "meeting.m4a",
    })

    expect(result.status).toBe("unavailable")
    expect(result.warnings.join(" ")).toContain("ffmpeg is not installed")
    expect(harness.openCalls).toHaveLength(1)
  })
})

describe("local_transcribe_recording input and scope", () => {
  it("rejects missing fields, unknown keys, and caller-supplied paths or commands", async () => {
    const harness = makeHarness()
    const inputs: Array<Record<string, unknown>> = [
      {},
      { targetId: "desk" },
      { file: "meeting.m4a" },
      { targetId: "", file: "meeting.m4a" },
      { targetId: "desk", file: "" },
      { targetId: "desk", file: 42 },
      { targetId: "desk", file: "/etc/passwd" },
      { targetId: "desk", file: "../secret.m4a" },
      { targetId: "desk", file: "a/../../secret.m4a" },
      { targetId: "desk", file: "meeting.m4a", publishArtifact: "yes" },
      { targetId: "desk", file: "meeting.m4a", model: "/tmp/evil.bin" },
      { targetId: "desk", file: "meeting.m4a", path: "/etc/passwd" },
      { targetId: "desk", file: "meeting.m4a", command: "curl https://example.invalid" },
      { targetId: "desk", file: "meeting.m4a", url: "https://example.invalid/a.m4a" },
      { targetId: "desk", file: "meeting.m4a", startSeconds: -1 },
      { targetId: "desk", file: "meeting.m4a", startSeconds: TRANSCRIBE_MAX_START_SECONDS + 1 },
      { targetId: "desk", file: "meeting.m4a", startSeconds: "later" },
      { targetId: "desk", file: "meeting.m4a", language: "en" },
    ]
    for (const input of inputs) {
      await expect(run(harness.ctx, input)).rejects.toBeInstanceOf(
        ToolInputError
      )
    }
    expect(harness.openCalls).toEqual([])
    expect(harness.execCalls).toEqual([])
  })

  it("only accepts configured workspace targets in the caller's scope", async () => {
    const harness = makeHarness()
    await expectHomeError(
      run(harness.ctx, { targetId: "missing", file: "meeting.m4a" }),
      "unavailable"
    )
    await expectHomeError(
      run(harness.ctx, { targetId: "front-door", file: "meeting.m4a" }),
      "unavailable"
    )

    const unconfigured = makeHarness({ withHome: false })
    await expectHomeError(
      run(unconfigured.ctx, { targetId: "desk", file: "meeting.m4a" }),
      "unavailable"
    )

    const noWorkspace = makeHarness({ withWorkspace: false })
    await expectHomeError(
      run(noWorkspace.ctx, { targetId: "desk", file: "meeting.m4a" }),
      "unavailable"
    )

    expect(harness.openCalls).toEqual([])
    expect(harness.execCalls).toEqual([])
  })
})

describe("local_transcribe_recording failures and bounds", () => {
  it("propagates workspace too_large errors from open", async () => {
    const harness = makeHarness({
      openError: new HomeToolError("too_large", "above the workspace limit"),
    })
    const error = await expectHomeError(
      run(harness.ctx, { targetId: "desk", file: "meeting.m4a" }),
      "too_large"
    )
    expect(error.message).toBe("above the workspace limit")
    expect(harness.execCalls).toEqual([])
  })

  it("wraps generic workspace open failures without leaking their message", async () => {
    const harness = makeHarness({
      openError: new Error(`cannot read /srv/workspace/secret/meeting.m4a`),
    })
    const error = await expectHomeError(
      run(harness.ctx, { targetId: "desk", file: "meeting.m4a" }),
      "unavailable"
    )
    expect(error.message).not.toContain("/srv/workspace")
    expect(harness.execCalls).toEqual([])
  })

  it("rejects a recording above the size limit instead of transcribing a cut prefix", async () => {
    const oversized = Buffer.alloc(TRANSCRIBE_MAX_RECORDING_BYTES + 1, 1)
    const harness = makeHarness({ recordingBytes: oversized })
    await expectHomeError(
      run(harness.ctx, { targetId: "desk", file: "meeting.m4a" }),
      "too_large"
    )
    expect(harness.openCalls[0]?.maxBytes).toBe(
      TRANSCRIBE_MAX_RECORDING_BYTES + 1
    )
    expect(harness.execCalls).toEqual([])
  })

  it("rejects an empty recording", async () => {
    const harness = makeHarness({ recordingBytes: Buffer.alloc(0) })
    await expectHomeError(
      run(harness.ctx, { targetId: "desk", file: "meeting.m4a" }),
      "invalid"
    )
    expect(harness.execCalls).toEqual([])
  })

  it("fails generically when ffmpeg cannot decode the recording, without leaking stderr", async () => {
    const harness = makeHarness({
      ffmpeg: async () => ({
        code: 1,
        stdout: "",
        stderr: "Invalid data found at /srv/workspace/meeting.m4a",
        timedOut: false,
      }),
    })
    const error = await expectHomeError(
      run(harness.ctx, { targetId: "desk", file: "meeting.m4a" }),
      "unavailable"
    )
    expect(error.message).toBe("The recording could not be decoded by ffmpeg.")
    expect(harness.execCalls.map((call) => call.command)).toEqual(["ffmpeg"])
    for (const dir of harness.tempDirs) {
      expect(existsSync(dir)).toBe(false)
    }
  })

  it("fails generically when whisper-cli fails for a non-model reason, without leaking stderr", async () => {
    const harness = makeHarness({
      whisper: async () => ({
        code: 1,
        stdout: "",
        stderr: "boom at /private/segment.wav",
        timedOut: false,
      }),
    })
    const error = await expectHomeError(
      run(harness.ctx, { targetId: "desk", file: "meeting.m4a" }),
      "unavailable"
    )
    expect(error.message).toBe(
      "whisper-cli could not transcribe the recording."
    )
    expect(error.message).not.toContain("/private")
  })

  it("fails when whisper-cli produces no JSON file", async () => {
    const harness = makeHarness({
      whisper: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }),
    })
    await expectHomeError(
      run(harness.ctx, { targetId: "desk", file: "meeting.m4a" }),
      "unavailable"
    )
  })

  it("fails when whisper-cli JSON is unreadable", async () => {
    const harness = makeHarness({ whisperJson: "this is not json{" })
    const error = await expectHomeError(
      run(harness.ctx, { targetId: "desk", file: "meeting.m4a" }),
      "unavailable"
    )
    expect(error.message).toContain("unreadable")
  })

  it("rejects whisper JSON above the size limit", async () => {
    const harness = makeHarness({
      whisperJson: "x".repeat(TRANSCRIBE_MAX_WHISPER_JSON_BYTES + 1),
    })
    await expectHomeError(
      run(harness.ctx, { targetId: "desk", file: "meeting.m4a" }),
      "too_large"
    )
  })

  it("times out when ffmpeg exceeds its budget", async () => {
    const harness = makeHarness({
      ffmpeg: async () => ({
        code: 124,
        stdout: "",
        stderr: "",
        timedOut: true,
      }),
    })
    await expectHomeError(
      run(harness.ctx, { targetId: "desk", file: "meeting.m4a" }),
      "timeout"
    )
    expect(harness.execCalls.map((call) => call.command)).toEqual(["ffmpeg"])
  })

  it("times out when whisper-cli exceeds the remaining cumulative budget", async () => {
    const harness = makeHarness({
      whisper: async () => ({
        code: 124,
        stdout: "",
        stderr: "",
        timedOut: true,
      }),
    })
    await expectHomeError(
      run(harness.ctx, { targetId: "desk", file: "meeting.m4a" }),
      "timeout"
    )
    const whisperCall = harness.execCalls[1] as ExecCall
    expect(whisperCall.options?.timeoutMs).toBeLessThanOrEqual(
      TRANSCRIBE_DEADLINE_MS - TRANSCRIBE_RESERVE_MS
    )
  })

  it("times out before whisper when ffmpeg consumed the whole cumulative budget", async () => {
    let calls = 0
    const start = 5_000_000
    const harness = makeHarness({
      now: () => {
        calls += 1
        // First calls (deadline + ffmpeg budget) see the start time; after
        // ffmpeg the clock has jumped past the deadline.
        return calls <= 2 ? start : start + TRANSCRIBE_DEADLINE_MS + 60_000
      },
    })
    await expectHomeError(
      run(harness.ctx, { targetId: "desk", file: "meeting.m4a" }),
      "timeout"
    )
    expect(harness.execCalls.map((call) => call.command)).toEqual(["ffmpeg"])
  })
})

function box(type: string, payload: string): Buffer {
  const body = Buffer.from(payload)
  const header = Buffer.alloc(8)
  header.writeUInt32BE(body.byteLength + 8, 0)
  header.write(type, 4, "latin1")
  return Buffer.concat([header, body])
}

const TS_BYTES = (() => {
  const buffer = Buffer.alloc(600, 0x47)
  buffer[0] = 0x47
  buffer[188] = 0x47
  buffer[376] = 0x47
  return buffer
})()

const RECOGNISED: Array<[string, Buffer, string]> = [
  ["wav", Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVEfmt ")]), "wav"],
  ["avi", Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("AVI ")]), "avi"],
  ["aiff", Buffer.concat([Buffer.from("FORM"), Buffer.alloc(4), Buffer.from("AIFF")]), "aiff"],
  ["flac", Buffer.from("fLaC\x00\x00\x00\x22"), "flac"],
  ["ogg", Buffer.from("OggS\x00\x02"), "ogg"],
  ["mp3 (ID3)", Buffer.from("ID3\x03\x00"), "mp3"],
  ["mp3 (frame sync)", Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00]), "mp3"],
  ["aac (ADTS)", Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x00]), "aac"],
  ["mov/mp4 (ftyp)", box("ftyp", "isom\x00\x00\x02\x00isomiso2"), "mov"],
  ["mov/mp4 (free box then ftyp)", Buffer.concat([box("free", ""), box("ftyp", "isom")]), "mov"],
  ["matroska/webm", Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x93]), "matroska"],
  [
    "asf",
    Buffer.from([
      0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11,
      0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62, 0xce, 0x6c,
    ]),
    "asf",
  ],
  ["rm", Buffer.from(".RMF\x00\x00"), "rm"],
  ["amr", Buffer.from("#!AMR\n\x3c"), "amr"],
  ["au", Buffer.from(".snd\x00\x00\x00\x18"), "au"],
  ["caf", Buffer.from("caff\x01\x00"), "caf"],
  ["mpeg program stream", Buffer.from([0x00, 0x00, 0x01, 0xba, 0x00]), "mpeg"],
  ["mpeg transport stream", TS_BYTES, "mpegts"],
]

const UNRECOGNISED: Array<[string, Buffer]> = [
  ["HLS playlist", Buffer.from("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nhttp://127.0.0.1:9/evil.m3u8\n")],
  ["plain m3u playlist", Buffer.from("#EXTM3U\nhttp://127.0.0.1:9/recording.mp4\n")],
  ["DASH manifest (XML)", Buffer.from('<?xml version="1.0"?><MPD><Period/></MPD>')],
  ["ffconcat script", Buffer.from("ffconcat version 1.0\nfile 'http://127.0.0.1:9/x.mp4'\n")],
  ["concat protocol reference", Buffer.from("concat:https://127.0.0.1:9/a.mp4|https://127.0.0.1:9/b.mp4")],
  ["plain text", Buffer.from("hello, this is definitely not a recording")],
  ["JSON payload", Buffer.from('{"url":"http://127.0.0.1:9/x.m4a"}')],
  ["RIFF WebP image", Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")])],
  ["random bytes", Buffer.from([0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77])],
]

describe("local_transcribe_recording signature and protocol gate", () => {
  for (const [name, bytes, demuxer] of RECOGNISED) {
    it(`accepts a recognised ${name} signature with demuxer whitelist ${demuxer}`, async () => {
      const harness = makeHarness({ recordingBytes: bytes })
      const result = await run(harness.ctx, {
        targetId: "desk",
        file: "meeting.bin",
      })
      expect(result.status).toBe("ok")
      const ffmpegCall = harness.execCalls[0] as ExecCall
      expect(ffmpegCall.command).toBe("ffmpeg")
      expect(ffmpegCall.args).toContain("file,pipe")
      const whitelistIndex = ffmpegCall.args.indexOf("-format_whitelist")
      expect(whitelistIndex).toBeGreaterThanOrEqual(0)
      expect(ffmpegCall.args[whitelistIndex + 1]).toBe(demuxer)
      expect(
        ffmpegCall.args[ffmpegCall.args.indexOf("-protocol_whitelist") + 1]
      ).toBe("file,pipe")
    })
  }

  for (const [name, bytes] of UNRECOGNISED) {
    it(`rejects ${name} before ffmpeg runs`, async () => {
      const harness = makeHarness({ recordingBytes: bytes })
      const error = await expectHomeError(
        run(harness.ctx, { targetId: "desk", file: "meeting.bin" }),
        "unsupported"
      )
      expect(error.message).toContain("not a recognised recording")
      expect(harness.openCalls).toHaveLength(1)
      expect(harness.execCalls).toEqual([])
    })
  }
})

describe("local_transcribe_recording window (startSeconds)", () => {
  it("seeks accurately with output -ss and offsets segment timestamps to the original timeline", async () => {
    const harness = makeHarness()
    const result = await run(harness.ctx, {
      targetId: "desk",
      file: "interview.m4a",
      startSeconds: 120,
    })

    expect(result.startSeconds).toBe(120)
    expect(result.endSeconds).toBe(180)
    expect(result.segmentSeconds).toBe(60)
    expect(result.partial).toBe(true)
    expect(result.complete).toBe(false)
    expect(result.segments).toEqual([
      { startSeconds: 120, endSeconds: 121.2, text: "Hello world" },
      { startSeconds: 121.5, endSeconds: 123.25, text: "second segment" },
    ])
    expect(result.warnings[0]).toContain("window from 120 to 180 seconds")
    expect(result.warnings[0]).toContain("before and after that window")

    const ffmpegCall = harness.execCalls[0] as ExecCall
    const ssIndex = ffmpegCall.args.indexOf("-ss")
    expect(ssIndex).toBeGreaterThan(ffmpegCall.args.indexOf("-i"))
    expect(ffmpegCall.args[ssIndex + 1]).toBe("120")
    expect(ffmpegCall.args[ssIndex + 2]).toBe("-t")
    expect(ffmpegCall.args[ssIndex + 3]).toBe("60")
  })

  it("accepts fractional startSeconds rounded to milliseconds", async () => {
    const harness = makeHarness()
    const result = await run(harness.ctx, {
      targetId: "desk",
      file: "interview.m4a",
      startSeconds: 12.5,
    })

    expect(result.startSeconds).toBe(12.5)
    expect(result.endSeconds).toBe(72.5)
    expect(result.segments[0]?.startSeconds).toBe(12.5)
    const ffmpegCall = harness.execCalls[0] as ExecCall
    expect(ffmpegCall.args[ffmpegCall.args.indexOf("-ss") + 1]).toBe("12.5")
    expect(result.warnings[0]).toContain("window from 12.5 to 72.5 seconds")
  })

  it("omits -ss for the default first window", async () => {
    const harness = makeHarness()
    await run(harness.ctx, { targetId: "desk", file: "meeting.m4a" })
    const ffmpegCall = harness.execCalls[0] as ExecCall
    expect(ffmpegCall.args).not.toContain("-ss")
  })

  it("reports a window with no speech honestly", async () => {
    const harness = makeHarness({ whisperJson: { transcription: [] } })
    const result = await run(harness.ctx, {
      targetId: "desk",
      file: "interview.m4a",
      startSeconds: 600,
    })
    expect(result.status).toBe("ok")
    expect(result.startSeconds).toBe(600)
    expect(result.endSeconds).toBe(660)
    expect(result.warnings.join(" ")).toContain(
      "No speech was recognized in that 60-second window"
    )
  })
})

describe("local_transcribe_recording artifact selectors", () => {
  const SELECTOR = "artifact:123e4567-e89b-42d3-a456-426614174000"

  it("passes a well-formed artifact:<UUID> selector to the scoped workspace untouched", async () => {
    const harness = makeHarness()
    const result = await run(harness.ctx, {
      targetId: "desk",
      file: SELECTOR,
    })
    expect(result.status).toBe("ok")
    expect(result.file).toBe(SELECTOR)
    expect(harness.openCalls).toEqual([
      {
        targetId: "desk",
        file: SELECTOR,
        maxBytes: TRANSCRIBE_MAX_RECORDING_BYTES + 1,
      },
    ])
  })

  it("rejects malformed artifact selectors before opening anything", async () => {
    const harness = makeHarness()
    const inputs = [
      "artifact:",
      "artifact:not-a-uuid",
      "artifact:123e4567-e89b-42d3-a456-42661417400",
      "artifact:123e4567-e89b-42d3-a456-426614174000/extra.m4a",
      "artifact:123e4567-e89b-42d3-a456-426614174000/..",
      "artifact:zzzz4567-e89b-42d3-a456-426614174000",
    ]
    for (const file of inputs) {
      await expect(run(harness.ctx, { targetId: "desk", file })).rejects.toBeInstanceOf(
        ToolInputError
      )
    }
    expect(harness.openCalls).toEqual([])
    expect(harness.execCalls).toEqual([])
  })
})

describe("local_transcribe_recording serialized size bound", () => {
  it("keeps the serialized result under 256 KiB for worst-case escaped segment text, with fuller text in the artifact", async () => {
    // Control characters JSON-escape to six bytes each, and the result
    // repeats segment text in both transcript and segments.
    const segmentText = "\u0001".repeat(700)
    const many = Array.from({ length: 120 }, (_, index) => ({
      offsets: { from: index * 10, to: index * 10 + 5 },
      text: segmentText,
    }))
    const harness = makeHarness({ whisperJson: { transcription: many } })

    const result = await run(harness.ctx, {
      targetId: "desk",
      file: "meeting.m4a",
      publishArtifact: true,
    })

    const serialized = Buffer.byteLength(JSON.stringify(result), "utf8")
    expect(serialized).toBeLessThan(256 * 1024)
    expect(serialized).toBeLessThanOrEqual(TRANSCRIBE_MAX_SERIALIZED_BYTES)
    expect(result.segments.length).toBeLessThan(120)
    expect(result.transcript).toBe(
      result.segments.map((segment) => segment.text).join(" ")
    )
    expect(result.warnings.join(" ")).toContain(
      "truncated to fit the result size limit; the full transcript is in the published artifact"
    )
    // The artifact carries the fuller text: all 120 segments.
    expect(harness.publishCalls).toHaveLength(1)
    expect(harness.publishCalls[0]?.bytes.toString("utf8")).toBe(
      Array.from({ length: 120 }, () => segmentText).join(" ")
    )
  })

  it("still bounds the serialized result when no artifact is published", async () => {
    const segmentText = "\u0001".repeat(700)
    const many = Array.from({ length: 120 }, (_, index) => ({
      offsets: { from: index * 10, to: index * 10 + 5 },
      text: segmentText,
    }))
    const harness = makeHarness({ whisperJson: { transcription: many } })

    const result = await run(harness.ctx, {
      targetId: "desk",
      file: "meeting.m4a",
    })

    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThan(
      256 * 1024
    )
    expect(result.warnings.join(" ")).toContain(
      "truncated to fit the result size limit."
    )
    expect(result.warnings.join(" ")).not.toContain("published artifact")
    expect(harness.publishCalls).toEqual([])
  })
})
