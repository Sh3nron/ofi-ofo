import { describe, expect, it } from "vitest"
import type { ToolContext } from "../types.ts"
import { ToolInputError } from "../tools/validate.ts"
import {
  HOME_IMAGE_MAX_BYTES,
  HomeToolError,
  type HomeTarget,
  type HomeToolContext,
} from "./contract.ts"
import { tool } from "./camera-snapshot.ts"

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
])
const JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46,
])

const CAMERA_TARGET: HomeTarget = {
  id: "front-door",
  name: "Front Door",
  room: "Entrance",
  kind: "camera",
  entityId: "camera.front_door",
}

const SCENE_TARGET: HomeTarget = {
  id: "movie-night",
  name: "Movie Night",
  room: "Living Room",
  kind: "scene",
  entityId: "scene.movie_night",
}

interface Harness {
  ctx: ToolContext
  snapshotCalls: string[]
  nowCalls: number
  order: string[]
  setClock(value: number): void
}

function makeHarness(
  options: {
    targets?: readonly HomeTarget[]
    snapshot?: (entityId: string) => Promise<Uint8Array>
    now?: number
    configured?: boolean
  } = {}
): Harness {
  const snapshotCalls: string[] = []
  const order: string[] = []
  let clock = options.now ?? 1_700_000_000_000
  let nowCalls = 0

  const home: HomeToolContext | undefined = options.configured === false
    ? undefined
    : {
        targets: options.targets ?? [CAMERA_TARGET, SCENE_TARGET],
        ha: {
          state: async () => {
            throw new Error("state must not be called by camera_snapshot")
          },
          service: async () => {
            throw new Error("service must not be called by camera_snapshot")
          },
          snapshot: async (entityId: string) => {
            snapshotCalls.push(entityId)
            order.push("snapshot")
            if (options.snapshot) return options.snapshot(entityId)
            return PNG_BYTES
          },
        },
        captureAndroid: async () => {
          throw new Error("captureAndroid must not be called")
        },
        events: () => {
          throw new Error("events must not be called by camera_snapshot")
        },
      }

  const ctx = {
    devices: {
      adbDevices: () => [],
      adbDevice: () => null,
      homeAssistant: () => null,
      status: () => [],
    },
    home,
    exec: async () => {
      throw new Error("exec must not be called by camera_snapshot")
    },
    fetch: async () => {
      throw new Error("fetch must not be called by camera_snapshot")
    },
    now: () => {
      nowCalls += 1
      order.push("now")
      return clock
    },
  } as unknown as ToolContext

  return {
    ctx,
    snapshotCalls,
    get nowCalls() {
      return nowCalls
    },
    order,
    setClock(value: number) {
      clock = value
    },
  }
}

async function expectHomeError(
  promise: Promise<unknown>,
  code: HomeToolError["code"],
  message?: string
): Promise<void> {
  const error: unknown = await promise.then(
    () => null,
    (caught: unknown) => caught
  )
  expect(error).toBeInstanceOf(HomeToolError)
  expect((error as HomeToolError).code).toBe(code)
  if (message !== undefined) {
    expect((error as HomeToolError).message).toBe(message)
  }
}

describe("camera_snapshot registration", () => {
  it("is a read tool scoped to a single targetId", () => {
    expect(tool.name).toBe("camera_snapshot")
    expect(tool.effect).toBe("read")
    expect(tool.tags).toContain("camera")

    const inputSchema = tool.inputSchema as {
      type?: unknown
      properties?: Record<string, unknown>
      required?: unknown
      additionalProperties?: unknown
    }
    expect(inputSchema.type).toBe("object")
    expect(Object.keys(inputSchema.properties ?? {})).toEqual(["targetId"])
    expect(inputSchema.required).toEqual(["targetId"])
    expect(inputSchema.additionalProperties).toBe(false)

    expect(tool.description).toContain("one still")
    expect(tool.description).toContain("not a video stream")
    expect(tool.description).toContain("retrieved")
    expect(tool.description).toContain("not a guaranteed sensor capture")
  })
})

