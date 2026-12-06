import { afterEach, describe, expect, it } from "vitest"
import { createAgentKey } from "../../auth.ts"
import type { HomeConfig } from "../../home/contract.ts"
import type { SshConfig } from "../../ssh/config.ts"
import { startTestGateway, type TestGateway } from "./test-gateway.ts"

const hostKey = `ssh-ed25519 ${Buffer.concat([
  Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
  Buffer.alloc(32, 7),
]).toString("base64")}`

const home: HomeConfig = {
  targets: [
    { id: "living-light", name: "Living light", room: "Living Room", kind: "entity", entityId: "light.living", events: true },
    { id: "printer", name: "Office printer", room: "Office", kind: "printer", url: "ipp://printer.local/ipp/print" },
  ],
  grants: [],
}

const ssh: SshConfig = {
  servers: [{ id: "lxc", host: "192.168.50.47", port: 22, hostKey }],
  logins: [
    { id: "reader", serverId: "lxc", username: "ofi_reader", tier: "read", actions: [{ id: "uptime", mode: "read", argv: ["/usr/bin/uptime"] }] },
    { id: "runner", serverId: "lxc", username: "ofi_runner", tier: "run", actions: [{ id: "refresh", mode: "run", argv: ["/usr/local/bin/refresh"] }] },
  ],
  grants: [],
}

let gateway: TestGateway | undefined

afterEach(async () => {
  await gateway?.close()
  gateway = undefined
})

async function makeGateway() {
  gateway = await startTestGateway({ home, ssh })
  return gateway
}

