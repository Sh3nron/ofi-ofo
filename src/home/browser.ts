import type { ToolContext, ToolDefinition } from "../types.ts"
import {
  ToolInputError,
  assertObject,
  numberProperty,
  schema,
  stringProperty,
} from "../tools/validate.ts"
import {
  HomeToolError,
  homeImage,
  requireHome,
  requireTarget,
  type HomeTarget,
} from "./contract.ts"

/**
 * Browser tools.
 *
 * The gateway never talks to Chrome or to the upstream browse relay directly.
 * It resolves the scoped `browser` target (endpoint, tokenEnv, allowed
 * origins) selected by `targetId`, then calls the operator's workstation
 * companion (`companion/browser.mjs`) over HTTP(S). The companion is the only
 * process that spawns upstream `browse mcp` (forced to the plain tool surface
 * via OPENCODE_BROWSER_TOOLS=plain) and calls the granular upstream tools;
 * upstream `execute`/`eval`, CDP, cookies, network capture and settings are
 * never exposed to callers or invoked by the companion.
 *
 * Caller identity: `home.principal` is transmitted to the companion so it can
 * hold mutually exclusive per-tab leases. The shared executor currently does
 * not populate it, so absent a principal every gateway caller shares the
 * `ofi-gateway` lease identity (gateway target grants still gate access);
 * wiring `principal` in the executor is an integrator task outside this file.
 */

const MAX_TARGET_ID_LENGTH = 200
const MAX_HANDLE_LENGTH = 128
const MAX_URL_LENGTH = 2000
const MAX_REF_LENGTH = 16
const MAX_VALUE_LENGTH = 2000
const MAX_KEY_LENGTH = 64
const MAX_MESSAGE_LENGTH = 500
const MAX_PRINCIPAL_LENGTH = 200
const MAX_COMPANION_RESPONSE_BYTES = 1024 * 1024
// The gateway executor rejects results above 256 KiB of JSON. Keep every
// public result comfortably below that even when snapshot text needs heavy
// JSON escaping (each problematic code unit can expand to six bytes).
const MAX_PUBLIC_JSON_BYTES = 224 * 1024
const MAX_TABS = 50
const MAX_TITLE_LENGTH = 200
const MAX_SNAPSHOT_CHARS = 120_000
const DEFAULT_TIMEOUT_MS = 35_000
const HANDOFF_TIMEOUT_MS = 110_000

const READ_ACTIONS = ["list", "snapshot", "screenshot"] as const
const CONTROL_ACTIONS = [
  "open", "navigate", "click", "fill", "press", "select", "scroll", "hover", "handoff", "close",
] as const

type ReadAction = typeof READ_ACTIONS[number]
type ControlAction = typeof CONTROL_ACTIONS[number]
type BrowserTarget = Extract<HomeTarget, { kind: "browser" }>

const READ_KEYS = new Set(["targetId", "action", "handle"])
const CONTROL_KEYS = new Set([
  "targetId", "action", "handle", "url", "ref", "snapshotId", "value", "key", "deltaY", "message",
])

function invalid(message: string): ToolInputError {
  return new ToolInputError(message)
}

function assertClosed(input: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw invalid(`Unexpected argument: ${key.slice(0, 60)}.`)
  }
}

function present(input: Record<string, unknown>, key: string): boolean {
  return input[key] !== undefined && input[key] !== null
}

/** Bounded string that rejects control characters (except tab/newline where allowed). */
function textValue(
  input: Record<string, unknown>,
  key: string,
  options: { required: boolean; max: number; allowEmpty?: boolean; multiline?: boolean; fallback?: string },
): string | undefined {
  if (!present(input, key)) {
    if (options.required) throw invalid(`${key} is required.`)
    return options.fallback
  }
  const value = input[key]
  if (typeof value !== "string") throw invalid(`${key} must be a string.`)
  if (!options.allowEmpty && value.trim() === "") throw invalid(`${key} must not be empty.`)
  if (value.length > options.max) throw invalid(`${key} must be at most ${options.max} characters.`)
  // eslint-disable-next-line no-control-regex
  const control = options.multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/
  if (control.test(value)) throw invalid(`${key} contains unsupported control characters.`)
  return value
}