describe("camera_snapshot success", () => {
  it("returns a PNG one-shot still for the configured camera entity", async () => {
    const harness = makeHarness({ now: 1_700_000_123_000 })
    const result = await tool.run(harness.ctx, { targetId: "front-door" })

    expect(harness.snapshotCalls).toEqual(["camera.front_door"])
    expect(result).toEqual({
      targetId: "front-door",
      image: {
        mimeType: "image/png",
        data: Buffer.from(PNG_BYTES).toString("base64"),
        capturedAt: 1_700_000_123_000,
      },
    })
  })

  it("returns a JPEG when the adapter returns JPEG bytes", async () => {
    const harness = makeHarness({
      snapshot: async () => JPEG_BYTES,
    })
    const result = await tool.run(harness.ctx, { targetId: "front-door" })

    expect(harness.snapshotCalls).toEqual(["camera.front_door"])
    expect(result).toEqual({
      targetId: "front-door",
      image: {
        mimeType: "image/jpeg",
        data: Buffer.from(JPEG_BYTES).toString("base64"),
        capturedAt: 1_700_000_000_000,
      },
    })
  })

  it("stamps capturedAt from ctx.now() after the snapshot returns", async () => {
    let impl: (entityId: string) => Promise<Uint8Array> = async () => PNG_BYTES
    const harness = makeHarness({
      now: 1_000,
      snapshot: (entityId) => impl(entityId),
    })
    // Simulate time passing while Home Assistant fetches the frame.
    impl = async () => {
      harness.setClock(6_000)
      return PNG_BYTES
    }

    const result = (await tool.run(harness.ctx, {
      targetId: "front-door",
    })) as { image: { capturedAt: number } }

    expect(harness.order).toEqual(["snapshot", "now"])
    expect(harness.nowCalls).toBe(1)
    expect(result.image.capturedAt).toBe(6_000)
  })

  it("trims the target id", async () => {
    const harness = makeHarness()
    const result = (await tool.run(harness.ctx, {
      targetId: "  front-door  ",
    })) as { targetId: string }

    expect(result.targetId).toBe("front-door")
    expect(harness.snapshotCalls).toEqual(["camera.front_door"])
  })

  it("accepts an image exactly at the size limit", async () => {
    const exact = new Uint8Array(HOME_IMAGE_MAX_BYTES)
    exact.set(PNG_BYTES.subarray(0, 8))
    const harness = makeHarness({ snapshot: async () => exact })

    const result = (await tool.run(harness.ctx, {
      targetId: "front-door",
    })) as { image: { mimeType: string; data: string } }

    expect(result.image.mimeType).toBe("image/png")
    expect(Buffer.from(result.image.data, "base64")).toHaveLength(
      HOME_IMAGE_MAX_BYTES
    )
    expect(harness.snapshotCalls).toEqual(["camera.front_door"])
  })
})

