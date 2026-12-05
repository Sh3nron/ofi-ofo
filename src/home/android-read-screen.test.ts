import { describe, expect, it } from "vitest"
import type { AdbDevice, ExecResult, ToolContext } from "../types.ts"
import { GATEWAY_MAX_RESULT_BYTES } from "../protocol.ts"
import { ToolInputError } from "../tools/validate.ts"
import { tool } from "./android-read-screen.ts"
import { HomeToolError, type HomeTarget } from "./contract.ts"

const NOW = 1_700_000_000_000
const SERIAL = "paired-serial-123"
const MAX_XML_BYTES = 1024 * 1024

const ANDROID_TARGET: HomeTarget = {
  id: "living-room-phone",
  name: "Living room phone",
  room: "Living room",
  kind: "android",
  deviceId: "configured-device-id",
}

const ENTITY_TARGET: HomeTarget = {
  id: "kitchen-light",
  name: "Kitchen light",
  room: "Kitchen",
  kind: "entity",
  entityId: "light.kitchen",
}

const CONFIGURED_DEVICE: AdbDevice = {
  id: "configured-device-id",
  name: "Living room phone",
  host: "192.0.2.44",
  port: 37123,
  serial: SERIAL,
  // Baseline has no app allowlist: empty here must still allow a read of
  // whatever app is currently in the foreground.
  allowPackages: [],
  createdAt: 1_600_000_000_000,
}

const SAMPLE_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="1">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[0,0][1080,2400]">
    <node index="0" text="Hello &amp; welcome" resource-id="com.example.app:id/title" class="android.widget.TextView" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[10,20][500,80]" />
    <node index="1" text="OK" resource-id="" class="android.widget.Button" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[10,100][300,180]" />
    <node index="2" text="hunter2-secret" resource-id="" class="android.widget.EditText" package="com.example.app" content-desc="Password" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="true" scrollable="false" long-clickable="false" password="true" selected="false" bounds="[10,200][800,280]" />
    <node index="3" text="typed-search-secret" resource-id="" class="android.widget.EditText" package="com.example.app" content-desc="Search" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[10,300][800,380]" />
    <node index="4" text="" resource-id="" class="android.widget.ImageButton" package="com.example.app" content-desc="Profile" checkable="false" checked="false" clickable="true" enabled="false" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[900,20][1000,120]" />
    <node index="5" text="Wi-Fi" resource-id="" class="android.widget.CheckBox" package="com.example.app" content-desc="" checkable="true" checked="true" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="true" bounds="[10,400][400,480]" />
  </node>
