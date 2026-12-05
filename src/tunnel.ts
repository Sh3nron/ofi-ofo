import type {
  OpenTunnelConnection,
  OpenTunnelPromiseClient,
} from "@opentunnel/client"
import type { Logger, StoreApi, TunnelManager, TunnelStatus } from "./types.ts"

export interface TunnelOptions {
  store: StoreApi
  /** Stable per-install profile so the tunnel hostname survives restarts. */
  profile: string
  log: Logger
}

/** The slice of an OpenTunnel client event the status mapping reads. */
export interface TunnelEventLike {
  type: string
  reason?: string
  error?: string
  routes?: readonly string[]
  attempt?: number
}

/** An error's message, capped so a status never carries a pasted log line. */
export function tunnelErrorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300)
}

/**
 * The public URL for a route: the SDK's own URL when it has one, otherwise
 * `https://<hostname>` built from the tunnel hostname.
 */
export function tunnelPublicUrl(
  urls: Readonly<Record<string, string>> | null | undefined,
  route: string,
  hostname: string
): string {
  return urls?.[route] || `https://${hostname}`
}

/** The MCP URL to hand an agent, or null while the tunnel is not online. */
export function tunnelMcpUrl(status: TunnelStatus): string | null {
  return status.state === "online" && status.url
    ? `${status.url.replace(/\/$/, "")}/mcp`
    : null
}

function offlineStatus(
  current: TunnelStatus,
  lastError: string | undefined
): TunnelStatus {
  return {
    state: "offline",
    url: current.url,
    hostname: current.hostname,
    route: current.route,
    since: current.since,
    ...(lastError ? { lastError } : {}),
  }
}

/**
 * Map one OpenTunnel event onto a new status. Returns null for events that
 * do not change the published state (per-visitor connection events, the
 * `connecting` notice, and anything unrecognised). Pure: the caller owns
 * `now` so tests can pin the timestamps.
 */
export function statusForTunnelEvent(
  current: TunnelStatus,
  event: TunnelEventLike,
  now = Date.now()
): TunnelStatus | null {
  switch (event.type) {
    case "connected":
      return {
        state: "online",
        url: current.url,
        hostname: current.hostname,
        route: current.route,
        since: current.since ?? now,
      }
    case "disconnected":
      return offlineStatus(
        current,
        event.reason
          ? event.reason.slice(0, 300)
          : event.error
            ? event.error.slice(0, 300)
            : current.lastError
      )
    case "reconnecting": {
      const fromEvent = event.error ?? event.reason
      return offlineStatus(
        current,
        fromEvent ? fromEvent.slice(0, 300) : current.lastError
      )
    }
    case "route-conflict": {
      const routes = event.routes?.filter(Boolean) ?? []
      const lastError = (
        routes.length > 0
          ? `Route conflict: ${routes.join(", ")}`
          : "Route conflict"
      ).slice(0, 300)
      return { ...current, lastError }
    }
    case "stopped":
    case "closed": {
      const fromEvent = event.error ?? event.reason
      return offlineStatus(
        current,
        fromEvent ? fromEvent.slice(0, 300) : current.lastError
      )
    }
    default:
      return null
  }
}

/**
 * Publishes the loopback MCP listener through OpenTunnel. The SDK is loaded
 * dynamically so importing this module (and the tests) never touches the
 * network or the SDK's startup code.
 */
export function createTunnel(options: TunnelOptions): TunnelManager {
  let status: TunnelStatus = {
    state: "disabled",
    url: null,
    hostname: null,
    route: options.store.snapshot().settings.tunnelRoute,
    since: null,
  }
  let client: OpenTunnelPromiseClient | null = null
  let connection: OpenTunnelConnection | null = null
  let controller: AbortController | null = null
  // Bumped on every start/stop. Background watchers and in-flight connects
  // from an older generation must not publish over the newer state.
  let generation = 0
  const listeners = new Set<(next: TunnelStatus) => void>()

  const publish = (next: TunnelStatus) => {
    status = next
    for (const listener of listeners) {
      try {
        listener(next)
      } catch {
        // A broken listener must not break the tunnel or other listeners.
      }
    }
  }

  /** Abort, close and dispose whatever is running. Safe to call repeatedly. */
  const closeConnection = async () => {
    const oldController = controller
    const oldConnection = connection
    const oldClient = client
    controller = null
    connection = null
    client = null
    oldController?.abort()
    if (oldConnection) await oldConnection.close?.().catch(() => {})
    if (oldClient) await oldClient.dispose?.().catch(() => {})
  }

  const watchConnection = (
    active: OpenTunnelConnection,
    activeGeneration: number
  ) => {
    void (async () => {
      try {
        for await (const event of active.events) {
          if (activeGeneration !== generation) return
          const next = statusForTunnelEvent(status, event)
          if (next) publish(next)
        }
      } catch (error) {
        if (activeGeneration !== generation) return
        publish(offlineStatus(status, tunnelErrorMessage(error)))
      }
    })()
    if (active.closed) {
      void (async () => {
        try {
          await active.closed
        } catch (error) {
          if (activeGeneration !== generation) return
          publish(offlineStatus(status, tunnelErrorMessage(error)))
          return
        }
        if (activeGeneration !== generation) return
        publish(offlineStatus(status, status.lastError))
      })()
    }
  }

  return {
    async start() {
      const settings = options.store.snapshot().settings
      const route = settings.tunnelRoute
      const activeGeneration = ++generation
      if (!settings.tunnelEnabled) {
        publish({
          state: "disabled",
          url: null,
          hostname: null,
          route,
          since: null,
        })
        await closeConnection()
        return
      }
      // Publish synchronously, before any await, so a fire-and-forget
      // start already reads as "starting" to its caller. The previous
      // connection (if any) is stopped before the new one connects.
      publish({
        state: "starting",
        url: null,
        hostname: null,
        route,
        since: null,
      })
      await closeConnection()
      if (activeGeneration !== generation) return

      const activeController = new AbortController()
      controller = activeController
      try {
        const sdk = await import("@opentunnel/client")
        if (
          activeGeneration !== generation ||
          activeController.signal.aborted
        ) {
          return
        }
        const activeClient = sdk.create()
        client = activeClient
        const activeConnection = await activeClient.tunnel.connect({
          profile: options.profile,
          routes: {
            [settings.tunnelRoute]: `127.0.0.1:${settings.tunnelPort}`,
          },
          signal: activeController.signal,
        })
        if (
          activeGeneration !== generation ||
          activeController.signal.aborted
        ) {
          await activeConnection.close?.().catch(() => {})
          return
        }
        connection = activeConnection
        const hostname = activeConnection.tunnel.hostname
        const url = tunnelPublicUrl(
          activeConnection.urls,
          settings.tunnelRoute,
          hostname
        )
        publish({
          state: "online",
          url,
          hostname,
          route,
          since: Date.now(),
        })
        watchConnection(activeConnection, activeGeneration)
        // Hostname and route only: never the tunnel identity or token.
        try {
          options.log.info("OpenTunnel connected", { hostname, route })
        } catch {
          // Logging must never take the tunnel down.
        }
      } catch (error) {
        if (
          activeGeneration !== generation ||
          activeController.signal.aborted
        ) {
          return
        }
        publish({
          state: "error",
          url: null,
          hostname: null,
          route,
          since: null,
          lastError: tunnelErrorMessage(error),
        })
      }
    },
    async stop() {
      generation++
      await closeConnection()
      publish({
        state: "disabled",
        url: null,
        hostname: null,
        route: status.route,
        since: null,
      })
    },
    status: () => status,
    onStatus(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
