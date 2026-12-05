import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, request as httpsRequest, type Server } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"
import { createApp } from "../app.ts"
import { createAgentKey, createSession, SESSION_COOKIE } from "../auth.ts"
import { requestHandler } from "../http/server.ts"
import { JsonStore } from "../store.ts"
import { DesktopService } from "./service.ts"

const pixel = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJ/AB//Z"
const frameId = "A".repeat(24)
const cleanup: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const finish of cleanup.splice(0).reverse()) await finish()
})

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("No fixture address.")
  return address.port
}

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "ofi-desktop-test-"))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const config = join(dir, "tls.cnf")
  writeFileSync(config, "[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1\n")
  const keyPath = join(dir, "key.pem")
  const certPath = join(dir, "cert.pem")
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-config", config,
    "-keyout", keyPath, "-out", certPath,
  ], { stdio: "ignore" })
  const tls = { key: readFileSync(keyPath), cert: readFileSync(certPath) }
  const app = createApp({ store: new JsonStore(dir), logLevel: "error" })
  const main = await listen(createServer(tls, requestHandler(app, false)))
  const tunnel = await listen(createServer(tls, requestHandler(app, true)))
  cleanup.push(async () => {
    app.desktop.close()
    await app.workspace.close()
  })

  function api(
    port: number, method: string, path: string, headers: Record<string, string> = {}, body?: unknown,
  ): Promise<{ status: number; data: any }> {
    return new Promise((resolve, reject) => {
      const request = httpsRequest({
        hostname: "127.0.0.1", port, method, path, ca: tls.cert, agent: false,
        headers: { "content-type": "application/json", ...headers },
      }, (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk) => chunks.push(chunk))
        response.on("error", reject)
        response.on("end", () => {
          try {
            resolve({ status: response.statusCode!, data: JSON.parse(Buffer.concat(chunks).toString()) })
          } catch (error) {
            reject(error)
          }
        })
      })
      request.on("error", reject)
      request.end(body === undefined ? undefined : JSON.stringify(body))
    })
  }
  const { cookie } = createSession(app.store)
  const admin = { cookie: `${SESSION_COOKIE}=${cookie}` }
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
  const issue = (name: string) => api(main, "POST", "/api/desktop/pair", admin, { name })
  const device = (token: string, operation: string, data: unknown) =>
    api(tunnel, "POST", `/api/desktop/v1/${operation}`, bearer(token), data)
  const mcp = (token: string, method: string, params?: object) =>
    api(tunnel, "POST", "/mcp", bearer(token), { jsonrpc: "2.0", id: 1, method, params })
  return { app, main, tunnel, api, admin, bearer, issue, device, mcp }
}