</hierarchy>`

interface ScreenNodeResult {
  text?: string
  contentDescription?: string
  className?: string
  bounds?: { left: number; top: number; right: number; bottom: number }
  clickable?: boolean
  checked?: boolean
  selected?: boolean
  enabled?: boolean
  password?: true
  editable?: true
}

interface ReadScreenResult {
  targetId: string
  capturedAt: number
  warning: string
  screen: { package?: string; rotation?: number }
  nodes: ScreenNodeResult[]
  truncated: boolean
}

type ExecHandler = (
  args: string[],
  phase: "dump" | "cat" | "rm",
) => ExecResult | Promise<ExecResult>

function ok(stdout = ""): ExecResult {
  return { code: 0, stdout, stderr: "", timedOut: false }
}

function phaseOf(args: string[]): "dump" | "cat" | "rm" {
  if (args.includes("uiautomator")) return "dump"
  if (args.includes("cat")) return "cat"
  if (args.includes("rm")) return "rm"
  throw new Error(`unexpected adb args in test: ${args.join(" ")}`)
}

function defaultExec(xml: string): ExecHandler {
  return (args, phase) => {
    if (phase === "dump") return ok("UI hierarchy dumped to: /data/local/tmp/x.xml\n")
    if (phase === "cat") return ok(xml)
    void args
    return ok()
  }
}

function makeCtx(
  options: {
    configured?: boolean
    targets?: HomeTarget[]
    devices?: AdbDevice[]
    adbDevice?: (idOrSerial: string) => AdbDevice | null
    exec?: ExecHandler
    now?: () => number
  } = {},
) {
  const execCalls: Array<{ command: string; args: string[]; options?: unknown }> = []
  const fetchCalls: unknown[][] = []
  const captureCalls: unknown[][] = []
  const execImpl = options.exec ?? defaultExec(SAMPLE_XML)
  const deviceList = options.devices ?? [CONFIGURED_DEVICE]

  const ctx = {
    devices: {
      adbDevices: () => deviceList,
      adbDevice:
        options.adbDevice ??
        ((idOrSerial: string) =>
          deviceList.find(
            (entry) => entry.id === idOrSerial || entry.serial === idOrSerial,
          ) ?? null),
      homeAssistant: () => null,
      status: () => [],
    },
    home:
      options.configured === false
        ? undefined
        : {
            targets: options.targets ?? [ANDROID_TARGET, ENTITY_TARGET],
            ha: {
              state: async () => {
                throw new Error("ha state must not be called")
              },
              service: async () => {
                throw new Error("ha service must not be called")
              },
              snapshot: async () => {
                throw new Error("ha snapshot must not be called")
              },
            },
            captureAndroid: async (...args: unknown[]) => {
              captureCalls.push(args)
              throw new Error("captureAndroid must not be called")
            },
            events: () => ({ events: [], connected: false, gapSince: null }),
          },
    exec: async (command: string, args: string[], execOptions?: unknown) => {
      execCalls.push({ command, args: [...args], options: execOptions })
      return execImpl(args, phaseOf(args))
    },
    fetch: (async (...args: unknown[]) => {
      fetchCalls.push(args)
      throw new Error("fetch must not be called")
    }) as unknown as typeof fetch,
    now: options.now ?? (() => NOW),
  } as unknown as ToolContext

  return { ctx, execCalls, fetchCalls, captureCalls }
}

async function runOk(
  ctx: ToolContext,
  input: Record<string, unknown>,
): Promise<ReadScreenResult> {
  return (await tool.run(ctx, input)) as ReadScreenResult
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error("expected the call to reject")
}

function wrap(inner: string, hierarchyAttrs = ""): string {
  return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>\n<hierarchy${hierarchyAttrs}>${inner}</hierarchy>`
}

function simpleNode(extraAttrs: string, text = "Label"): string {
  return `<node text="${text}" class="android.widget.TextView" package="com.example.app" clickable="false" checked="false" bounds="[0,0][100,40]" ${extraAttrs} />`
}

describe("android_read_screen registration", () => {
  it("is a read tool whose schema accepts only a required targetId", () => {
    expect(tool.name).toBe("android_read_screen")
    expect(tool.effect).toBe("read")
    expect(tool.tags).toEqual(["android"])
    expect(tool.inputSchema).toMatchObject({
      type: "object",
      required: ["targetId"],
      additionalProperties: false,
    })
    const properties = tool.inputSchema.properties as Record<
      string,
      Record<string, unknown>
    >
    expect(Object.keys(properties)).toEqual(["targetId"])
    expect(properties.targetId).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: 200,
    })
    expect(tool.description).toContain("UIAutomator")
    expect(tool.description).toContain("no app allowlist")
    expect(tool.description.toLowerCase()).toContain("password")
    expect(tool.description.toLowerCase()).toContain("editable")
    expect(tool.description.toLowerCase()).toContain("sensitive")
    expect(tool.description).toContain("selected")
    expect(tool.description).toContain("enabled")
  })
})

