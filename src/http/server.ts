import type { IncomingMessage, ServerResponse } from "node:http"
import type { App } from "../app.ts"
import { parseCookies, resolveCaller } from "../auth.ts"
import {
  fail,
  harden,
  json,
  readJson,
  text,
  type Route,
  type RouteContext,
} from "./http.ts"
import { serveStatic } from "./static.ts"

function matchPath(
  pattern: string,
  pathname: string
): Record<string, string> | null {
  const wanted = pattern.split("/").filter(Boolean)
  const actual = pathname.split("/").filter(Boolean)
  if (wanted.length !== actual.length) return null
  const params: Record<string, string> = {}
  for (let index = 0; index < wanted.length; index += 1) {
    const segment = wanted[index]
    const value = actual[index]
    if (segment.startsWith(":")) {
      if (!value) return null
      params[segment.slice(1)] = decodeURIComponent(value)
      continue
    }
    if (segment !== value) return null
  }
  return params
}

/** Which routes may exist at all on the publicly published listener. */
function tunnelRouteAllowed(route: Route): boolean {
  return (
    route.auth === "key" ||
    (route.auth === "public" && route.path === "/api/health")
  )
}

function allowed(
  route: Route,
  caller: Awaited<ReturnType<typeof resolveCaller>>,
  tunnel: boolean
): boolean {
  // The tunneled listener serves only the MCP endpoint and the key-authenticated
  // REST API. The dashboard, setup, login and sessions are LAN-only. Health is
  // the one exception, for container health checks.
  if (tunnel) {
    if (!tunnelRouteAllowed(route)) return false
    if (route.auth === "public") return true
    return caller.kind === "key" || caller.kind === "session"
  }
  if (route.auth === "public") return true
  if (route.auth === "key") {
    return caller.kind === "key" || caller.kind === "session"
  }
  if (caller.kind !== "session") return false
  return route.auth === "session" || caller.role === "admin"
}

async function send(res: ServerResponse, response: Response) {
  res.statusCode = response.status
  for (const [name, value] of response.headers) res.setHeader(name, value)
  const body = response.body ? Buffer.from(await response.arrayBuffer()) : null
  if (body) {
    res.setHeader("content-length", String(body.length))
    res.end(body)
  } else {
    res.end()
  }
}

export function requestHandler(
  app: App,
  tunnel: boolean
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const started = Date.now()
    let url: URL
    try {
      url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`)
    } catch {
      await send(res, fail("Bad request", 400))
      return
    }

    try {
      if (req.method === "OPTIONS") {
        res.statusCode = 204
        res.setHeader("allow", "GET, POST, PUT, PATCH, DELETE")
        res.end()
        return
      }

      let matched: { route: Route; params: Record<string, string> } | null =
        null
      for (const route of app.routes) {
        if (route.method !== req.method) continue
        const params = matchPath(route.path, url.pathname)
        if (params) {
          matched = { route, params }
          break
        }
      }

      if (!matched) {
        if (!tunnel && (req.method === "GET" || req.method === "HEAD")) {
          if (await serveStatic(req, res, url.pathname)) return
        }
        await send(res, fail("Not found", 404))
        return
      }

      // On the published listener, a route that does not belong there is
      // indistinguishable from one that does not exist.
      if (tunnel && !tunnelRouteAllowed(matched.route)) {
        await send(res, fail("Not found", 404))
        return
      }

      const caller =
        matched.route.auth === "public"
          ? { kind: "anonymous" as const, label: "anonymous" }
          : await resolveCaller(req, app.store)

      if (!allowed(matched.route, caller, tunnel)) {
        const unauthorized = caller.kind === "anonymous"
        await send(
          res,
          fail(
            unauthorized ? "Authentication is required." : "Not allowed.",
            unauthorized ? 401 : 403
          )
        )
        return
      }

      let body: unknown
      if (req.method !== "GET" && req.method !== "HEAD") {
        const read = await readJson(req)
        if (!read.ok) {
          await send(
            res,
            fail(
              read.tooLarge ? "Request body is too large." : "Invalid JSON.",
              read.tooLarge ? 413 : 400
            )
          )
          return
        }
        body = read.value
      }

      const ctx: RouteContext = {
        req,
        res,
        url,
        params: matched.params,
        body,
        cookies: parseCookies(req.headers.cookie),
        caller,
        app,
        tunnel,
      }

      const response = await matched.route.handler(ctx)
      if (response instanceof Response) {
        await send(res, harden(response))
      } else if (!res.writableEnded) {
        // A streaming handler (SSE) owns the response.
        if (!res.headersSent) await send(res, text("No content", 204))
      }
    } catch (error) {
      app.log.error("request failed", {
        path: url.pathname,
        method: req.method,
        error: error instanceof Error ? error.message : String(error),
      })
      if (!res.headersSent) {
        await send(res, json({ error: "Internal error" }, 500))
      } else {
        res.end()
      }
    } finally {
      app.log.debug("request", {
        method: req.method,
        path: url.pathname,
        ms: Date.now() - started,
      })
    }
  }
}
