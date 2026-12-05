import { describe, expect, it } from "vitest"
import { tool } from "./list-devices.ts"
import { HomeToolError } from "./contract.ts"
import type { HomeTarget, HomeToolContext } from "./contract.ts"
import type { ToolContext } from "../types.ts"
import { ToolInputError } from "../tools/validate.ts"

interface ListedDevice {
  id: string
  name: string
  room: string
  kind: HomeTarget["kind"]
  capabilities: string[]
}

interface ListResult {
  devices: ListedDevice[]
}

/**
 * A context whose every device/contact surface throws. A successful listing
 * therefore proves the tool reads only `ctx.home.targets` (the configured,
 * permission-scoped directory) and never scans, probes or calls a device.
 */
function makeCtx(
  targets: readonly HomeTarget[],
  options: { configured?: boolean } = {}
): ToolContext {
  const mustNotBeCalled = (what: string) => (): never => {
    throw new Error(`${what} must not be called by home_list_devices`)
  }
  const ctx: ToolContext = {
    devices: {
      adbDevices: mustNotBeCalled("adbDevices"),
      adbDevice: mustNotBeCalled("adbDevice"),
      homeAssistant: mustNotBeCalled("homeAssistant"),
      status: mustNotBeCalled("status"),
    },
    exec: mustNotBeCalled("exec"),
    fetch: mustNotBeCalled("fetch"),
    now: () => Date.parse("2024-01-02T12:00:00.000Z"),
  }
  if (options.configured ?? true) {
    const home: HomeToolContext = {
      targets,
      ha: {
        state: mustNotBeCalled("ha.state"),
        service: mustNotBeCalled("ha.service"),
        snapshot: mustNotBeCalled("ha.snapshot"),
      },
      captureAndroid: mustNotBeCalled("captureAndroid"),
      events: mustNotBeCalled("events"),
    }
    ctx.home = home
  }
  return ctx
}

async function list(
  targets: readonly HomeTarget[],
  input: Record<string, unknown> = {}
): Promise<ListResult> {
  return (await tool.run(makeCtx(targets), input)) as ListResult
}

const ALL_TARGETS: HomeTarget[] = [
  {
    id: "tv_living",
    name: "Living Room TV",
    room: "Living Room",
    kind: "media",
    playback: "media_player.living_tv_secret",
    display: "media_player.living_tv_display_secret",
    audio: "media_player.living_tv_audio_secret",
    actions: ["play", "pause"],
    sources: ["secret_hdmi_source"],
  },
  {
    id: "kitchen_light",
    name: "Kitchen Light",
    room: "Kitchen",
    kind: "entity",
    entityId: "light.kitchen_secret",
    events: true,
  },
  {
    id: "kitchen_speaker",
    name: "Kitchen Speaker",
    room: "Kitchen",
    kind: "speaker",
    players: ["media_player.kitchen_secret"],
    ttsEntity: "tts.kitchen_secret",
  },
  {
    id: "bedroom_phone",
    name: "Bedroom Phone",
    room: "Bedroom",
    kind: "android",
    deviceId: "android-secret-serial",
  },
  {
    id: "morning_scene",
    name: "Morning",
    room: "Bedroom",
    kind: "scene",
    entityId: "scene.morning_secret",
  },
  {
    id: "front_camera",
    name: "Front Door",
    room: "Entrance",
    kind: "camera",
    entityId: "camera.front_secret",
  },
  {
    id: "office_printer",
    name: "Office Printer",
    room: "Office",
    kind: "printer",
    url: "https://printer.internal-secret.example/jobs?token=secret-token",
  },
  {
    id: "home_nas",
    name: "Home NAS",
    room: "Office",
    kind: "nas",
    root: "/srv/secret-nas-root",
  },
]

const SECRET_VALUES = [
  "light.kitchen_secret",
  "media_player.living_tv_secret",
  "media_player.living_tv_display_secret",
  "media_player.living_tv_audio_secret",
  "secret_hdmi_source",
  "media_player.kitchen_secret",
  "tts.kitchen_secret",
  "android-secret-serial",
  "scene.morning_secret",
  "camera.front_secret",
  "printer.internal-secret.example",
  "secret-token",
  "/srv/secret-nas-root",
]

