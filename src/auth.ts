import type { IncomingMessage } from "node:http"
import {
  expectedToken,
  hashSecret,
  newId,
  randomToken,
  sha256,
  verifySecret,
} from "./crypto.ts"
import type { AgentKey, Caller, Session, StoreApi } from "./types.ts"

export const SESSION_COOKIE = "ofi_ofo_session"
export const KEY_PREFIX = "ofo_"
const SESSION_TTL_MS = 7 * 24 * 3600_000
const MAX_SESSIONS = 20
const TOUCH_AFTER_MS = 60_000
const TOUCH_SESSION_AFTER_MS = 60_000

export function parseCookies(
  header: string | undefined
): Record<string, string> {
  const cookies: Record<string, string> = {}
  if (!header) return cookies
  for (const part of header.split(";")) {
    const index = part.indexOf("=")
    if (index <= 0) continue
    const name = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (!name) continue
    try {
      cookies[name] = decodeURIComponent(value)
    } catch {
      // Ignore malformed cookies without rejecting the request.
    }
  }
  return cookies
}

export function sessionCookie(
  value: string,
  options: { secure: boolean; maxAge?: number }
): string {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${Math.floor((options.maxAge ?? SESSION_TTL_MS) / 1000)}`,
  ]
  if (options.secure) parts.push("Secure")
  return parts.join("; ")
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`
}

function isExpired(session: Session): boolean {
  return session.expiresAt <= Date.now()
}

/** The signed-in admin behind a cookie, if any. */
export function findSession(
  store: StoreApi,
  cookie: string | null
): Session | null {
  if (!cookie) return null
  const hash = sha256(cookie)
  const session = store
    .read("sessions")
    .find((candidate) => candidate.hash === hash)
  if (!session || isExpired(session)) return null
  const now = Date.now()
  if (!session.lastSeenAt || now - session.lastSeenAt > TOUCH_SESSION_AFTER_MS) {
    try {
      store.mutate((state) => {
        const current = state.sessions.find((s) => s.id === session.id)
        if (current) current.lastSeenAt = now
      })
    } catch {
      // Session activity tracking is best effort; a full disk must not sign
      // an owner out of a request that is otherwise authorized.
    }
  }
  return session
}

/** Creates a session and returns the raw cookie value exactly once. */
export function createSession(store: StoreApi): {
  cookie: string
  session: Session
} {
  const cookie = randomToken(32)
  const now = Date.now()
  const session: Session = {
    id: newId("session"),
    hash: sha256(cookie),
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
    lastSeenAt: now,
  }
  store.mutate((state) => {
    state.sessions = [
      ...state.sessions.filter((s) => !isExpired(s)),
      session,
    ].slice(-MAX_SESSIONS)
  })
  return { cookie, session }
}

export function destroySession(store: StoreApi, sessionId: string): void {
  store.mutate((state) => {
    state.sessions = state.sessions.filter((s) => s.id !== sessionId)
  })
}

/** Sign out every session except the current one; returns how many were dropped. */
export function destroyOtherSessions(store: StoreApi, sessionId: string): number {
  return store.mutate((state) => {
    const before = state.sessions.length
    state.sessions = state.sessions.filter((s) => s.id === sessionId)
    return before - state.sessions.length
  })
}

/** Token format: `ofo_<keyId>.<secret>`; the secret is stored only as a hash. */
export function parseApiKey(
  value: string
): { keyId: string; secret: string } | null {
  if (!value.startsWith(KEY_PREFIX)) return null
  const rest = value.slice(KEY_PREFIX.length)
  const dot = rest.indexOf(".")
  if (dot <= 0) return null
  return { keyId: rest.slice(0, dot), secret: rest.slice(dot + 1) }
}

export async function createAgentKey(
  store: StoreApi,
  input: {
    name: string
    role: "operator" | "viewer"
    tools: "*" | string[]
  }
): Promise<{ key: AgentKey; token: string }> {
  const id = newId("key")
  const secret = randomToken(24)
  const token = `${KEY_PREFIX}${id}.${secret}`
  const key: AgentKey = {
    id,
    name: input.name,
    prefix: `${KEY_PREFIX}${id}`,
    hash: await hashSecret(secret),
    role: input.role,
    tools: input.tools,
    createdAt: Date.now(),
  }
  store.mutate((state) => {
    state.keys = [...state.keys, key]
  })
  return { key, token }
}

export function revokeAgentKey(store: StoreApi, keyId: string): boolean {
  let found = false
  store.mutate((state) => {
    state.keys = state.keys.map((key) => {
      if (key.id !== keyId) return key
      found = true
      return { ...key, revokedAt: key.revokedAt ?? Date.now() }
    })
  })
  return found
}

