import { describe, expect, it } from "vitest"
import type { ToolContext } from "../types.ts"
import { ToolInputError } from "../tools/validate.ts"
import {
  HomeToolError,
  type HomeTarget,
  type HomeToolContext,
  type WorkspaceAccess,
  type WorkspaceArtifact,
} from "./contract.ts"
import { LOCAL_PICK_MAX_MESSAGE_LENGTH, tool } from "./local-pick-file.ts"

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

type PickResult = WorkspaceArtifact | { requestId: string; status: "waiting" }

interface Harness {
  ctx: ToolContext
  pickCalls: Array<{ targetId: string; message: string }>
}

function makeHarness(
  options: {
    targets?: readonly HomeTarget[]
    pick?: (targetId: string, message: string) => Promise<unknown>
    workspace?: WorkspaceAccess | false
    configured?: boolean
  } = {}
): Harness {
  const pickCalls: Array<{ targetId: string; message: string }> = []

  const workspace: WorkspaceAccess | undefined =
    options.workspace === false
      ? undefined
      : (options.workspace ?? {
          open: async () => {
            throw new Error("open must not be called by local_pick_file")
          },
          publish: async () => {
            throw new Error("publish must not be called by local_pick_file")
          },
          pick: async (targetId: string, message: string) => {
            pickCalls.push({ targetId, message })
            const result: PickResult = options.pick
              ? ((await options.pick(targetId, message)) as PickResult)
              : { requestId: "req-1", status: "waiting" }
            return result
          },
        })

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
            throw new Error("events must not be called by local_pick_file")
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
      throw new Error("exec must not be called by local_pick_file")
    },
    fetch: async () => {
      throw new Error("fetch must not be called by local_pick_file")
    },
    now: () => 1_700_000_000_000,
  } as unknown as ToolContext

  return { ctx, pickCalls }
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

describe("local_pick_file registration", () => {
  it("is a read tool accepting exactly targetId and message", () => {
    expect(tool.name).toBe("local_pick_file")
    expect(tool.effect).toBe("read")
    expect(tool.tags).toContain("workspace")

    const inputSchema = tool.inputSchema as {
      type?: unknown
      properties?: Record<string, unknown>
      required?: unknown
      additionalProperties?: unknown
    }
    expect(inputSchema.type).toBe("object")
    expect(Object.keys(inputSchema.properties ?? {}).sort()).toEqual([
      "message",
      "targetId",
    ])
    expect(inputSchema.required).toEqual(["targetId", "message"])
    expect(inputSchema.additionalProperties).toBe(false)

    expect(tool.description).toContain("Workspace requests")
    expect(tool.description).toContain("exact same targetId and message")
    expect(tool.description).toContain("can never approve its own request")
    expect(tool.description).toContain("no paths or origins")
    expect(tool.description).toContain("read tool")
    expect(tool.description).toContain("does not grant download access")
  })
})