describe("camera_snapshot scope", () => {
  it("fails without calling the adapter when home is not configured", async () => {
    const harness = makeHarness({ configured: false })

    await expectHomeError(
      tool.run(harness.ctx, { targetId: "front-door" }),
      "unavailable",
      "This home tool is not configured."
    )
    expect(harness.snapshotCalls).toEqual([])
  })

  it("rejects a missing, empty or non-string targetId before calling the adapter", async () => {
    const harness = makeHarness()
    const inputs: Array<Record<string, unknown>> = [
      {},
      { targetId: "" },
      { targetId: "   " },
      { targetId: 42 },
      { targetId: null },
    ]

    for (const input of inputs) {
      await expect(tool.run(harness.ctx, input)).rejects.toBeInstanceOf(
        ToolInputError
      )
    }
    expect(harness.snapshotCalls).toEqual([])
  })

  it("rejects unknown targets without calling the adapter", async () => {
    const harness = makeHarness()

    await expectHomeError(
      tool.run(harness.ctx, { targetId: "back-door" }),
      "unavailable",
      "That target is not available."
    )
    expect(harness.snapshotCalls).toEqual([])
  })

  it("rejects a target id that belongs to a non-camera target", async () => {
    const harness = makeHarness()

    await expectHomeError(
      tool.run(harness.ctx, { targetId: "movie-night" }),
      "unavailable",
      "That target is not available."
    )
    expect(harness.snapshotCalls).toEqual([])
  })

  it("rejects a camera that exists in principle but is not in the caller's scoped targets", async () => {
    // The caller-scoped context only contains the front door camera; a
    // back-door camera configured elsewhere is not available here.
    const harness = makeHarness({ targets: [CAMERA_TARGET] })

    await expectHomeError(
      tool.run(harness.ctx, { targetId: "back-door" }),
      "unavailable",
      "That target is not available."
    )
    expect(harness.snapshotCalls).toEqual([])
  })

  it("rejects caller-supplied entity ids, URLs and streams instead of fetching them", async () => {
    const harness = makeHarness()
    const inputs: Array<Record<string, unknown>> = [
      { targetId: "front-door", entityId: "camera.back_door" },
      { targetId: "front-door", url: "https://example.invalid/snapshot.jpg" },
      { targetId: "front-door", stream: "rtsp://example.invalid/stream" },
      { targetId: "front-door", entity_id: "camera.back_door" },
    ]

    for (const input of inputs) {
      await expect(tool.run(harness.ctx, input)).rejects.toBeInstanceOf(
        ToolInputError
      )
    }
    expect(harness.snapshotCalls).toEqual([])
  })
})

describe("camera_snapshot failures", () => {
  it("propagates a HomeAssistant adapter failure instead of returning an image", async () => {
    const harness = makeHarness({
      snapshot: async () => {
        throw new HomeToolError("offline", "The camera is offline.")
      },
    })

    await expectHomeError(
      tool.run(harness.ctx, { targetId: "front-door" }),
      "offline",
      "The camera is offline."
    )
    expect(harness.snapshotCalls).toEqual(["camera.front_door"])
    expect(harness.nowCalls).toBe(0)
  })

  it("propagates a generic adapter failure instead of returning an image", async () => {
    const harness = makeHarness({
      snapshot: async () => {
        throw new Error("Home Assistant unreachable")
      },
    })

    await expect(
      tool.run(harness.ctx, { targetId: "front-door" })
    ).rejects.toThrow("Home Assistant unreachable")
    expect(harness.snapshotCalls).toEqual(["camera.front_door"])
  })

  it("rejects unsupported image bytes instead of returning a healthy-looking result", async () => {
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
    const harness = makeHarness({ snapshot: async () => gif })

    await expectHomeError(
      tool.run(harness.ctx, { targetId: "front-door" }),
      "unavailable",
      "The device did not return a PNG or JPEG."
    )
    expect(harness.snapshotCalls).toEqual(["camera.front_door"])
  })

  it("rejects empty bytes from the adapter", async () => {
    const harness = makeHarness({
      snapshot: async () => new Uint8Array(0),
    })

    await expectHomeError(
      tool.run(harness.ctx, { targetId: "front-door" }),
      "unavailable",
      "The device did not return a PNG or JPEG."
    )
    expect(harness.snapshotCalls).toEqual(["camera.front_door"])
  })

  it("rejects oversized images instead of truncating or returning a placeholder", async () => {
    const oversized = new Uint8Array(HOME_IMAGE_MAX_BYTES + 1)
    oversized.set(PNG_BYTES.subarray(0, 8))
    const harness = makeHarness({ snapshot: async () => oversized })

    await expectHomeError(
      tool.run(harness.ctx, { targetId: "front-door" }),
      "too_large",
      "The device returned an image above the 160 KiB limit."
    )
    expect(harness.snapshotCalls).toEqual(["camera.front_door"])
  })
})