/**
 * Replace a key's secret without changing its id or grants. The old token
 * stops verifying as soon as the new hash is stored. Returns `"revoked"` when
 * the key exists but is revoked, and null when it does not exist.
 */
export async function rotateAgentKey(
  store: StoreApi,
  keyId: string
): Promise<{ key: AgentKey; token: string } | "revoked" | null> {
  const existing = store.read("keys").find((key) => key.id === keyId)
  if (!existing) return null
  if (existing.revokedAt) return "revoked"
  const secret = randomToken(24)
  const token = `${KEY_PREFIX}${keyId}.${secret}`
  const hash = await hashSecret(secret)
  const updated = store.mutate((state) => {
    const index = state.keys.findIndex((key) => key.id === keyId)
    if (index < 0) return null
    if (state.keys[index].revokedAt) return "revoked"
    const key: AgentKey = { ...state.keys[index], hash }
    state.keys[index] = key
    return key
  })
  if (updated === "revoked") return "revoked"
  if (!updated) return null
  return { key: updated, token }
}

/** Verify a bearer token. Returns the key on success, null otherwise. */
export async function verifyAgentKey(
  store: StoreApi,
  token: string
): Promise<AgentKey | null> {
  const parsed = parseApiKey(token)
  if (!parsed) return null
  const findKey = () =>
    store.read("keys").find((candidate) => candidate.id === parsed.keyId)
  const key = findKey()
  if (!key || key.revokedAt) return null
  const ok = await verifySecret(parsed.secret, key.hash)
  if (!ok) return null
  // Verification yields to the event loop. Read current policy and revocation
  // state before accepting the credential.
  const current = findKey()
  if (!current || current.revokedAt || current.hash !== key.hash) return null
  const now = Date.now()
  if (!current.lastUsedAt || now - current.lastUsedAt > TOUCH_AFTER_MS) {
    store.mutate((state) => {
      state.keys = state.keys.map((candidate) =>
        candidate.id === key.id ? { ...candidate, lastUsedAt: now } : candidate
      )
    })
  }
  return current
}

export function callerForSession(session: Session): Caller {
  return {
    kind: "session",
    sessionId: session.id,
    role: "admin",
    label: "dashboard",
  }
}

export function callerForKey(key: AgentKey): Caller {
  return {
    kind: "key",
    keyId: key.id,
    name: key.name,
    role: key.role,
    tools: key.tools,
    label: key.name,
  }
}

/**
 * Resolve a cookie session or a bearer key. A bearer wins when both are
 * present, so a key's narrower scope is never widened by a stale cookie.
 */
export async function resolveCaller(
  req: IncomingMessage,
  store: StoreApi,
  cookies: Record<string, string>
): Promise<Caller> {
  const bearer = expectedToken(req.headers.authorization)
  if (bearer) {
    const key = await verifyAgentKey(store, bearer)
    if (key) return callerForKey(key)
    return { kind: "anonymous", label: "unknown key" }
  }
  const cookie = cookies[SESSION_COOKIE]
  const session = findSession(store, cookie ?? null)
  if (session) return callerForSession(session)
  return { kind: "anonymous", label: "anonymous" }
}

/** Small fixed-window limiter for login and key attempts. */
export class RateLimiter {
  #hits = new Map<string, { count: number; resetAt: number }>()
  readonly limit: number
  readonly windowMs: number

  constructor(limit = 10, windowMs = 60_000) {
    this.limit = limit
    this.windowMs = windowMs
  }

  allow(key: string): boolean {
    const now = performance.now()
    // Each window is inserted in expiry order and hits don't extend it.
    for (const [expiredKey, entry] of this.#hits) {
      if (entry.resetAt > now) break
      this.#hits.delete(expiredKey)
    }
    const current = this.#hits.get(key)
    if (!current) {
      this.#hits.set(key, { count: 1, resetAt: now + this.windowMs })
      return true
    }
    if (current.count >= this.limit) return false
    current.count += 1
    return true
  }

  reset(key: string): void {
    this.#hits.delete(key)
  }
}

export function clientAddress(req: IncomingMessage): string {
  // The tunnel forwards from loopback and does not add headers, and the
  // tunnel listener never serves the dashboard. For the LAN listener the
  // socket address is the only value worth trusting.
  return req.socket.remoteAddress ?? "unknown"
}

/** Secure cookies whenever the browser is on TLS (or behind a TLS proxy). */
export function requestIsSecure(req: IncomingMessage): boolean {
  const proto = req.headers["x-forwarded-proto"]
  if (typeof proto === "string" && proto.split(",")[0].trim() === "https") {
    return true
  }
  return Boolean((req.socket as { encrypted?: boolean }).encrypted)
}
