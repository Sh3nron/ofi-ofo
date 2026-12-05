import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createApp, type App } from "../../app.ts"
import { JsonStore } from "../../store.ts"
import type { Caller } from "../../types.ts"
import type { RouteContext } from "../http.ts"
import { workspaceRoutes } from "./workspace.ts"

const KEY_ID = "key-test-1"
const KEY_PRINCIPAL = `key:${KEY_ID}`
const SESSION_CALLER: Caller = {
  kind: "session",
  sessionId: "session-test-1",
  role: "admin",
  label: "dashboard",
}
const KEY_CALLER: Caller = {
  kind: "key",
  keyId: KEY_ID,
  name: "Laptop agent",
  role: "operator",
  tools: "*",
  label: "Laptop agent",
}

interface Harness {
  app: App
  dir: string
  mountedRoot: string
  requestId: string
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()?.()
  }
})

function findRoute(method: string, routePath: string) {
  const route = workspaceRoutes.find(
    (candidate) => candidate.method === method && candidate.path === routePath
  )
  if (!route) throw new Error(`no workspace route ${method} ${routePath}`)
  return route
}

async function call(
  app: App,
  method: string,
  routePath: string,
  options: {
    caller?: Caller
    params?: Record<string, string>
    body?: unknown
  } = {}
): Promise<Response> {
  const route = findRoute(method, routePath)
  const ctx = {
    app,
    caller: options.caller ?? SESSION_CALLER,
    params: options.params ?? {},
    body: options.body,
    url: new URL("http://localhost/api/workspace/requests"),
    cookies: {},
    req: {},
    res: {},
    tunnel: false,
  } as unknown as RouteContext
  const response = await route.handler(ctx)
  if (!(response instanceof Response)) {
    throw new Error(`route ${method} ${routePath} did not return a Response`)
  }
  return response
}

async function makeHarness(options: { withRoot?: boolean } = {}): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), "ofi-workspace-routes-"))
  const mountedRoot = path.join(dir, "mounted")
  await mkdir(mountedRoot, { recursive: true })
  const store = new JsonStore(dir)
  const app = createApp({ store })
  const service = app.workspace
  cleanups.push(async () => {
    await service.close().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  })
  store.mutate((state) => {
    state.keys = [
      {
        id: KEY_ID,
        name: "Laptop agent",
        prefix: `ofo_${KEY_ID}`,
        hash: "unused",
        role: "operator",
        tools: "*",
        createdAt: 1,
      },
    ]
    state.home = {
      targets: [
        {
          id: "desk-files",
          name: "Desk Files",
          room: "Office",
          kind: "workspace",
          ...(options.withRoot === false ? {} : { root: mountedRoot }),
        },
      ],
      grants: [
        { keyId: KEY_ID, tool: "local_pick_file", targets: ["desk-files"] },
      ],
    }
  })

  const picked = await app.workspace
    .forPrincipal(KEY_PRINCIPAL, store.read("home").targets)
    .pick("desk-files", "Please pick the invoice PDF.")
  if (!("status" in picked) || picked.status !== "waiting") {
    throw new Error("expected a waiting request")
  }
  return { app, dir, mountedRoot, requestId: picked.requestId }
}

async function uploadThroughRoutes(
  app: App,
  requestId: string,
  text: string,
  name = "invoice.txt"
): Promise<string> {
  const created = await call(app, "POST", "/api/workspace/uploads", {
    body: { requestId },
  })
  expect(created.status).toBe(200)
  const { upload } = (await created.json()) as {
    upload: { uploadId: string; chunkMaxBytes: number }
  }
  const bytes = new TextEncoder().encode(text)
  let offset = 0
  while (offset < bytes.byteLength) {
    const chunk = bytes.subarray(offset, offset + upload.chunkMaxBytes)
    const appended = await call(app, "POST", "/api/workspace/uploads/:id/chunks", {
      params: { id: upload.uploadId },
      body: { offset, data: Buffer.from(chunk).toString("base64") },
    })
    expect(appended.status).toBe(200)
    offset = ((await appended.json()) as { upload: { offset: number } }).upload
      .offset
  }
  const completed = await call(app, "POST", "/api/workspace/uploads/:id/complete", {
    params: { id: upload.uploadId },
    body: { name },
  })
  expect(completed.status).toBe(200)
  const { artifact } = (await completed.json()) as {
    artifact: { artifactId: string }
  }
  return artifact.artifactId
}

