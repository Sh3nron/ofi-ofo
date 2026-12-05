import { newId } from "../../crypto.ts"
import {
  execOutput,
  execSucceeded,
  parseAdbDevices,
  scanAdbDevices,
} from "../../devices.ts"
import type { AdbDevice, ExecResult, StoreApi } from "../../types.ts"
import { fail, json, type Route, type RouteContext } from "../http.ts"

const HOST_RE = /^[a-zA-Z0-9.-]{1,253}$/
const PACKAGE_RE = /^[a-zA-Z0-9_.]{1,200}$/
const PAIR_CODE_RE = /^[0-9]{6}$/

function storeOf(ctx: RouteContext): StoreApi {
  // The real App carries the same store in both places; accept either so
  // minimal route contexts (tests) only need to provide one of them.
  return ctx.app.store ?? ctx.app.ctx.store
}

function bodyObject(ctx: RouteContext): Record<string, unknown> | null {
  if (!ctx.body || typeof ctx.body !== "object" || Array.isArray(ctx.body)) {
    return null
  }
  return ctx.body as Record<string, unknown>
}

function trimmedString(value: unknown): string | null {
  return typeof value === "string" ? value.trim() : null
}

function isValidPort(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 65535
  )
}

function now(ctx: RouteContext): number {
  try {
    const value = ctx.app.ctx.now?.()
    return typeof value === "number" && Number.isFinite(value)
      ? value
      : Date.now()
  } catch {
    return Date.now()
  }
}

function announce(ctx: RouteContext): void {
  try {
    ctx.app.events.publish("status", {
      devices: ctx.app.ctx.devices.status(),
    })
  } catch {
    // Publishing status must never fail a mutation that already succeeded.
  }
}

function findAdbDevice(
  ctx: RouteContext,
  idOrSerial: string
): AdbDevice | null {
  const devices = storeOf(ctx).snapshot().devices.adb
  return (
    devices.find((device) => device.id === idOrSerial) ??
    devices.find((device) => device.serial === idOrSerial) ??
    null
  )
}

async function runAdb(
  ctx: RouteContext,
  args: string[],
  timeoutMs: number
): Promise<ExecResult> {
  try {
    const result = await ctx.app.ctx.exec("adb", args, { timeoutMs })
    return (
      result ?? {
        code: 127,
        stdout: "",
        stderr: "adb failed",
        timedOut: false,
      }
    )
  } catch (error) {
    return {
      code: 127,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
      timedOut: false,
    }
  }
}

