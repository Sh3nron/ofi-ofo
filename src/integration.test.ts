import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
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
    for (const path of [
      "/",
      "/app.js",
      "/theme-init.js",
      "/assets/index.js",
      "/some/deep-link",
    ]) {
      expect((await fetch(tunnel + path)).status, path).toBe(404)
    }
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

    for (const path of [
      "/api/access/catalog",
      "/api/onboarding",
      "/api/sessions",
      "/api/activity/stats?range=24h",
      "/api/devices/summary",
      "/api/connect",
      "/api/audit/export.csv",
      "/api/keys/key_test/access",
      "/api/devices/adb/dev_test/packages",
    ]) {
      expect((await fetch(tunnel + path, { headers: { cookie } })).status, path).toBe(404)
    }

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

  it("returns JSON 404s for unknown API paths, not the dashboard HTML", async () => {
    for (const path of ["/api/nope", "/api", "/v1/nope", "/mcp/nope"]) {
      const response = await fetch(running.mainUrl + path)
      expect(response.status, path).toBe(404)
      expect(response.headers.get("content-type"), path).toBe(
        "application/json; charset=utf-8"
      )
      expect(await response.json()).toEqual({ error: "Not found" })
    }
    // Extensionless non-API paths still boot the dashboard SPA.
    const deepLink = await fetch(running.mainUrl + "/settings/home-access")
    expect(deepLink.status).toBe(200)
    expect(deepLink.headers.get("content-type")).toContain("text/html")
  })

  it("serves the built React dashboard, its assets and a strict CSP", async () => {
    // Keep this in lockstep with src/http/static.ts. The app has no inline
    // scripts and no external fonts, images or requests; style-src allows
    // inline style attributes because Radix and Motion position their layers
    // through style="" (React writes the same attribute).
    const CSP =
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

    for (const path of ["/", "/agents/key_x", "/setup"]) {
      const response = await fetch(running.mainUrl + path)
      const html = await response.text()
      expect(response.status, path).toBe(200)
      expect(response.headers.get("content-type"), path).toContain("text/html")
      expect(response.headers.get("content-security-policy"), path).toBe(CSP)
      expect(response.headers.get("cache-control"), path).toBe("no-store")
      expect(html, path).toContain('<div id="root"></div>')
      expect(html, path).not.toContain("app.js")
    }

    const index = await (await fetch(running.mainUrl + "/")).text()
    const asset = index.match(/src="(\/assets\/[^"]+\.js)"/)?.[1]
    expect(asset).toBeTruthy()
    const script = await fetch(running.mainUrl + String(asset))
    expect(script.status).toBe(200)
    expect(script.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8"
    )
    expect(script.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable"
    )
    expect(script.headers.get("x-content-type-options")).toBe("nosniff")
    expect((await script.text()).length).toBeGreaterThan(1000)

    const css = index.match(/href="(\/assets\/[^"]+\.css)"/)?.[1]
    expect(css).toBeTruthy()
    const styles = await fetch(running.mainUrl + String(css))
    expect(styles.status).toBe(200)
    expect(styles.headers.get("content-type")).toBe("text/css; charset=utf-8")
    expect(styles.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable"
    )

    const theme = await fetch(running.mainUrl + "/theme-init.js")
    expect(theme.status).toBe(200)
    expect(theme.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8"
    )
    expect(theme.headers.get("cache-control")).toBe("no-cache")

    // A stale hash (or any missing asset) is a 404, never the SPA HTML: an
    // old page must fail loudly instead of booting against deleted chunks.
    for (const path of ["/assets/x.js", "/assets/index-00000000.js", "/app.js"]) {
      const missing = await fetch(running.mainUrl + path)
      expect(missing.status, path).toBe(404)
      expect(missing.headers.get("content-type"), path).toBe(
        "application/json; charset=utf-8"
      )
      expect(await missing.json()).toEqual({ error: "Not found" })
    }
  })

  it("answers HEAD from the GET route with headers and no body", async () => {
    const get = await fetch(running.mainUrl + "/api/health")
    const getBody = await get.text()
    const head = await fetch(running.mainUrl + "/api/health", { method: "HEAD" })
    expect(head.status).toBe(get.status)
    expect(head.headers.get("content-type")).toBe(
      get.headers.get("content-type")
    )
    expect(head.headers.get("content-length")).toBe(
      String(Buffer.byteLength(getBody))
    )
    expect(await head.text()).toBe("")

    const missing = await fetch(running.mainUrl + "/api/nope", {
      method: "HEAD",
    })
    expect(missing.status).toBe(404)
    expect(missing.headers.get("content-type")).toBe(
      "application/json; charset=utf-8"
    )
    expect(await missing.text()).toBe("")

    const dashboard = await fetch(running.mainUrl + "/", { method: "HEAD" })
    expect(dashboard.status).toBe(200)
    expect(dashboard.headers.get("content-type")).toContain("text/html")
    expect(await dashboard.text()).toBe("")
  })

  it("answers HEAD for the SSE route without opening a stream", async () => {
    const response = await fetch(running.mainUrl + "/api/events", {
      method: "HEAD",
      headers: { cookie },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    expect(await response.text()).toBe("")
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

  it("closes the connection after a declared-length 413 without reading the body", async () => {
    const url = new URL(running.mainUrl)
    const result = await new Promise<{ response: string; closed: boolean }>(
      (resolve, reject) => {
        const socket = connect(Number(url.port), url.hostname)
        let response = ""
        const timer = setTimeout(() => {
          socket.destroy()
          reject(new Error("server did not close the refused request"))
        }, 2000)
        socket.setEncoding("latin1")
        socket.once("connect", () => {
          socket.write(
            [
              "POST /v1/tools/system_info HTTP/1.1",
              `Host: ${url.hostname}:${url.port}`,
              `Authorization: Bearer ${operatorToken}`,
              "Content-Type: application/json",
              "Content-Length: 4194304",
              "Connection: keep-alive",
              "",
              "x",
            ].join("\r\n")
          )
        })
        socket.on("data", (chunk) => {
          response += chunk
        })
        socket.once("error", (error) => {
          clearTimeout(timer)
          reject(error)
        })
        socket.once("close", () => {
          clearTimeout(timer)
          resolve({ response, closed: true })
        })
      }
    )
    expect(result.closed).toBe(true)
    expect(result.response).toContain(" 413 ")
    expect(result.response.toLowerCase()).toContain("connection: close")
    expect(result.response).toContain("Request body is too large.")
  })

  it("cuts off a chunked body after the bounded drain allowance", async () => {
    const url = new URL(running.mainUrl)
    const maxBytes = 32 * 1024 * 1024
    const result = await new Promise<{
      response: string
      sentAtResponse: number
      closed: boolean
    }>((resolve, reject) => {
      const socket = connect(Number(url.port), url.hostname)
      const frame = `${(64 * 1024).toString(16)}\r\n${"x".repeat(64 * 1024)}\r\n`
      let sent = 0
      let response = ""
      let stopped = false
      let settled = false
      let sentAtResponse = -1
      const done = (value: {
        response: string
        sentAtResponse: number
        closed: boolean
      }) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      }
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error("server did not answer the chunked body"))
      }, 3000)
      socket.setEncoding("latin1")
      const pump = () => {
        while (!stopped && sent < maxBytes) {
          sent += frame.length
          if (!socket.write(frame)) {
            socket.once("drain", pump)
            return
          }
        }
      }
      socket.once("connect", () => {
        socket.write(
          [
            "POST /v1/tools/system_info HTTP/1.1",
            `Host: ${url.hostname}:${url.port}`,
            `Authorization: Bearer ${operatorToken}`,
            "Content-Type: application/json",
            "Transfer-Encoding: chunked",
            "Connection: keep-alive",
            "",
            "",
          ].join("\r\n")
        )
        pump()
      })
      socket.on("data", (chunk) => {
        response += chunk
        if (!stopped && response.includes(" 413 ")) {
          stopped = true
          sentAtResponse = sent
        }
      })
      socket.once("error", (error) => {
        // A client that keeps streaming past the allowance may see the
        // connection reset after the 413 has already been written.
        if (response.includes(" 413 ")) {
          done({ response, sentAtResponse, closed: true })
        } else {
          clearTimeout(timer)
          reject(error)
        }
      })
      socket.once("close", () => {
        done({ response, sentAtResponse, closed: true })
      })
    })
    expect(result.closed).toBe(true)
    expect(result.response).toContain(" 413 ")
    expect(result.response).toContain("Request body is too large.")
    expect(result.sentAtResponse).toBeGreaterThan(0)
    expect(result.sentAtResponse).toBeLessThan(8 * 1024 * 1024)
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
    const counts = overview.json.counts as { tools: number; totalTools: number }
    expect(counts.totalTools).toBeGreaterThanOrEqual(counts.tools)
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
