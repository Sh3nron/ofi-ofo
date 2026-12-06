import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createApp, startApp, type App, type AppOptions, type RunningApp } from "../../app.ts"
import { createSession, SESSION_COOKIE } from "../../auth.ts"
import { JsonStore } from "../../store.ts"
import type {
  AuditEntry,
  DeviceConfig,
  GatewayState,
} from "../../types.ts"
import type { HomeConfig } from "../../home/contract.ts"
import type { SshConfig } from "../../ssh/config.ts"

export interface TestGatewayOptions {
  home?: HomeConfig
  ssh?: SshConfig
  devices?: DeviceConfig
  desktopDevices?: GatewayState["desktopDevices"]
  audit?: AuditEntry[]
  app?: AppOptions
  /** Runs after the app is created but before it starts listening. */
  setup?: (app: App) => void
}

export interface TestResponse {
  status: number
  headers: Headers
  text: string
  json: any
}

export interface TestGateway {
  dir: string
  store: JsonStore
  app: App
  running: RunningApp
  cookie: string
  call(
    path: string,
    options?: {
      method?: string
      body?: unknown
      cookie?: string | null
      token?: string
      headers?: Record<string, string>
    }
  ): Promise<TestResponse>
  close(): Promise<void>
}

export async function startTestGateway(
  options: TestGatewayOptions = {}
): Promise<TestGateway> {
  const dir = mkdtempSync(join(tmpdir(), "ofi-ofo-route-"))
  const store = new JsonStore(dir)
  store.mutate((state) => {
    state.settings.bind = "127.0.0.1"
    state.settings.port = 0
    state.settings.tunnelPort = 0
    state.settings.tunnelEnabled = false
    state.settings.logLevel = "error"
    if (options.home) state.home = options.home
    if (options.ssh) state.ssh = options.ssh
    if (options.devices) state.devices = options.devices
    if (options.desktopDevices) state.desktopDevices = options.desktopDevices
  })
  const cookie = `${SESSION_COOKIE}=${createSession(store).cookie}`
  const app = createApp({ store, ...(options.app ?? {}) })
  for (const entry of options.audit ?? []) app.audit.append(entry)
  options.setup?.(app)
  const running = await startApp(app)

  return {
    dir,
    store,
    app,
    running,
    cookie,
    async call(path, request = {}) {
      const headers: Record<string, string> = {
        ...(request.cookie === null ? {} : { cookie: request.cookie ?? cookie }),
        ...(request.token ? { authorization: `Bearer ${request.token}` } : {}),
        ...(request.body !== undefined
          ? { "content-type": "application/json" }
          : {}),
        ...(request.headers ?? {}),
      }
      const response = await fetch(running.mainUrl + path, {
        method: request.method ?? (request.body === undefined ? "GET" : "POST"),
        headers,
        ...(request.body !== undefined
          ? { body: JSON.stringify(request.body) }
          : {}),
      })
      const text = await response.text()
      let json: any = undefined
      try {
        json = text ? JSON.parse(text) : undefined
      } catch {
        json = undefined
      }
      return { status: response.status, headers: response.headers, text, json }
    },
    async close() {
      await running.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
