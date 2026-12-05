#!/usr/bin/env node
/**
 * OFI OFO workstation browser companion.
 *
 * Listens for authenticated requests from the OFI OFO gateway and drives the
 * operator's real Chrome-family browser exclusively through the official
 * upstream Anomaly/OpenCode `browse` MCP server (`browse mcp`, spawned as a
 * local child speaking newline-delimited JSON-RPC over stdio), which talks to
 * the upstream relay and browser extension. The companion forces
 * OPENCODE_BROWSER_TOOLS=plain for that subprocess so the relay exposes the
 * granular plain tools (navigate, snapshot, click, fill, press, select,
 * scroll, hover, screenshot, handoff, tabs, status) instead of the
 * execute-only surface a non-OpenCode client would otherwise get. Upstream
 * `eval`/`execute`, network/console capture, recording, upload, emulate,
 * webmcp, dialog and settings tools are never called.
 *
 * Security shape:
 * - Loopback bind by default. A non-loopback bind requires TLS cert/key env.
 * - Bearer token from OFIOFO_BROWSER_TOKEN (timing-safe comparison).
 * - Requests carrying a browser Origin header are refused (this API is
 *   machine-to-machine; that also blocks DNS-rebinding from web pages).
 * - Only tabs the user lent via the upstream toolbar button (tabs list
 *   `lent: true`), or tabs this companion created as managed background
 *   tabs, can be acted on. Leases are mutually exclusive per tab and bound
 *   to the tab's current origin; the per-request origin allowlist (from the
 *   gateway target) is rechecked before and after every action, and the
 *   same allowlist is handed to upstream when a managed tab is opened so
 *   its own navigation guard enforces it too.
 * - Mutating upstream calls are sent exactly once. Transport failures on a
 *   mutation are reported as ambiguous and never retried automatically.
 * - The spawned upstream subprocess runs with its ALLOW_* security switches
 *   stripped, OPENCODE_BROWSER_TOOLS=plain, relay autostart off and update
 *   checks off; upstream protections are not weakened. A dedicated upstream
 *   relay (separate OPENCODE_BROWSER_HOME/PORT, normally a separate Chrome
 *   profile) is expected; see docs/tools/browser_control.md.
 */
import { spawn } from "node:child_process"
import { createHash, randomUUID, timingSafeEqual } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer as createHttpServer } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import path from "node:path"
import { fileURLToPath } from "node:url"

const MAX_BODY_BYTES = 64 * 1024
const MAX_SNAPSHOT_CHARS = 80_000
const MAX_TITLE_LENGTH = 200
const MAX_SCREENSHOT_BYTES = 512 * 1024
const MAX_TABS = 50
const DEFAULT_TIMEOUT_MS = 35_000
const HANDOFF_CALL_TIMEOUT_MS = 110_000
const MANAGED_GROUP = "ofi-ofo"

const READ_ACTIONS = new Set(["list", "snapshot", "screenshot"])
const WRITE_ACTIONS = new Set([
  "open", "navigate", "click", "fill", "press", "select", "scroll", "hover", "handoff", "close",
])

const STRIPPED_ENV = [
  "OPENCODE_BROWSER_ALLOW_NODE",
  "OPENCODE_BROWSER_ALLOW_ALL_COOKIES",
  "OPENCODE_BROWSER_ALLOW_FOREGROUND",
  "OPENCODE_BROWSER_ALLOW_ALL_STORAGE",
  "OPENCODE_BROWSER_ALLOW_FILE_URLS",
]

const REF_PATTERN = /^(?:f\d+)?e\d{1,7}$/
// Best-effort label guard for fill: a snapshot line naming a password,
// one-time code or payment field is never filled through this gateway.
const SENSITIVE_LABEL = /(password|passwd|one[- ]time|otp\b|\bpin\b|card|cvv|cvc|credit|expir|ssn|social security)/i

class CompanionError extends Error {
  constructor(code, httpStatus, message) {
    super(message)
    this.code = code
    this.httpStatus = httpStatus
  }
}

function invalid(message = "The browser request was invalid.") {
  return new CompanionError("invalid", 400, message)
}
function notFound() {
  return new CompanionError("not_found", 404, "That browser tab is not available. List the shared tabs again.")
}
function conflict(message = "That browser tab is in use by another principal, or its snapshot is stale. Take a fresh snapshot.") {
  return new CompanionError("conflict", 409, message)
}
function unsupportedOrigin() {
  return new CompanionError("unsupported_origin", 409, "That page origin is not allowed for this browser target.")
}
function refusedField() {
  return new CompanionError("refused", 422, "That field looks like a password, one-time code, or payment field, so it was not filled.")
}
function unavailable(message = "The browser is unavailable.") {
  return new CompanionError("unavailable", 503, message)
}

function isLoopbackHost(host) {
  const value = String(host || "").toLowerCase().replace(/^\[|\]$/g, "")
  return value === "localhost" || value === "127.0.0.1" || value === "::1"
}

/** Origin + path only: query strings and fragments can carry tokens. */
function safeUrlText(value, max = 300) {
  if (typeof value !== "string") return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
    return `${url.origin}${url.pathname}`.slice(0, max)
  } catch {
    return undefined
  }
}

function originOf(value) {
  if (typeof value !== "string") return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
    return url.origin
  } catch {
    return undefined
  }
}

function boundedTitle(value) {
  if (typeof value !== "string") return ""
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, MAX_TITLE_LENGTH)
}

