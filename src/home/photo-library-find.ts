import type { ToolContext, ToolDefinition } from "../types.ts"
import {
  ToolInputError,
  bool,
  num,
  schema,
  str,
  stringProperty,
  numberProperty,
  booleanProperty,
} from "../tools/validate.ts"
import { GATEWAY_MAX_RESULT_BYTES } from "../protocol.ts"
import {
  HOME_IMAGE_MAX_BYTES,
  HomeToolError,
  homeImage,
  requireHome,
  requireTarget,
} from "./contract.ts"
import type { HomeTarget } from "./contract.ts"

/**
 * Bounds for a single `photo_library_find` call. An Immich album can hold an
 * unbounded number of assets, so every upstream response is read with a byte
 * cap, the search asks for at most `PHOTO_LIBRARY_FIND_MAX_LIMIT` items on
 * its first page only, and the result says when it is not complete instead
 * of claiming the configured album was enumerated.
 */
export const PHOTO_LIBRARY_FIND_DEFAULT_LIMIT = 10
export const PHOTO_LIBRARY_FIND_MAX_LIMIT = 50
export const PHOTO_LIBRARY_FIND_ALBUM_MAX_BYTES = 512 * 1024
export const PHOTO_LIBRARY_FIND_SEARCH_MAX_BYTES = 512 * 1024
export const PHOTO_LIBRARY_FIND_ASSET_ALBUMS_MAX_BYTES = 256 * 1024
export const PHOTO_LIBRARY_FIND_REQUEST_TIMEOUT_MS = 6_000
/**
 * Serialized-result budget, kept 32 KiB below the gateway's
 * `GATEWAY_MAX_RESULT_BYTES` (256 KiB) limit with margin to spare (the
 * same margin `home_get_room_state` uses). The inline thumbnail is
 * fetched at up to the shared 160 KiB image cap — up to ~218 KiB once
 * base64-encoded — so thumbnail-plus-metadata can exceed this budget;
 * `run` measures the actual serialized result and drops just the
 * thumbnail (then, as a safety net, trailing matches) rather than
 * returning a result the gateway would reject as too large.
 */
export const PHOTO_LIBRARY_FIND_RESULT_MAX_BYTES = GATEWAY_MAX_RESULT_BYTES - 32 * 1024
/**
 * Membership revalidation is the only unbounded-looking phase (one
 * request per candidate), so it gets its own wall-clock deadline and a
 * shorter per-request timeout than the album/search/preview calls. Even
 * if every upstream request hangs until its timeout, a call is bounded
 * by roughly 6s (album) + 6s (search) + 20s (revalidation deadline) +
 * 6s (thumbnail) = 38s, comfortably below the gateway's 120s tool
 * timeout. Typical failures (connection refused, HTTP 5xx) return
 * immediately and never approach these bounds.
 */
export const PHOTO_LIBRARY_FIND_MEMBERSHIP_TIMEOUT_MS = 3_000
export const PHOTO_LIBRARY_FIND_REVALIDATION_DEADLINE_MS = 20_000

const MAX_TARGET_ID_LENGTH = 200
const MAX_PLACE_LENGTH = 120
const MAX_DATE_INPUT_LENGTH = 64
const MAX_TEXT_LENGTH = 200
const MAX_ALBUMS_PER_ASSET = 100
const REVALIDATION_CONCURRENCY = 4

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TOKEN_ENV_PATTERN = /^OFIOFO_COMPANION_[A-Z0-9_]+$/
const ASSET_TYPES = new Set(["IMAGE", "VIDEO", "AUDIO", "OTHER"])

const ALLOWED_KEYS = new Set([
  "targetId",
  "limit",
  "takenAfter",
  "takenBefore",
  "city",
  "state",
  "country",
  "includePreview",
])

type PhotosTarget = Extract<HomeTarget, { kind: "photos" }>

interface PhotosConfig {
  /** Normalised Immich API base (no trailing slash); never returned to callers. */
  baseUrl: string
  albumId: string
  token: string
}

interface PhotoMatch {
  id: string
  type: string
  takenAt: string | null
  originalFileName: string | null
  mimeType: string | null
  width: number | null
  height: number | null
  place: {
    city: string | null
    state: string | null
    country: string | null
  }
}

