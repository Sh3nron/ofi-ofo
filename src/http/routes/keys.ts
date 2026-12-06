import {
  buildAccessCatalog,
  deriveKeyAccess,
  parseAccessRequest,
  revisionOf,
  writeAccessGrants,
} from "../../access.ts"
import type { App } from "../../app.ts"
import { createAgentKey, revokeAgentKey, rotateAgentKey } from "../../auth.ts"
import type { AgentKey } from "../../types.ts"
import { fail, json } from "../http.ts"
import type { Route } from "../http.ts"

export interface PublicAgentKey {
  id: string
  name: string
  role: AgentKey["role"]
  tools: "*" | string[]
  createdAt: number
  lastUsedAt?: number
  revokedAt?: number
}

export function publicKey(key: AgentKey): PublicAgentKey {
  return {
    id: key.id,
    name: key.name,
    role: key.role,
    tools: Array.isArray(key.tools) ? [...key.tools] : key.tools,
    createdAt: key.createdAt,
    ...(key.lastUsedAt !== undefined ? { lastUsedAt: key.lastUsedAt } : {}),
    ...(key.revokedAt !== undefined ? { revokedAt: key.revokedAt } : {}),
  }
}

export function publishKeys(
  app: Pick<App, "store" | "events">,
  changed: "created" | "updated" | "revoked" | "restored" | "rotated" | "deleted"
): void {
  const count = app.store.read("keys").filter((key) => !key.revokedAt).length
  app.events.publish("keys", { count, changed })
}

/** `"*"`, or a list of known tool names. An empty list is legal (no access). */
export function parseKeyTools(
  value: unknown,
  knownTools: string[]
): "*" | string[] | null {
  if (value === "*") return "*"
  if (!Array.isArray(value)) return null
  const known = new Set(knownTools)
  const tools: string[] = []
  for (const tool of value) {
    if (typeof tool !== "string" || !known.has(tool)) return null
    if (tools.includes(tool)) return null
    tools.push(tool)
  }
  return tools
}

function bodyRecord(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return {}
  return body as Record<string, unknown>
}

function parseName(value: unknown): string | null {
  if (typeof value !== "string") return null
  const name = value.trim()
  return name.length >= 1 && name.length <= 60 ? name : null
}

function parseRole(value: unknown): "operator" | "viewer" | null {
  return value === "operator" || value === "viewer" ? value : null
}

function accessFor(app: Pick<App, "store" | "tools">, key: AgentKey) {
  return deriveKeyAccess(
    key,
    buildAccessCatalog(app),
    app.store.read("home"),
    app.store.read("ssh")
  )
}

