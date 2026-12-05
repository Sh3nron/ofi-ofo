import { describe, expect, it } from "vitest"
import {
  HomeToolError,
  type HomeTarget,
  type HomeToolContext,
  type WorkspaceAccess,
} from "./contract.ts"
import type { ToolContext } from "../types.ts"
import { ToolInputError } from "../tools/validate.ts"
import {
  LOCAL_READ_ARTIFACT_MAX_CHUNK_BYTES,
  tool,
} from "./local-read-artifact.ts"

const WORKSPACE_TARGET: HomeTarget = {
  id: "desk-files",
  name: "Desk Files",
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

interface ChunkCall {
  targetId: string
  artifactId: string
  offset: number
  maxBytes: number
}

interface Harness {
  ctx: ToolContext
  calls: ChunkCall[]
}

function makeHarness(
  options: {
    targets?: readonly HomeTarget[]
    readChunk?: (call: ChunkCall) => Promise<unknown>
    withReadChunk?: boolean
    workspace?: WorkspaceAccess | false
    configured?: boolean
  } = {}
): Harness {
  const calls: ChunkCall[] = []
  const workspace: WorkspaceAccess | undefined =
    options.workspace === false
      ? undefined
      : (options.workspace ?? ({
          open: async () => {
            throw new Error("open must not be called by local_read_artifact")
          },
          publish: async () => {
            throw new Error("publish must not be called by local_read_artifact")
          },
          pick: async () => {
            throw new Error("pick must not be called by local_read_artifact")
          },
          ...(options.withReadChunk === false
            ? {}
            : {
                readChunk: async (
                  targetId: string,
                  artifactId: string,
                  offset: number,
                  maxBytes: number
                ) => {
                  const call = { targetId, artifactId, offset, maxBytes }
                  calls.push(call)
                  if (options.readChunk) return options.readChunk(call)
                  const bytes = Buffer.from("0123456789abcdef")
                  const slice = bytes.subarray(offset, offset + maxBytes)
                  return {
                    name: "report.txt",
                    size: bytes.byteLength,
                    offset,
                    bytes: slice,
                    nextOffset: offset + slice.byteLength,
                  }
                },
              }),
        } as unknown as WorkspaceAccess))

  const home: HomeToolContext | undefined =
    options.configured === false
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
          principal: "key:key-1",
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
      throw new Error("exec must not be called")
    },
    fetch: async () => {
      throw new Error("fetch must not be called")
    },
    now: () => 1_700_000_000_000,
  } as unknown as ToolContext

  return { ctx, calls }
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

describe("local_read_artifact registration", () => {
  it("is a read workspace tool taking an artifact id with optional chunk bounds", () => {
    expect(tool.name).toBe("local_read_artifact")
    expect(tool.effect).toBe("read")
    expect(tool.tags).toContain("workspace")

    const schema = tool.inputSchema as {
      type?: unknown
      properties?: Record<string, unknown>
      required?: unknown
      additionalProperties?: unknown
    }
    expect(schema.type).toBe("object")
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual([
      "artifactId",
      "maxBytes",
      "offset",
      "targetId",
    ])
    expect(schema.required).toEqual(["targetId", "artifactId"])
    expect(schema.additionalProperties).toBe(false)
    expect(tool.description).toContain("artifactId only")
    expect(tool.description).toContain("64 KiB")
  })
})

describe("local_read_artifact chunks", () => {
  it("returns a base64 chunk with offset bookkeeping and defaults to offset 0", async () => {
    const harness = makeHarness()
    const result = await tool.run(harness.ctx, {
      targetId: "desk-files",
      artifactId: "art-123",
    })
    expect(harness.calls).toEqual([
      {
        targetId: "desk-files",
        artifactId: "art-123",
        offset: 0,
        maxBytes: LOCAL_READ_ARTIFACT_MAX_CHUNK_BYTES,
      },
    ])
    expect(result).toEqual({
      targetId: "desk-files",
      artifactId: "art-123",
      name: "report.txt",
      size: 16,
      offset: 0,
      data: Buffer.from("0123456789abcdef").toString("base64"),
      nextOffset: 16,
      eof: true,
    })
  })

  it("walks a file chunk by chunk until eof", async () => {
    const harness = makeHarness()
    const input = { targetId: "desk-files", artifactId: "art-123", maxBytes: 5 }
    const first = (await tool.run(harness.ctx, input)) as {
      data: string
      nextOffset: number
      eof: boolean
    }
    expect(Buffer.from(first.data, "base64").toString()).toBe("01234")
    expect(first.eof).toBe(false)
    const second = (await tool.run(harness.ctx, {
      ...input,
      offset: first.nextOffset,
    })) as { data: string; nextOffset: number; eof: boolean }
    expect(Buffer.from(second.data, "base64").toString()).toBe("56789")
    expect(second.eof).toBe(false)
    const third = (await tool.run(harness.ctx, {
      ...input,
      offset: second.nextOffset,
    })) as { data: string; nextOffset: number; eof: boolean }
    expect(Buffer.from(third.data, "base64").toString()).toBe("abcde")
    const last = (await tool.run(harness.ctx, {
      ...input,
      offset: third.nextOffset,
    })) as { data: string; nextOffset: number; eof: boolean }
    expect(Buffer.from(last.data, "base64").toString()).toBe("f")
    expect(last.eof).toBe(true)
  })

  it("accepts an offset exactly at the end as an empty final chunk", async () => {
    const harness = makeHarness()
    const result = await tool.run(harness.ctx, {
      targetId: "desk-files",
      artifactId: "art-123",
      offset: 16,
    })
    expect(result).toMatchObject({ data: "", nextOffset: 16, eof: true, size: 16 })
  })

  it("trims target and artifact ids before calling the service", async () => {
    const harness = makeHarness()
    await tool.run(harness.ctx, {
      targetId: "  desk-files ",
      artifactId: " art-123 ",
    })
    expect(harness.calls[0]).toMatchObject({
      targetId: "desk-files",
      artifactId: "art-123",
    })
  })
})