interface FindInput {
  targetId: string
  limit: number
  takenAfter?: string
  takenBefore?: string
  city?: string
  state?: string
  country?: string
  includePreview: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Collapse control characters and whitespace; return null for non-strings/empty. */
function cleanText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null
  const cleaned = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (!cleaned) return null
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned
}

/**
 * A bare file name for display: directory components are dropped so a
 * server-side path can never be echoed back through this field.
 */
function cleanFileName(value: unknown): string | null {
  const cleaned = cleanText(value, 8 * MAX_TEXT_LENGTH)
  if (!cleaned) return null
  const base = cleaned.split(/[\\/]/).filter(Boolean).at(-1) ?? ""
  const name = cleanText(base, MAX_TEXT_LENGTH)
  return name
}

function cleanDateString(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_DATE_INPUT_LENGTH) return null
  if (!/^\d{4}-\d{2}-\d{2}([Tt ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(trimmed)) {
    return null
  }
  if (!Number.isFinite(Date.parse(trimmed))) return null
  return trimmed
}

function cleanMimeType(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim().toLowerCase()
  if (trimmed.length > 64) return null
  return /^(image|video|audio)\/[a-z0-9.+-]+$/.test(trimmed) ? trimmed : null
}

function intOrNull(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 1_000_000
    ? value
    : null
}

function optionalText(
  input: Record<string, unknown>,
  key: string,
  maxLength: number
): string | undefined {
  const value = input[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string") {
    throw new ToolInputError(`${key} must be a string`)
  }
  const trimmed = value.trim()
  if (!trimmed) throw new ToolInputError(`${key} must not be empty`)
  if (trimmed.length > maxLength) {
    throw new ToolInputError(`${key} must be at most ${maxLength} characters`)
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(trimmed)) {
    throw new ToolInputError(`${key} must not contain control characters`)
  }
  return trimmed
}

function optionalDateTime(
  input: Record<string, unknown>,
  key: string
): string | undefined {
  const raw = optionalText(input, key, MAX_DATE_INPUT_LENGTH)
  if (raw === undefined) return undefined
  const parsed = Date.parse(raw)
  if (!Number.isFinite(parsed)) {
    throw new ToolInputError(`${key} must be an ISO date-time string`)
  }
  return new Date(parsed).toISOString()
}

function parseInput(input: Record<string, unknown>): FindInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ToolInputError("arguments must be an object")
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_KEYS.has(key)) {
      // Only echo plain identifier-like argument names; an arbitrary
      // caller-supplied key string is never reflected back verbatim.
      const label = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(key) ? key : "unsupported argument"
      throw new ToolInputError(
        `${label} is not supported; pass only targetId, limit, takenAfter, takenBefore, city, state, country and includePreview. URLs, album ids, asset ids and tokens are configured on the target and are never accepted here.`
      )
    }
  }

  const targetId = str(input, "targetId", { min: 1, max: MAX_TARGET_ID_LENGTH })
  const limit = num(input, "limit", {
    fallback: PHOTO_LIBRARY_FIND_DEFAULT_LIMIT,
    integer: true,
    min: 1,
    max: PHOTO_LIBRARY_FIND_MAX_LIMIT,
  })
  const takenAfter = optionalDateTime(input, "takenAfter")
  const takenBefore = optionalDateTime(input, "takenBefore")
  if (
    takenAfter !== undefined &&
    takenBefore !== undefined &&
    Date.parse(takenAfter) > Date.parse(takenBefore)
  ) {
    throw new ToolInputError("takenAfter must not be after takenBefore")
  }
  const city = optionalText(input, "city", MAX_PLACE_LENGTH)
  const state = optionalText(input, "state", MAX_PLACE_LENGTH)
  const country = optionalText(input, "country", MAX_PLACE_LENGTH)
  const includePreview = bool(input, "includePreview", { fallback: false })

  return {
    targetId,
    limit,
    ...(takenAfter !== undefined ? { takenAfter } : {}),
    ...(takenBefore !== undefined ? { takenBefore } : {}),
    ...(city !== undefined ? { city } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(country !== undefined ? { country } : {}),
    includePreview,
  }
}

