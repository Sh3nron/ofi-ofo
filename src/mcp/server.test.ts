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
  Logger,
  StoreApi,
  ToolContext,
  ToolDefinition,
} from "../types.ts"
import { dispatch } from "./server.ts"
import type { McpDeps } from "./server.ts"

const dir = mkdtempSync(join(tmpdir(), "ofi-ofo-mcp-test-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const log: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

const state = defaultState()
state.settings = { ...defaultSettings(), tools: {} }

const store: StoreApi = {
  path: join(dir, "gateway.json"),
  snapshot: () => structuredClone(state),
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
  store,
  devices: {
    adbDevices: () => [],
    adbDevice: () => null,
    homeAssistant: () => null,
    status: () => [],
  },
  exec: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }),
  fetch,
  now: () => Date.now(),
  log,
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
    expect(
      audit
        .readAll()
        .some((entry) => entry.tool === "echo_text" && entry.via === "cloud")
    ).toBe(true)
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
