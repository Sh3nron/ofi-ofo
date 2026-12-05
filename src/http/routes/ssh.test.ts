import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createApp, startApp, type App, type RunningApp } from "../../app.ts"
import { createAgentKey, createSession, SESSION_COOKIE } from "../../auth.ts"
import type { SshConfig } from "../../ssh/config.ts"
import { SshConnection } from "../../ssh/connection.ts"
import { JsonStore } from "../../store.ts"

let dir: string
let app: App
let running: RunningApp
let cookie: string
let operator: Awaited<ReturnType<typeof createAgentKey>>
let viewer: Awaited<ReturnType<typeof createAgentKey>>

const hostKey = `ssh-ed25519 ${Buffer.concat([
  Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
  Buffer.alloc(32, 7),
]).toString("base64")}`

function policyConfig(): SshConfig {
  return {
    servers: [{ id: "lxc", host: "192.168.50.47", port: 22, hostKey }],
    logins: [
      { id: "reader", serverId: "lxc", username: "ofi_reader", tier: "read", actions: [
        { id: "uptime", mode: "read", argv: ["/usr/bin/uptime"] },
        { id: "identity", mode: "read", argv: ["/usr/bin/id"] },
      ] },
      { id: "operator", serverId: "lxc", username: "ofi_operator", tier: "run", actions: [
        { id: "refresh", mode: "run", argv: ["/usr/local/bin/refresh"] },
      ] },
      { id: "maintainer", serverId: "lxc", username: "ofi_maintainer", tier: "sudo", actions: [
        { id: "restart-backup", mode: "sudo", argv: ["/usr/bin/systemctl", "restart", "backup.service"] },
      ] },
    ],
    grants: [
      { keyId: viewer.key.id, targetId: "reader", read: ["uptime"], run: [], sudo: [] },
      { keyId: operator.key.id, targetId: "reader", read: ["uptime", "identity"], run: [], sudo: [] },
      { keyId: operator.key.id, targetId: "operator", read: [], run: ["refresh"], sudo: [] },
      { keyId: operator.key.id, targetId: "maintainer", read: [], run: [], sudo: ["restart-backup"] },
    ],
  }
}

function request(path: string, method = "GET", body?: unknown, auth = {}, tunnel = false) {
  return fetch((tunnel ? running.tunnelUrl : running.mainUrl) + path, {
    method,
    headers: { "content-type": "application/json", ...auth },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

async function save(config: SshConfig) {
  const current = await request("/api/ssh", "GET", undefined, { cookie })
  const { revision } = await current.json() as { revision: string }
  return request("/api/ssh", "PUT", { revision, config }, { cookie })
}

async function rpc(token: string, method: string, params?: unknown) {
  const response = await request("/mcp", "POST", { jsonrpc: "2.0", id: 1, method, params }, bearer(token), true)
  expect(response.status).toBe(200)
  return (await response.json() as {
    result: { tools: Array<{ name: string; inputSchema: unknown }>; isError?: boolean }
  }).result
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "ofi-ssh-http-"))
  const store = new JsonStore(dir)
  store.mutate(({ settings }) => {
    Object.assign(settings, { bind: "127.0.0.1", port: 0, tunnelPort: 0, tunnelEnabled: false, logLevel: "error" })
  })
  cookie = `${SESSION_COOKIE}=${createSession(store).cookie}`
  operator = await createAgentKey(store, { name: "Operator", role: "operator", tools: "*" })
  viewer = await createAgentKey(store, { name: "Viewer", role: "viewer", tools: "*" })
  app = createApp({ store })
  running = await startApp(app)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await running?.close()
  rmSync(dir, { recursive: true, force: true })
})

it("keeps SSH configuration and key import off the tunnel and requires a dashboard session", async () => {
  const path = "/api/ssh/logins/reader/credential"
  const body = { revision: "wrong", privateKey: "sensitive test value" }
  expect((await request("/api/ssh")).status).toBe(401)
  expect((await request(path, "PUT", body)).status).toBe(401)
  expect((await request(path, "PUT", body, bearer(operator.token))).status).toBe(403)
  for (const auth of [{ cookie }, bearer(operator.token)]) {
    expect((await request("/api/ssh", "GET", undefined, auth, true)).status).toBe(404)
    expect((await request(path, "PUT", body, auth, true)).status).toBe(404)
    expect((await request(path, "DELETE", body, auth, true)).status).toBe(404)
  }
  expect((await request(path, "PUT", body, { cookie })).status).toBe(409)
  expect(existsSync(join(dir, "ssh-credentials"))).toBe(false)
})

