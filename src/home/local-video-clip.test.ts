import { execFile, spawnSync } from "node:child_process"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"
import { execFile as gatewayExec } from "../exec.ts"
import type { ExecResult, ToolContext } from "../types.ts"
import { HomeToolError, type HomeTarget } from "./contract.ts"
import {
  LOCAL_VIDEO_FFMPEG_TIMEOUT_MS,
  LOCAL_VIDEO_MAX_DURATION_SECONDS,
  LOCAL_VIDEO_MAX_INPUT_BYTES,
  LOCAL_VIDEO_MAX_OUTPUT_BYTES,
  buildFfmpegArgs,
  buildPublishedName,
  detectVideoContainer,
  formatClipSeconds,
  mp4DurationSeconds,
  mp4HasMediaData,
  tool,
} from "./local-video-clip.ts"

const execFileAsync = promisify(execFile)
const hasFfmpeg =
  spawnSync("ffmpeg", ["-version"], { encoding: "utf8" }).status === 0

const tempRoots: string[] = []

afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  )
})

function box(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(payload.byteLength + 8, 0)
  header.write(type, 4, "ascii")
  return Buffer.concat([header, payload])
}

function validMp4(payloadBytes = 64): Buffer {
  const ftypPayload = Buffer.alloc(24)
  ftypPayload.write("isom", 0, "ascii")
  ftypPayload.write("iso2avc1mp41", 8, "ascii")
  return Buffer.concat([
    box("ftyp", ftypPayload),
    box("mdat", Buffer.alloc(payloadBytes, 0x61)),
  ])
}

function emptyMp4(): Buffer {
  const ftypPayload = Buffer.alloc(24)
  ftypPayload.write("isom", 0, "ascii")
  return Buffer.concat([box("ftyp", ftypPayload), box("mdat", Buffer.alloc(0))])
}

function ebmlBytes(kind: "mkv" | "webm"): Buffer {
  const header = Buffer.alloc(64, 0)
  header.set([0x1a, 0x45, 0xdf, 0xa3], 0)
  header.write(kind === "webm" ? "webm" : "matroska", 16, "ascii")
  return header
}

