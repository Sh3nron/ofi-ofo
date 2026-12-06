import { createServer, type Server } from "node:http"
import { dirname, join } from "node:path"
import { AuditLog } from "./audit.ts"
import { callerForKey } from "./auth.ts"
import { createDeviceAccess } from "./devices.ts"
import { createDesktopService } from "./desktop/tools.ts"
import type { DesktopService } from "./desktop/service.ts"
import { execFile } from "./exec.ts"
import type { HomeTarget } from "./home/contract.ts"
import { tool as localPickFileTool } from "./home/local-pick-file.ts"
import { createHomeEventStore } from "./home/event-history.ts"
import { LOCAL_VIDEO_MAX_INPUT_BYTES } from "./home/local-video-clip.ts"
import { TRANSCRIBE_MAX_RECORDING_BYTES } from "./home/local-transcribe-recording.ts"
import { WORKSPACE_MAX_OPEN_BYTES } from "./home/workspace.ts"
import {
  createWorkspaceService,
  type WorkspaceApprovalInfo,
  type WorkspaceService,
} from "./home/workspace.ts"
import { EventHub } from "./http/events.ts"
import { routes } from "./http/routes/index.ts"
import { requestHandler } from "./http/server.ts"
import type { Route } from "./http/http.ts"
import { createLogger } from "./logger.ts"
import { canCall } from "./policy.ts"
import { SshCredentials } from "./ssh/credentials.ts"
import { createSshTools } from "./ssh/tools.ts"
import { JsonStore, VERSION } from "./store.ts"
import { createTunnel } from "./tunnel.ts"
import type { Logger, ToolContext, TunnelManager } from "./types.ts"
import { allTools } from "./tools/index.ts"
import { ToolRegistry } from "./tools/registry.ts"
import { workspaceRequestViews } from "./workspace-requests.ts"

export interface App {
  store: JsonStore
  audit: AuditLog
  tools: ToolRegistry
  ctx: ToolContext
  sshCredentials: SshCredentials
  workspace: WorkspaceService
  desktop: DesktopService
  events: EventHub
  homeEvents: ReturnType<typeof createHomeEventStore>
  tunnel: TunnelManager
  log: Logger
  routes: Route[]
  startedAt: number
  version: string
}

export interface AppOptions {
  store?: JsonStore
  tunnel?: TunnelManager
  version?: string
  logLevel?: "debug" | "info" | "warn" | "error"
  fetch?: typeof fetch
  workspace?: WorkspaceService
  workspaceDir?: string
}

/**
 * Live approval recheck for workspace requests, reusing the gateway's own
 * `canCall` policy for the `local_pick_file` tool: the requesting key must
 * still exist and be unrevoked, the tool must still be enabled for it, and
 * it must still hold a grant for this target, and the workspace target
 * must still exist with the root it had when the request was created.
 * `local_pick_file` is a read-effect tool (the dashboard administrator
 * separately approves any disclosure), so an unrevoked viewer key that
 * still has the exact tool permission and grant passes — viewer role
 * alone is not a denial. Dashboard (session) principals are the owner
 * approving their own session's requests and need no key grant.
 */
function workspaceApprovalAllowed(
  store: JsonStore,
  info: WorkspaceApprovalInfo
): boolean {
  const home = store.read("home")
  const target = home.targets.find(
    (entry): entry is Extract<HomeTarget, { kind: "workspace" }> =>
      entry.id === info.targetId && entry.kind === "workspace"
  )
  if (!target) return false
  const currentRoot = typeof target.root === "string" ? target.root : ""
  if (currentRoot !== info.rootBinding) return false
  if (info.principal.startsWith("session:")) return true
  if (!info.principal.startsWith("key:")) return false
  const keyId = info.principal.slice("key:".length)
  const key = store.read("keys").find((entry) => entry.id === keyId)
  // Revocation is checked explicitly: reconstructing a caller from the
  // store bypasses the bearer-token resolution that normally rejects
  // revoked keys, and `canCall` itself does not consult `revokedAt`.
  if (!key || key.revokedAt) return false
  const decision = canCall(
    callerForKey(key),
    localPickFileTool,
    store.read("settings"),
    home
  )
  return (
    decision.allowed &&
    (decision.targets?.some((entry) => entry.id === info.targetId) ?? false)
  )
}