describe("local_pick_file waiting and approved results", () => {
  it("returns the waiting shape immediately without blocking or extra fields", async () => {
    const harness = makeHarness({
      pick: async () =>
        ({
          requestId: "req-42",
          status: "waiting",
          path: "/home/owner/secret.pdf",
          origin: "https://evil.example",
          root: "/srv/files",
        }) as unknown as PickResult,
    })

    const result = await tool.run(harness.ctx, {
      targetId: "desk-files",
      message: "Please pick the invoice PDF.",
    })

    expect(harness.pickCalls).toEqual([
      { targetId: "desk-files", message: "Please pick the invoice PDF." },
    ])
    expect(result).toEqual({
      targetId: "desk-files",
      status: "waiting",
      requestId: "req-42",
      message:
        "Waiting for the owner to pick a file in Settings → Workspace requests. " +
        "Submit this same targetId and message again later to check whether a file was approved.",
    })
    expect(JSON.stringify(result)).not.toContain("secret.pdf")
    expect(JSON.stringify(result)).not.toContain("evil.example")
  })

  it("returns only the approved artifact fields, stripping service extras", async () => {
    const harness = makeHarness({
      pick: async () =>
        ({
          artifactId: "art-7",
          name: "invoice.pdf",
          size: 4321,
          path: "/srv/files/invoice.pdf",
          origin: "file:///srv/files/invoice.pdf",
          root: "/srv/files",
        }) as unknown as WorkspaceArtifact,
    })

    const result = await tool.run(harness.ctx, {
      targetId: "desk-files",
      message: "Please pick the invoice PDF.",
    })

    expect(result).toEqual({
      targetId: "desk-files",
      status: "approved",
      artifactId: "art-7",
      name: "invoice.pdf",
      size: 4321,
    })
    expect(JSON.stringify(result)).not.toContain("/srv/files")
  })

  it("polls by re-submitting the same target and message and then returns the artifact", async () => {
    let calls = 0
    const harness = makeHarness({
      pick: async () => {
        calls += 1
        return calls === 1
          ? { requestId: "req-9", status: "waiting" }
          : { artifactId: "art-9", name: "permit.pdf", size: 99 }
      },
    })
    const input = {
      targetId: "desk-files",
      message: "Please pick the permit PDF.",
    }

    const first = (await tool.run(harness.ctx, input)) as {
      status: string
      requestId: string
    }
    const second = (await tool.run(harness.ctx, input)) as {
      status: string
      artifactId: string
    }

    expect(first).toMatchObject({ status: "waiting", requestId: "req-9" })
    expect(second).toMatchObject({ status: "approved", artifactId: "art-9" })
    // The tool makes exactly one service call per invocation, with the
    // identical target and message both times: de-duplication of the
    // pending request is the shared service's job.
    expect(harness.pickCalls).toEqual([
      { targetId: "desk-files", message: "Please pick the permit PDF." },
      { targetId: "desk-files", message: "Please pick the permit PDF." },
    ])
  })

  it("trims the target id and message before calling the service", async () => {
    const harness = makeHarness()
    await tool.run(harness.ctx, {
      targetId: "  desk-files  ",
      message: "  Please pick the invoice PDF.  ",
    })
    expect(harness.pickCalls).toEqual([
      { targetId: "desk-files", message: "Please pick the invoice PDF." },
    ])
  })

  it("accepts a message exactly at the bound", async () => {
    const harness = makeHarness()
    const message = "x".repeat(LOCAL_PICK_MAX_MESSAGE_LENGTH)
    const result = (await tool.run(harness.ctx, {
      targetId: "desk-files",
      message,
    })) as { status: string }
    expect(result.status).toBe("waiting")
    expect(harness.pickCalls).toEqual([{ targetId: "desk-files", message }])
  })
})

describe("local_pick_file scope and input validation", () => {
  it("fails without calling pick when home is not configured", async () => {
    const harness = makeHarness({ configured: false })
    await expectHomeError(
      tool.run(harness.ctx, { targetId: "desk-files", message: "Pick one." }),
      "unavailable",
      "This home tool is not configured."
    )
    expect(harness.pickCalls).toEqual([])
  })

  it("fails without calling pick when no workspace service is attached", async () => {
    const harness = makeHarness({ workspace: false })
    await expectHomeError(
      tool.run(harness.ctx, { targetId: "desk-files", message: "Pick one." }),
      "unavailable",
      "This workspace is not configured."
    )
  })

  it("rejects unknown targets and non-workspace targets without calling pick", async () => {
    const harness = makeHarness()
    await expectHomeError(
      tool.run(harness.ctx, { targetId: "missing", message: "Pick one." }),
      "unavailable",
      "That target is not available."
    )
    await expectHomeError(
      tool.run(harness.ctx, { targetId: "front-door", message: "Pick one." }),
      "unavailable",
      "That target is not available."
    )
    expect(harness.pickCalls).toEqual([])
  })

  it("rejects a workspace target that is not in the caller's scoped targets", async () => {
    const harness = makeHarness({ targets: [CAMERA_TARGET] })
    await expectHomeError(
      tool.run(harness.ctx, { targetId: "desk-files", message: "Pick one." }),
      "unavailable",
      "That target is not available."
    )
    expect(harness.pickCalls).toEqual([])
  })

  it("rejects missing, empty, non-string or overlong targetId and message", async () => {
    const harness = makeHarness()
    const inputs: Array<Record<string, unknown>> = [
      {},
      { targetId: "desk-files" },
      { message: "Pick one." },
      { targetId: "", message: "Pick one." },
      { targetId: "   ", message: "Pick one." },
      { targetId: 42, message: "Pick one." },
      { targetId: null, message: "Pick one." },
      { targetId: "desk-files", message: "" },
      { targetId: "desk-files", message: "   " },
      { targetId: "desk-files", message: 42 },
      { targetId: "desk-files", message: null },
      { targetId: "desk-files", message: "x".repeat(LOCAL_PICK_MAX_MESSAGE_LENGTH + 1) },
      { targetId: "t".repeat(201), message: "Pick one." },
    ]
    for (const input of inputs) {
      await expect(tool.run(harness.ctx, input)).rejects.toBeInstanceOf(
        ToolInputError
      )
    }
    expect(harness.pickCalls).toEqual([])
  })

  it("rejects paths, origins and every self-approval field without calling pick", async () => {
    const harness = makeHarness()
    const extras: Array<Record<string, unknown>> = [
      { path: "/srv/files/invoice.pdf" },
      { file: "invoice.pdf" },
      { filename: "invoice.pdf" },
      { origin: "https://example.invalid" },
      { url: "https://example.invalid/invoice.pdf" },
      { root: "/srv/files" },
      { artifactId: "art-1" },
      { requestId: "req-1" },
      { approved: true },
      { approve: true },
      { autoApprove: true },
      { auto_approve: true },
      { status: "approved" },
      { token: "secret" },
    ]
    for (const extra of extras) {
      await expect(
        tool.run(harness.ctx, {
          targetId: "desk-files",
          message: "Pick one.",
          ...extra,
        })
      ).rejects.toBeInstanceOf(ToolInputError)
    }
    expect(harness.pickCalls).toEqual([])
  })
})

