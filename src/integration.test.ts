import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createApp, startApp } from "./app.ts"
import type { App, RunningApp } from "./app.ts"
import { AuditLog } from "./audit.ts"
import type { HomeTarget } from "./home/contract.ts"
import { LOCAL_VIDEO_MAX_INPUT_BYTES } from "./home/local-video-clip.ts"
import { JsonStore } from "./store.ts"

const dir = mkdtempSync(join(tmpdir(), "ofi-ofo-it-"))

let app: App
let running: RunningApp
let cookie = ""
let operatorToken = ""
let viewerToken = ""

async function call(
  path: string,
  body?: unknown,
  token?: string
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(running.mainUrl + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const set = response.headers.get("set-cookie")
  if (set) cookie = set.split(";")[0]
  const text = await response.text()
  return {
    status: response.status,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  }
}

async function mcp(
  message: unknown,
  token = operatorToken
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const response = await fetch(running.mainUrl + "/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(message),
  })
  const text = await response.text()
  return {
    status: response.status,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
  }
}

function result(body: Record<string, unknown> | null): Record<string, unknown> {
  return (body?.result ?? {}) as Record<string, unknown>
}

beforeAll(async () => {
  const store = new JsonStore(dir)
  store.mutate((state) => {
    state.settings.bind = "127.0.0.1"
    state.settings.port = 0
    state.settings.tunnelPort = 0
    state.settings.tunnelEnabled = false
    state.settings.logLevel = "error"
  })
  app = createApp({ store })
  running = await startApp(app)
})

afterAll(async () => {
  await running?.close()
  rmSync(dir, { recursive: true, force: true })
})

