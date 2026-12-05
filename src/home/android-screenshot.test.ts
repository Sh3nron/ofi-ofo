import { describe, expect, it } from "vitest"
import type { ToolContext } from "../types.ts"
import { ToolInputError } from "../tools/validate.ts"
import { tool } from "./android-screenshot.ts"
import {
  HOME_IMAGE_MAX_BYTES,
  HomeToolError,
  type HomeTarget,
} from "./contract.ts"

const NOW = 1_700_000_000_000

const ANDROID_TARGET: HomeTarget = {
  id: "living-room-phone",
  name: "Living room phone",
  room: "Living room",
  kind: "android",
  deviceId: "configured-device-id",
}

const ENTITY_TARGET: HomeTarget = {
  id: "kitchen-light",
  name: "Kitchen light",
  room: "Kitchen",
  kind: "entity",
  entityId: "light.kitchen",
}

const CAMERA_TARGET: HomeTarget = {
  id: "porch-camera",
  name: "Porch camera",
  room: "Porch",
  kind: "camera",
  entityId: "camera.porch",
}

function pngBytes(payload = "fake-png"): Uint8Array {
  return new Uint8Array([
    ...Buffer.from("89504e470d0a1a0a", "hex"),
    ...new TextEncoder().encode(payload),
  ])
}

function jpegBytes(payload = "fake-jpeg"): Uint8Array {
  return new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe0,
    ...new TextEncoder().encode(payload),
  ])
}

interface ScreenshotResult {
  targetId: string
  image: { mimeType: string; data: string; capturedAt: number }
}

function makeCtx(
  options: {
    configured?: boolean
    targets?: HomeTarget[]
    captureAndroid?: (deviceId: string) => Promise<Uint8Array>
    now?: () => number
  } = {}
) {
  const captureCalls: unknown[][] = []
  const execCalls: unknown[][] = []
  const fetchCalls: unknown[][] = []
  const captureImpl =
    options.captureAndroid ?? (async () => pngBytes())

  const ctx = {
    devices: {
      adbDevices: () => [],
      adbDevice: () => null,
      homeAssistant: () => null,
      status: () => [],
    },
    home:
      options.configured === false
        ? undefined
        : {
            targets: options.targets ?? [ANDROID_TARGET, ENTITY_TARGET],
            ha: {
              state: async () => {
                throw new Error("ha state must not be called")
              },
              service: async () => {
                throw new Error("ha service must not be called")
              },
              snapshot: async () => {
                throw new Error("ha snapshot must not be called")
              },
            },
            captureAndroid: async (...args: unknown[]) => {
              captureCalls.push(args)
              return captureImpl(args[0] as string)
            },
            events: () => ({ events: [], connected: false, gapSince: null }),
          },
    exec: async (...args: unknown[]) => {
      execCalls.push(args)
      return { code: 0, stdout: "", stderr: "", timedOut: false }
    },
    fetch: (async (...args: unknown[]) => {
      fetchCalls.push(args)
      throw new Error("fetch must not be called")
    }) as unknown as typeof fetch,
    now: options.now ?? (() => NOW),
  } as unknown as ToolContext

  return { ctx, captureCalls, execCalls, fetchCalls }
}

async function runOk(
  ctx: ToolContext,
  input: Record<string, unknown>
): Promise<ScreenshotResult> {
  return (await tool.run(ctx, input)) as ScreenshotResult
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error("expected the call to reject")
}

describe("android_screenshot registration", () => {
  it("is a read tool whose schema accepts only a required targetId", () => {
    expect(tool.name).toBe("android_screenshot")
    expect(tool.effect).toBe("read")
    expect(tool.tags).toEqual(["android"])
    expect(tool.inputSchema).toMatchObject({
      type: "object",
      required: ["targetId"],
      additionalProperties: false,
    })
    const properties = tool.inputSchema.properties as Record<
      string,
      Record<string, unknown>
    >
    expect(Object.keys(properties)).toEqual(["targetId"])
    expect(properties.targetId).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: 200,
    })
    expect(String(properties.targetId?.description)).toContain("Android")
    expect(tool.description).toContain("160 KiB")
    expect(tool.description).toContain("PNG")
    expect(tool.description).toContain("JPEG")
    expect(tool.description.toLowerCase()).toContain("no continuous capture")
  })
})

