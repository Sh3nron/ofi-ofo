import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ToolContext } from "../types.ts"
import type { HomeTarget } from "./contract.ts"
import { HomeToolError } from "./contract.ts"
import { ToolInputError } from "../tools/validate.ts"
import {
  DESKTOP_ACTIONS,
  DESKTOP_KEYS,
  DESKTOP_TEXT_MAX_LENGTH,
  tool,
} from "./desktop-assist.ts"

const WINDOW_ID = "0x03e00007"
const DECIMAL_ID = Number.parseInt(WINDOW_ID, 16)
const PID = 424_242

type DesktopTarget = Extract<HomeTarget, { kind: "desktop" }>

function desktopTarget(overrides: Partial<DesktopTarget> = {}): DesktopTarget {
  return {
    id: "main-window",
    name: "Main window",
    room: "Office",
    kind: "desktop",
    windowId: WINDOW_ID,
    ...overrides,
  }
}

interface ExecCall {
  command: string
  args: string[]
}

const PNG_MAGIC = Buffer.from("89504e470d0a1a0a", "hex")
const PNG_BYTES = Buffer.concat([PNG_MAGIC, Buffer.alloc(64, 7)])

interface Harness {
  ctx: ToolContext
  calls: ExecCall[]
  bytesCalls: ExecCall[]
}

interface HarnessOptions {
  targets?: HomeTarget[]
  home?: boolean
  title?: string
  /** Fail the Nth (1-based) getwindowname call with this exit code. */
  nameFailOnCall?: number
  /** Raw geometry stdout override. */
  geometryStdout?: string
  width?: number
  height?: number
  /** Pids returned by successive getwindowpid calls; the last one repeats. */
  pidSequence?: Array<number | null>
  mapped?: boolean
  keyCode?: number
  keyTimedOut?: boolean
  typeCode?: number
  /** Subcommand that answers 127, simulating a missing xdotool. */
  missingSubcommand?: string
  /** Bytes returned by the fake binary exec used for the screenshot. */
  screenshotBytes?: Uint8Array
  screenshotCode?: number
  screenshotTimedOut?: boolean
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const calls: ExecCall[] = []
  const bytesCalls: ExecCall[] = []
  const counts = new Map<string, number>()
  const nextCount = (subcommand: string): number => {
    const value = (counts.get(subcommand) ?? 0) + 1
    counts.set(subcommand, value)
    return value
  }
  const pidSequence = options.pidSequence ?? [PID]

  const exec = async (command: string, args: string[]) => {
    calls.push({ command, args: [...args] })
    const subcommand = args[0] ?? ""
    const nth = nextCount(subcommand)
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "", timedOut: false })
    if (command !== "xdotool") {
      return { code: 127, stdout: "", stderr: `unexpected binary ${command}`, timedOut: false }
    }
    if (options.missingSubcommand === subcommand) {
      return {
        code: 127,
        stdout: "",
        stderr: "spawn xdotool ENOENT at /secret/path/xdotool",
        timedOut: false,
      }
    }
    switch (subcommand) {
      case "getwindowname": {
        if (options.nameFailOnCall === nth) {
          return { code: 1, stdout: "", stderr: "window gone", timedOut: false }
        }
        return ok(`${options.title ?? "Settings"}\n`)
      }
      case "getwindowgeometry": {
        if (options.geometryStdout !== undefined) return ok(options.geometryStdout)
        return ok(
          [
            `WINDOW=${DECIMAL_ID}`,
            "X=10",
            "Y=20",
            `WIDTH=${options.width ?? 800}`,
            `HEIGHT=${options.height ?? 600}`,
            "SCREEN=0",
            "",
          ].join("\n"),
        )
      }
      case "getwindowpid": {
        const pid = pidSequence[Math.min(nth - 1, pidSequence.length - 1)]
        if (pid === null || pid === undefined) {
          return { code: 1, stdout: "", stderr: "window has no pid", timedOut: false }
        }
        return ok(`${pid}\n`)
      }
      case "search": {
        const mapped = options.mapped ?? true
        return mapped
          ? ok(`${DECIMAL_ID + 5}\n${DECIMAL_ID}\n`)
          : { code: 1, stdout: "", stderr: "", timedOut: false }
      }
      case "key": {
        return {
          code: options.keyCode ?? 0,
          stdout: "",
          stderr: "key failed",
          timedOut: options.keyTimedOut ?? false,
        }
      }
      case "type": {
        return { code: options.typeCode ?? 0, stdout: "", stderr: "", timedOut: false }
      }
      default:
        return { code: 1, stdout: "", stderr: `unknown ${subcommand}`, timedOut: false }
    }
  }

  const ctx = {
    devices: {
      adbDevices: () => [],
      adbDevice: () => null,
      homeAssistant: () => null,
      status: () => [],
    },
    ...(options.home === false
      ? {}
      : {
          home: {
            targets: options.targets ?? [desktopTarget()],
            ha: {
              state: async () => {
                throw new Error("desktop_assist must not read Home Assistant state")
              },
              service: async () => {
                throw new Error("desktop_assist must not call Home Assistant services")
              },
              snapshot: async () => new Uint8Array(),
            },
            captureAndroid: async () => new Uint8Array(),
            events: () => ({ events: [], connected: true, gapSince: null }),
          },
        }),
    exec,
    execBytes: async (command: string, args: string[]) => {
      bytesCalls.push({ command, args: [...args] })
      const code = options.screenshotCode ?? 0
      return {
        code,
        stdout: Buffer.from(options.screenshotBytes ?? PNG_BYTES),
        stderr:
          code === 127
            ? "spawn import ENOENT at /secret/path/import"
            : code !== 0
              ? `import failed for ${WINDOW_ID}`
              : "",
        timedOut: options.screenshotTimedOut ?? false,
      }
    },
    fetch: async () => {
      throw new Error("desktop_assist must not fetch")
    },
    now: () => Date.parse("2026-12-05T12:00:00.000Z"),
  }

  return { ctx: ctx as unknown as ToolContext, calls, bytesCalls }
}