describe("local_read_artifact scope and validation", () => {
  it("rejects paths and every other extra field without calling the service", async () => {
    const harness = makeHarness()
    const extras: Array<Record<string, unknown>> = [
      { path: "docs/report.txt" },
      { file: "report.txt" },
      { name: "report.txt" },
      { url: "file:///tmp/report.txt" },
      { origin: "https://example.invalid" },
      { limit: 10 },
      { chunkSize: 10 },
    ]
    for (const extra of extras) {
      await expect(
        tool.run(harness.ctx, {
          targetId: "desk-files",
          artifactId: "art-123",
          ...extra,
        })
      ).rejects.toBeInstanceOf(ToolInputError)
    }
    expect(harness.calls).toEqual([])
  })

  it("rejects missing, empty or overlong ids and bad chunk bounds", async () => {
    const harness = makeHarness()
    const inputs: Array<Record<string, unknown>> = [
      {},
      { targetId: "desk-files" },
      { artifactId: "art-123" },
      { targetId: "", artifactId: "art-123" },
      { targetId: "desk-files", artifactId: "" },
      { targetId: "desk-files", artifactId: "   " },
      { targetId: 42, artifactId: "art-123" },
      { targetId: "desk-files", artifactId: 42 },
      { targetId: "t".repeat(201), artifactId: "art-123" },
      { targetId: "desk-files", artifactId: "a".repeat(201) },
      { targetId: "desk-files", artifactId: "art-123", offset: -1 },
      { targetId: "desk-files", artifactId: "art-123", offset: 1.5 },
      { targetId: "desk-files", artifactId: "art-123", offset: "4" },
      { targetId: "desk-files", artifactId: "art-123", maxBytes: 0 },
      { targetId: "desk-files", artifactId: "art-123", maxBytes: -1 },
      { targetId: "desk-files", artifactId: "art-123", maxBytes: 1.5 },
      {
        targetId: "desk-files",
        artifactId: "art-123",
        maxBytes: LOCAL_READ_ARTIFACT_MAX_CHUNK_BYTES + 1,
      },
    ]
    for (const input of inputs) {
      await expect(tool.run(harness.ctx, input)).rejects.toBeInstanceOf(
        ToolInputError
      )
    }
    expect(harness.calls).toEqual([])
  })

  it("rejects unknown and non-workspace targets without calling the service", async () => {
    const harness = makeHarness()
    await expectHomeError(
      tool.run(harness.ctx, { targetId: "missing", artifactId: "art-1" }),
      "unavailable",
      "That target is not available."
    )
    await expectHomeError(
      tool.run(harness.ctx, { targetId: "front-door", artifactId: "art-1" }),
      "unavailable",
      "That target is not available."
    )
    expect(harness.calls).toEqual([])
  })

  it("fails closed when home, the workspace, or chunked reads are unavailable", async () => {
    const noHome = makeHarness({ configured: false })
    await expectHomeError(
      tool.run(noHome.ctx, { targetId: "desk-files", artifactId: "art-1" }),
      "unavailable",
      "This home tool is not configured."
    )
    const noWorkspace = makeHarness({ workspace: false })
    await expectHomeError(
      tool.run(noWorkspace.ctx, { targetId: "desk-files", artifactId: "art-1" }),
      "unavailable",
      "This workspace is not configured."
    )
    const noChunks = makeHarness({ withReadChunk: false })
    await expectHomeError(
      tool.run(noChunks.ctx, { targetId: "desk-files", artifactId: "art-1" }),
      "unavailable",
      "This workspace is not configured."
    )
  })
})

describe("local_read_artifact service failures", () => {
  it("propagates an out-of-range offset error from the service", async () => {
    const harness = makeHarness({
      readChunk: async () => {
        throw new HomeToolError("invalid", "offset is beyond the end of the artifact.")
      },
    })
    await expectHomeError(
      tool.run(harness.ctx, {
        targetId: "desk-files",
        artifactId: "art-1",
        offset: 999,
      }),
      "invalid",
      "offset is beyond the end of the artifact."
    )
  })

  it("propagates the generic unavailable answer for another caller's artifact", async () => {
    const harness = makeHarness({
      readChunk: async () => {
        throw new HomeToolError("unavailable", "That artifact is not available.")
      },
    })
    await expectHomeError(
      tool.run(harness.ctx, { targetId: "desk-files", artifactId: "art-other" }),
      "unavailable",
      "That artifact is not available."
    )
  })

  it("rejects malformed chunk results generically", async () => {
    const results: unknown[] = [
      null,
      {},
      { name: "report.txt", size: 4, bytes: "abcd", nextOffset: 4 },
      { name: "report.txt", size: -1, bytes: new Uint8Array([1]), nextOffset: 1 },
      { name: "report.txt", size: 4.5, bytes: new Uint8Array([1]), nextOffset: 1 },
      { name: "../report.txt", size: 4, bytes: new Uint8Array([1]), nextOffset: 1 },
      { name: "", size: 4, bytes: new Uint8Array([1]), nextOffset: 1 },
      { name: "report.txt", size: 4, bytes: new Uint8Array([1]), nextOffset: 99 },
      { name: "report.txt", size: 4, bytes: new Uint8Array([1]) },
    ]
    for (const result of results) {
      const harness = makeHarness({ readChunk: async () => result })
      await expectHomeError(
        tool.run(harness.ctx, { targetId: "desk-files", artifactId: "art-1" }),
        "unavailable",
        "The workspace service returned an unexpected result."
      )
    }
  })
})