describe("workspace routes registration", () => {
  it("are all session-only dashboard routes", () => {
    expect(workspaceRoutes.length).toBeGreaterThan(0)
    for (const route of workspaceRoutes) {
      expect(route.auth).toBe("session")
    }
  })
})

describe("workspace request listing", () => {
  it("lists pending requests with display labels and no principals or roots", async () => {
    const h = await makeHarness()
    const response = await call(h.app, "GET", "/api/workspace/requests")
    expect(response.status).toBe(200)
    const text = await response.text()
    const data = JSON.parse(text) as { requests: Array<Record<string, unknown>> }
    expect(data.requests).toHaveLength(1)
    expect(data.requests[0]).toMatchObject({
      requestId: h.requestId,
      targetId: "desk-files",
      targetName: "Desk Files",
      hasRoot: true,
      message: "Please pick the invoice PDF.",
      requestedBy: "Laptop agent",
    })
    expect(text).not.toContain(h.mountedRoot)
    expect(text).not.toContain(KEY_PRINCIPAL)
    expect(text).not.toContain(KEY_ID)
  })

  it("rejects agent-key callers even when the handler is invoked directly", async () => {
    const h = await makeHarness()
    const response = await call(h.app, "GET", "/api/workspace/requests", {
      caller: KEY_CALLER,
    })
    expect(response.status).toBe(403)
  })

  it("reports 503 when no workspace service is attached", async () => {
    const h = await makeHarness()
    ;(h.app as { workspace?: unknown }).workspace = undefined
    const response = await call(h.app, "GET", "/api/workspace/requests")
    expect(response.status).toBe(503)
  })
})

