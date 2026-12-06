import { isIP } from "node:net"
import { pageAudit } from "../../activity.ts"
import { fail, json } from "../http.ts"
import type { Route } from "../http.ts"
import type { AuditQuery, GatewaySettings } from "../../types.ts"
import { workspaceRequestViews } from "../../workspace-requests.ts"

export type SettingsPatch = Partial<GatewaySettings>

export type ParseSettingsPatchResult =
  { patch: SettingsPatch; restartRequired: boolean } | { error: string }

const RESTART_KEYS = ["bind", "port", "tunnelPort", "tunnelRoute", "logLevel"] as const
const LOG_LEVELS = ["debug", "info", "warn", "error"] as const
const TUNNEL_ROUTE_RE = /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isValidBind(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 100) {
    return false
  }
  if (value === "localhost") return true
  return isIP(value) !== 0
}

function isValidPort(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1024 &&
    value <= 65535
  )
}

function isValidPublicUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 500) return false
  if (value === "") return true
  try {
    const url = new URL(value)
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

/**
 * Validate a partial `PUT /api/settings` body against the known tool names.
 * Unknown top-level keys are ignored. Without `current`, `restartRequired`
 * reports whether any restart-only key is present in the patch; with
 * `current` it reports whether one of those values actually changes.
 */
export function parseSettingsPatch(
  body: unknown,
  knownTools: string[],
  current?: GatewaySettings
): ParseSettingsPatchResult {
  if (!isRecord(body)) return { error: "Settings must be an object." }

  const patch: SettingsPatch = {}

  if (body.bind !== undefined) {
    if (!isValidBind(body.bind)) {
      return { error: "Invalid bind address." }
    }
    patch.bind = body.bind
  }
  if (body.port !== undefined) {
    if (!isValidPort(body.port)) {
      return { error: "Invalid port." }
    }
    patch.port = body.port
  }
  if (body.tunnelEnabled !== undefined) {
    if (typeof body.tunnelEnabled !== "boolean") {
      return { error: "Invalid tunnelEnabled." }
    }
    patch.tunnelEnabled = body.tunnelEnabled
  }
  if (body.tunnelPort !== undefined) {
    if (!isValidPort(body.tunnelPort)) {
      return { error: "Invalid tunnelPort." }
    }
    patch.tunnelPort = body.tunnelPort
  }
  if (body.tunnelRoute !== undefined) {
    if (
      typeof body.tunnelRoute !== "string" ||
      !TUNNEL_ROUTE_RE.test(body.tunnelRoute)
    ) {
      return { error: "Invalid tunnelRoute." }
    }
    patch.tunnelRoute = body.tunnelRoute
  }
  if (body.publicUrl !== undefined) {
    if (!isValidPublicUrl(body.publicUrl)) {
      return { error: "Invalid publicUrl." }
    }
    patch.publicUrl = body.publicUrl
  }
  if (body.logLevel !== undefined) {
    if (
      typeof body.logLevel !== "string" ||
      !(LOG_LEVELS as readonly string[]).includes(body.logLevel)
    ) {
      return { error: "Invalid logLevel." }
    }
    patch.logLevel = body.logLevel as GatewaySettings["logLevel"]
  }
  if (body.tools !== undefined) {
    if (!isRecord(body.tools)) {
      return { error: "Invalid tools." }
    }
    const known = new Set(knownTools)
    const tools: Record<string, boolean> = {}
    for (const [name, enabled] of Object.entries(body.tools)) {
      if (!known.has(name)) {
        return { error: `Unknown tool: ${name}.` }
      }
      if (typeof enabled !== "boolean") {
        return { error: "Invalid tools." }
      }
      tools[name] = enabled
    }
    patch.tools = tools
  }

  const restartRequired = current
    ? RESTART_KEYS.some(
        (key) => patch[key] !== undefined && patch[key] !== current[key]
      )
    : RESTART_KEYS.some((key) => patch[key] !== undefined)

  return { patch, restartRequired }
}

function parseLimit(value: string | null): number | undefined {
  if (value === null || value === "") return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.trunc(parsed) : undefined
}

function parseSince(value: string | null): number | undefined {
  if (value === null || value === "") return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

export const adminRoutes: Route[] = [
  {
    method: "GET",
    path: "/api/health",
    auth: "public",
    handler(ctx) {
      return json({ ok: true, version: ctx.app.version })
    },
  },
  {
    method: "GET",
    path: "/api/overview",
    auth: "session",
    handler(ctx) {
      const state = ctx.app.store.snapshot()
      return json({
        version: ctx.app.version,
        startedAt: ctx.app.startedAt,
        tunnel: ctx.app.tunnel.status(),
        counts: {
          keys: state.keys.filter((key) => !key.revokedAt).length,
          devices:
            state.devices.adb.length + (state.devices.homeAssistant ? 1 : 0),
          tools: ctx.app.tools.availableTo(ctx.caller, state.settings, state.home).length,
          totalTools: ctx.app.tools.tools.length,
        },
        recent: ctx.app.audit.recent({ limit: 10 }),
        settings: state.settings,
      })
    },
  },
  {
    method: "GET",
    path: "/api/tools",
    auth: "session",
    handler(ctx) {
      const settings = ctx.app.store.read("settings")
      return json({
        tools: ctx.app.tools.tools.map((tool) => ({
          name: tool.name,
          title: tool.title,
          description: tool.description,
          effect: tool.effect,
          enabled: settings.tools[tool.name] !== false,
        })),
      })
    },
  },
  {
    method: "PUT",
    path: "/api/settings",
    auth: "session",
    async handler(ctx) {
      const current = ctx.app.store.read("settings")
      const knownTools = ctx.app.tools.tools.map((tool) => tool.name)
      const parsed = parseSettingsPatch(ctx.body, knownTools, current)
      if ("error" in parsed) return fail(parsed.error, 400)
      const patch = parsed.patch
      ctx.app.store.mutate((state) => {
        state.settings = {
          ...state.settings,
          ...patch,
          tools: { ...state.settings.tools, ...patch.tools },
        }
      })
      const settings = ctx.app.store.read("settings")
      if (patch.tools?.home_get_events !== undefined) ctx.app.homeEvents.refresh()
      if (
        patch.tunnelEnabled !== undefined &&
        patch.tunnelEnabled !== current.tunnelEnabled
      ) {
        if (patch.tunnelEnabled) {
          void ctx.app.tunnel.start()
        } else {
          await ctx.app.tunnel.stop()
        }
      }
      return json({ settings, restartRequired: parsed.restartRequired })
    },
  },
  {
    method: "GET",
    path: "/api/audit",
    auth: "session",
    async handler(ctx) {
      const query = ctx.url.searchParams
      const auditQuery: AuditQuery = {}
      const limit = parseLimit(query.get("limit"))
      if (limit !== undefined) auditQuery.limit = limit
      const tool = query.get("tool")
      if (tool) auditQuery.tool = tool
      const via = query.get("via")
      if (via === "local" || via === "cloud") auditQuery.via = via
      const ok = query.get("ok")
      if (ok === "true") auditQuery.ok = true
      else if (ok === "false") auditQuery.ok = false
      const since = parseSince(query.get("since"))
      if (since !== undefined) auditQuery.since = since
      const keyId = query.get("keyId")
      if (keyId) {
        if (keyId.length > 100) return fail("Invalid keyId filter.")
        auditQuery.keyId = keyId
      }
      const item = query.get("item")
      if (item) {
        if (item.length > 120) return fail("Invalid item filter.")
        auditQuery.item = item
      }
      const before = parseSince(query.get("before"))
      if (query.get("before") !== null && query.get("before") !== "" && before === undefined) {
        return fail("Invalid before timestamp.")
      }
      const page = await pageAudit(
        ctx.app.audit.path,
        ctx.app.audit.recent({ limit: 500 }),
        auditQuery,
        {
          ...(limit !== undefined ? { limit } : {}),
          ...(before !== undefined ? { before } : {}),
        }
      )
      return json(page)
    },
  },
  {
    method: "DELETE",
    path: "/api/audit",
    auth: "session",
    handler(ctx) {
      ctx.app.audit.clear()
      return json({ ok: true })
    },
  },
  {
    method: "GET",
    path: "/api/events",
    auth: "session",
    handler(ctx) {
      ctx.app.events.subscribe(ctx.res)
      ctx.res.write(
        `event: hello\ndata: ${JSON.stringify({ version: ctx.app.version })}\n\n`
      )
      void workspaceRequestViews(ctx.app)
        .then((requests) => {
          ctx.app.events.send(ctx.res, "requests", {
            count: requests.length,
            requests,
          })
        })
        .catch(() => {})
    },
  },
]