describe("android_screenshot capture", () => {
  it("returns the exact { targetId, image } envelope for a PNG", async () => {
    const { ctx, captureCalls, execCalls, fetchCalls } = makeCtx()
    const bytes = pngBytes()
    const result = await runOk(ctx, { targetId: "living-room-phone" })
    expect(result).toEqual({
      targetId: "living-room-phone",
      image: {
        mimeType: "image/png",
        data: Buffer.from(bytes).toString("base64"),
        capturedAt: NOW,
      },
    })
    expect(Object.keys(result)).toEqual(["targetId", "image"])
    expect(Object.keys(result.image)).toEqual([
      "mimeType",
      "data",
      "capturedAt",
    ])
    // Exactly one argument: the configured deviceId behind the target,
    // never the caller-visible target id.
    expect(captureCalls).toEqual([["configured-device-id"]])
    expect(execCalls).toEqual([])
    expect(fetchCalls).toEqual([])
  })

  it("detects JPEG data and base64-encodes it", async () => {
    const bytes = jpegBytes()
    const { ctx } = makeCtx({ captureAndroid: async () => bytes })
    const result = await runOk(ctx, { targetId: "living-room-phone" })
    expect(result.image).toEqual({
      mimeType: "image/jpeg",
      data: Buffer.from(bytes).toString("base64"),
      capturedAt: NOW,
    })
  })

  it("takes capturedAt from ctx.now() only after capture completes", async () => {
    const sequence: string[] = []
    const { ctx } = makeCtx({
      captureAndroid: async () => {
        sequence.push("capture")
        return pngBytes()
      },
      now: () => {
        sequence.push("now")
        return NOW
      },
    })
    const result = await runOk(ctx, { targetId: "living-room-phone" })
    expect(sequence).toEqual(["capture", "now"])
    expect(result.image.capturedAt).toBe(NOW)
  })

  it("accepts an image exactly at the 160 KiB limit", async () => {
    const bytes = new Uint8Array(HOME_IMAGE_MAX_BYTES)
    bytes.set(Buffer.from("89504e470d0a1a0a", "hex"))
    const { ctx } = makeCtx({ captureAndroid: async () => bytes })
    const result = await runOk(ctx, { targetId: "living-room-phone" })
    expect(result.image.mimeType).toBe("image/png")
    expect(
      Buffer.from(result.image.data, "base64").byteLength
    ).toBe(HOME_IMAGE_MAX_BYTES)
    expect(result.image.capturedAt).toBe(NOW)
  })
})

describe("android_screenshot input validation", () => {
  it("requires a non-empty string targetId and never captures otherwise", async () => {
    const { ctx, captureCalls, execCalls } = makeCtx()
    const invalidInputs: Array<Record<string, unknown>> = [
      {},
      { targetId: "" },
      { targetId: "   " },
      { targetId: 42 },
      { targetId: null },
      { targetId: ["living-room-phone"] },
      { targetId: { id: "living-room-phone" } },
      { targetId: "x".repeat(201) },
    ]
    for (const input of invalidInputs) {
      const error = await rejectionOf(tool.run(ctx, input))
      expect(error).toBeInstanceOf(ToolInputError)
    }
    expect(captureCalls).toEqual([])
    expect(execCalls).toEqual([])
  })
})

describe("android_screenshot scope", () => {
  it("fails as unavailable when home targets are not configured", async () => {
    const { ctx, execCalls } = makeCtx({ configured: false })
    const error = await rejectionOf(
      tool.run(ctx, { targetId: "living-room-phone" })
    )
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unavailable")
    expect((error as HomeToolError).message).toBe(
      "This home tool is not configured."
    )
    expect(execCalls).toEqual([])
  })

  it("fails as unavailable for an unknown or out-of-scope target", async () => {
    const { ctx, captureCalls, execCalls } = makeCtx({ targets: [] })
    const error = await rejectionOf(
      tool.run(ctx, { targetId: "living-room-phone" })
    )
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unavailable")
    expect((error as HomeToolError).message).toBe(
      "That target is not available."
    )
    expect(captureCalls).toEqual([])
    expect(execCalls).toEqual([])

    const unknown = makeCtx()
    const unknownError = await rejectionOf(
      tool.run(unknown.ctx, { targetId: "no-such-phone" })
    )
    expect(unknownError).toBeInstanceOf(HomeToolError)
    expect((unknownError as HomeToolError).code).toBe("unavailable")
    expect(unknown.captureCalls).toEqual([])
    expect(unknown.execCalls).toEqual([])
  })

  it("fails as unavailable when the id belongs to a non-android target", async () => {
    const { ctx, captureCalls, execCalls } = makeCtx({
      targets: [ANDROID_TARGET, ENTITY_TARGET, CAMERA_TARGET],
    })
    for (const targetId of ["kitchen-light", "porch-camera"]) {
      const error = await rejectionOf(tool.run(ctx, { targetId }))
      expect(error).toBeInstanceOf(HomeToolError)
      expect((error as HomeToolError).code).toBe("unavailable")
      expect((error as HomeToolError).message).toBe(
        "That target is not available."
      )
    }
    expect(captureCalls).toEqual([])
    expect(execCalls).toEqual([])
  })
})

