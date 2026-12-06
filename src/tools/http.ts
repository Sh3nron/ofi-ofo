import type { ToolDefinition } from "../types.ts"
import {
  ToolInputError,
  num,
  numberProperty,
  objectProperty,
  record,
  schema,
  str,
  stringProperty,
} from "./validate.ts"

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const

type HttpMethod = (typeof METHODS)[number]

const DEFAULT_TIMEOUT_MS = 15000
const MAX_TIMEOUT_MS = 120000
const DEFAULT_MAX_BYTES = 65536
const MAX_BYTES = 262144
const MAX_URL_LENGTH = 2000
const MAX_HEADERS = 30
const MAX_HEADER_VALUE_LENGTH = 1000
const MAX_HEADERS_TOTAL_LENGTH = 4000
const HEADER_NAME_PATTERN = /^[A-Za-z0-9-]{1,64}$/
const DEFAULT_ACCEPT = "application/json, text/plain, */*"

const BLOCKED_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.google.internal.",
])

/**
 * Parse and guard a URL for `http_request`. Only http/https URLs without
 * embedded credentials or an explicit port 0 are allowed, and cloud
 * metadata hosts are blocked. Private and LAN addresses are allowed on
 * purpose: reaching them is the point of the tool.
 */
export function assertHttpUrl(value: string): URL {
  if (typeof value !== "string") {
    throw new ToolInputError("url must be a string")
  }
  const raw = value.trim()
  if (!raw) throw new ToolInputError("url is required")
  if (raw.length > MAX_URL_LENGTH) {
    throw new ToolInputError(`url must be at most ${MAX_URL_LENGTH} characters`)
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ToolInputError("url must be a valid http:// or https:// URL")
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ToolInputError("url must use http or https")
  }
  if (url.username || url.password) {
    throw new ToolInputError("url must not contain a username or password")
  }
  const hostname = url.hostname.toLowerCase()
  const unrooted = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname
  if (!hostname || BLOCKED_HOSTS.has(hostname) || BLOCKED_HOSTS.has(unrooted)) {
    throw new ToolInputError("url host is not allowed")
  }
  if (url.port !== "" && Number(url.port) === 0) {
    throw new ToolInputError("url port must not be 0")
  }
  return url
}

/**
 * Validate caller-supplied headers: at most 30 entries, token-ish names,
 * values up to 1000 characters and 4000 characters in total.
 */
export function assertHttpHeaders(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {}
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ToolInputError("headers must be an object")
  }
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > MAX_HEADERS) {
    throw new ToolInputError(`headers must have at most ${MAX_HEADERS} entries`)
  }
  const headers: Record<string, string> = {}
  let total = 0
  for (const [name, rawValue] of entries) {
    if (!HEADER_NAME_PATTERN.test(name)) {
      throw new ToolInputError("headers contains an invalid header name")
    }
    if (typeof rawValue !== "string") {
      throw new ToolInputError(`headers.${name} must be a string`)
    }
    const headerValue = rawValue.trim()
    if (headerValue.length > MAX_HEADER_VALUE_LENGTH) {
      throw new ToolInputError(
        `headers.${name} must be at most ${MAX_HEADER_VALUE_LENGTH} characters`
      )
    }
    if (/[\r\n\0]/.test(headerValue)) {
      throw new ToolInputError(`headers.${name} contains invalid characters`)
    }
    total += name.length + headerValue.length
    if (total > MAX_HEADERS_TOTAL_LENGTH) {
      throw new ToolInputError(
        `headers must be at most ${MAX_HEADERS_TOTAL_LENGTH} characters in total`
      )
    }
    headers[name] = headerValue
  }
  return headers
}

function withDefaultAccept(
  callerHeaders: Record<string, string>
): Record<string, string> {
  const headers = { ...callerHeaders }
  const hasAccept = Object.keys(headers).some(
    (name) => name.toLowerCase() === "accept"
  )
  if (!hasAccept) headers.accept = DEFAULT_ACCEPT
  return headers
}

function getHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== "object") return undefined
  const get = (headers as { get?: unknown }).get
  if (typeof get === "function") {
    const value = (get as (this: unknown, name: string) => unknown).call(
      headers,
      name
    )
    return typeof value === "string" && value ? value : undefined
  }
  for (const [key, value] of Object.entries(
    headers as Record<string, unknown>
  )) {
    if (key.toLowerCase() !== name) continue
    if (typeof value === "string" && value) return value
    if (Array.isArray(value)) {
      const joined = value
        .filter((item): item is string => typeof item === "string")
        .join(", ")
      return joined || undefined
    }
  }
  return undefined
}

interface ChunkReader {
  read(): Promise<{ done: boolean; value?: unknown }>
  cancel(): Promise<unknown>
}

function asChunkReader(body: unknown): ChunkReader | null {
  if (!body || typeof body !== "object") return null
  const getReader = (body as { getReader?: unknown }).getReader
  if (typeof getReader !== "function") return null
  return (getReader as (this: unknown) => ChunkReader).call(body)
}