test("HTTPS desktop enrollment, target-scoped MCP control, lease release and revocation", async () => {
  const { app, main, tunnel, api, admin, bearer, issue, device, mcp } = await fixture()
  const agent = await createAgentKey(app.store, { name: "Agent", role: "operator", tools: "*" })
  const viewer = await createAgentKey(app.store, { name: "Viewer", role: "viewer", tools: "*" })
  const controlsOnly = await createAgentKey(app.store, { name: "Controls", role: "viewer", tools: "*" })
  const startBody = { mode: "control", keyId: agent.key.id }
  expect((await api(main, "POST", "/api/desktop/pair", {}, { name: "A" })).status).toBe(401)
  expect((await api(main, "POST", "/api/desktop/pair", bearer(agent.token), { name: "A" })).status).toBe(403)
  expect((await api(tunnel, "POST", "/api/desktop/pair", admin, { name: "A" })).status).toBe(404)
  const pending = await issue("Workstation A")
  expect(pending.status).toBe(201)
  const { pairCode, deviceId } = pending.data
  const otherPending = await issue("Workstation B")
  const expired = await issue("Expired")
  app.store.mutate((state) => {
    state.desktopDevices.find((entry) => entry.id === expired.data.deviceId)!.pairUntil = Date.now() - 1
  })
  expect((await device(expired.data.pairCode, "enroll", {})).status).toBe(401)
  expect((await device(agent.token, "enroll", {})).status).toBe(401)
  expect((await device(pairCode, "start", startBody)).status).toBe(401)
  expect((await mcp(pairCode, "tools/list")).status).toBe(401)
  expect((await api(main, "POST", "/api/desktop/v1/enroll", bearer(pairCode), {})).status).toBe(404)
  const redeemed = await device(pairCode, "enroll", {})
  expect(redeemed.status).toBe(201)
  const token = redeemed.data.token
  const other = await device(otherPending.data.pairCode, "enroll", {})
  expect((await device(pairCode, "enroll", {})).status).toBe(401)
  expect((await device(token, "enroll", {})).status).toBe(401)
  expect((await mcp(token, "tools/list")).status).toBe(401)
  expect((await api(main, "GET", "/api/desktop/devices", bearer(token))).status).toBe(401)
  expect((await api(main, "GET", "/api/ssh", bearer(token))).status).toBe(401)
  expect((await api(tunnel, "GET", "/api/ssh", bearer(token))).status).toBe(404)
  expect((await device(agent.token, "start", startBody)).status).toBe(401)
  expect((await device(token, "start", startBody)).status).toBe(403)
  expect(readFileSync(app.store.path, "utf8")).not.toContain(token)
  expect(readFileSync(app.store.path, "utf8")).not.toContain(pairCode)

  const config = {
    targets: [
      { id: "office", kind: "remote_desktop", room: "Office", name: "Workstation A", deviceId },
      { id: "study", kind: "remote_desktop", room: "Study", name: "Workstation B", deviceId: other.data.deviceId },
    ],
    grants: [
      ...["desktop_snapshot", "desktop_move", "desktop_click", "desktop_key", "desktop_type"]
        .flatMap((tool) => [agent, viewer].map((principal) => ({ keyId: principal.key.id, tool, targets: ["office"] }))),
      ...[agent, controlsOnly].map((principal) => ({
        keyId: principal.key.id, tool: "desktop_read_controls", targets: ["office"],
      })),
    ],
  }
  const home = await api(main, "GET", "/api/home", admin)
  expect((await api(main, "PUT", "/api/home", admin, { config, revision: home.data.revision })).status).toBe(200)
  const list = await mcp(viewer.token, "tools/list")
  expect(list.data.result.tools.map((tool: { name: string }) => tool.name).filter((name: string) => name.startsWith("desktop_")))
    .toEqual(["desktop_snapshot"])
  expect((await device(other.data.token, "start", startBody)).status).toBe(403)
  const readBody = { mode: "view", keyId: controlsOnly.key.id }
  expect((await device(token, "start", { ...readBody, mode: "control" })).status).toBe(403)
  const readLease = await device(token, "start", readBody)
  expect(readLease.status).toBe(200)
  const readCall = (name: string, args: Record<string, unknown> = {}, caller = controlsOnly.token) =>
    mcp(caller, "tools/call", { name, arguments: { targetId: "office", ...args } })
  expect((await readCall("desktop_snapshot")).data.result.isError).toBe(true)
  expect((await readCall("desktop_read_controls", { targetId: "study" })).data.result.isError).toBe(true)
  expect((await readCall("desktop_read_controls", { windowId: frameId })).data.result.isError).toBe(true)
  expect((await readCall("desktop_read_controls", {}, agent.token)).data.result.isError).toBe(true)

  async function nextCommand(leaseId: string) {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const { status, data } = await device(token, "poll", { leaseId })
      expect(status).toBe(200)
      if (data.command) return data
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error("No desktop command in the HTTPS fixture.")
  }

  const controls = {
    windowId: frameId, application: "App", truncated: false,
    controls: [
      { id: "a".repeat(24), role: "button", label: "Apply" },
      { id: "b".repeat(24), role: "entry" },
    ],
  }
  const { leaseId: readLeaseId } = readLease.data
  async function reportControls(result: object) {
    const pending = readCall("desktop_read_controls")
    const work = await nextCommand(readLeaseId)
    expect(work.command).toEqual({ action: "read_controls" })
    expect((await device(token, "result", { leaseId: readLeaseId, id: work.id, result })).status).toBe(200)
    return (await pending).data.result
  }
  expect((await reportControls(controls)).structuredContent).toEqual({ targetId: "office", ...controls })
  const withValues = { ...controls, controls: [{ id: "a".repeat(24), role: "entry", label: "secret" }] }
  expect((await reportControls(withValues)).isError).toBe(true)
  expect((await reportControls({ error: "controls_unsupported" })).content[0].text).toMatch(/unavailable/)
  expect((await reportControls({ error: "controls_timeout" })).content[0].text).toMatch(/in time/)

  const call = (name: string, args: Record<string, unknown> = {}) =>
    mcp(agent.token, "tools/call", { name, arguments: { targetId: "office", ...args } })
  expect((await call("desktop_snapshot")).data.result.isError).toBe(true)
  const view = await device(token, "start", { ...startBody, mode: "view" })
  expect(view.status).toBe(200)
  expect((await call("desktop_type", { text: "hello" })).data.result.content[0].text).toMatch(/view-only/)
  const control = await device(token, "start", startBody)
  const { leaseId } = control.data
  expect((await device(agent.token, "poll", { leaseId })).status).toBe(401)
  expect((await device(token, "poll", view.data)).status).toBe(409)
  expect((await device(other.data.token, "poll", { leaseId })).status).toBe(409)
  expect((await call("desktop_snapshot", { targetId: "study" })).data.result.isError).toBe(true)
  expect((await call("desktop_snapshot", { command: "arbitrary" })).data.result.isError).toBe(true)
  expect((await call("desktop_type", { text: "line\nbreak" })).data.result.isError).toBe(true)
  expect((await call("desktop_click", { frameId, x: "0", y: 0, button: "left" })).data.result.isError).toBe(true)
  expect((await mcp(viewer.token, "tools/call", { name: "desktop_snapshot", arguments: { targetId: "office" } })).data.result.isError).toBe(true)

  const snapshot = call("desktop_snapshot")
  const capture = await nextCommand(leaseId)
  expect(capture.command).toEqual({ action: "snapshot" })
  expect((await device(token, "poll", { leaseId })).data).toEqual({})
  const captureResult = { leaseId, id: capture.id, result: { frameId, width: 1, height: 1, data: pixel } }
  expect((await device(token, "result", captureResult)).status).toBe(200)
  expect((await device(token, "result", captureResult)).status).toBe(409)
  const snapshotResult = (await snapshot).data.result
  expect(snapshotResult.content).toContainEqual({ type: "image", mimeType: "image/jpeg", data: pixel })
  expect(snapshotResult.structuredContent).toMatchObject({ targetId: "office", frameId, width: 1, height: 1 })
  expect(JSON.stringify(snapshotResult.structuredContent)).not.toContain(pixel)

  const invalidCapture = call("desktop_snapshot")
  const invalidFrame = await nextCommand(leaseId)
  await device(token, "result", { leaseId, id: invalidFrame.id, result: { frameId, width: 2, height: 1, data: pixel } })
  expect((await invalidCapture).data.result.isError).toBe(true)

  const click = call("desktop_click", { frameId, x: 0, y: 0, button: "left" })
  const input = await nextCommand(leaseId)
  expect(input.command).toEqual({ action: "click", frameId, x: 0, y: 0, button: "left" })
  expect((await device(token, "result", { leaseId, id: input.id, result: { applied: true } })).status).toBe(200)
  expect((await click).data.result.structuredContent).toEqual({ applied: true, targetId: "office" })

  const interrupted = call("desktop_key", { key: "tab" })
  const key = await nextCommand(leaseId)
  expect((await device(token, "release", { leaseId })).status).toBe(200)
  expect((await interrupted).data.result.isError).toBe(true)
  expect((await device(token, "result", { leaseId, id: key.id, result: { applied: true } })).status).toBe(409)
  const renewed = await device(token, "start", startBody)
  expect((await api(main, "DELETE", `/api/desktop/devices/${deviceId}`, admin)).status).toBe(200)
  expect((await device(token, "poll", renewed.data)).status).toBe(401)
  expect((await call("desktop_snapshot")).data.result.isError).toBe(true)
}, 15_000)

