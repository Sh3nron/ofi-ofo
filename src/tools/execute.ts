import type { App } from "../app.ts"
import { GATEWAY_MAX_RESULT_BYTES } from "../protocol.ts"
import { canCall } from "../policy.ts"
import { auditItemForCall, toolGroupId } from "../access-catalog.ts"
import { captureAndroid, createHomeAssistantAdapter } from "../home/adapters.ts"
import { isHomeToolName } from "../home/config.ts"
import { HomeToolError, type HomeTarget, type WorkspaceAccess } from "../home/contract.ts"
import { SshToolError } from "../ssh/connection.ts"
import type {
  Caller,
  ToolCallOutcome,
  ToolContext,
  ToolDefinition,
} from "../types.ts"
import { ToolInputError } from "./validate.ts"

export const TOOL_TIMEOUT_MS = 120_000

function failure(code: string, message: string): ToolCallOutcome {
  return { ok: false, error: { code, message } }
}

/**
 * Stable workspace principal id for a caller, in the same `key:<id>` /
 * `session:<id>` shape the workspace service scopes artifacts by. Returns
 * null for anonymous callers, who are denied by policy before this runs.
 */
export function workspacePrincipal(caller: Caller): string | null {
  if (caller.kind === "key") return `key:${caller.keyId}`
  if (caller.kind === "session") return `session:${caller.sessionId}`
  return null
}

function scopedWorkspace(
  app: Pick<App, "workspace">,
  caller: Caller,
  targets: readonly HomeTarget[]
): WorkspaceAccess | undefined {
  const principal = workspacePrincipal(caller)
  if (!principal) return undefined
  try {
    return app.workspace?.forPrincipal(principal, targets)
  } catch {
    return undefined
  }
}

/**
 * Shared path for MCP and the local REST API: policy, timeout, size limit and
 * audit. Each attempt produces one audit entry.
 */
export async function executeTool(
  app: Pick<App, "tools" | "store" | "audit" | "ctx" | "homeEvents" | "workspace">,
  input: {
    caller: Caller
    tool: string
    arguments: Record<string, unknown>
    via: "local" | "cloud"
  }
): Promise<ToolCallOutcome> {
  const at = Date.now()
  const started = performance.now()
  const tool = app.tools.find(input.tool)
  let outcome: ToolCallOutcome
  if (!tool) {
    outcome = failure("unknown_tool", `No tool called ${input.tool}.`)
  } else {
    const home = isHomeToolName(tool.name) ? app.store.read("home") : undefined
    const decision = canCall(input.caller, tool, app.store.read("settings"), home)
    if (decision.allowed) {
      const principal = workspacePrincipal(input.caller)
      const ctx: ToolContext = decision.targets ? {
        ...app.ctx,
        home: {
          targets: decision.targets,
          ha: createHomeAssistantAdapter(app.ctx.devices, app.ctx.fetch),
          captureAndroid: (deviceId: string) => captureAndroid(app.ctx.devices, deviceId),
          events: (ids, since, limit) => app.homeEvents.recent(ids, since, limit),
          // Scoped per caller and per granted targets: the workspace
          // service only ever sees this principal and this target set, so
          // artifacts stay isolated across keys, sessions and targets.
          workspace: scopedWorkspace(app, input.caller, decision.targets),
          ...(principal ? { principal } : {}),
        },
      } : tool.scopedInputSchema ? { ...app.ctx, caller: input.caller } : app.ctx
      outcome = await runTool(tool, ctx, input.arguments)
    } else {
      outcome = failure("denied", decision.reason ?? "Not allowed.")
    }
  }
  app.audit.append({
    at,
    tool: input.tool.slice(0, 100),
    effect: tool?.effect ?? "read",
    via: input.via,
    caller: input.caller.label,
    ...(input.caller.kind === "key" ? { keyId: input.caller.keyId } : {}),
    item: tool
      ? auditItemForCall(tool.name, input.arguments, app.store.read("devices").adb)
      : toolGroupId(input.tool),
    ok: outcome.ok,
    durationMs: Math.round(performance.now() - started),
    ...(outcome.ok ? {} : {
      error: isHomeToolName(input.tool) || tool?.scopedInputSchema ? outcome.error.code : outcome.error.message.slice(0, 300),
    }),
  })
  return outcome
}

class ToolTimeoutError extends Error {}

async function runTool(
  tool: ToolDefinition,
  ctx: ToolContext,
  args: Record<string, unknown>
): Promise<ToolCallOutcome> {
  let timer: NodeJS.Timeout | undefined
  try {
    const result = await Promise.race([
      tool.run(ctx, args),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new ToolTimeoutError(`Tool timed out after ${TOOL_TIMEOUT_MS / 1000}s.`))
        }, TOOL_TIMEOUT_MS)
      }),
    ])
    const json = JSON.stringify(result ?? null)
    const bytes = Buffer.byteLength(json)
    if (bytes > GATEWAY_MAX_RESULT_BYTES) {
      return failure(
        "too_large",
        `The result was ${bytes} bytes; the limit is ${GATEWAY_MAX_RESULT_BYTES}.`
      )
    }
    return { ok: true, result: result ?? null, json }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (error instanceof ToolInputError) return failure("invalid", message)
    if (error instanceof ToolTimeoutError) return failure("timeout", message)
    if (error instanceof HomeToolError) return failure(error.code, message.slice(0, 500))
    if (error instanceof SshToolError) return failure(error.code, message)
    if (ctx.home) return failure("internal", "The home tool could not complete the request.")
    if (tool.scopedInputSchema) return failure("internal", "The scoped tool could not complete the request.")
    return failure("internal", message.slice(0, 500))
  } finally {
    if (timer) clearTimeout(timer)
  }
}
