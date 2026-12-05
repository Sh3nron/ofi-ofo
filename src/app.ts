import { spawn } from "node:child_process"
import { createServer, type Server } from "node:http"
import { dirname, join } from "node:path"
import { AuditLog } from "./audit.ts"
import { createDeviceAccess } from "./devices.ts"
import { routes } from "./http/routes/index.ts"
import { requestHandler } from "./http/server.ts"
import type { Route } from "./http/http.ts"
import { createLogger } from "./logger.ts"
import { JsonStore, VERSION } from "./store.ts"
import { createTunnel } from "./tunnel.ts"
import type { ExecResult, Logger, ToolContext, TunnelManager } from "./types.ts"
import { allTools } from "./tools/index.ts"
import { ToolRegistry } from "./tools/registry.ts"

/** Server-sent events for the dashboard. */
export class EventHub {
  #clients = new Set<import("node:http").ServerResponse>()
  #timer: NodeJS.Timeout

  constructor() {
    this.#timer = setInterval(() => this.comment("ping"), 20_000)
    this.#timer.unref()
  }

  subscribe(res: import("node:http").ServerResponse): () => void {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    })
    res.write("retry: 3000\n\n")
    this.#clients.add(res)
    res.on("close", () => this.#clients.delete(res))
    return () => this.#clients.delete(res)
  }

  publish(type: string, data: unknown): void {
    const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`
    for (const client of this.#clients) {
      if (!client.writableEnded) client.write(payload)
    }
  }

  comment(value: string): void {
    for (const client of this.#clients) {
      if (!client.writableEnded) client.write(`: ${value}\n\n`)
    }
  }

  close(): void {
    clearInterval(this.#timer)
    for (const client of this.#clients) client.end()
    this.#clients.clear()
  }
}

export interface App {
  store: JsonStore
  audit: AuditLog
  tools: ToolRegistry
  ctx: ToolContext
  events: EventHub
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
}

/** Run a binary without a shell, bounded in time and output size. */
export function execFile(
  command: string,
  args: string[],
  options: { timeoutMs?: number; input?: string; maxBytes?: number } = {}
): Promise<ExecResult> {
  const timeoutMs = Math.min(
    Math.max(options.timeoutMs ?? 15_000, 500),
    120_000
  )
  const maxBytes = Math.min(
    Math.max(options.maxBytes ?? 1024 * 1024, 4096),
    8 * 1024 * 1024
  )
  return new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    let timedOut = false
    let settled = false
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] })
    } catch (error) {
      resolve({
        code: 127,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
        timedOut: false,
      })
      return
    }
    const finish = (code: number) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    }
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGKILL")
    }, timeoutMs)
    timer.unref()

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < maxBytes)
        stdout += chunk.toString("utf8").slice(0, maxBytes - stdout.length)
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < maxBytes)
        stderr += chunk.toString("utf8").slice(0, maxBytes - stderr.length)
    })
    child.on("error", (error) => {
      stderr = `${stderr}${error.message}`.slice(0, maxBytes)
      finish(127)
    })
    child.on("close", (code) => finish(code ?? (timedOut ? 124 : 1)))
    if (options.input !== undefined) {
      child.stdin?.end(options.input)
    } else {
      child.stdin?.end()
    }
  })
}

export function createApp(options: AppOptions = {}): App {
  const store = options.store ?? new JsonStore()
  const settings = store.snapshot().settings
  const log = createLogger(options.logLevel ?? settings.logLevel)
  const audit = new AuditLog(join(dirname(store.path), "audit.jsonl"))
  const tools = new ToolRegistry(allTools)
  const events = new EventHub()

  const ctx: ToolContext = {
    store,
    devices: createDeviceAccess(store),
    exec: execFile,
    fetch,
    now: () => Date.now(),
    log,
  }
  // Give the device layer the same exec wrapper the tools use, so status()
  // can ask adb about configured phones. Object.assign keeps ctx.devices the
  // same reference every tool already holds.
  Object.assign(ctx.devices, createDeviceAccess(store, ctx))

  const app: App = {
    store,
    audit,
    tools,
    ctx,
    events,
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

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening)
      reject(error)
    }
    const onListening = () => {
      server.off("error", onError)
      resolve()
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(port, host)
  })
}

export interface RunningApp {
  mainUrl: string
  tunnelUrl: string
  close(): Promise<void>
}

export async function startApp(app: App): Promise<RunningApp> {
  const settings = app.store.snapshot().settings
  const main = createServer(requestHandler(app, false))
  await listen(main, settings.port, settings.bind)
  const tunnel = createServer(requestHandler(app, true))
  await listen(tunnel, settings.tunnelPort, "127.0.0.1")

  app.log.info(`dashboard on http://${settings.bind}:${settings.port}`)
  app.log.info(
    `gateway API on http://127.0.0.1:${settings.tunnelPort} (exposed only through OpenTunnel)`
  )
  // Provisioning can take a minute (tunnel create + certificate). The
  // dashboard is already listening and follows the tunnel over SSE, so never
  // block startup on it.
  void app.tunnel.start()

  return {
    mainUrl: `http://${settings.bind}:${settings.port}`,
    tunnelUrl: `http://127.0.0.1:${settings.tunnelPort}`,
    async close() {
      await app.tunnel.stop()
      app.events.close()
      await Promise.all(
        [main, tunnel].map(
          (server) =>
            new Promise<void>((resolve) => server.close(() => resolve()))
        )
      )
    },
  }
}
