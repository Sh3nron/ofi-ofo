import type { App } from "./app.ts"

export interface WorkspaceRequestView {
  requestId: string
  targetId: string
  targetName: string | null
  hasRoot: boolean
  message: string
  requestedBy: string
  createdAt: number
  expiresAt: number
}

/**
 * The dashboard view of pending workspace requests. Shared by the REST list,
 * the SSE `requests` snapshot and the bell so all three agree.
 */
export async function workspaceRequestViews(
  app: Pick<App, "workspace" | "store">
): Promise<WorkspaceRequestView[]> {
  const home = app.store.read("home")
  const keys = app.store.read("keys")
  const targetById = new Map(home.targets.map((target) => [target.id, target]))
  const requests = await app.workspace.listRequests()
  return requests.map((request) => {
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
  })
}
