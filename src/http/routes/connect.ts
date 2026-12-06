import { networkInterfaces } from "node:os"
import type { GatewaySettings } from "../../types.ts"
import { tunnelMcpUrl } from "../../tunnel.ts"
import { json } from "../http.ts"
import type { Route } from "../http.ts"

function hostForUrl(value: string): string {
  return value.includes(":") && !value.startsWith("[") ? `[${value}]` : value
}

/** The best LAN address to hand a client on the same network. */
export function lanMcpHost(settings: Pick<GatewaySettings, "bind">): string {
  const bind = settings.bind.trim()
  if (bind !== "0.0.0.0" && bind !== "::" && bind !== "") {
    if (bind === "localhost") return "127.0.0.1"
    return hostForUrl(bind)
  }
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (!address.internal && address.family === "IPv4") return address.address
    }
  }
  return "127.0.0.1"
}

export function lanMcpUrl(
  settings: Pick<GatewaySettings, "bind" | "port">
): string {
  return `http://${lanMcpHost(settings)}:${settings.port}/mcp`
}

export const connectRoutes: Route[] = [
  {
    method: "GET",
    path: "/api/connect",
    auth: "session",
    handler(ctx) {
      const settings = ctx.app.store.read("settings")
      const publicUrl = settings.publicUrl.replace(/\/+$/, "")
      return json({
        lanMcpUrl: lanMcpUrl(settings),
        publicMcpUrl:
          tunnelMcpUrl(ctx.app.tunnel.status()) ??
          (publicUrl ? `${publicUrl}/mcp` : null),
        remoteAccessOn:
          settings.tunnelEnabled || settings.publicUrl.trim() !== "",
      })
    },
  },
]