function parseArgs(argv, env) {
  const config = {
    host: env.OFIOFO_BROWSER_HOST || "127.0.0.1",
    port: 7431,
    bin: env.OFIOFO_BROWSE_BIN || "browse",
    args: undefined,
    relayPort: env.OFIOFO_BROWSE_RELAY_PORT || env.OPENCODE_BROWSER_PORT || undefined,
    tlsCert: env.OFIOFO_BROWSER_TLS_CERT || undefined,
    tlsKey: env.OFIOFO_BROWSER_TLS_KEY || undefined,
    token: env.OFIOFO_BROWSER_TOKEN || env.OFIOFO_COMPANION_BROWSER_TOKEN || "",
    timeoutMs: DEFAULT_TIMEOUT_MS,
    help: false,
  }
  const portText = env.OFIOFO_BROWSER_PORT
  if (portText !== undefined && portText !== "") {
    const port = Number(portText)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("OFIOFO_BROWSER_PORT must be a port number.")
    config.port = port
  }
  const timeoutText = env.OFIOFO_BROWSE_TIMEOUT_MS
  if (timeoutText) {
    const timeout = Number(timeoutText)
    if (Number.isInteger(timeout) && timeout >= 1000) config.timeoutMs = timeout
  }
  if (env.OFIOFO_BROWSE_MCP_ARGS_JSON) {
    const parsed = JSON.parse(env.OFIOFO_BROWSE_MCP_ARGS_JSON)
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
      throw new Error("OFIOFO_BROWSE_MCP_ARGS_JSON must be a JSON array of strings.")
    }
    config.args = parsed
  }
  const extraArgs = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      const value = argv[index + 1]
      if (value === undefined) throw new Error(`Missing value for ${arg}.`)
      index += 1
      return value
    }
    if (arg === "--help" || arg === "-h") config.help = true
    else if (arg === "--host") config.host = next()
    else if (arg === "--port") {
      const port = Number(next())
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--port must be a port number.")
      config.port = port
    } else if (arg === "--browse-bin") config.bin = next()
    else if (arg === "--browse-arg") extraArgs.push(next())
    else if (arg === "--browse-relay-port") config.relayPort = next()
    else if (arg === "--tls-cert") config.tlsCert = next()
    else if (arg === "--tls-key") config.tlsKey = next()
    else throw new Error(`Unknown argument: ${arg}. Run with --help.`)
  }
  if (extraArgs.length) config.args = extraArgs
  if (config.args === undefined) config.args = ["mcp"]
  return config
}

const HELP = `OFI OFO browser companion

Usage: node companion/browser.mjs [options]

Options:
  --host <address>         Bind address (default OFIOFO_BROWSER_HOST or 127.0.0.1)
  --port <port>            Port (default OFIOFO_BROWSER_PORT or 7431)
  --browse-bin <command>   Upstream browse executable (default OFIOFO_BROWSE_BIN or "browse")
  --browse-arg <arg>       Argument for the browse executable, repeatable (default: mcp)
  --browse-relay-port <n>  Pin OPENCODE_BROWSER_PORT for the upstream relay
  --tls-cert <path>        TLS certificate (required with --tls-key for non-loopback binds)
  --tls-key <path>         TLS private key
  --help                   Show this help

Environment:
  OFIOFO_BROWSER_TOKEN        Required shared token the gateway sends
  OFIOFO_BROWSER_HOST/PORT    Bind overrides
  OFIOFO_BROWSER_TLS_CERT/KEY TLS files for off-host binds
  OFIOFO_BROWSE_BIN           Upstream browse executable
  OFIOFO_BROWSE_MCP_ARGS_JSON JSON string array replacing the default ["mcp"] args
  OFIOFO_BROWSE_RELAY_PORT    Pin the dedicated upstream relay port
  OFIOFO_BROWSE_TIMEOUT_MS    Upstream call timeout (default 35000)
  OPENCODE_BROWSER_HOME/PORT  Passed through to the dedicated upstream relay profile

The companion always spawns the upstream server with
OPENCODE_BROWSER_TOOLS=plain, relay autostart disabled and the upstream
ALLOW_* security switches stripped from its environment. Start the dedicated
relay yourself (browse serve) with the same OPENCODE_BROWSER_TOOLS=plain.
`

/** Newline-delimited JSON-RPC MCP client for one spawned `browse mcp` child. */
class BrowseMcpClient {
  constructor({ bin, args, relayPort, timeoutMs }) {
    this.bin = bin
    this.args = args
    this.relayPort = relayPort
    this.timeoutMs = timeoutMs
    this.child = null
    this.starting = null
    this.pending = new Map()
    this.buffer = ""
    this.nextId = 1
    this.stderrTail = ""
  }

  childEnv() {
    const env = { ...process.env }
    for (const name of STRIPPED_ENV) delete env[name]
    env.OPENCODE_BROWSER_TOOLS = "plain"
    env.OPENCODE_BROWSER_AUTOSTART = "false"
    env.OPENCODE_BROWSER_UPDATE_CHECK = "0"
    if (this.relayPort) env.OPENCODE_BROWSER_PORT = String(this.relayPort)
    return env
  }

  async ensureStarted() {
    if (this.child && !this.child.killed) return
    if (this.starting) return this.starting
    this.starting = this.start()
    try {
      await this.starting
    } finally {
      this.starting = null
    }
  }