describe("local gateway over HTTP", () => {
  it("claims the first-run setup and signs in", async () => {
    const setup = await call("/api/setup")
    expect(setup.json.needsSetup).toBe(true)
    expect(typeof setup.json.setupToken).toBe("string")

    const claimed = await call("/api/setup", {
      token: setup.json.setupToken,
      username: "admin",
      password: "correct horse battery",
    })
    expect(claimed.status).toBe(200)
    expect(cookie).not.toBe("")

    const session = await call("/api/session")
    expect(session.status).toBe(200)
    expect(session.json.username).toBe("admin")
    expect((await call("/api/health")).json.ok).toBe(true)
  })

  it("creates operator and viewer keys", async () => {
    const operator = await call("/api/keys", {
      name: "Test agent",
      role: "operator",
      tools: "*",
    })
    expect(operator.status).toBe(200)
    operatorToken = String(operator.json.token)
    expect(operatorToken.startsWith("ofo_")).toBe(true)

    const viewer = await call("/api/keys", {
      name: "Read only",
      role: "viewer",
      tools: "*",
    })
    viewerToken = String(viewer.json.token)

    const list = await call("/api/keys")
    const keys = list.json.keys as Record<string, unknown>[]
    expect(keys).toHaveLength(2)
    expect(JSON.stringify(keys)).not.toContain("hash")
    expect(JSON.stringify(keys)).not.toContain("token")
  })

  it("serves only key routes and health through the tunnel listener", async () => {
    const tunnel = running.tunnelUrl
    const setup = await fetch(`${tunnel}/api/setup`)
    expect(setup.status).toBe(404)

    const login = await fetch(`${tunnel}/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "whatever" }),
    })
    expect(login.status).toBe(404)

    const health = await fetch(`${tunnel}/api/health`)
    expect(health.status).toBe(200)

    const bare = await fetch(`${tunnel}/mcp`, { method: "POST", body: "{}" })
    expect(bare.status).toBe(401)

    const sessionOnly = await fetch(`${tunnel}/v1/tools`, { headers: { cookie } })
    expect(sessionOnly.status).toBe(401)

    const mcp = await fetch(`${tunnel}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${operatorToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
    })
    expect(mcp.status).toBe(200)
  })

  it("serves MCP initialize, tools/list and a real tool call", async () => {
    const init = await mcp({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {} },
    })
    expect(init.status).toBe(200)
    expect(result(init.body).protocolVersion).toBe("2024-11-05")

    const list = await mcp({ jsonrpc: "2.0", id: 2, method: "tools/list" })
    const tools = result(list.body).tools as { name: string }[]
    expect(tools.map((tool) => tool.name)).toContain("system_info")

    const note = await mcp({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    })
    expect(note.status).toBe(202)

    const call = await mcp({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "system_info", arguments: {} },
    })
    const payload = result(call.body) as {
      isError: boolean
      structuredContent: { hostname: string; uptimeSeconds: number }
    }
    expect(payload.isError).toBe(false)
    expect(payload.structuredContent.hostname).toBeTruthy()
    expect(payload.structuredContent.uptimeSeconds).toBeGreaterThanOrEqual(0)
  })

  it("hides write tools from a viewer key", async () => {
    const list = await mcp(
      { jsonrpc: "2.0", id: 4, method: "tools/list" },
      viewerToken
    )
    const names = (result(list.body).tools as { name: string }[]).map(
      (tool) => tool.name
    )
    expect(names).toContain("system_info")
    expect(names).not.toContain("http_request")
    expect(names).not.toContain("adb_launch_app")

    const denied = await mcp(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "http_request",
          arguments: { url: "http://127.0.0.1" },
        },
      },
      viewerToken
    )
    expect((result(denied.body) as { isError: boolean }).isError).toBe(true)
  })

  it("exposes the REST API with the same tools and audit", async () => {
    const tools = await call("/v1/tools", undefined, operatorToken)
    expect(tools.status).toBe(200)
    const names = (tools.json.tools as { name: string }[]).map(
      (tool) => tool.name
    )
    expect(names).toContain("system_info")

    const direct = await call("/v1/tools/system_info", {}, operatorToken)
    expect(direct.status).toBe(200)
    expect(direct.json.ok).toBe(true)

    const audit = await call("/v1/audit", undefined, operatorToken)
    expect(audit.status).toBe(200)
    expect((audit.json.entries as unknown[]).length).toBeGreaterThan(0)

    const noKey = await fetch(running.mainUrl + "/v1/tools")
    expect(noKey.status).toBe(401)
  })

  it("answers an oversized JSON body with 413 instead of resetting the connection", async () => {
    const response = await fetch(running.mainUrl + "/v1/tools/system_info", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${operatorToken}`,
      },
      body: JSON.stringify({ padding: "x".repeat(2 * 1024 * 1024) }),
    })
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({ error: "Request body is too large." })
  })

  it("keeps audit history scoped when two keys share a name", async () => {
    const duplicate = await call("/api/keys", {
      name: "Test agent",
      role: "viewer",
      tools: "*",
    })
    expect(duplicate.status).toBe(200)
    const token = String(duplicate.json.token)
    const empty = await call("/v1/audit", undefined, token)
    expect(empty.json.entries).toEqual([])

    expect((await call("/v1/tools/system_info", {}, token)).status).toBe(200)
    const own = await call("/v1/audit?limit=1", undefined, token)
    expect(own.json.entries).toEqual([
      expect.objectContaining({ keyId: expect.any(String), tool: "system_info" }),
    ])
    const original = await call("/v1/audit", undefined, operatorToken)
    expect(original.json.entries).not.toContainEqual(
      expect.objectContaining({ keyId: (own.json.entries as { keyId: string }[])[0].keyId })
    )
  })

  it("advertises the manual public URL when the tunnel is off", async () => {
    app.store.mutate((state) => {
      state.settings.publicUrl = "https://gateway.example.test/"
    })
    const tunnel = await call("/api/tunnel")
    expect(tunnel.status).toBe(200)
    expect(tunnel.json.mcpUrl).toBe("https://gateway.example.test/mcp")
  })

  it("reports tunnel disabled and serves the event stream", async () => {
    const overview = await call("/api/overview")
    expect(overview.status).toBe(200)
    expect((overview.json.counts as { keys: number }).keys).toBe(3)
    expect((overview.json.tunnel as { state: string }).state).toBe("disabled")

    const controller = new AbortController()
    const stream = await fetch(running.mainUrl + "/api/events", {
      headers: { cookie },
      signal: controller.signal,
    })
    expect(stream.status).toBe(200)
    const reader = stream.body?.getReader()
    const first = await reader?.read()
    expect(new TextDecoder().decode(first?.value).slice(0, 20)).toContain(
      "retry:"
    )
    controller.abort()
  })

  it("lets workspace tools open sources up to the largest tool input cap", async () => {
    const root = join(dir, "videos")
    mkdirSync(root)
    writeFileSync(join(root, "clip.mp4"), "not really a video")
    const target: HomeTarget = {
      id: "videos",
      name: "Videos",
      room: "Office",
      kind: "workspace",
      root,
    }
    app.store.mutate((state) => {
      state.home.targets.push(target)
    })
    const opened = await app.workspace
      .forPrincipal("key:test", [target])
      .open("videos", "clip.mp4", LOCAL_VIDEO_MAX_INPUT_BYTES)
    expect(Buffer.from(opened.bytes).toString()).toBe("not really a video")
  })

  it("restores audit metadata from a bounded tail without exposing old arguments", () => {
    const path = join(dir, "legacy-audit.jsonl")
    const entry = {
      at: 1,
      tool: "system_info",
      effect: "read",
      via: "local",
      caller: "Test agent",
      ok: true,
      durationMs: 1,
    }
    writeFileSync(path, [
      JSON.stringify({ ...entry, input: { text: "x".repeat(600_000) } }),
      JSON.stringify({ ...entry, at: 2, input: { text: "old arguments" } }),
      '{"at":',
    ].join("\n"))

    const audit = new AuditLog(path)
    expect(audit.recent()).toEqual([{ ...entry, at: 2 }])
    expect(audit.recent({ keyId: "test-key" })).toEqual([])
  })
})