describe("android_read_screen happy path", () => {
  it("returns the envelope and flattened nodes, filtering password and editable values", async () => {
    const { ctx, execCalls, fetchCalls, captureCalls } = makeCtx()
    const result = await runOk(ctx, { targetId: "living-room-phone" })

    expect(Object.keys(result)).toEqual([
      "targetId",
      "capturedAt",
      "warning",
      "screen",
      "nodes",
      "truncated",
    ])
    expect(result.targetId).toBe("living-room-phone")
    expect(result.capturedAt).toBe(NOW)
    expect(result.warning).toContain("Sensitive")
    expect(result.screen).toEqual({ package: "com.example.app", rotation: 1 })
    expect(result.truncated).toBe(false)

    expect(result.nodes).toEqual([
      {
        className: "android.widget.FrameLayout",
        bounds: { left: 0, top: 0, right: 1080, bottom: 2400 },
        clickable: false,
        checked: false,
        selected: false,
        enabled: true,
      },
      {
        text: "Hello & welcome",
        className: "android.widget.TextView",
        bounds: { left: 10, top: 20, right: 500, bottom: 80 },
        clickable: false,
        checked: false,
        selected: false,
        enabled: true,
      },
      {
        text: "OK",
        className: "android.widget.Button",
        bounds: { left: 10, top: 100, right: 300, bottom: 180 },
        clickable: true,
        checked: false,
        selected: false,
        enabled: true,
      },
      {
        className: "android.widget.EditText",
        bounds: { left: 10, top: 200, right: 800, bottom: 280 },
        clickable: true,
        checked: false,
        selected: false,
        enabled: true,
        password: true,
        editable: true,
      },
      {
        className: "android.widget.EditText",
        bounds: { left: 10, top: 300, right: 800, bottom: 380 },
        clickable: true,
        checked: false,
        selected: false,
        enabled: true,
        editable: true,
      },
      {
        contentDescription: "Profile",
        className: "android.widget.ImageButton",
        bounds: { left: 900, top: 20, right: 1000, bottom: 120 },
        clickable: true,
        checked: false,
        selected: false,
        enabled: false,
      },
      {
        text: "Wi-Fi",
        className: "android.widget.CheckBox",
        bounds: { left: 10, top: 400, right: 400, bottom: 480 },
        clickable: true,
        checked: true,
        selected: true,
        enabled: true,
      },
    ])

    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain("hunter2-secret")
    expect(serialized).not.toContain("typed-search-secret")
    expect(serialized).not.toContain("Password\"")
    // No unrelated or internal device identifiers leak into the result:
    // no adb serial, no configured device id, no host/port, no resource-id.
    expect(serialized).not.toContain(SERIAL)
    expect(serialized).not.toContain("configured-device-id")
    expect(serialized).not.toContain("192.0.2.44")
    expect(serialized).not.toContain("37123")
    expect(serialized).not.toContain("com.example.app:id/title")

    expect(fetchCalls).toEqual([])
    expect(captureCalls).toEqual([])
    expect(execCalls).toHaveLength(3)
  })

  it("runs a fixed adb sequence with a unique controlled temp path and cleanup", async () => {
    const first = makeCtx()
    await runOk(first.ctx, { targetId: "living-room-phone" })
    const second = makeCtx()
    await runOk(second.ctx, { targetId: "living-room-phone" })

    const pathOf = (call: (typeof first.execCalls)[number]) =>
      call.args[call.args.length - 1]!
    const dumpPath = pathOf(first.execCalls[0]!)
    expect(dumpPath).toMatch(
      /^\/data\/local\/tmp\/ofi-android-window-dump-[0-9a-f-]+\.xml$/,
    )
    expect(pathOf(second.execCalls[0]!)).not.toBe(dumpPath)

    for (const harness of [first, second]) {
      expect(harness.execCalls.map((call) => call.command)).toEqual([
        "adb",
        "adb",
        "adb",
      ])
      const [dump, cat, rm] = harness.execCalls
      const path = pathOf(dump!)
      expect(dump!.args).toEqual([
        "-s",
        SERIAL,
        "shell",
        "uiautomator",
        "dump",
        path,
      ])
      expect(cat!.args).toEqual(["-s", SERIAL, "exec-out", "cat", path])
      expect(rm!.args).toEqual(["-s", SERIAL, "shell", "rm", "-f", path])
      // The read back is byte-capped at the gateway executor.
      expect(cat!.options).toMatchObject({ maxBytes: MAX_XML_BYTES + 1 })
      expect(
        (cat!.options as { timeoutMs?: number }).timeoutMs,
      ).toBeGreaterThan(0)
    }
  })

  it("reads the current foreground app with no allowlist configured", async () => {
    // CONFIGURED_DEVICE.allowPackages is [] and the app in the dump is
    // still reported: baseline has no app allowlist, only the warning.
    const { ctx } = makeCtx()
    const result = await runOk(ctx, { targetId: "living-room-phone" })
    expect(result.screen.package).toBe("com.example.app")
    expect(result.nodes[1]!.text).toBe("Hello & welcome")
    expect(result.warning).toContain("current screen")
  })

  it("decodes predefined and numeric entities in a single pass", async () => {
    const xml = wrap(
      `<node text="&quot;A&amp;lt;B&quot; &#65;&#x42; &#x1F600; &apos;c&apos;" class="android.widget.TextView" package="com.example.app" clickable="false" checked="false" bounds="[0,0][9,9]" />`,
    )
    const { ctx } = makeCtx({ exec: defaultExec(xml) })
    const result = await runOk(ctx, { targetId: "living-room-phone" })
    expect(result.nodes[0]!.text).toBe(`"A&lt;B" AB 😀 'c'`)
  })

  it("filters values of explicitly editable nodes and keeps their flags", async () => {
    const clean = wrap(
      `<node text="secret-draft" content-desc="also-secret" class="android.custom.Field" package="com.example.app" editable="true" clickable="true" checked="false" bounds="[1,2][3,4]" />` +
        `<node text="compat-secret" class="androidx.appcompat.widget.AppCompatEditText" package="com.example.app" clickable="true" checked="false" bounds="[5,6][7,8]" />`,
    )
    const { ctx } = makeCtx({ exec: defaultExec(clean) })
    const result = await runOk(ctx, { targetId: "living-room-phone" })
    expect(result.nodes).toEqual([
      {
        className: "android.custom.Field",
        bounds: { left: 1, top: 2, right: 3, bottom: 4 },
        clickable: true,
        checked: false,
        editable: true,
      },
      {
        className: "androidx.appcompat.widget.AppCompatEditText",
        bounds: { left: 5, top: 6, right: 7, bottom: 8 },
        clickable: true,
        checked: false,
        editable: true,
      },
    ])
    expect(JSON.stringify(result)).not.toContain("secret-draft")
    expect(JSON.stringify(result)).not.toContain("also-secret")
    expect(JSON.stringify(result)).not.toContain("compat-secret")
  })

  it("omits empty labels and non-boolean or malformed fields instead of guessing", async () => {
    const xml = wrap(
      `<node text="   " content-desc="" class="not a class" package="not a package" clickable="yes" checked="1" selected="maybe" enabled="yes" bounds="garbage" />` +
        simpleNode(""),
    )
    const { ctx } = makeCtx({ exec: defaultExec(xml) })
    const result = await runOk(ctx, { targetId: "living-room-phone" })
    expect(result.nodes[0]).toEqual({})
    expect(result.nodes[1]).toEqual({
      text: "Label",
      className: "android.widget.TextView",
      bounds: { left: 0, top: 0, right: 100, bottom: 40 },
      clickable: false,
      checked: false,
    })
    // The second node's valid package is still usable app metadata.
    expect(result.screen).toEqual({ package: "com.example.app" })
  })

  it("accepts an empty hierarchy and comments between elements", async () => {
    const xml = wrap(`<!-- nothing on screen -->`)
    const { ctx } = makeCtx({ exec: defaultExec(xml) })
    const result = await runOk(ctx, { targetId: "living-room-phone" })
    expect(result.nodes).toEqual([])
    expect(result.screen).toEqual({})
    expect(result.truncated).toBe(false)
  })

  it("still succeeds when the temp-file cleanup fails or throws", async () => {
    const failing = makeCtx({
      exec: (args, phase) => {
        if (phase === "rm") {
          return { code: 1, stdout: "", stderr: "rm exploded", timedOut: false }
        }
        return defaultExec(SAMPLE_XML)(args, phase)
      },
    })
    const result = await runOk(failing.ctx, { targetId: "living-room-phone" })
    expect(result.nodes).toHaveLength(7)

    const throwing = makeCtx({
      exec: (args, phase) => {
        if (phase === "rm") throw new Error("executor gone")
        return defaultExec(SAMPLE_XML)(args, phase)
      },
    })
    const thrown = await runOk(throwing.ctx, { targetId: "living-room-phone" })
    expect(thrown.targetId).toBe("living-room-phone")
    expect(throwing.execCalls).toHaveLength(3)
  })
})