  async start() {
    const child = spawn(this.bin, this.args, {
      env: this.childEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    this.child = child
    this.buffer = ""
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk) => this.onData(chunk))
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-8192)
    })
    child.on("error", (error) => {
      this.failAll(error)
      if (this.child === child) this.child = null
    })
    child.on("exit", () => {
      this.failAll(new Error("browse mcp exited"))
      if (this.child === child) this.child = null
    })
    try {
      await this.rawRequest("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "ofi-ofo-browser-companion", version: "0.1.0" },
      }, 15_000)
      this.notify("notifications/initialized", {})
    } catch (error) {
      try { child.kill() } catch { /* already gone */ }
      if (this.child === child) this.child = null
      throw error
    }
  }

  onData(chunk) {
    this.buffer += chunk
    for (;;) {
      const index = this.buffer.indexOf("\n")
      if (index < 0) break
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      if (message && typeof message === "object" && "id" in message && typeof message.method === "string") {
        this.writeLine({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unsupported" } })
        continue
      }
      const pending = this.pending.get(message?.id)
      if (!pending) continue
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error) pending.reject(new Error(String(message.error.message || "upstream error").slice(0, 300)))
      else pending.resolve(message.result)
    }
  }

  failAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  writeLine(value) {
    if (!this.child?.stdin.writable) throw new Error("browse mcp is not running")
    this.child.stdin.write(`${JSON.stringify(value)}\n`)
  }

  notify(method, params) {
    this.writeLine({ jsonrpc: "2.0", method, params })
  }

  rawRequest(method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = this.nextId
      this.nextId += 1
      const timer = setTimeout(() => {
        this.pending.delete(id)
        const error = new Error(`${method} timed out`)
        error.name = "TimeoutError"
        reject(error)
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.writeLine({ jsonrpc: "2.0", id, method, params })
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(error)
      }
    })
  }

  stop() {
    if (this.child) {
      try { this.child.stdin.end() } catch { /* ignore */ }
      try { this.child.kill() } catch { /* ignore */ }
      this.child = null
    }
    this.failAll(new Error("browse mcp stopped"))
  }

  /**
   * Call one plain upstream tool. Read-only calls may restart a dead child
   * and retry once after a transport failure; mutating calls are never
   * retried (their outcome after a transport failure is ambiguous).
   */
  async callTool(name, args, { mutating = false, timeoutMs } = {}) {
    const effectiveTimeout = timeoutMs ?? this.timeoutMs
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.ensureStarted()
        const result = await this.rawRequest("tools/call", { name, arguments: args }, effectiveTimeout)
        return this.toolResult(result, name)
      } catch (error) {
        if (error instanceof CompanionError) throw error
        const message = String(error?.message || "")
        const transport = error?.name === "TimeoutError" || /timed out|not running|exited|ENOENT|EPIPE/i.test(message)
        if (!mutating && transport && attempt === 0) {
          this.stop()
          continue
        }
        if (error?.name === "TimeoutError") {
          throw new CompanionError("timeout", 504, mutating
            ? "The browser action timed out and may or may not have happened; it was not retried automatically."
            : "The browser timed out.")
        }
        throw unavailable("The upstream browser relay is unavailable.")
      }
    }
    throw unavailable("The upstream browser relay is unavailable.")
  }

  toolResult(result, name) {
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      throw unavailable("The upstream browser returned an invalid response.")
    }
    if (result.isError) {
      const text = this.textContent(result).slice(0, 1000)
      const outcome = this.jsonContent(result)?.outcome
      if (outcome === "timeout") {
        throw new CompanionError("timeout", 504, "The handoff timed out waiting for the user.")
      }
      if (outcome === "closed" || outcome === "cancelled") throw notFound()
      if (/stale|Unknown snapshot ref|not in the latest snapshot|call .*snapshot.*again/i.test(text)) {
        throw new CompanionError("stale", 409, "That snapshot ref is stale. Take a fresh snapshot.")
      }
      if (/no such tab|tab .* (not found|gone|closed|unavailable)|unknown tab|not.*attached|isn't paired|no browser.*connected/i.test(text)) {
        throw notFound()
      }
      if (/allowlist|allowedOrigins|not allowed.*origin|domain allowlist/i.test(text)) {
        throw unsupportedOrigin()
      }
      throw unavailable(`The upstream browser could not complete ${name}.`)
    }
    return result
  }

  textContent(result) {
    const blocks = Array.isArray(result?.content) ? result.content : []
    return blocks
      .filter((item) => item && typeof item === "object" && (item.type === "text" || typeof item.text === "string"))
      .map((item) => String(item.text ?? ""))
      .join("\n")
  }

  /** Structured content when present, else the JSON text plain tools return. */
  jsonContent(result) {
    const structured = result?.structuredContent
    if (structured && typeof structured === "object" && !Array.isArray(structured)) return structured
    const text = this.textContent(result).trim()
    if (!text) return {}
    try {
      const parsed = JSON.parse(text)
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }
}

function createState(client) {
  return {
    client,
    tabs: new Map(), // handle -> record
    lentByTabId: new Map(), // upstream tab id -> handle
    locks: new Map(),
  }
}

async function withLock(state, key, fn) {
  const previous = state.locks.get(key) ?? Promise.resolve()
  let release
  const current = new Promise((resolve) => { release = resolve })
  const chain = previous.then(() => current)
  state.locks.set(key, chain)
  await previous
  try {
    return await fn()
  } finally {
    release()
    if (state.locks.get(key) === chain) state.locks.delete(key)
  }
}

