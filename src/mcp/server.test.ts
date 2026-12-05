import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { AuditLog } from "../audit.ts"
import { defaultSettings, defaultState } from "../store.ts"
import { ToolRegistry } from "../tools/registry.ts"
import type { App } from "../app.ts"
import type {
  Caller,
  StoreApi,
  ToolContext,
  ToolDefinition,
} from "../types.ts"
import { dispatch } from "./server.ts"
import type { McpDeps } from "./server.ts"
import type { HomeConfig, HomeTarget } from "../home/contract.ts"

const dir = mkdtempSync(join(tmpdir(), "ofi-ofo-mcp-test-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const state = defaultState()
state.settings = { ...defaultSettings(), tools: {} }

const store: StoreApi = {
  read: (key) => structuredClone(state[key]),
  mutate: (fn) => fn(state),
}

const echoTool: ToolDefinition = {
  name: "echo_text",
  title: "Echo text",
  description: "Echoes the given text back.",
  effect: "read",
  tags: [],
  inputSchema: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
    additionalProperties: false,
  },
  run: async (_ctx, input) => {
    if (input.text === "boom") throw new Error("Boom.")
    return { echoed: input.text ?? null }
  },
}

const ctx: ToolContext = {
  devices: {
    adbDevices: () => [],
    adbDevice: () => null,
    homeAssistant: () => null,
    status: () => [],
  },
  exec: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }),
  fetch,
  now: () => Date.now(),
}

const audit = new AuditLog(join(dir, "audit.jsonl"))

const app = {
  store,
  audit,
  tools: new ToolRegistry([echoTool]),
  ctx,
  version: "0.1.0-test",
} as unknown as App

const caller: Caller = {
  kind: "key",
  keyId: "test-key",
  name: "Test key",
  role: "operator",
  tools: "*",
  label: "Test key",
}

const deps: McpDeps = { caller, tunnel: false, app }

const INSTRUCTIONS =
  "Tools for devices and services on the user's own local network. " +
  "Read a tool's description before calling it. Write tools change real devices."

describe("dispatch: lifecycle", () => {
  it("echoes the requested protocol version on initialize", async () => {
    const out = await dispatch(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      },
      deps
    )
    expect(out.status).toBe(200)
    expect(out.payload).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "ofi-ofo", version: "0.1.0-test" },
        instructions: INSTRUCTIONS,
      },
    })
  })

  it("defaults the protocol version and preserves string ids", async () => {
    const out = await dispatch(
      { jsonrpc: "2.0", id: "abc", method: "initialize" },
      deps
    )
    expect(out.status).toBe(200)
    expect(out.payload).toEqual({
      jsonrpc: "2.0",
      id: "abc",
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "ofi-ofo", version: "0.1.0-test" },
        instructions: INSTRUCTIONS,
      },
    })
  })

  it("answers ping with an empty result, keeping id 0", async () => {
    const out = await dispatch({ jsonrpc: "2.0", id: 0, method: "ping" }, deps)
    expect(out).toEqual({
      status: 200,
      payload: { jsonrpc: "2.0", id: 0, result: {} },
    })
  })

  it("answers notifications with 202 and no payload", async () => {
    for (const method of [
      "notifications/initialized",
      "notifications/cancelled",
      "anything/else",
    ]) {
      const out = await dispatch({ jsonrpc: "2.0", method }, deps)
      expect(out).toEqual({ status: 202, payload: null })
    }
  })

  it("answers the defensive methods", async () => {
    const cases: [string, Record<string, unknown>][] = [
      ["resources/list", { resources: [] }],
      ["prompts/list", { prompts: [] }],
      ["logging/setLevel", {}],
      ["completion/complete", { completion: { values: [] } }],
    ]
    for (const [method, result] of cases) {
      const out = await dispatch({ jsonrpc: "2.0", id: 7, method }, deps)
      expect(out).toEqual({
        status: 200,
        payload: { jsonrpc: "2.0", id: 7, result },
      })
    }
  })

  it("rejects unknown methods with -32601", async () => {
    const out = await dispatch(
      { jsonrpc: "2.0", id: 3, method: "nope/nope" },
      deps
    )
    expect(out).toEqual({
      status: 200,
      payload: {
        jsonrpc: "2.0",
        id: 3,
        error: { code: -32601, message: "Method not found" },
      },
    })
  })
})

