import { describe, expect, it } from "vitest"
import type { RouteContext } from "./http/http.ts"
import { tunnelRoutes } from "./http/routes/tunnel.ts"
import {
  createTunnel,
  statusForTunnelEvent,
  tunnelErrorMessage,
  tunnelMcpUrl,
  tunnelPublicUrl,
} from "./tunnel.ts"
import type {
  GatewayState,
  GatewaySettings,
  Logger,
  StoreApi,
  TunnelManager,
  TunnelStatus,
} from "./types.ts"

const online: TunnelStatus = {
  state: "online",
  url: "https://ofi-ofo.tunnel.example/opentunnel",
  hostname: "tunnel.example",
  route: "ofi-ofo",
  since: 1000,
}

describe("tunnelPublicUrl", () => {
  it("prefers the SDK URL for the route", () => {
    expect(
      tunnelPublicUrl(
        { "ofi-ofo": "https://ofi-ofo.tunnel.example" },
        "ofi-ofo",
        "tunnel.example"
      )
    ).toBe("https://ofi-ofo.tunnel.example")
  })

  it("falls back to the tunnel hostname when the route has no URL", () => {
    expect(tunnelPublicUrl({}, "ofi-ofo", "tunnel.example")).toBe(
      "https://tunnel.example"
    )
    expect(tunnelPublicUrl(undefined, "ofi-ofo", "tunnel.example")).toBe(
      "https://tunnel.example"
    )
  })
})

describe("tunnelMcpUrl", () => {
  it("appends /mcp to an online URL without a trailing slash", () => {
    expect(tunnelMcpUrl({ ...online, url: "https://h.example/" })).toBe(
      "https://h.example/mcp"
    )
    expect(tunnelMcpUrl(online)).toBe(
      "https://ofi-ofo.tunnel.example/opentunnel/mcp"
    )
  })

  it("is null unless the tunnel is online with a URL", () => {
    expect(tunnelMcpUrl({ ...online, state: "offline" })).toBeNull()
    expect(tunnelMcpUrl({ ...online, url: null })).toBeNull()
  })
})

describe("statusForTunnelEvent", () => {
  it("marks connected events online and stamps the start time once", () => {
    const starting: TunnelStatus = {
      state: "starting",
      url: online.url,
      hostname: online.hostname,
      route: online.route,
      since: null,
      lastError: "boom",
    }
    expect(statusForTunnelEvent(starting, { type: "connected" }, 2000)).toEqual(
      {
        state: "online",
        url: online.url,
        hostname: online.hostname,
        route: online.route,
        since: 2000,
      }
    )
    expect(statusForTunnelEvent(online, { type: "connected" }, 3000)).toEqual(
      online
    )
  })

  it("marks disconnected and reconnecting events offline", () => {
    expect(
      statusForTunnelEvent(online, {
        type: "disconnected",
        reason: "bridge went away",
      })
    ).toEqual({
      state: "offline",
      url: online.url,
      hostname: online.hostname,
      route: online.route,
      since: 1000,
      lastError: "bridge went away",
    })
    expect(
      statusForTunnelEvent(
        { ...online, lastError: "bridge went away" },
        { type: "reconnecting", attempt: 2 }
      )
    ).toMatchObject({ state: "offline", lastError: "bridge went away" })
  })

  it("sets lastError on route conflicts without changing state", () => {
    expect(
      statusForTunnelEvent(online, {
        type: "route-conflict",
        routes: ["ofi-ofo"],
      })
    ).toEqual({
      ...online,
      lastError: "Route conflict: ofi-ofo",
    })
  })

  it("marks stopped and closed events offline", () => {
    expect(
      statusForTunnelEvent(online, { type: "stopped", error: "fatal" })
    ).toMatchObject({ state: "offline", lastError: "fatal" })
    expect(statusForTunnelEvent(online, { type: "closed" })).toMatchObject({
      state: "offline",
    })
  })

  it("ignores events that do not change the published state", () => {
    expect(statusForTunnelEvent(online, { type: "connecting" })).toBeNull()
    expect(
      statusForTunnelEvent(online, { type: "connection-opened" })
    ).toBeNull()
    expect(statusForTunnelEvent(online, { type: "something-else" })).toBeNull()
  })

  it("truncates long event errors", () => {
    const next = statusForTunnelEvent(online, {
      type: "disconnected",
      reason: "x".repeat(400),
    })
    expect(next?.lastError).toHaveLength(300)
  })
})

describe("tunnelErrorMessage", () => {
  it("reads Error messages and truncates them to 300 characters", () => {
    expect(tunnelErrorMessage(new Error("nope"))).toBe("nope")
    expect(tunnelErrorMessage("y".repeat(400))).toHaveLength(300)
    expect(tunnelErrorMessage(42)).toBe("42")
  })
})