function newHandle() {
  return randomUUID()
}

function publicTab(record, principal) {
  return {
    handle: record.handle,
    kind: record.kind,
    origin: record.origin,
    url: record.url ?? record.origin,
    title: record.title ?? "",
    leased: record.leasePrincipal !== null && record.leasePrincipal === principal,
  }
}

function tabInfoList(result) {
  const value = result?.structuredContent && typeof result.structuredContent === "object"
    ? result.structuredContent
    : null
  const fromStructured = Array.isArray(value?.tabs) ? value.tabs : undefined
  if (fromStructured) return fromStructured
  const parsed = (() => {
    try { return JSON.parse(result?.content?.[0]?.text ?? "{}") } catch { return {} }
  })()
  return Array.isArray(parsed.tabs) ? parsed.tabs : []
}

async function listUpstreamTabs(state) {
  const result = await state.client.callTool("tabs", { action: "list" })
  return tabInfoList(result)
}

function infoByTabId(infos, tabId) {
  return infos.find((item) => item && typeof item === "object" && item.tab === tabId)
}

/** Adopt (or reconcile) user-lent tabs from the upstream tabs list. */
async function discoverLentTabs(state, allowedOrigins) {
  const infos = await listUpstreamTabs(state)
  const seen = new Set()
  for (const info of infos.slice(0, 100)) {
    if (!info || typeof info !== "object" || info.lent !== true) continue
    const tabId = info.tab
    const origin = originOf(info.url)
    if (!Number.isInteger(tabId) || !origin || !allowedOrigins.includes(origin)) continue
    seen.add(tabId)
    const existingHandle = state.lentByTabId.get(tabId)
    const existing = existingHandle ? state.tabs.get(existingHandle) : undefined
    if (existing) {
      if (existing.origin !== origin) {
        existing.origin = origin
        existing.generation += 1
        existing.lastSnapshot = undefined
      }
      existing.url = safeUrlText(info.url) ?? origin
      existing.title = boundedTitle(info.title)
      continue
    }
    const handle = newHandle()
    state.tabs.set(handle, {
      handle,
      kind: "lent",
      tabId,
      origin,
      url: safeUrlText(info.url) ?? origin,
      title: boundedTitle(info.title),
      leasePrincipal: null,
      generation: 0,
      lastSnapshot: undefined,
      handoffInFlight: false,
    })
    state.lentByTabId.set(tabId, handle)
  }
  // Revoked lent tabs (user took the tab back) leave the lent list.
  for (const [tabId, handle] of [...state.lentByTabId.entries()]) {
    if (!seen.has(tabId)) {
      state.lentByTabId.delete(tabId)
      state.tabs.delete(handle)
    }
  }
  // Managed tabs upstream no longer reports (closed by user or idle cleanup) are gone.
  const liveManaged = new Set(
    infos.filter((item) => item && item.lent !== true).map((item) => item.tab),
  )
  for (const record of [...state.tabs.values()]) {
    if (record.kind === "managed" && !liveManaged.has(record.tabId)) {
      state.tabs.delete(record.handle)
    }
  }
}

function getVisibleRecord(state, handle, principal) {
  const record = state.tabs.get(handle)
  if (!record) throw notFound()
  if (record.kind === "managed" && record.leasePrincipal !== principal) throw notFound()
  return record
}

/**
 * Refresh one record from the upstream tabs list: confirms the tab still
 * exists in the expected role (lent tabs must still be lent), and detects
 * origin changes, which invalidate outstanding snapshot refs.
 */
async function refreshRecord(state, record, allowedOrigins, { allowDisallowedOrigin = false } = {}) {
  const infos = await listUpstreamTabs(state)
  const info = infoByTabId(infos, record.tabId)
  if (!info) {
    dropRecord(state, record)
    throw notFound()
  }
  if (record.kind === "lent" && info.lent !== true) {
    dropRecord(state, record)
    throw notFound()
  }
  if (record.kind === "managed" && info.lent === true) {
    dropRecord(state, record)
    throw notFound()
  }
  const origin = originOf(info.url)
  if (!origin) {
    record.generation += 1
    record.lastSnapshot = undefined
    throw unavailable("The browser page could not be identified.")
  }
  const changed = origin !== record.origin
  if (changed) {
    record.origin = origin
    record.generation += 1
    record.lastSnapshot = undefined
  }
  record.url = safeUrlText(info.url) ?? origin
  record.title = boundedTitle(info.title)
  if (!allowedOrigins.includes(origin) && !allowDisallowedOrigin) throw unsupportedOrigin()
  return { info, changed, origin }
}

function dropRecord(state, record) {
  state.tabs.delete(record.handle)
  if (record.kind === "lent") state.lentByTabId.delete(record.tabId)
}

function assertAllowedOrigin(origin, allowedOrigins) {
  if (!allowedOrigins.includes(origin)) throw unsupportedOrigin()
}

async function handleList(state, principal, allowedOrigins) {
  await withLock(state, "discover", () => discoverLentTabs(state, allowedOrigins))
  const tabs = [...state.tabs.values()]
    .filter((record) => allowedOrigins.includes(record.origin))
    .filter((record) => record.kind === "lent" || record.leasePrincipal === principal)
    .slice(0, MAX_TABS)
    .map((record) => publicTab(record, principal))
  return { tabs }
}