describe("dispatch: tools", () => {
  it("lists the manifest with effect-derived annotations", async () => {
    const out = await dispatch(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      deps
    )
    expect(out).toEqual({
      status: 200,
      payload: {
        jsonrpc: "2.0",
        id: 1,
        result: {
          tools: [
            {
              name: "echo_text",
              title: "Echo text",
              description: "Echoes the given text back.",
              inputSchema: {
                type: "object",
                properties: { text: { type: "string" } },
                required: ["text"],
                additionalProperties: false,
              },
              annotations: { readOnlyHint: true, destructiveHint: false },
            },
          ],
        },
      },
    })
  })

  it("hides tools turned off in settings", async () => {
    state.settings.tools.echo_text = false
    try {
      const out = await dispatch(
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        deps
      )
      expect(out.payload).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: { tools: [] },
      })
    } finally {
      delete state.settings.tools.echo_text
    }
  })

  it("calls a tool and returns text plus structuredContent", async () => {
    const out = await dispatch(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "echo_text", arguments: { text: "hello" } },
      },
      deps
    )
    expect(out).toEqual({
      status: 200,
      payload: {
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [
            { type: "text", text: JSON.stringify({ echoed: "hello" }) },
          ],
          structuredContent: { echoed: "hello" },
          isError: false,
        },
      },
    })
  })

  it("reports unknown and failing tools as isError results", async () => {
    const unknown = await dispatch(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "missing_tool", arguments: {} },
      },
      deps
    )
    expect(unknown).toEqual({
      status: 200,
      payload: {
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{ type: "text", text: "No tool called missing_tool." }],
          isError: true,
        },
      },
    })

    const boom = await dispatch(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "echo_text", arguments: { text: "boom" } },
      },
      deps
    )
    expect(boom).toEqual({
      status: 200,
      payload: {
        jsonrpc: "2.0",
        id: 2,
        result: {
          content: [{ type: "text", text: "Boom." }],
          isError: true,
        },
      },
    })
  })

  it("audits tunneled calls as via cloud", async () => {
    const out = await dispatch(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "echo_text", arguments: { text: "hi" } },
      },
      { ...deps, tunnel: true }
    )
    expect(out.status).toBe(200)
    expect(new AuditLog(audit.path).recent({ tool: "echo_text", via: "cloud" }))
      .toContainEqual(expect.objectContaining({ keyId: "test-key", ok: true }))
  })

  it("rejects malformed tools/call params with -32602", async () => {
    const bodies: unknown[] = [
      { jsonrpc: "2.0", id: 5, method: "tools/call" },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: {} },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: 3 } },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "echo_text", arguments: "nope" },
      },
    ]
    for (const body of bodies) {
      const out = await dispatch(body, deps)
      expect(out).toEqual({
        status: 200,
        payload: {
          jsonrpc: "2.0",
          id: 5,
          error: { code: -32602, message: "Invalid params" },
        },
      })
    }
  })
})

