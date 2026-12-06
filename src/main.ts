#!/usr/bin/env node
import { createServer } from "node:net"
import { createApp, startApp } from "./app.ts"
import { createAgentKey, revokeAgentKey } from "./auth.ts"
import { parseCliArgs } from "./cli-args.ts"
import { execFile } from "./exec.ts"
import { SSH_MODES } from "./ssh/config.ts"
import { JsonStore, VERSION, dataDir } from "./store.ts"
import { allTools } from "./tools/index.ts"
import type { GatewayState } from "./types.ts"

function usage(): void {
  process.stdout.write(`OFI OFO ${VERSION}

Usage:
  ofi-ofo [serve] [--port 7420] [--bind 0.0.0.0]
  ofi-ofo status
  ofi-ofo setup-token
  ofi-ofo key create <name> [--role operator|viewer] [--tools a,b,c]
  ofi-ofo key list
  ofi-ofo key revoke <keyId>
  ofi-ofo doctor

Environment:
  OFIOFO_DATA_DIR     state directory (default ~/.ofi-ofo)
  OFIOFO_PORT         dashboard/API port (default 7420)
  OFIOFO_BIND         dashboard bind address (default 0.0.0.0)
  OFIOFO_TUNNEL       "1" to publish the MCP endpoint with OpenTunnel
  OFIOFO_TUNNEL_PORT  loopback MCP port (default 7421)
  OFIOFO_TUNNEL_ROUTE stable route name (default ofi-ofo)
  OFIOFO_PUBLIC_URL   manual public URL when OpenTunnel is off
  OFIOFO_LOG_LEVEL    debug | info
`)
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

function withoutFlags(args: string[], names: string[]): string[] {
  const kept: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    if (names.includes(args[index])) {
      index += 1
      continue
    }
    kept.push(args[index])
  }
  return kept
}

function printState(state: GatewayState): void {
  const adb = state.devices.adb.length
  const ha = state.devices.homeAssistant ? "configured" : "not configured"
  process.stdout.write(
    [
      `data: ${dataDir()}`,
      `dashboard: http://${state.settings.bind}:${state.settings.port}`,
      `tunnel: ${state.settings.tunnelEnabled ? "on" : "off"} (route ${state.settings.tunnelRoute}, port ${state.settings.tunnelPort})`,
      `admin: ${state.admin ? state.admin.username : "not set up"}`,
      `keys: ${state.keys.filter((key) => !key.revokedAt).length} active, ${state.keys.length} total`,
      `adb devices: ${adb}`,
      `home assistant: ${ha}`,
      "",
    ].join("\n")
  )
}

async function portFree(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.once("error", () => resolve(false))
    server.once("listening", () => server.close(() => resolve(true)))
    server.listen(port, host)
  })
}