async function handleSnapshot(state, principal, allowedOrigins, handle) {
  const record = getVisibleRecord(state, handle, principal)
  return withLock(state, `tab:${handle}`, async () => {
    if (!state.tabs.has(handle)) throw notFound()
    await refreshRecord(state, record, allowedOrigins)
    const result = await state.client.callTool("snapshot", { tab: record.tabId, timeout: 10000 })
    const text = state.client.textContent(result).slice(0, MAX_SNAPSHOT_CHARS)
    if (!text) throw unavailable("The browser returned an empty snapshot.")
    await refreshRecord(state, record, allowedOrigins)
    record.lastSnapshot = text
    record.generation += 1
    return {
      handle,
      origin: record.origin,
      url: record.url,
      title: record.title,
      snapshotId: record.generation,
      snapshot: text,
    }
  })
}

async function handleScreenshot(state, principal, allowedOrigins, handle) {
  const record = getVisibleRecord(state, handle, principal)
  return withLock(state, `tab:${handle}`, async () => {
    if (!state.tabs.has(handle)) throw notFound()
    await refreshRecord(state, record, allowedOrigins)
    const result = await state.client.callTool("screenshot", {
      tab: record.tabId,
      format: "jpeg",
      quality: 60,
    })
    const blocks = Array.isArray(result?.content) ? result.content : []
    const image = blocks.find((item) => item && item.type === "image" && typeof item.data === "string")
    if (!image) throw unavailable("The browser returned no screenshot.")
    const bytes = Buffer.from(image.data, "base64")
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_SCREENSHOT_BYTES) {
      throw new CompanionError("too_large", 413, "The browser screenshot is above the size limit.")
    }
    const mimeType = image.mimeType === "image/png" ? "image/png" : image.mimeType === "image/jpeg" ? "image/jpeg" : undefined
    if (!mimeType) throw unavailable("The browser returned an unsupported screenshot.")
    return {
      handle,
      origin: record.origin,
      mimeType,
      data: bytes.toString("base64"),
    }
  })
}

function acquireLease(record, principal) {
  if (record.kind === "managed") {
    if (record.leasePrincipal !== principal) throw notFound()
    return
  }
  if (record.leasePrincipal === null) {
    record.leasePrincipal = principal
    return
  }
  if (record.leasePrincipal !== principal) throw conflict()
}

function assertSnapshotUsable(record, ref, snapshotId) {
  if (snapshotId !== undefined && snapshotId !== record.generation) throw conflict()
  if (ref) {
    if (!record.lastSnapshot) throw conflict()
    const wanted = `[ref=${ref}]`
    if (!record.lastSnapshot.includes(wanted)) throw conflict()
  }
}

function guardSensitiveFill(record, ref) {
  if (!record.lastSnapshot) throw conflict()
  const line = record.lastSnapshot
    .split("\n")
    .find((entry) => entry.includes(`[ref=${ref}]`))
  if (!line) throw conflict()
  if (SENSITIVE_LABEL.test(line)) throw refusedField()
}

/** Update a record from a plain tool result's aftermath, then recheck scope. */
function applyAftermath(state, record, result, allowedOrigins) {
  const value = state.client.jsonContent(result)
  const urlText = typeof value.url === "string" ? value.url : undefined
  const origin = urlText ? originOf(urlText) : undefined
  if (origin) {
    if (origin !== record.origin) record.lastSnapshot = undefined
    record.origin = origin
    record.url = safeUrlText(urlText) ?? origin
  }
  if (typeof value.title === "string") record.title = boundedTitle(value.title)
  record.generation += 1
  record.lastSnapshot = undefined
  if (origin) assertAllowedOrigin(origin, allowedOrigins)
  return value
}

async function mutateWithTool(state, record, principal, allowedOrigins, options) {
  acquireLease(record, principal)
  // A navigate to an allowlisted URL may start from a page that landed on a
  // disallowed origin (for example after a refused redirect); every other
  // action fails closed while the current origin is outside the allowlist.
  const refreshed = await refreshRecord(state, record, allowedOrigins, {
    allowDisallowedOrigin: options.tool === "navigate",
  })
  if (options.snapshotId !== undefined && options.snapshotId !== record.generation) throw conflict()
  if (options.ref) assertSnapshotUsable(record, options.ref, options.snapshotId)
  if (refreshed.changed && options.ref) throw conflict()
  if (options.fillGuard) guardSensitiveFill(record, options.ref)
  if (options.isHandoff) record.handoffInFlight = true
  try {
    const result = await state.client.callTool(options.tool, options.args, {
      mutating: true,
      timeoutMs: options.timeoutMs,
    })
    const value = applyAftermath(state, record, result, allowedOrigins)
    return { value, result }
  } finally {
    if (options.isHandoff) record.handoffInFlight = false
  }
}