function targetIdValue(input: Record<string, unknown>): string {
  const value = textValue(input, "targetId", { required: true, max: MAX_TARGET_ID_LENGTH })
  return (value as string).trim()
}

function actionValue<const A extends readonly string[]>(
  input: Record<string, unknown>,
  actions: A,
  fallback?: A[number],
): A[number] {
  if (!present(input, "action")) {
    if (fallback) return fallback
    throw invalid("action is required.")
  }
  const value = input.action
  if (typeof value !== "string" || !(actions as readonly string[]).includes(value)) {
    throw invalid(`action must be one of: ${actions.join(", ")}.`)
  }
  return value as A[number]
}

function handleValue(input: Record<string, unknown>): string {
  const value = textValue(input, "handle", { required: true, max: MAX_HANDLE_LENGTH }) as string
  const handle = value.trim()
  if (!/^[\w-]{8,128}$/.test(handle)) throw invalid("handle has an unexpected format.")
  return handle
}

function refValue(input: Record<string, unknown>): string {
  const value = textValue(input, "ref", { required: true, max: MAX_REF_LENGTH }) as string
  const ref = value.trim()
  if (!/^(?:f\d+)?e\d{1,7}$/.test(ref)) {
    throw invalid("ref must be a snapshot ref such as e12, from browser_read_shared_tab.")
  }
  return ref
}

function snapshotIdValue(input: Record<string, unknown>): number | undefined {
  if (!present(input, "snapshotId")) return undefined
  const value = input.snapshotId
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw invalid("snapshotId must be a positive integer from a snapshot result.")
  }
  return value
}

/** snapshotId is mandatory on every ref mutation: no implicit "latest". */
function requiredSnapshotId(input: Record<string, unknown>): number {
  const value = snapshotIdValue(input)
  if (value === undefined) {
    throw invalid("snapshotId is required with ref: pass the snapshotId from the snapshot that produced the ref.")
  }
  return value
}

function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8")
}

/**
 * Truncate the snapshot text (largest prefix that fits) so the whole public
 * result stays within MAX_PUBLIC_JSON_BYTES of JSON even if every character
 * had to be escape-expanded. Binary search: encoded size grows monotonically
 * with prefix length.
 */
function fitSnapshotResult<T extends Record<string, unknown>>(result: T, text: string): T {
  if (jsonByteLength({ ...result, snapshot: text }) <= MAX_PUBLIC_JSON_BYTES) {
    return { ...result, snapshot: text }
  }
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (jsonByteLength({ ...result, snapshot: text.slice(0, mid) }) <= MAX_PUBLIC_JSON_BYTES) low = mid
    else high = mid - 1
  }
  return { ...result, snapshot: text.slice(0, low) }
}

function forbid(input: Record<string, unknown>, keys: readonly string[], action: string): void {
  for (const key of keys) {
    if (present(input, key)) throw invalid(`${key} is not valid with the ${action} action.`)
  }
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "")
  return host === "localhost" || host === "127.0.0.1" || host === "::1"
}

function sanitizedOrigins(target: BrowserTarget): string[] {
  const origins: string[] = []
  for (const raw of Array.isArray(target.origins) ? target.origins : []) {
    if (typeof raw !== "string") continue
    try {
      const url = new URL(raw.trim())
      if (url.protocol === "http:" || url.protocol === "https:") origins.push(url.origin)
    } catch {
      // A malformed configured origin simply never matches.
    }
  }
  return [...new Set(origins)]
}

function parseEndpoint(target: BrowserTarget): URL {
  let url: URL
  try {
    url = new URL(target.endpoint)
  } catch {
    throw new HomeToolError("unavailable", "That browser target is not configured correctly.")
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username || url.password || url.search || url.hash
  ) {
    throw new HomeToolError("unavailable", "That browser target is not configured correctly.")
  }
  if (url.protocol !== "https:" && !isLoopbackHost(url.hostname)) {
    throw new HomeToolError("unsupported", "That browser companion must use HTTPS when it is not on this host.")
  }
  return url
}

