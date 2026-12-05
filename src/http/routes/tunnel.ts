import { json } from "../http.ts"
import type { Route } from "../http.ts"
import { tunnelMcpUrl } from "../../tunnel.ts"

export const tunnelRoutes: Route[] = [
  {
    method: "GET",
    path: "/api/tunnel",
    auth: "session",
    handler(ctx) {
      const status = ctx.app.tunnel.status()
      const settings = ctx.app.store.snapshot().settings
      return json({
        status,
        settings: {
          tunnelEnabled: settings.tunnelEnabled,
          tunnelRoute: settings.tunnelRoute,
          tunnelPort: settings.tunnelPort,
          publicUrl: settings.publicUrl,
        },
        mcpUrl: tunnelMcpUrl(status),
      })
    },
  },
  {
    method: "POST",
    path: "/api/tunnel/start",
    auth: "session",
    handler(ctx) {
      ctx.app.store.mutate((s) => {
        s.settings.tunnelEnabled = true
      })
      void ctx.app.tunnel.start()
      return json({ status: ctx.app.tunnel.status() }, 202)
    },
  },
  {
    method: "POST",
    path: "/api/tunnel/stop",
    auth: "session",
    async handler(ctx) {
      ctx.app.store.mutate((s) => {
        s.settings.tunnelEnabled = false
      })
      await ctx.app.tunnel.stop()
      return json({ status: ctx.app.tunnel.status() })
    },
  },
  {
    method: "POST",
    path: "/api/tunnel/restart",
    auth: "session",
    async handler(ctx) {
      ctx.app.store.mutate((s) => {
        s.settings.tunnelEnabled = true
      })
      await ctx.app.tunnel.stop()
      void ctx.app.tunnel.start()
      return json({ status: ctx.app.tunnel.status() }, 202)
    },
  },
]