async function handleOpen(state, principal, allowedOrigins, urlText) {
  const url = parsePublicUrl(urlText, allowedOrigins)
  return withLock(state, "open", async () => {
    const result = await state.client.callTool("navigate", {
      url: url.href,
      allowedOrigins,
      group: MANAGED_GROUP,
      keepOpen: true,
      waitUntil: "domcontentloaded",
      timeout: 30000,
    }, { mutating: true, timeoutMs: 40_000 })
    const value = state.client.jsonContent(result)
    const tabId = value.tab
    const origin = originOf(value.url)
    if (!Number.isInteger(tabId) || !origin) {
      // Best effort: tab id may be in the tabs list under our group; without an
      // id we cannot address the tab safely, so report unavailable.
      throw unavailable("The browser opened a tab but did not identify it.")
    }
    const record = {
      handle: newHandle(),
      kind: "managed",
      tabId,
      origin,
      url: safeUrlText(value.url) ?? origin,
      title: boundedTitle(value.title),
      leasePrincipal: principal,
      generation: 1,
      lastSnapshot: undefined,
      handoffInFlight: false,
    }
    if (!allowedOrigins.includes(origin)) {
      await state.client.callTool("tabs", { action: "close", tab: tabId }, { mutating: true }).catch(() => {})
      throw unsupportedOrigin()
    }
    state.tabs.set(record.handle, record)
    return {
      handle: record.handle,
      origin: record.origin,
      url: record.url,
      title: record.title,
      snapshotId: record.generation,
    }
  })
}

async function handleControl(state, principal, allowedOrigins, body) {
  const action = body.action
  if (action === "open") {
    return handleOpen(state, principal, allowedOrigins, body.url)
  }
  const handle = body.handle
  const record = getVisibleRecord(state, handle, principal)
  // A handoff holds the per-tab lock while it waits for the user (up to 90s).
  // Closing must still work during that wait: bypass the lock and close
  // upstream directly (upstream ends the handoff as closed/cancelled).
  // Every other action fails fast instead of queueing behind the handoff.
  if (record.handoffInFlight) {
    if (action !== "close") throw conflict("That browser tab is waiting on the user in a handoff. Wait for it to finish or close the tab.")
    if (record.kind === "lent" && record.leasePrincipal !== null && record.leasePrincipal !== principal) {
      throw conflict()
    }
    await state.client.callTool("tabs", { action: "close", tab: record.tabId }, { mutating: true })
    dropRecord(state, record)
    return { handle, closed: true }
  }
  return withLock(state, `tab:${handle}`, async () => {
    if (!state.tabs.has(handle)) throw notFound()
    const done = (value) => ({
      handle,
      origin: record.origin,
      url: record.url,
      title: record.title,
      snapshotId: record.generation,
      ...(value && typeof value.outcome === "string" ? {} : {}),
    })
    switch (action) {
      case "navigate": {
        const url = parsePublicUrl(body.url, allowedOrigins)
        const { value } = await mutateWithTool(state, record, principal, allowedOrigins, {
          tool: "navigate",
          args: { tab: record.tabId, url: url.href, waitUntil: "domcontentloaded", timeout: 30000 },
          timeoutMs: 40_000,
        })
        return { handle, origin: record.origin, url: record.url, title: record.title, snapshotId: record.generation, navigated: value.navigated !== false }
      }
      case "click":
      case "hover": {
        await mutateWithTool(state, record, principal, allowedOrigins, {
          tool: action,
          args: { tab: record.tabId, ref: body.ref, timeout: 10000 },
          ref: body.ref,
          snapshotId: body.snapshotId,
        })
        return done()
      }
      case "fill": {
        await mutateWithTool(state, record, principal, allowedOrigins, {
          tool: "fill",
          args: { tab: record.tabId, ref: body.ref, value: body.value, timeout: 10000 },
          ref: body.ref,
          snapshotId: body.snapshotId,
          fillGuard: true,
        })
        return done()
      }
      case "select": {
        await mutateWithTool(state, record, principal, allowedOrigins, {
          tool: "select",
          args: { tab: record.tabId, ref: body.ref, values: body.value, timeout: 10000 },
          ref: body.ref,
          snapshotId: body.snapshotId,
        })
        return done()
      }
      case "press": {
        const args = { tab: record.tabId, key: body.key, timeout: 10000 }
        if (body.ref) args.ref = body.ref
        await mutateWithTool(state, record, principal, allowedOrigins, {
          tool: "press",
          args,
          ref: body.ref,
          snapshotId: body.snapshotId,
        })
        return done()
      }
      case "scroll": {
        const args = { tab: record.tabId, timeout: 10000 }
        if (body.ref) args.ref = body.ref
        if (body.deltaY !== undefined) args.deltaY = body.deltaY
        await mutateWithTool(state, record, principal, allowedOrigins, {
          tool: "scroll",
          args,
          ref: body.ref,
          snapshotId: body.snapshotId,
        })
        return done()
      }
      case "handoff": {
        const { value } = await mutateWithTool(state, record, principal, allowedOrigins, {
          tool: "handoff",
          args: { tab: record.tabId, message: body.message, timeoutSeconds: 90 },
          timeoutMs: HANDOFF_CALL_TIMEOUT_MS,
          isHandoff: true,
        })
        if (value.outcome && value.outcome !== "continued") {
          if (value.outcome === "timeout") {
            throw new CompanionError("timeout", 504, "The handoff timed out waiting for the user.")
          }
          throw notFound()
        }
        return { ...done(), handoff: "completed" }
      }
      case "close": {
        if (record.kind === "lent" && record.leasePrincipal !== null && record.leasePrincipal !== principal) {
          throw conflict()
        }
        await state.client.callTool("tabs", { action: "close", tab: record.tabId }, { mutating: true })
        dropRecord(state, record)
        return { handle, closed: true }
      }
      default:
        throw invalid("Unknown browser action.")
    }
  })
}