function resolveToken(target: BrowserTarget): string {
  const candidates: string[] = []
  if (typeof target.tokenEnv === "string" && /^OFIOFO_(COMPANION_[A-Z0-9_]+|BROWSER_TOKEN)$/.test(target.tokenEnv)) {
    candidates.push(target.tokenEnv)
  }
  for (const name of ["OFIOFO_BROWSER_TOKEN", "OFIOFO_COMPANION_BROWSER_TOKEN"]) {
    if (!candidates.includes(name)) candidates.push(name)
  }
  for (const name of candidates) {
    const value = process.env[name]
    if (typeof value === "string" && value.length > 0) return value
  }
  throw new HomeToolError("unavailable", "The browser companion token is not configured on the gateway.")
}

function resolvePrincipal(home: { principal?: string }): string {
  const raw = typeof home.principal === "string" ? home.principal : ""
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_PRINCIPAL_LENGTH)
  return cleaned || "ofi-gateway"
}

/** Origin + path only for display: query strings and fragments can carry tokens. */
function safeUrlText(value: unknown, max = 300): string | undefined {
  if (typeof value !== "string") return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
    return `${url.origin}${url.pathname}`.slice(0, max)
  } catch {
    return undefined
  }
}

function boundedText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").slice(0, max)
}

function parsePageUrl(input: Record<string, unknown>, origins: readonly string[]): URL {
  const raw = textValue(input, "url", { required: true, max: MAX_URL_LENGTH }) as string
  const trimmed = raw.trim()
  if (/\s/.test(trimmed)) throw invalid("url must not contain whitespace.")
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw invalid("url must be an absolute http(s) URL.")
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw invalid("url must be an absolute http(s) URL; browser-internal, file and data URLs are not allowed.")
  }
  if (url.username || url.password) throw invalid("url must not contain credentials.")
  if (!origins.includes(url.origin)) {
    throw new HomeToolError(
      "unsupported",
      "That origin is not allowed for this browser target. Cross-origin redirects do not broaden the allowlist.",
    )
  }
  return url
}

async function cancelBestEffort(body: unknown): Promise<void> {
  try {
    const cancel = (body as { cancel?: unknown } | null)?.cancel
    if (typeof cancel === "function") await (cancel as (this: unknown) => Promise<unknown>).call(body)
  } catch {
    // The response is being abandoned.
  }
}

async function readBounded(response: Response): Promise<Uint8Array> {
  const body: unknown = response.body
  const getReader = (body as { getReader?: unknown } | null)?.getReader
  if (body && typeof getReader === "function") {
    const reader = (getReader as (this: unknown) => {
      read(): Promise<{ done: boolean; value?: unknown }>
      cancel(): Promise<unknown>
    }).call(body)
    const declared = Number(response.headers?.get?.("content-length"))
    if (Number.isFinite(declared) && declared > MAX_COMPANION_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {})
      throw new HomeToolError("too_large", "The browser companion response is too large.")
    }
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined || value === null) continue
      const chunk = value instanceof Uint8Array
        ? value
        : new TextEncoder().encode(typeof value === "string" ? value : String(value))
      total += chunk.byteLength
      if (total > MAX_COMPANION_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {})
        throw new HomeToolError("too_large", "The browser companion response is too large.")
      }
      if (chunk.byteLength) chunks.push(chunk)
    }
    const out = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength }
    return out
  }
  if (typeof response.arrayBuffer === "function") {
    const buffer = await response.arrayBuffer()
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
    if (bytes.byteLength > MAX_COMPANION_RESPONSE_BYTES) {
      throw new HomeToolError("too_large", "The browser companion response is too large.")
    }
    return bytes
  }
  if (typeof response.text === "function") {
    const bytes = new TextEncoder().encode(await response.text())
    if (bytes.byteLength > MAX_COMPANION_RESPONSE_BYTES) {
      throw new HomeToolError("too_large", "The browser companion response is too large.")
    }
    return bytes
  }
  if (body instanceof Uint8Array) return body
  if (typeof body === "string") return new TextEncoder().encode(body)
  throw new HomeToolError("unavailable", "The browser companion returned an unreadable response.")
}

