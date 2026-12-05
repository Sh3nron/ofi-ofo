import type {
  AdbDevice,
  ExecResult,
  ToolContext,
  ToolDefinition,
} from "../types.ts"
import {
  ToolInputError,
  num,
  numberProperty,
  schema,
  str,
  stringProperty,
} from "./validate.ts"

/** A line parsed from `adb devices -l`. */
export interface ParsedAdbDevice {
  serial: string
  state: string
  model?: string
}

export interface BatteryInfo {
  level?: number
  charging?: boolean
  acPowered?: boolean
}

export type Wakefulness = "awake" | "asleep" | "unknown"

interface AdbDeviceSummary {
  id: string
  name: string
  serial: string
  online: boolean
  model?: string
}

const TEXT_PATTERN = /^[A-Za-z0-9 .,!?@#%&*()_+=:'"-]+$/
const PACKAGE_PATTERN = /^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)+$/
const PACKAGE_QUERY_PATTERN = /^[a-zA-Z0-9_.]*$/
const KEY_EVENT_NAMES: readonly string[] = [
  "BACK",
  "HOME",
  "APP_SWITCH",
  "ENTER",
  "DEL",
  "VOLUME_UP",
  "VOLUME_DOWN",
  "POWER",
  "WAKEUP",
  "SLEEP",
]
const PHONE_NOTE =
  "Acts on a personal phone connected over ADB; screenshots, files and messages are not available in this version."

export function parseAdbDevices(text: string): ParsedAdbDevice[] {
  const devices: ParsedAdbDevice[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line === "List of devices attached" || line.startsWith("*")) {
      continue
    }
    const parts = line.split(/\s+/)
    if (parts.length < 2) continue
    const serial = parts[0]
    const state = parts[1]
    if (!serial || !state) continue
    const modelPart = parts.find((part) => part.startsWith("model:"))
    const model = modelPart?.slice("model:".length)
    devices.push({
      serial,
      state,
      ...(model ? { model } : {}),
    })
  }
  return devices
}

export function parseBattery(text: string): BatteryInfo {
  const battery: BatteryInfo = {}
  const level = /level:\s*(-?\d+)/i.exec(text)?.[1]
  if (level !== undefined) {
    const parsed = Number(level)
    if (Number.isFinite(parsed)) battery.level = parsed
  }
  const acPowered = /AC powered:\s*(true|false)/i.exec(text)?.[1]
  if (acPowered !== undefined) {
    battery.acPowered = acPowered.toLowerCase() === "true"
  }
  const status = /\bstatus:\s*(-?\d+)/i.exec(text)?.[1]
  if (status !== undefined) {
    const parsed = Number(status)
    if (Number.isFinite(parsed)) {
      battery.charging = parsed === 2 || parsed === 5
    }
  }
  return battery
}

export function parseWakefulness(text: string): Wakefulness {
  const wakefulness = /mWakefulness=(\w+)/.exec(text)?.[1]
  if (wakefulness) {
    const normalized = wakefulness.toLowerCase()
    if (normalized === "awake") return "awake"
    if (
      normalized === "asleep" ||
      normalized === "dreaming" ||
      normalized === "dozing"
    ) {
      return "asleep"
    }
  }
  const displayPower = /Display Power:\s*state=(ON|OFF)/i.exec(text)?.[1]
  if (displayPower) {
    return displayPower.toLowerCase() === "on" ? "awake" : "asleep"
  }
  return "unknown"
}

function resolveAdbDevice(
  ctx: ToolContext,
  input: Record<string, unknown>
): AdbDevice {
  const value = str(input, "device")
  const device = ctx.devices.adbDevice(value)
  if (!device) {
    throw new Error(`No phone called ${value}. Pair it in the dashboard first.`)
  }
  if (!device.serial) {
    throw new Error(
      "That phone is not connected yet. Open the dashboard and connect it."
    )
  }
  return device
}