describe("local_pick_file service failures", () => {
  it("rejects malformed waiting results generically and leaks nothing", async () => {
    const results: unknown[] = [
      null,
      "waiting",
      [],
      {},
      { status: "waiting" },
      { status: "waiting", requestId: "" },
      { status: "waiting", requestId: 42 },
      { status: "waiting", requestId: "req/with/slashes" },
      { status: "denied", artifactId: "art-1", name: "a.pdf", size: 1 },
    ]
    for (const result of results) {
      const harness = makeHarness({ pick: async () => result })
      await expectHomeError(
        tool.run(harness.ctx, { targetId: "desk-files", message: "Pick one." }),
        "unavailable",
        "The workspace service returned an unexpected result."
      )
    }
  })

  it("rejects malformed approved artifacts generically", async () => {
    const results: unknown[] = [
      { artifactId: "", name: "a.pdf", size: 1 },
      { artifactId: "art-1", name: "", size: 1 },
      { artifactId: "art-1", name: "../a.pdf", size: 1 },
      { artifactId: "art-1", name: "sub/a.pdf", size: 1 },
      { artifactId: "art-1", name: "a.pdf", size: -1 },
      { artifactId: "art-1", name: "a.pdf", size: 1.5 },
      { artifactId: "art-1", name: "a.pdf", size: "1" },
      { artifactId: "art-1", name: "a.pdf" },
      { artifactId: "art-1", size: 1 },
      { name: "a.pdf", size: 1 },
    ]
    for (const result of results) {
      const harness = makeHarness({ pick: async () => result })
      await expectHomeError(
        tool.run(harness.ctx, { targetId: "desk-files", message: "Pick one." }),
        "unavailable",
        "The workspace service returned an unexpected result."
      )
    }
  })

  it("propagates a workspace service HomeToolError instead of inventing a result", async () => {
    const harness = makeHarness({
      pick: async () => {
        throw new HomeToolError("offline", "That workspace is offline.")
      },
    })
    await expectHomeError(
      tool.run(harness.ctx, { targetId: "desk-files", message: "Pick one." }),
      "offline",
      "That workspace is offline."
    )
    expect(harness.pickCalls).toHaveLength(1)
  })

  it("propagates an unexpected service failure instead of returning a placeholder", async () => {
    const harness = makeHarness({
      pick: async () => {
        throw new Error("disk exploded at /srv/files")
      },
    })
    await expect(
      tool.run(harness.ctx, { targetId: "desk-files", message: "Pick one." })
    ).rejects.toThrow("disk exploded")
    expect(harness.pickCalls).toHaveLength(1)
  })
})
