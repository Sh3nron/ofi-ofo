import { spawn } from "node:child_process"
import type { GatewayDeviceStatus } from "./protocol.ts"
import type {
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
type DeviceCtx = Pick<ToolContext, "exec" | "log" | "now">

interface AdbCacheEntry {
  at: number
  devices: ScannedAdbDevice[]
  scanned: boolean
  error: string | null
  inFlight: Promise<void> | null
}

const STATUS_TTL_MS = 5_000

/** Last scan per store file, so status() spawns adb at most once per TTL. */
const scanCache = new Map<string, AdbCacheEntry>()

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
 * Fallback runner used only when the caller did not supply ctx.exec (the
 * app passes its own). Same contract as app.ts's execFile.
 */
function defaultExec(
  command: string,
  args: string[],
  options: { timeoutMs?: number; input?: string; maxBytes?: number } = {}
): Promise<ExecResult> {
  const timeoutMs = Math.min(
    Math.max(options.timeoutMs ?? 15_000, 500),
    120_000
  )
  const maxBytes = Math.min(
    Math.max(options.maxBytes ?? 1024 * 1024, 4096),
    8 * 1024 * 1024
  )
  return new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    let timedOut = false
    let settled = false
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] })
    } catch (error) {
      resolve({
        code: 127,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
        timedOut: false,
      })
      return
    }
    const finish = (code: number) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    }
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGKILL")
    }, timeoutMs)
    timer.unref()
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < maxBytes) {
        stdout += chunk.toString("utf8").slice(0, maxBytes - stdout.length)
      }
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < maxBytes) {
        stderr += chunk.toString("utf8").slice(0, maxBytes - stderr.length)
      }
    })
    child.on("error", (error) => {
      stderr = `${stderr}${error.message}`.slice(0, maxBytes)
      finish(127)
    })
    child.on("close", (code) => finish(code ?? (timedOut ? 124 : 1)))
    child.stdin?.end(options.input)
  })
}

/**
 * Read-only device view handed to tools. The device routes own mutation; tools
 * only read what is configured.
 */
export function createDeviceAccess(
  store: StoreApi,
  ctx?: DeviceCtx
): DeviceAccess {
  const resolveExec = (): ExecFn => {
    try {
      return ctx?.exec ?? defaultExec
    } catch {
      return defaultExec
    }
  }
  const cacheKey = store.path ?? ""
  const now = (): number => {
    try {
      const value = ctx?.now ? ctx.now() : Date.now()
      return Number.isFinite(value) ? value : Date.now()
    } catch {
      return Date.now()
    }
  }
  const warn = (message: string, data?: Record<string, unknown>): void => {
    try {
      ctx?.log?.warn(message, data)
    } catch {
      // Logging must never break device status.
    }
  }

  function buildStatus(): GatewayDeviceStatus[] {
    const state = store.snapshot()
    const entry = scanCache.get(cacheKey)
    const status: GatewayDeviceStatus[] = []
    for (const device of state.devices.adb) {
      const serial =
        device.serial ??
        (device.host && device.port ? `${device.host}:${device.port}` : null)
      const scanned = serial
        ? entry?.devices.find((candidate) => candidate.serial === serial)
        : undefined
      const online = scanned?.state.toLowerCase() === "device"
      let detail: string
      if (scanned) {
        detail = scanned.model ?? (online ? scanned.serial : scanned.state)
      } else if (entry?.error) {
        detail = entry.error
      } else if (entry?.scanned) {
        detail = "offline"
      } else if (entry) {
        detail = "checking"
      } else {
        detail = "offline"
      }
      status.push({
        id: device.id,
        kind: "android",
        name: device.name || serial || device.id,
        online,
        detail,
      })
    }
    const homeAssistant = state.devices.homeAssistant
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

  async function refresh(entry: AdbCacheEntry): Promise<void> {
    try {
      entry.devices = await scanAdbDevices(resolveExec())
      entry.scanned = true
      entry.error = null
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      entry.devices = []
      entry.scanned = false
      entry.error = message || "adb devices failed"
      warn("adb devices failed", { error: entry.error })
    } finally {
      entry.inFlight = null
    }
  }

  return {
    adbDevices() {
      return store.snapshot().devices.adb
    },
    adbDevice(idOrSerial) {
      const devices = store.snapshot().devices.adb
      return (
        devices.find((device) => device.id === idOrSerial) ??
        devices.find((device) => device.serial === idOrSerial) ??
        null
      )
    },
    homeAssistant() {
      return store.snapshot().devices.homeAssistant
    },
    status() {
      if (store.snapshot().devices.adb.length > 0) {
        let entry = scanCache.get(cacheKey)
        const at = now()
        if (!entry) {
          entry = {
            at,
            devices: [],
            scanned: false,
            error: null,
            inFlight: null,
          }
          scanCache.set(cacheKey, entry)
          entry.inFlight = refresh(entry)
        } else if (!entry.inFlight && at - entry.at >= STATUS_TTL_MS) {
          entry.at = at
          entry.inFlight = refresh(entry)
        }
      }
      return buildStatus()
    },
  }
}