/**
 * Resolve the configured photos target to an API base, album and token.
 * Every failure is the same generic unavailable error: the configured
 * endpoint, album id and token variable name never leave the gateway, and
 * the token is read only from the named OFIOFO_COMPANION_* variable.
 */
function resolveConfig(target: PhotosTarget): PhotosConfig {
  const unavailable = () =>
    new HomeToolError("unavailable", "That photos target is not available.")

  if (typeof target.url !== "string" || !target.url.trim()) throw unavailable()
  if (typeof target.tokenEnv !== "string" || !TOKEN_ENV_PATTERN.test(target.tokenEnv)) {
    throw unavailable()
  }
  const token = process.env[target.tokenEnv]?.trim()
  if (!token) throw unavailable()
  if (typeof target.albumId !== "string" || !UUID_PATTERN.test(target.albumId.trim())) {
    throw unavailable()
  }

  let parsed: URL
  try {
    parsed = new URL(target.url.trim())
  } catch {
    throw unavailable()
  }
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw unavailable()
  }

  let baseUrl = parsed.href.replace(/\/+$/, "")
  // Operators may configure the instance origin or the API base itself
  // (for example http://host:2283 or http://host:2283/api). Immich serves
  // its controllers under /api, so an origin-only value gains that prefix.
  if (parsed.pathname === "/") baseUrl = `${baseUrl}/api`

  return { baseUrl, albumId: target.albumId.trim(), token }
}

function nowMs(ctx: ToolContext): number {
  try {
    const value = typeof ctx.now === "function" ? ctx.now() : Date.now()
    return Number.isFinite(value) ? value : Date.now()
  } catch {
    return Date.now()
  }
}

function isTimeoutError(error: unknown): boolean {
  const seen = new Set<unknown>()
  let current: unknown = error
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth += 1) {
    if (typeof current !== "object" && typeof current !== "function") break
    if (seen.has(current)) break
    seen.add(current)
    const record = current as Record<string, unknown>
    const parts = [record.name, record.message, record.code]
      .filter((value): value is string => typeof value === "string")
      .join(" ")
      .toLowerCase()
    if (/timeout|timed out|aborterror|etimedout/.test(parts)) return true
    current = record.cause
  }
  return false
}

async function cancelBody(response: Response): Promise<void> {
  try {
    const body = (response as { body?: unknown }).body as
      | { cancel?: unknown }
      | null
      | undefined
    if (body && typeof body.cancel === "function") {
      await (body.cancel as () => Promise<unknown>).call(body)
    }
  } catch {
    // The response is already being abandoned.
  }
}

/**
 * Read at most `maxBytes` from an upstream response without trusting its
 * Content-Length. Supports real fetch Responses and the smaller fake
 * response shapes used in tests (reader, arrayBuffer, or text).
 */
async function readBounded(response: Response, maxBytes: number): Promise<Uint8Array> {
  const tooLarge = () =>
    new HomeToolError("too_large", "Immich returned a response above the size limit.")

  let contentLength: string | null = null
  try {
    contentLength = response.headers?.get?.("content-length") ?? null
  } catch {
    contentLength = null
  }
  if (contentLength !== null) {
    const declared = Number(contentLength)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await cancelBody(response)
      throw tooLarge()
    }
  }

  const body: unknown = (response as { body?: unknown }).body
  const getReader = (body as { getReader?: unknown } | null)?.getReader
  if (body && typeof getReader === "function") {
    const reader = (
      getReader as (this: unknown) => {
        read(): Promise<{ done: boolean; value?: unknown }>
        cancel(): Promise<unknown>
      }
    ).call(body)
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const item = await reader.read()
      if (item.done) break
      if (item.value === undefined || item.value === null) continue
      const chunk =
        item.value instanceof Uint8Array
          ? item.value
          : new TextEncoder().encode(
              typeof item.value === "string" ? item.value : String(item.value)
            )
      if (chunk.byteLength === 0) continue
      total += chunk.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw tooLarge()
      }
      chunks.push(chunk)
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return bytes
  }

  const responseRecord = response as unknown as Record<string, unknown>
  if (typeof responseRecord.arrayBuffer === "function") {
    const buffer = await (
      responseRecord.arrayBuffer as (this: unknown) => Promise<unknown>
    ).call(response)
    const bytes =
      buffer instanceof Uint8Array
        ? buffer
        : buffer instanceof ArrayBuffer
          ? new Uint8Array(buffer)
          : new TextEncoder().encode(String(buffer ?? ""))
    if (bytes.byteLength > maxBytes) throw tooLarge()
    return bytes
  }
  if (typeof responseRecord.text === "function") {
    const text = await (
      responseRecord.text as (this: unknown) => Promise<unknown>
    ).call(response)
    const bytes = new TextEncoder().encode(typeof text === "string" ? text : String(text ?? ""))
    if (bytes.byteLength > maxBytes) throw tooLarge()
    return bytes
  }
  if (body instanceof Uint8Array) {
    if (body.byteLength > maxBytes) throw tooLarge()
    return body
  }
  if (typeof body === "string") {
    const bytes = new TextEncoder().encode(body)
    if (bytes.byteLength > maxBytes) throw tooLarge()
    return bytes
  }
  return new Uint8Array(0)
}

