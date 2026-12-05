import { RateLimiter } from "../../auth.ts"
import { canCall } from "../../policy.ts"
import { executeTool } from "../../tools/execute.ts"
import { fail, json } from "../http.ts"
import type { Route, RouteContext } from "../http.ts"
import type { Caller, GatewaySettings, ToolDefinition } from "../../types.ts"

const v1RateLimiter = new RateLimiter(120, 60_000)

/** Whether a caller may see (and call) a tool under the current settings. */
export function toolVisible(
  caller: Caller,
  tool: ToolDefinition,
  settings: GatewaySettings
): boolean {
  return canCall(caller, tool, settings).allowed
}

function callerRateKey(caller: Caller): string {
  switch (caller.kind) {
    case "session":
      return `${caller.kind}:${caller.sessionId}`
    case "key":
      return `${caller.kind}:${caller.keyId}`
    case "bot":
      return `${caller.kind}:${caller.botId}`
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
      const settings = ctx.app.store.snapshot().settings
      return json({
        ok: true,
        version: ctx.app.version,
        tunnel: ctx.app.tunnel.status(),
        tools: ctx.app.tools
          .enabled(settings)
          .filter((tool) => toolVisible(ctx.caller, tool, settings))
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
      const settings = ctx.app.store.snapshot().settings
      return json({
        tools: ctx.app.tools
          .enabled(settings)
          .filter((tool) => toolVisible(ctx.caller, tool, settings))
          .map((tool) => ({
            name: tool.name,
            title: tool.title,
            description: tool.description,
            inputSchema: tool.inputSchema,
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
      const args: Record<string, unknown> = ctx.body ?? {}
      const settings = ctx.app.store.snapshot().settings
      const outcome = await executeTool(
        {
          registry: ctx.app.tools,
          settings,
          audit: ctx.app.audit,
          ctx: ctx.app.ctx,
          via: ctx.tunnel ? "cloud" : "local",
        },
        { caller: ctx.caller, tool: ctx.params.tool, arguments: args }
      )
      if (outcome.ok) {
        return json({ ok: true, result: outcome.result ?? null })
      }
      const error = outcome.error ?? {
        code: "internal",
        message: "Tool call failed.",
      }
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
        entries: ctx.app.audit
          .recent({ limit })
          .filter((entry) => entry.caller === ctx.caller.label),
      })
    },
  },
]