export function createApp(options: AppOptions = {}): App {
  const store = options.store ?? new JsonStore()
  const settings = store.read("settings")
  const log = createLogger(options.logLevel ?? settings.logLevel)
  const audit = new AuditLog(join(dirname(store.path), "audit.jsonl"))
  const sshCredentials = new SshCredentials(join(dirname(store.path), "ssh-credentials"))
  const sshTools = createSshTools(
    sshCredentials,
    () => store.read("ssh"),
    (id) => store.read("keys").find((key) => key.id === id),
  )
  const tools = new ToolRegistry([...allTools, ...sshTools])
  const events = new EventHub()

  const deviceCtx = { exec: execFile, now: Date.now }
  const desktop = createDesktopService(store)
  const ctx: ToolContext = {
    ...deviceCtx,
    devices: createDeviceAccess(store, deviceCtx),
    desktop,
    fetch: options.fetch ?? fetch,
  }

  const workspace =
    options.workspace ??
    createWorkspaceService({
      rootDir: options.workspaceDir ?? join(dirname(store.path), "workspace"),
      getTargets: () => store.read("home").targets,
      authorizeApproval: (info) => workspaceApprovalAllowed(store, info),
      // Each tool passes its own input cap to `workspace.open`; this is the
      // service-wide ceiling, set to the largest cap any tool requests so a
      // video clip source is not rejected by the default 16 MiB artifact size.
      maxOpenBytes: Math.max(
        WORKSPACE_MAX_OPEN_BYTES,
        TRANSCRIBE_MAX_RECORDING_BYTES,
        LOCAL_VIDEO_MAX_INPUT_BYTES
      ),
      sweepIntervalMs: 60_000,
      onRequestsChanged: () => publishRequests(),
    })
  let workspaceRef: WorkspaceService = workspace
  function publishRequests(): void {
    void workspaceRequestViews({ workspace: workspaceRef, store })
      .then((requests) => {
        events.publish("requests", { count: requests.length, requests })
      })
      .catch(() => {
        // The requests feed is best effort; the list route retries on demand.
      })
  }
  workspaceRef = workspace

  const app: App = {
    store,
    audit,
    tools,
    ctx,
    sshCredentials,
    workspace,
    desktop,
    events,
    homeEvents: createHomeEventStore({
      path: join(dirname(store.path), "home-events.json"),
      homeAssistant: () => ctx.devices.homeAssistant(),
      targets: () => store.read("settings").tools.home_get_events === false ? [] : store.read("home").targets,
      now: ctx.now,
    }),
    tunnel:
      options.tunnel ??
      createTunnel({
        store,
        profile: "ofi-ofo",
        log,
      }),
    log,
    routes,
    startedAt: Date.now(),
    version: options.version ?? VERSION,
  }

  audit.subscribe((entry) => events.publish("audit", entry))
  app.tunnel.onStatus((status) => events.publish("tunnel", status))
  return app
}

function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening)
      reject(error)
    }
    const onListening = () => {
      server.off("error", onError)
      const address = server.address()
      if (address && typeof address !== "string") resolve(address.port)
      else reject(new Error("Expected a TCP listening address"))
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(port, host)
  })
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()))
}

export interface RunningApp {
  mainUrl: string
  tunnelUrl: string
  close(): Promise<void>
}

export async function startApp(app: App): Promise<RunningApp> {
  const settings = app.store.read("settings")
  const main = createServer(requestHandler(app, false))
  const tunnel = createServer(requestHandler(app, true))
  let mainUrl: string
  let tunnelUrl: string
  try {
    const mainPort = await listen(main, settings.port, settings.bind)
    const tunnelPort = await listen(tunnel, settings.tunnelPort, "127.0.0.1")
    const host = settings.bind.includes(":") ? `[${settings.bind}]` : settings.bind
    mainUrl = `http://${host}:${mainPort}`
    tunnelUrl = `http://127.0.0.1:${tunnelPort}`
  } catch (error) {
    app.events.close()
    await Promise.all([
      closeServer(main),
      closeServer(tunnel),
      app.workspace.close().catch(() => {}),
    ])
    throw error
  }

  app.log.info(`dashboard on ${mainUrl}`)
  app.log.info(`gateway API on ${tunnelUrl} (exposed only through OpenTunnel)`)
  // Provisioning can take a minute (tunnel create + certificate). The
  // dashboard is already listening and follows the tunnel over SSE, so never
  // block startup on it.
  void app.tunnel.start()
  app.homeEvents.refresh()

  return {
    mainUrl,
    tunnelUrl,
    async close() {
      app.events.close()
      app.desktop.close()
      app.homeEvents.stop()
      await Promise.all([
        closeServer(main),
        closeServer(tunnel),
        app.tunnel.stop(),
        app.workspace.close().catch(() => {}),
      ])
    },
  }
}