function statusOf(response: Response): number | null {
  const status = (response as { status?: unknown }).status
  if (typeof status === "number" && Number.isFinite(status)) return status
  const ok = (response as { ok?: unknown }).ok
  if (ok === false) return 500
  if (ok === true) return 200
  return null
}

/**
 * One upstream request with the configured API key in the `x-api-key`
 * header (never a query parameter, which servers and proxies log),
 * redirects never followed, and upstream error bodies never read: they
 * can contain ids or paths and are not needed to report the status class.
 */
async function requestBytes(
  ctx: ToolContext,
  config: PhotosConfig,
  path: string,
  options: {
    method: "GET" | "POST"
    body?: Record<string, unknown>
    accept: string
    maxBytes: number
    timeoutMs?: number
  }
): Promise<Uint8Array> {
  const fetcher = typeof ctx.fetch === "function" ? ctx.fetch : globalThis.fetch
  if (typeof fetcher !== "function") {
    throw new HomeToolError("unavailable", "No HTTP transport is available.")
  }

  let response: Response
  try {
    response = await fetcher(`${config.baseUrl}${path}`, {
      method: options.method,
      headers: {
        "x-api-key": config.token,
        accept: options.accept,
        "cache-control": "no-cache, no-store",
        ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(
        options.timeoutMs !== undefined &&
          Number.isFinite(options.timeoutMs) &&
          options.timeoutMs > 0
          ? Math.max(1, Math.floor(options.timeoutMs))
          : PHOTO_LIBRARY_FIND_REQUEST_TIMEOUT_MS
      ),
    })
  } catch (error) {
    if (isTimeoutError(error)) {
      throw new HomeToolError("timeout", "Immich did not respond before the deadline.")
    }
    throw new HomeToolError("offline", "Could not reach Immich.")
  }

  if (!response || typeof response !== "object") {
    throw new HomeToolError("unavailable", "Immich returned an invalid response.")
  }

  const status = statusOf(response)
  if (status !== null && status >= 300 && status < 400) {
    await cancelBody(response)
    throw new HomeToolError(
      "unavailable",
      `Immich returned an HTTP ${status} redirect, which is not followed.`
    )
  }
  if (status !== null && (status < 200 || status >= 300)) {
    await cancelBody(response)
    throw new HomeToolError(
      status >= 500 ? "offline" : "unavailable",
      `Immich did not accept the request (HTTP ${status}).`
    )
  }
  if (status === null && (response as { ok?: unknown }).ok === false) {
    await cancelBody(response)
    throw new HomeToolError("unavailable", "Immich did not accept the request.")
  }

  try {
    return await readBounded(response, options.maxBytes)
  } catch (error) {
    if (error instanceof HomeToolError) throw error
    throw new HomeToolError("unavailable", "Immich returned a response that could not be read.")
  }
}

async function requestJson(
  ctx: ToolContext,
  config: PhotosConfig,
  path: string,
  options: {
    method: "GET" | "POST"
    body?: Record<string, unknown>
    maxBytes: number
    timeoutMs?: number
  }
): Promise<unknown> {
  const bytes = await requestBytes(ctx, config, path, {
    method: options.method,
    ...(options.body !== undefined ? { body: options.body } : {}),
    accept: "application/json",
    maxBytes: options.maxBytes,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  })
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  } catch {
    throw new HomeToolError("unavailable", "Immich returned an invalid response.")
  }
}

