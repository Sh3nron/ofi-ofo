import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { createApp, startApp } from "./app.ts"
import type { RunningApp } from "./app.ts"
import { createAgentKey, createSession, SESSION_COOKIE } from "./auth.ts"
import { JsonStore } from "./store.ts"
import type { HomeConfig } from "./home/contract.ts"

const dir = mkdtempSync(join(tmpdir(), "ofi-home-integration-"))
const store = new JsonStore(dir)
const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="
const upstream = vi.fn<typeof fetch>(async (resource) => {
  if (String(resource).endsWith("/api/camera_proxy/camera.porch")) {
    return new Response(Buffer.from(image, "base64"), { headers: { "content-type": "image/png" } })
  }
  return new Response(null, { status: 404 })
})
let running: RunningApp
let adminHeaders: Record<string, string>
let oldKey: Awaited<ReturnType<typeof createAgentKey>>
let operator: Awaited<ReturnType<typeof createAgentKey>>
let viewer: Awaited<ReturnType<typeof createAgentKey>>

beforeAll(async () => {
  store.mutate((state) => {
    state.settings = {
      ...state.settings, bind: "127.0.0.1", port: 0, tunnelPort: 0, tunnelEnabled: false,
    }
    state.devices.homeAssistant = {
      url: "http://fixture.test:8123", token: "fixture-only-token", createdAt: 0,
    }
  })
  const { cookie } = createSession(store)
  adminHeaders = { cookie: `${SESSION_COOKIE}=${cookie}`, "content-type": "application/json" }
  oldKey = await createAgentKey(store, { name: "Existing wildcard", role: "operator", tools: "*" })
  operator = await createAgentKey(store, { name: "Home operator", role: "operator", tools: "*" })
  viewer = await createAgentKey(store, { name: "Home viewer", role: "viewer", tools: "*" })
  running = await startApp(createApp({ store, fetch: upstream, logLevel: "error" }))
})

afterAll(async () => {
  await running?.close()
  rmSync(dir, { recursive: true, force: true })
})

function keyHeaders(token: string) {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" }
}

async function mcp(token: string, method: string, params?: Record<string, unknown>) {
  const response = await fetch(`${running.tunnelUrl}/mcp`, {
    method: "POST",
    headers: keyHeaders(token),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  })
  expect(response.status).toBe(200)
  const payload = await response.json() as { result: {
    tools?: { name: string }[]
    isError?: boolean
    structuredContent?: { devices?: unknown }
    content?: unknown[]
  } }
  return payload.result
}

it("only exposes locally configured targets to keys with explicit home grants", async () => {
  const targets: HomeConfig["targets"] = [
    { id: "porch", name: "Porch", room: "Outside", kind: "camera", entityId: "camera.porch" },
    { id: "inside", name: "Inside", room: "Indoors", kind: "camera", entityId: "camera.inside" },
    { id: "bedtime", name: "Bedtime", room: "Upstairs", kind: "scene", entityId: "scene.bedtime" },
  ]
  const config: HomeConfig = {
    targets,
    grants: [
      { keyId: operator.key.id, tool: "home_list_devices", targets: ["porch"] },
      { keyId: operator.key.id, tool: "camera_snapshot", targets: ["porch"] },
      { keyId: viewer.key.id, tool: "home_run_scene", targets: ["bedtime"] },
    ],
  }
  const base = running.mainUrl
  const settings = await fetch(`${base}/api/home`, { headers: adminHeaders })
  expect(settings.status).toBe(200)
  const { revision } = await settings.json() as { revision: string }
  const save = (saved: HomeConfig) => fetch(`${base}/api/home`, {
    method: "PUT", headers: adminHeaders, body: JSON.stringify({ revision, config: saved }),
  })
  expect((await save({
    ...config,
    grants: [{ keyId: operator.key.id, tool: "home_run_scene", targets: ["porch"] }],
  })).status).toBe(400)
  expect((await save(config)).status).toBe(200)
  expect((await save(config)).status).toBe(409)
  const updated = await fetch(`${base}/api/home`, { headers: adminHeaders })
  const nextRevision = (await updated.json() as { revision: string }).revision
  const rebound = await fetch(`${base}/api/home`, {
    method: "PUT",
    headers: adminHeaders,
    body: JSON.stringify({
      revision: nextRevision,
      config: {
        ...config,
        targets: targets.map((target) => target.id === "porch" ? { ...target, entityId: "camera.inside" } : target),
      },
    }),
  })
  expect(rebound.status).toBe(400)

  const publicConfig = await fetch(`${running.tunnelUrl}/api/home`, { headers: keyHeaders(operator.token) })
  expect(publicConfig.status).toBe(404)
  const keyConfig = await fetch(`${base}/api/home`, { headers: keyHeaders(operator.token) })
  expect(keyConfig.status).toBe(403)

  const wildcardList = await mcp(oldKey.token, "tools/list")
  expect(wildcardList.tools?.map(({ name }) => name))
    .not.toContain("camera_snapshot")
  const viewerList = await mcp(viewer.token, "tools/list")
  expect(viewerList.tools?.map(({ name }) => name))
    .not.toContain("home_run_scene")

  const scopedList = await mcp(operator.token, "tools/list")
  expect(scopedList.tools?.map(({ name }) => name))
    .toEqual(expect.arrayContaining(["camera_snapshot", "home_list_devices"]))
  const discovery = await mcp(operator.token, "tools/call", { name: "home_list_devices", arguments: {} })
  expect(discovery.structuredContent?.devices).toEqual([
    { id: "porch", name: "Porch", room: "Outside", kind: "camera", capabilities: ["snapshot"] },
  ])
  const denied = await mcp(operator.token, "tools/call", {
    name: "camera_snapshot", arguments: { targetId: "inside" },
  })
  expect(denied.isError).toBe(true)
  expect(upstream).not.toHaveBeenCalled()

  const capture = await mcp(operator.token, "tools/call", {
    name: "camera_snapshot", arguments: { targetId: "porch" },
  })
  expect(capture.isError).toBe(false)
  expect(capture.content?.[1]).toEqual({ type: "image", data: image, mimeType: "image/png" })
  expect(capture.structuredContent).toEqual({
    targetId: "porch", mimeType: "image/png", capturedAt: expect.any(Number),
  })
  expect(upstream).toHaveBeenLastCalledWith(
    "http://fixture.test:8123/api/camera_proxy/camera.porch",
    expect.objectContaining({ redirect: "error" })
  )

  const rest = await fetch(`${running.tunnelUrl}/v1/tools/camera_snapshot`, {
    method: "POST", headers: keyHeaders(operator.token), body: JSON.stringify({ targetId: "porch" }),
  })
  expect(rest.status).toBe(200)
  const restCapture = await rest.json() as { result: { image: { data: string } } }
  expect(restCapture.result.image.data).toBe(image)
  const audit = await fetch(`${base}/api/audit`, { headers: adminHeaders })
  expect(await audit.text()).not.toContain(image)
})

