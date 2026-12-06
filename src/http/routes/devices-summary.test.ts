import { afterEach, describe, expect, it, vi } from "vitest"
import { createAgentKey } from "../../auth.ts"
import type { HomeConfig } from "../../home/contract.ts"
import type { SshConfig } from "../../ssh/config.ts"
import type { AuditEntry } from "../../types.ts"
import { startTestGateway, type TestGateway } from "./test-gateway.ts"

const hostKey = `ssh-ed25519 ${Buffer.concat([
  Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
  Buffer.alloc(32, 7),
]).toString("base64")}`

const home: HomeConfig = {
  targets: [
    { id: "printer", name: "Office printer", room: "Office", kind: "printer", url: "ipp://p/ipp" },
    { id: "nas", name: "NAS", room: "Office", kind: "nas", root: "/tmp" },
    { id: "lamp", name: "Lamp", room: "Hall", kind: "entity", entityId: "light.hall" },
    { id: "phone-target", name: "Phone share", room: "Office", kind: "android", deviceId: "dev_1" },
    { id: "studio-target", name: "Studio share", room: "Office", kind: "remote_desktop", deviceId: "desk_123456789012" },
  ],
  grants: [],
}

const ssh: SshConfig = {
  servers: [{ id: "lxc", host: "192.168.50.47", port: 22, hostKey }],
  logins: [{ id: "reader", serverId: "lxc", username: "ofi", tier: "read", actions: [{ id: "uptime", mode: "read", argv: ["/usr/bin/uptime"] }] }],
  grants: [],
}

function audit(overrides: Partial<AuditEntry>): AuditEntry {
  return {
    at: Date.now() - 1000,
    tool: "system_info",
    effect: "read",
    via: "cloud",
    caller: "Agent",
    ok: true,
    durationMs: 1,
    ...overrides,
  }
}

let gateway: TestGateway | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  await gateway?.close()
  gateway = undefined
})

describe("devices summary", () => {
  it("returns one row per device with calls and access", async () => {
    gateway = await startTestGateway({
      home,
      ssh,
      devices: {
        adb: [{ id: "dev_1", name: "Phone", host: "192.168.1.2", port: 5555, serial: "192.168.1.2:5555", allowPackages: [], createdAt: 1 }],
        homeAssistant: { url: "http://homeassistant.local:8123", token: "token", createdAt: 1 },
      },
      desktopDevices: [{ id: "desk_123456789012", name: "Studio Mac", credentialHash: "hash" }],
      audit: [
        audit({ item: "home:printer", tool: "printer_submit_job", effect: "write" }),
        audit({ item: "home:printer", tool: "printer_submit_job", effect: "write" }),
        audit({ item: "home:nas", tool: "nas_find_document" }),
        audit({ item: "android:dev_1", tool: "adb_status" }),
        audit({ item: "android:dev_1", tool: "adb_status" }),
        audit({ item: "android:dev_1", tool: "adb_status" }),
        audit({ item: "home:phone-target", tool: "android_screenshot" }),
        audit({ item: "homeassistant", tool: "homeassistant_ping" }),
        audit({ item: "homeassistant", tool: "homeassistant_ping" }),
        audit({ item: "homeassistant", tool: "homeassistant_ping" }),
        audit({ item: "homeassistant", tool: "homeassistant_ping" }),
        audit({ item: "ssh:reader", tool: "ssh_read" }),
        audit({ item: "ssh:reader", tool: "ssh_read" }),
        audit({ item: "home:studio-target", tool: "desktop_snapshot" }),
        audit({ item: "home:studio-target", tool: "desktop_snapshot" }),
        audit({ item: "home:studio-target", tool: "desktop_snapshot" }),
        audit({ item: "home:studio-target", tool: "desktop_snapshot" }),
        audit({ item: "home:studio-target", tool: "desktop_snapshot" }),
      ],
    })
    const gw = gateway
    gw.app.ctx.devices.status = () => [
      { id: "dev_1", kind: "android", name: "Phone", online: true, detail: "Pixel" },
      { id: "homeassistant", kind: "homeassistant", name: "Home Assistant", online: true, detail: "http://ha" },
    ]
    vi.spyOn(gw.app.sshCredentials, "has").mockReturnValue(true)

    const key = await createAgentKey(gw.store, {
      name: "Everything",
      role: "operator",
      tools: [
        "adb_status",
        "android_screenshot",
        "desktop_snapshot",
        "home_list_devices",
        "homeassistant_ping",
        "ssh_read",
      ],
    })
    gw.store.mutate((state) => {
      state.home.grants.push(
        { keyId: key.key.id, tool: "home_list_devices", targets: ["printer", "nas"] },
        { keyId: key.key.id, tool: "android_screenshot", targets: ["phone-target"] },
        { keyId: key.key.id, tool: "desktop_snapshot", targets: ["studio-target"] }
      )
      state.ssh.grants.push({ keyId: key.key.id, targetId: "reader", read: ["uptime"], run: [], sudo: [] })
    })

    const response = await gw.call("/api/devices/summary")
    expect(response.status).toBe(200)
    const rows = response.json.devices as Array<Record<string, unknown>>
    const byId = new Map(rows.map((row) => [row.id, row]))
    expect(byId.get("adb:dev_1")).toMatchObject({
      name: "Phone",
      type: "Android",
      status: "online",
      statusText: "Online",
      callsToday: 4,
      agentsWithAccess: 1,
      detailId: "dev_1",
      accessItemId: "android",
    })
    expect(byId.get("homeassistant")).toMatchObject({
      status: "online",
      callsToday: 4,
      agentsWithAccess: 1,
    })
    expect(byId.get("home:printer")).toMatchObject({
      type: "Printer",
      callsToday: 2,
      agentsWithAccess: 1,
    })
    expect(byId.get("home:nas")).toMatchObject({
      type: "Files",
      status: "online",
      statusText: "Folder available",
      callsToday: 1,
    })
    expect(byId.get("home:lamp")).toMatchObject({
      type: "Smart home",
      status: "unknown",
      statusText: "Configured",
      agentsWithAccess: 0,
    })
    expect(byId.get("ssh:lxc")).toMatchObject({
      type: "Computer (SSH)",
      status: "unknown",
      statusText: "Credential added",
      callsToday: 2,
      agentsWithAccess: 1,
    })
    expect(byId.get("desktop:desk_123456789012")).toMatchObject({
      type: "Remote desktop",
      statusText: "Ready",
      callsToday: 5,
      agentsWithAccess: 1,
    })
    expect(byId.has("home:phone-target")).toBe(false)
    expect(byId.has("home:studio-target")).toBe(false)
    expect(rows[0].callsToday).toBe(5)
  })
})