export const keyRoutes: Route[] = [
  {
    method: "GET",
    path: "/api/keys",
    auth: "session",
    handler(ctx) {
      return json({
        keys: ctx.app.store.read("keys").map(publicKey),
      })
    },
  },
  {
    method: "POST",
    path: "/api/keys",
    auth: "session",
    async handler(ctx) {
      const body = bodyRecord(ctx.body)
      const name = parseName(body.name)
      if (!name) {
        return fail("Name must be 1 to 60 characters.", 400)
      }

      if (body.access !== undefined) {
        const catalog = buildAccessCatalog(ctx.app)
        const parsed = parseAccessRequest(body.access, catalog)
        if (!parsed.ok) return fail(parsed.message, parsed.status)
        const accessBody = bodyRecord(body.access)
        if (
          typeof accessBody.homeRevision === "string" &&
          accessBody.homeRevision !== catalog.revision.home
        ) {
          return fail(
            "Devices changed since the access editor opened. Reload and try again.",
            409
          )
        }
        if (
          typeof accessBody.sshRevision === "string" &&
          accessBody.sshRevision !== catalog.revision.ssh
        ) {
          return fail(
            "Devices changed since the access editor opened. Reload and try again.",
            409
          )
        }
        const { key, token } = await createAgentKey(ctx.app.store, {
          name,
          role: parsed.role,
          tools: parsed.tools,
        })
        // The key hash is computed asynchronously. Re-check the revisions and
        // roll the key back if another tab changed devices in the meantime.
        const applied = ctx.app.store.mutate((state) => {
          if (
            revisionOf(state.home) !== catalog.revision.home ||
            revisionOf(state.ssh) !== catalog.revision.ssh
          ) {
            state.keys = state.keys.filter((entry) => entry.id !== key.id)
            return false
          }
          const index = state.keys.findIndex((entry) => entry.id === key.id)
          if (index < 0) return false
          state.keys[index] = {
            ...state.keys[index],
            role: parsed.role,
            tools: parsed.tools,
          }
          writeAccessGrants(state, key.id, parsed)
          return true
        })
        if (!applied) {
          return fail(
            "Devices changed since the access editor opened. Reload and try again.",
            409
          )
        }
        const current = ctx.app.store
          .read("keys")
          .find((entry) => entry.id === key.id)!
        publishKeys(ctx.app, "created")
        return json({
          key: publicKey(current),
          token,
          access: accessFor(ctx.app, current),
        })
      }

      const role = parseRole(body.role)
      if (!role) {
        return fail("Role must be operator or viewer.", 400)
      }
      const knownTools = ctx.app.tools.tools.map((tool) => tool.name)
      const tools = parseKeyTools(body.tools, knownTools)
      if (!tools) {
        return fail(
          'Tools must be "*" or a list of known tool names.',
          400
        )
      }
      const { key, token } = await createAgentKey(ctx.app.store, {
        name,
        role,
        tools,
      })
      publishKeys(ctx.app, "created")
      return json({
        key: publicKey(key),
        token,
        access: accessFor(ctx.app, key),
      })
    },
  },
  {
    method: "PATCH",
    path: "/api/keys/:id",
    auth: "session",
    handler(ctx) {
      const id = ctx.params.id
      const existing = ctx.app.store
        .read("keys")
        .find((key) => key.id === id)
      if (!existing) return fail("Key not found.", 404)
      const body = bodyRecord(ctx.body)
      let name: string | undefined
      if (body.name !== undefined) {
        const parsed = parseName(body.name)
        if (!parsed) {
          return fail("Name must be 1 to 60 characters.", 400)
        }
        name = parsed
      }
      let role: "operator" | "viewer" | undefined
      if (body.role !== undefined) {
        const parsed = parseRole(body.role)
        if (!parsed) {
          return fail("Role must be operator or viewer.", 400)
        }
        role = parsed
      }
      let tools: "*" | string[] | undefined
      if (body.tools !== undefined) {
        const knownTools = ctx.app.tools.tools.map((tool) => tool.name)
        const parsed = parseKeyTools(body.tools, knownTools)
        if (!parsed) {
          return fail(
            'Tools must be "*" or a list of known tool names.',
            400
          )
        }
        tools = parsed
      }
      let revoked: boolean | undefined
      if (body.revoked !== undefined) {
        if (typeof body.revoked !== "boolean") {
          return fail("Revoked must be a boolean.", 400)
        }
        revoked = body.revoked
      }
      const updated = ctx.app.store.mutate((state) => {
        const index = state.keys.findIndex((key) => key.id === id)
        if (index < 0) return null
        const key: AgentKey = { ...state.keys[index] }
        if (name !== undefined) key.name = name
        if (role !== undefined) key.role = role
        if (tools !== undefined) key.tools = tools
        if (revoked !== undefined) {
          if (revoked) {
            key.revokedAt = key.revokedAt ?? Date.now()
          } else {
            delete key.revokedAt
          }
        }
        state.keys[index] = key
        return key
      })
      if (!updated) return fail("Key not found.", 404)
      const changed =
        revoked === true && !existing.revokedAt
          ? "revoked"
          : revoked === false && existing.revokedAt
            ? "restored"
            : "updated"
      publishKeys(ctx.app, changed)
      return json({ key: publicKey(updated) })
    },
  },
  {
    method: "DELETE",
    path: "/api/keys/:id",
    auth: "session",
    handler(ctx) {
      const existing = ctx.app.store
        .read("keys")
        .find((key) => key.id === ctx.params.id)
      if (!existing) return fail("Key not found.", 404)
      const wasActive = !existing.revokedAt
      if (!revokeAgentKey(ctx.app.store, ctx.params.id)) {
        return fail("Key not found.", 404)
      }
      if (wasActive) publishKeys(ctx.app, "revoked")
      return json({ ok: true })
    },
  },
  {
    method: "POST",
    path: "/api/keys/:id/rotate",
    auth: "session",
    async handler(ctx) {
      const rotated = await rotateAgentKey(ctx.app.store, ctx.params.id)
      if (rotated === null) return fail("Key not found.", 404)
      if (rotated === "revoked") {
        return fail("Restore this agent before replacing its key.", 409)
      }
      publishKeys(ctx.app, "rotated")
      return json({ key: publicKey(rotated.key), token: rotated.token })
    },
  },
  {
    method: "DELETE",
    path: "/api/keys/:id/permanent",
    auth: "session",
    handler(ctx) {
      const existing = ctx.app.store
        .read("keys")
        .find((key) => key.id === ctx.params.id)
      if (!existing) return fail("Key not found.", 404)
      if (!existing.revokedAt) {
        return fail("Revoke this agent before deleting it.", 409)
      }
      ctx.app.store.mutate((state) => {
        state.keys = state.keys.filter((key) => key.id !== existing.id)
        state.home.grants = state.home.grants.filter(
          (grant) => grant.keyId !== existing.id
        )
        state.ssh.grants = state.ssh.grants.filter(
          (grant) => grant.keyId !== existing.id
        )
      })
      publishKeys(ctx.app, "deleted")
      return json({ ok: true })
    },
  },
]
