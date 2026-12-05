import { HomeToolError } from "../../home/contract.ts"
import {
  WORKSPACE_UPLOAD_CHUNK_MAX_BYTES,
  WorkspaceApprovalDeniedError,
  type WorkspaceService,
} from "../../home/workspace.ts"
import { fail, json } from "../http.ts"
import type { Route, RouteContext } from "../http.ts"

/**
 * Dashboard workspace endpoints. Every route is session-only (`auth:
 * "session"`): the tunnel listener never serves them, agent keys can
 * neither list nor approve requests, and the handlers recheck the caller
 * kind themselves. The signed-in owner lists `local_pick_file` requests,
 * uploads a picked file in chunks (each chunk is one JSON body well under
 * the 1 MiB request parser cap), or approves a relative path under the
 * target's configured root — approval itself is rechecked live by the
 * workspace service against current key grants and target bindings.
 */

function bodyRecord(body: unknown): Record<string, unknown> | null {
  if (body === undefined) return {}
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  return body as Record<string, unknown>
}

function rejectUnknownKeys(
  body: Record<string, unknown>,
  allowed: readonly string[]
): Response | null {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      return fail(`Unsupported argument: ${key}.`, 400)
    }
  }
  return null
}

function sessionPrincipal(ctx: RouteContext): string | null {
  return ctx.caller.kind === "session"
    ? `session:${ctx.caller.sessionId}`
    : null
}

function workspaceService(ctx: RouteContext): WorkspaceService | null {
  const service = (ctx.app as { workspace?: WorkspaceService }).workspace
  return service ?? null
}

function unavailable(ctx: RouteContext): Response {
  ctx.app.log?.error("workspace service unavailable", {
    path: ctx.url.pathname,
  })
  return fail("Workspace is not available.", 503)
}

function routeError(ctx: RouteContext, error: unknown): Response {
  if (error instanceof WorkspaceApprovalDeniedError) {
    return fail(error.message, 403)
  }
  if (error instanceof HomeToolError) {
    const status =
      error.code === "invalid"
        ? 400
        : error.code === "too_large"
          ? 413
          : error.code === "unsupported"
            ? 422
            : error.code === "offline"
              ? 503
              : error.code === "timeout"
                ? 504
                : 404
    return fail(error.message, status)
  }
  ctx.app.log?.error("workspace request failed", {
    path: ctx.url.pathname,
    error: error instanceof Error ? error.message : String(error),
  })
  return fail("Internal error", 500)
}

function requireSession(ctx: RouteContext): Response | string {
  const principal = sessionPrincipal(ctx)
  if (!principal) return fail("Not allowed.", 403)
  const service = workspaceService(ctx)
  if (!service) return unavailable(ctx)
  return principal
}

/** Decode a canonical base64 upload chunk, or null when malformed/oversized. */
function decodeChunk(value: unknown): Buffer | null {
  if (typeof value !== "string" || value.length === 0) return null
  if (value.length % 4 !== 0) return null
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null
  const decoded = Buffer.from(value, "base64")
  if (decoded.toString("base64") !== value) return null
  return decoded
}