describe("dispatch: HomeImage mapping", () => {
  const pngData = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    Buffer.alloc(32, 3),
  ]).toString("base64")
  const validImage = { mimeType: "image/png", data: pngData, capturedAt: 1_700_000_000_000 }

  function fakeTool(
    name: string,
    effect: "read" | "write",
    result: () => Record<string, unknown>,
  ): ToolDefinition {
    return {
      name,
      title: name,
      description: `Fake ${name} for image mapping tests.`,
      effect,
      tags: [],
      inputSchema: { type: "object", properties: { targetId: { type: "string" } } },
      run: async () => result(),
    }
  }

  async function callWithHomeTool(
    tool: ToolDefinition,
    target: HomeTarget,
    resultName: string,
  ) {
    const originalHome = state.home
    state.home = {
      targets: [target],
      grants: [
        {
          keyId: caller.kind === "key" ? caller.keyId : "test-key",
          tool: tool.name as HomeConfig["grants"][number]["tool"],
          targets: [target.id],
        },
      ],
    } satisfies HomeConfig
    try {
      const imageApp = {
        ...app,
        tools: new ToolRegistry([tool]),
      } as unknown as App
      return await dispatch(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: resultName, arguments: { targetId: target.id } },
        },
        { caller, tunnel: false, app: imageApp },
      )
    } finally {
      state.home = originalHome
    }
  }

  function resultOf(out: { payload: unknown }): {
    content: Array<Record<string, unknown>>
    structuredContent?: Record<string, unknown>
    isError?: boolean
  } {
    return (out.payload as { result: never }).result
  }

  it("preserves the android_screenshot native image mapping", async () => {
    const tool = fakeTool("android_screenshot", "read", () => ({
      targetId: "phone",
      image: { ...validImage },
    }))
    const out = await callWithHomeTool(
      tool,
      { id: "phone", name: "Phone", room: "Office", kind: "android", deviceId: "serial" },
      "android_screenshot",
    )
    const result = resultOf(out)
    expect(result.content).toEqual([
      {
        type: "text",
        text: JSON.stringify({ targetId: "phone", mimeType: "image/png", capturedAt: 1_700_000_000_000 }),
      },
      { type: "image", data: pngData, mimeType: "image/png" },
    ])
    expect(result.structuredContent).toEqual({
      targetId: "phone",
      mimeType: "image/png",
      capturedAt: 1_700_000_000_000,
    })
  })

  it("maps a desktop screenshot to native image content without image data in structuredContent", async () => {
    const tool = fakeTool("desktop_assist", "write", () => ({
      status: "captured",
      targetId: "main-window",
      action: "screenshot",
      image: { ...validImage },
      identityConsistent: true,
      postCheck: "inspected",
      window: { title: "Settings", mapped: true },
    }))
    const out = await callWithHomeTool(
      tool,
      { id: "main-window", name: "Main", room: "Office", kind: "desktop", windowId: "0x1" },
      "desktop_assist",
    )
    const result = resultOf(out)
    expect(result.content[0]).toEqual({
      type: "text",
      text: JSON.stringify(result.structuredContent),
    })
    expect(result.content[1]).toEqual({ type: "image", data: pngData, mimeType: "image/png" })
    expect(result.structuredContent).toEqual({
      targetId: "main-window",
      action: "screenshot",
      mimeType: "image/png",
      capturedAt: 1_700_000_000_000,
      identityConsistent: true,
      postCheck: "inspected",
      window: { title: "Settings", mapped: true },
    })
    expect(JSON.stringify(out.payload).split(pngData)).toHaveLength(2)
  })

  it("keeps non-screenshot desktop results on the generic path", async () => {
    const tool = fakeTool("desktop_assist", "write", () => ({
      status: "submitted",
      targetId: "main-window",
      action: "press_key",
      key: "down",
    }))
    const out = await callWithHomeTool(
      tool,
      { id: "main-window", name: "Main", room: "Office", kind: "desktop", windowId: "0x1" },
      "desktop_assist",
    )
    const result = resultOf(out)
    expect(result.content).toEqual([
      {
        type: "text",
        text: JSON.stringify({
          status: "submitted",
          targetId: "main-window",
          action: "press_key",
          key: "down",
        }),
      },
    ])
    expect(result.structuredContent?.status).toBe("submitted")
  })

  it("strips an invalid desktop screenshot envelope instead of passing data through", async () => {
    const tool = fakeTool("desktop_assist", "write", () => ({
      status: "captured",
      targetId: "main-window",
      action: "screenshot",
      image: { mimeType: "image/gif", data: pngData, capturedAt: 1_700_000_000_000 },
    }))
    const out = await callWithHomeTool(
      tool,
      { id: "main-window", name: "Main", room: "Office", kind: "desktop", windowId: "0x1" },
      "desktop_assist",
    )
    const result = resultOf(out)
    expect(result.content.some((entry) => entry.type === "image")).toBe(false)
    expect(JSON.stringify(out.payload)).not.toContain(pngData)
    expect(result.structuredContent).toEqual({
      status: "captured",
      targetId: "main-window",
      action: "screenshot",
    })
  })

  it("maps a validated photo preview to native image content with assetId metadata", async () => {
    const tool = fakeTool("photo_library_find", "read", () => ({
      targetId: "photos",
      matches: [{ id: "asset-1" }],
      preview: { assetId: "asset-1", image: { ...validImage } },
      complete: true,
    }))
    const out = await callWithHomeTool(
      tool,
      {
        id: "photos",
        name: "Photos",
        room: "Office",
        kind: "photos",
        url: "https://photos.example",
        tokenEnv: "OFIOFO_COMPANION_PHOTOS",
        albumId: "123e4567-e89b-12d3-a456-426614174000",
      },
      "photo_library_find",
    )
    const result = resultOf(out)
    expect(result.content[1]).toEqual({ type: "image", data: pngData, mimeType: "image/png" })
    expect(result.structuredContent).toMatchObject({
      matches: [{ id: "asset-1" }],
      preview: { assetId: "asset-1", mimeType: "image/png", capturedAt: 1_700_000_000_000 },
    })
    expect(JSON.stringify(result.structuredContent)).not.toContain(pngData)
    expect(JSON.stringify(out.payload).split(pngData)).toHaveLength(2)
  })

  it("omits an invalid photo preview image from structuredContent", async () => {
    const tool = fakeTool("photo_library_find", "read", () => ({
      targetId: "photos",
      matches: [{ id: "asset-1" }],
      preview: {
        assetId: "asset-1",
        image: { mimeType: "image/png", data: "not!base64", capturedAt: 1_700_000_000_000 },
      },
    }))
    const out = await callWithHomeTool(
      tool,
      {
        id: "photos",
        name: "Photos",
        room: "Office",
        kind: "photos",
        url: "https://photos.example",
        tokenEnv: "OFIOFO_COMPANION_PHOTOS",
        albumId: "123e4567-e89b-12d3-a456-426614174000",
      },
      "photo_library_find",
    )
    const result = resultOf(out)
    expect(result.content.some((entry) => entry.type === "image")).toBe(false)
    expect(result.structuredContent?.preview).toEqual({ assetId: "asset-1", imageOmitted: true })
    expect(JSON.stringify(out.payload)).not.toContain("not!base64")
  })

  it.each([
    { preview: validImage, native: true },
    { preview: { ...validImage, mimeType: "image/gif" }, native: false },
  ])("keeps contact sheet preview bytes out of MCP metadata (native: $native)", async ({ preview, native }) => {
    const tool = fakeTool("local_video_contact_sheet", "write", () => ({
      status: "published",
      targetId: "workspace",
      artifactId: "art-sheet",
      preview,
    }))
    const out = await callWithHomeTool(
      tool,
      { id: "workspace", name: "Workspace", room: "Office", kind: "workspace" },
      "local_video_contact_sheet",
    )
    const result = resultOf(out)
    expect(result.content.slice(1)).toEqual(native
      ? [{ type: "image", data: pngData, mimeType: "image/png" }]
      : [])
    expect(result.structuredContent).toEqual({
      status: "published",
      targetId: "workspace",
      artifactId: "art-sheet",
      preview: native
        ? { mimeType: validImage.mimeType, capturedAt: validImage.capturedAt }
        : { imageOmitted: true },
    })
    expect(JSON.stringify(out.payload).split(pngData)).toHaveLength(native ? 2 : 1)
  })

  it("maps a browser tab screenshot to native image content with handle/origin metadata", async () => {
    const tool = fakeTool("browser_read_shared_tab", "read", () => ({
      targetId: "browser",
      action: "screenshot",
      handle: "tab-1",
      origin: "https://example.com",
      image: { ...validImage },
    }))
    const out = await callWithHomeTool(
      tool,
      {
        id: "browser",
        name: "Browser",
        room: "Office",
        kind: "browser",
        endpoint: "https://browser.example",
        tokenEnv: "OFIOFO_COMPANION_BROWSER",
        origins: ["https://example.com"],
      },
      "browser_read_shared_tab",
    )
    const result = resultOf(out)
    expect(result.content[1]).toEqual({ type: "image", data: pngData, mimeType: "image/png" })
    expect(result.structuredContent).toEqual({
      targetId: "browser",
      action: "screenshot",
      handle: "tab-1",
      origin: "https://example.com",
      mimeType: "image/png",
      capturedAt: 1_700_000_000_000,
    })
    expect(JSON.stringify(result.structuredContent)).not.toContain(pngData)
  })

  it("keeps a null photo preview as plain metadata with no image content", async () => {
    const tool = fakeTool("photo_library_find", "read", () => ({
      targetId: "photos",
      matches: [],
      preview: null,
    }))
    const out = await callWithHomeTool(
      tool,
      {
        id: "photos",
        name: "Photos",
        room: "Office",
        kind: "photos",
        url: "https://photos.example",
        tokenEnv: "OFIOFO_COMPANION_PHOTOS",
        albumId: "123e4567-e89b-12d3-a456-426614174000",
      },
      "photo_library_find",
    )
    const result = resultOf(out)
    expect(result.content.some((entry) => entry.type === "image")).toBe(false)
    expect(result.structuredContent?.preview).toBeNull()
  })
})

