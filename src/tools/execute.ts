import { GATEWAY_MAX_RESULT_BYTES } from ".././protocol.ts"
import { canCall } from "../policy.ts"
import type {
  AuditEntry,
  Caller,
  GatewaySettings,
  ToolCallOutcome,
  ToolContext,
  ToolDefinition,
} from "../types.ts"
import type { AuditLog } from "../audit.ts"
import { ToolInputError } from "./validate.ts"
import type { ToolRegistry } from "./registry.ts"

export const TOOL_TIMEOUT_MS = 120_000

export interface ExecuteDeps {
  registry: ToolRegistry
  settings: GatewaySettings
  audit: AuditLog
  ctx: ToolContext
  via: "local" | "cloud"
}

function clip(value: unknown, max: number): string {
  const text = typeof value === "string" ? value : JSON.stringify(value)
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function failure(code: string, message: string): ToolCallOutcome {
  return { ok: false, error: { code, message } }
}

/**
 * Shared path for MCP and the local REST API: policy, timeout, size limit and
 * audit. Never throws; failures come back as typed outcomes.
 */
export async function executeTool(
  deps: ExecuteDeps,
  input: {
    caller: Caller
    tool: string
    arguments: Record<string, unknown>
  }
): Promise<ToolCallOutcome> {
  const started = Date.now()
  const tool: ToolDefinition | null = deps.registry.find(input.tool)

  const record = (
    outcome: ToolCallOutcome,
    effect: ToolDefinition["effect"] = "read"
  ): AuditEntry =>
    deps.audit.append({
      at: started,
      tool: input.tool,
      effect,
      via: deps.via,
      caller: input.caller.label,
      ok: outcome.ok,
      durationMs: Date.now() - started,
      ...(outcome.ok ? {} : { error: outcome.error?.message.slice(0, 300) }),
      ...(deps.settings.auditInputs
        ? { input: safeInput(input.arguments) }
        : {}),
    })

  if (!tool) {
    const outcome = failure("unknown_tool", `No tool called ${input.tool}.`)
    record(outcome)
    return outcome
  }

  const decision = canCall(input.caller, tool, deps.settings)
  if (!decision.allowed) {
    const outcome = failure("denied", decision.reason ?? "Not allowed.")
    record(outcome, tool.effect)
    return outcome
  }

  let timer: NodeJS.Timeout | undefined
  try {
    const result = await Promise.race([
      tool.run(deps.ctx, input.arguments),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(`Tool timed out after ${TOOL_TIMEOUT_MS / 1000}s.`)
            ),
          TOOL_TIMEOUT_MS
        )
      }),
    ])
    const bytes = Buffer.byteLength(JSON.stringify(result ?? null))
    if (bytes > GATEWAY_MAX_RESULT_BYTES) {
      const outcome = failure(
        "too_large",
        `The result was ${bytes} bytes; the limit is ${GATEWAY_MAX_RESULT_BYTES}.`
      )
      record(outcome, tool.effect)
      return outcome
    }
    const outcome: ToolCallOutcome = { ok: true, result: result ?? null }
    record(outcome, tool.effect)
    return outcome
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const timedOut = message.includes("Tool timed out")
    const outcome =
      error instanceof ToolInputError
        ? failure("invalid", message)
        : timedOut
          ? failure("timeout", message)
          : failure("internal", message.slice(0, 500))
    record(outcome, tool.effect)
    deps.ctx.log.warn(`${input.tool} failed`, {
      caller: input.caller.label,
      error: clip(message, 300),
    })
    return outcome
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function safeInput(input: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (/token|secret|password|key|authorization/i.test(key)) {
      copy[key] = "[redacted]"
    } else if (typeof value === "string") {
      copy[key] = value.slice(0, 200)
    } else {
      copy[key] = value
    }
  }
  return copy
}
