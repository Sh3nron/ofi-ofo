import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, expect, it, vi } from "vitest"
import { execFileBytes } from "../exec.ts"
import { ToolInputError } from "../tools/validate.ts"
import type { AdbDevice, ToolContext } from "../types.ts"
import { tool } from "./android-import-photos.ts"
import { HomeToolError } from "./contract.ts"
import type { HomeTarget, WorkspaceAccess } from "./contract.ts"

const DEVICE: AdbDevice = {
  id: "dev_phone",
  name: "Phone",
  host: "192.0.2.5",
  port: 3333,
  serial: "192.0.2.5:3333",
  allowPackages: [],
  createdAt: 0,
}
const WORKSPACE: Extract<HomeTarget, { kind: "workspace" }> & { photoDeviceId?: string } = {
  id: "workspace",
  name: "Workspace",
  room: "Office",
  kind: "workspace",
  photoDeviceId: DEVICE.id,
}
const BROWSE = { targetId: WORKSPACE.id, action: "browse" }
const IMPORT = { targetId: WORKSPACE.id, action: "import" }
const JPEG = Buffer.from("ffd8ffe08000cafe", "hex")
const PNG = Buffer.from("89504e470d0a1a0a80ff", "hex")
const PHOTO_LIMIT = 7 * 1024 * 1024
const LIST_LIMIT = 256 * 1024

function adbResult(stdout = Buffer.alloc(0), code = 0, stderr = "", timedOut = false) {
  return { stdout, code, stderr, timedOut }
}

function packet(photo: Buffer, size = photo.length) {
  return Buffer.concat([Buffer.from(`${size}\0`), photo])
}

function setup(targets: HomeTarget[] = [WORKSPACE], devices = [DEVICE]) {
  const execBytes = vi.fn<typeof execFileBytes>()
  const publish = vi.fn<WorkspaceAccess["publish"]>(async (_target, name, bytes) => ({
    artifactId: `artifact-${name}`,
    name,
    size: bytes.byteLength,
  }))
  const ctx = {
    home: { targets, workspace: { publish } },
    devices: { adbDevices: () => devices },
    execBytes,
  } as unknown as ToolContext
  return { ctx, execBytes, publish }
}