describe("android_screenshot has no arbitrary ADB arguments", () => {
  it("ignores caller-supplied device, serial and ADB-style fields", async () => {
    const { ctx, captureCalls, execCalls, fetchCalls } = makeCtx()
    const result = await runOk(ctx, {
      targetId: "living-room-phone",
      device: "caller-supplied-device",
      serial: "caller-supplied-serial",
      deviceId: "caller-supplied-device-id",
      args: ["shell", "rm", "-rf", "/data"],
      adbArgs: ["-s", "caller-supplied-serial", "shell", "id"],
      command: "shell id",
      shell: "id",
    })
    expect(result.targetId).toBe("living-room-phone")
    // Only the configured deviceId reaches the bounded capture transport.
    expect(captureCalls).toEqual([["configured-device-id"]])
    expect(execCalls).toEqual([])
    expect(fetchCalls).toEqual([])
  })

  it("does not treat ADB-flavoured target ids as commands", async () => {
    const { ctx, captureCalls, execCalls } = makeCtx()
    const error = await rejectionOf(
      tool.run(ctx, {
        targetId: "living-room-phone -s other shell id",
      })
    )
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unavailable")
    expect(captureCalls).toEqual([])
    expect(execCalls).toEqual([])
  })
})

describe("android_screenshot failures", () => {
  it("propagates a capture failure without building an image", async () => {
    const failure = new HomeToolError("offline", "That device is offline.")
    let nowCalls = 0
    const { ctx, captureCalls, execCalls } = makeCtx({
      captureAndroid: async () => {
        throw failure
      },
      now: () => {
        nowCalls += 1
        return NOW
      },
    })
    const error = await rejectionOf(
      tool.run(ctx, { targetId: "living-room-phone" })
    )
    expect(error).toBe(failure)
    expect((error as HomeToolError).code).toBe("offline")
    expect(captureCalls).toEqual([["configured-device-id"]])
    expect(nowCalls).toBe(0)
    expect(execCalls).toEqual([])
  })

  it("rejects images above the 160 KiB limit as too_large", async () => {
    const bytes = new Uint8Array(HOME_IMAGE_MAX_BYTES + 1)
    bytes.set(Buffer.from("89504e470d0a1a0a", "hex"))
    const { ctx, captureCalls } = makeCtx({
      captureAndroid: async () => bytes,
    })
    const error = await rejectionOf(
      tool.run(ctx, { targetId: "living-room-phone" })
    )
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("too_large")
    expect((error as HomeToolError).message).toContain("160 KiB")
    expect(captureCalls).toEqual([["configured-device-id"]])
  })

  it("rejects non-PNG/JPEG and empty captures as unavailable", async () => {
    const payloads: Uint8Array[] = [
      new TextEncoder().encode("not an image"),
      new Uint8Array([]),
      new Uint8Array([0x47, 0x49, 0x46, 0x38]),
    ]
    for (const bytes of payloads) {
      const { ctx, captureCalls, execCalls } = makeCtx({
        captureAndroid: async () => bytes,
      })
      const error = await rejectionOf(
        tool.run(ctx, { targetId: "living-room-phone" })
      )
      expect(error).toBeInstanceOf(HomeToolError)
      expect((error as HomeToolError).code).toBe("unavailable")
      expect((error as HomeToolError).message).toBe(
        "The device did not return a PNG or JPEG."
      )
      expect(captureCalls).toEqual([["configured-device-id"]])
      expect(execCalls).toEqual([])
    }
  })
})
