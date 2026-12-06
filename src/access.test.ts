import { afterEach, describe, expect, it } from "vitest"
import { startTestGateway, type TestGateway } from "./http/routes/test-gateway.ts"
import {
  buildAccessCatalog,
  deriveKeyAccess,
  parseAccessRequest,
} from "./access.ts"
import type { HomeConfig, HomeTarget } from "./home/contract.ts"
import type { SshConfig } from "./ssh/config.ts"

const hostKey = `ssh-ed25519 ${Buffer.concat([
  Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
  Buffer.alloc(32, 7),
]).toString("base64")}`

const targets: HomeTarget[] = [
  { id: "living-light", name: "Living light", room: "Living Room", kind: "entity", entityId: "light.living", events: true },
  { id: "morning", name: "Morning", room: "Living Room", kind: "scene", entityId: "scene.morning" },
  { id: "door-cam", name: "Door camera", room: "Hall", kind: "camera", entityId: "camera.door" },
  { id: "tv", name: "TV", room: "Living Room", kind: "media", playback: "media_player.tv", actions: ["play"] },
  { id: "speaker", name: "Speaker", room: "Kitchen", kind: "speaker", players: ["media_player.kitchen"], ttsEntity: "tts.home" },
  { id: "phone", name: "Phone", room: "Office", kind: "android", deviceId: "dev_1" },
  { id: "printer", name: "Office printer", room: "Office", kind: "printer", url: "ipp://printer.local/ipp/print" },
  { id: "nas", name: "NAS", room: "Office", kind: "nas", root: "/tmp" },
  { id: "files", name: "Files", room: "Office", kind: "workspace", root: "/tmp" },
  { id: "repo", name: "Repo", room: "Office", kind: "repo", root: "/tmp" },
  { id: "browser", name: "Browser", room: "Office", kind: "browser", endpoint: "https://example.com", tokenEnv: "OFIOFO_COMPANION_BROWSER", origins: ["https://example.com"] },
  { id: "window", name: "Window", room: "Office", kind: "desktop", windowId: "0x1234" },
  { id: "studio", name: "Studio", room: "Office", kind: "remote_desktop", deviceId: "desk_123456789012" },
  { id: "album", name: "Album", room: "Office", kind: "photos", url: "https://photos.example.com", tokenEnv: "OFIOFO_COMPANION_PHOTOS", albumId: "123e4567-e89b-12d3-a456-426614174000" },
]

const home: HomeConfig = { targets, grants: [] }

const ssh: SshConfig = {
  servers: [{ id: "lxc", host: "192.168.50.47", port: 22, hostKey }],
  logins: [
    { id: "reader", serverId: "lxc", username: "ofi_reader", tier: "read", actions: [{ id: "uptime", mode: "read", argv: ["/usr/bin/uptime"] }] },
    { id: "runner", serverId: "lxc", username: "ofi_runner", tier: "run", actions: [{ id: "refresh", mode: "run", argv: ["/usr/local/bin/refresh"] }] },
    { id: "sudoer", serverId: "lxc", username: "ofi_sudoer", tier: "sudo", actions: [{ id: "restart", mode: "sudo", argv: ["/usr/bin/systemctl", "restart", "backup"] }] },
  ],
  grants: [],
}

let gateway: TestGateway | undefined

afterEach(async () => {
  await gateway?.close()
  gateway = undefined
})

async function makeGateway() {
  gateway = await startTestGateway({
    home,
    ssh,
    devices: {
      adb: [{ id: "dev_1", name: "Phone", host: "192.168.1.20", port: 5555, serial: "192.168.1.20:5555", allowPackages: [], createdAt: 1 }],
      homeAssistant: { url: "http://homeassistant.local:8123", token: "token", createdAt: 1 },
    },
    desktopDevices: [{ id: "desk_123456789012", name: "Studio Mac", credentialHash: "hash" }],
  })
  return gateway
}

describe("access catalog", () => {
  it("classifies every registered tool under an item", async () => {
    const app = (await makeGateway()).app
    const catalog = buildAccessCatalog(app)
    const seen = new Set(catalog.items.flatMap((item) => item.tools.map((tool) => tool.name)))
    const registered = app.tools.tools.map((tool) => tool.name)
    expect(registered).toHaveLength(55)
    expect([...seen].sort()).toEqual([...registered].sort())
    for (const item of catalog.items) {
      expect(item.tools.length).toBeGreaterThan(0)
      expect(item.type.length).toBeGreaterThan(0)
    }
  })

  it("lists home targets, SSH logins and integration groups in order", async () => {
    const catalog = buildAccessCatalog((await makeGateway()).app)
    const ids = catalog.items.map((item) => item.id)
    expect(ids).toContain("home:living-light")
    expect(ids).toContain("ssh:reader")
    expect(ids.slice(-5)).toEqual([
      "android",
      "homeassistant",
      "network",
      "wake-on-lan",
      "gateway",
    ])
    const printer = catalog.items.find((item) => item.id === "home:printer")
    expect(printer?.type).toBe("Printer")
    expect(printer?.tools.map((tool) => tool.name)).toEqual([
      "home_list_devices",
      "printer_submit_job",
    ])
    const sshItem = catalog.items.find((item) => item.id === "ssh:runner")
    expect(sshItem?.ssh?.actions.run).toEqual([{ id: "refresh" }])
    expect(sshItem?.tools.map((tool) => tool.name)).toEqual(["ssh_run"])
  })

  it("derives the legacy * grant as integration items only", async () => {
    const app = (await makeGateway()).app
    const catalog = buildAccessCatalog(app)
    const key = {
      id: "key_1",
      name: "Any",
      prefix: "ofo_key_1",
      hash: "hash",
      role: "operator" as const,
      tools: "*" as const,
      createdAt: 1,
    }
    const access = deriveKeyAccess(key, catalog, home, ssh)
    expect(access.items.map((item) => item.id)).toEqual([
      "android",
      "homeassistant",
      "network",
      "wake-on-lan",
      "gateway",
    ])
  })

  it("validates role, tools and SSH narrowing", async () => {
    const catalog = buildAccessCatalog((await makeGateway()).app)
    expect(parseAccessRequest({ role: "viewer", items: [] }, catalog)).toMatchObject({
      ok: true,
      tools: [],
    })
    const write = parseAccessRequest(
      { role: "viewer", items: [{ id: "home:printer", tools: ["printer_submit_job"] }] },
      catalog
    )
    expect(write).toMatchObject({ ok: false, status: 400 })
    const unknown = parseAccessRequest(
      { role: "operator", items: [{ id: "home:nope" }] },
      catalog
    )
    expect(unknown).toMatchObject({ ok: false, status: 400 })
    const narrowed = parseAccessRequest(
      {
        role: "operator",
        items: [
          { id: "home:living-light", tools: ["home_get_events"] },
          { id: "ssh:reader", tools: ["ssh_read"], ssh: { read: [] } },
        ],
      },
      catalog
    )
    expect(narrowed).toMatchObject({ ok: false, status: 400 })
    const good = parseAccessRequest(
      {
        role: "operator",
        items: [
          { id: "home:living-light", tools: ["home_get_events"] },
          { id: "ssh:reader", tools: ["ssh_read"], ssh: { read: ["uptime"] } },
        ],
      },
      catalog
    )
    expect(good).toMatchObject({
      ok: true,
      tools: ["home_get_events", "ssh_read"],
      homeGrants: new Map([["home_get_events", ["living-light"]]]),
    })
  })
})