export const workspaceRoutes: Route[] = [
  {
    method: "GET",
    path: "/api/workspace/requests",
    auth: "session",
    async handler(ctx) {
      const principal = requireSession(ctx)
      if (principal instanceof Response) return principal
      const service = workspaceService(ctx)
      if (!service) return unavailable(ctx)
      try {
        const home = ctx.app.store.read("home")
        const keys = ctx.app.store.read("keys")
        const targetById = new Map(home.targets.map((t) => [t.id, t]))
        const requests = await service.listRequests()
        return json({
          requests: requests.map((request) => {
            const target = targetById.get(request.targetId)
            let requestedBy = "Dashboard"
            if (request.principal.startsWith("key:")) {
              const keyId = request.principal.slice("key:".length)
              const key = keys.find((entry) => entry.id === keyId)
              requestedBy = key ? key.name : "Revoked or removed key"
            }
            return {
              requestId: request.requestId,
              targetId: request.targetId,
              targetName:
                target && target.kind === "workspace" ? target.name : null,
              hasRoot:
                target !== undefined &&
                target.kind === "workspace" &&
                typeof target.root === "string",
              message: request.message,
              requestedBy,
              createdAt: request.createdAt,
              expiresAt: request.expiresAt,
            }
          }),
        })
      } catch (error) {
        return routeError(ctx, error)
      }
    },
  },
  {
    method: "POST",
    path: "/api/workspace/requests/:id/approve",
    auth: "session",
    async handler(ctx) {
      const principal = requireSession(ctx)
      if (principal instanceof Response) return principal
      const service = workspaceService(ctx)
      if (!service) return unavailable(ctx)
      const body = bodyRecord(ctx.body)
      if (!body) return fail("Request body must be a JSON object.", 400)
      const unknown = rejectUnknownKeys(body, ["artifactId", "relativePath"])
      if (unknown) return unknown
      const artifactId =
        typeof body.artifactId === "string" ? body.artifactId : undefined
      const relativePath =
        typeof body.relativePath === "string" ? body.relativePath : undefined
      if (
        (artifactId !== undefined && !artifactId.trim()) ||
        (relativePath !== undefined && !relativePath.trim())
      ) {
        return fail("Choose a file to approve.", 400)
      }
      try {
        const request = await service.approveRequest(
          ctx.params.id,
          {
            ...(artifactId !== undefined ? { artifactId } : {}),
            ...(relativePath !== undefined ? { relativePath } : {}),
          },
          principal
        )
        return json({ request })
      } catch (error) {
        return routeError(ctx, error)
      }
    },
  },
  {
    method: "POST",
    path: "/api/workspace/requests/:id/deny",
    auth: "session",
    async handler(ctx) {
      const principal = requireSession(ctx)
      if (principal instanceof Response) return principal
      const service = workspaceService(ctx)
      if (!service) return unavailable(ctx)
      const body = bodyRecord(ctx.body)
      if (!body) return fail("Request body must be a JSON object.", 400)
      const unknown = rejectUnknownKeys(body, [])
      if (unknown) return unknown
      try {
        const request = await service.denyRequest(ctx.params.id, principal)
        return json({ request })
      } catch (error) {
        return routeError(ctx, error)
      }
    },
  },
  {
    method: "POST",
    path: "/api/workspace/uploads",
    auth: "session",
    async handler(ctx) {
      const principal = requireSession(ctx)
      if (principal instanceof Response) return principal
      const service = workspaceService(ctx)
      if (!service) return unavailable(ctx)
      const body = bodyRecord(ctx.body)
      if (!body) return fail("Request body must be a JSON object.", 400)
      const unknown = rejectUnknownKeys(body, ["requestId", "targetId"])
      if (unknown) return unknown
      const requestId =
        typeof body.requestId === "string" ? body.requestId : undefined
      const targetId =
        typeof body.targetId === "string" ? body.targetId : undefined
      if (body.requestId !== undefined && !requestId?.trim()) {
        return fail("requestId must be a string.", 400)
      }
      if (body.targetId !== undefined && !targetId?.trim()) {
        return fail("targetId must be a string.", 400)
      }
      if (!requestId && !targetId) {
        return fail("requestId or targetId is required.", 400)
      }
      try {
        const upload = await service.createUpload(principal, {
          ...(requestId ? { requestId } : {}),
          ...(targetId ? { targetId } : {}),
        })
        return json({ upload })
      } catch (error) {
        return routeError(ctx, error)
      }
    },
  },
  {
    method: "POST",
    path: "/api/workspace/uploads/:id/chunks",
    auth: "session",
    async handler(ctx) {
      const principal = requireSession(ctx)
      if (principal instanceof Response) return principal
      const service = workspaceService(ctx)
      if (!service) return unavailable(ctx)
      const body = bodyRecord(ctx.body)
      if (!body) return fail("Request body must be a JSON object.", 400)
      const unknown = rejectUnknownKeys(body, ["offset", "data"])
      if (unknown) return unknown
      const offset = body.offset
      if (
        typeof offset !== "number" ||
        !Number.isSafeInteger(offset) ||
        offset < 0
      ) {
        return fail("offset must be a non-negative integer.", 400)
      }
      const decoded = decodeChunk(body.data)
      if (!decoded) return fail("data must be canonical base64.", 400)
      if (decoded.byteLength > WORKSPACE_UPLOAD_CHUNK_MAX_BYTES) {
        return fail(
          `Upload chunks are limited to ${WORKSPACE_UPLOAD_CHUNK_MAX_BYTES} bytes.`,
          413
        )
      }
      try {
        const upload = await service.appendUploadChunk(
          ctx.params.id,
          principal,
          offset,
          decoded
        )
        return json({ upload })
      } catch (error) {
        return routeError(ctx, error)
      }
    },
  },
  {
    method: "POST",
    path: "/api/workspace/uploads/:id/complete",
    auth: "session",
    async handler(ctx) {
      const principal = requireSession(ctx)
      if (principal instanceof Response) return principal
      const service = workspaceService(ctx)
      if (!service) return unavailable(ctx)
      const body = bodyRecord(ctx.body)
      if (!body) return fail("Request body must be a JSON object.", 400)
      const unknown = rejectUnknownKeys(body, ["name"])
      if (unknown) return unknown
      if (typeof body.name !== "string") {
        return fail("name must be a string.", 400)
      }
      try {
        const artifact = await service.completeUpload(
          ctx.params.id,
          principal,
          body.name
        )
        return json({ artifact })
      } catch (error) {
        return routeError(ctx, error)
      }
    },
  },
  {
    method: "DELETE",
    path: "/api/workspace/uploads/:id",
    auth: "session",
    async handler(ctx) {
      const principal = requireSession(ctx)
      if (principal instanceof Response) return principal
      const service = workspaceService(ctx)
      if (!service) return unavailable(ctx)
      try {
        await service.abortUpload(ctx.params.id, principal)
        return json({ ok: true })
      } catch (error) {
        return routeError(ctx, error)
      }
    },
  },
]