describe("android_read_screen input and scope", () => {
  it("requires a non-empty string targetId and never invokes adb otherwise", async () => {
    const { ctx, execCalls } = makeCtx()
    const invalidInputs: Array<Record<string, unknown>> = [
      {},
      { targetId: "" },
      { targetId: "   " },
      { targetId: 42 },
      { targetId: null },
      { targetId: ["living-room-phone"] },
      { targetId: { id: "living-room-phone" } },
      { targetId: "x".repeat(201) },
    ]
    for (const input of invalidInputs) {
      const error = await rejectionOf(tool.run(ctx, input))
      expect(error).toBeInstanceOf(ToolInputError)
    }
    expect(execCalls).toEqual([])
  })

  it("fails as unavailable when home targets are not configured", async () => {
    const { ctx, execCalls } = makeCtx({ configured: false })
    const error = await rejectionOf(tool.run(ctx, { targetId: "living-room-phone" }))
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unavailable")
    expect((error as HomeToolError).message).toBe(
      "This home tool is not configured.",
    )
    expect(execCalls).toEqual([])
  })

  it("fails as unavailable for unknown and non-android targets without invoking adb", async () => {
    const { ctx, execCalls } = makeCtx()
    for (const targetId of ["no-such-phone", "kitchen-light"]) {
      const error = await rejectionOf(tool.run(ctx, { targetId }))
      expect(error).toBeInstanceOf(HomeToolError)
      expect((error as HomeToolError).code).toBe("unavailable")
      expect((error as HomeToolError).message).toBe(
        "That target is not available.",
      )
    }
    expect(execCalls).toEqual([])
  })

  it("fails as unavailable when the configured device is missing or unpaired", async () => {
    const missing = makeCtx({ devices: [] })
    const missingError = await rejectionOf(
      tool.run(missing.ctx, { targetId: "living-room-phone" }),
    )
    expect(missingError).toBeInstanceOf(HomeToolError)
    expect((missingError as HomeToolError).code).toBe("unavailable")
    expect((missingError as HomeToolError).message).toBe(
      "That Android target is not paired.",
    )
    expect(missing.execCalls).toEqual([])

    const unpaired = makeCtx({
      devices: [{ ...CONFIGURED_DEVICE, serial: undefined }],
    })
    const unpairedError = await rejectionOf(
      tool.run(unpaired.ctx, { targetId: "living-room-phone" }),
    )
    expect((unpairedError as HomeToolError).message).toBe(
      "That Android target is not paired.",
    )
    expect(unpaired.execCalls).toEqual([])
    // The failure must not echo any configured identifier back.
    expect((unpairedError as Error).message).not.toContain(SERIAL)
  })

  it("does not accept a device record matched only by serial text", async () => {
    const { ctx, execCalls } = makeCtx({
      devices: [],
      adbDevice: () => ({ ...CONFIGURED_DEVICE, id: "some-other-device" }),
    })
    const error = await rejectionOf(tool.run(ctx, { targetId: "living-room-phone" }))
    expect((error as HomeToolError).code).toBe("unavailable")
    expect(execCalls).toEqual([])
  })

  it("rejects a configured serial shaped like an adb option or containing whitespace", async () => {
    for (const serial of ["-s-other", "serial with spaces", "serial\ninject"]) {
      const { ctx, execCalls } = makeCtx({
        devices: [{ ...CONFIGURED_DEVICE, serial }],
      })
      const error = await rejectionOf(
        tool.run(ctx, { targetId: "living-room-phone" }),
      )
      expect(error).toBeInstanceOf(HomeToolError)
      expect((error as HomeToolError).code).toBe("unavailable")
      expect(execCalls).toEqual([])
    }
  })

  it("ignores caller-supplied device, serial and ADB-style fields", async () => {
    const { ctx, execCalls } = makeCtx()
    const result = await runOk(ctx, {
      targetId: "living-room-phone",
      device: "caller-device",
      serial: "caller-supplied-serial",
      deviceId: "caller-device-id",
      args: ["shell", "rm", "-rf", "/data"],
      adbArgs: ["-s", "caller-supplied-serial", "shell", "id"],
      command: "shell id",
      shell: "id",
      package: "com.evil.app",
    })
    expect(result.targetId).toBe("living-room-phone")
    expect(result.screen.package).toBe("com.example.app")
    for (const call of execCalls) {
      expect(call.args[0]).toBe("-s")
      expect(call.args[1]).toBe(SERIAL)
      expect(call.args).not.toContain("caller-supplied-serial")
      expect(call.args).not.toContain("id")
    }
    expect(JSON.stringify(result)).not.toContain("caller-supplied-serial")
  })

  it("does not treat ADB-flavoured target ids as commands", async () => {
    const { ctx, execCalls } = makeCtx()
    const error = await rejectionOf(
      tool.run(ctx, { targetId: "living-room-phone -s other shell id" }),
    )
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unavailable")
    expect(execCalls).toEqual([])
  })
})