it("validates exact Android photo source IDs and prevents rebinding surviving workspace grants", async () => {
  store.mutate((state) => {
    state.devices.adb = [
      { id: "phone-one", name: "First phone", host: "phone-one.test", port: 5555, serial: "phone-one.test:5555", allowPackages: [], createdAt: 0 },
      { id: "phone-two", name: "Second phone", host: "phone-two.test", port: 5555, serial: "phone-two.test:5555", allowPackages: [], createdAt: 0 },
      { id: "phone-unpaired", name: "Unpaired phone", host: "phone-unpaired.test", port: 5555, allowPackages: [], createdAt: 0 },
    ]
  })
  const backupRoot = join(dir, "backup")
  const snapshotRoot = join(backupRoot, "snapshots", "export-1")
  mkdirSync(snapshotRoot, { recursive: true })
  writeFileSync(join(snapshotRoot, "report.txt"), "restored content")
  const target = {
    id: "backup", name: "Backup", room: "Office", kind: "workspace", root: backupRoot,
  } as const
  const workspaceTools = [
    "android_import_photos", "local_restore_file", "local_archive_inspect",
    "local_compare_documents", "local_video_contact_sheet", "local_search_mail_archive",
    "local_verify_copy", "local_redact_document", "local_ebook_lookup",
  ] as const
  const grants: HomeConfig["grants"] = workspaceTools.map((tool) => ({
    keyId: operator.key.id, tool, targets: [target.id],
  }))
  const url = `${running.mainUrl}/api/home`
  const getRevision = async () =>
    (await (await fetch(url, { headers: adminHeaders })).json() as { revision: string }).revision
  const save = (revision: string, photoDeviceId: string, nextGrants = grants) =>
    fetch(url, {
      method: "PUT", headers: adminHeaders,
      body: JSON.stringify({ revision, config: { targets: [{ ...target, photoDeviceId }], grants: nextGrants } }),
    })

  const initialRevision = await getRevision()
  for (const invalidId of ["phone-one.test:5555", "Phone-one", " phone-one", "phone-unpaired"]) {
    expect((await save(initialRevision, invalidId)).status).toBe(400)
  }
  expect((await save(initialRevision, "phone-one")).status).toBe(200)
  expect(store.read("home").targets).toEqual([{ ...target, photoDeviceId: "phone-one" }])

  const scopedList = await mcp(operator.token, "tools/list")
  expect(scopedList.tools?.map(({ name }) => name)).toEqual(expect.arrayContaining([...workspaceTools]))
  const wildcardList = await mcp(oldKey.token, "tools/list")
  expect(wildcardList.tools?.map(({ name }) => name).filter((name) =>
    workspaceTools.some((tool) => tool === name)
  )).toEqual([])
  const restored = await mcp(operator.token, "tools/call", {
    name: "local_restore_file",
    arguments: { targetId: target.id, snapshot: "export-1", file: "report.txt" },
  })
  expect(restored.isError).toBe(false)
  expect(restored.structuredContent).toMatchObject({
    status: "published", name: "report.txt", size: 16, artifactId: expect.stringMatching(/^art_/),
  })

  const sharedRevision = await getRevision()
  expect((await save(sharedRevision, "phone-two")).status).toBe(400)
  expect(store.read("home").targets).toEqual([{ ...target, photoDeviceId: "phone-one" }])
  expect((await save(sharedRevision, "phone-two", [])).status).toBe(200)
  const afterReset = await mcp(operator.token, "tools/list")
  expect(afterReset.tools?.map(({ name }) => name)).not.toContain("android_import_photos")
})