describe("workspace upload + approve flow", () => {
  it("uploads in chunks, approves, and the requesting key can then read the artifact", async () => {
    const h = await makeHarness()
    const artifactId = await uploadThroughRoutes(
      h.app,
      h.requestId,
      "invoice-bytes-for-download".repeat(4),
      "invoice.txt"
    )

    // Not readable by the requesting key before approval.
    const scoped = h.app.workspace.forPrincipal(
      KEY_PRINCIPAL,
      h.app.store.read("home").targets
    )
    await expect(scoped.open("desk-files", artifactId, 1024)).rejects.toThrow()

    const approvedResponse = await call(
      h.app,
      "POST",
      "/api/workspace/requests/:id/approve",
      { params: { id: h.requestId }, body: { artifactId } }
    )
    expect(approvedResponse.status).toBe(200)
    const approved = (await approvedResponse.json()) as {
      request: { status: string; artifactId: string; name: string }
    }
    expect(approved.request).toMatchObject({
      status: "approved",
      artifactId,
      name: "invoice.txt",
    })

    const picked = await scoped.pick("desk-files", "Please pick the invoice PDF.")
    expect(picked).toMatchObject({ artifactId, name: "invoice.txt" })
    const chunk = await scoped.readChunk("desk-files", artifactId, 0, 1024)
    expect(chunk.bytes.toString()).toBe("invoice-bytes-for-download".repeat(4))

    const listed = await call(h.app, "GET", "/api/workspace/requests")
    expect(((await listed.json()) as { requests: unknown[] }).requests).toEqual([])
  })

  it("rejects malformed chunks, offsets, oversized chunks and unknown fields", async () => {
    const h = await makeHarness()
    const created = await call(h.app, "POST", "/api/workspace/uploads", {
      body: { requestId: h.requestId, bogus: true },
    })
    expect(created.status).toBe(400)

    const ok = await call(h.app, "POST", "/api/workspace/uploads", {
      body: { requestId: h.requestId },
    })
    const { upload } = (await ok.json()) as {
      upload: { uploadId: string }
    }
    const chunkCall = (body: unknown) =>
      call(h.app, "POST", "/api/workspace/uploads/:id/chunks", {
        params: { id: upload.uploadId },
        body,
      })
    expect((await chunkCall({ offset: 0, data: "not base64!!" })).status).toBe(400)
    expect((await chunkCall({ offset: -1, data: "AAAA" })).status).toBe(400)
    expect((await chunkCall({ offset: 3, data: "AAAA" })).status).toBe(400)
    expect(
      (await chunkCall({ offset: 0, data: "AAAA", extra: 1 })).status
    ).toBe(400)
    const oversized = Buffer.alloc(256 * 1024 + 1, 65).toString("base64")
    expect((await chunkCall({ offset: 0, data: oversized })).status).toBe(413)
  })

  it("approves a mounted relative path and refuses escapes", async () => {
    const h = await makeHarness()
    await mkdir(path.join(h.mountedRoot, "docs"), { recursive: true })
    await writeFile(path.join(h.mountedRoot, "docs", "report.txt"), "mounted report")
    await writeFile(path.join(h.dir, "outside.txt"), "outside")
    await symlink(
      path.join(h.dir, "outside.txt"),
      path.join(h.mountedRoot, "link.txt")
    )

    const traversal = await call(h.app, "POST", "/api/workspace/requests/:id/approve", {
      params: { id: h.requestId },
      body: { relativePath: "../outside.txt" },
    })
    expect(traversal.status).toBe(400)

    const symlinkAttempt = await call(
      h.app,
      "POST",
      "/api/workspace/requests/:id/approve",
      { params: { id: h.requestId }, body: { relativePath: "link.txt" } }
    )
    expect(symlinkAttempt.status).toBe(404)

    const approved = await call(h.app, "POST", "/api/workspace/requests/:id/approve", {
      params: { id: h.requestId },
      body: { relativePath: "docs/report.txt" },
    })
    expect(approved.status).toBe(200)
    const body = (await approved.json()) as { request: { artifactId: string } }
    const scoped = h.app.workspace.forPrincipal(
      KEY_PRINCIPAL,
      h.app.store.read("home").targets
    )
    const chunk = await scoped.readChunk(
      "desk-files",
      body.request.artifactId,
      0,
      64
    )
    expect(chunk.bytes.toString()).toBe("mounted report")
  })

  it("denies a request through the dashboard route", async () => {
    const h = await makeHarness()
    const denied = await call(h.app, "POST", "/api/workspace/requests/:id/deny", {
      params: { id: h.requestId },
      body: {},
    })
    expect(denied.status).toBe(200)
    const listed = await call(h.app, "GET", "/api/workspace/requests")
    expect(((await listed.json()) as { requests: unknown[] }).requests).toEqual([])
  })
})