describe("android_read_screen adb failures", () => {
  it("maps dump timeout, missing adb and device failure, and still cleans up", async () => {
    const cases: Array<{
      result: ExecResult
      code: string
    }> = [
      {
        result: { code: 124, stdout: "", stderr: "", timedOut: true },
        code: "timeout",
      },
      {
        result: { code: 127, stdout: "", stderr: "spawn adb ENOENT", timedOut: false },
        code: "unavailable",
      },
      {
        result: { code: 1, stdout: "", stderr: "device offline", timedOut: false },
        code: "offline",
      },
    ]
    for (const { result: dumpResult, code } of cases) {
      const { ctx, execCalls } = makeCtx({
        exec: (_args, phase) =>
          phase === "dump" ? dumpResult : defaultExec(SAMPLE_XML)(_args, phase),
      })
      const error = await rejectionOf(
        tool.run(ctx, { targetId: "living-room-phone" }),
      )
      expect(error).toBeInstanceOf(HomeToolError)
      expect((error as HomeToolError).code).toBe(code)
      // No cat was attempted, but the unique temp path was still removed.
      expect(execCalls.map((call) => phaseOf(call.args))).toEqual(["dump", "rm"])
    }
  })

  it("maps read-back failures and still cleans up", async () => {
    const { ctx, execCalls } = makeCtx({
      exec: (args, phase) =>
        phase === "cat"
          ? { code: 1, stdout: "", stderr: "cat failed", timedOut: false }
          : defaultExec(SAMPLE_XML)(args, phase),
    })
    const error = await rejectionOf(
      tool.run(ctx, { targetId: "living-room-phone" }),
    )
    expect((error as HomeToolError).code).toBe("offline")
    expect(execCalls.map((call) => phaseOf(call.args))).toEqual([
      "dump",
      "cat",
      "rm",
    ])
  })

  it("rejects a dump above the byte cap as too_large and still cleans up", async () => {
    const oversized = "x".repeat(MAX_XML_BYTES + 1)
    const { ctx, execCalls } = makeCtx({ exec: defaultExec(oversized) })
    const error = await rejectionOf(
      tool.run(ctx, { targetId: "living-room-phone" }),
    )
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("too_large")
    expect(execCalls.map((call) => phaseOf(call.args))).toEqual([
      "dump",
      "cat",
      "rm",
    ])
  })
})

