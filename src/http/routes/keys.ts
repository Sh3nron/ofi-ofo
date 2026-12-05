import { createAgentKey, revokeAgentKey } from "../../auth.ts"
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

export function parseKeyTools(
  value: unknown,
  knownTools: string[]
): "*" | string[] | null {
  if (value === "*") return "*"
  if (!Array.isArray(value) || value.length === 0) return null
  const known = new Set(knownTools)
  const tools: string[] = []
  for (const tool of value) {
    if (typeof tool !== "string" || !known.has(tool)) return null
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

export const keyRoutes: Route[] = [
  {
    method: "GET",
    path: "/api/keys",
    auth: "session",
    handler(ctx) {
      return json({
        keys: ctx.app.store.snapshot().keys.map(publicKey),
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
      const role = parseRole(body.role)
      if (!role) {
        return fail("Role must be operator or viewer.", 400)
      }
      const knownTools = ctx.app.tools.tools.map((tool) => tool.name)
      const tools = parseKeyTools(body.tools, knownTools)
      if (!tools) {
        return fail(
          'Tools must be "*" or a non-empty list of known tool names.',
          400
        )
      }
      const { key, token } = await createAgentKey(ctx.app.store, {
        name,
        role,
        tools,
      })
      return json({ key: publicKey(key), token })
    },
  },
  {
    method: "PATCH",
    path: "/api/keys/:id",
    auth: "session",
    handler(ctx) {
      const id = ctx.params.id
      const exists = ctx.app.store.snapshot().keys.some((key) => key.id === id)
      if (!exists) return fail("Key not found.", 404)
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
            'Tools must be "*" or a non-empty list of known tool names.',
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
      return json({ key: publicKey(updated) })
    },
  },
  {
    method: "DELETE",
    path: "/api/keys/:id",
    auth: "session",
    handler(ctx) {
      if (!revokeAgentKey(ctx.app.store, ctx.params.id)) {
        return fail("Key not found.", 404)
      }
      return json({ ok: true })
    },
  },
]
