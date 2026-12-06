import {
  buildAccessCatalog,
  deriveKeyAccess,
  parseAccessRequest,
  revisionOf,
  writeAccessGrants,
} from "../../access.ts"
import type { App } from "../../app.ts"
import type { AgentKey } from "../../types.ts"
import { fail, json } from "../http.ts"
import type { Route } from "../http.ts"
import { publicKey, publishKeys } from "./keys.ts"

function bodyRecord(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return {}
  return body as Record<string, unknown>
}

function findKey(app: Pick<App, "store">, id: string): AgentKey | null {
  return app.store.read("keys").find((key) => key.id === id) ?? null
}

export const accessRoutes: Route[] = [
  {
    method: "GET",
    path: "/api/access/catalog",
    auth: "session",
    handler(ctx) {
      return json(buildAccessCatalog(ctx.app))
    },
  },
  {
    method: "GET",
    path: "/api/keys/:id/access",
    auth: "session",
    handler(ctx) {
      const key = findKey(ctx.app, ctx.params.id)
      if (!key) return fail("Key not found.", 404)
      const catalog = buildAccessCatalog(ctx.app)
      return json(
        deriveKeyAccess(
          key,
          catalog,
          ctx.app.store.read("home"),
          ctx.app.store.read("ssh")
        )
      )
    },
  },
  {
    method: "PUT",
    path: "/api/keys/:id/access",
    auth: "session",
    handler(ctx) {
      const body = bodyRecord(ctx.body)
      if (!ctx.body || Array.isArray(ctx.body) || typeof ctx.body !== "object") {
        return fail("Access must be a JSON object.")
      }
      for (const field of ["homeRevision", "sshRevision"] as const) {
        if (body[field] !== undefined && typeof body[field] !== "string") {
          return fail(`${field} must be a string.`)
        }
      }
      const catalog = buildAccessCatalog(ctx.app)
      const parsed = parseAccessRequest(ctx.body, catalog)
      if (!parsed.ok) return fail(parsed.message, parsed.status)
      if (
        typeof body.homeRevision === "string" &&
        body.homeRevision !== catalog.revision.home
      ) {
        return fail(
          "Devices changed since the access editor opened. Reload and try again.",
          409
        )
      }
      if (
        typeof body.sshRevision === "string" &&
        body.sshRevision !== catalog.revision.ssh
      ) {
        return fail(
          "Devices changed since the access editor opened. Reload and try again.",
          409
        )
      }

      const homeRevision = catalog.revision.home
      const sshRevision = catalog.revision.ssh
      const outcome = ctx.app.store.mutate((state) => {
        if (
          revisionOf(state.home) !== homeRevision ||
          revisionOf(state.ssh) !== sshRevision
        ) {
          return "stale" as const
        }
        const index = state.keys.findIndex((key) => key.id === ctx.params.id)
        if (index < 0) return "missing" as const
        if (state.keys[index].revokedAt) return "revoked" as const
        const key: AgentKey = {
          ...state.keys[index],
          role: parsed.role,
          tools: parsed.tools,
        }
        state.keys[index] = key
        writeAccessGrants(state, key.id, parsed)
        return "ok" as const
      })
      if (outcome === "stale") {
        return fail(
          "Devices changed since the access editor opened. Reload and try again.",
          409
        )
      }
      if (outcome === "missing") return fail("Key not found.", 404)
      if (outcome === "revoked") {
        return fail("Restore this agent before changing its access.", 409)
      }
      const key = findKey(ctx.app, ctx.params.id)!
      const access = deriveKeyAccess(
        key,
        buildAccessCatalog(ctx.app),
        ctx.app.store.read("home"),
        ctx.app.store.read("ssh")
      )
      publishKeys(ctx.app, "updated")
      return json({ key: publicKey(key), access })
    },
  },
]