describe("android_import_photos", () => {
  it("browses only matching camera names and flags the result limit", async () => {
    const { ctx, execBytes, publish } = setup()
    execBytes.mockResolvedValueOnce(adbResult(Buffer.from(
      "./IMG_1.JPG\0./nested/other.jpg\0./IMG_2.png\0./movie.mp4\0" +
      "./bad\nname.jpg\0./héic.jpg\0./IMG_3.jpeg\0./IMG_4.jpg\n\0"
    )))
    await expect(tool.run(ctx, { ...BROWSE, limit: 2 })).resolves.toEqual({
      targetId: WORKSPACE.id,
      names: ["IMG_1.JPG", "IMG_2.png"],
      truncated: true,
    })
    expect(execBytes).toHaveBeenCalledExactlyOnceWith(
      "adb",
      ["-s", DEVICE.serial, "shell", "-T", expect.stringContaining("find . -mindepth 1 -maxdepth 1 -type f -print0")],
      { maxBytes: LIST_LIMIT + 1, timeoutMs: 15_000 },
    )
    expect(publish).not.toHaveBeenCalled()
  })

  it("discards a partial record when the byte cap clips the listing", async () => {
    const { ctx, execBytes } = setup()
    const prefix = "./complete.png\0"
    const clipped = Buffer.from(prefix + "x".repeat(LIST_LIMIT - prefix.length - 5) + "x.jpg\0")
    execBytes.mockResolvedValueOnce(adbResult(clipped))
    await expect(tool.run(ctx, BROWSE)).resolves.toEqual({
      targetId: WORKSPACE.id,
      names: ["complete.png"],
      truncated: true,
    })
  })

  it("returns exact outcomes and publishes original bytes only into the source workspace", async () => {
    const { ctx, execBytes, publish } = setup()
    execBytes
      .mockResolvedValueOnce(adbResult(packet(JPEG)))
      .mockResolvedValueOnce(adbResult(Buffer.alloc(0), 42, "hidden device diagnostics"))
      .mockResolvedValueOnce(adbResult(packet(PNG)))
      .mockResolvedValueOnce(adbResult(packet(PNG)))
    publish.mockImplementationOnce(async (_target, name, bytes) => ({
      artifactId: "first",
      name,
      size: bytes.byteLength,
    }))
    publish.mockRejectedValueOnce(new HomeToolError("too_large", "That workspace is full."))
    await expect(tool.run(ctx, {
      ...IMPORT,
      names: ["first.jpg", "missing.jpg", "quota.png", "last.PNG"],
    })).resolves.toEqual({
      targetId: WORKSPACE.id,
      imported: [
        { artifactId: "first", name: "first.jpg", size: JPEG.length },
        { artifactId: "artifact-last.PNG", name: "last.PNG", size: PNG.length },
      ],
      errors: [
        { name: "missing.jpg", code: "unavailable", message: "The selected camera photo is not available." },
        { name: "quota.png", code: "too_large", message: "That workspace is full." },
      ],
    })
    expect(publish.mock.calls).toEqual([
      [WORKSPACE.id, "first.jpg", JPEG],
      [WORKSPACE.id, "quota.png", PNG],
      [WORKSPACE.id, "last.PNG", PNG],
    ])
    expect(execBytes.mock.calls.map(([, args]) => args[4]?.match(/name='([^']+)'/)?.[1]))
      .toEqual(["first.jpg", "missing.jpg", "quota.png", "last.PNG"])
  })

  it("rejects oversize, changed, empty and mismatched payloads before publishing", async () => {
    const { ctx, execBytes, publish } = setup()
    execBytes
      .mockResolvedValueOnce(adbResult(Buffer.alloc(0), 43))
      .mockResolvedValueOnce(adbResult(packet(Buffer.alloc(PHOTO_LIMIT + 1))))
      .mockResolvedValueOnce(adbResult(packet(JPEG, JPEG.length + 1)))
      .mockResolvedValueOnce(adbResult(packet(Buffer.alloc(0))))
      .mockResolvedValueOnce(adbResult(packet(JPEG)))
    await expect(tool.run(ctx, {
      ...IMPORT,
      names: ["large.jpg", "grew.jpg", "changed.jpg", "empty.jpg", "mismatch.png"],
    })).resolves.toMatchObject({
      imported: [],
      errors: [
        { name: "large.jpg", code: "too_large" },
        { name: "grew.jpg", code: "too_large" },
        { name: "changed.jpg", code: "unavailable" },
        { name: "empty.jpg", code: "unavailable" },
        { name: "mismatch.png", code: "unsupported" },
      ],
    })
    expect(publish).not.toHaveBeenCalled()
  })

  it("rejects unknown fields, unexpected actions and unsafe selections before any device work", async () => {
    const { ctx, execBytes } = setup()
    const invalid = [
      { ...BROWSE, serial: "caller-serial" },
      { ...BROWSE, names: ["image.png"] },
      { ...BROWSE, limit: "2" },
      { ...BROWSE, limit: 101 },
      { ...IMPORT, limit: 2, names: ["image.png"] },
      { ...IMPORT, names: [] },
      { ...IMPORT, names: ["image.png", "image.png"] },
      { ...IMPORT, names: Array.from({ length: 7 }, (_, i) => `photo${i}.jpg`) },
      { ...IMPORT, action: "pull", names: ["image.png"] },
      ...["../photo.jpg", "/photo.jpg", "dir/photo.png", "photo\\copy.png", "photo.jpg\n",
        "hello world.jpg", " photo.jpg", "photo'foo.png", "$(id).jpg", "-photo.png",
        ".hidden.png", "foo.mp4", `${"x".repeat(125)}.jpg`]
        .map((name) => ({ ...IMPORT, names: ["good.jpg", name] })),
    ]
    for (const input of invalid) {
      await expect(tool.run(ctx, input)).rejects.toBeInstanceOf(ToolInputError)
    }
    expect(execBytes).not.toHaveBeenCalled()
  })

  it("requires a granted workspace and matches the configured paired device only by id", async () => {
    const android: HomeTarget = { ...WORKSPACE, kind: "android", deviceId: DEVICE.id }
    for (const options of [
      setup([]),
      setup([android]),
      setup([{ ...WORKSPACE, photoDeviceId: undefined } as typeof WORKSPACE]),
      setup([WORKSPACE], [{ ...DEVICE, serial: undefined }]),
      setup([WORKSPACE], [{ ...DEVICE, id: "other", serial: DEVICE.id }]),
    ]) {
      await expect(tool.run(options.ctx, BROWSE)).rejects.toMatchObject({ code: "unavailable" })
      expect(options.execBytes).not.toHaveBeenCalled()
    }
  })

  it("reports bounded transport failures without leaking ADB diagnostics", async () => {
    const { ctx, execBytes } = setup()
    execBytes
      .mockResolvedValueOnce(adbResult(Buffer.alloc(0), 1, "error: device '192.0.2.5:3333' not found"))
      .mockResolvedValueOnce(adbResult(Buffer.alloc(0), 124, "", true))
    await expect(tool.run(ctx, BROWSE)).rejects.toMatchObject({
      code: "offline", message: "The paired Android device is not connected.",
    })
    await expect(tool.run(ctx, BROWSE)).rejects.toMatchObject({ code: "timeout" })
  })

  it.skipIf(process.platform !== "linux")("runs the fixed scripts without following links or touching originals", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "ofi-photo-test-"))
    try {
      const camera = path.join(tmp, "DCIM", "Camera")
      await mkdir(camera, { recursive: true })
      await writeFile(path.join(camera, "original.JPG"), JPEG)
      await writeFile(path.join(tmp, "outside.jpg"), JPEG)
      await symlink(path.join(tmp, "outside.jpg"), path.join(camera, "link.jpg"))
      const { ctx, execBytes, publish } = setup()
      execBytes.mockImplementation((_command, args, options) => execFileBytes(
        "sh", ["-c", args[4]!.replace("/storage/emulated/0", '"$1"'), "sh", tmp], options,
      ))
      const listing = { targetId: WORKSPACE.id, names: ["original.JPG"], truncated: false }
      await expect(tool.run(ctx, BROWSE)).resolves.toEqual(listing)
      await expect(tool.run(ctx, { ...IMPORT, names: ["link.jpg", "original.JPG"] })).resolves.toMatchObject({
        imported: [{ name: "original.JPG", size: JPEG.length }],
        errors: [{ name: "link.jpg", code: "unavailable" }],
      })
      expect(publish).toHaveBeenCalledExactlyOnceWith(WORKSPACE.id, "original.JPG", JPEG)
      await expect(tool.run(ctx, BROWSE)).resolves.toEqual(listing)

      await rm(path.join(camera, "original.JPG"))
      await rm(path.join(camera, "link.jpg"))
      await rm(camera, { recursive: true })
      await symlink(tmp, camera)
      await expect(tool.run(ctx, BROWSE)).rejects.toMatchObject({ code: "unavailable" })
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})