interface ExecCall {
  command: string
  args: string[]
  options?: Parameters<ToolContext["exec"]>[2]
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

type ExecBehavior = (
  call: ExecCall
) => Promise<ExecResult> | ExecResult

function makeCtx(
  options: {
    sourceBytes?: Uint8Array
    sourceName?: string
    execBehavior?: ExecBehavior
    publishBehavior?: (
      call: PublishCall
    ) => Promise<{ artifactId: string; name: string; size: number }> | { artifactId: string; name: string; size: number }
    openBehavior?: (call: OpenCall) => Promise<{ name: string; bytes: Buffer }> | { name: string; bytes: Buffer }
    targets?: HomeTarget[]
    withHome?: boolean
    withWorkspace?: boolean
    withExec?: boolean
  } = {}
): {
  ctx: ToolContext
  execCalls: ExecCall[]
  openCalls: OpenCall[]
  publishCalls: PublishCall[]
  fetchCalls: unknown[]
  observed: { inputExists: boolean; inputSize: number; inputMode: number; tempDir: string }
} {
  const execCalls: ExecCall[] = []
  const openCalls: OpenCall[] = []
  const publishCalls: PublishCall[] = []
  const fetchCalls: unknown[] = []
  const observed = { inputExists: false, inputSize: -1, inputMode: -1, tempDir: "" }
  const sourceBytes = options.sourceBytes ?? validMp4(128)

  const execImpl: ToolContext["exec"] = async (command, args, execOptions) => {
    const call: ExecCall = { command, args: [...args], options: execOptions }
    execCalls.push(call)
    const inputPath = args[args.indexOf("-i") + 1] ?? ""
    const outputPath = args[args.length - 1] ?? ""
    observed.tempDir = path.dirname(outputPath)
    try {
      const inputStat = await stat(inputPath)
      observed.inputExists = true
      observed.inputSize = inputStat.size
      observed.inputMode = inputStat.mode & 0o777
    } catch {
      observed.inputExists = false
    }
    if (options.execBehavior) {
      return options.execBehavior(call)
    }
    await writeFile(outputPath, validMp4())
    return { code: 0, stdout: "", stderr: "", timedOut: false }
  }

  const workspace = {
    open: async (targetId: string, file: string, maxBytes: number) => {
      const call = { targetId, file, maxBytes }
      openCalls.push(call)
      if (options.openBehavior) return options.openBehavior(call)
      return {
        name: options.sourceName ?? "source.mp4",
        bytes: Buffer.from(sourceBytes),
      }
    },
    publish: async (targetId: string, name: string, bytes: Uint8Array) => {
      const call: PublishCall = { targetId, name, bytes: Buffer.from(bytes) }
      publishCalls.push(call)
      if (options.publishBehavior) return options.publishBehavior(call)
      return { artifactId: "art-123", name, size: bytes.byteLength }
    },
    pick: async () => {
      throw new Error("not used by local_video_clip")
    },
  }

  const targets: HomeTarget[] = options.targets ?? [
    {
      id: "media-ws",
      name: "Media workspace",
      room: "Office",
      kind: "workspace",
    },
  ]

  const ctx = {
    devices: {
      adbDevices: () => [],
      adbDevice: () => null,
      homeAssistant: () => null,
      status: () => [],
    },
    fetch: (async (input: unknown) => {
      fetchCalls.push(input)
      throw new Error("local_video_clip must not use the network")
    }) as unknown as typeof fetch,
    now: () => Date.now(),
    ...(options.withExec === false ? {} : { exec: execImpl }),
    ...(options.withHome === false
      ? {}
      : {
          home: {
            targets,
            ha: {
              state: async () => {
                throw new Error("unused")
              },
              service: async () => {
                throw new Error("unused")
              },
              snapshot: async () => {
                throw new Error("unused")
              },
            },
            captureAndroid: async () => {
              throw new Error("unused")
            },
            events: () => ({ events: [], connected: false, gapSince: null }),
            ...(options.withWorkspace === false ? {} : { workspace }),
          },
        }),
  } as unknown as ToolContext

  return { ctx, execCalls, openCalls, publishCalls, fetchCalls, observed }
}

async function expectHomeError(
  promise: Promise<unknown>,
  code: string,
  pattern?: RegExp
): Promise<HomeToolError> {
  let caught: unknown
  try {
    await promise
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(HomeToolError)
  const homeError = caught as HomeToolError
  expect(homeError.code).toBe(code)
  if (pattern) expect(homeError.message).toMatch(pattern)
  return homeError
}

const validInput = {
  targetId: "media-ws",
  file: "clips/holiday.mp4",
  startSeconds: 1.25,
  durationSeconds: 2.5,
}

describe("local_video_clip registration", () => {
  it("is a write tool scoped to workspace targets with bounded fields", () => {
    expect(tool.name).toBe("local_video_clip")
    expect(tool.effect).toBe("write")
    expect(tool.tags).toEqual(["workspace"])
    expect(tool.description).toMatch(/at most 30 seconds/)
    expect(tool.description).toMatch(/16 MiB/)
    expect(tool.description).toMatch(/nothing is uploaded to the internet/)
    expect(tool.description).toMatch(/file\/pipe/)
    const schema = tool.inputSchema as {
      additionalProperties?: unknown
      required?: string[]
      properties?: Record<string, { maximum?: number }>
    }
    expect(schema.additionalProperties).toBe(false)
    expect(schema.required).toEqual(["targetId", "file", "durationSeconds"])
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual([
      "durationSeconds",
      "file",
      "startSeconds",
      "targetId",
    ])
    expect(schema.properties?.durationSeconds?.maximum).toBe(
      LOCAL_VIDEO_MAX_DURATION_SECONDS
    )
    expect(LOCAL_VIDEO_MAX_OUTPUT_BYTES).toBe(16 * 1024 * 1024)
    expect(LOCAL_VIDEO_FFMPEG_TIMEOUT_MS).toBeLessThan(120_000)
  })
})

describe("buildFfmpegArgs", () => {
  it("composes the fixed bounded command with file/pipe protocols only", () => {
    const args = buildFfmpegArgs({
      inputPath: "/private/generated/input.bin",
      outputPath: "/private/generated/output.mp4",
      startSeconds: 1.25,
      durationSeconds: 2.5,
    })
    expect(args[0]).toBe("-hide_banner")
    expect(args).toContain("-nostdin")
    const whitelist = args.indexOf("-protocol_whitelist")
    expect(args[whitelist + 1]).toBe("file,pipe")
    const inputIndex = args.indexOf("-i")
    expect(whitelist).toBeLessThan(inputIndex)
    expect(args[inputIndex - 2]).toBe("-ss")
    expect(args[inputIndex - 1]).toBe("1.250")
    expect(args[inputIndex + 1]).toBe("/private/generated/input.bin")
    const durationIndex = args.indexOf("-t")
    expect(durationIndex).toBeGreaterThan(inputIndex)
    expect(args[durationIndex + 1]).toBe("2.500")
    expect(args).toContain("libx264")
    expect(args).toContain("aac")
    expect(args[args.indexOf("-f") + 1]).toBe("mp4")
    expect(args[args.length - 1]).toBe("/private/generated/output.mp4")
    expect(args.join(" ")).not.toMatch(/https?:|\/\/|;|\|/)
  })

  it("rejects out-of-range ranges directly", () => {
    expect(() =>
      buildFfmpegArgs({
        inputPath: "/tmp/in.bin",
        outputPath: "/tmp/out.mp4",
        startSeconds: 0,
        durationSeconds: 30.001,
      })
    ).toThrow(HomeToolError)
    expect(() =>
      buildFfmpegArgs({
        inputPath: "/tmp/in.bin",
        outputPath: "/tmp/out.mp4",
        startSeconds: -1,
        durationSeconds: 1,
      })
    ).toThrow(HomeToolError)
    expect(formatClipSeconds(0)).toBe("0.000")
    expect(formatClipSeconds(1.5)).toBe("1.500")
  })

  it("builds a safe published name without path separators", () => {
    const name = buildPublishedName("/somewhere/My Holiday 2024.mkv", 1.5, 2)
    expect(name).toMatch(/^My-Holiday-2024-clip-1p500-2p000s-[0-9a-f]{8}\.mp4$/)
    expect(name).not.toContain("/")
    expect(buildPublishedName("", 0, 1)).toMatch(/^video-clip-/)
  })
})

describe("detectVideoContainer", () => {
  it("accepts common containers by actual bytes", () => {
    const mp4 = validMp4()
    expect(detectVideoContainer(mp4)).toBe("mp4")

    const mov = Buffer.alloc(32)
    mov.writeUInt32BE(24, 0)
    mov.write("ftypqt  ", 4, "ascii")
    expect(detectVideoContainer(mov)).toBe("mov")

    const m4v = Buffer.alloc(32)
    m4v.write("ftypM4V ", 4, "ascii")
    expect(detectVideoContainer(m4v)).toBe("m4v")

    const threeGp = Buffer.alloc(32)
    threeGp.write("ftyp3gp4", 4, "ascii")
    expect(detectVideoContainer(threeGp)).toBe("3gp")

    expect(detectVideoContainer(ebmlBytes("mkv"))).toBe("mkv")
    expect(detectVideoContainer(ebmlBytes("webm"))).toBe("webm")

    const avi = Buffer.alloc(32)
    avi.write("RIFF", 0, "ascii")
    avi.write("AVI ", 8, "ascii")
    expect(detectVideoContainer(avi)).toBe("avi")

    const ts = Buffer.alloc(400)
    ts[0] = 0x47
    ts[188] = 0x47
    expect(detectVideoContainer(ts)).toBe("mpeg-ts")

    const flv = Buffer.alloc(16)
    flv.set([0x46, 0x4c, 0x56, 0x01], 0)
    expect(detectVideoContainer(flv)).toBe("flv")

    const asf = Buffer.alloc(32)
    Buffer.from("3026b2758ff66d119d0100a0c91e6c8c", "hex").copy(asf, 0)
    expect(detectVideoContainer(asf)).toBe("asf")

    const mpeg = Buffer.alloc(16)
    mpeg.set([0x00, 0x00, 0x01, 0xba], 0)
    expect(detectVideoContainer(mpeg)).toBe("mpeg")

    const ogg = Buffer.alloc(32)
    ogg.write("OggS", 0, "ascii")
    expect(detectVideoContainer(ogg)).toBe("ogg")
  })

  it("rejects text and short inputs regardless of any claimed extension", () => {
    expect(detectVideoContainer(Buffer.from("just some text, not video"))).toBeNull()
    expect(detectVideoContainer(Buffer.from("tiny"))).toBeNull()
    expect(detectVideoContainer(Buffer.alloc(0))).toBeNull()
  })

  it("distinguishes an MP4 with media from an empty ffmpeg output", () => {
    expect(mp4HasMediaData(validMp4())).toBe(true)
    expect(mp4HasMediaData(emptyMp4())).toBe(false)
    expect(mp4HasMediaData(validMp4().subarray(0, 20))).toBe(false)
    expect(mp4HasMediaData(Buffer.from("not an mp4 at all........"))).toBe(false)
  })

  it("reads the actual duration from an mvhd box", () => {
    const mvhdPayload = Buffer.alloc(20)
    mvhdPayload.writeUInt32BE(1000, 12)
    mvhdPayload.writeUInt32BE(1500, 16)
    const withMoov = Buffer.concat([
      validMp4(),
      box("moov", box("mvhd", mvhdPayload)),
    ])
    expect(mp4DurationSeconds(withMoov)).toBe(1.5)
    expect(mp4DurationSeconds(validMp4())).toBeNull()
  })
})

describe("local_video_clip mocked success", () => {
  it("opens the scoped workspace file, clips via generated temp paths, and publishes an identifier only", async () => {
    const source = ebmlBytes("mkv")
    const { ctx, execCalls, openCalls, publishCalls, fetchCalls, observed } =
      makeCtx({
        sourceBytes: source,
        sourceName: "My Holiday.MP4",
      })
    const result = (await tool.run(ctx, {
      ...validInput,
      file: "travel/holiday.mp4",
    })) as Record<string, unknown>

    expect(openCalls).toEqual([
      {
        targetId: "media-ws",
        file: "travel/holiday.mp4",
        maxBytes: LOCAL_VIDEO_MAX_INPUT_BYTES,
      },
    ])
    expect(execCalls).toHaveLength(1)
    expect(execCalls[0]?.command).toBe("ffmpeg")
    expect(execCalls[0]?.options?.timeoutMs).toBe(LOCAL_VIDEO_FFMPEG_TIMEOUT_MS)
    expect(execCalls[0]?.options?.timeoutMs).toBeLessThan(120_000)
    const args = execCalls[0]?.args ?? []
    expect(args[args.indexOf("-protocol_whitelist") + 1]).toBe("file,pipe")
    expect(args[args.indexOf("-ss") + 1]).toBe("1.250")
    expect(args[args.indexOf("-t") + 1]).toBe("2.500")
    // Generated private paths only: caller file name never reaches ffmpeg,
    // the staged input existed with the source size and owner-only mode.
    expect(args.join(" ")).not.toContain("holiday.mp4")
    expect(path.basename(args[args.indexOf("-i") + 1] ?? "")).toBe("input.bin")
    expect(path.basename(args[args.length - 1] ?? "")).toBe("output.mp4")
    expect(path.basename(observed.tempDir)).toMatch(/^ofi-local-video-clip-/)
    expect(observed.inputExists).toBe(true)
    expect(observed.inputSize).toBe(source.byteLength)
    expect(observed.inputMode).toBe(0o600)
    await expect(stat(args[args.indexOf("-i") + 1] ?? "")).rejects.toThrow()

    expect(publishCalls).toHaveLength(1)
    expect(publishCalls[0]?.targetId).toBe("media-ws")
    expect(publishCalls[0]?.name).toMatch(
      /^My-Holiday-clip-1p250-2p500s-[0-9a-f]{8}\.mp4$/
    )
    expect(publishCalls[0]?.bytes.equals(validMp4())).toBe(true)
    expect(fetchCalls).toHaveLength(0)

    expect(result).toMatchObject({
      targetId: "media-ws",
      status: "published",
      published: true,
      artifactId: "art-123",
      artifact: {
        artifactId: "art-123",
        name: publishCalls[0]?.name,
        size: validMp4().byteLength,
      },
      sourceContainer: "mkv",
      sourceBytes: source.byteLength,
      clip: {
        startSeconds: 1.25,
        durationSeconds: 2.5,
        requestedDurationSeconds: 2.5,
        container: "mp4",
        bytes: validMp4().byteLength,
      },
    })
    const json = JSON.stringify(result)
    expect(json.length).toBeLessThan(1000)
    expect(json).not.toContain(validMp4().toString("base64"))
    expect(json).not.toContain("data:")
  })

  it("defaults startSeconds to 0 and accepts exactly 30 seconds", async () => {
    const { ctx, execCalls } = makeCtx()
    const result = (await tool.run(ctx, {
      targetId: "media-ws",
      file: "a.mp4",
      durationSeconds: 30,
    })) as Record<string, unknown>
    const args = execCalls[0]?.args ?? []
    expect(args[args.indexOf("-ss") + 1]).toBe("0.000")
    expect(args[args.indexOf("-t") + 1]).toBe("30.000")
    expect(result.clip).toMatchObject({ startSeconds: 0, durationSeconds: 30 })
  })
})

describe("local_video_clip input validation", () => {
  it("rejects URLs, commands, filters and extra arguments before any I/O", async () => {
    const { ctx, execCalls, openCalls, publishCalls } = makeCtx()
    const extras: Array<Record<string, unknown>> = [
      { url: "https://evil.example/movie.mp4" },
      { sourceUrl: "https://evil.example/movie.mp4" },
      { command: "ffmpeg -i x" },
      { args: ["-i", "x"] },
      { filter: "scale=1:1" },
      { outputPath: "/tmp/out.mp4" },
    ]
    for (const extra of extras) {
      await expectHomeError(
        tool.run(ctx, { ...validInput, ...extra }),
        "invalid",
        /URLs, absolute paths, ffmpeg arguments, filters and commands are not accepted/
      )
    }
    expect(openCalls).toHaveLength(0)
    expect(execCalls).toHaveLength(0)
    expect(publishCalls).toHaveLength(0)
  })

  it("rejects URL, absolute and traversal file references before opening", async () => {
    const { ctx, execCalls, openCalls } = makeCtx()
    const badFiles = [
      "https://evil.example/movie.mp4",
      "http://evil.example/movie.mp4",
      "/srv/media/movie.mp4",
      "../movie.mp4",
      "clips/../../movie.mp4",
      "clips\\movie.mp4",
      "C:\\movie.mp4",
    ]
    for (const file of badFiles) {
      await expectHomeError(
        tool.run(ctx, { ...validInput, file }),
        "invalid",
        /workspace-relative/
      )
    }
    for (const file of ["", "   "]) {
      await expectHomeError(
        tool.run(ctx, { ...validInput, file }),
        "invalid",
        /file is required/
      )
    }
    expect(openCalls).toHaveLength(0)
    expect(execCalls).toHaveLength(0)
  })

  it("rejects out-of-range times and missing fields", async () => {
    const { ctx, execCalls, openCalls } = makeCtx()
    const bad: Array<Record<string, unknown>> = [
      { ...validInput, durationSeconds: 30.001 },
      { ...validInput, durationSeconds: 31 },
      { ...validInput, durationSeconds: 0 },
      { ...validInput, durationSeconds: -1 },
      { ...validInput, startSeconds: -0.5 },
      { ...validInput, startSeconds: Number.NaN },
      { targetId: "media-ws", file: "a.mp4" },
      { file: "a.mp4", durationSeconds: 1 },
      { targetId: "media-ws", durationSeconds: 1 },
    ]
    for (const input of bad) {
      await expectHomeError(tool.run(ctx, input), "invalid")
    }
    expect(openCalls).toHaveLength(0)
    expect(execCalls).toHaveLength(0)
  })

  it("only uses an allowlisted workspace target and configured transports", async () => {
    const unknown = makeCtx()
    await expectHomeError(
      tool.run(unknown.ctx, { ...validInput, targetId: "nope" }),
      "unavailable",
      /not available/
    )

    const entityOnly = makeCtx({
      targets: [
        {
          id: "media-ws",
          name: "Lamp",
          room: "Office",
          kind: "entity",
          entityId: "light.office",
        } as HomeTarget,
      ],
    })
    await expectHomeError(tool.run(entityOnly.ctx, validInput), "unavailable")

    const noHome = makeCtx({ withHome: false })
    await expectHomeError(
      tool.run(noHome.ctx, validInput),
      "unavailable",
      /not configured/
    )

    const noWorkspace = makeCtx({ withWorkspace: false })
    await expectHomeError(
      tool.run(noWorkspace.ctx, validInput),
      "unavailable",
      /Workspace access is not configured/
    )
    expect(noWorkspace.openCalls).toHaveLength(0)

    const noExec = makeCtx({ withExec: false })
    await expectHomeError(
      tool.run(noExec.ctx, validInput),
      "unavailable",
      /No local command transport/
    )
    expect(noExec.openCalls).toHaveLength(0)
    expect(unknown.execCalls).toHaveLength(0)
    expect(unknown.publishCalls).toHaveLength(0)
  })
})

describe("local_video_clip source failures", () => {
  it("reports a missing workspace source accurately without running ffmpeg", async () => {
    const failure = new Error("ENOENT: no such file") as Error & { code?: string }
    failure.code = "ENOENT"
    const { ctx, execCalls, publishCalls } = makeCtx({
      openBehavior: () => {
        throw failure
      },
    })
    const error = await expectHomeError(
      tool.run(ctx, validInput),
      "unavailable",
      /not available from the workspace target/
    )
    expect(error.message).not.toContain("holiday.mp4")
    expect(execCalls).toHaveLength(0)
    expect(publishCalls).toHaveLength(0)
  })

  it("propagates workspace too_large errors for oversized sources", async () => {
    const { ctx, execCalls } = makeCtx({
      openBehavior: () => {
        throw new HomeToolError("too_large", "source exceeds workspace limit")
      },
    })
    await expectHomeError(tool.run(ctx, validInput), "too_large", /exceeds/)
    expect(execCalls).toHaveLength(0)
  })

  it("rejects empty and oversized sources before ffmpeg", async () => {
    const empty = makeCtx({ sourceBytes: Buffer.alloc(0) })
    await expectHomeError(
      tool.run(empty.ctx, validInput),
      "invalid",
      /empty/
    )
    expect(empty.execCalls).toHaveLength(0)

    const oversized = makeCtx({
      sourceBytes: Buffer.alloc(LOCAL_VIDEO_MAX_INPUT_BYTES + 1),
    })
    await expectHomeError(
      tool.run(oversized.ctx, validInput),
      "too_large",
      new RegExp(`${LOCAL_VIDEO_MAX_INPUT_BYTES + 1} bytes`)
    )
    expect(oversized.execCalls).toHaveLength(0)
    expect(oversized.publishCalls).toHaveLength(0)
  })

  it("rejects non-video bytes by content even with a video extension", async () => {
    const { ctx, execCalls, publishCalls } = makeCtx({
      sourceBytes: Buffer.from("<html>not a video</html>.........."),
      sourceName: "movie.mkv",
    })
    await expectHomeError(
      tool.run(ctx, { ...validInput, file: "movie.mkv" }),
      "unsupported",
      /extension is ignored/
    )
    expect(execCalls).toHaveLength(0)
    expect(publishCalls).toHaveLength(0)
  })
})

describe("local_video_clip ffmpeg failures", () => {
  it("reports corrupt sources as invalid without leaking temp paths", async () => {
    const { ctx, publishCalls } = makeCtx({
      execBehavior: () => ({
        code: 1,
        stdout: "",
        stderr:
          "Invalid data found when processing input\n/private/tmp/ofi-local-video-clip-secret/input.bin",
        timedOut: false,
      }),
    })
    const error = await expectHomeError(
      tool.run(ctx, validInput),
      "invalid",
      /could not decode/
    )
    expect(error.message).not.toContain("ofi-local-video-clip-secret")
    expect(error.message).not.toContain("input.bin")
    expect(publishCalls).toHaveLength(0)
  })

  it("reports missing ffmpeg and missing libx264 as unavailable", async () => {
    const missing = makeCtx({
      execBehavior: () => ({
        code: 127,
        stdout: "",
        stderr: "spawn ffmpeg ENOENT",
        timedOut: false,
      }),
    })
    await expectHomeError(
      tool.run(missing.ctx, validInput),
      "unavailable",
      /ffmpeg is not available/
    )
    expect(missing.publishCalls).toHaveLength(0)

    const thrown = makeCtx({
      execBehavior: () => {
        const error = new Error("spawn ffmpeg ENOENT") as Error & { code?: string }
        error.code = "ENOENT"
        throw error
      },
    })
    await expectHomeError(
      tool.run(thrown.ctx, validInput),
      "unavailable",
      /ffmpeg is not available/
    )

    const noEncoder = makeCtx({
      execBehavior: () => ({
        code: 1,
        stdout: "",
        stderr: "Unknown encoder 'libx264'",
        timedOut: false,
      }),
    })
    await expectHomeError(
      tool.run(noEncoder.ctx, validInput),
      "unavailable",
      /lacks the libx264 encoder/
    )
    expect(noEncoder.publishCalls).toHaveLength(0)
  })

  it("reports ffmpeg timeouts within the gateway deadline and publishes nothing", async () => {
    const { ctx, execCalls, publishCalls } = makeCtx({
      execBehavior: () => ({ code: 124, stdout: "", stderr: "", timedOut: true }),
    })
    await expectHomeError(
      tool.run(ctx, validInput),
      "timeout",
      /did not finish clipping within 60s/
    )
    expect(execCalls[0]?.options?.timeoutMs).toBeLessThan(120_000)
    expect(publishCalls).toHaveLength(0)
  })

  it("reports a successful ffmpeg run that produced no file", async () => {
    const { ctx, publishCalls } = makeCtx({
      execBehavior: () => ({ code: 0, stdout: "", stderr: "", timedOut: false }),
    })
    await expectHomeError(
      tool.run(ctx, validInput),
      "unavailable",
      /without producing a clip file/
    )
    expect(publishCalls).toHaveLength(0)
  })

  it("reports an empty range (start past the end) without publishing", async () => {
    const { ctx, publishCalls } = makeCtx({
      execBehavior: async (call) => {
        await writeFile(call.args[call.args.length - 1] ?? "", emptyMp4())
        return { code: 0, stdout: "", stderr: "", timedOut: false }
      },
    })
    await expectHomeError(
      tool.run(ctx, { ...validInput, startSeconds: 10 }),
      "invalid",
      /produced no video frames/
    )
    expect(publishCalls).toHaveLength(0)
  })

  it("rejects output above 16 MiB with its actual size and publishes nothing", async () => {
    const oversized = Buffer.alloc(LOCAL_VIDEO_MAX_OUTPUT_BYTES + 1, 0x61)
    validMp4().copy(oversized, 0)
    const { ctx, publishCalls } = makeCtx({
      execBehavior: async (call) => {
        await writeFile(call.args[call.args.length - 1] ?? "", oversized)
        return { code: 0, stdout: "", stderr: "", timedOut: false }
      },
    })
    await expectHomeError(
      tool.run(ctx, validInput),
      "too_large",
      new RegExp(
        `${LOCAL_VIDEO_MAX_OUTPUT_BYTES + 1} bytes; the limit is ${LOCAL_VIDEO_MAX_OUTPUT_BYTES} bytes \\(16 MiB\\)`
      )
    )
    expect(publishCalls).toHaveLength(0)
  })
})

describe("local_video_clip publish failures", () => {
  it("reports publish failures without an artifact identifier", async () => {
    const { ctx, publishCalls } = makeCtx({
      publishBehavior: () => {
        throw new Error("workspace disk full at /secret/path")
      },
    })
    const error = await expectHomeError(
      tool.run(ctx, validInput),
      "unavailable",
      /could not publish/
    )
    expect(error.message).not.toContain("/secret/path")
    expect(publishCalls).toHaveLength(1)
  })

  it("rejects a publish result without an artifactId", async () => {
    const { ctx } = makeCtx({
      publishBehavior: (_call) => ({
        artifactId: "",
        name: "clip.mp4",
        size: 1,
      }),
    })
    await expectHomeError(
      tool.run(ctx, validInput),
      "unavailable",
      /without returning an artifact identifier/
    )
  })
})

describe.skipIf(!hasFfmpeg)("local_video_clip real ffmpeg fixture", () => {
  it("clips a generated video locally and rejects a range past its end", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ofi-video-clip-test-"))
    tempRoots.push(root)
    const sourcePath = path.join(root, "source.mp4")
    await execFileAsync("ffmpeg", [
      "-nostdin",
      "-y",
      "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=10",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-shortest",
      sourcePath,
    ])
    const sourceBytes = await readFile(sourcePath)
    expect(detectVideoContainer(sourceBytes)).toBe("mp4")

    const publishCalls: PublishCall[] = []
    const fetchCalls: unknown[] = []
    const ctx = {
      devices: {
        adbDevices: () => [],
        adbDevice: () => null,
        homeAssistant: () => null,
        status: () => [],
      },
      exec: gatewayExec,
      fetch: (async (input: unknown) => {
        fetchCalls.push(input)
        throw new Error("must not use network")
      }) as unknown as typeof fetch,
      now: () => Date.now(),
      home: {
        targets: [
          {
            id: "media-ws",
            name: "Media workspace",
            room: "Office",
            kind: "workspace",
          },
        ],
        ha: {
          state: async () => {
            throw new Error("unused")
          },
          service: async () => {
            throw new Error("unused")
          },
          snapshot: async () => {
            throw new Error("unused")
          },
        },
        captureAndroid: async () => {
          throw new Error("unused")
        },
        events: () => ({ events: [], connected: false, gapSince: null }),
        workspace: {
          open: async () => ({ name: "source.mp4", bytes: sourceBytes }),
          publish: async (
            targetId: string,
            name: string,
            bytes: Uint8Array
          ) => {
            publishCalls.push({ targetId, name, bytes: Buffer.from(bytes) })
            return { artifactId: "real-artifact-1", name, size: bytes.byteLength }
          },
          pick: async () => {
            throw new Error("unused")
          },
        },
      },
    } as unknown as ToolContext

    const result = (await tool.run(ctx, {
      targetId: "media-ws",
      file: "source.mp4",
      startSeconds: 0.5,
      durationSeconds: 1,
    })) as Record<string, unknown>

    expect(fetchCalls).toHaveLength(0)
    expect(publishCalls).toHaveLength(1)
    const published = publishCalls[0]?.bytes ?? Buffer.alloc(0)
    expect(published.byteLength).toBeGreaterThan(1000)
    expect(published.byteLength).toBeLessThanOrEqual(LOCAL_VIDEO_MAX_OUTPUT_BYTES)
    expect(published.subarray(4, 8).toString("ascii")).toBe("ftyp")
    expect(mp4HasMediaData(published)).toBe(true)
    expect(result).toMatchObject({
      targetId: "media-ws",
      artifactId: "real-artifact-1",
      sourceContainer: "mp4",
      clip: { startSeconds: 0.5, durationSeconds: 1, container: "mp4" },
    })
    expect(JSON.stringify(result).length).toBeLessThan(1000)

    await expectHomeError(
      tool.run(ctx, {
        targetId: "media-ws",
        file: "source.mp4",
        startSeconds: 10,
        durationSeconds: 1,
      }),
      "invalid",
      /produced no video frames/
    )
    expect(publishCalls).toHaveLength(1)
  })
})
