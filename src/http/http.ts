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

/** Read a JSON body with a hard 1 MB cap. Empty bodies become undefined. */
export async function readJson(
  req: IncomingMessage,
  limit = 1024 * 1024
): Promise<{ ok: true; value: unknown } | { ok: false; tooLarge: boolean }> {
  const declared = Number(req.headers["content-length"])
  if (Number.isFinite(declared) && declared > limit) {
    // Answer before reading. The caller closes the connection after the 413.
    return { ok: false, tooLarge: true }
  }
  const chunks: Buffer[] = []
  let size = 0
  let tooLarge = false
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > limit) {
      // Keep draining the body so the 413 can still be written on this
      // socket; destroying the request here aborts the client instead.
      tooLarge = true
      chunks.length = 0
      continue
    }
    if (!tooLarge) chunks.push(buffer)
  }
  if (tooLarge) return { ok: false, tooLarge: true }
  if (size === 0) return { ok: true, value: undefined }
  try {
    return {
      ok: true,
      value: JSON.parse(Buffer.concat(chunks).toString("utf8")),
    }
  } catch {
    return { ok: false, tooLarge: false }
  }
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