function companionError(payload: unknown, status: number): HomeToolError {
  const record = payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : {}
  const error = record.error && typeof record.error === "object" && !Array.isArray(record.error)
    ? record.error as Record<string, unknown>
    : {}
  const code = typeof error.code === "string" ? error.code : ""
  if (status === 401 || status === 403 || code === "unauthorized") {
    return new HomeToolError("unavailable", "The browser companion did not accept the gateway credentials.")
  }
  if (code === "invalid") return new HomeToolError("invalid", "The browser companion rejected the request as invalid.")
  if (code === "too_large") return new HomeToolError("too_large", "The browser companion response is too large.")
  if (code === "timeout") return new HomeToolError("timeout", "The browser companion timed out.")
  if (code === "unsupported_origin") {
    return new HomeToolError("unsupported", "That page origin is not allowed for this browser target.")
  }
  if (code === "refused") {
    return new HomeToolError("unsupported", "That field looks like a password, one-time code, or payment field, so it was not filled.")
  }
  if (code === "not_found" || status === 404) {
    return new HomeToolError("unavailable", "That browser tab is not available. List the shared tabs again.")
  }
  if (code === "conflict") {
    return new HomeToolError("unavailable", "That browser tab is in use by another principal, or its snapshot is stale. Take a fresh snapshot.")
  }
  if (status >= 500) return new HomeToolError("offline", "The browser companion is unavailable.")
  return new HomeToolError("unavailable", "The browser companion did not complete the request.")
}

interface CompanionRequest {
  ctx: ToolContext
  target: BrowserTarget
  origins: string[]
  principal: string
  body: Record<string, unknown>
  timeoutMs: number
}

async function companionCall(request: CompanionRequest): Promise<Record<string, unknown>> {
  const endpoint = parseEndpoint(request.target)
  const base = endpoint.href.replace(/\/+$/, "")
  const token = resolveToken(request.target)
  const fetchFn = request.ctx?.fetch ?? globalThis.fetch
  if (typeof fetchFn !== "function") {
    throw new HomeToolError("unavailable", "No HTTP transport is available.")
  }
  let response: Response
  try {
    response = await fetchFn(`${base}/v1/browser`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
        "x-ofiofo-principal": request.principal,
      },
      body: JSON.stringify({
        ...request.body,
        principal: request.principal,
        allowedOrigins: request.origins,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(request.timeoutMs),
    })
  } catch (error) {
    const text = `${error instanceof Error ? error.name : ""} ${error instanceof Error ? error.message : String(error)}`
    if (/redirect/i.test(text)) {
      throw new HomeToolError("unavailable", "The browser companion returned a redirect, which is not followed.")
    }
    if (/TimeoutError|AbortError|timed out|timeout|aborted/i.test(text)) {
      throw new HomeToolError("timeout", "The browser companion timed out. A mutating browser action may or may not have happened; do not retry it automatically.")
    }
    throw new HomeToolError("offline", "Could not reach the browser companion.")
  }
  if (!response || typeof response !== "object") {
    throw new HomeToolError("unavailable", "The browser companion returned no response.")
  }
  const status = typeof response.status === "number" && Number.isFinite(response.status)
    ? response.status
    : response.ok === false ? 500 : 200
  if (status >= 300 && status < 400) {
    await cancelBestEffort(response.body)
    throw new HomeToolError("unavailable", "The browser companion returned a redirect, which is not followed.")
  }
  let bytes: Uint8Array
  try {
    bytes = await readBounded(response)
  } catch (error) {
    if (error instanceof HomeToolError) throw error
    throw new HomeToolError("unavailable", "The browser companion response could not be read.")
  }
  let payload: unknown
  try {
    payload = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    if (status >= 200 && status < 300) {
      throw new HomeToolError("unavailable", "The browser companion returned an invalid response.")
    }
    payload = {}
  }
  if (status < 200 || status >= 300 || (payload as Record<string, unknown> | null)?.ok === false) {
    throw companionError(payload, status)
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new HomeToolError("unavailable", "The browser companion returned an invalid response.")
  }
  return payload as Record<string, unknown>
}

function checkedOrigin(payload: Record<string, unknown>, origins: readonly string[]): string {
  const raw = payload.origin
  if (typeof raw !== "string") {
    throw new HomeToolError("unavailable", "The browser companion returned an invalid response.")
  }
  let origin: string
  try {
    origin = new URL(raw).origin
  } catch {
    throw new HomeToolError("unavailable", "The browser companion returned an invalid response.")
  }
  if (!origins.includes(origin)) {
    throw new HomeToolError("unsupported", "That page origin is not allowed for this browser target.")
  }
  return origin
}

function checkedSnapshotId(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new HomeToolError("unavailable", "The browser companion returned an invalid snapshot id.")
  }
  return value
}

