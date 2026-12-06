import { destroyOtherSessions } from "../../auth.ts"
import { fail, json } from "../http.ts"
import type { Route } from "../http.ts"

export const sessionRoutes: Route[] = [
  {
    method: "GET",
    path: "/api/sessions",
    auth: "session",
    handler(ctx) {
      const currentId =
        ctx.caller.kind === "session" ? ctx.caller.sessionId : null
      const now = Date.now()
      const sessions = ctx.app.store
        .read("sessions")
        .filter((session) => session.expiresAt > now)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((session) => ({
          id: session.id,
          createdAt: session.createdAt,
          ...(session.lastSeenAt !== undefined
            ? { lastSeenAt: session.lastSeenAt }
            : {}),
          current: session.id === currentId,
        }))
      return json(sessions)
    },
  },
  {
    method: "DELETE",
    path: "/api/sessions/others",
    auth: "session",
    handler(ctx) {
      if (ctx.caller.kind !== "session") {
        return fail("Not allowed.", 403)
      }
      const signedOut = destroyOtherSessions(
        ctx.app.store,
        ctx.caller.sessionId
      )
      return json({ ok: true, signedOut })
    },
  },
]
