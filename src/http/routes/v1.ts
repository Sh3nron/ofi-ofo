import { RateLimiter } from "../../auth.ts"
import { executeTool } from "../../tools/execute.ts"
import { fail, json } from "../http.ts"
import type { Route, RouteContext } from "../http.ts"
import type { Caller } from "../../types.ts"

const v1RateLimiter = new RateLimiter(120, 60_000)

/** Whether a caller may see (and call) a tool under the current settings. */
function callerRateKey(caller: Caller): string {
  switch (caller.kind) {
    case "session":
      return `${caller.kind}:${caller.sessionId}`
    case "key":
      return `${caller.kind}:${caller.keyId}`
    default:
      return `${caller.kind}:${caller.label}`
  }
}

function rateLimited(ctx: RouteContext): Response | null {
  return v1RateLimiter.allow(callerRateKey(ctx.caller))
    ? null
    : fail("Too many requests.", 429)
}

function parseLimit(value: string | null): number | undefined {
  if (value === null || value === "") return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.trunc(parsed) : undefined
}

function statusForError(code: string): number {
  switch (code) {
    case "unknown_tool":
      return 404
    case "denied":
      return 403
    case "invalid":
      return 400
    case "timeout":
      return 504
    case "too_large":
      return 413
    case "unavailable":
      return 404
    case "unsupported":
      return 422
    case "offline":
      return 503
    default:
      return 500
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export const v1Routes: Route[] = [
  {
    method: "GET",
    path: "/v1/status",
    auth: "key",
    handler(ctx) {
      const limited = rateLimited(ctx)
      if (limited) return limited
      const settings = ctx.app.store.read("settings")
      return json({
        ok: true,
        version: ctx.app.version,
        tunnel: ctx.app.tunnel.status(),
        tools: ctx.app.tools
          .availableTo(ctx.caller, settings, ctx.app.store.read("home"))
          .map((tool) => tool.name),
      })
    },
  },
  {
    method: "GET",
    path: "/v1/tools",
    auth: "key",
    handler(ctx) {
      const limited = rateLimited(ctx)
      if (limited) return limited
      const settings = ctx.app.store.read("settings")
      return json({
        tools: ctx.app.tools
          .availableTo(ctx.caller, settings, ctx.app.store.read("home"))
          .map((tool) => ({
            name: tool.name,
            title: tool.title,
            description: tool.description,
            inputSchema: tool.scopedInputSchema?.(ctx.caller) ?? tool.inputSchema,
            effect: tool.effect,
          })),
      })
    },
  },
  {
    method: "POST",
    path: "/v1/tools/:tool",
    auth: "key",
    async handler(ctx) {
      const limited = rateLimited(ctx)
      if (limited) return limited
      if (ctx.body !== undefined && !isRecord(ctx.body)) {
        return json(
          {
            ok: false,
            error: {
              code: "invalid",
              message: "Tool arguments must be an object.",
            },
          },
          400
        )
      }
      const outcome = await executeTool(ctx.app, {
        caller: ctx.caller,
        tool: ctx.params.tool,
        arguments: ctx.body ?? {},
        via: ctx.tunnel ? "cloud" : "local",
      })
      if (outcome.ok) {
        return json({ ok: true, result: outcome.result })
      }
      const { error } = outcome
      return json({ ok: false, error }, statusForError(error.code))
    },
  },
  {
    method: "GET",
    path: "/v1/audit",
    auth: "key",
    handler(ctx) {
      const limited = rateLimited(ctx)
      if (limited) return limited
      const limit = parseLimit(ctx.url.searchParams.get("limit"))
      return json({
        entries: ctx.caller.kind === "key"
          ? ctx.app.audit.recent({ limit, keyId: ctx.caller.keyId })
          : ctx.app.audit.recent({ limit, dashboard: true }),
      })
    },
  },
]