export const deviceRoutes: Route[] = [
  {
    method: "GET",
    path: "/api/devices",
    auth: "session",
    handler(ctx) {
      const state = storeOf(ctx).snapshot()
      const homeAssistant = state.devices.homeAssistant
      return json({
        adb: state.devices.adb,
        homeAssistant: {
          url: homeAssistant?.url ?? null,
          configured: Boolean(homeAssistant),
        },
      })
    },
  },
  {
    method: "GET",
    path: "/api/devices/adb/scan",
    auth: "session",
    async handler(ctx) {
      try {
        const devices = await scanAdbDevices(ctx.app.ctx.exec)
        return json({ devices })
      } catch (error) {
        return fail(
          error instanceof Error && error.message
            ? error.message
            : "adb scan failed",
          502
        )
      }
    },
  },
  {
    method: "POST",
    path: "/api/devices/adb",
    auth: "session",
    async handler(ctx) {
      const body = bodyObject(ctx)
      if (!body) return fail("Invalid request body.")
      const name = trimmedString(body.name)
      if (!name || name.length > 60) return fail("Invalid device name.")
      const host = trimmedString(body.host)
      if (!host || !HOST_RE.test(host)) return fail("Invalid host.")
      if (!isValidPort(body.port)) return fail("Invalid port.")
      const port = body.port

      const target = `${host}:${port}`
      const result = await runAdb(ctx, ["connect", target], 15_000)
      const connected = execSucceeded(result)
      const output = execOutput(result)
      const message = connected
        ? output || `Connected to ${target}`
        : output || `Could not connect to ${target}`
      const device: AdbDevice = {
        id: newId("dev"),
        name,
        host,
        port,
        ...(connected ? { serial: target } : {}),
        allowPackages: [],
        createdAt: now(ctx),
      }
      storeOf(ctx).mutate((state) => {
        state.devices.adb.push(device)
      })
      announce(ctx)
      return json({ device, connected, message })
    },
  },
  {
    method: "POST",
    path: "/api/devices/adb/pair",
    auth: "session",
    async handler(ctx) {
      const body = bodyObject(ctx)
      if (!body) return fail("Invalid request body.")
      const host = trimmedString(body.host)
      if (!host || !HOST_RE.test(host)) return fail("Invalid host.")
      if (!isValidPort(body.pairPort)) return fail("Invalid pair port.")
      const pairPort = body.pairPort
      const code = trimmedString(body.code)
      if (!code || !PAIR_CODE_RE.test(code)) {
        return fail("Invalid pairing code.")
      }
      let connectPort: number | undefined
      if (body.connectPort !== undefined) {
        if (!isValidPort(body.connectPort)) {
          return fail("Invalid connect port.")
        }
        connectPort = body.connectPort
      }
      let name: string | null = null
      if (body.name !== undefined) {
        const trimmed = trimmedString(body.name)
        if (trimmed === null || trimmed.length > 60) {
          return fail("Invalid device name.")
        }
        name = trimmed || null
      }

      const pairTarget = `${host}:${pairPort}`
      const pairResult = await runAdb(ctx, ["pair", pairTarget, code], 30_000)
      const paired = execSucceeded(pairResult)
      let message =
        execOutput(pairResult) ||
        (paired
          ? `Paired with ${pairTarget}`
          : `Could not pair with ${pairTarget}`)
      let connected = false
      let serial: string | undefined

      if (paired && connectPort !== undefined) {
        const connectTarget = `${host}:${connectPort}`
        const connectResult = await runAdb(
          ctx,
          ["connect", connectTarget],
          15_000
        )
        connected = execSucceeded(connectResult)
        const connectOutput = execOutput(connectResult)
        if (connectOutput) {
          message = connectOutput
        } else if (!connected) {
          message = `Could not connect to ${connectTarget}`
        }
      }

      if (paired) {
        const listResult = await runAdb(ctx, ["devices"], 5_000)
        const scanned =
          listResult.code === 0 && !listResult.timedOut
            ? parseAdbDevices(listResult.stdout ?? "")
            : []
        const exact =
          connectPort !== undefined ? `${host}:${connectPort}` : null
        const isDevice = (candidate: { state: string }) =>
          candidate.state.toLowerCase() === "device"
        const found =
          (exact
            ? scanned.find(
                (candidate) => candidate.serial === exact && isDevice(candidate)
              )
            : undefined) ??
          (exact
            ? scanned.find((candidate) => candidate.serial === exact)
            : undefined) ??
          scanned.find(
            (candidate) =>
              candidate.serial.startsWith(`${host}:`) && isDevice(candidate)
          ) ??
          scanned.find((candidate) => candidate.serial.startsWith(`${host}:`))
        if (found) {
          serial = found.serial
          if (isDevice(found)) connected = true
        } else if (connected && connectPort !== undefined) {
          serial = `${host}:${connectPort}`
        }
      }

      const at = now(ctx)
      const device: AdbDevice = {
        id: newId("dev"),
        name: name || host,
        host,
        port: connectPort ?? pairPort,
        ...(serial ? { serial } : {}),
        allowPackages: [],
        createdAt: at,
        ...(paired ? { pairedAt: at } : {}),
      }
      storeOf(ctx).mutate((state) => {
        state.devices.adb.push(device)
      })
      announce(ctx)
      return json({ device, connected, message })
    },
  },
  {
    method: "POST",
    path: "/api/devices/adb/:id/allow",
    auth: "session",
    handler(ctx) {
      const body = bodyObject(ctx)
      if (!body) return fail("Invalid request body.")
      const packages = body.packages
      if (
        !Array.isArray(packages) ||
        packages.length > 100 ||
        packages.some(
          (value) => typeof value !== "string" || !PACKAGE_RE.test(value)
        )
      ) {
        return fail("Invalid packages.")
      }
      const allowPackages = [...new Set(packages as string[])]
      const existing = findAdbDevice(ctx, ctx.params?.id ?? "")
      if (!existing) return fail("Device not found", 404)
      const device = storeOf(ctx).mutate((state) => {
        const found =
          state.devices.adb.find((item) => item.id === existing.id) ??
          state.devices.adb.find(
            (item) =>
              existing.serial !== undefined && item.serial === existing.serial
          )
        if (!found) return null
        found.allowPackages = [...allowPackages]
        return found
      })
      if (!device) return fail("Device not found", 404)
      announce(ctx)
      return json({ device })
    },
  },
  {
    method: "DELETE",
    path: "/api/devices/adb/:id",
    auth: "session",
    async handler(ctx) {
      const existing = findAdbDevice(ctx, ctx.params?.id ?? "")
      if (!existing) return fail("Device not found", 404)
      if (existing.serial) {
        await runAdb(ctx, ["disconnect", existing.serial], 15_000)
      }
      storeOf(ctx).mutate((state) => {
        state.devices.adb = state.devices.adb.filter(
          (item) => item.id !== existing.id
        )
      })
      announce(ctx)
      return json({ ok: true })
    },
  },
  {
    method: "PUT",
    path: "/api/devices/homeassistant",
    auth: "session",
    handler(ctx) {
      const body = bodyObject(ctx)
      if (!body) return fail("Invalid request body.")
      const url = trimmedString(body.url)
      if (!url || url.length > 500) {
        return fail("Invalid Home Assistant URL.")
      }
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        return fail("Invalid Home Assistant URL.")
      }
      if (
        (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
        parsed.username ||
        parsed.password
      ) {
        return fail("Invalid Home Assistant URL.")
      }

      const existing = storeOf(ctx).snapshot().devices.homeAssistant
      let token: string
      if (body.token !== undefined) {
        if (
          typeof body.token !== "string" ||
          body.token.length < 10 ||
          body.token.length > 1000
        ) {
          return fail("Invalid Home Assistant token.")
        }
        token = body.token
      } else {
        if (!existing?.token) {
          return fail("Home Assistant token is required.")
        }
        token = existing.token
      }

      const config = {
        url,
        token,
        createdAt: existing?.createdAt ?? now(ctx),
      }
      storeOf(ctx).mutate((state) => {
        state.devices.homeAssistant = config
      })
      announce(ctx)
      return json({ homeAssistant: { url, configured: true } })
    },
  },
  {
    method: "DELETE",
    path: "/api/devices/homeassistant",
    auth: "session",
    handler(ctx) {
      storeOf(ctx).mutate((state) => {
        state.devices.homeAssistant = null
      })
      announce(ctx)
      return json({ ok: true })
    },
  },
]
