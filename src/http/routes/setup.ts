import {
  RateLimiter,
  SESSION_COOKIE,
  clientAddress,
  createSession,
  findSession,
  parseCookies,
  requestIsSecure,
  sessionCookie,
} from "../../auth.ts"
import { hashSecret, sameSecret, verifySecret } from "../../crypto.ts"
import { fail, json } from "../http.ts"
import type { Route, RouteContext } from "../http.ts"
import { isValidPassword, isValidUsername } from "./auth.ts"

const loginLimiter = new RateLimiter(8, 60_000)

export function isLoopbackAddress(address: string): boolean {
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1"
  )
}

function bodyRecord(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return {}
  return body as Record<string, unknown>
}

function cookieValue(ctx: RouteContext): string | null {
  return (
    ctx.cookies[SESSION_COOKIE] ??
    parseCookies(ctx.req.headers.cookie)[SESSION_COOKIE] ??
    null
  )
}

export const setupRoutes: Route[] = [
  {
    method: "GET",
    path: "/api/setup",
    auth: "public",
    handler(ctx) {
      const state = ctx.app.store.snapshot()
      const needsSetup = !state.admin
      const session = findSession(ctx.app.store, cookieValue(ctx))
      const needsLogin = Boolean(state.admin) && !session
      const data: {
        needsSetup: boolean
        needsLogin: boolean
        setupToken?: string
      } = { needsSetup, needsLogin }
      if (
        needsSetup &&
        !ctx.tunnel &&
        isLoopbackAddress(clientAddress(ctx.req))
      ) {
        const token = state.setupToken
        if (token && !token.usedAt) data.setupToken = token.token
      }
      return json(data)
    },
  },
  {
    method: "POST",
    path: "/api/setup",
    auth: "public",
    async handler(ctx) {
      const body = bodyRecord(ctx.body)
      const state = ctx.app.store.snapshot()
      if (state.admin) {
        return fail("Setup has already been completed.", 409)
      }
      const token = typeof body.token === "string" ? body.token : ""
      const expected = state.setupToken?.token ?? ""
      if (!expected || !sameSecret(token, expected)) {
        return fail("invalid setup token", 400)
      }
      const username = body.username
      if (!isValidUsername(username)) {
        return fail("Invalid username.", 400)
      }
      if (!isValidPassword(body.password)) {
        return fail("Password must be 10 to 200 characters.", 400)
      }
      const hash = await hashSecret(body.password)
      const now = Date.now()
      ctx.app.store.mutate((current) => {
        current.admin = { username, hash, createdAt: now }
        if (current.setupToken) current.setupToken.usedAt = now
      })
      const { cookie } = createSession(ctx.app.store)
      return json({ ok: true }, 200, {
        "set-cookie": sessionCookie(cookie, {
          secure: requestIsSecure(ctx.req),
        }),
      })
    },
  },
  {
    method: "POST",
    path: "/api/login",
    auth: "public",
    async handler(ctx) {
      const body = bodyRecord(ctx.body)
      const username = typeof body.username === "string" ? body.username : ""
      const password = typeof body.password === "string" ? body.password : ""
      const limiterKey = `${clientAddress(ctx.req)}:${username}`
      if (!loginLimiter.allow(limiterKey)) {
        return fail("Too many attempts. Wait a minute.", 429)
      }
      const admin = ctx.app.store.snapshot().admin
      const passwordOk = admin
        ? await verifySecret(password, admin.hash)
        : false
      if (!admin || username !== admin.username || !passwordOk) {
        return fail("Wrong username or password.", 401)
      }
      loginLimiter.reset(limiterKey)
      const { cookie } = createSession(ctx.app.store)
      return json({ ok: true }, 200, {
        "set-cookie": sessionCookie(cookie, {
          secure: requestIsSecure(ctx.req),
        }),
      })
    },
  },
]
