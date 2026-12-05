import type { GatewayDeviceStatus } from "./protocol.ts"
import type {
  DeviceConfig,
  DeviceAccess,
  ExecResult,
  StoreApi,
  ToolContext,
} from "./types.ts"

export interface ScannedAdbDevice {
  serial: string
  state: string
  model?: string
}

type ExecFn = ToolContext["exec"]
type DeviceCtx = Pick<ToolContext, "exec" | "now">

interface AdbCacheEntry {
  at: number
  devices: Map<string, ScannedAdbDevice> | null
  error: string | null
  inFlight: Promise<void> | null
}

const STATUS_TTL_MS = 5_000

/** Combined, trimmed stdout+stderr of a finished command. */
export function execOutput(result: ExecResult | null | undefined): string {
  if (!result) return ""
  return `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim()
}

/**
 * Whether an adb command succeeded. `adb connect`/`adb pair` can exit 0
 * while printing a failure, so failure wording in the output also counts.
 */
export function execSucceeded(result: ExecResult | null | undefined): boolean {
  if (!result || result.timedOut || result.code !== 0) return false
  return !/failed|unable|cannot|can not|error|refused|invalid|offline|unauthorized/i.test(
    execOutput(result)
  )
}

export function adbNeedsReconnect(output: string): boolean {
  return /device offline|not found/i.test(output)
}

function failureDetail(result: ExecResult | null | undefined): string {
  const output = execOutput(result)
  if (output) return output.split("\n")[0]!.trim()
  if (result?.timedOut) return "adb timed out"
  return "adb devices failed"
}

/** Parse `adb devices` / `adb devices -l` stdout into serial/state/model. */
export function parseAdbDevices(stdout: string): ScannedAdbDevice[] {
  const devices: ScannedAdbDevice[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("List of devices") || line.startsWith("*")) {
      continue
    }
    const parts = line.split(/\s+/)
    if (parts.length < 2) continue
    const serial = parts[0]!
    const state = parts[1]!
    const modelPart = parts.slice(2).find((part) => part.startsWith("model:"))
    const model = modelPart?.slice("model:".length)
    devices.push(model ? { serial, state, model } : { serial, state })
  }
  return devices
}

/**
 * Scan attached devices, preferring `adb devices -l` for model names and
 * falling back to plain `adb devices` when `-l` fails.
 */
export async function scanAdbDevices(
  exec: ExecFn
): Promise<ScannedAdbDevice[]> {
  let detailed: ExecResult
  try {
    detailed = await exec("adb", ["devices", "-l"], { timeoutMs: 5_000 })
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error))
  }
  if (detailed && detailed.code === 0 && !detailed.timedOut) {
    const parsed = parseAdbDevices(detailed.stdout ?? "")
    // A healthy `-l` run always prints its header, even with no devices.
    // Anything else with no parsed devices is treated as a failed `-l`
    // and retried below in plain form.
    if (
      parsed.length > 0 ||
      (detailed.stdout ?? "").includes("List of devices")
    ) {
      return parsed
    }
  }
  let plain: ExecResult
  try {
    plain = await exec("adb", ["devices"], { timeoutMs: 5_000 })
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error))
  }
  if (!plain || plain.timedOut || plain.code !== 0) {
    throw new Error(failureDetail(plain))
  }
  return parseAdbDevices(plain.stdout ?? "")
}

/**
 * Read-only device view handed to tools. The device routes own mutation; tools
 * only read what is configured.
 */
export function createDeviceAccess(
  store: StoreApi,
  ctx: DeviceCtx
): DeviceAccess {
  const scan: AdbCacheEntry = { at: -Infinity, devices: null, error: null, inFlight: null }

  function buildStatus(devices: DeviceConfig): GatewayDeviceStatus[] {
    const status: GatewayDeviceStatus[] = []
    for (const device of devices.adb) {
      const serial =
        device.serial ??
        (device.host && device.port ? `${device.host}:${device.port}` : null)
      const scanned = serial ? scan.devices?.get(serial) : undefined
      const online = scanned?.state.toLowerCase() === "device"
      let detail: string
      if (scanned) {
        detail = scanned.model ?? (online ? scanned.serial : scanned.state)
      } else {
        detail = scan.error ?? (scan.devices ? "offline" : "checking")
      }
      status.push({
        id: device.id,
        kind: "android",
        name: device.name || serial || device.id,
        online,
        detail,
      })
    }
    const homeAssistant = devices.homeAssistant
    if (homeAssistant) {
      status.push({
        id: "homeassistant",
        kind: "homeassistant",
        name: "Home Assistant",
        online: true,
        detail: homeAssistant.url,
      })
    }
    return status
  }

  async function refresh(): Promise<void> {
    try {
      const devices = await scanAdbDevices(ctx.exec)
      scan.devices = new Map(devices.map((device) => [device.serial, device]))
      scan.error = null
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      scan.devices = null
      scan.error = message || "adb devices failed"
    } finally {
      scan.inFlight = null
    }
  }

  return {
    adbDevices() {
      return store.read("devices").adb
    },
    adbDevice(idOrSerial) {
      const devices = store.read("devices").adb
      return (
        devices.find((device) => device.id === idOrSerial) ??
        devices.find((device) => device.serial === idOrSerial) ??
        null
      )
    },
    homeAssistant() {
      return store.read("devices").homeAssistant
    },
    status() {
      const devices = store.read("devices")
      const now = ctx.now()
      if (devices.adb.length > 0 && !scan.inFlight && now - scan.at >= STATUS_TTL_MS) {
        scan.at = now
        scan.inFlight = refresh()
      }
      return buildStatus(devices)
    },
  }
}
