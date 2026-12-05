import { describe, expect, it } from "vitest"
import { createDeviceAccess, scanAdbDevices } from "./devices.ts"
import type { App } from "./app.ts"
import { deviceRoutes } from "./http/routes/devices.ts"
import type { RouteContext } from "./http/http.ts"
import { defaultState } from "./store.ts"
import type {
  AdbDevice,
  ExecResult,
  GatewayState,
  Logger,
  StoreApi,
  ToolContext,
} from "./types.ts"

const silentLog: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
}

function ok(stdout = "", stderr = ""): ExecResult {
  return { code: 0, stdout, stderr, timedOut: false }
}

function failed(stderr = ""): ExecResult {
  return { code: 1, stdout: "", stderr, timedOut: false }
}

let storeCounter = 0

class FakeStore implements StoreApi {
  readonly path: string
  #state: GatewayState

  constructor() {
    storeCounter += 1
    this.path = `devices-test-${storeCounter}.json`
    this.#state = defaultState()
  }

  snapshot(): GatewayState {
    return structuredClone(this.#state)
  }

  mutate<T>(fn: (state: GatewayState) => T): T {
    return fn(this.#state)
  }
}

function sampleDevice(overrides: Partial<AdbDevice> = {}): AdbDevice {
  return {
    id: "dev_sample",
    name: "Phone",
    host: "192.168.1.10",
    port: 5555,
    serial: "192.168.1.10:5555",
    allowPackages: [],
    createdAt: 1_000,
    ...overrides,
  }
}

const devicesOutput = [
  "List of devices attached",
  "192.168.1.10:5555 device product:husky model:Pixel_8 device:husky",
  "",
].join("\n")

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe("createDeviceAccess status", () => {
  it("reports adb model and Home Assistant, caching scans for 5 seconds", async () => {
    const store = new FakeStore()
    store.mutate((state) => {
      state.devices.adb.push(sampleDevice())
      state.devices.homeAssistant = {
        url: "http://home.local:8123",
        token: "secret-token-value",
        createdAt: 1_000,
      }
    })
    let calls = 0
    let at = 10_000
    const exec: ToolContext["exec"] = async () => {
      calls += 1
      return ok(devicesOutput)
    }
    const devices = createDeviceAccess(store, {
      exec,
      log: silentLog,
      now: () => at,
    })

    const pending = devices.status()
    expect(pending[0]?.detail).toBe("checking")
    await flush()
    const first = devices.status()
    expect(first).toContainEqual({
      id: "dev_sample",
      kind: "android",
      name: "Phone",
      online: true,
      detail: "Pixel_8",
    })
    expect(first).toContainEqual({
      id: "homeassistant",
      kind: "homeassistant",
      name: "Home Assistant",
      online: true,
      detail: "http://home.local:8123",
    })
    expect(calls).toBe(1)

    await devices.status()
    await flush()
    expect(calls).toBe(1)

    at += 5_000
    devices.status()
    await flush()
    expect(calls).toBe(2)
  })

  it("never throws when adb fails", async () => {
    const store = new FakeStore()
    store.mutate((state) => {
      state.devices.adb.push(sampleDevice())
    })
    const exec: ToolContext["exec"] = async () => {
      throw new Error("adb missing")
    }
    const devices = createDeviceAccess(store, {
      exec,
      log: silentLog,
      now: () => 20_000,
    })

    devices.status()
    await flush()
    const status = devices.status()
    expect(status).toHaveLength(1)
    expect(status[0]?.online).toBe(false)
    expect(status[0]?.detail).toContain("adb missing")
  })

  it("returns a plain snapshot synchronously while a scan is in flight", async () => {
    const store = new FakeStore()
    store.mutate((state) => {
      state.devices.adb.push(sampleDevice())
    })
    let resolveExec: (result: ExecResult) => void = () => {}
    const exec: ToolContext["exec"] = () =>
      new Promise<ExecResult>((resolve) => {
        resolveExec = resolve
      })
    const devices = createDeviceAccess(store, {
      exec,
      log: silentLog,
      now: () => 40_000,
    })

    const snapshot = devices.status()
    expect(snapshot).toEqual([
      {
        id: "dev_sample",
        kind: "android",
        name: "Phone",
        online: false,
        detail: "checking",
      },
    ])

    resolveExec(ok(devicesOutput))
    await flush()
    const fresh = devices.status()
    expect(fresh[0]?.online).toBe(true)
    expect(fresh[0]?.detail).toBe("Pixel_8")
  })

  it("falls back from devices -l to devices", async () => {
    const exec: ToolContext["exec"] = async (_command, args) =>
      args.includes("-l")
        ? failed("no -l")
        : ok("List of devices attached\nabc123 device\n")
    await expect(scanAdbDevices(exec)).resolves.toEqual([
      { serial: "abc123", state: "device" },
    ])
  })
})

interface Harness {
  store: FakeStore
  published: Array<{ type: string; data: unknown }>
  call(
    method: string,
    path: string,
    body?: unknown,
    params?: Record<string, string>
  ): Promise<Response>
}

function makeHarness(exec: ToolContext["exec"]): Harness {
  const store = new FakeStore()
  const published: Harness["published"] = []
  const devices = createDeviceAccess(store, {
    exec,
    log: silentLog,
    now: () => 30_000,
  })
  const toolCtx: ToolContext = {
    store,
    devices,
    exec,
    fetch,
    now: () => 30_000,
    log: silentLog,
  }
  const app = {
    store,
    ctx: toolCtx,
    events: {
      publish(type: string, data: unknown) {
        published.push({ type, data })
      },
    },
  } as unknown as App

  return {
    store,
    published,
    async call(method, path, body, params = {}) {
      const route = deviceRoutes.find(
        (candidate) => candidate.method === method && candidate.path === path
      )
      if (!route) throw new Error(`no route ${method} ${path}`)
      const ctx = {
        app,
        body,
        params,
        url: new URL("http://localhost"),
      } as unknown as RouteContext
      const response = await route.handler(ctx)
      if (!(response instanceof Response)) {
        throw new Error("route did not return a Response")
      }
      return response
    },
  }
}

describe("device routes", () => {
  it("never returns the Home Assistant token", async () => {
    const exec: ToolContext["exec"] = async () => ok(devicesOutput)
    const harness = makeHarness(exec)
    harness.store.mutate((state) => {
      state.devices.homeAssistant = {
        url: "http://home.local:8123",
        token: "super-secret-token",
        createdAt: 1_000,
      }
    })

    const response = await harness.call("GET", "/api/devices")
    const body = await response.text()
    expect(response.status).toBe(200)
    expect(body).not.toContain("super-secret-token")
    expect(JSON.parse(body)).toEqual({
      adb: [],
      homeAssistant: { url: "http://home.local:8123", configured: true },
    })
  })

  it("connects, stores the serial, and publishes status", async () => {
    const calls: string[][] = []
    const exec: ToolContext["exec"] = async (_command, args) => {
      calls.push([...args])
      if (args[0] === "connect") return ok("connected to 192.168.1.10:5555\n")
      return ok(devicesOutput)
    }
    const harness = makeHarness(exec)

    const response = await harness.call("POST", "/api/devices/adb", {
      name: "Phone",
      host: "192.168.1.10",
      port: 5555,
    })
    const body = (await response.json()) as {
      connected: boolean
      device: AdbDevice
    }
    expect(response.status).toBe(200)
    expect(body.connected).toBe(true)
    expect(body.device.serial).toBe("192.168.1.10:5555")
    expect(body.device.allowPackages).toEqual([])
    expect(calls).toContainEqual(["connect", "192.168.1.10:5555"])
    expect(harness.store.snapshot().devices.adb).toHaveLength(1)
    expect(harness.published).toEqual([
      expect.objectContaining({ type: "status" }),
    ])
  })

  it("rejects an invalid adb host without running adb", async () => {
    let calls = 0
    const exec: ToolContext["exec"] = async () => {
      calls += 1
      return ok("")
    }
    const harness = makeHarness(exec)
    const response = await harness.call("POST", "/api/devices/adb", {
      name: "Phone",
      host: "bad host!",
      port: 5555,
    })
    expect(response.status).toBe(400)
    expect(calls).toBe(0)
  })

  it("pairs without connecting when no connect port is given", async () => {
    const calls: string[][] = []
    const exec: ToolContext["exec"] = async (_command, args) => {
      calls.push([...args])
      if (args[0] === "pair") return ok("Successfully paired\n")
      if (args[0] === "devices") {
        return ok("List of devices attached\n192.168.1.10:40001 device\n")
      }
      return ok(devicesOutput)
    }
    const harness = makeHarness(exec)

    const response = await harness.call("POST", "/api/devices/adb/pair", {
      host: "192.168.1.10",
      pairPort: 37123,
      code: "123456",
    })
    const body = (await response.json()) as { device: AdbDevice }
    expect(response.status).toBe(200)
    expect(calls).toContainEqual(["pair", "192.168.1.10:37123", "123456"])
    expect(calls.some((args) => args[0] === "connect")).toBe(false)
    expect(body.device.serial).toBe("192.168.1.10:40001")
    expect(body.device.port).toBe(37123)
  })

  it("dedupes allowed packages and 404s unknown devices", async () => {
    const exec: ToolContext["exec"] = async () => ok("")
    const harness = makeHarness(exec)
    harness.store.mutate((state) => {
      state.devices.adb.push(sampleDevice())
    })

    const response = await harness.call(
      "POST",
      "/api/devices/adb/:id/allow",
      { packages: ["com.example.a", "com.example.a", "org.example"] },
      { id: "dev_sample" }
    )
    expect(response.status).toBe(200)
    expect(
      ((await response.json()) as { device: AdbDevice }).device.allowPackages
    ).toEqual(["com.example.a", "org.example"])

    const missing = await harness.call(
      "POST",
      "/api/devices/adb/:id/allow",
      { packages: [] },
      { id: "dev_missing" }
    )
    expect(missing.status).toBe(404)
  })

  it("keeps the existing Home Assistant token when omitted", async () => {
    const exec: ToolContext["exec"] = async () => ok("")
    const harness = makeHarness(exec)

    const noToken = await harness.call("PUT", "/api/devices/homeassistant", {
      url: "http://home.local:8123",
    })
    expect(noToken.status).toBe(400)

    const created = await harness.call("PUT", "/api/devices/homeassistant", {
      url: "http://home.local:8123",
      token: "long-token-value",
    })
    expect(created.status).toBe(200)
    expect(await created.json()).toEqual({
      homeAssistant: { url: "http://home.local:8123", configured: true },
    })

    const updated = await harness.call("PUT", "/api/devices/homeassistant", {
      url: "https://ha.example.com",
    })
    expect(updated.status).toBe(200)
    const stored = harness.store.snapshot().devices.homeAssistant
    expect(stored?.url).toBe("https://ha.example.com")
    expect(stored?.token).toBe("long-token-value")
  })

  it("disconnects and removes an adb device on delete", async () => {
    const calls: string[][] = []
    const exec: ToolContext["exec"] = async (_command, args) => {
      calls.push([...args])
      return ok("disconnected 192.168.1.10:5555\n")
    }
    const harness = makeHarness(exec)
    harness.store.mutate((state) => {
      state.devices.adb.push(sampleDevice())
    })

    const response = await harness.call(
      "DELETE",
      "/api/devices/adb/:id",
      undefined,
      { id: "dev_sample" }
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect(calls).toContainEqual(["disconnect", "192.168.1.10:5555"])
    expect(harness.store.snapshot().devices.adb).toEqual([])
  })
})
