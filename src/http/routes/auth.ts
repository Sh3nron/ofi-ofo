import { clearSessionCookie, destroySession } from "../../auth.ts"
import { hashSecret, verifySecret } from "../../crypto.ts"
import { fail, json } from "../http.ts"
import type { Route } from "../http.ts"

export function isValidUsername(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9._-]{2,40}$/.test(value)
}

export function isValidPassword(value: unknown): value is string {
  return typeof value === "string" && value.length >= 10 && value.length <= 200
}

function bodyRecord(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return {}
  return body as Record<string, unknown>
}

export const authRoutes: Route[] = [
  {
    method: "POST",
    path: "/api/logout",
    auth: "session",
    handler(ctx) {
      if (ctx.caller.kind === "session") {
        destroySession(ctx.app.store, ctx.caller.sessionId)
      }
      return json({ ok: true }, 200, { "set-cookie": clearSessionCookie() })
    },
  },
  {
    method: "GET",
    path: "/api/session",
    auth: "session",
    handler(ctx) {
      const admin = ctx.app.store.snapshot().admin
      if (!admin) return fail("Authentication is required.", 401)
      return json({
        username: admin.username,
        version: ctx.app.version,
        startedAt: ctx.app.startedAt,
      })
    },
  },
  {
    method: "POST",
    path: "/api/password",
    auth: "session",
    async handler(ctx) {
      const body = bodyRecord(ctx.body)
      const current = typeof body.current === "string" ? body.current : ""
      const admin = ctx.app.store.snapshot().admin
      if (!admin) return fail("Authentication is required.", 401)
      if (!(await verifySecret(current, admin.hash))) {
        return fail("Current password is incorrect.", 401)
      }
      if (!isValidPassword(body.next)) {
        return fail("Password must be 10 to 200 characters.", 400)
      }
      const hash = await hashSecret(body.next)
      const currentSessionId =
        ctx.caller.kind === "session" ? ctx.caller.sessionId : null
      ctx.app.store.mutate((state) => {
        if (state.admin) state.admin.hash = hash
        if (currentSessionId) {
          state.sessions = state.sessions.filter(
            (session) => session.id === currentSessionId
          )
        }
      })
      return json({ ok: true })
    },
  },
]
