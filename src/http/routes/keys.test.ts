import { afterEach, describe, expect, it, vi } from "vitest"
import type { HomeConfig } from "../../home/contract.ts"
import type { SshConfig } from "../../ssh/config.ts"
import { startTestGateway, type TestGateway } from "./test-gateway.ts"

const hostKey = `ssh-ed25519 ${Buffer.concat([
  Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
  Buffer.alloc(32, 7),
]).toString("base64")}`

const home: HomeConfig = {
  targets: [{ id: "printer", name: "Printer", room: "Office", kind: "printer", url: "ipp://p/ipp" }],
  grants: [],
}
const ssh: SshConfig = {
  servers: [{ id: "lxc", host: "192.168.50.47", port: 22, hostKey }],
  logins: [{ id: "reader", serverId: "lxc", username: "ofi", tier: "read", actions: [{ id: "uptime", mode: "read", argv: ["/usr/bin/uptime"] }] }],
  grants: [],
}

let gateway: TestGateway | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  await gateway?.close()
  gateway = undefined
})

describe("agent key lifecycle", () => {
  it("rotates a secret without changing the key or its grants", async () => {
    gateway = await startTestGateway({ home, ssh })
    const gw = gateway
    const created = await gw.call("/api/keys", {
      body: { name: "Script", role: "operator", tools: ["system_info"] },
    })
    expect(created.status).toBe(200)
    const id = created.json.key.id
    const oldToken = created.json.token
    gw.store.mutate((state) => {
      state.home.grants.push({ keyId: id, tool: "home_list_devices", targets: ["printer"] })
    })

    expect((await gw.call("/v1/status", { token: oldToken })).status).toBe(200)
    const rotated = await gw.call(`/api/keys/${id}/rotate`, { method: "POST", body: {} })
    expect(rotated.status).toBe(200)
    expect(rotated.json.key.id).toBe(id)
    expect(rotated.json.token).not.toBe(oldToken)
    expect((await gw.call("/v1/status", { token: oldToken })).status).toBe(401)
    expect((await gw.call("/v1/status", { token: rotated.json.token })).status).toBe(200)
    expect(gw.store.read("home").grants).toContainEqual({
      keyId: id,
      tool: "home_list_devices",
      targets: ["printer"],
    })
  })

  it("refuses to rotate a revoked key", async () => {
    gateway = await startTestGateway()
    const gw = gateway
    const created = await gw.call("/api/keys", {
      body: { name: "Script", role: "viewer", tools: [] },
    })
    await gw.call(`/api/keys/${created.json.key.id}`, { method: "DELETE" })
    const rotated = await gw.call(`/api/keys/${created.json.key.id}/rotate`, {
      method: "POST",
      body: {},
    })
    expect(rotated.status).toBe(409)
    expect(rotated.json.error).toContain("Restore")
  })

  it("permanently deletes only revoked keys and removes their grants", async () => {
    gateway = await startTestGateway({ home, ssh })
    const gw = gateway
    const created = await gw.call("/api/keys", {
      body: { name: "Script", role: "operator", tools: ["ssh_read"] },
    })
    const id = created.json.key.id
    gw.store.mutate((state) => {
      state.home.grants.push({ keyId: id, tool: "home_list_devices", targets: ["printer"] })
      state.ssh.grants.push({ keyId: id, targetId: "reader", read: ["uptime"], run: [], sudo: [] })
    })

    const active = await gw.call(`/api/keys/${id}/permanent`, { method: "DELETE" })
    expect(active.status).toBe(409)
    expect(active.json.error).toContain("Revoke")

    await gw.call(`/api/keys/${id}`, { method: "DELETE" })
    const removed = await gw.call(`/api/keys/${id}/permanent`, { method: "DELETE" })
    expect(removed.status).toBe(200)
    expect(removed.json).toEqual({ ok: true })
    expect(gw.store.read("keys")).toEqual([])
    expect(gw.store.read("home").grants).toEqual([])
    expect(gw.store.read("ssh").grants).toEqual([])
  })

  it("publishes a keys event on create, update, rotate, revoke and delete", async () => {
    gateway = await startTestGateway()
    const gw = gateway
    const publish = vi.spyOn(gw.app.events, "publish")
    const created = await gw.call("/api/keys", {
      body: { name: "Script", role: "viewer", tools: [] },
    })
    const id = created.json.key.id
    await gw.call(`/api/keys/${id}`, { method: "PATCH", body: { name: "Renamed" } })
    await gw.call(`/api/keys/${id}/rotate`, { method: "POST", body: {} })
    await gw.call(`/api/keys/${id}`, { method: "DELETE" })
    await gw.call(`/api/keys/${id}/permanent`, { method: "DELETE" })

    const changes = publish.mock.calls
      .filter(([type]) => type === "keys")
      .map(([, payload]) => (payload as { changed: string }).changed)
    expect(changes).toEqual([
      "created",
      "updated",
      "rotated",
      "revoked",
      "deleted",
    ])
  })
})
