import type { ServerResponse } from "node:http"
import type { GatewayDeviceStatus } from "../protocol.ts"
import type { AuditEntry, TunnelStatus } from "../types.ts"
import type { WorkspaceRequestView } from "../workspace-requests.ts"

interface DashboardEvents {
  audit: AuditEntry
  status: { devices: GatewayDeviceStatus[] }
  tunnel: TunnelStatus
  requests: { count: number; requests: WorkspaceRequestView[] }
  keys: {
    count: number
    changed: "created" | "updated" | "revoked" | "restored" | "rotated" | "deleted"
  }
}

export class EventHub {
  #clients = new Set<ServerResponse>()
  #timer: NodeJS.Timeout

  constructor() {
    this.#timer = setInterval(() => this.#broadcast(": ping\n\n"), 20_000)
    this.#timer.unref()
  }

  subscribe(res: ServerResponse): void {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    })
    this.#clients.add(res)
    res.once("close", () => this.#clients.delete(res))
    res.write("retry: 3000\n\n")
  }

  publish<K extends keyof DashboardEvents>(type: K, data: DashboardEvents[K]): void {
    if (this.#clients.size === 0) return
    this.#broadcast(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)
  }

  /** Send one event to a single stream (used for the initial snapshot). */
  send<K extends keyof DashboardEvents>(
    res: ServerResponse,
    type: K,
    data: DashboardEvents[K]
  ): void {
    if (!res.writableEnded) {
      res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)
    }
  }

  #broadcast(payload: string): void {
    for (const client of this.#clients) {
      if (!client.writableEnded && !client.writableNeedDrain) {
        client.write(payload)
        continue
      }
      // Let EventSource reconnect rather than queueing updates for a stalled client.
      this.#clients.delete(client)
      client.destroy()
    }
  }

  close(): void {
    clearInterval(this.#timer)
    for (const client of this.#clients) client.end()
    this.#clients.clear()
  }
}
