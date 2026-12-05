import { createServer, type Server } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { createApp, startApp } from "./app.ts"
import type { RunningApp } from "./app.ts"
import { createAgentKey, createSession, SESSION_COOKIE } from "./auth.ts"
import { JsonStore } from "./store.ts"
import type { HomeConfig } from "./home/contract.ts"

/**
 * Detached gateway end-to-end cases over real HTTP (REST + MCP listeners),
 * real agent keys/grants, the dashboard session cookie, and a local fake
 * browser companion over loopback HTTP. These complement the worker unit
 * suites: they prove the assembled application path — auth, policy,
 * executor principal scoping, workspace approval/download grants, and
 * browser principal/origin handling — rather than isolated handlers.
 */

const dir = mkdtempSync(join(tmpdir(), "ofi-workstation-e2e-"))
const store = new JsonStore(dir)
const mountedRoot = join(dir, "mounted-files")

const ASSET = Buffer.alloc(300_000)
for (let i = 0; i < ASSET.length; i += 1) ASSET[i] = i % 251
const PNG_DATA = Buffer.concat([
  Buffer.from("89504e470d0a1a0a", "hex"),
  Buffer.alloc(48, 11),
]).toString("base64")

const COMPANION_SECRET = "e2e-companion-secret"

interface CompanionCall {
  action: string
  principalHeader: string | undefined
  principalBody: unknown
  authorization: string | undefined
  allowedOrigins: unknown
}

const companionCalls: CompanionCall[] = []
let companionMode: "ok" | "wrong-origin" = "ok"
let companionServer: Server
let companionPort = 0

let running: RunningApp
let adminHeaders: Record<string, string>
let viewerPick: Awaited<ReturnType<typeof createAgentKey>>
let otherViewer: Awaited<ReturnType<typeof createAgentKey>>
let browserOpA: Awaited<ReturnType<typeof createAgentKey>>
let browserOpB: Awaited<ReturnType<typeof createAgentKey>>
let browserViewer: Awaited<ReturnType<typeof createAgentKey>>

function startFakeCompanion(): Promise<void> {
  companionServer = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" })
        res.end(JSON.stringify(payload))
      }
      if (req.method !== "POST" || req.url !== "/v1/browser") {
        send(404, { ok: false, error: "not found" })
        return
      }
      let body: Record<string, unknown> = {}
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
      } catch {
        send(400, { ok: false, error: "bad json" })
        return
      }
      companionCalls.push({
        action: String(body.action ?? ""),
        principalHeader: req.headers["x-ofiofo-principal"] as string | undefined,
        principalBody: body.principal,
        authorization: req.headers.authorization,
        allowedOrigins: body.allowedOrigins,
      })
      if (req.headers.authorization !== `Bearer ${COMPANION_SECRET}`) {
        send(401, { ok: false, error: "bad token" })
        return
      }
      const snapshotOrigin =
        companionMode === "wrong-origin" ? "https://evil.example" : "https://example.com"
      switch (body.action) {
        case "list":
          send(200, {
            ok: true,
            tabs: [
              {
                handle: "tab-handle-1",
                kind: "lent",
                origin: "https://example.com",
                url: "https://example.com/page?token=secret-query",
                title: "Example",
                leased: false,
              },
              {
                handle: "tab-handle-2",
                kind: "managed",
                origin: "https://evil.example",
                url: "https://evil.example/",
                title: "Excluded",
                leased: false,
              },
            ],
          })
          return
        case "snapshot":
          send(200, {
            ok: true,
            origin: snapshotOrigin,
            snapshotId: 7,
            snapshot: '- main\n  - heading "Example" [ref=e1]',
            url: `${snapshotOrigin}/page?token=secret-query`,
            title: "Example",
          })
          return
        case "screenshot":
          send(200, { ok: true, origin: "https://example.com", data: PNG_DATA })
          return
        default:
          send(200, {
            ok: true,
            origin: "https://example.com",
            handle: typeof body.handle === "string" ? body.handle : "tab-handle-9",
            url: "https://example.com/page",
            title: "Example",
            snapshotId: 8,
          })
      }
    })
  })
  return new Promise((resolve) => {
    companionServer.listen(0, "127.0.0.1", () => {
      const address = companionServer.address()
      if (address && typeof address === "object") companionPort = address.port
      resolve()
    })
  })
}

function keyHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" }
}

interface McpResult {
  isError?: boolean
  content?: Array<Record<string, unknown>>
  structuredContent?: Record<string, any>
}

async function mcp(token: string, name: string, args: Record<string, unknown>): Promise<McpResult> {
  const response = await fetch(`${running.tunnelUrl}/mcp`, {
    method: "POST",
    headers: keyHeaders(token),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  })
  expect(response.status).toBe(200)
  const payload = (await response.json()) as { result: McpResult }
  return payload.result
}

