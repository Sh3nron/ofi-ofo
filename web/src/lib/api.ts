/**
 * Typed fetch client for the OFI OFO dashboard API.
 *
 * - Cookies are always same-origin (the session cookie is SameSite=Strict).
 * - JSON in, JSON out.
 * - A 401 outside the auth screens marks the session as expired and sends the
 *   person to /signin, remembering where they were (HIG: restore state).
 */

const SESSION_EXPIRED_KEY = "ofi-ofo:session-expired"
const LAST_ROUTE_KEY = "ofi-ofo:last-route"

const AUTH_PATHS = [
  "/api/login",
  "/api/setup",
  "/api/password",
  "/api/session",
  "/api/logout",
]

export class ApiError extends Error {
  readonly status: number
  readonly details: unknown

  constructor(message: string, status: number, details?: unknown) {
    super(message)
    this.name = "ApiError"
    this.status = status
    this.details = details
  }
}

export interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
  body?: unknown
  signal?: AbortSignal
  headers?: Record<string, string>
}

function readLastRoute(): string | null {
  try {
    return localStorage.getItem(LAST_ROUTE_KEY)
  } catch {
    return null
  }
}

function rememberCurrentRoute() {
  try {
    const path = `${window.location.pathname}${window.location.search}`
    if (path !== "/signin" && path !== "/setup") {
      localStorage.setItem(LAST_ROUTE_KEY, path)
    }
  } catch {
    /* storage can be unavailable in private modes */
  }
}

function handleUnauthorized(path: string) {
  if (AUTH_PATHS.some((authPath) => path.startsWith(authPath))) return
  rememberCurrentRoute()
  try {
    sessionStorage.setItem(SESSION_EXPIRED_KEY, "1")
  } catch {
    /* ignore */
  }
  if (window.location.pathname !== "/signin") {
    window.location.assign("/signin")
  }
}

async function parseBody(response: Response): Promise<unknown> {
  if (response.status === 204) return null
  const type = response.headers.get("content-type") ?? ""
  if (!type.includes("application/json")) return null
  try {
    return await response.json()
  } catch {
    return null
  }
}

function errorMessage(data: unknown, status: number): string {
  if (data && typeof data === "object") {
    const record = data as Record<string, unknown>
    if (typeof record.error === "string" && record.error) return record.error
    if (typeof record.message === "string" && record.message) return record.message
  }
  if (status === 401) return "Authentication is required."
  if (status === 403) return "You don't have access to this action."
  if (status === 404) return "That item no longer exists."
  if (status === 429) return "Too many attempts. Wait a moment and try again."
  if (status >= 500) return "The gateway couldn't complete that request. Try again."
  return `Request failed (${status}).`
}

export async function request<T>(
  path: string,
  options: RequestOptions = {}
): Promise<T> {
  const method = options.method ?? "GET"
  const headers: Record<string, string> = {
    accept: "application/json",
    ...options.headers,
  }
  let body: BodyInit | undefined
  if (options.body instanceof FormData) {
    body = options.body
  } else if (options.body !== undefined) {
    headers["content-type"] = "application/json"
    body = JSON.stringify(options.body)
  }

  let response: Response
  try {
    response = await fetch(path, {
      method,
      headers,
      body,
      credentials: "same-origin",
      signal: options.signal,
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error
    throw new ApiError(
      "Network error. Is the gateway reachable at this address?",
      0
    )
  }

  const data = await parseBody(response)
  if (!response.ok) {
    if (response.status === 401) handleUnauthorized(path)
    throw new ApiError(errorMessage(data, response.status), response.status, data)
  }
  return (data ?? {}) as T
}

export const api = {
  get: <T>(path: string, signal?: AbortSignal) => request<T>(path, { signal }),
  post: <T>(path: string, body?: unknown, signal?: AbortSignal) =>
    request<T>(path, { method: "POST", body, signal }),
  put: <T>(path: string, body?: unknown, signal?: AbortSignal) =>
    request<T>(path, { method: "PUT", body, signal }),
  patch: <T>(path: string, body?: unknown, signal?: AbortSignal) =>
    request<T>(path, { method: "PATCH", body, signal }),
  delete: <T>(path: string, body?: unknown, signal?: AbortSignal) =>
    request<T>(path, { method: "DELETE", body, signal }),
}

/* ── Shared API shapes ─────────────────────────────────────────────── */

export interface SetupInfo {
  needsSetup: boolean
  needsLogin: boolean
  setupToken?: string
}

export interface SessionInfo {
  username: string
  version: string
  startedAt: number
}

export interface WorkspaceRequestSummary {
  requestId: string
  targetId: string
  targetName: string | null
  hasRoot: boolean
  message: string
  requestedBy: string
  [key: string]: unknown
}

export function sessionExpired(): boolean {
  try {
    return sessionStorage.getItem(SESSION_EXPIRED_KEY) === "1"
  } catch {
    return false
  }
}

export function clearSessionExpired() {
  try {
    sessionStorage.removeItem(SESSION_EXPIRED_KEY)
  } catch {
    /* ignore */
  }
}

export function rememberRoute(route: string) {
  try {
    localStorage.setItem(LAST_ROUTE_KEY, route)
  } catch {
    /* ignore */
  }
}

/** Where to go after sign-in: the last dashboard route, or Overview. */
export function consumeReturnRoute(): string {
  const stored = readLastRoute()
  try {
    localStorage.removeItem(LAST_ROUTE_KEY)
  } catch {
    /* ignore */
  }
  if (!stored || stored === "/signin" || stored === "/setup") return "/overview"
  return stored
}

export function peekReturnRoute(): string {
  const stored = readLastRoute()
  return stored && stored !== "/signin" && stored !== "/setup" ? stored : "/overview"
}