describe("workspace approval rechecks", () => {
  it("approves a viewer key request that still has the exact local_pick_file permission and grant", async () => {
    const h = await makeHarness()
    const artifactId = await uploadThroughRoutes(h.app, h.requestId, "data")
    // Downgrade after the request was created: viewer role alone must not
    // deny approval while the exact tool permission and target grant,
    // checked through the gateway policy (`canCall`), still hold.
    h.app.store.mutate((state) => {
      state.keys = state.keys.map((key) =>
        key.id === KEY_ID
          ? { ...key, role: "viewer" as const, tools: ["local_pick_file"] }
          : key
      )
    })
    const response = await call(h.app, "POST", "/api/workspace/requests/:id/approve", {
      params: { id: h.requestId },
      body: { artifactId },
    })
    expect(response.status).toBe(200)
    const approved = (await response.json()) as {
      request: { status: string; artifactId: string }
    }
    expect(approved.request).toMatchObject({
      status: "approved",
      artifactId,
    })
  })

  it("denies a viewer request after its local_pick_file tool permission is removed", async () => {
    const h = await makeHarness()
    const artifactId = await uploadThroughRoutes(h.app, h.requestId, "data")
    h.app.store.mutate((state) => {
      state.keys = state.keys.map((key) =>
        key.id === KEY_ID
          ? { ...key, role: "viewer" as const, tools: ["camera_snapshot"] }
          : key
      )
    })
    const response = await call(h.app, "POST", "/api/workspace/requests/:id/approve", {
      params: { id: h.requestId },
      body: { artifactId },
    })
    expect(response.status).toBe(403)
    const listed = await call(h.app, "GET", "/api/workspace/requests")
    expect(((await listed.json()) as { requests: unknown[] }).requests).toEqual([])
  })

  it("denies a viewer request after the key is revoked", async () => {
    const h = await makeHarness()
    const artifactId = await uploadThroughRoutes(h.app, h.requestId, "data")
    h.app.store.mutate((state) => {
      state.keys = state.keys.map((key) =>
        key.id === KEY_ID
          ? {
              ...key,
              role: "viewer" as const,
              tools: ["local_pick_file"],
              revokedAt: 123,
            }
          : key
      )
    })
    const response = await call(h.app, "POST", "/api/workspace/requests/:id/approve", {
      params: { id: h.requestId },
      body: { artifactId },
    })
    expect(response.status).toBe(403)
    const listed = await call(h.app, "GET", "/api/workspace/requests")
    expect(((await listed.json()) as { requests: unknown[] }).requests).toEqual([])
  })

  it("denies approval after the requesting key is revoked", async () => {
    const h = await makeHarness()
    const artifactId = await uploadThroughRoutes(h.app, h.requestId, "data")
    h.app.store.mutate((state) => {
      state.keys = state.keys.map((key) =>
        key.id === KEY_ID ? { ...key, revokedAt: 123 } : key
      )
    })
    const response = await call(h.app, "POST", "/api/workspace/requests/:id/approve", {
      params: { id: h.requestId },
      body: { artifactId },
    })
    expect(response.status).toBe(403)
    const listed = await call(h.app, "GET", "/api/workspace/requests")
    expect(((await listed.json()) as { requests: unknown[] }).requests).toEqual([])
  })

  it("denies approval after the target grant is removed", async () => {
    const h = await makeHarness()
    const artifactId = await uploadThroughRoutes(h.app, h.requestId, "data")
    h.app.store.mutate((state) => {
      state.home = { ...state.home, grants: [] }
    })
    const response = await call(h.app, "POST", "/api/workspace/requests/:id/approve", {
      params: { id: h.requestId },
      body: { artifactId },
    })
    expect(response.status).toBe(403)
  })

  it("denies approval after the workspace target root binding changed", async () => {
    const h = await makeHarness()
    const artifactId = await uploadThroughRoutes(h.app, h.requestId, "data")
    const elsewhere = path.join(h.dir, "elsewhere")
    h.app.store.mutate((state) => {
      state.home = {
        ...state.home,
        targets: state.home.targets.map((target) =>
          target.kind === "workspace" ? { ...target, root: elsewhere } : target
        ),
      }
    })
    const response = await call(h.app, "POST", "/api/workspace/requests/:id/approve", {
      params: { id: h.requestId },
      body: { artifactId },
    })
    expect(response.status).toBe(403)
  })

  it("never lets an agent key approve through the route handler", async () => {
    const h = await makeHarness()
    const artifactId = await uploadThroughRoutes(h.app, h.requestId, "data")
    const response = await call(
      h.app,
      "POST",
      "/api/workspace/requests/:id/approve",
      {
        caller: KEY_CALLER,
        params: { id: h.requestId },
        body: { artifactId },
      }
    )
    expect(response.status).toBe(403)
    const listed = await call(h.app, "GET", "/api/workspace/requests")
    expect(
      ((await listed.json()) as { requests: unknown[] }).requests
    ).toHaveLength(1)
  })
})