async function restTool(
  token: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<{ status: number; body: any }> {
  const response = await fetch(`${running.tunnelUrl}/v1/tools/${tool}`, {
    method: "POST",
    headers: keyHeaders(token),
    body: JSON.stringify(args),
  })
  return { status: response.status, body: await response.json() }
}

beforeAll(async () => {
  vi.stubEnv("OFIOFO_COMPANION_BROWSER", COMPANION_SECRET)
  await startFakeCompanion()
  const { mkdirSync } = await import("node:fs")
  mkdirSync(mountedRoot, { recursive: true })
  store.mutate((state) => {
    state.settings = {
      ...state.settings,
      bind: "127.0.0.1",
      port: 0,
      tunnelPort: 0,
      tunnelEnabled: false,
    }
  })
  const { cookie } = createSession(store)
  adminHeaders = { cookie: `${SESSION_COOKIE}=${cookie}`, "content-type": "application/json" }

  viewerPick = await createAgentKey(store, {
    name: "Scoped viewer",
    role: "viewer",
    tools: ["local_pick_file", "local_read_artifact"],
  })
  otherViewer = await createAgentKey(store, {
    name: "Other viewer",
    role: "viewer",
    tools: ["local_pick_file", "local_read_artifact"],
  })
  browserOpA = await createAgentKey(store, {
    name: "Browser operator A",
    role: "operator",
    tools: ["browser_read_shared_tab", "browser_control"],
  })
  browserOpB = await createAgentKey(store, {
    name: "Browser operator B",
    role: "operator",
    tools: ["browser_read_shared_tab", "browser_control"],
  })
  browserViewer = await createAgentKey(store, {
    name: "Browser viewer",
    role: "viewer",
    tools: "*",
  })

  const config: HomeConfig = {
    targets: [
      { id: "desk-files", name: "Desk Files", room: "Office", kind: "workspace", root: mountedRoot },
      {
        id: "work-browser",
        name: "Work browser",
        room: "Office",
        kind: "browser",
        endpoint: `http://127.0.0.1:${companionPort}/`,
        tokenEnv: "OFIOFO_COMPANION_BROWSER",
        origins: ["https://example.com"],
      },
    ],
    grants: [
      // Scoped viewer: pick only at first. Download needs the separate
      // local_read_artifact grant added mid-test below.
      { keyId: viewerPick.key.id, tool: "local_pick_file", targets: ["desk-files"] },
      { keyId: otherViewer.key.id, tool: "local_pick_file", targets: ["desk-files"] },
      { keyId: otherViewer.key.id, tool: "local_read_artifact", targets: ["desk-files"] },
      { keyId: browserOpA.key.id, tool: "browser_read_shared_tab", targets: ["work-browser"] },
      { keyId: browserOpA.key.id, tool: "browser_control", targets: ["work-browser"] },
      { keyId: browserOpB.key.id, tool: "browser_read_shared_tab", targets: ["work-browser"] },
      { keyId: browserOpB.key.id, tool: "browser_control", targets: ["work-browser"] },
      { keyId: browserViewer.key.id, tool: "browser_read_shared_tab", targets: ["work-browser"] },
      { keyId: browserViewer.key.id, tool: "browser_control", targets: ["work-browser"] },
    ],
  }
  store.mutate((state) => {
    state.home = config
  })

  running = await startApp(createApp({ store, logLevel: "error" }))
})

afterAll(async () => {
  await running?.close().catch(() => {})
  await new Promise<void>((resolve) => companionServer?.close(() => resolve()))
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

it("scoped viewer picks over REST+MCP, owner approves by cookie upload, download needs its own grant", async () => {
  const message = "Please pick the report file."

  // Ask over REST.
  const asked = await restTool(viewerPick.token, "local_pick_file", {
    targetId: "desk-files",
    message,
  })
  expect(asked.status).toBe(200)
  expect(asked.body.result).toMatchObject({ status: "waiting", targetId: "desk-files" })
  const requestId = asked.body.result.requestId as string
  expect(typeof requestId).toBe("string")

  // Ask again over MCP (same target+message de-duplicates to same request).
  const askedMcp = await mcp(viewerPick.token, "local_pick_file", {
    targetId: "desk-files",
    message,
  })
  expect(askedMcp.isError).toBe(false)
  expect(askedMcp.structuredContent).toMatchObject({ status: "waiting", requestId })

  // Unauthenticated approval is denied and the request stays pending.
  const unauthenticated = await fetch(
    `${running.mainUrl}/api/workspace/requests/${requestId}/approve`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ artifactId: "artifact:00000000-0000-0000-0000-000000000000" }),
    },
  )
  expect([401, 403]).toContain(unauthenticated.status)

  // Tunneled approval does not exist on the tunnel listener (dashboard
  // routes are never served there), even with the admin cookie.
  const tunneled = await fetch(`${running.tunnelUrl}/api/workspace/requests/${requestId}/approve`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ artifactId: "artifact:00000000-0000-0000-0000-000000000000" }),
  })
  expect(tunneled.status).toBe(404)

  // An agent key cannot approve over the main listener either.
  const keyApproval = await fetch(`${running.mainUrl}/api/workspace/requests/${requestId}/approve`, {
    method: "POST",
    headers: keyHeaders(viewerPick.token),
    body: JSON.stringify({ artifactId: "artifact:00000000-0000-0000-0000-000000000000" }),
  })
  expect(keyApproval.status).toBe(403)

  const listed = await (
    await fetch(`${running.mainUrl}/api/workspace/requests`, { headers: adminHeaders })
  ).json() as { requests: Array<{ requestId: string }> }
  expect(listed.requests.map((r) => r.requestId)).toContain(requestId)

  // Dashboard cookie: chunk upload (300_000 bytes > 256 KiB chunk cap).
  const created = await fetch(`${running.mainUrl}/api/workspace/uploads`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ requestId }),
  })
  expect(created.status).toBe(200)
  const { upload } = (await created.json()) as {
    upload: { uploadId: string; chunkMaxBytes: number }
  }
  let offset = 0
  let chunkCount = 0
  while (offset < ASSET.length) {
    const chunk = ASSET.subarray(offset, offset + upload.chunkMaxBytes)
    const appended = await fetch(`${running.mainUrl}/api/workspace/uploads/${upload.uploadId}/chunks`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ offset, data: chunk.toString("base64") }),
    })
    expect(appended.status).toBe(200)
    offset = ((await appended.json()) as { upload: { offset: number } }).upload.offset
    chunkCount += 1
  }
  expect(chunkCount).toBeGreaterThan(1)
  const completed = await fetch(`${running.mainUrl}/api/workspace/uploads/${upload.uploadId}/complete`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ name: "report.bin" }),
  })
  expect(completed.status).toBe(200)
  const artifactId = ((await completed.json()) as { artifact: { artifactId: string } }).artifact
    .artifactId

  // Dashboard cookie approves.
  const approved = await fetch(`${running.mainUrl}/api/workspace/requests/${requestId}/approve`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ artifactId }),
  })
  expect(approved.status).toBe(200)

  // Picker re-submit over MCP now returns only artifact metadata.
  const picked = await mcp(viewerPick.token, "local_pick_file", {
    targetId: "desk-files",
    message,
  })
  expect(picked.isError).toBe(false)
  expect(picked.structuredContent).toEqual({
    targetId: "desk-files",
    status: "approved",
    artifactId,
    name: "report.bin",
    size: ASSET.length,
  })

  // Same key cannot download yet: no local_read_artifact grant.
  const deniedRead = await restTool(viewerPick.token, "local_read_artifact", {
    targetId: "desk-files",
    artifactId,
  })
  expect(deniedRead.status).toBe(403)
  expect(deniedRead.body.error.code).toBe("denied")

  // Another principal with its own read grant still cannot read this
  // caller's artifact (indistinguishable from missing).
  const otherRead = await mcp(otherViewer.token, "local_read_artifact", {
    targetId: "desk-files",
    artifactId,
  })
  expect(otherRead.isError).toBe(true)
  expect(JSON.stringify(otherRead)).not.toContain(ASSET.subarray(0, 48).toString("base64"))

  // Adding the exact local_read_artifact grant (dashboard config PUT)
  // allows byte-accurate retrieval by the requesting key.
  const current = (await (
    await fetch(`${running.mainUrl}/api/home`, { headers: adminHeaders })
  ).json()) as { config: HomeConfig; revision: string }
  const saved = await fetch(`${running.mainUrl}/api/home`, {
    method: "PUT",
    headers: adminHeaders,
    body: JSON.stringify({
      revision: current.revision,
      config: {
        ...current.config,
        grants: [
          ...current.config.grants,
          { keyId: viewerPick.key.id, tool: "local_read_artifact", targets: ["desk-files"] },
        ],
      },
    }),
  })
  expect(saved.status, await saved.text()).toBe(200)

  const received: Buffer[] = []
  let readOffset = 0
  for (;;) {
    const chunk = await restTool(viewerPick.token, "local_read_artifact", {
      targetId: "desk-files",
      artifactId,
      offset: readOffset,
    })
    expect(chunk.status).toBe(200)
    const result = chunk.body.result as {
      data: string
      nextOffset: number
      eof: boolean
      size: number
      name: string
    }
    expect(result.name).toBe("report.bin")
    expect(result.size).toBe(ASSET.length)
    received.push(Buffer.from(result.data, "base64"))
    readOffset = result.nextOffset
    if (result.eof) break
    expect(received.length).toBeLessThan(20)
  }
  expect(Buffer.concat(received).equals(ASSET)).toBe(true)
})