const quietLog: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
}

function fakeSettings(tunnelEnabled: boolean): GatewaySettings {
  return {
    bind: "0.0.0.0",
    port: 7420,
    tunnelEnabled,
    tunnelPort: 7421,
    tunnelRoute: "ofi-ofo",
    publicUrl: "",
    tools: {},
    auditInputs: false,
    logLevel: "info",
  }
}

function fakeStore(settings: GatewaySettings): StoreApi {
  const state = { settings } as unknown as GatewayState
  return {
    path: "/tmp/gateway.json",
    snapshot: () => state,
    mutate: (fn) => fn(state),
  }
}

describe("createTunnel without a network", () => {
  it("stays disabled when the tunnel setting is off and stop is idempotent", async () => {
    const manager = createTunnel({
      store: fakeStore(fakeSettings(false)),
      profile: "ofi-ofo",
      log: quietLog,
    })
    await manager.start()
    expect(manager.status()).toEqual({
      state: "disabled",
      url: null,
      hostname: null,
      route: "ofi-ofo",
      since: null,
    })
    await manager.stop()
    await manager.stop()
    expect(manager.status().state).toBe("disabled")
  })
})

const starting: TunnelStatus = {
  state: "starting",
  url: null,
  hostname: null,
  route: "ofi-ofo",
  since: null,
}
const disabled: TunnelStatus = { ...starting, state: "disabled" }

function fakeTunnel(initial: TunnelStatus) {
  let current = initial
  const calls: string[] = []
  const tunnel: TunnelManager = {
    start: async () => {
      calls.push("start")
      current = starting
    },
    stop: async () => {
      calls.push("stop")
      current = disabled
    },
    status: () => current,
    onStatus: () => () => {},
  }
  return { tunnel, calls, current: () => current }
}

function routeHandler(method: string, path: string) {
  const route = tunnelRoutes.find(
    (candidate) => candidate.method === method && candidate.path === path
  )
  if (!route) throw new Error(`no route for ${method} ${path}`)
  return route.handler
}

describe("tunnel routes", () => {
  it("reports status, tunnel settings and the MCP URL", async () => {
    const fake = fakeTunnel({ ...online, url: "https://h.example/" })
    const settings = fakeSettings(true)
    settings.publicUrl = "https://proxy.example"
    const ctx = {
      app: { tunnel: fake.tunnel, store: fakeStore(settings) },
    } as unknown as RouteContext
    const res = (await routeHandler("GET", "/api/tunnel")(ctx)) as Response
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      status: { ...online, url: "https://h.example/" },
      settings: {
        tunnelEnabled: true,
        tunnelRoute: "ofi-ofo",
        tunnelPort: 7421,
        publicUrl: "https://proxy.example",
      },
      mcpUrl: "https://h.example/mcp",
    })
  })

  it("enables the tunnel and answers 202 on start", async () => {
    const fake = fakeTunnel(disabled)
    const settings = fakeSettings(false)
    const ctx = {
      app: { tunnel: fake.tunnel, store: fakeStore(settings) },
    } as unknown as RouteContext
    const res = (await routeHandler(
      "POST",
      "/api/tunnel/start"
    )(ctx)) as Response
    expect(res.status).toBe(202)
    expect(settings.tunnelEnabled).toBe(true)
    expect(fake.calls).toEqual(["start"])
    expect(await res.json()).toEqual({ status: starting })
  })

  it("disables the tunnel and awaits stop", async () => {
    const fake = fakeTunnel(online)
    const settings = fakeSettings(true)
    const ctx = {
      app: { tunnel: fake.tunnel, store: fakeStore(settings) },
    } as unknown as RouteContext
    const res = (await routeHandler(
      "POST",
      "/api/tunnel/stop"
    )(ctx)) as Response
    expect(res.status).toBe(200)
    expect(settings.tunnelEnabled).toBe(false)
    expect(fake.calls).toEqual(["stop"])
    expect(await res.json()).toEqual({ status: disabled })
  })

  it("stops before starting on restart and answers 202", async () => {
    const fake = fakeTunnel(online)
    const settings = fakeSettings(false)
    const ctx = {
      app: { tunnel: fake.tunnel, store: fakeStore(settings) },
    } as unknown as RouteContext
    const res = (await routeHandler(
      "POST",
      "/api/tunnel/restart"
    )(ctx)) as Response
    expect(res.status).toBe(202)
    expect(settings.tunnelEnabled).toBe(true)
    expect(fake.calls).toEqual(["stop", "start"])
    expect(await res.json()).toEqual({ status: starting })
  })
})