describe("dispatch: invalid bodies and batches", () => {
  it("rejects invalid request shapes with -32600", async () => {
    const missingMethod = await dispatch({ jsonrpc: "2.0", id: 9 }, deps)
    expect(missingMethod).toEqual({
      status: 200,
      payload: {
        jsonrpc: "2.0",
        id: 9,
        error: { code: -32600, message: "Invalid Request" },
      },
    })

    const wrongVersion = await dispatch(
      { jsonrpc: "1.0", id: 2, method: "ping" },
      deps
    )
    expect(wrongVersion).toEqual({
      status: 200,
      payload: {
        jsonrpc: "2.0",
        id: 2,
        error: { code: -32600, message: "Invalid Request" },
      },
    })
  })

  it("rejects bodies that cannot be interpreted at all with HTTP 400", async () => {
    for (const body of [undefined, null, "hello", 42, true, []]) {
      const out = await dispatch(body, deps)
      expect(out).toEqual({
        status: 400,
        payload: { error: "Invalid JSON-RPC request." },
      })
    }
  })

  it("answers a batch entry by entry and skips notifications", async () => {
    const out = await dispatch(
      [
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "nope/nope" },
        "junk",
        { jsonrpc: "2.0", id: 3, method: "tools/list" },
      ],
      deps
    )
    expect(out.status).toBe(200)
    const payload = out.payload as { id: unknown }[]
    expect(payload.map((entry) => entry.id)).toEqual([1, 2, null, 3])
    expect(payload[1]).toEqual({
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32601, message: "Method not found" },
    })
    expect(payload[2]).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    })
  })

  it("answers an all-notifications batch with 202", async () => {
    const out = await dispatch(
      [
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", method: "notifications/cancelled" },
      ],
      deps
    )
    expect(out).toEqual({ status: 202, payload: null })
  })
})
