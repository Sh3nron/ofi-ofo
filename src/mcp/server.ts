/**
 * Stateless Streamable HTTP MCP endpoint for the Local Gateway.
 *
 * There is no session and no server-initiated stream: every POST is answered
 * with a plain `application/json` JSON-RPC response (or 202 for
 * notifications), which is everything the MCP client accepts.
 */

import type { App } from "../app.ts"
import { canCall } from "../policy.ts"
import { executeTool } from "../tools/execute.ts"
import type { Caller } from "../types.ts"

export interface McpDeps {
  caller: Caller
  tunnel: boolean
  app: App
}

export interface McpDispatchResult {
  status: number
  payload: unknown | null
}

type JsonRpcId = string | number | null

type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | {
      jsonrpc: "2.0"
      id: JsonRpcId
      error: { code: number; message: string }
    }

const DEFAULT_PROTOCOL_VERSION = "2025-06-18"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function success(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result }
}

function failure(
  id: JsonRpcId,
  code: number,
  message: string
): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } }
}

/** Handle one JSON-RPC message; notifications return null (no response). */
async function handle(
  message: unknown,
  deps: McpDeps
): Promise<JsonRpcResponse | null> {
  if (!isRecord(message)) return failure(null, -32600, "Invalid Request")

  const hasId = "id" in message && message.id !== undefined
  const rawId = message.id
  const idValid =
    typeof rawId === "string" || typeof rawId === "number" || rawId === null
  const id: JsonRpcId = hasId && idValid ? (rawId as JsonRpcId) : null

  if (
    message.jsonrpc !== "2.0" ||
    typeof message.method !== "string" ||
    message.method === "" ||
    (hasId && !idValid)
  ) {
    return failure(id, -32600, "Invalid Request")
  }

  // A notification is a valid request object without an id: acknowledge it
  // with 202 and never answer it, whatever the method.
  if (!hasId) return null

  const params = isRecord(message.params) ? message.params : null

  switch (message.method) {
    case "initialize": {
      const requested = params?.protocolVersion
      return success(id, {
        protocolVersion:
          typeof requested === "string" && requested
            ? requested
            : DEFAULT_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "ofi-ofo", version: deps.app.version },
        instructions:
          "Tools for devices and services on the user's own local network. " +
          "Read a tool's description before calling it. Write tools change real devices.",
      })
    }
    case "ping":
      return success(id, {})
    case "tools/list": {
      const settings = deps.app.store.snapshot().settings
      return success(id, {
        tools: deps.app.tools
          .enabled(settings)
          .filter((tool) => canCall(deps.caller, tool, settings).allowed)
          .map((tool) => ({
            name: tool.name,
            title: tool.title,
            description: tool.description,
            inputSchema: tool.inputSchema,
            annotations: {
              readOnlyHint: tool.effect === "read",
              destructiveHint: tool.effect === "write",
            },
          })),
      })
    }
    case "tools/call": {
      if (!params || typeof params.name !== "string" || params.name === "") {
        return failure(id, -32602, "Invalid params")
      }
      if (
        "arguments" in params &&
        params.arguments !== undefined &&
        !isRecord(params.arguments)
      ) {
        return failure(id, -32602, "Invalid params")
      }
      const args = isRecord(params.arguments) ? params.arguments : {}
      let outcome: Awaited<ReturnType<typeof executeTool>>
      try {
        outcome = await executeTool(
          {
            registry: deps.app.tools,
            settings: deps.app.store.snapshot().settings,
            audit: deps.app.audit,
            ctx: deps.app.ctx,
            via: deps.tunnel ? "cloud" : "local",
          },
          { caller: deps.caller, tool: params.name, arguments: args }
        )
      } catch (error) {
        // executeTool never throws on tool failures; this only guards the
        // audit/log plumbing around it. The message is still a tool result,
        // not an HTTP 500, so the MCP client sees a normal failed call.
        const text =
          error instanceof Error ? error.message.slice(0, 500) : String(error)
        return success(id, {
          content: [{ type: "text", text }],
          isError: true,
        })
      }
      if (!outcome.ok) {
        return success(id, {
          content: [
            {
              type: "text",
              text: outcome.error?.message ?? "Tool call failed.",
            },
          ],
          isError: true,
        })
      }
      const result = outcome.result ?? null
      return success(id, {
        content: [{ type: "text", text: JSON.stringify(result) }],
        ...(result && typeof result === "object" && !Array.isArray(result)
          ? { structuredContent: result }
          : {}),
        isError: false,
      })
    }
    case "resources/list":
      return success(id, { resources: [] })
    case "prompts/list":
      return success(id, { prompts: [] })
    case "logging/setLevel":
      return success(id, {})
    case "completion/complete":
      return success(id, { completion: { values: [] } })
    default:
      return failure(id, -32601, "Method not found")
  }
}

/**
 * Dispatch a parsed POST body: a single JSON-RPC object or a batch array.
 * Notifications produce no entry; a batch of only notifications (or a single
 * notification) is answered 202 with no payload. A body that is not even a
 * request object or an array of them is HTTP 400 with `{ error }`.
 */
export async function dispatch(
  body: unknown,
  deps: McpDeps
): Promise<McpDispatchResult> {
  if (Array.isArray(body)) {
    if (body.length === 0) {
      return { status: 400, payload: { error: "Invalid JSON-RPC request." } }
    }
    const responses: JsonRpcResponse[] = []
    for (const item of body) {
      const response = await handle(item, deps)
      if (response) responses.push(response)
    }
    if (responses.length === 0) return { status: 202, payload: null }
    return { status: 200, payload: responses }
  }

  if (!isRecord(body)) {
    return { status: 400, payload: { error: "Invalid JSON-RPC request." } }
  }

  const response = await handle(body, deps)
  if (!response) return { status: 202, payload: null }
  return { status: 200, payload: response }
}