async function doctor(store: JsonStore): Promise<void> {
  const state = store.snapshot()
  const checks: [string, boolean, string][] = []
  const [major, minor] = process.versions.node.split(".").map(Number)
  checks.push([
    "node",
    (major === 22 && minor >= 18) || major === 24 || major === 26,
    process.versions.node,
  ])
  checks.push(["data directory", true, dataDir()])
  checks.push([
    "dashboard port",
    await portFree(state.settings.port, state.settings.bind),
    `${state.settings.bind}:${state.settings.port}`,
  ])
  checks.push([
    "tunnel port",
    await portFree(state.settings.tunnelPort),
    `127.0.0.1:${state.settings.tunnelPort}`,
  ])
  const adb = await execFile("adb", ["version"], { timeoutMs: 5000 })
  checks.push([
    "adb",
    adb.code === 0,
    adb.code === 0 ? adb.stdout.split("\n")[0] : "not found",
  ])
  checks.push([
    "home assistant",
    Boolean(state.devices.homeAssistant),
    state.devices.homeAssistant?.url ?? "not configured",
  ])
  checks.push([
    "admin",
    Boolean(state.admin),
    state.admin?.username ?? "not set up",
  ])
  for (const [name, ok, detail] of checks) {
    process.stdout.write(
      `${ok ? "ok  " : "warn"} ${name.padEnd(16)} ${detail}\n`
    )
  }
  if (!state.admin && state.setupToken) {
    process.stdout.write(`\nsetup token: ${state.setupToken.token}\n`)
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const { command, rest } = parseCliArgs(argv)

  if (
    command === "help" ||
    command === "--help" ||
    command === "-h" ||
    argv.includes("--help") ||
    argv.includes("-h")
  ) {
    usage()
    return
  }

  const store = new JsonStore()

  if (command === "status") {
    printState(store.snapshot())
    return
  }

  if (command === "setup-token") {
    const token = store.setupToken()
    process.stdout.write(token ? `${token}\n` : "Already set up.\n")
    return
  }

  if (command === "doctor") {
    await doctor(store)
    return
  }

  if (command === "key") {
    const [action, ...keyArgs] = rest
    if (action === "list") {
      for (const key of store.snapshot().keys) {
        process.stdout.write(
          [
            key.id,
            key.name,
            key.role,
            key.revokedAt ? "revoked" : "active",
            Array.isArray(key.tools) ? key.tools.join(",") || "(none)" : "all",
            key.lastUsedAt
              ? new Date(key.lastUsedAt).toISOString()
              : "never used",
          ].join("  ") + "\n"
        )
      }
      return
    }
    if (action === "revoke") {
      const id = keyArgs[0]
      if (!id) throw new Error("key revoke needs a key id")
      process.stdout.write(
        revokeAgentKey(store, id) ? "Revoked.\n" : "No such key.\n"
      )
      return
    }
    if (action === "create") {
      const name = withoutFlags(keyArgs, ["--role", "--tools"])[0]
      if (!name) throw new Error("key create needs a name")
      const roleFlag = flag(keyArgs, "--role")
      if (roleFlag !== undefined && roleFlag !== "operator" && roleFlag !== "viewer") {
        throw new Error("--role must be operator or viewer")
      }
      const role = roleFlag === "viewer" ? "viewer" : "operator"
      let tools: "*" | string[] = "*"
      if (keyArgs.includes("--tools")) {
        const toolsFlag = flag(keyArgs, "--tools")
        const names = toolsFlag
          ? toolsFlag.split(",").map((value) => value.trim()).filter(Boolean)
          : []
        if (names.length === 0) {
          throw new Error("--tools needs at least one tool name (or omit it for all tools)")
        }
        const known = new Set([
          ...allTools.map((tool) => tool.name),
          ...SSH_MODES.map((mode) => `ssh_${mode}`),
        ])
        const unknown = names.filter((tool) => !known.has(tool))
        if (unknown.length > 0) {
          throw new Error(`Unknown tool(s): ${unknown.join(", ")}`)
        }
        tools = names
      }
      const { key, token } = await createAgentKey(store, { name, role, tools })
      process.stdout.write(
        `Created ${key.id}\nToken (shown once):\n${token}\n\nUse as: Authorization: Bearer ${token}\n`
      )
      return
    }
    usage()
    return
  }

  if (command !== "serve") {
    process.stderr.write(
      `ofi-ofo: unknown command "${command}". Run "ofi-ofo --help" to list commands.\n\n`
    )
    usage()
    process.exitCode = 1
    return
  }

  const port = Number(flag(rest, "--port"))
  const bind = flag(rest, "--bind")
  if (Number.isFinite(port) && port > 0) {
    store.mutate((state) => {
      state.settings.port = Math.round(port)
    })
  }
  if (bind) {
    store.mutate((state) => {
      state.settings.bind = bind
    })
  }

  const app = createApp({ store })
  const running = await startApp(app)
  const state = store.snapshot()
  if (!state.admin && state.setupToken) {
    process.stdout.write(
      `\nFirst run. Open ${running.mainUrl}/ and enter this setup token:\n\n  ${state.setupToken.token}\n\n`
    )
  }
  const tunnel = app.tunnel.status()
  if (tunnel.state === "online" && tunnel.url) {
    process.stdout.write(`MCP URL: ${tunnel.url}\n`)
  } else if (tunnel.lastError) {
    process.stdout.write(`Tunnel: ${tunnel.lastError}\n`)
  }

  const shutdown = async () => {
    process.stdout.write("\nStopping…\n")
    await running.close()
    process.exit(0)
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
}

main().catch((error) => {
  process.stderr.write(
    `ofi-ofo: ${error instanceof Error ? error.message : String(error)}\n`
  )
  process.exit(1)
})