it.runIf(existsSync("/usr/bin/ssh-keygen"))("imports a credential privately and requires cleanup before rebinding", async () => {
  const config = policyConfig()
  const saved = await save(config)
  expect(saved.status).toBe(200)
  const { revision } = await saved.json() as { revision: string }
  const path = "/api/ssh/logins/reader/credential"
  const keyPath = join(dir, "test-key")
  execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", keyPath])
  const privateKey = readFileSync(keyPath, "utf8")
  const imported = await request(path, "PUT", { revision, privateKey }, { cookie })
  expect(imported.status).toBe(200)
  const raw = await imported.text()
  expect(JSON.parse(raw).credentials).toContainEqual({ targetId: "reader", present: true })
  for (const text of [raw, readFileSync(app.store.path, "utf8"), JSON.stringify(app.audit.recent())]) {
    expect(text).not.toContain("PRIVATE KEY")
    expect(text).not.toContain(privateKey.split("\n")[1])
  }
  config.logins[0].username = "other"
  expect((await save(config)).status).toBe(400)
  const revoked = await request(path, "DELETE", { revision }, { cookie })
  expect(await revoked.json()).toMatchObject({ credentials: expect.arrayContaining([{ targetId: "reader", present: false }]) })
  expect((await save(config)).status).toBe(400)
  config.grants = config.grants.filter(({ targetId }) => targetId !== "reader")
  expect((await save(config)).status).toBe(200)
})

it("enforces caller role, explicit per-target actions, revocation and tool settings on the tunnel", async () => {
  const config = policyConfig()
  expect((await save(config)).status).toBe(200)
  const unauthorized = structuredClone(config)
  unauthorized.grants[2].keyId = viewer.key.id
  expect((await save(unauthorized)).status).toBe(400)
  const edited = structuredClone(config)
  edited.logins[0].actions[0].argv = ["/usr/bin/id"]
  expect((await save(edited)).status).toBe(400)
  const scratch = app.sshCredentials.scratch()
  for (const { id } of config.logins) writeFileSync(join(scratch, "..", `${id}.key`), "", { mode: 0o600 })
  const run = vi.spyOn(SshConnection.prototype, "run").mockResolvedValue("test")
  const list = async (token: string) => (await rpc(token, "tools/list")).tools
    .filter(({ name }: { name: string }) => name.startsWith("ssh_"))
  const call = (token: string, name: string, targetId: string, actionId: string, extra = {}) =>
    rpc(token, "tools/call", { name, arguments: { targetId, actionId, ...extra } })

  expect(await list(viewer.token)).toMatchObject([{
    name: "ssh_read",
    inputSchema: { oneOf: [{ properties: { targetId: { const: "reader" }, actionId: { enum: ["uptime"] } } }] },
  }])
  expect((await list(operator.token)).map(({ name }: { name: string }) => name)).toEqual(["ssh_read", "ssh_run", "ssh_sudo"])
  expect(await call(viewer.token, "ssh_read", "reader", "uptime")).toMatchObject({ isError: false })
  expect(await call(viewer.token, "ssh_read", "reader", "identity")).toMatchObject({ isError: true })
  expect(await call(viewer.token, "ssh_run", "operator", "refresh")).toMatchObject({ isError: true })
  expect(await call(viewer.token, "ssh_sudo", "maintainer", "restart-backup")).toMatchObject({ isError: true })
  expect(await call(operator.token, "ssh_run", "operator", "refresh")).toMatchObject({ isError: false })
  expect(await call(operator.token, "ssh_sudo", "operator", "refresh")).toMatchObject({ isError: true })
  expect(await call(operator.token, "ssh_sudo", "maintainer", "restart-backup")).toMatchObject({ isError: false })
  expect(await call(operator.token, "ssh_sudo", "maintainer", "restart-backup", { argv: ["unapproved"] })).toMatchObject({ isError: true })
  expect(run).toHaveBeenCalledTimes(3)
  expect(run).toHaveBeenLastCalledWith(config.servers[0], config.logins[2], config.logins[2].actions[0])

  app.store.mutate(({ settings }) => { settings.tools.ssh_sudo = false })
  expect(await call(operator.token, "ssh_sudo", "maintainer", "restart-backup")).toMatchObject({ isError: true })
  config.grants = config.grants.filter(({ targetId }) => targetId !== "operator")
  expect((await save(config)).status).toBe(200)
  expect(await call(operator.token, "ssh_run", "operator", "refresh")).toMatchObject({ isError: true })
  expect((await request(`/api/keys/${operator.key.id}`, "DELETE", undefined, { cookie })).status).toBe(200)
  expect((await request("/v1/tools", "GET", undefined, bearer(operator.token), true)).status).toBe(401)
  expect(run).toHaveBeenCalledTimes(3)
  expect(JSON.stringify(app.audit.recent())).not.toContain("unapproved")
})