function needsReconnect(text: string): boolean {
  const lower = text.toLowerCase()
  return lower.includes("device offline") || lower.includes("not found")
}

async function reconnect(ctx: ToolContext, device: AdbDevice): Promise<void> {
  try {
    await ctx.exec("adb", ["connect", `${device.host}:${device.port}`], {
      timeoutMs: 10_000,
    })
  } catch {
    // Best effort only: the retry below surfaces any real failure.
  }
}

async function execAdb(
  ctx: ToolContext,
  device: AdbDevice,
  args: string[],
  options: { timeoutMs: number }
): Promise<ExecResult> {
  if (!device.serial) {
    throw new Error(
      "That phone is not connected yet. Open the dashboard and connect it."
    )
  }
  const fullArgs = ["-s", device.serial, ...args]
  let result: ExecResult
  try {
    result = await ctx.exec("adb", fullArgs, options)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!needsReconnect(message)) throw error
    await reconnect(ctx, device)
    return ctx.exec("adb", fullArgs, options)
  }
  if (needsReconnect(`${result.stdout}\n${result.stderr}`)) {
    await reconnect(ctx, device)
    result = await ctx.exec("adb", fullArgs, options)
  }
  return result
}

function assertAdbSuccess(result: ExecResult, command: string): void {
  const detail = [result.stderr, result.stdout]
    .map((text) => text.trim())
    .filter(Boolean)
    .join("\n")
  if (result.timedOut || result.code !== 0 || needsReconnect(detail)) {
    throw new Error(
      detail ? `${command} failed: ${detail}` : `${command} failed.`
    )
  }
}

function coordinate(input: Record<string, unknown>, key: string): number {
  return num(input, key, { integer: true, min: 0, max: 20_000 })
}

function parseKey(value: unknown): string {
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0 || value > 300) {
      throw new ToolInputError(
        "key must be a key name or an integer between 0 and 300"
      )
    }
    return String(value)
  }
  if (typeof value === "string") {
    const trimmed = value.trim()
    const upper = trimmed.toUpperCase()
    if (KEY_EVENT_NAMES.includes(upper)) return upper
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed)
      if (parsed >= 0 && parsed <= 300) return String(parsed)
    }
  }
  throw new ToolInputError(
    `key must be one of: ${KEY_EVENT_NAMES.join(", ")}, or an integer between 0 and 300`
  )
}