describe("android_read_screen hostile dump handling", () => {
  const expectMalformed = async (xml: string) => {
    const { ctx, execCalls } = makeCtx({ exec: defaultExec(xml) })
    const error = await rejectionOf(tool.run(ctx, { targetId: "living-room-phone" }))
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unavailable")
    expect((error as HomeToolError).message).toBe(
      "The device returned a screen dump that could not be read.",
    )
    expect(execCalls.map((call) => phaseOf(call.args))).toEqual([
      "dump",
      "cat",
      "rm",
    ])
    return error as Error
  }

  it("rejects DOCTYPE and entity declarations without expanding them", async () => {
    const xxe = `<?xml version="1.0"?>\n<!DOCTYPE hierarchy [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>\n<hierarchy><node text="&xxe;" class="android.widget.TextView" bounds="[0,0][1,1]" /></hierarchy>`
    const error = await expectMalformed(xxe)
    expect(error.message).not.toContain("/etc/passwd")

    const laughs = `<?xml version="1.0"?>\n<!DOCTYPE lolz [<!ENTITY lol "lollollollollollollollollol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;"><!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">]>\n<hierarchy><node text="&lol3;" bounds="[0,0][1,1]" /></hierarchy>`
    await expectMalformed(laughs)

    const bareDoctype = `<!DOCTYPE hierarchy>\n<hierarchy />`
    await expectMalformed(bareDoctype)
  })

  it("rejects unknown, bare and out-of-range entities", async () => {
    await expectMalformed(wrap(simpleNode("", "&nbsp;")))
    await expectMalformed(wrap(simpleNode("", "fish & chips")))
    await expectMalformed(wrap(simpleNode("", "&#xD800;")))
    await expectMalformed(wrap(simpleNode("", "&#0;")))
    await expectMalformed(wrap(simpleNode("", "&#x110000;")))
  })

  it("rejects structurally broken XML", async () => {
    // Mismatched closing tag.
    await expectMalformed(`<hierarchy><node text="x"></hierarchy>`)
    // Unclosed root.
    await expectMalformed(`<hierarchy><node text="x" />`)
    // Two roots.
    await expectMalformed(`<hierarchy /><hierarchy />`)
    // Non-whitespace outside the root.
    await expectMalformed(`junk<hierarchy />`)
    // Duplicate attribute.
    await expectMalformed(
      wrap(`<node text="a" text="b" bounds="[0,0][1,1]" />`),
    )
    // Raw '<' inside an attribute value.
    await expectMalformed(wrap(`<node text="a < b" bounds="[0,0][1,1]" />`))
    // Unquoted attribute value.
    await expectMalformed(wrap(`<node text=abc bounds="[0,0][1,1]" />`))
    // Empty and non-XML payloads.
    await expectMalformed(``)
    await expectMalformed(`not xml at all`)
    // A processing instruction other than the XML declaration.
    await expectMalformed(`<?php echo 1 ?><hierarchy />`)
  })

  it("rejects dumps nested or populated beyond the parser bounds", async () => {
    const deep = `<hierarchy>${"<node>".repeat(200)}${"</node>".repeat(200)}</hierarchy>`
    const deepError = await rejectionOf(
      tool.run(makeCtx({ exec: defaultExec(deep) }).ctx, {
        targetId: "living-room-phone",
      }),
    )
    expect(deepError).toBeInstanceOf(HomeToolError)
    expect((deepError as HomeToolError).code).toBe("unavailable")

    const many = wrap(simpleNode("").repeat(2_001))
    const manyError = await rejectionOf(
      tool.run(makeCtx({ exec: defaultExec(many) }).ctx, {
        targetId: "living-room-phone",
      }),
    )
    expect(manyError).toBeInstanceOf(HomeToolError)
    expect((manyError as HomeToolError).code).toBe("too_large")
  })

  it("truncates the public node list at the output bound and says so", async () => {
    const xml = wrap(
      Array.from({ length: 501 }, (_, i) => simpleNode("", `Node ${i}`)).join(""),
    )
    const { ctx } = makeCtx({ exec: defaultExec(xml) })
    const result = await runOk(ctx, { targetId: "living-room-phone" })
    expect(result.nodes).toHaveLength(500)
    expect(result.truncated).toBe(true)
    expect(result.nodes[0]!.text).toBe("Node 0")
    expect(result.nodes[499]!.text).toBe("Node 499")
  })

  it("keeps the serialized result comfortably under the gateway limit with heavily labelled nodes", async () => {
    // 500 nodes apiece carrying a 500-character text and a 500-character
    // content description. The XML itself fits the 1 MiB dump cap, but
    // serializing all 500 nodes would blow well past the gateway's
    // 256 KiB result limit, so a prefix must be returned instead.
    const label = "a".repeat(500)
    const node = `<node text="${label}" content-desc="${label}" class="android.widget.TextView" package="com.example.app" clickable="false" checked="false" selected="false" enabled="true" bounds="[0,0][100,40]" />`
    const xml = wrap(node.repeat(500))
    expect(Buffer.byteLength(xml, "utf8")).toBeLessThanOrEqual(1024 * 1024)
    const { ctx } = makeCtx({ exec: defaultExec(xml) })
    const result = await runOk(ctx, { targetId: "living-room-phone" })
    expect(result.truncated).toBe(true)
    expect(result.nodes.length).toBeGreaterThan(0)
    expect(result.nodes.length).toBeLessThan(500)
    // The retained nodes are the document-order prefix, labels intact.
    expect(result.nodes[0]).toEqual({
      text: label,
      contentDescription: label,
      className: "android.widget.TextView",
      bounds: { left: 0, top: 0, right: 100, bottom: 40 },
      clickable: false,
      checked: false,
      selected: false,
      enabled: true,
    })
    const serializedBytes = Buffer.byteLength(JSON.stringify(result), "utf8")
    expect(serializedBytes).toBeLessThan(GATEWAY_MAX_RESULT_BYTES)
    expect(serializedBytes).toBeLessThanOrEqual(
      Math.floor(GATEWAY_MAX_RESULT_BYTES * 0.75),
    )
  })

  it("caps very long labels in the public result", async () => {
    const xml = wrap(simpleNode("", "y".repeat(2_000)))
    const { ctx } = makeCtx({ exec: defaultExec(xml) })
    const result = await runOk(ctx, { targetId: "living-room-phone" })
    expect(result.nodes[0]!.text).toHaveLength(500)
  })
})