describe("home_list_devices registration", () => {
  it("is a read-only home tool with only room and kind inputs", () => {
    expect(tool.name).toBe("home_list_devices")
    expect(tool.effect).toBe("read")
    expect(tool.tags).toEqual(["home"])
    expect(tool.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
    })
    const properties = tool.inputSchema.properties as Record<string, unknown>
    expect(Object.keys(properties).sort()).toEqual(["kind", "room"])
    expect(tool.inputSchema.required).toBeUndefined()
  })
})

describe("home_list_devices", () => {
  it("returns every permitted target with exactly the public fields", async () => {
    const result = await list(ALL_TARGETS)
    expect(Object.keys(result)).toEqual(["devices"])
    expect(result.devices).toHaveLength(ALL_TARGETS.length)
    for (const device of result.devices) {
      expect(Object.keys(device).sort()).toEqual([
        "capabilities",
        "id",
        "kind",
        "name",
        "room",
      ])
    }
    expect(result.devices).toContainEqual({
      id: "kitchen_light",
      name: "Kitchen Light",
      room: "Kitchen",
      kind: "entity",
      capabilities: ["get_state", "events"],
    })
    expect(result.devices).toContainEqual({
      id: "tv_living",
      name: "Living Room TV",
      room: "Living Room",
      kind: "media",
      capabilities: ["play", "pause"],
    })
  })

  it("never leaks private identifiers, links, credentials or paths", async () => {
    const result = await list(ALL_TARGETS)
    const serialized = JSON.stringify(result)
    for (const secret of SECRET_VALUES) {
      expect(serialized).not.toContain(secret)
    }
    for (const key of [
      "entityId",
      "deviceId",
      "entity_id",
      "players",
      "ttsEntity",
      "playback",
      "display",
      "audio",
      "sources",
      "url",
      "root",
      "token",
    ]) {
      expect(serialized).not.toContain(`"${key}"`)
    }
  })

  it("only returns the permission-scoped targets it was given", async () => {
    // The gateway scopes ctx.home.targets per caller and tool before the
    // tool runs; targets outside that projection must not appear, even
    // though they exist in the wider configured directory (ALL_TARGETS).
    const permitted = ALL_TARGETS.filter((target) =>
      ["kitchen_light", "tv_living"].includes(target.id)
    )
    const result = await list(permitted)
    expect(result.devices.map((device) => device.id).sort()).toEqual([
      "kitchen_light",
      "tv_living",
    ])
  })

  it("keeps the public id stable when a device is renamed", async () => {
    const before: HomeTarget = {
      id: "tv_living",
      name: "Living Room TV",
      room: "Living Room",
      kind: "media",
      actions: ["play"],
    }
    const after: HomeTarget = { ...before, name: "TV by the Sofa" }
    const first = await list([before])
    const second = await list([after])
    expect(first.devices[0]?.id).toBe("tv_living")
    expect(second.devices[0]?.id).toBe(first.devices[0]?.id)
    expect(first.devices[0]?.name).toBe("Living Room TV")
    expect(second.devices[0]?.name).toBe("TV by the Sofa")
  })

  it("orders deterministically by room, name, id and kind regardless of input order", async () => {
    const expected = [
      "bedroom_phone",
      "morning_scene",
      "front_camera",
      "kitchen_light",
      "kitchen_speaker",
      "tv_living",
      "home_nas",
      "office_printer",
    ]
    const forward = await list(ALL_TARGETS)
    const reversed = await list([...ALL_TARGETS].reverse())
    expect(forward.devices.map((device) => device.id)).toEqual(expected)
    expect(reversed).toEqual(forward)
  })

  it("does not mutate the configured targets or share capability arrays", async () => {
    const targets: HomeTarget[] = [
      {
        id: "tv_living",
        name: "Living Room TV",
        room: "Living Room",
        kind: "media",
        actions: ["play", "pause"],
      },
    ]
    const snapshot = JSON.stringify(targets)
    const first = await list(targets)
    first.devices[0]?.capabilities.push("power_off")
    const second = await list(targets)
    expect(second.devices[0]?.capabilities).toEqual(["play", "pause"])
    expect(JSON.stringify(targets)).toBe(snapshot)
    expect(targets[0]).toMatchObject({ actions: ["play", "pause"] })
  })

  it("filters by configured room display name, case-insensitive and exact", async () => {
    const targets: HomeTarget[] = [
      ...ALL_TARGETS,
      {
        id: "kitchen_north_light",
        name: "Kitchen North Light",
        room: "Kitchen North",
        kind: "entity",
        entityId: "light.kitchen_north_secret",
      },
    ]
    for (const room of ["Kitchen", "kitchen", "KITCHEN", "  Kitchen  "]) {
      const result = await list(targets, { room })
      expect(
        result.devices.map((device) => device.id),
        `room=${JSON.stringify(room)}`
      ).toEqual(["kitchen_light", "kitchen_speaker"])
    }
    const livingRoom = await list(targets, { room: "living room" })
    expect(livingRoom.devices.map((device) => device.id)).toEqual(["tv_living"])
    // A partial room name is not a match.
    expect(await list(targets, { room: "Kit" })).toEqual({ devices: [] })
    expect(await list(targets, { room: "Garage" })).toEqual({ devices: [] })
  })

  it("filters by kind and combines kind with room", async () => {
    expect(
      (await list(ALL_TARGETS, { kind: "media" })).devices.map((d) => d.id)
    ).toEqual(["tv_living"])
    expect(
      (await list(ALL_TARGETS, { kind: "MEDIA" })).devices.map((d) => d.id)
    ).toEqual(["tv_living"])
    expect(
      (
        await list(ALL_TARGETS, { kind: "entity", room: "kitchen" })
      ).devices.map((d) => d.id)
    ).toEqual(["kitchen_light"])
    expect(
      await list(ALL_TARGETS, { kind: "camera", room: "Kitchen" })
    ).toEqual({ devices: [] })
  })

  it("reports meaningful capabilities per kind, media actions as configured", async () => {
    const targets: HomeTarget[] = [
      { id: "e1", name: "Lamp", room: "Kitchen", kind: "entity", entityId: "light.lamp_secret" },
      { id: "e2", name: "Motion", room: "Kitchen", kind: "entity", entityId: "binary_sensor.motion_secret", events: true },
      { id: "s1", name: "Morning", room: "Kitchen", kind: "scene", entityId: "scene.morning_secret" },
      { id: "a1", name: "Phone", room: "Kitchen", kind: "android", deviceId: "serial_secret" },
      { id: "c1", name: "Door", room: "Kitchen", kind: "camera", entityId: "camera.door_secret" },
      { id: "m1", name: "TV", room: "Kitchen", kind: "media", actions: ["set_volume", "play", "play", "mute"] },
      { id: "sp1", name: "Speaker", room: "Kitchen", kind: "speaker", players: ["media_player.secret"], ttsEntity: "tts.secret" },
      { id: "p1", name: "Printer", room: "Kitchen", kind: "printer", url: "https://printer-secret.internal" },
      { id: "n1", name: "NAS", room: "Kitchen", kind: "nas", root: "/secret/root" },
      { id: "w1", name: "Workspace", room: "Kitchen", kind: "workspace", root: "/secret/workspace-root", photoDeviceId: "private-photo-device" },
      { id: "b1", name: "Browser", room: "Kitchen", kind: "browser", endpoint: "https://browser-secret.internal", tokenEnv: "OFIOFO_COMPANION_SECRET_TOKEN", origins: ["https://secret.example"] },
      { id: "d1", name: "Desktop window", room: "Kitchen", kind: "desktop", windowId: "0x03e00007" },
      { id: "ph1", name: "Photos", room: "Kitchen", kind: "photos", url: "https://photos-secret.internal", tokenEnv: "OFIOFO_COMPANION_SECRET_TOKEN", albumId: "123e4567-e89b-12d3-a456-426614174000" },
      { id: "r1", name: "Repo", room: "Kitchen", kind: "repo", root: "/secret/repo-root" },
      { id: "w2", name: "Workspace no root", room: "Kitchen", kind: "workspace" },
    ]
    const result = await list(targets)
    const byId = new Map(result.devices.map((device) => [device.id, device]))
    expect(byId.get("e1")?.capabilities).toEqual(["get_state"])
    expect(byId.get("e2")?.capabilities).toEqual(["get_state", "events"])
    expect(byId.get("s1")?.capabilities).toEqual(["run"])
    expect(byId.get("a1")?.capabilities).toEqual(["screenshot"])
    expect(byId.get("c1")?.capabilities).toEqual(["snapshot"])
    // Configured order preserved, duplicates removed.
    expect(byId.get("m1")?.capabilities).toEqual(["set_volume", "play", "mute"])
    expect(byId.get("sp1")?.capabilities).toEqual(["announce"])
    expect(byId.get("p1")?.capabilities).toEqual(["submit_job"])
    expect(byId.get("n1")?.capabilities).toEqual(["find_document"])
    const workspaceCapabilities = [
      "pick_file",
      "read_artifact",
      "document_process",
      "transcribe_recording",
      "query_table",
      "video_clip",
      "archive_inspect",
      "compare_documents",
      "video_contact_sheet",
      "search_mail_archive",
      "redact_document",
      "ebook_lookup",
    ]
    expect(byId.get("w1")?.capabilities).toEqual([...workspaceCapabilities, "restore_file", "verify_copy", "import_photos"])
    expect(byId.get("w2")?.capabilities).toEqual(workspaceCapabilities)
    expect(byId.get("b1")?.capabilities).toEqual(["read_shared_tab", "control"])
    expect(byId.get("d1")?.capabilities).toEqual([
      "inspect",
      "press_key",
      "type_text",
      "screenshot",
    ])
    expect(byId.get("ph1")?.capabilities).toEqual(["find_photos"])
    expect(byId.get("r1")?.capabilities).toEqual(["repo_review"])
    // None of the workstation targets' private routing fields leak.
    const serialized = JSON.stringify(result)
    for (const secret of [
      "/secret/workspace-root",
      "private-photo-device",
      "browser-secret.internal",
      "OFIOFO_COMPANION_SECRET_TOKEN",
      "secret.example",
      "0x03e00007",
      "photos-secret.internal",
      "123e4567-e89b-12d3-a456-426614174000",
      "/secret/repo-root",
    ]) {
      expect(serialized).not.toContain(secret)
    }
    for (const key of ["windowId", "tokenEnv", "origins", "albumId", "endpoint"]) {
      expect(serialized).not.toContain(`"${key}"`)
    }
  })

  it("drops unrecognised media actions from a malformed target instead of leaking them", async () => {
    const targets = [
      {
        id: "tv",
        name: "TV",
        room: "Living Room",
        kind: "media",
        actions: ["play", "ring_the_secret_doorbell", 42],
      },
    ] as unknown as HomeTarget[]
    const result = await list(targets)
    expect(result.devices[0]?.capabilities).toEqual(["play"])
  })

  it("returns an empty list when no targets are permitted", async () => {
    await expect(list([])).resolves.toEqual({ devices: [] })
    await expect(list([], { room: "Kitchen", kind: "media" })).resolves.toEqual({
      devices: [],
    })
  })

  it("rejects when home is not configured", async () => {
    const ctx = makeCtx([], { configured: false })
    const error = await tool.run(ctx, {}).then(
      () => null,
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unavailable")
  })

  it("rejects unsafe or malformed room filters", async () => {
    const invalid = [
      "../etc/passwd",
      "..\\secret",
      "Kitchen/North",
      "Kitchen\\North",
      "https://example.com",
      "Kitchen:North",
      "Kitchen\nNorth",
      "Kitchen\tNorth",
      "   ",
      "x".repeat(101),
      42,
      true,
      ["Kitchen"],
      { room: "Kitchen" },
    ]
    for (const room of invalid) {
      await expect(
        list(ALL_TARGETS, { room }),
        `room=${JSON.stringify(room)}`
      ).rejects.toThrow(ToolInputError)
    }
  })

  it("rejects unknown or malformed kind filters", async () => {
    const invalid = [
      "light",
      "media-player",
      "media player",
      "medi@",
      "x".repeat(33),
      42,
      true,
      ["media"],
    ]
    for (const kind of invalid) {
      await expect(
        list(ALL_TARGETS, { kind }),
        `kind=${JSON.stringify(kind)}`
      ).rejects.toThrow(ToolInputError)
    }
    await expect(list(ALL_TARGETS, { kind: "light" })).rejects.toThrow(
      "kind must be one of: entity, scene, android, camera, media, speaker, printer, nas"
    )
  })
})