export const browserReadSharedTabTool: ToolDefinition = {
  name: "browser_read_shared_tab",
  title: "Read a shared browser tab",
  description:
    "Read tabs shared with this gateway: tabs the workstation user lent to agents (browser toolbar) " +
    "and tabs this gateway created. action 'list' (default) lists them; 'snapshot' returns a bounded " +
    "accessibility snapshot with refs (for example e12) for one handle; 'screenshot' returns one PNG/JPEG " +
    "image of at most 160 KiB when available. This tool is read-only: it never navigates, types or clicks. " +
    "Only tabs lent by the user or created by browser_control are listed; unrelated tabs are never shown. " +
    "Page origins outside the target allowlist are excluded.",
  effect: "read",
  tags: ["browser"],
  inputSchema: schema(
    {
      targetId: stringProperty(
        "Id of a configured browser target granted for browser_read_shared_tab.",
        { minLength: 1, maxLength: MAX_TARGET_ID_LENGTH },
      ),
      action: stringProperty(
        "Read action: list (default), snapshot, or screenshot.",
        { enum: [...READ_ACTIONS] },
      ),
      handle: stringProperty(
        "Opaque tab handle from a list result. Required for snapshot and screenshot; never list results for other tabs.",
        { minLength: 1, maxLength: MAX_HANDLE_LENGTH },
      ),
    },
    ["targetId"],
  ),
  async run(ctx, input) {
    const args = assertObject(input)
    assertClosed(args, READ_KEYS)
    const home = requireHome(ctx?.home)
    const targetId = targetIdValue(args)
    const action = actionValue(args, READ_ACTIONS, "list") as ReadAction
    const target = requireTarget(home, targetId, "browser")
    const origins = sanitizedOrigins(target)
    if (!origins.length) {
      throw new HomeToolError("unavailable", "That browser target has no allowed origins configured.")
    }
    const principal = resolvePrincipal(home)

    if (action === "list") {
      if (present(args, "handle")) throw invalid("handle is only valid with the snapshot and screenshot actions.")
      const payload = await companionCall({
        ctx, target, origins, principal,
        body: { action: "list" },
        timeoutMs: 15_000,
      })
      const rawTabs = Array.isArray(payload.tabs) ? payload.tabs : []
      const tabs: Record<string, unknown>[] = []
      for (const raw of rawTabs.slice(0, MAX_TABS)) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
        const tab = raw as Record<string, unknown>
        const handle = typeof tab.handle === "string" ? tab.handle : ""
        if (!/^[\w-]{8,128}$/.test(handle)) continue
        if (tab.kind !== "lent" && tab.kind !== "managed") continue
        let origin: string
        try {
          origin = new URL(String(tab.origin)).origin
        } catch {
          continue
        }
        if (!origins.includes(origin) || !["http:", "https:"].includes(new URL(String(tab.origin)).protocol)) continue
        const entry: Record<string, unknown> = {
          handle,
          kind: tab.kind,
          origin,
          url: safeUrlText(tab.url) ?? origin,
          title: boundedText(tab.title, MAX_TITLE_LENGTH) ?? "",
          leased: tab.leased === true,
        }
        tabs.push(entry)
      }
      const listResult: Record<string, unknown> = { targetId: target.id, action, tabs }
      while (tabs.length > 0 && jsonByteLength(listResult) > MAX_PUBLIC_JSON_BYTES) tabs.pop()
      return listResult
    }

    const handle = handleValue(args)
    if (action === "snapshot") {
      const payload = await companionCall({
        ctx, target, origins, principal,
        body: { action: "snapshot", handle },
        timeoutMs: DEFAULT_TIMEOUT_MS,
      })
      const origin = checkedOrigin(payload, origins)
      const snapshotId = checkedSnapshotId(payload.snapshotId)
      const text = typeof payload.snapshot === "string"
        ? payload.snapshot.slice(0, MAX_SNAPSHOT_CHARS)
        : ""
      if (!text) throw new HomeToolError("unavailable", "The browser companion returned an empty snapshot.")
      return fitSnapshotResult({
        targetId: target.id,
        action,
        handle,
        origin,
        url: safeUrlText(payload.url) ?? origin,
        title: boundedText(payload.title, MAX_TITLE_LENGTH) ?? "",
        snapshotId,
        snapshot: text,
      }, text)
    }

    // screenshot
    const payload = await companionCall({
      ctx, target, origins, principal,
      body: { action: "screenshot", handle },
      timeoutMs: DEFAULT_TIMEOUT_MS,
    })
    const origin = checkedOrigin(payload, origins)
    const data = payload.data
    if (typeof data !== "string" || data.length === 0 || data.length > 1_000_000) {
      throw new HomeToolError(
        typeof data === "string" && data.length > 1_000_000 ? "too_large" : "unavailable",
        typeof data === "string" && data.length > 1_000_000
          ? "The browser screenshot is above the size limit."
          : "The browser companion returned no screenshot.",
      )
    }
    const bytes = Buffer.from(data, "base64")
    const image = homeImage(bytes, ctx.now())
    return { targetId: target.id, action, handle, origin, image }
  },
}

