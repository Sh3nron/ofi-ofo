import type { IncomingMessage, ServerResponse } from "node:http"
import type { App } from "../app.ts"
import { parseCookies, resolveCaller } from "../auth.ts"
import { expectedToken } from "../crypto.ts"
import {
  fail,
  harden,
  json,
  readJson,
  type Route,
  type RouteContext,
} from "./http.ts"
import { serveStatic } from "./static.ts"

function matchPath(
  wanted: string[],
  actual: string[]
): Record<string, string> | null {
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
function isDesktopAuth(route: Route): boolean {
  return route.auth === "desktop-pair" || route.auth === "desktop-device"
}

function tunnelRouteAllowed(route: Route): boolean {
  return (
    isDesktopAuth(route) ||
    route.auth === "key" ||
    (route.auth === "public" && route.path === "/api/health")
  )
}

function allowed(
  route: Route,
  caller: Awaited<ReturnType<typeof resolveCaller>>,
  tunnel: boolean
): boolean {
  if (route.auth === "public") return true
  if (route.auth === "key") {
    return caller.kind === "key" || (!tunnel && caller.kind === "session")
  }
  return caller.kind === "session"
}

async function send(
  res: ServerResponse,
  response: Response,
  head = false
) {
  res.statusCode = response.status
  for (const [name, value] of response.headers) res.setHeader(name, value)
  const body = response.body ? Buffer.from(await response.arrayBuffer()) : null
  if (body) {
    // HEAD mirrors the GET status and headers (including content-length)
    // without sending the body.
    res.setHeader("content-length", String(body.length))
    res.end(head ? undefined : body)
  } else {
    res.end()
  }
}

export function requestHandler(
  app: App,
  tunnel: boolean
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const byMethod = new Map<string, Array<{ route: Route; segments: string[] }>>()
  for (const route of app.routes) {
    if (tunnel ? !tunnelRouteAllowed(route) : isDesktopAuth(route)) continue
    const routes = byMethod.get(route.method) ?? []
    routes.push({ route, segments: route.path.split("/").filter(Boolean) })
    byMethod.set(route.method, routes)
  }

  return async (req, res) => {
    const head = req.method === "HEAD"
    let url: URL
    try {
      url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`)
    } catch {
      await send(res, fail("Bad request", 400), head)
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
      const segments = url.pathname.split("/").filter(Boolean)
      // HEAD mirrors GET when a route has no explicit HEAD handler.
      const methods = head ? ["HEAD", "GET"] : [req.method ?? ""]
      findRoute: for (const method of methods) {
        for (const { route, segments: pattern } of byMethod.get(method) ?? []) {
          const params = matchPath(pattern, segments)
          if (params) {
            matched = { route, params }
            break findRoute
          }
        }
      }

      if (!matched) {
        if (!tunnel && (req.method === "GET" || req.method === "HEAD")) {
          if (await serveStatic(req, res, url.pathname)) return
        }
        await send(res, fail("Not found", 404), head)
        return
      }

      const cookies = tunnel ? {} : parseCookies(req.headers.cookie)
      const desktopAuth = isDesktopAuth(matched.route)
      const desktopDeviceId = desktopAuth ? app.desktop.authenticate(
        expectedToken(req.headers.authorization),
        matched.route.auth === "desktop-pair",
      ) : null
      const caller =
        desktopAuth || matched.route.auth === "public"
          ? { kind: "anonymous" as const, label: "anonymous" }
          : await resolveCaller(req, app.store, cookies)

      if (desktopAuth ? !desktopDeviceId : !allowed(matched.route, caller, tunnel)) {
        const unauthorized = caller.kind === "anonymous"
        await send(
          res,
          fail(
            unauthorized ? "Authentication is required." : "Not allowed.",
            unauthorized ? 401 : 403
          ),
          head
        )
        return
      }

      if (head && matched.route.method === "GET" && matched.route.path === "/api/events") {
        // Do not open an SSE subscription for a bodyless HEAD request.
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        })
        res.end()
        return
      }

      let body: unknown
      if (req.method !== "GET" && req.method !== "HEAD") {
        const read = await readJson(req)
        if (!read.ok) {
          // A body that was refused before it was read cannot keep this
          // connection usable; say so instead of leaving a half-read request.
          if (read.tooLarge) res.setHeader("connection", "close")
          if (read.aborted) {
            // The body was still arriving when the drain allowance ran out.
            // Stop reading it and tear the request down once the 413 is
            // flushed (or immediately if the response cannot be written).
            const destroy = () => req.destroy()
            res.once("finish", destroy)
            res.once("close", destroy)
          }
          await send(
            res,
            fail(
              read.tooLarge ? "Request body is too large." : "Invalid JSON.",
              read.tooLarge ? 413 : 400
            ),
            head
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
        cookies,
        caller,
        ...(desktopDeviceId ? { desktopDeviceId } : {}),
        app,
        tunnel,
      }

      const response = await matched.route.handler(ctx)
      if (response instanceof Response) {
        await send(res, harden(response), head)
      } else if (!res.writableEnded) {
        // A streaming handler (SSE) owns the response.
        if (!res.headersSent) {
          await send(res, new Response(null, { status: 204 }), head)
        } else if (head) {
          res.end()
        }
      }
    } catch (error) {
      app.log.error("request failed", {
        path: url.pathname,
        method: req.method,
        error: error instanceof Error ? error.message : String(error),
      })
      if (!res.headersSent) {
        await send(res, json({ error: "Internal error" }, 500), head)
      } else {
        res.end()
      }
    }
  }
}
