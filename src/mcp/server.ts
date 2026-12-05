/**
 * Stateless Streamable HTTP MCP endpoint for the Local Gateway.
 *
 * There is no session and no server-initiated stream: every POST is answered
 * with a plain `application/json` JSON-RPC response (or 202 for
 * notifications), which is everything the MCP client accepts.
 */

import type { App } from "../app.ts"
import { executeTool } from "../tools/execute.ts"
import type { Caller } from "../types.ts"
import { HOME_IMAGE_MAX_BYTES } from "../home/contract.ts"
import type { HomeImage } from "../home/contract.ts"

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

const HOME_IMAGE_MAX_BASE64_LENGTH = Math.ceil(HOME_IMAGE_MAX_BYTES / 3) * 4

/**
 * Validate the standard HomeImage envelope
 * (`{ mimeType, data, capturedAt }`) produced by `homeImage()`. Anything
 * else — wrong mime type, non-canonical or oversized base64, missing
 * capture time, extra keys — is rejected so image bytes are only ever
 * promoted to a native MCP image by an explicit, checked mapping below,
 * never by passing arbitrary upstream content through.
 */
function validatedHomeImage(value: unknown): HomeImage | null {
  if (!isRecord(value)) return null
  const keys = Object.keys(value).sort()
  if (keys.join(",") !== "capturedAt,data,mimeType") return null
  const { mimeType, data, capturedAt } = value
  if (mimeType !== "image/png" && mimeType !== "image/jpeg") return null
  if (
    typeof data !== "string" ||
    data.length === 0 ||
    data.length > HOME_IMAGE_MAX_BASE64_LENGTH ||
    data.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(data) ||
    Buffer.byteLength(data, "base64") > HOME_IMAGE_MAX_BYTES ||
    Buffer.from(data, "base64").toString("base64") !== data
  ) {
    return null
  }
  if (typeof capturedAt !== "number" || !Number.isFinite(capturedAt) || capturedAt < 0) {
    return null
  }
  return { mimeType, data, capturedAt }
}

interface MappedImageResult {
  metadata: Record<string, unknown>
  image: HomeImage | null
}

/**
 * Deliberate HomeImage → native MCP image mapping for the tools whose
 * results carry the standard envelope. The base64 payload is returned
 * exactly once, as `{type:"image"}` content; `structuredContent` and the
 * text block carry only small metadata, never giant image data. Tools
 * not listed here keep the generic text+structuredContent behaviour.
 * An envelope that fails validation is stripped of its image data rather
 * than passed through generically.
 */
function mapHomeImageResult(
  toolName: string,
  result: unknown,
): MappedImageResult | null {
  if (!isRecord(result)) return null

  if (toolName === "android_screenshot" || toolName === "camera_snapshot") {
    if (!("image" in result)) return null
    const image = validatedHomeImage(result.image)
    if (!image) {
      const { image: _stripped, ...rest } = result
      return { metadata: rest, image: null }
    }
    return {
      metadata: { targetId: result.targetId, mimeType: image.mimeType, capturedAt: image.capturedAt },
      image,
    }
  }

  if (toolName === "desktop_snapshot") {
    const { image: rawImage, ...metadata } = result
    const image = validatedHomeImage(rawImage)
    return {
      metadata: image ? { ...metadata, mimeType: image.mimeType, capturedAt: image.capturedAt } : metadata,
      image,
    }
  }

  if (toolName === "desktop_assist" && result.action === "screenshot") {
    const { image: rawImage, ...rest } = result
    const image = validatedHomeImage(rawImage)
    if (!image) return { metadata: rest, image: null }
    return {
      metadata: {
        targetId: result.targetId,
        action: "screenshot",
        mimeType: image.mimeType,
        capturedAt: image.capturedAt,
        ...(typeof result.identityConsistent === "boolean" || result.identityConsistent === null
          ? { identityConsistent: result.identityConsistent }
          : {}),
        ...(typeof result.postCheck === "string" ? { postCheck: result.postCheck } : {}),
        ...(isRecord(result.window) || result.window === null
          ? { window: result.window }
          : {}),
      },
      image,
    }
  }

  if (toolName === "browser_read_shared_tab" && result.action === "screenshot") {
    const { image: rawImage, ...rest } = result
    const image = validatedHomeImage(rawImage)
    if (!image) return { metadata: rest, image: null }
    return {
      metadata: {
        targetId: result.targetId,
        action: "screenshot",
        ...(typeof result.handle === "string" ? { handle: result.handle } : {}),
        ...(typeof result.origin === "string" ? { origin: result.origin } : {}),
        mimeType: image.mimeType,
        capturedAt: image.capturedAt,
      },
      image,
    }
  }

  if (toolName === "photo_library_find") {
    const preview = isRecord(result.preview) ? result.preview : null
    const image = preview ? validatedHomeImage(preview.image) : null
    const assetId =
      typeof preview?.assetId === "string" && preview.assetId ? preview.assetId : null
    const metadata: Record<string, unknown> = {
      ...result,
      preview: preview
        ? image
          ? { assetId, mimeType: image.mimeType, capturedAt: image.capturedAt }
          : { assetId, imageOmitted: true }
        : null,
    }
    return { metadata, image }
  }

  if (toolName === "local_video_contact_sheet" && "preview" in result) {
    const { preview, ...metadata } = result
    const image = validatedHomeImage(preview)
    return {
      metadata: {
        ...metadata,
        preview: image ? { mimeType: image.mimeType, capturedAt: image.capturedAt } : { imageOmitted: true },
      },
      image,
    }
  }

  return null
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
      const settings = deps.app.store.read("settings")
      return success(id, {
        tools: deps.app.tools
          .availableTo(deps.caller, settings, deps.app.store.read("home"))
          .map((tool) => ({
            name: tool.name,
            title: tool.title,
            description: tool.description,
            inputSchema: tool.scopedInputSchema?.(deps.caller) ?? tool.inputSchema,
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
        outcome = await executeTool(deps.app, {
          caller: deps.caller,
          tool: params.name,
          arguments: args,
          via: deps.tunnel ? "cloud" : "local",
        })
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
              text: outcome.error.message,
            },
          ],
          isError: true,
        })
      }
      const { result } = outcome
      const mappedImage = mapHomeImageResult(params.name, result)
      if (mappedImage) {
        const { metadata, image } = mappedImage
        return success(id, {
          content: [
            { type: "text", text: JSON.stringify(metadata) },
            ...(image ? [{ type: "image", data: image.data, mimeType: image.mimeType }] : []),
          ],
          structuredContent: metadata,
          isError: false,
        })
      }
      return success(id, {
        content: [{ type: "text", text: outcome.json }],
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
