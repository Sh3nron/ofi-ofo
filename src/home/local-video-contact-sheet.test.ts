import { spawnSync } from "node:child_process"
import { mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { expect, it, vi } from "vitest"
import { execFile } from "../exec.ts"
import type { ExecResult, ToolContext } from "../types.ts"
import { tool } from "./local-video-contact-sheet.ts"
import { WORKSPACE_MAX_OPEN_BYTES } from "./workspace.ts"

const input = { targetId: "media", file: "footage/source.misleading", frameCount: 5 }
const mp4Header = Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex")
const jpeg = Buffer.from("ffd8ffe0112233ffd9", "hex")

function success(stdout = ""): ExecResult {
  return { code: 0, stdout, stderr: "", timedOut: false }
}

function harness(exec: ToolContext["exec"], bytes = mp4Header) {
  const open = vi.fn(async (_target: string, _file: string, _limit: number) => ({
    name: "source.misleading",
    bytes,
  }))
  const publish = vi.fn(async (_target: string, name: string, data: Uint8Array) => ({
    artifactId: "art-sheet",
    name,
    size: data.byteLength,
  }))
  const unexpected = () => { throw new Error("Unexpected call outside the scoped workspace") }
  const ctx: ToolContext = {
    exec: vi.fn(exec),
    now: () => 123,
    fetch: unexpected,
    devices: { adbDevices: unexpected, adbDevice: unexpected, homeAssistant: unexpected, status: unexpected },
    home: {
      targets: [{ kind: "workspace", id: "media", name: "Media", room: "Office" }],
      workspace: { open, publish, pick: unexpected },
      ha: { state: unexpected, service: unexpected, snapshot: unexpected },
      captureAndroid: unexpected,
      events: unexpected,
    },
  }
  return { ctx, open, publish }
}

it("renders staged bytes through fixed demuxers and publishes measured partial frame metadata", async () => {
  let tempDir = ""
  const { ctx, open, publish } = harness(async (command, args, options) => {
    expect(args).toEqual(expect.arrayContaining([
      "-protocol_whitelist", "file,pipe", "-format_whitelist", "mov", "-f", "mov",
      "-enable_drefs", "-use_absolute_path",
    ]))
    expect(args[args.indexOf("-enable_drefs") + 1]).toBe("0")
    expect(args[args.indexOf("-use_absolute_path") + 1]).toBe("0")
    expect(args).not.toContain(input.file)
    const stagedInput = command === "ffprobe" ? args.at(-1)! : args[args.indexOf("-i") + 1]!
    expect(path.basename(stagedInput)).toBe("input.bin")
    expect((await stat(stagedInput)).mode & 0o777).toBe(0o600)
    expect(await readFile(stagedInput)).toEqual(mp4Header)
    tempDir = path.dirname(stagedInput)
    expect((await stat(tempDir)).mode & 0o777).toBe(0o700)
    expect(options?.maxBytes).toBe(16 * 1024)

    if (command === "ffprobe") {
      expect(options?.timeoutMs).toBe(5000)
      return success('{"streams":[{"duration":"4.0"}],"format":{"duration":"12.0"}}')
    }
    expect(command).toBe("ffmpeg")
    expect(options?.timeoutMs).toBe(45000)
    const filters = args[args.indexOf("-vf") + 1]
    expect(filters).toContain("floor(t/0.800000)")
    expect(filters).toContain("tile=3x2:nb_frames=5")
    expect(args[args.indexOf("-frames:v") + 1]).toBe("1")
    expect(args[args.indexOf("-fs") + 1]).toBe(String(2 * 1024 * 1024))
    expect(args.at(-1)).toBe(path.join(tempDir, "sheet.jpg"))
    await writeFile(args.at(-1)!, jpeg)
    return success("frame:0 pts:0 pts_time:0\na=b\nframe:1 pts:920 pts_time:0.92\nframe:2 pts:NOPTS pts_time:NOPTS\n")
  })

  const result = await tool.run(ctx, input)
  expect(open).toHaveBeenCalledWith("media", input.file, WORKSPACE_MAX_OPEN_BYTES)
  expect(publish).toHaveBeenCalledOnce()
  expect(publish).toHaveBeenCalledWith("media", expect.stringMatching(/^video-contact-sheet-[\da-f-]+\.jpg$/), jpeg)
  expect(result).toMatchObject({
    artifactId: "art-sheet",
    sourceContainer: "mp4",
    durationSeconds: 4,
    sheet: { rows: 2, columns: 3, width: 976, height: 372, frameCount: 3, timestampsSeconds: [0, 0.92, null] },
    preview: { mimeType: "image/jpeg", data: jpeg.toString("base64"), capturedAt: 123 },
  })
  await expect(stat(tempDir)).rejects.toMatchObject({ code: "ENOENT" })
})

it("continues without ffprobe and omits inline previews above the image cap", async () => {
  const largerJpeg = Buffer.concat([jpeg.subarray(0, -2), Buffer.alloc(160 * 1024), jpeg.subarray(-2)])
  const { ctx, publish } = harness(async (command, args) => {
    if (command === "ffprobe") return { ...success(), code: 127 }
    expect(args[args.indexOf("-vf") + 1]).toContain("floor(t/1.000000)")
    await writeFile(args.at(-1)!, largerJpeg)
    return success("frame:0 pts:0 pts_time:0\n")
  })
  const result = await tool.run(ctx, { ...input, file: "art-source" })
  expect(result).toMatchObject({ durationSeconds: null, sheet: { frameCount: 1, timestampsSeconds: [0] } })
  expect(result).not.toHaveProperty("preview")
  expect(publish).toHaveBeenCalledWith("media", expect.any(String), largerJpeg)
})

it.each([
  { file: "file:///etc/passwd" },
  { file: "http:remote" },
  { file: "footage/../outside.mp4" },
  { file: "/outside.mp4" },
  { file: "C:\\outside.mp4" },
  { frameCount: 13 },
  { frameCount: 1.5 },
  { frameCount: "3" },
  { filter: "movie=/outside.mp4" },
])("rejects invalid input before opening a workspace file: %j", async (options) => {
  const { ctx, open, publish } = harness(async () => success())
  await expect(tool.run(ctx, { ...input, ...options })).rejects.toMatchObject({ code: "invalid" })
  expect(open).not.toHaveBeenCalled()
  expect(ctx.exec).not.toHaveBeenCalled()
  expect(publish).not.toHaveBeenCalled()
})

it.each([
  ["playlist", Buffer.from("#EXTM3U\n#EXTINF:2,\nfile:///etc/passwd\n"), "unsupported"],
  ["concat manifest", Buffer.from("ffconcat version 1.0\nfile /etc/passwd\n"), "unsupported"],
  ["oversized source", Buffer.alloc(WORKSPACE_MAX_OPEN_BYTES + 1), "too_large"],
] as const)("rejects %s without launching a process", async (_name, bytes, code) => {
  const { ctx, publish } = harness(async () => success(), bytes)
  await expect(tool.run(ctx, { ...input, file: "footage/video.mp4" })).rejects.toMatchObject({ code })
  expect(ctx.exec).not.toHaveBeenCalled()
  expect(publish).not.toHaveBeenCalled()
})

it.each([
  ["timeout", "timeout"],
  ["missing output", "invalid"],
  ["oversized output", "too_large"],
  ["truncated JPEG", "unavailable"],
] as const)("cleans up and never publishes after %s", async (failure, code) => {
  let tempDir = ""
  const { ctx, publish } = harness(async (command, args) => {
    if (command === "ffprobe") return success("{}")
    const output = args.at(-1)!
    tempDir = path.dirname(output)
    if (failure === "timeout") return { ...success(), timedOut: true }
    if (failure === "oversized output" || failure === "truncated JPEG") {
      await writeFile(output, jpeg.subarray(0, -2))
      if (failure === "oversized output") await truncate(output, 2 * 1024 * 1024 + 1)
    }
    return success("frame:0 pts:0 pts_time:0\n")
  })
  await expect(tool.run(ctx, input)).rejects.toMatchObject({ code })
  expect(publish).not.toHaveBeenCalled()
  await expect(stat(tempDir)).rejects.toMatchObject({ code: "ENOENT" })
})

const hasMediaTools = ["ffmpeg", "ffprobe"].every((command) => spawnSync(command, ["-version"]).status === 0)

it.skipIf(!hasMediaTools)("renders a generated video with real JPEG geometry and measured timestamps", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ofi-video-sheet-test-"))
  try {
    const videoPath = path.join(dir, "fixture.mp4")
    const fixture = await execFile("ffmpeg", [
      "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=128x96:rate=4:duration=3",
      "-c:v", "mpeg4", videoPath,
    ])
    expect(fixture.code, fixture.stderr).toBe(0)
    const video = await readFile(videoPath)
    const { ctx, publish } = harness(execFile, video)
    const result = await tool.run(ctx, input)
    expect(result).toMatchObject({
      sourceContainer: "mp4", durationSeconds: 3,
      sheet: { frameCount: 5, timestampsSeconds: [0, 0.75, 1.25, 2, 2.5] },
    })

    const jpegPath = path.join(dir, "output.jpg")
    await writeFile(jpegPath, publish.mock.calls[0]![2])
    const image = await execFile("ffprobe", [
      "-v", "error", "-show_entries", "stream=codec_name,width,height", "-of", "json", jpegPath,
    ])
    expect(image.code, image.stderr).toBe(0)
    expect(JSON.parse(image.stdout)).toEqual({ streams: [{ codec_name: "mjpeg", width: 976, height: 372 }] })

    const withoutProbe = harness(async (command, args, options) => {
      if (command === "ffprobe") return { ...success(), code: 127 }
      return execFile(command, args, options)
    }, video)
    await expect(tool.run(withoutProbe.ctx, { ...input, frameCount: 12 })).resolves.toMatchObject({
      durationSeconds: null,
      sheet: { rows: 4, frameCount: 3, timestampsSeconds: [0, 1, 2] },
    })
    expect(withoutProbe.publish).toHaveBeenCalledOnce()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 15000)