async function readBodyLimited(
  response: Response,
  maxBytes: number
): Promise<{ body: string; truncated: boolean }> {
  const encoder = new TextEncoder()
  const reader = asChunkReader(response.body)
  if (reader) {
    const chunks: Uint8Array[] = []
    let kept = 0
    let truncated = false
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined || value === null) continue
      const chunk =
        value instanceof Uint8Array
          ? value
          : encoder.encode(typeof value === "string" ? value : String(value))
      if (chunk.byteLength === 0) continue
      if (kept + chunk.byteLength > maxBytes) {
        truncated = true
        const keep = maxBytes - kept
        if (keep > 0) {
          chunks.push(chunk.slice(0, keep))
          kept += keep
        }
        try {
          await reader.cancel()
        } catch {
          // The response is already being abandoned as truncated.
        }
        break
      }
      chunks.push(chunk)
      kept += chunk.byteLength
    }
    const bytes = new Uint8Array(kept)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { body: new TextDecoder().decode(bytes), truncated }
  }

  const rawBody: unknown = response.body
  const text =
    typeof rawBody === "string"
      ? rawBody
      : typeof response.text === "function"
        ? await response.text()
        : ""
  const encoded = encoder.encode(text)
  if (encoded.byteLength <= maxBytes) return { body: text, truncated: false }
  return {
    body: new TextDecoder().decode(encoded.slice(0, maxBytes)),
    truncated: true,
  }
}

export const tools: ToolDefinition[] = [
  {
    name: "http_request",
    title: "Call a web address",
    description:
      "Make an HTTP or HTTPS request from the gateway to a URL, for example " +
      "a router, printer or NAS admin API that has no dedicated tool. " +
      "Private and LAN addresses are allowed; cloud metadata endpoints are " +
      "blocked, and redirects are not followed, so retry a redirected " +
      "address explicitly if needed. GET and HEAD read state. This tool is " +
      "classified as a write tool overall because POST, PUT, PATCH and " +
      "DELETE can change real device state, so check the target and " +
      "method before using them. It returns the status, content type and " +
      "a size-capped body for every response, including errors, and it " +
      "sends no cookies unless the caller provides a cookie header.",
    effect: "write",
    tags: ["system", "http"],
    inputSchema: schema(
      {
        url: stringProperty(
          "Full http:// or https:// URL to request. Private/LAN addresses are allowed; cloud metadata hosts and embedded credentials are blocked.",
          { maxLength: MAX_URL_LENGTH }
        ),
        method: stringProperty(
          "HTTP method (default GET). Non-GET/HEAD methods can change state on the target device.",
          { enum: [...METHODS] }
        ),
        headers: objectProperty(
          "Extra request headers, name to string value. An accept header is added when not provided; cookies are sent only if passed here.",
          { additionalProperties: { type: "string" } }
        ),
        body: stringProperty(
          "Optional request body text. Only for methods other than GET and HEAD."
        ),
        timeoutMs: numberProperty(
          `Request timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS})`,
          { minimum: 1 }
        ),
        maxBytes: numberProperty(
          `Maximum response body bytes to return (default ${DEFAULT_MAX_BYTES}, maximum ${MAX_BYTES}); longer bodies are truncated.`,
          { minimum: 0, maximum: MAX_BYTES }
        ),
      },
      ["url"]
    ),
    async run(ctx, input) {
      const url = assertHttpUrl(str(input, "url", { max: MAX_URL_LENGTH }))
      const method = str(input, "method", {
        fallback: "GET",
        values: METHODS,
      }) as HttpMethod
      const timeoutMs = Math.min(
        MAX_TIMEOUT_MS,
        num(input, "timeoutMs", {
          fallback: DEFAULT_TIMEOUT_MS,
          integer: true,
          min: 1,
        })
      )
      const maxBytes = Math.min(
        MAX_BYTES,
        num(input, "maxBytes", {
          fallback: DEFAULT_MAX_BYTES,
          integer: true,
          min: 0,
        })
      )
      const callerHeaders = assertHttpHeaders(
        record(input, "headers", { required: false, maxKeys: MAX_HEADERS })
      )
      const headers = withDefaultAccept(callerHeaders)

      let body: string | undefined
      if (input.body !== undefined && input.body !== null) {
        if (typeof input.body !== "string") {
          throw new ToolInputError("body must be a string")
        }
        body = input.body
      }
      if ((method === "GET" || method === "HEAD") && body) {
        throw new ToolInputError(`${method} requests must not have a body`)
      }

      const fetchFn = ctx?.fetch ?? globalThis.fetch
      if (typeof fetchFn !== "function") {
        throw new Error("http_request has no fetch implementation")
      }
      const response = await fetchFn(url, {
        method,
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        ...(body !== undefined && method !== "GET" && method !== "HEAD"
          ? { body }
          : {}),
      })

      const contentType = getHeader(response.headers, "content-type")
      const ok =
        typeof response.ok === "boolean"
          ? response.ok
          : response.status >= 200 && response.status < 300
      const responseHeaders = contentType ? { "content-type": contentType } : {}

      if (method === "HEAD") {
        return {
          status: response.status,
          ok,
          headers: responseHeaders,
          body: "",
          truncated: false,
        }
      }

      const { body: text, truncated } = await readBodyLimited(
        response,
        maxBytes
      )
      return {
        status: response.status,
        ok,
        headers: responseHeaders,
        body: text,
        truncated,
      }
    },
  },
]
