import { json, noContent } from "../http.ts"
import type { Route } from "../http.ts"
import { dispatch } from "../../mcp/server.ts"

/**
 * Stateless Streamable HTTP MCP endpoint at /mcp. No session id is issued and
 * there is no server-initiated stream, so GET is 405 and DELETE is a no-op
 * 204 for clients that try to terminate a session they were never given.
 */
export const mcpRoutes: Route[] = [
  {
    method: "POST",
    path: "/mcp",
    auth: "key",
    handler: async (ctx) => {
      const { status, payload } = await dispatch(ctx.body, {
        caller: ctx.caller,
        tunnel: ctx.tunnel,
        app: ctx.app,
      })
      if (payload === null) return new Response(null, { status })
      return json(payload, status)
    },
  },
  {
    method: "GET",
    path: "/mcp",
    auth: "key",
    handler: () =>
      json({ error: "Method not allowed" }, 405, { allow: "POST, DELETE" }),
  },
  {
    method: "DELETE",
    path: "/mcp",
    auth: "key",
    handler: () => noContent(),
  },
]