export const browserControlTool: ToolDefinition = {
  name: "browser_control",
  title: "Control a shared browser tab",
  description:
    "Control one lent or gateway-created browser tab on the workstation companion; 'open' creates a new " +
    "managed background tab at an allowlisted http(s) origin, 'navigate' moves an existing managed/lent tab. " +
    "click/fill/press/select/scroll/hover take a snapshot ref (e12) plus the snapshotId from " +
    "browser_read_shared_tab; handoff asks the workstation user to take over (login, CAPTCHA, payment) and " +
    "waits briefly for them; close closes a managed tab or releases a lent tab back to the user. " +
    "A tab lease is bound to one principal and its current origin: cross-origin redirects outside the target " +
    "allowlist fail closed and do not broaden scope. Fill refuses fields that look like passwords, one-time " +
    "codes or payment fields. No raw code/eval, CDP, cookies, downloads, network capture or browser-internal " +
    "URLs are accepted. Mutating actions are sent exactly once and never retried automatically: after any " +
    "action, re-list or re-snapshot; stale refs fail closed.",
  effect: "write",
  tags: ["browser"],
  inputSchema: schema(
    {
      targetId: stringProperty(
        "Id of a configured browser target granted for browser_control.",
        { minLength: 1, maxLength: MAX_TARGET_ID_LENGTH },
      ),
      action: stringProperty(
        "Control action: open, navigate, click, fill, press, select, scroll, hover, handoff, or close.",
        { enum: [...CONTROL_ACTIONS] },
      ),
      handle: stringProperty(
        "Opaque tab handle from browser_read_shared_tab list or an open result. Required except for open.",
        { minLength: 1, maxLength: MAX_HANDLE_LENGTH },
      ),
      url: stringProperty(
        "Absolute http(s) URL on an allowlisted origin. Required for open and navigate; no credentials, browser-internal or file URLs.",
        { minLength: 1, maxLength: MAX_URL_LENGTH },
      ),
      ref: stringProperty(
        "Snapshot ref such as e12 from the latest snapshot for this handle. Required for click, fill, select and hover; optional for press and scroll.",
        { minLength: 1, maxLength: MAX_REF_LENGTH },
      ),
      snapshotId: numberProperty(
        "Required with ref: the snapshotId returned with the snapshot that produced the ref. It must be the latest snapshot for the handle or the action fails closed as stale; there is no implicit-latest fallback.",
        { minimum: 1 },
      ),
      value: stringProperty(
        "Required for fill (text to set) and select (option value or label). At most 2000 characters. Password, one-time-code and payment-like fields are refused by the companion.",
        { maxLength: MAX_VALUE_LENGTH },
      ),
      key: stringProperty(
        "Required for press: a Playwright key name such as Enter, Tab, Escape, or a single printable character.",
        { minLength: 1, maxLength: MAX_KEY_LENGTH },
      ),
      deltaY: numberProperty(
        "For scroll without a ref: vertical scroll delta in pixels, -10000 to 10000 (default 600).",
        { minimum: -10000, maximum: 10000 },
      ),
      message: stringProperty(
        "Required for handoff: short instruction shown to the workstation user, at most 500 characters.",
        { minLength: 1, maxLength: MAX_MESSAGE_LENGTH },
      ),
    },
    ["targetId", "action"],
  ),
  async run(ctx, input) {
    const args = assertObject(input)
    assertClosed(args, CONTROL_KEYS)
    const home = requireHome(ctx?.home)
    const targetId = targetIdValue(args)
    const action = actionValue(args, CONTROL_ACTIONS) as ControlAction
    const target = requireTarget(home, targetId, "browser")
    const origins = sanitizedOrigins(target)
    if (!origins.length) {
      throw new HomeToolError("unavailable", "That browser target has no allowed origins configured.")
    }
    const principal = resolvePrincipal(home)

    const params: Record<string, unknown> = {}
    const needHandle = action !== "open"
    if (needHandle) params.handle = handleValue(args)
    if (action === "open") {
      forbid(args, ["handle", "ref", "snapshotId", "value", "key", "deltaY", "message"], action)
      params.url = parsePageUrl(args, origins).href
    }
    if (action === "navigate") {
      forbid(args, ["ref", "snapshotId", "value", "key", "deltaY", "message"], action)
      params.url = parsePageUrl(args, origins).href
    }
    if (action === "click" || action === "hover") {
      forbid(args, ["url", "value", "key", "deltaY", "message"], action)
      params.ref = refValue(args)
      params.snapshotId = requiredSnapshotId(args)
    }
    if (action === "fill" || action === "select") {
      forbid(args, ["url", "key", "deltaY", "message"], action)
      params.ref = refValue(args)
      params.value = textValue(args, "value", {
        required: true, max: MAX_VALUE_LENGTH, allowEmpty: action === "fill", multiline: true,
      })
      params.snapshotId = requiredSnapshotId(args)
    }
    if (action === "press") {
      forbid(args, ["url", "value", "deltaY", "message"], action)
      const key = textValue(args, "key", { required: true, max: MAX_KEY_LENGTH }) as string
      if (!/^[ -~]{1,64}$/.test(key.trim())) throw invalid("key has an unexpected format.")
      params.key = key.trim()
      if (present(args, "ref")) {
        params.ref = refValue(args)
        params.snapshotId = requiredSnapshotId(args)
      } else if (present(args, "snapshotId")) {
        throw invalid("snapshotId is only valid with ref.")
      }
    }
    if (action === "scroll") {
      forbid(args, ["url", "value", "key", "message"], action)
      if (!present(args, "ref") && !present(args, "deltaY")) {
        throw invalid("scroll requires ref or deltaY.")
      }
      if (present(args, "ref")) {
        params.ref = refValue(args)
        params.snapshotId = requiredSnapshotId(args)
      } else if (present(args, "snapshotId")) {
        throw invalid("snapshotId is only valid with ref.")
      }
      if (present(args, "deltaY")) {
        const deltaY = args.deltaY
        if (typeof deltaY !== "number" || !Number.isInteger(deltaY) || deltaY < -10000 || deltaY > 10000) {
          throw invalid("deltaY must be an integer between -10000 and 10000.")
        }
        params.deltaY = deltaY
      }
    }
    if (action === "handoff") {
      forbid(args, ["url", "ref", "snapshotId", "value", "key", "deltaY"], action)
      params.message = (textValue(args, "message", { required: true, max: MAX_MESSAGE_LENGTH }) as string).trim()
    }
    if (action === "close") {
      forbid(args, ["url", "ref", "snapshotId", "value", "key", "deltaY", "message"], action)
    }

    const payload = await companionCall({
      ctx, target, origins, principal,
      body: { action, ...params },
      timeoutMs: action === "handoff" ? HANDOFF_TIMEOUT_MS : DEFAULT_TIMEOUT_MS,
    })

    if (action === "close") {
      return {
        status: "accepted",
        targetId: target.id,
        action,
        handle: params.handle,
        closed: true,
      }
    }
    const origin = checkedOrigin(payload, origins)
    const result: Record<string, unknown> = {
      status: "accepted",
      targetId: target.id,
      action,
      handle: typeof payload.handle === "string" ? payload.handle : params.handle,
      origin,
      url: safeUrlText(payload.url) ?? origin,
      title: boundedText(payload.title, MAX_TITLE_LENGTH) ?? "",
    }
    if (payload.snapshotId !== undefined) result.snapshotId = checkedSnapshotId(payload.snapshotId)
    if (action === "handoff") result.handoff = "completed"
    return result
  },
}

export const tools: ToolDefinition[] = [browserReadSharedTabTool, browserControlTool]