function sanitiseAsset(value: unknown): PhotoMatch | null {
  if (!isRecord(value)) return null
  if (typeof value.id !== "string" || !UUID_PATTERN.test(value.id.trim())) return null
  const id = value.id.trim()

  const rawType = typeof value.type === "string" ? value.type.trim().toUpperCase() : ""
  const type = ASSET_TYPES.has(rawType) ? rawType : "OTHER"

  const exif = isRecord(value.exifInfo) ? value.exifInfo : {}

  return {
    id,
    type,
    takenAt: cleanDateString(value.fileCreatedAt) ?? cleanDateString(value.localDateTime),
    originalFileName: cleanFileName(value.originalFileName),
    mimeType: cleanMimeType(value.originalMimeType),
    width: intOrNull(value.width),
    height: intOrNull(value.height),
    place: {
      city: cleanText(exif.city, MAX_PLACE_LENGTH),
      state: cleanText(exif.state, MAX_PLACE_LENGTH),
      country: cleanText(exif.country, MAX_PLACE_LENGTH),
    },
  }
}

/**
 * Independent album-membership check for one asset: Immich's
 * `GET /albums?assetId=...` returns only albums containing that asset
 * (verified in the v2 and current server sources). A search response is
 * never taken as proof on its own, so a server that ignores the
 * `albumIds` search filter cannot leak other albums' assets here.
 */
async function isInConfiguredAlbum(
  ctx: ToolContext,
  config: PhotosConfig,
  assetId: string,
  timeoutMs: number
): Promise<boolean> {
  try {
    const value = await requestJson(
      ctx,
      config,
      `/albums?assetId=${encodeURIComponent(assetId)}`,
      {
        method: "GET",
        maxBytes: PHOTO_LIBRARY_FIND_ASSET_ALBUMS_MAX_BYTES,
        timeoutMs,
      }
    )
    if (!Array.isArray(value) || value.length > MAX_ALBUMS_PER_ASSET) return false
    return value.some(
      (entry) =>
        isRecord(entry) &&
        typeof entry.id === "string" &&
        entry.id.trim().toLowerCase() === config.albumId.toLowerCase()
    )
  } catch {
    return false
  }
}

/**
 * Revalidate assets with a small bounded pool, preserving search order.
 * The phase has its own wall-clock deadline: a worker never starts a
 * new membership request once the deadline has passed, and each started
 * request is timed out at whichever comes first — the per-request
 * membership timeout or the remaining phase budget — so the phase ends
 * at roughly the deadline even if every request hangs. Assets that were
 * never checked stay unverified (`false`) and are excluded downstream.
 * Typical failures return immediately, so in practice the phase takes
 * as long as the slowest fast failure, not the deadline.
 */
async function revalidateAssets(
  ctx: ToolContext,
  config: PhotosConfig,
  assets: PhotoMatch[]
): Promise<boolean[]> {
  const results = new Array<boolean>(assets.length).fill(false)
  const deadline = nowMs(ctx) + PHOTO_LIBRARY_FIND_REVALIDATION_DEADLINE_MS
  let next = 0
  const workers = Array.from(
    { length: Math.min(REVALIDATION_CONCURRENCY, assets.length) },
    async () => {
      for (;;) {
        const remainingMs = deadline - nowMs(ctx)
        if (remainingMs <= 0) return
        const index = next
        next += 1
        if (index >= assets.length) return
        const asset = assets[index]
        if (asset) {
          results[index] = await isInConfiguredAlbum(
            ctx,
            config,
            asset.id,
            Math.min(PHOTO_LIBRARY_FIND_MEMBERSHIP_TIMEOUT_MS, remainingMs)
          )
        }
      }
    }
  )
  await Promise.all(workers)
  return results
}