function parsePublicUrl(value, allowedOrigins) {
  if (typeof value !== "string" || value.length === 0 || value.length > 2000 || /\s/.test(value)) {
    throw invalid("url must be an absolute http(s) URL.")
  }
  let url
  try {
    url = new URL(value)
  } catch {
    throw invalid("url must be an absolute http(s) URL.")
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw invalid("url must be an absolute http(s) URL; browser-internal, file and data URLs are not allowed.")
  }
  if (url.username || url.password) throw invalid("url must not contain credentials.")
  if (allowedOrigins && !allowedOrigins.includes(url.origin)) throw unsupportedOrigin()
  return url
}

function validateCommonBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid()
  const principal = typeof body.principal === "string" ? body.principal.trim() : ""
  if (!principal || principal.length > 200 || /[\u0000-\u001f\u007f]/.test(principal)) {
    throw invalid("principal is required.")
  }
  const rawOrigins = body.allowedOrigins
  if (!Array.isArray(rawOrigins) || rawOrigins.length === 0 || rawOrigins.length > 20) {
    throw invalid("allowedOrigins must be a non-empty list.")
  }
  const origins = []
  for (const raw of rawOrigins) {
    const origin = originOf(raw)
    if (!origin || origin !== new URL(String(raw)).origin) throw invalid("allowedOrigins must contain http(s) origins.")
    if (!origins.includes(origin)) origins.push(origin)
  }
  if (typeof body.action !== "string" || (!READ_ACTIONS.has(body.action) && !WRITE_ACTIONS.has(body.action))) {
    throw invalid("action is required.")
  }
  return { principal, allowedOrigins: origins, action: body.action }
}

function validateActionBody(body, action) {
  const present = (key) => body[key] !== undefined && body[key] !== null
  const forbid = (keys) => {
    for (const key of keys) if (present(key)) throw invalid(`${key} is not valid with the ${action} action.`)
  }
  const handle = () => {
    if (typeof body.handle !== "string" || !/^[\w-]{8,128}$/.test(body.handle)) throw invalid("handle is required.")
    return body.handle
  }
  const ref = () => {
    if (typeof body.ref !== "string" || !REF_PATTERN.test(body.ref)) throw invalid("ref must be a snapshot ref such as e12.")
    return body.ref
  }
  const snapshotId = () => {
    if (!present("snapshotId")) return undefined
    if (typeof body.snapshotId !== "number" || !Number.isInteger(body.snapshotId) || body.snapshotId < 1) {
      throw invalid("snapshotId must be a positive integer.")
    }
    return body.snapshotId
  }
  // Mandatory on every ref mutation: no implicit "latest snapshot" fallback.
  const requiredSnapshotId = () => {
    const value = snapshotId()
    if (value === undefined) throw invalid("snapshotId is required with ref.")
    return value
  }
  if (action === "list") {
    forbid(["handle", "url", "ref", "snapshotId", "value", "key", "deltaY", "message"])
    return {}
  }
  if (action === "snapshot" || action === "screenshot") {
    forbid(["url", "ref", "snapshotId", "value", "key", "deltaY", "message"])
    return { handle: handle() }
  }
  if (action === "open") {
    forbid(["handle", "ref", "snapshotId", "value", "key", "deltaY", "message"])
    if (typeof body.url !== "string") throw invalid("url is required.")
    return { url: body.url }
  }
  const result = { handle: handle() }
  if (action === "navigate") {
    forbid(["ref", "snapshotId", "value", "key", "deltaY", "message"])
    if (typeof body.url !== "string") throw invalid("url is required.")
    result.url = body.url
  } else if (action === "click" || action === "hover") {
    forbid(["url", "value", "key", "deltaY", "message"])
    result.ref = ref()
    result.snapshotId = requiredSnapshotId()
  } else if (action === "fill" || action === "select") {
    forbid(["url", "key", "deltaY", "message"])
    result.ref = ref()
    if (typeof body.value !== "string" || body.value.length > 2000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(body.value)) {
      throw invalid("value must be a string of at most 2000 characters.")
    }
    if (action === "select" && body.value.length === 0) throw invalid("value is required for select.")
    result.value = body.value
    result.snapshotId = requiredSnapshotId()
  } else if (action === "press") {
    forbid(["url", "value", "deltaY", "message"])
    if (typeof body.key !== "string" || !/^[ -~]{1,64}$/.test(body.key.trim())) throw invalid("key is required.")
    result.key = body.key.trim()
    if (present("ref")) {
      result.ref = ref()
      result.snapshotId = requiredSnapshotId()
    } else if (present("snapshotId")) {
      throw invalid("snapshotId is only valid with ref.")
    }
  } else if (action === "scroll") {
    forbid(["url", "value", "key", "message"])
    if (!present("ref") && !present("deltaY")) throw invalid("scroll requires ref or deltaY.")
    if (present("ref")) {
      result.ref = ref()
      result.snapshotId = requiredSnapshotId()
    } else if (present("snapshotId")) {
      throw invalid("snapshotId is only valid with ref.")
    }
    if (present("deltaY")) {
      if (!Number.isInteger(body.deltaY) || body.deltaY < -10000 || body.deltaY > 10000) {
        throw invalid("deltaY must be an integer between -10000 and 10000.")
      }
      result.deltaY = body.deltaY
    }
  } else if (action === "handoff") {
    forbid(["url", "ref", "snapshotId", "value", "key", "deltaY"])
    if (typeof body.message !== "string" || body.message.trim() === "" || body.message.length > 500 || /[\u0000-\u001f\u007f]/.test(body.message)) {
      throw invalid("message is required.")
    }
    result.message = body.message.trim()
  } else if (action === "close") {
    forbid(["url", "ref", "snapshotId", "value", "key", "deltaY", "message"])
  }
  return result
}