export const tools: ToolDefinition[] = [
  {
    name: "adb_devices",
    title: "List Android phones",
    description: `List the configured phones and whether each is online. ${PHONE_NOTE}`,
    effect: "read",
    tags: ["android"],
    inputSchema: schema({}),
    async run(ctx) {
      const configured = ctx.devices.adbDevices()
      const result = await ctx.exec("adb", ["devices", "-l"], {
        timeoutMs: 5_000,
      })
      assertAdbSuccess(result, "adb devices -l")
      const parsed = parseAdbDevices(result.stdout)
      const bySerial = new Map(parsed.map((device) => [device.serial, device]))
      const devices: AdbDeviceSummary[] = configured.map((device) => {
        const serial = device.serial ?? `${device.host}:${device.port}`
        const found = bySerial.get(serial)
        return {
          id: device.id,
          name: device.name,
          serial,
          online: found?.state === "device",
          ...(found?.model ? { model: found.model } : {}),
        }
      })
      return { devices }
    },
  },
  {
    name: "adb_status",
    title: "Phone status",
    description: `Get a phone's model, Android version, battery and screen state. ${PHONE_NOTE}`,
    effect: "read",
    tags: ["android"],
    inputSchema: schema(
      {
        device: stringProperty("Configured phone id or serial."),
      },
      ["device"]
    ),
    async run(ctx, input) {
      const device = resolveAdbDevice(ctx, input)
      const options = { timeoutMs: 20_000 }
      const modelResult = await execAdb(
        ctx,
        device,
        ["shell", "getprop", "ro.product.model"],
        options
      )
      assertAdbSuccess(modelResult, "adb shell getprop ro.product.model")
      const androidResult = await execAdb(
        ctx,
        device,
        ["shell", "getprop", "ro.build.version.release"],
        options
      )
      assertAdbSuccess(
        androidResult,
        "adb shell getprop ro.build.version.release"
      )
      const batteryResult = await execAdb(
        ctx,
        device,
        ["shell", "dumpsys", "battery"],
        options
      )
      assertAdbSuccess(batteryResult, "adb shell dumpsys battery")
      const powerResult = await execAdb(
        ctx,
        device,
        ["shell", "dumpsys", "power"],
        options
      )
      assertAdbSuccess(powerResult, "adb shell dumpsys power")
      return {
        device: device.name,
        serial: device.serial ?? null,
        model: modelResult.stdout.trim(),
        android: androidResult.stdout.trim(),
        battery: parseBattery(batteryResult.stdout),
        screen: parseWakefulness(powerResult.stdout),
      }
    },
  },
  {
    name: "adb_packages",
    title: "List phone apps",
    description: `List a phone's installed package names, optionally filtered by a query. ${PHONE_NOTE}`,
    effect: "read",
    tags: ["android"],
    inputSchema: schema(
      {
        device: stringProperty("Configured phone id or serial."),
        query: stringProperty(
          "Optional case-insensitive filter matched against package names.",
          { maxLength: 100, pattern: "^[a-zA-Z0-9_.]*$" }
        ),
      },
      ["device"]
    ),
    async run(ctx, input) {
      const query = str(input, "query", {
        required: false,
        max: 100,
        pattern: PACKAGE_QUERY_PATTERN,
      })
      const device = resolveAdbDevice(ctx, input)
      const result = await execAdb(
        ctx,
        device,
        ["shell", "pm", "list", "packages"],
        { timeoutMs: 20_000 }
      )
      assertAdbSuccess(result, "adb shell pm list packages")
      const all = result.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) =>
          line.startsWith("package:")
            ? line.slice("package:".length).trim()
            : line
        )
        .filter(Boolean)
      const loweredQuery = query.toLowerCase()
      const filtered = loweredQuery
        ? all.filter((name) => name.toLowerCase().includes(loweredQuery))
        : all
      filtered.sort()
      const total = filtered.length
      return {
        packages: filtered.slice(0, 200),
        total,
        truncated: total > 200,
      }
    },
  },
  {
    name: "adb_launch_app",
    title: "Open phone app",
    description: `This opens an app on a real phone: it launches an allowlisted package on a personal phone. ${PHONE_NOTE}`,
    effect: "write",
    tags: ["android"],
    inputSchema: schema(
      {
        device: stringProperty("Configured phone id or serial."),
        package: stringProperty("Package name to launch.", {
          pattern: "^[a-zA-Z0-9_]+(\\.[a-zA-Z0-9_]+)+$",
        }),
      },
      ["device", "package"]
    ),
    async run(ctx, input) {
      const pkg = str(input, "package", { pattern: PACKAGE_PATTERN })
      const device = resolveAdbDevice(ctx, input)
      if (!device.allowPackages.includes(pkg)) {
        throw new Error(
          `Package ${pkg} is not allowed on this phone. Add it to the phone's allowlist in the gateway dashboard.`
        )
      }
      const result = await execAdb(
        ctx,
        device,
        [
          "shell",
          "monkey",
          "-p",
          pkg,
          "-c",
          "android.intent.category.LAUNCHER",
          "1",
        ],
        { timeoutMs: 20_000 }
      )
      assertAdbSuccess(result, "adb shell monkey")
      return { launched: true, package: pkg, device: device.name }
    },
  },
  {
    name: "adb_input",
    title: "Phone input",
    description: `Send touch or key input to a personal phone: tap or swipe at coordinates, type text, or press a key. ${PHONE_NOTE}`,
    effect: "write",
    tags: ["android"],
    inputSchema: schema(
      {
        device: stringProperty("Configured phone id or serial."),
        action: stringProperty("What to do: tap, swipe, text or key.", {
          enum: ["tap", "swipe", "text", "key"],
        }),
        x: numberProperty("X coordinate for tap or swipe.", {
          integer: true,
          minimum: 0,
          maximum: 20_000,
        }),
        y: numberProperty("Y coordinate for tap or swipe.", {
          integer: true,
          minimum: 0,
          maximum: 20_000,
        }),
        x2: numberProperty("Swipe end X coordinate.", {
          integer: true,
          minimum: 0,
          maximum: 20_000,
        }),
        y2: numberProperty("Swipe end Y coordinate.", {
          integer: true,
          minimum: 0,
          maximum: 20_000,
        }),
        durationMs: numberProperty("Swipe duration in milliseconds.", {
          integer: true,
          minimum: 50,
          maximum: 5_000,
        }),
        text: stringProperty("Text to type for the text action.", {
          minLength: 1,
          maxLength: 300,
          pattern: "^[A-Za-z0-9 .,!?@#%&*()_+=:'\"-]+$",
        }),
        key: {
          description:
            "Key name (BACK, HOME, APP_SWITCH, ENTER, DEL, VOLUME_UP, VOLUME_DOWN, POWER, WAKEUP, SLEEP) or integer key code 0..300.",
        },
      },
      ["device", "action"]
    ),
    async run(ctx, input) {
      const action = str(input, "action", {
        values: ["tap", "swipe", "text", "key"],
      })
      let args: string[]
      if (action === "tap") {
        const x = coordinate(input, "x")
        const y = coordinate(input, "y")
        args = ["shell", "input", "tap", String(x), String(y)]
      } else if (action === "swipe") {
        const x = coordinate(input, "x")
        const y = coordinate(input, "y")
        const x2 = coordinate(input, "x2")
        const y2 = coordinate(input, "y2")
        const durationMs = num(input, "durationMs", {
          integer: true,
          min: 50,
          max: 5_000,
        })
        args = [
          "shell",
          "input",
          "swipe",
          String(x),
          String(y),
          String(x2),
          String(y2),
          String(durationMs),
        ]
      } else if (action === "text") {
        const text = str(input, "text", {
          min: 1,
          max: 300,
          pattern: TEXT_PATTERN,
        })
        const escaped = text.replace(/ /g, "%s")
        args = ["shell", "input", "text", escaped]
      } else {
        const key = parseKey(input.key)
        args = ["shell", "input", "keyevent", key]
      }
      const device = resolveAdbDevice(ctx, input)
      const result = await execAdb(ctx, device, args, { timeoutMs: 20_000 })
      assertAdbSuccess(result, "adb shell input")
      return { ok: true, action, device: device.name }
    },
  },
  {
    name: "adb_open_url",
    title: "Open URL on phone",
    description: `Open an http or https URL in the browser on a personal phone. ${PHONE_NOTE}`,
    effect: "write",
    tags: ["android"],
    inputSchema: schema(
      {
        device: stringProperty("Configured phone id or serial."),
        url: stringProperty("http or https URL to open.", {
          maxLength: 2000,
        }),
      },
      ["device", "url"]
    ),
    async run(ctx, input) {
      const url = str(input, "url", { min: 1, max: 2000 })
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        throw new ToolInputError("url must be a valid http or https URL")
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new ToolInputError("url must be a valid http or https URL")
      }
      const device = resolveAdbDevice(ctx, input)
      const result = await execAdb(
        ctx,
        device,
        ["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", url],
        { timeoutMs: 20_000 }
      )
      assertAdbSuccess(result, "adb shell am start")
      return { opened: true, url }
    },
  },
]