it("browser tools send distinct principals to the fake companion and reject viewer control / wrong origin", async () => {
  companionCalls.length = 0

  // Operator A lists shared tabs; the evil-origin tab is excluded.
  const listA = await mcp(browserOpA.token, "browser_read_shared_tab", {
    targetId: "work-browser",
    action: "list",
  })
  expect(listA.isError).toBe(false)
  expect(listA.structuredContent?.tabs).toEqual([
    expect.objectContaining({
      handle: "tab-handle-1",
      kind: "lent",
      origin: "https://example.com",
    }),
  ])

  // Operator B lists too; the companion must see a distinct principal.
  const listB = await mcp(browserOpB.token, "browser_read_shared_tab", {
    targetId: "work-browser",
    action: "list",
  })
  expect(listB.isError).toBe(false)
  const listPrincipals = companionCalls
    .filter((call) => call.action === "list")
    .map((call) => call.principalHeader)
  expect(listPrincipals).toEqual([`key:${browserOpA.key.id}`, `key:${browserOpB.key.id}`])
  expect(companionCalls.every((call) => call.authorization === `Bearer ${COMPANION_SECRET}`)).toBe(true)
  expect(companionCalls.every((call) => call.principalBody === call.principalHeader)).toBe(true)

  // Snapshot over MCP carries the same principal.
  const snapshot = await mcp(browserOpA.token, "browser_read_shared_tab", {
    targetId: "work-browser",
    action: "snapshot",
    handle: "tab-handle-1",
  })
  expect(snapshot.isError).toBe(false)
  expect(snapshot.structuredContent?.snapshot).toContain("heading")

  // Wrong-origin snapshot response is rejected by the gateway tool.
  companionMode = "wrong-origin"
  const wrongOrigin = await mcp(browserOpA.token, "browser_read_shared_tab", {
    targetId: "work-browser",
    action: "snapshot",
    handle: "tab-handle-1",
  })
  companionMode = "ok"
  expect(wrongOrigin.isError).toBe(true)
  expect(JSON.stringify(wrongOrigin.content)).toContain("origin is not allowed")

  // Viewer control is rejected by policy before the companion is called,
  // even though this viewer holds a browser_control grant.
  const callsBeforeViewer = companionCalls.length
  const viewerControl = await mcp(browserViewer.token, "browser_control", {
    targetId: "work-browser",
    action: "navigate",
    handle: "tab-handle-1",
    url: "https://example.com/next",
  })
  expect(viewerControl.isError).toBe(true)
  expect(JSON.stringify(viewerControl.content)).toContain("read-only")
  expect(companionCalls.length).toBe(callsBeforeViewer)

  // Wrong-origin navigate is rejected before the companion is called.
  const wrongNavigate = await mcp(browserOpA.token, "browser_control", {
    targetId: "work-browser",
    action: "navigate",
    handle: "tab-handle-1",
    url: "https://evil.example/x",
  })
  expect(wrongNavigate.isError).toBe(true)
  expect(companionCalls.length).toBe(callsBeforeViewer)

  // Allowed navigate reaches the companion with operator A's principal.
  const navigated = await mcp(browserOpA.token, "browser_control", {
    targetId: "work-browser",
    action: "navigate",
    handle: "tab-handle-1",
    url: "https://example.com/next",
  })
  expect(navigated.isError).toBe(false)
  expect(navigated.structuredContent).toMatchObject({
    status: "accepted",
    action: "navigate",
    origin: "https://example.com",
  })
  const navigateCall = companionCalls.at(-1)
  expect(navigateCall?.action).toBe("navigate")
  expect(navigateCall?.principalHeader).toBe(`key:${browserOpA.key.id}`)

  // Screenshot maps to native MCP image content with metadata only.
  const shot = await mcp(browserOpA.token, "browser_read_shared_tab", {
    targetId: "work-browser",
    action: "screenshot",
    handle: "tab-handle-1",
  })
  expect(shot.isError).toBe(false)
  expect(shot.content?.[1]).toEqual({ type: "image", data: PNG_DATA, mimeType: "image/png" })
  expect(JSON.stringify(shot.structuredContent)).not.toContain(PNG_DATA)
})