function tokenMatches(candidate, expected) {
  const a = createHash("sha256").update(String(candidate ?? "")).digest()
  const b = createHash("sha256").update(String(expected ?? "")).digest()
  return timingSafeEqual(a, b)
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  })
  response.end(body)
}

async function readJsonBody(request) {
  const chunks = []
  let total = 0
  for await (const chunk of request) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) {
      throw new CompanionError("too_large", 413, "The browser request is too large.")
    }
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    throw invalid("Request body must be JSON.")
  }
}

export function createCompanionHandler(state, token) {
  return async (request, response) => {
    try {
      const url = new URL(request.url || "/", "http://companion.invalid")
      if (request.method === "GET" && url.pathname === "/healthz") {
        sendJson(response, 200, { ok: true })
        return
      }
      if (url.pathname !== "/v1/browser") {
        sendJson(response, 404, { ok: false, error: { code: "not_found", message: "Not found." } })
        return
      }
      if (request.method !== "POST") {
        sendJson(response, 405, { ok: false, error: { code: "invalid", message: "Method not allowed." } })
        return
      }
      if (request.headers.origin !== undefined) {
        sendJson(response, 403, { ok: false, error: { code: "unauthorized", message: "Browser requests are not accepted." } })
        return
      }
      const authorization = request.headers.authorization || ""
      const candidate = authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : ""
      if (!tokenMatches(candidate, token)) {
        sendJson(response, 401, { ok: false, error: { code: "unauthorized", message: "Unauthorized." } })
        return
      }
      const contentType = String(request.headers["content-type"] || "")
      if (!/^application\/json\b/i.test(contentType)) throw invalid("content-type must be application/json.")
      const body = await readJsonBody(request)
      const { principal, allowedOrigins, action } = validateCommonBody(body)
      const headerPrincipal = request.headers["x-ofiofo-principal"]
      if (headerPrincipal !== undefined && headerPrincipal !== principal) throw invalid()
      const params = validateActionBody(body, action)
      let data
      if (action === "list") data = await handleList(state, principal, allowedOrigins)
      else if (action === "snapshot") data = await handleSnapshot(state, principal, allowedOrigins, params.handle)
      else if (action === "screenshot") data = await handleScreenshot(state, principal, allowedOrigins, params.handle)
      else data = await handleControl(state, principal, allowedOrigins, { action, ...params })
      sendJson(response, 200, { ok: true, action, ...data })
    } catch (error) {
      if (error instanceof CompanionError) {
        const code = error.code === "stale" ? "conflict" : error.code
        sendJson(response, error.httpStatus, { ok: false, error: { code, message: error.message } })
        return
      }
      console.error(`[ofi-browser] ${String(error?.message || error).slice(0, 200)}`)
      sendJson(response, 503, { ok: false, error: { code: "unavailable", message: "The browser is unavailable." } })
    }
  }
}

export function startCompanion(config) {
  if (!config.token) {
    throw new Error("OFIOFO_BROWSER_TOKEN (or OFIOFO_COMPANION_BROWSER_TOKEN) must be set.")
  }
  const useTls = Boolean(config.tlsCert || config.tlsKey)
  if (useTls && (!config.tlsCert || !config.tlsKey)) {
    throw new Error("TLS cert and key must be configured together.")
  }
  if (!isLoopbackHost(config.host) && !useTls) {
    throw new Error("Refusing to bind a non-loopback address without TLS: set OFIOFO_BROWSER_TLS_CERT and OFIOFO_BROWSER_TLS_KEY.")
  }
  const client = new BrowseMcpClient({
    bin: config.bin,
    args: config.args,
    relayPort: config.relayPort,
    timeoutMs: config.timeoutMs,
  })
  const state = createState(client)
  const handler = createCompanionHandler(state, config.token)
  const server = useTls
    ? createHttpsServer({ cert: readFileSync(config.tlsCert), key: readFileSync(config.tlsKey) }, handler)
    : createHttpServer(handler)
  return { server, client, state, config }
}

async function main() {
  let config
  try {
    config = parseArgs(process.argv.slice(2), process.env)
  } catch (error) {
    console.error(`[ofi-browser] ${error.message}`)
    process.exit(2)
  }
  if (config.help) {
    process.stdout.write(HELP)
    return
  }
  let started
  try {
    started = startCompanion(config)
  } catch (error) {
    console.error(`[ofi-browser] ${error.message}`)
    process.exit(2)
  }
  const { server, client } = started
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(config.port, config.host, resolve)
  })
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : config.port
  const scheme = config.tlsCert ? "https" : "http"
  console.log(`[ofi-browser] listening on ${scheme}://${config.host}:${port}, upstream=${config.bin} ${config.args.join(" ")}`)
  const shutdown = () => {
    client.stop()
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 3000).unref()
  }
  process.once("SIGINT", shutdown)
  process.once("SIGTERM", shutdown)
}

const invokedAsScript = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedAsScript) {
  main().catch((error) => {
    console.error(`[ofi-browser] ${String(error?.message || error).slice(0, 300)}`)
    process.exit(1)
  })
}