describe("unified access routes", () => {
  it("serves the catalog and one key's current access", async () => {
    const gw = await makeGateway()
    const catalog = await gw.call("/api/access/catalog")
    expect(catalog.status).toBe(200)
    expect(catalog.json.revision.home).toMatch(/^[a-f0-9]{64}$/)
    expect(catalog.json.items.map((item: { id: string }) => item.id)).toContain("home:living-light")

    const created = await gw.call("/api/keys", {
      body: { name: "Anything", role: "operator", tools: "*" },
    })
    expect(created.status).toBe(200)
    const access = await gw.call(`/api/keys/${created.json.key.id}/access`)
    expect(access.status).toBe(200)
    expect(access.json.items.map((item: { id: string }) => item.id)).toEqual([
      "android",
      "homeassistant",
      "network",
      "wake-on-lan",
      "gateway",
    ])
    expect(await gw.call("/api/keys/key_missing/access")).toMatchObject({ status: 404 })
  })

  it("rewrites role, tools and grants atomically without touching other keys", async () => {
    const gw = await makeGateway()
    const viewer = await gw.call("/api/keys", {
      body: { name: "Viewer", role: "viewer", tools: "*" },
    })
    const other = await createAgentKey(gw.store, { name: "Other", role: "operator", tools: "*" })
    gw.store.mutate((state) => {
      state.home.grants.push({ keyId: other.key.id, tool: "home_list_devices", targets: ["living-light"] })
    })

    const saved = await gw.call(`/api/keys/${viewer.json.key.id}/access`, {
      method: "PUT",
      body: {
        role: "viewer",
        items: [{ id: "home:printer" }],
        homeRevision: (await gw.call("/api/access/catalog")).json.revision.home,
      },
    })
    expect(saved.status).toBe(200)
    expect(saved.json.key).toMatchObject({ role: "viewer", tools: ["home_list_devices"] })
    expect(saved.json.access.items).toEqual([
      {
        id: "home:printer",
        name: "Office printer",
        type: "Printer",
        kind: "printer",
        room: "Office",
        tools: ["home_list_devices"],
      },
    ])
    const grants = gw.store.read("home").grants
    expect(grants).toContainEqual({
      keyId: viewer.json.key.id,
      tool: "home_list_devices",
      targets: ["printer"],
    })
    expect(grants).toContainEqual({
      keyId: other.key.id,
      tool: "home_list_devices",
      targets: ["living-light"],
    })

    const operator = await gw.call(`/api/keys/${viewer.json.key.id}/access`, {
      method: "PUT",
      body: {
        role: "operator",
        items: [
          { id: "home:living-light" },
          { id: "ssh:reader", tools: ["ssh_read"], ssh: { read: ["uptime"], run: [], sudo: [] } },
        ],
      },
    })
    expect(operator.status).toBe(200)
    expect(operator.json.key.tools).toContain("home_get_events")
    expect(operator.json.key.tools).toContain("ssh_read")
    expect(operator.json.key.tools).not.toContain("ssh_run")
    expect(operator.json.key.tools).not.toContain("printer_submit_job")
    expect(gw.store.read("ssh").grants).toContainEqual({
      keyId: viewer.json.key.id,
      targetId: "reader",
      read: ["uptime"],
      run: [],
      sudo: [],
    })
    expect(gw.store.read("ssh").grants.filter((grant) => grant.keyId === other.key.id)).toEqual([])
  })

  it("refuses write tools and invalid narrowing for a viewer", async () => {
    const gw = await makeGateway()
    const viewer = await gw.call("/api/keys", {
      body: { name: "Viewer", role: "viewer", tools: "*" },
    })
    const id = viewer.json.key.id
    const write = await gw.call(`/api/keys/${id}/access`, {
      method: "PUT",
      body: { role: "viewer", items: [{ id: "home:printer", tools: ["printer_submit_job"] }] },
    })
    expect(write.status).toBe(400)
    expect(write.json.error).toContain("viewer cannot use tools that change things")

    const sshWrite = await gw.call(`/api/keys/${id}/access`, {
      method: "PUT",
      body: {
        role: "viewer",
        items: [{ id: "ssh:runner", tools: ["ssh_run"], ssh: { run: ["refresh"] } }],
      },
    })
    expect(sshWrite.status).toBe(400)
    expect(sshWrite.json.error).toContain("viewer cannot use")

    const unknown = await gw.call(`/api/keys/${id}/access`, {
      method: "PUT",
      body: { role: "viewer", items: [{ id: "home:missing" }] },
    })
    expect(unknown.status).toBe(400)
  })

  it("rejects a stale revision and an empty item list is legal", async () => {
    const gw = await makeGateway()
    const created = await gw.call("/api/keys", {
      body: {
        name: "Nothing",
        access: { role: "operator", items: [], homeRevision: "stale" },
      },
    })
    expect(created.status).toBe(409)

    const empty = await gw.call("/api/keys", {
      body: { name: "Nothing", access: { role: "operator", items: [] } },
    })
    expect(empty.status).toBe(200)
    expect(empty.json.key.tools).toEqual([])
    expect(empty.json.access.items).toEqual([])
    const status = await gw.call("/v1/status", { token: empty.json.token })
    expect(status.status).toBe(200)
    expect(status.json.tools).toEqual([])

    const stale = await gw.call(`/api/keys/${empty.json.key.id}/access`, {
      method: "PUT",
      body: { role: "viewer", items: [], sshRevision: "old" },
    })
    expect(stale.status).toBe(409)
    expect(stale.json.error).toContain("Reload")
  })

  it("creates an agent with access in one call and returns its access", async () => {
    const gw = await makeGateway()
    const created = await gw.call("/api/keys", {
      body: {
        name: "Claude on laptop",
        access: {
          role: "operator",
          items: [
            { id: "home:living-light" },
            { id: "ssh:runner", tools: ["ssh_run"], ssh: { run: ["refresh"], read: [], sudo: [] } },
          ],
        },
      },
    })
    expect(created.status).toBe(200)
    expect(created.json.token).toMatch(/^ofo_key_.+\./)
    expect(created.json.key.tools).toEqual([
      "home_get_events",
      "home_get_room_state",
      "home_list_devices",
      "ssh_run",
    ])
    expect(created.json.access.items.map((item: { id: string }) => item.id)).toEqual([
      "home:living-light",
      "ssh:runner",
    ])
    const tools = await gw.call("/v1/tools", { token: created.json.token })
    expect(tools.status).toBe(200)
    expect(tools.json.tools.map((tool: { name: string }) => tool.name)).toContain(
      "home_get_events"
    )
    expect(created.json.key.tools).toContain("ssh_run")
  })
})
