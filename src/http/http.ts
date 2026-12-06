import type { IncomingMessage, ServerResponse } from "node:http"
import type { App } from "../app.ts"
import type { Caller } from "../types.ts"

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
export type RouteAuth = "public" | "session" | "key" | "desktop-pair" | "desktop-device"

export interface RouteContext {
  req: IncomingMessage
  res: ServerResponse
  url: URL
  params: Record<string, string>
  body: unknown
  cookies: Record<string, string>
  caller: Caller
  desktopDeviceId?: string
  app: App
  /** True on the loopback listener exposed through OpenTunnel. */
  tunnel: boolean
}

export interface Route {
  method: HttpMethod
  /** `:name` segments become `ctx.params.name`. */
  path: string
  auth: RouteAuth
  handler(ctx: RouteContext): Promise<Response | void> | Response | void
}

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
}

export function json(
  data: unknown,
  status = 200,
  headers: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...SECURITY_HEADERS,
      ...headers,
    },
  })
}

export function text(
  body: string,
  status = 200,
  headers: Record<string, string> = {}
): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      ...SECURITY_HEADERS,
      ...headers,
    },
  })
}

export function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      ...SECURITY_HEADERS,
      "content-security-policy":
        "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    },
  })
}

export function noContent(): Response {
  return new Response(null, { status: 204, headers: SECURITY_HEADERS })
}

export function redirect(location: string, status = 303): Response {
  return new Response(null, {
    status,
    headers: { location, ...SECURITY_HEADERS },
  })
}

export function fail(
  message: string,
  status = 400,
  extra: Record<string, unknown> = {}
): Response {
  return json({ error: message, ...extra }, status)
}

export type ReadJsonResult =
  | { ok: true; value: unknown }
  | { ok: false; tooLarge: boolean; aborted?: boolean }

/**
 * Read a JSON body with a hard 1 MB cap. Empty bodies become undefined.
 *
 * A declared Content-Length above the cap is refused without reading. For a
 * chunked or undeclared body, the request is drained only a little past the
 * cap so the 413 can be written; if the body keeps coming, reading stops and
 * `aborted` tells the caller to destroy the request after the response is
 * flushed. That bounds an unauthenticated endless-body stream on the tunnel
 * listener instead of consuming it to the end.
 */
export async function readJson(
  req: IncomingMessage,
  limit = 1024 * 1024
): Promise<ReadJsonResult> {
  const declared = Number(req.headers["content-length"])
  if (Number.isFinite(declared) && declared > limit) {
    // Answer before reading. The caller sets `connection: close`, and Node
    // closes the socket even when the request body was never consumed.
    return { ok: false, tooLarge: true }
  }

  const drainAllowance = Math.min(limit, 1024 * 1024)
  return new Promise<ReadJsonResult>((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    let settled = false

    const cleanup = () => {
      req.off("data", onData)
      req.off("end", onEnd)
      req.off("error", onError)
      req.off("aborted", onAborted)
    }
    const settle = (result: ReadJsonResult) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }
    const onData = (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buffer.length
      if (size > limit) {
        tooLarge = true
        chunks.length = 0
        if (size > limit + drainAllowance) {
          req.pause()
          settle({ ok: false, tooLarge: true, aborted: true })
        }
        return
      }
      chunks.push(buffer)
    }
    const onEnd = () => {
      if (tooLarge) {
        settle({ ok: false, tooLarge: true })
        return
      }
      if (size === 0) {
        settle({ ok: true, value: undefined })
        return
      }
      try {
        settle({
          ok: true,
          value: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        })
      } catch {
        settle({ ok: false, tooLarge: false })
      }
    }
    const onError = () => settle({ ok: false, tooLarge: false })
    const onAborted = () => settle({ ok: false, tooLarge: false })

    if (req.readableEnded) {
      onEnd()
      return
    }
    req.on("data", onData)
    req.once("end", onEnd)
    req.once("error", onError)
    req.once("aborted", onAborted)
  })
}

/** Apply security headers to a response the runtime is about to send. */
export function harden(response: Response): Response {
  const headers = new Headers(response.headers)
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(name)) headers.set(name, value)
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