/**
 * Find assets in the one Immich album configured for a `photos` target.
 *
 * The caller supplies only the gateway target id plus bounded filters.
 * The album id, instance URL and API-key environment variable all come
 * from the locally configured target. The album is verified with
 * `GET /albums/{id}?withoutAssets=true` (so the response stays small on
 * servers whose album object embeds every asset), candidates come from
 * one first-page `POST /search/metadata` request confined server-side by
 * `albumIds: [configuredAlbum]`, and every candidate is then
 * revalidated through `GET /albums?assetId=...` before it can appear in
 * the result or be previewed. The optional preview is the `thumbnail`
 * size only (160 KiB cap, PNG/JPEG sniffed); the original endpoint and
 * the fullsize/original sizes are never requested. The serialized
 * result is measured and kept under
 * `PHOTO_LIBRARY_FIND_RESULT_MAX_BYTES`: dropping only the preview
 * (with a warning) is preferred over ever exceeding the gateway limit.
 */
export const tool: ToolDefinition = {
  name: "photo_library_find",
  title: "Find photos in an Immich album",
  description:
    "Find assets in the single Immich album configured for a photos target. " +
    "Pass the configured targetId plus optional bounded filters: limit (default " +
    `${PHOTO_LIBRARY_FIND_DEFAULT_LIMIT}, maximum ${PHOTO_LIBRARY_FIND_MAX_LIMIT}), ` +
    "takenAfter/takenBefore ISO date-times matched against the asset taken date, " +
    "and city/state/country matched exactly against EXIF place names. " +
    "Only the first page of at most limit matches is requested; the album is " +
    "never enumerated in full and no other album, URL, album id, asset id or " +
    "token can be supplied by the caller. Every returned asset is revalidated " +
    "as a member of the configured album before it is included. With " +
    "includePreview true, the first verified match also returns a " +
    "thumbnail-size preview image (PNG or JPEG, at most 160 KiB), unless " +
    "including it would exceed the gateway result size limit, in which " +
    "case just the preview is omitted with a warning; original " +
    "files are never requested. The result reports complete/incomplete and " +
    "truncated so a capped or partially verified page is never mistaken for " +
    "the whole album. Upstream error bodies, file-system paths, coordinates " +
    "and credentials are never returned.",
  effect: "read",
  tags: ["home", "photos"],
  inputSchema: schema(
    {
      targetId: stringProperty(
        "Configured photos target id, for example family-photos. This is the gateway target id, not an Immich album id, asset id, URL or token.",
        { minLength: 1, maxLength: MAX_TARGET_ID_LENGTH }
      ),
      limit: numberProperty(
        `Maximum matches to return from the first page (default ${PHOTO_LIBRARY_FIND_DEFAULT_LIMIT}, maximum ${PHOTO_LIBRARY_FIND_MAX_LIMIT}).`,
        { integer: true, minimum: 1, maximum: PHOTO_LIBRARY_FIND_MAX_LIMIT }
      ),
      takenAfter: stringProperty(
        "Optional ISO date-time; only assets taken at or after this instant (Immich fileCreatedAt) match. Date-only values are read as midnight UTC.",
        { maxLength: MAX_DATE_INPUT_LENGTH }
      ),
      takenBefore: stringProperty(
        "Optional ISO date-time; only assets taken at or before this instant (Immich fileCreatedAt) match. Date-only values are read as midnight UTC.",
        { maxLength: MAX_DATE_INPUT_LENGTH }
      ),
      city: stringProperty(
        "Optional exact EXIF city name to match, as stored by Immich (case-sensitive upstream).",
        { minLength: 1, maxLength: MAX_PLACE_LENGTH }
      ),
      state: stringProperty(
        "Optional exact EXIF state/province name to match, as stored by Immich (case-sensitive upstream).",
        { minLength: 1, maxLength: MAX_PLACE_LENGTH }
      ),
      country: stringProperty(
        "Optional exact EXIF country name to match, as stored by Immich (case-sensitive upstream).",
        { minLength: 1, maxLength: MAX_PLACE_LENGTH }
      ),
      includePreview: booleanProperty(
        "When true and at least one asset verifies, also return a thumbnail-size PNG/JPEG preview (at most 160 KiB) of the first verified match, unless including it would exceed the gateway result size limit (then just the preview is omitted with a warning). Defaults to false; originals are never fetched.",
        {}
      ),
    },
    ["targetId"]
  ),
  async run(ctx: ToolContext, input: Record<string, unknown>) {
    const parsed = parseInput(input)
    const home = requireHome(ctx.home)
    const target = requireTarget(home, parsed.targetId, "photos")
    const config = resolveConfig(target)

    // 1) Verify the configured album itself. `withoutAssets=true` keeps
    //    this response small on Immich versions whose album object embeds
    //    assets; newer versions no longer include assets at all.
    const albumValue = await requestJson(
      ctx,
      config,
      `/albums/${encodeURIComponent(config.albumId)}?withoutAssets=true`,
      { method: "GET", maxBytes: PHOTO_LIBRARY_FIND_ALBUM_MAX_BYTES }
    )
    if (
      !isRecord(albumValue) ||
      typeof albumValue.id !== "string" ||
      albumValue.id.trim().toLowerCase() !== config.albumId.toLowerCase()
    ) {
      throw new HomeToolError("unavailable", "That photos target is not available.")
    }
    const album = {
      id: config.albumId,
      name: cleanText(albumValue.albumName, MAX_TEXT_LENGTH),
      assetCount: intOrNull(albumValue.assetCount),
    }

    // 2) One bounded, album-confined search page. The flat
    //    MetadataSearchDto shape (albumIds, page/size, takenAfter/
    //    takenBefore, city/state/country, withExif) is the shape served
    //    by Immich v1/v2 and retained in the v3 legacy search branch.
    const searchBody: Record<string, unknown> = {
      albumIds: [config.albumId],
      page: 1,
      size: parsed.limit,
      order: "desc",
      withExif: true,
      withDeleted: false,
      ...(parsed.takenAfter !== undefined ? { takenAfter: parsed.takenAfter } : {}),
      ...(parsed.takenBefore !== undefined ? { takenBefore: parsed.takenBefore } : {}),
      ...(parsed.city !== undefined ? { city: parsed.city } : {}),
      ...(parsed.state !== undefined ? { state: parsed.state } : {}),
      ...(parsed.country !== undefined ? { country: parsed.country } : {}),
    }
    const searchValue = await requestJson(ctx, config, "/search/metadata", {
      method: "POST",
      body: searchBody,
      maxBytes: PHOTO_LIBRARY_FIND_SEARCH_MAX_BYTES,
    })

    if (!isRecord(searchValue) || !isRecord(searchValue.assets) || !Array.isArray(searchValue.assets.items)) {
      throw new HomeToolError("unavailable", "Immich returned an invalid response.")
    }
    const assetsSection = searchValue.assets
    const rawItems: unknown[] = assetsSection.items as unknown[]

    // Only ever consider the first `limit` items, even if an upstream
    // (or a misbehaving proxy) returns more than was requested.
    const overLimitReturned = rawItems.length > parsed.limit
    const candidates: PhotoMatch[] = []
    const seen = new Set<string>()
    let malformedSkipped = 0
    for (const item of rawItems.slice(0, parsed.limit)) {
      const asset = sanitiseAsset(item)
      if (!asset) {
        malformedSkipped += 1
        continue
      }
      if (seen.has(asset.id.toLowerCase())) continue
      seen.add(asset.id.toLowerCase())
      candidates.push(asset)
    }

    const hasNextToken = (value: unknown): boolean =>
      typeof value === "string" ? value !== "" : value !== null && value !== undefined
    const hasMoreField =
      assetsSection.nextPage !== undefined || assetsSection.nextCursor !== undefined
    const hasMore = hasMoreField
      ? hasNextToken(assetsSection.nextPage) || hasNextToken(assetsSection.nextCursor)
      : rawItems.length >= parsed.limit

    // 3) Revalidate membership independently of the search response.
    const verified = await revalidateAssets(ctx, config, candidates)
    const matches = candidates.filter((_asset, index) => verified[index] === true)
    const excludedUnverified = candidates.length - matches.length

    // 4) Optional preview of the first verified match, thumbnail size
    //    only. A preview failure omits the image and marks the result
    //    incomplete; it never falls back to a larger size or the original.
    let preview: { assetId: string; image: ReturnType<typeof homeImage> } | null = null
    let previewFailedTooLarge = false
    let previewFailed = false
    const firstMatch = matches[0]
    if (parsed.includePreview && firstMatch) {
      try {
        const bytes = await requestBytes(
          ctx,
          config,
          `/assets/${encodeURIComponent(firstMatch.id)}/thumbnail?size=thumbnail`,
          {
            method: "GET",
            accept: "image/png, image/jpeg",
            maxBytes: HOME_IMAGE_MAX_BYTES,
          }
        )
        preview = { assetId: firstMatch.id, image: homeImage(bytes, nowMs(ctx)) }
      } catch (error) {
        previewFailed = true
        previewFailedTooLarge =
          error instanceof HomeToolError && error.code === "too_large"
      }
    }

    const truncated =
      hasMore || overLimitReturned || excludedUnverified > 0 || malformedSkipped > 0
    const complete = !truncated && !previewFailed

    const warnings: string[] = []
    if (hasMore || overLimitReturned) {
      warnings.push(
        "More matches may exist beyond the returned limit; narrow the date or place filters to see a later slice."
      )
    }
    if (excludedUnverified > 0) {
      warnings.push(
        "Some search results were excluded because membership of the configured album could not be verified."
      )
    }
    if (malformedSkipped > 0) {
      warnings.push("Some search results were malformed and were excluded.")
    }
    if (previewFailedTooLarge) {
      warnings.push("The matching preview exceeded the 160 KiB limit and was omitted.")
    } else if (previewFailed) {
      warnings.push("A matching preview could not be retrieved, so it was omitted.")
    }

    const result = {
      targetId: parsed.targetId,
      album,
      filters: {
        limit: parsed.limit,
        ...(parsed.takenAfter !== undefined ? { takenAfter: parsed.takenAfter } : {}),
        ...(parsed.takenBefore !== undefined ? { takenBefore: parsed.takenBefore } : {}),
        ...(parsed.city !== undefined ? { city: parsed.city } : {}),
        ...(parsed.state !== undefined ? { state: parsed.state } : {}),
        ...(parsed.country !== undefined ? { country: parsed.country } : {}),
      },
      matches: [...matches],
      count: matches.length,
      complete,
      incomplete: !complete,
      truncated,
      warnings,
      preview,
    }

    // Guarantee the serialized result fits the gateway's 256 KiB result
    // cap (with the margin in PHOTO_LIBRARY_FIND_RESULT_MAX_BYTES),
    // measured exactly as the gateway measures it. Metadata alone is
    // bounded well under the budget — at most 50 matches of
    // already-capped fields — but one maximal thumbnail is ~218 KiB of
    // base64, so thumbnail-plus-metadata can exceed it. Degrade in
    // priority order: first drop just the thumbnail and say so, then
    // (as a safety net that the metadata bounds should never need)
    // drop trailing matches. Either way the result is marked
    // incomplete, and matches are never dropped before the thumbnail.
    const serializedBytes = (): number =>
      Buffer.byteLength(JSON.stringify(result), "utf8")

    if (
      result.preview !== null &&
      serializedBytes() > PHOTO_LIBRARY_FIND_RESULT_MAX_BYTES
    ) {
      result.preview = null
      result.complete = false
      result.incomplete = true
      warnings.push(
        `The matching preview was omitted because including it would exceed the ${GATEWAY_MAX_RESULT_BYTES / 1024} KiB gateway result limit.`
      )
    }
    let matchesDroppedForSize = false
    while (serializedBytes() > PHOTO_LIBRARY_FIND_RESULT_MAX_BYTES) {
      if (result.matches.length === 0) break
      result.matches.pop()
      result.count = result.matches.length
      result.truncated = true
      result.complete = false
      result.incomplete = true
      if (!matchesDroppedForSize) {
        matchesDroppedForSize = true
        warnings.push(
          `Some matches were omitted because including them would exceed the ${GATEWAY_MAX_RESULT_BYTES / 1024} KiB gateway result limit.`
        )
      }
    }
    if (serializedBytes() > PHOTO_LIBRARY_FIND_RESULT_MAX_BYTES) {
      // Unreachable with the bounded skeleton above, but never return a
      // result the gateway would reject whole.
      throw new HomeToolError(
        "too_large",
        "The result would exceed the gateway result size limit."
      )
    }

    return result
  },
}