test("missing heartbeat, hard TTL, and live grant withdrawal stop delivery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ofi-desktop-lease-"))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  let time = 0
  let inputAllowed = true
  let snapshotAllowed = true
  const service = new DesktopService(
    new JsonStore(dir), ({ tool }) => tool === "desktop_snapshot" ? snapshotAllowed : inputAllowed, () => time,
  )
  cleanup.push(() => service.close())
  const device = "device"
  const key = "key"
  const start = () => service.start(device, key, "control")!
  const snapshot = () => service.request(device, key, "desktop_snapshot", "office", { action: "snapshot" })
  const stale = start()
  time += 5_000
  expect(service.poll(device, stale)).toBeNull()
  await expect(snapshot()).rejects.toThrow(/start a temporary/i)
  const long = start()
  for (let second = 1; second < 300; second += 1) {
    time += 1_000
    expect(service.poll(device, long)).toEqual({})
  }
  time += 1_000
  expect(service.poll(device, long)).toBeNull()

  const active = start()
  const pending = service.request(device, key, "desktop_type", "office", { action: "type", text: "hello" })
  inputAllowed = false
  expect(service.poll(device, active)).toEqual({})
  await expect(pending).rejects.toThrow(/no longer shared/)
  const capture = snapshot()
  const delivered = service.poll(device, active)!
  snapshotAllowed = false
  expect(service.report(device, active, delivered.id ?? "", {})).toBe(false)
  await expect(capture).rejects.toThrow(/share ended/)
})

test("read-controls leases require the current read grant, principal, and heartbeat", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ofi-controls-lease-"))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  let time = 0
  let snapshot = false
  let controls = true
  const service = new DesktopService(new JsonStore(dir), ({ tool }) =>
    tool === "desktop_snapshot" ? snapshot : tool === "desktop_read_controls" && controls, () => time)
  cleanup.push(() => service.close())
  const command = { action: "read_controls" } as const
  const request = (key = "key") => service.request("device", key, "desktop_read_controls", "office", command)

  expect(service.start("device", "key", "control")).toBeNull()
  const stale = service.start("device", "key", "view")!
  await expect(request("other")).rejects.toThrow()
  time += 5_000
  expect(service.poll("device", stale)).toBeNull()
  await expect(request()).rejects.toThrow()

  const lease = service.start("device", "key", "view")!
  const queued = request()
  // A separate screenshot grant keeps the lease alive but cannot authorize
  // a queued controls read after its own grant was removed.
  snapshot = true
  controls = false
  expect(service.poll("device", lease)).toEqual({})
  await expect(queued).rejects.toThrow(/no longer shared/)
  controls = true
  const pending = request()
  const work = service.poll("device", lease)
  expect(work?.command).toEqual(command)
  controls = false
  expect(service.report("device", lease, work!.id!, { error: "controls_unsupported" })).toBe(false)
  await expect(pending).rejects.toThrow(/no longer shared/)
})