async function runError(ctx: ToolContext, input: Record<string, unknown>) {
  try {
    await tool.run(ctx, input)
  } catch (error) {
    return error
  }
  throw new Error("desktop_assist unexpectedly succeeded")
}

function subcommands(calls: ExecCall[]): string[] {
  return calls.map((call) => call.args[0])
}

function keyAndTypeCalls(calls: ExecCall[]): ExecCall[] {
  return calls.filter((call) => call.args[0] === "key" || call.args[0] === "type")
}

beforeEach(() => {
  vi.stubEnv("DISPLAY", ":99")
  vi.stubEnv("WAYLAND_DISPLAY", "")
  vi.stubEnv("XDG_SESSION_TYPE", "x11")
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("desktop_assist registration", () => {
  it("registers as a write tool scoped to desktop targets", () => {
    expect(tool.name).toBe("desktop_assist")
    expect(tool.effect).toBe("write")
    expect(tool.tags).toEqual(["desktop"])

    const schema = tool.inputSchema as {
      type?: unknown
      required?: string[]
      additionalProperties?: unknown
      properties: Record<string, { enum?: unknown; maxLength?: unknown }>
    }
    expect(schema.type).toBe("object")
    expect(schema.required).toEqual(["targetId", "action"])
    expect(schema.additionalProperties).toBe(false)
    expect(schema.properties.action?.enum).toEqual([...DESKTOP_ACTIONS])
    expect(schema.properties.key?.enum).toEqual([...DESKTOP_KEYS])
    expect(schema.properties.text?.maxLength).toBe(DESKTOP_TEXT_MAX_LENGTH)
    expect(Object.keys(schema.properties).sort()).toEqual([
      "action",
      "key",
      "targetId",
      "text",
    ])
  })
})

describe("desktop_assist inspect", () => {
  it("inspects title/geometry/mapped state via xdotool without sending input", async () => {
    const harness = makeHarness()
    const result = (await tool.run(harness.ctx, {
      targetId: "main-window",
      action: "inspect",
    })) as Record<string, unknown>

    expect(result).toMatchObject({
      status: "inspected",
      targetId: "main-window",
      action: "inspect",
      window: {
        title: "Settings",
        geometry: { x: 10, y: 20, width: 800, height: 600, screen: 0 },
        mapped: true,
        ownerProcessKnown: true,
      },
    })
    expect(harness.calls).toEqual([
      { command: "xdotool", args: ["getwindowname", WINDOW_ID] },
      { command: "xdotool", args: ["getwindowgeometry", "--shell", WINDOW_ID] },
      { command: "xdotool", args: ["getwindowpid", WINDOW_ID] },
      { command: "xdotool", args: ["search", "--onlyvisible", "--pid", String(PID)] },
    ])
    // The internal window id and pid stay on the gateway.
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain(WINDOW_ID)
    expect(serialized).not.toContain(String(PID))
  })

  it("reports an existing but unmapped window instead of inventing a mapped state", async () => {
    const harness = makeHarness({ mapped: false })
    const result = (await tool.run(harness.ctx, {
      targetId: "main-window",
      action: "inspect",
    })) as { window: { mapped: boolean | null } }
    expect(result.window.mapped).toBe(false)
    expect(keyAndTypeCalls(harness.calls)).toEqual([])
  })

  it("sanitizes and bounds a hostile window title", async () => {
    const harness = makeHarness({
      title: `Evil\nTitle\u0000${"x".repeat(500)}`,
    })
    const result = (await tool.run(harness.ctx, {
      targetId: "main-window",
      action: "inspect",
    })) as { window: { title: string } }
    expect(result.window.title).not.toContain("\n")
    expect(result.window.title).not.toContain("\u0000")
    expect(Array.from(result.window.title).length).toBeLessThanOrEqual(200)
  })

  it("fails as unavailable when the configured window no longer exists", async () => {
    const harness = makeHarness({ nameFailOnCall: 1 })
    const error = await runError(harness.ctx, {
      targetId: "main-window",
      action: "inspect",
    })
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unavailable")
    expect(subcommands(harness.calls)).toEqual(["getwindowname"])
  })

  it("refuses to confirm a window whose geometry answers for a different id", async () => {
    const harness = makeHarness({
      geometryStdout: [
        `WINDOW=${DECIMAL_ID + 1}`,
        "X=10",
        "Y=20",
        "WIDTH=800",
        "HEIGHT=600",
        "SCREEN=0",
        "",
      ].join("\n"),
    })
    const error = await runError(harness.ctx, {
      targetId: "main-window",
      action: "inspect",
    })
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unavailable")
    expect(keyAndTypeCalls(harness.calls)).toEqual([])
  })

  it("rejects malformed geometry output", async () => {
    const harness = makeHarness({ geometryStdout: "not geometry at all\n" })
    const error = await runError(harness.ctx, {
      targetId: "main-window",
      action: "press_key",
      key: "down",
    })
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unavailable")
    expect(keyAndTypeCalls(harness.calls)).toEqual([])
  })

  it("still inspects when the window publishes no owning pid", async () => {
    const harness = makeHarness({ pidSequence: [null] })
    const result = (await tool.run(harness.ctx, {
      targetId: "main-window",
      action: "inspect",
    })) as { window: { mapped: boolean; ownerProcessKnown: boolean } }
    expect(result.window.ownerProcessKnown).toBe(false)
    // Without a pid the viewability probe falls back to a pattern search.
    expect(harness.calls.at(-1)).toEqual({
      command: "xdotool",
      args: ["search", "--onlyvisible", "."],
    })
    expect(result.window.mapped).toBe(true)
  })
})

describe("desktop_assist keyboard submission", () => {
  it("presses one allowlisted key only on the configured window and reports submitted honestly", async () => {
    const harness = makeHarness()
    const result = (await tool.run(harness.ctx, {
      targetId: "main-window",
      action: "press_key",
      key: "down",
    })) as Record<string, unknown>

    expect(result).toMatchObject({
      status: "submitted",
      submitted: true,
      performedConfirmed: false,
      targetId: "main-window",
      action: "press_key",
      key: "down",
      postCheck: "inspected",
    })
    expect(keyAndTypeCalls(harness.calls)).toEqual([
      { command: "xdotool", args: ["key", "--window", WINDOW_ID, "Down"] },
    ])
    // Preflight inspect, one dispatch, post-dispatch inspect.
    expect(subcommands(harness.calls)).toEqual([
      "getwindowname",
      "getwindowgeometry",
      "getwindowpid",
      "search",
      "key",
      "getwindowname",
      "getwindowgeometry",
      "getwindowpid",
      "search",
    ])
    expect(JSON.stringify(result)).not.toContain(WINDOW_ID)
  })

  it("maps shift_tab to the ISO_Left_Tab keysym internally", async () => {
    const harness = makeHarness()
    await tool.run(harness.ctx, {
      targetId: "main-window",
      action: "press_key",
      key: "shift_tab",
    })
    expect(keyAndTypeCalls(harness.calls)).toEqual([
      { command: "xdotool", args: ["key", "--window", WINDOW_ID, "ISO_Left_Tab"] },
    ])
  })

  it("types text after a -- separator so option-like text stays literal, and never echoes it", async () => {
    const harness = makeHarness()
    const text = "--window 12345 --file /etc/passwd"
    const result = (await tool.run(harness.ctx, {
      targetId: "main-window",
      action: "type_text",
      text,
    })) as Record<string, unknown>

    expect(result).toMatchObject({
      status: "submitted",
      submitted: true,
      performedConfirmed: false,
      action: "type_text",
      textLength: Array.from(text).length,
    })
    expect(keyAndTypeCalls(harness.calls)).toEqual([
      { command: "xdotool", args: ["type", "--window", WINDOW_ID, "--", text] },
    ])
    expect(JSON.stringify(result)).not.toContain(text)
    expect(JSON.stringify(result)).not.toContain("/etc/passwd")
  })

  it("never sends input to an unmapped or zero-sized window", async () => {
    for (const options of [{ mapped: false }, { width: 0 }, { width: 800, height: 0 }]) {
      const harness = makeHarness(options)
      const error = await runError(harness.ctx, {
        targetId: "main-window",
        action: "press_key",
        key: "tab",
      })
      expect(error).toBeInstanceOf(HomeToolError)
      expect((error as HomeToolError).code).toBe("unavailable")
      expect(keyAndTypeCalls(harness.calls)).toEqual([])
    }
  })

  it("confirms identity when the pid and its /proc start time are unchanged", async () => {
    // Use this test process's own pid so the real /proc/<pid>/stat start
    // time is readable before and after dispatch.
    const harness = makeHarness({ pidSequence: [process.pid] })
    const result = (await tool.run(harness.ctx, {
      targetId: "main-window",
      action: "press_key",
      key: "home",
    })) as Record<string, unknown>
    expect(result).toMatchObject({
      status: "submitted",
      identityConsistent: true,
    })
  })

  it("reports identityConsistent=false when the owning process changes during the call", async () => {
    const harness = makeHarness({ pidSequence: [PID, PID + 1] })
    const result = (await tool.run(harness.ctx, {
      targetId: "main-window",
      action: "type_text",
      text: "hello",
    })) as Record<string, unknown>
    expect(result).toMatchObject({
      status: "submitted",
      performedConfirmed: false,
      identityConsistent: false,
    })
  })

  it("still reports submission when the post-check finds the window gone", async () => {
    const harness = makeHarness({ nameFailOnCall: 2 })
    const result = (await tool.run(harness.ctx, {
      targetId: "main-window",
      action: "press_key",
      key: "escape",
    })) as Record<string, unknown>
    expect(result).toMatchObject({
      status: "submitted",
      submitted: true,
      performedConfirmed: false,
      identityConsistent: null,
      postCheck: "unavailable",
      window: null,
    })
    expect(keyAndTypeCalls(harness.calls)).toHaveLength(1)
  })

  it("surfaces a rejected dispatch once and does not retry or post-check", async () => {
    const harness = makeHarness({ keyCode: 1 })
    const error = await runError(harness.ctx, {
      targetId: "main-window",
      action: "press_key",
      key: "up",
    })
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unavailable")
    expect((error as Error).message).toContain("may have been partially entered")
    expect(keyAndTypeCalls(harness.calls)).toHaveLength(1)
    expect(subcommands(harness.calls).filter((name) => name === "getwindowname")).toHaveLength(1)
  })

  it("reports a dispatch timeout as ambiguous rather than not submitted", async () => {
    const harness = makeHarness({ keyTimedOut: true })
    const error = await runError(harness.ctx, {
      targetId: "main-window",
      action: "press_key",
      key: "up",
    })
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("timeout")
    expect((error as Error).message).toContain("may have been submitted")
    expect(keyAndTypeCalls(harness.calls)).toHaveLength(1)
  })

  it("only ever runs xdotool", async () => {
    const harness = makeHarness()
    await tool.run(harness.ctx, {
      targetId: "main-window",
      action: "type_text",
      text: "hello",
    })
    expect(harness.calls.length).toBeGreaterThan(0)
    expect(new Set(harness.calls.map((call) => call.command))).toEqual(new Set(["xdotool"]))
  })
})

describe("desktop_assist screenshot", () => {
  it("captures only the configured window with fixed import arguments and post-checks identity", async () => {
    const harness = makeHarness()
    const result = (await tool.run(harness.ctx, {
      targetId: "main-window",
      action: "screenshot",
    })) as {
      status: string
      targetId: string
      action: string
      image: { mimeType: string; data: string; capturedAt: number }
      identityConsistent: boolean | null
      postCheck: string
      window: { title: string } | null
    }

    expect(result).toMatchObject({
      status: "captured",
      targetId: "main-window",
      action: "screenshot",
      identityConsistent: null,
      postCheck: "inspected",
    })
    expect(result.image.mimeType).toBe("image/png")
    expect(Buffer.from(result.image.data, "base64").equals(PNG_BYTES)).toBe(true)
    expect(result.image.capturedAt).toBe(Date.parse("2026-12-05T12:00:00.000Z"))
    // Exactly one fixed capture of the configured window: no root, screen,
    // crop, resize, or interactive selection arguments are possible.
    expect(harness.bytesCalls).toEqual([
      { command: "import", args: ["-silent", "-window", WINDOW_ID, "png:-"] },
    ])
    // xdotool preflight + post-check only; the screenshot never goes
    // through the UTF-8 text exec and never sends keyboard input.
    expect(subcommands(harness.calls)).toEqual([
      "getwindowname",
      "getwindowgeometry",
      "getwindowpid",
      "search",
      "getwindowname",
      "getwindowgeometry",
      "getwindowpid",
      "search",
    ])
    expect(keyAndTypeCalls(harness.calls)).toEqual([])
    expect(JSON.stringify(result.window)).not.toContain(WINDOW_ID)
  })

  it("confirms screenshot identity when pid and process start time are unchanged", async () => {
    const harness = makeHarness({ pidSequence: [process.pid] })
    const result = (await tool.run(harness.ctx, {
      targetId: "main-window",
      action: "screenshot",
    })) as { identityConsistent: boolean | null }
    expect(result.identityConsistent).toBe(true)
  })

  it("discards the image when the owning process changes during capture", async () => {
    const harness = makeHarness({ pidSequence: [PID, PID + 1] })
    const error = await runError(harness.ctx, {
      targetId: "main-window",
      action: "screenshot",
    })
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unavailable")
    expect((error as Error).message).toContain("identity changed")
    expect((error as Error).message).toContain("discarded")
    expect(harness.bytesCalls).toHaveLength(1)
  })

  it("returns the captured image with postCheck unavailable when the window closes right after", async () => {
    const harness = makeHarness({ nameFailOnCall: 2 })
    const result = (await tool.run(harness.ctx, {
      targetId: "main-window",
      action: "screenshot",
    })) as { status: string; postCheck: string; window: unknown; identityConsistent: unknown }
    expect(result).toMatchObject({
      status: "captured",
      postCheck: "unavailable",
      identityConsistent: null,
      window: null,
    })
  })

  it.each([{ mapped: false }, { width: 0 }])(
    "never captures an unmapped or zero-sized window (%s)",
    async (options) => {
      const harness = makeHarness(options)
      const error = await runError(harness.ctx, {
        targetId: "main-window",
        action: "screenshot",
      })
      expect(error).toBeInstanceOf(HomeToolError)
      expect((error as HomeToolError).code).toBe("unavailable")
      expect((error as Error).message).toContain("no screenshot was captured")
      expect(harness.bytesCalls).toEqual([])
    },
  )

  it("reports a missing ImageMagick import without echoing the spawn error", async () => {
    const harness = makeHarness({ screenshotCode: 127 })
    const error = await runError(harness.ctx, {
      targetId: "main-window",
      action: "screenshot",
    })
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unavailable")
    expect((error as Error).message).toContain("ImageMagick import is not installed")
    expect((error as Error).message).not.toContain("/secret/path")
    expect(harness.bytesCalls).toHaveLength(1)
  })

  it("surfaces a failed import generically, without the window id from its stderr", async () => {
    const harness = makeHarness({ screenshotCode: 1 })
    const error = await runError(harness.ctx, {
      targetId: "main-window",
      action: "screenshot",
    })
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unavailable")
    expect((error as Error).message).toContain("could not be captured")
    expect((error as Error).message).not.toContain(WINDOW_ID)
  })

  it("reports a capture timeout and returns no image", async () => {
    const harness = makeHarness({ screenshotTimedOut: true })
    const error = await runError(harness.ctx, {
      targetId: "main-window",
      action: "screenshot",
    })
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("timeout")
    expect(harness.bytesCalls).toHaveLength(1)
  })

  it("rejects non-PNG capture output instead of returning it as an image", async () => {
    const harness = makeHarness({
      screenshotBytes: Buffer.from("this is not an image at all"),
    })
    const error = await runError(harness.ctx, {
      targetId: "main-window",
      action: "screenshot",
    })
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unavailable")
    expect((error as Error).message).toContain("did not return a PNG image")
  })

  it("rejects a PNG above the 160 KiB image limit as too_large, with no fallback capture", async () => {
    const oversized = Buffer.concat([
      PNG_MAGIC,
      Buffer.alloc(160 * 1024 + 1 - PNG_MAGIC.length, 9),
    ])
    const harness = makeHarness({ screenshotBytes: oversized })
    const error = await runError(harness.ctx, {
      targetId: "main-window",
      action: "screenshot",
    })
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("too_large")
    expect((error as Error).message).toContain("whole-desktop fallback was attempted")
    expect(harness.bytesCalls).toHaveLength(1)
  })

  it("rejects key/text/extra capture arguments before any exec", async () => {
    for (const input of [
      { targetId: "main-window", action: "screenshot", key: "down" },
      { targetId: "main-window", action: "screenshot", text: "hi" },
      { targetId: "main-window", action: "screenshot", window: "root" },
      { targetId: "main-window", action: "screenshot", fullDesktop: true },
    ]) {
      const harness = makeHarness()
      const error = await runError(harness.ctx, input)
      expect(error).toBeInstanceOf(ToolInputError)
      expect(harness.calls).toEqual([])
      expect(harness.bytesCalls).toEqual([])
    }
  })

  it("does not capture on keyboard actions", async () => {
    const harness = makeHarness()
    await tool.run(harness.ctx, {
      targetId: "main-window",
      action: "press_key",
      key: "down",
    })
    expect(harness.bytesCalls).toEqual([])
  })
})

describe("desktop_assist input validation", () => {
  const invalidInputs: Array<{ label: string; input: Record<string, unknown> }> = [
    { label: "missing targetId", input: { action: "inspect" } },
    { label: "missing action", input: { targetId: "main-window" } },
    { label: "unknown action", input: { targetId: "main-window", action: "click_window" } },
    {
      label: "coordinates",
      input: { targetId: "main-window", action: "click", x: 1, y: 2 },
    },
    {
      label: "caller-supplied windowId",
      input: {
        targetId: "main-window",
        action: "press_key",
        key: "down",
        windowId: WINDOW_ID,
      },
    },
    {
      label: "focus fallback",
      input: { targetId: "main-window", action: "press_key", key: "down", focus: true },
    },
    {
      label: "arbitrary command",
      input: { targetId: "main-window", action: "press_key", key: "down", command: "id" },
    },
    {
      label: "key on inspect",
      input: { targetId: "main-window", action: "inspect", key: "down" },
    },
    {
      label: "text on inspect",
      input: { targetId: "main-window", action: "inspect", text: "hi" },
    },
    { label: "missing key", input: { targetId: "main-window", action: "press_key" } },
    {
      label: "text on press_key",
      input: { targetId: "main-window", action: "press_key", key: "down", text: "hi" },
    },
    {
      label: "key on type_text",
      input: { targetId: "main-window", action: "type_text", text: "hi", key: "down" },
    },
    { label: "missing text", input: { targetId: "main-window", action: "type_text" } },
    {
      label: "blank text",
      input: { targetId: "main-window", action: "type_text", text: "   " },
    },
  ]
  it.each(invalidInputs)("rejects $label before any xdotool call", async ({ input }) => {
    const harness = makeHarness()
    const error = await runError(harness.ctx, input)
    expect(error).toBeInstanceOf(ToolInputError)
    expect(harness.calls).toEqual([])
  })

  it.each([
    "Return",
    "enter",
    "BackSpace",
    "Delete",
    "F1",
    "a",
    "ctrl+c",
    "alt+Tab",
    "Tab+Down",
    "super",
    "--window",
    "",
  ])("rejects non-allowlisted key %j before any xdotool call", async (key) => {
    const harness = makeHarness()
    const error = await runError(harness.ctx, {
      targetId: "main-window",
      action: "press_key",
      key,
    })
    expect(error).toBeInstanceOf(ToolInputError)
    expect(harness.calls).toEqual([])
  })

  const invalidTexts: Array<{ label: string; text: unknown }> = [
    { label: "overlong", text: "x".repeat(DESKTOP_TEXT_MAX_LENGTH + 1) },
    { label: "newline", text: "line one\nline two" },
    { label: "carriage return", text: "carriage\rreturn" },
    { label: "tab control", text: "tab\tcharacter" },
    { label: "control character", text: "bell\u0007" },
    { label: "non-string", text: 42 },
  ]
  it.each(invalidTexts)("rejects type_text $label before any xdotool call", async ({ text }) => {
    const harness = makeHarness()
    const error = await runError(harness.ctx, {
      targetId: "main-window",
      action: "type_text",
      text,
    })
    expect(error).toBeInstanceOf(ToolInputError)
    expect(harness.calls).toEqual([])
  })
})

describe("desktop_assist target and session gating", () => {
  it("is unavailable without a home context and never execs", async () => {
    const harness = makeHarness({ home: false })
    const error = await runError(harness.ctx, {
      targetId: "main-window",
      action: "inspect",
    })
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unavailable")
    expect(harness.calls).toEqual([])
  })

  it("does not act on a target of the wrong kind or an unknown target", async () => {
    const harness = makeHarness({
      targets: [
        {
          id: "living-room",
          name: "Living room",
          room: "Living room",
          kind: "entity",
          entityId: "light.living_room",
        },
        desktopTarget(),
      ],
    })
    for (const targetId of ["living-room", "no-such-target", WINDOW_ID]) {
      const error = await runError(harness.ctx, { targetId, action: "inspect" })
      expect(error).toBeInstanceOf(HomeToolError)
      expect((error as HomeToolError).code).toBe("unavailable")
    }
    expect(harness.calls).toEqual([])
  })

  it.each(["12345", "0xZZ", "%1", "--help", "0x123456789", ""])(
    "rejects a configured windowId %j without execing",
    async (windowId) => {
      const harness = makeHarness({ targets: [desktopTarget({ windowId })] })
      const error = await runError(harness.ctx, {
        targetId: "main-window",
        action: "inspect",
      })
      expect(error).toBeInstanceOf(HomeToolError)
      expect((error as HomeToolError).code).toBe("invalid")
      expect(harness.calls).toEqual([])
    },
  )

  it("is unavailable with no physical desktop (no DISPLAY) and execs nothing", async () => {
    vi.stubEnv("DISPLAY", "")
    const harness = makeHarness()
    const error = await runError(harness.ctx, {
      targetId: "main-window",
      action: "press_key",
      key: "down",
    })
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unavailable")
    expect((error as Error).message).toContain("No X11 display")
    expect(harness.calls).toEqual([])
  })

  it("is unsupported in a Wayland session even when an XWayland DISPLAY exists", async () => {
    vi.stubEnv("XDG_SESSION_TYPE", "wayland")
    const harness = makeHarness()
    const error = await runError(harness.ctx, {
      targetId: "main-window",
      action: "inspect",
    })
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unsupported")
    expect((error as Error).message).toContain("Wayland")
    expect(harness.calls).toEqual([])
  })

  it("is unsupported when WAYLAND_DISPLAY is set", async () => {
    vi.stubEnv("XDG_SESSION_TYPE", "")
    vi.stubEnv("WAYLAND_DISPLAY", "wayland-1")
    const harness = makeHarness()
    const error = await runError(harness.ctx, {
      targetId: "main-window",
      action: "type_text",
      text: "hello",
    })
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unsupported")
    expect(harness.calls).toEqual([])
  })

  it("reports a missing xdotool without echoing the spawn error", async () => {
    const harness = makeHarness({ missingSubcommand: "getwindowname" })
    const error = await runError(harness.ctx, {
      targetId: "main-window",
      action: "inspect",
    })
    expect(error).toBeInstanceOf(HomeToolError)
    expect((error as HomeToolError).code).toBe("unavailable")
    expect((error as Error).message).toContain("xdotool is not installed")
    expect((error as Error).message).not.toContain("/secret/path")
    expect(keyAndTypeCalls(harness.calls)).toEqual([])
  })
})
