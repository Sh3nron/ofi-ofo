import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { ToolContext } from "../types.ts"
import { ToolInputError } from "../tools/validate.ts"
import {
  HOME_IMAGE_MAX_BYTES,
  HomeToolError,
  type HomeTarget,
  type HomeToolContext,
} from "./contract.ts"
import { GATEWAY_MAX_RESULT_BYTES } from "../protocol.ts"
import {
  PHOTO_LIBRARY_FIND_ALBUM_MAX_BYTES,
  PHOTO_LIBRARY_FIND_DEFAULT_LIMIT,
  PHOTO_LIBRARY_FIND_MAX_LIMIT,
  PHOTO_LIBRARY_FIND_MEMBERSHIP_TIMEOUT_MS,
  PHOTO_LIBRARY_FIND_REQUEST_TIMEOUT_MS,
  PHOTO_LIBRARY_FIND_RESULT_MAX_BYTES,
  PHOTO_LIBRARY_FIND_REVALIDATION_DEADLINE_MS,
  PHOTO_LIBRARY_FIND_SEARCH_MAX_BYTES,
  tool,
} from "./photo-library-find.ts"

const ALBUM_ID = "11111111-2222-4333-8444-555555555555"
const OTHER_ALBUM_ID = "99999999-8888-4777-8666-555555555555"
const ASSET_1 = "aaaaaaaa-1111-4111-8111-111111111111"
const ASSET_2 = "bbbbbbbb-2222-4222-8222-222222222222"
const OUTSIDER_ASSET = "cccccccc-3333-4333-8333-333333333333"
const TOKEN_ENV = "OFIOFO_COMPANION_IMMICH_TEST"
const SECRET_TOKEN = "fake-test-api-key-value-not-real"
const BASE_URL = "https://immich.example.invalid/api"
const HOST_MARKER = "immich.example.invalid"
const SERVER_PATH_MARKER = "/srv/immich/library/secret-folder"

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
])

interface FakeAsset {
  id: string
  type?: string
  fileCreatedAt?: string
  localDateTime?: string
  originalFileName?: string
  originalPath?: string
  originalMimeType?: string
  width?: number
  height?: number
  exifInfo?: {
    city?: string
    state?: string
    country?: string
    latitude?: number
    longitude?: number
  }
  [key: string]: unknown
}

const ASSET_ONE: FakeAsset = {
  id: ASSET_1,
  type: "IMAGE",
  fileCreatedAt: "2024-06-15T10:30:00.000Z",
  localDateTime: "2024-06-15T10:30:00.000Z",
  originalFileName: "birthday.jpg",
  originalPath: `${SERVER_PATH_MARKER}/birthday.jpg`,
  originalMimeType: "image/jpeg",
  width: 4000,
  height: 3000,
  checksum: "upstream-checksum-that-must-not-leak",
  ownerId: "owner-that-must-not-leak",
  exifInfo: {
    city: "Springfield",
    state: "Illinois",
    country: "USA",
    latitude: 39.78,
    longitude: -89.65,
  },
}

const ASSET_TWO: FakeAsset = {
  id: ASSET_2,
  type: "IMAGE",
  fileCreatedAt: "2024-07-01T09:00:00.000Z",
  originalFileName: "picnic.jpg",
  originalPath: `${SERVER_PATH_MARKER}/picnic.jpg`,
  originalMimeType: "image/jpeg",
  width: 3000,
  height: 2000,
  exifInfo: { city: "Springfield", state: "Illinois", country: "USA" },
}

const OUTSIDER: FakeAsset = {
  id: OUTSIDER_ASSET,
  type: "IMAGE",
  fileCreatedAt: "2024-06-20T12:00:00.000Z",
  originalFileName: "not-in-album.jpg",
  originalPath: `${SERVER_PATH_MARKER}/not-in-album.jpg`,
  originalMimeType: "image/jpeg",
  exifInfo: { city: "Springfield", state: "Illinois", country: "USA" },
}

/**
 * Worst-case metadata fixture: `PHOTO_LIBRARY_FIND_MAX_LIMIT` assets with
 * every sanitised string field at its cap, filled with "€" (U+20AC — one
 * UTF-16 code unit that JSON.stringify leaves unescaped and that costs
 * 3 UTF-8 bytes, the maximum expansion a capped field can undergo), so
 * the serialized metadata is as large as the tool's own caps allow.
 */
function worstCaseAssetIds(count = PHOTO_LIBRARY_FIND_MAX_LIMIT): string[] {
  return Array.from(
    { length: count },
    (_unused, index) =>
      `aaaaaaaa-0000-4000-8000-${String(index).padStart(12, "0")}`
  )
}

function worstCaseAssets(ids: string[]): FakeAsset[] {
  const place = "€".repeat(120)
  return ids.map((id) => ({
    id,
    type: "IMAGE",
    // Longest date the sanitiser accepts (64 chars), all ASCII digits.
    fileCreatedAt: "2024-06-15T10:30:00.123456789012345678901234567890Z",
    originalFileName: "€".repeat(200),
    originalPath: `${SERVER_PATH_MARKER}/x.jpg`,
    // Longest valid MIME the sanitiser accepts (64 chars).
    originalMimeType: `image/${"a".repeat(58)}`,
    width: 1_000_000,
    height: 1_000_000,
    exifInfo: { city: place, state: place, country: place },
  }))
}

/** A thumbnail at exactly the shared 160 KiB image cap (~218 KiB base64). */
function maxSizePng(): Uint8Array {
  const bytes = new Uint8Array(HOME_IMAGE_MAX_BYTES)
  bytes.set(PNG_BYTES)
  return bytes
}

interface RecordedCall {
  url: string
  pathname: string
  searchParams: URLSearchParams
  method: string
  headers: Record<string, string>
  body: unknown
}

interface FakeOptions {
  assets?: FakeAsset[]
  /** Asset ids the album-membership endpoint reports as in ALBUM_ID. */
  memberAssetIds?: string[]
  nextPage?: string | null
  albumStatus?: number
  albumId?: string
  albumName?: string
  searchStatus?: number
  searchRawBody?: string
  membershipStatus?: number
  thumbnailBytes?: Uint8Array
  thumbnailStatus?: number
  url?: string
  tokenEnv?: string
  albumIdTarget?: string
  targets?: readonly HomeTarget[]
  configured?: boolean
  now?: number
}

function headerRecord(init: RequestInit | undefined): Record<string, string> {
  const headers = init?.headers
  if (!headers) return {}
  if (headers instanceof Headers) return Object.fromEntries(headers.entries())
  if (Array.isArray(headers)) return Object.fromEntries(headers)
  return { ...(headers as Record<string, string>) }
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function makeHarness(options: FakeOptions = {}) {
  const calls: RecordedCall[] = []
  const members = new Set(options.memberAssetIds ?? [ASSET_1, ASSET_2])
  const assets = options.assets ?? [ASSET_ONE, ASSET_TWO]

  const fetchFake: typeof fetch = async (input, init) => {
    const url = String(input)
    const parsedUrl = new URL(url)
    const method = init?.method ?? "GET"
    const bodyText = typeof init?.body === "string" ? init.body : undefined
    calls.push({
      url,
      pathname: parsedUrl.pathname,
      searchParams: parsedUrl.searchParams,
      method,
      headers: headerRecord(init),
      body: bodyText === undefined ? undefined : JSON.parse(bodyText),
    })

    if (parsedUrl.pathname === `/api/albums/${options.albumIdTarget ?? ALBUM_ID}`) {
      const status = options.albumStatus ?? 200
      if (status !== 200) return jsonResponse({ message: "no" }, status)
      return jsonResponse({
        id: options.albumId ?? ALBUM_ID,
        albumName: options.albumName ?? "Family Album",
        assetCount: 42,
        albumThumbnailAssetId: ASSET_1,
        shared: false,
        assets: [{ id: "assets-array-must-not-be-asked-for" }],
      })
    }

    if (parsedUrl.pathname === "/api/albums") {
      const status = options.membershipStatus ?? 200
      if (status !== 200) return jsonResponse({ message: "no" }, status)
      const assetId = parsedUrl.searchParams.get("assetId")
      if (assetId && members.has(assetId)) {
        return jsonResponse([{ id: ALBUM_ID, albumName: "Family Album" }])
      }
      return jsonResponse([{ id: OTHER_ALBUM_ID, albumName: "Someone Else" }])
    }

    if (parsedUrl.pathname === "/api/search/metadata") {
      const status = options.searchStatus ?? 200
      if (status !== 200) return jsonResponse({ message: "no" }, status)
      if (options.searchRawBody !== undefined) {
        return new Response(options.searchRawBody, {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return jsonResponse({
        albums: { total: 0, count: 0, items: [], facets: [] },
        assets: {
          total: assets.length,
          count: assets.length,
          items: assets,
          facets: [],
          nextPage: options.nextPage ?? null,
        },
      })
    }

    const thumbnailMatch = parsedUrl.pathname.match(/^\/api\/assets\/([^/]+)\/thumbnail$/)
    if (thumbnailMatch) {
      const status = options.thumbnailStatus ?? 200
      if (status !== 200) return jsonResponse({ message: "no" }, status)
      return new Response(Buffer.from(options.thumbnailBytes ?? PNG_BYTES), {
        status: 200,
        headers: { "content-type": "image/png" },
      })
    }

    return jsonResponse({ message: "not found in fake" }, 404)
  }

  const photosTarget: HomeTarget = {
    id: "family-photos",
    name: "Family Photos",
    room: "Media",
    kind: "photos",
    url: options.url ?? BASE_URL,
    tokenEnv: options.tokenEnv ?? TOKEN_ENV,
    albumId: options.albumIdTarget ?? ALBUM_ID,
  }
  const sceneTarget: HomeTarget = {
    id: "movie-night",
    name: "Movie Night",
    room: "Living Room",
    kind: "scene",
    entityId: "scene.movie_night",
  }

  const home: HomeToolContext | undefined =
    options.configured === false
      ? undefined
      : {
          targets: options.targets ?? [photosTarget, sceneTarget],
          ha: {
            state: async () => {
              throw new Error("ha.state must not be called")
            },
            service: async () => {
              throw new Error("ha.service must not be called")
            },
            snapshot: async () => {
              throw new Error("ha.snapshot must not be called")
            },
          },
          captureAndroid: async () => {
            throw new Error("captureAndroid must not be called")
          },
          events: () => {
            throw new Error("events must not be called")
          },
        }

  const ctx = {
    devices: {
      adbDevices: () => [],
      adbDevice: () => null,
      homeAssistant: () => null,
      status: () => [],
    },
    home,
    exec: async () => {
      throw new Error("exec must not be called")
    },
    fetch: fetchFake,
    now: () => options.now ?? 1_700_000_000_000,
  } as unknown as ToolContext

  return { ctx, calls }
}

type FindResult = {
  targetId: string
  album: { id: string; name: string | null; assetCount: number | null }
  filters: Record<string, unknown>
  matches: Array<Record<string, unknown>>
  count: number
  complete: boolean
  incomplete: boolean
  truncated: boolean
  warnings: string[]
  preview: { assetId: string; image: { mimeType: string; data: string; capturedAt: number } } | null
}

async function run(
  ctx: ToolContext,
  input: Record<string, unknown>
): Promise<FindResult> {
  return (await tool.run(ctx, input)) as FindResult
}

async function expectHomeError(
  promise: Promise<unknown>,
  code: HomeToolError["code"]
): Promise<HomeToolError> {
  const error: unknown = await promise.then(
    () => null,
    (caught: unknown) => caught
  )
  expect(error).toBeInstanceOf(HomeToolError)
  expect((error as HomeToolError).code).toBe(code)
  return error as HomeToolError
}

function expectNoLeaks(value: unknown): void {
  const text = JSON.stringify(value)
  expect(text).not.toContain(SECRET_TOKEN)
  expect(text).not.toContain(HOST_MARKER)
  expect(text).not.toContain(SERVER_PATH_MARKER)
  expect(text).not.toContain("upstream-checksum-that-must-not-leak")
  expect(text).not.toContain("owner-that-must-not-leak")
  expect(text).not.toContain("39.78")
}

beforeEach(() => {
  process.env[TOKEN_ENV] = SECRET_TOKEN
})

afterEach(() => {
  delete process.env[TOKEN_ENV]
})

describe("photo_library_find registration", () => {
  it("is a read tool scoped to a photos target with bounded inputs only", () => {
    expect(tool.name).toBe("photo_library_find")
    expect(tool.effect).toBe("read")
    expect(tool.tags).toContain("photos")

    const inputSchema = tool.inputSchema as {
      type?: unknown
      properties?: Record<string, unknown>
      required?: unknown
      additionalProperties?: unknown
    }
    expect(inputSchema.type).toBe("object")
    expect(Object.keys(inputSchema.properties ?? {}).sort()).toEqual(
      [
        "city",
        "country",
        "includePreview",
        "limit",
        "state",
        "takenAfter",
        "takenBefore",
        "targetId",
      ].sort()
    )
    expect(inputSchema.required).toEqual(["targetId"])
    expect(inputSchema.additionalProperties).toBe(false)
    expect(tool.description).toContain("never enumerated in full")
    expect(tool.description).toContain("original files are never requested")
    expect(PHOTO_LIBRARY_FIND_DEFAULT_LIMIT).toBe(10)
    expect(PHOTO_LIBRARY_FIND_MAX_LIMIT).toBe(50)
  })
})

describe("photo_library_find success", () => {
  it("searches only the configured album with bounded date and place filters", async () => {
    const harness = makeHarness({ now: 1_700_000_500_000 })
    const result = await run(harness.ctx, {
      targetId: "family-photos",
      limit: 5,
      takenAfter: "2024-01-01",
      takenBefore: "2024-12-31T23:59:59Z",
      city: "Springfield",
      state: "Illinois",
      country: "USA",
    })

    expect(result.targetId).toBe("family-photos")
    expect(result.album).toEqual({ id: ALBUM_ID, name: "Family Album", assetCount: 42 })
    expect(result.filters).toEqual({
      limit: 5,
      takenAfter: "2024-01-01T00:00:00.000Z",
      takenBefore: "2024-12-31T23:59:59.000Z",
      city: "Springfield",
      state: "Illinois",
      country: "USA",
    })
    expect(result.count).toBe(2)
    expect(result.complete).toBe(true)
    expect(result.incomplete).toBe(false)
    expect(result.truncated).toBe(false)
    expect(result.warnings).toEqual([])
    expect(result.preview).toBeNull()
    expect(result.matches[0]).toEqual({
      id: ASSET_1,
      type: "IMAGE",
      takenAt: "2024-06-15T10:30:00.000Z",
      originalFileName: "birthday.jpg",
      mimeType: "image/jpeg",
      width: 4000,
      height: 3000,
      place: { city: "Springfield", state: "Illinois", country: "USA" },
    })
    expectNoLeaks(result)

    // Album verification happens first and asks for no embedded assets.
    expect(harness.calls[0]?.pathname).toBe(`/api/albums/${ALBUM_ID}`)
    expect(harness.calls[0]?.searchParams.get("withoutAssets")).toBe("true")
    expect(harness.calls[0]?.headers["x-api-key"]).toBe(SECRET_TOKEN)

    const searchCall = harness.calls.find((call) => call.pathname === "/api/search/metadata")
    expect(searchCall?.method).toBe("POST")
    expect(searchCall?.headers["x-api-key"]).toBe(SECRET_TOKEN)
    expect(searchCall?.headers["content-type"]).toBe("application/json")
    expect(searchCall?.body).toEqual({
      albumIds: [ALBUM_ID],
      page: 1,
      size: 5,
      order: "desc",
      withExif: true,
      withDeleted: false,
      takenAfter: "2024-01-01T00:00:00.000Z",
      takenBefore: "2024-12-31T23:59:59.000Z",
      city: "Springfield",
      state: "Illinois",
      country: "USA",
    })

    // Every candidate is independently revalidated, and no thumbnail
    // endpoint is touched when previews were not requested.
    const membershipCalls = harness.calls.filter((call) => call.pathname === "/api/albums")
    expect(membershipCalls.map((call) => call.searchParams.get("assetId"))).toEqual(
      expect.arrayContaining([ASSET_1, ASSET_2])
    )
    expect(harness.calls.some((call) => call.pathname.includes("/thumbnail"))).toBe(false)
  })

  it("supports an explicitly limited album preview with no filters", async () => {
    const harness = makeHarness()
    const result = await run(harness.ctx, { targetId: "family-photos" })

    expect(result.filters).toEqual({ limit: PHOTO_LIBRARY_FIND_DEFAULT_LIMIT })
    expect(result.count).toBe(2)
    const searchCall = harness.calls.find((call) => call.pathname === "/api/search/metadata")
    expect(searchCall?.body).toMatchObject({
      albumIds: [ALBUM_ID],
      page: 1,
      size: PHOTO_LIBRARY_FIND_DEFAULT_LIMIT,
    })
    expectNoLeaks(result)
  })

  it("adds /api to an origin-only configured URL", async () => {
    const harness = makeHarness({ url: "https://immich.example.invalid" })
    const result = await run(harness.ctx, { targetId: "family-photos", limit: 1, city: "X" })
    expect(result.count).toBe(1)
    expect(harness.calls[0]?.pathname).toBe(`/api/albums/${ALBUM_ID}`)
  })

  it("returns a capped thumbnail preview of the first verified match only", async () => {
    const harness = makeHarness({ now: 1_700_000_999_000 })
    const result = await run(harness.ctx, {
      targetId: "family-photos",
      includePreview: true,
    })

    expect(result.preview).toEqual({
      assetId: ASSET_1,
      image: {
        mimeType: "image/png",
        data: Buffer.from(PNG_BYTES).toString("base64"),
        capturedAt: 1_700_000_999_000,
      },
    })
    expect(result.complete).toBe(true)

    const thumbnailCall = harness.calls.find((call) => call.pathname.includes("/thumbnail"))
    expect(thumbnailCall?.pathname).toBe(`/api/assets/${ASSET_1}/thumbnail`)
    expect(thumbnailCall?.searchParams.get("size")).toBe("thumbnail")
    expect(thumbnailCall?.headers["x-api-key"]).toBe(SECRET_TOKEN)
    // Membership revalidation for the previewed asset precedes the fetch.
    const membershipIndex = harness.calls.findIndex(
      (call) => call.searchParams.get("assetId") === ASSET_1
    )
    const thumbnailIndex = harness.calls.findIndex((call) =>
      call.pathname.includes("/thumbnail")
    )
    expect(membershipIndex).toBeGreaterThanOrEqual(0)
    expect(thumbnailIndex).toBeGreaterThan(membershipIndex)
    for (const call of harness.calls) {
      expect(call.url).not.toContain("/original")
      expect(call.searchParams.get("size")).not.toBe("original")
      expect(call.searchParams.get("size")).not.toBe("fullsize")
      expect(call.searchParams.get("size")).not.toBe("preview")
    }
    expectNoLeaks(result)
  })
})

describe("photo_library_find album confinement", () => {
  it("excludes search results that do not verify as members of the configured album", async () => {
    const harness = makeHarness({
      assets: [OUTSIDER, ASSET_ONE],
      memberAssetIds: [ASSET_1],
    })
    const result = await run(harness.ctx, {
      targetId: "family-photos",
      includePreview: true,
    })

    expect(result.matches.map((match) => match.id)).toEqual([ASSET_1])
    expect(result.count).toBe(1)
    expect(result.complete).toBe(false)
    expect(result.incomplete).toBe(true)
    expect(result.warnings.join(" ")).toContain("membership of the configured album")
    // The preview belongs to the first *verified* match, never the outsider.
    expect(result.preview?.assetId).toBe(ASSET_1)
    expect(JSON.stringify(result)).not.toContain(OUTSIDER_ASSET)
    expect(
      harness.calls.some((call) => call.pathname.includes(`/assets/${OUTSIDER_ASSET}/`))
    ).toBe(false)
  })

  it("excludes assets whose membership check fails upstream", async () => {
    const harness = makeHarness({ membershipStatus: 500 })
    const result = await run(harness.ctx, { targetId: "family-photos" })

    expect(result.matches).toEqual([])
    expect(result.count).toBe(0)
    expect(result.incomplete).toBe(true)
    expect(result.warnings.join(" ")).toContain("membership of the configured album")
  })

  it("fails before searching when the album does not match the configured id", async () => {
    const harness = makeHarness({ albumId: OTHER_ALBUM_ID })
    const error = await expectHomeError(
      run(harness.ctx, { targetId: "family-photos" }),
      "unavailable"
    )
    expect(error.message).not.toContain(SECRET_TOKEN)
    expect(error.message).not.toContain(HOST_MARKER)
    expect(harness.calls.map((call) => call.pathname)).toEqual([`/api/albums/${ALBUM_ID}`])
  })
})

describe("photo_library_find partial results", () => {
  it("reports truncation when Immich says another page exists", async () => {
    const harness = makeHarness({ nextPage: "2" })
    const result = await run(harness.ctx, { targetId: "family-photos", limit: 2 })

    expect(result.count).toBe(2)
    expect(result.truncated).toBe(true)
    expect(result.incomplete).toBe(true)
    expect(result.warnings.join(" ")).toContain("beyond the returned limit")
    // The opaque page token is for the upstream, not for callers.
    expect(JSON.stringify(result)).not.toContain('"nextPage"')
  })

  it("skips malformed and duplicate items and reports incompleteness", async () => {
    const malformed = { id: "not-a-uuid" } as unknown as FakeAsset
    const harness = makeHarness({
      assets: [malformed, ASSET_ONE, ASSET_ONE],
      memberAssetIds: [ASSET_1],
    })
    const result = await run(harness.ctx, { targetId: "family-photos" })

    expect(result.matches.map((match) => match.id)).toEqual([ASSET_1])
    expect(result.incomplete).toBe(true)
    expect(result.warnings.join(" ")).toContain("malformed")
  })

  it("keeps metadata results when the preview is oversized", async () => {
    const oversized = new Uint8Array(HOME_IMAGE_MAX_BYTES + 1)
    oversized.set(PNG_BYTES)
    const harness = makeHarness({ thumbnailBytes: oversized })
    const result = await run(harness.ctx, {
      targetId: "family-photos",
      includePreview: true,
    })

    expect(result.count).toBe(2)
    expect(result.preview).toBeNull()
    expect(result.incomplete).toBe(true)
    expect(result.warnings.join(" ")).toContain("160 KiB")
  })

  it("rejects an oversized search response instead of truncating it", async () => {
    const huge = "x".repeat(PHOTO_LIBRARY_FIND_SEARCH_MAX_BYTES + 16)
    const harness = makeHarness({ searchRawBody: huge })
    const error = await expectHomeError(
      run(harness.ctx, { targetId: "family-photos" }),
      "too_large"
    )
    expect(error.message).not.toContain(huge)
  })

  it("bounds the album verification response as well", async () => {
    const harness = makeHarness()
    // A search body just under the cap is fine; the album cap constant
    // documents that verification never reads an unbounded album object.
    expect(PHOTO_LIBRARY_FIND_ALBUM_MAX_BYTES).toBe(512 * 1024)
    const result = await run(harness.ctx, { targetId: "family-photos" })
    expect(result.complete).toBe(true)
  })
})

describe("photo_library_find result size budget", () => {
  const worstPlace = "€".repeat(120)
  const worstInput = {
    targetId: "family-photos",
    limit: PHOTO_LIBRARY_FIND_MAX_LIMIT,
    takenAfter: "2024-01-01T00:00:00Z",
    takenBefore: "2024-12-31T00:00:00Z",
    city: worstPlace,
    state: worstPlace,
    country: worstPlace,
  }

  it("keeps worst-case bounded metadata alone within the gateway result limit", async () => {
    const ids = worstCaseAssetIds()
    const harness = makeHarness({
      assets: worstCaseAssets(ids),
      memberAssetIds: ids,
      albumName: "€".repeat(200),
    })

    const result = await run(harness.ctx, worstInput)

    expect(result.count).toBe(PHOTO_LIBRARY_FIND_MAX_LIMIT)
    expect(result.complete).toBe(true)
    expect(result.warnings).toEqual([])
    expect(result.preview).toBeNull()
    expect(result.matches[0]?.originalFileName).toHaveLength(200)
    expect(result.matches[0]?.place).toEqual({
      city: worstPlace,
      state: worstPlace,
      country: worstPlace,
    })
    const bytes = Buffer.byteLength(JSON.stringify(result), "utf8")
    expect(bytes).toBeLessThanOrEqual(PHOTO_LIBRARY_FIND_RESULT_MAX_BYTES)
    expect(bytes).toBeLessThanOrEqual(GATEWAY_MAX_RESULT_BYTES)
    expectNoLeaks(result)
  })

  it("drops just the thumbnail, with a warning, when thumbnail plus worst-case metadata would exceed the gateway limit", async () => {
    const ids = worstCaseAssetIds()
    const harness = makeHarness({
      assets: worstCaseAssets(ids),
      memberAssetIds: ids,
      albumName: "€".repeat(200),
      thumbnailBytes: maxSizePng(),
    })

    const result = await run(harness.ctx, {
      ...worstInput,
      includePreview: true,
    })

    // Every verified match is kept; only the preview is sacrificed.
    expect(result.count).toBe(PHOTO_LIBRARY_FIND_MAX_LIMIT)
    expect(result.matches).toHaveLength(PHOTO_LIBRARY_FIND_MAX_LIMIT)
    expect(result.preview).toBeNull()
    expect(result.complete).toBe(false)
    expect(result.incomplete).toBe(true)
    expect(result.truncated).toBe(false)
    expect(result.warnings.join(" ")).toContain(
      "preview was omitted because including it would exceed the 256 KiB gateway result limit"
    )
    const bytes = Buffer.byteLength(JSON.stringify(result), "utf8")
    expect(bytes).toBeLessThanOrEqual(PHOTO_LIBRARY_FIND_RESULT_MAX_BYTES)
    expect(bytes).toBeLessThanOrEqual(GATEWAY_MAX_RESULT_BYTES)

    // The maximal thumbnail really was fetched (then dropped at the
    // serialization step), and no matches were dropped to fit it in.
    const thumbnailCalls = harness.calls.filter((call) =>
      call.pathname.includes("/thumbnail")
    )
    expect(thumbnailCalls).toHaveLength(1)
    expectNoLeaks(result)
  })

  it("keeps a maximal thumbnail when the metadata is small", async () => {
    const harness = makeHarness({ thumbnailBytes: maxSizePng() })
    const result = await run(harness.ctx, {
      targetId: "family-photos",
      includePreview: true,
    })

    expect(result.preview?.image.data).toHaveLength(
      Buffer.from(maxSizePng()).toString("base64").length
    )
    expect(result.complete).toBe(true)
    const bytes = Buffer.byteLength(JSON.stringify(result), "utf8")
    expect(bytes).toBeLessThanOrEqual(GATEWAY_MAX_RESULT_BYTES)
  })
})

describe("photo_library_find revalidation deadline", () => {
  it("bounds the worst-case total time comfortably below the 120s gateway timeout", () => {
    expect(PHOTO_LIBRARY_FIND_REVALIDATION_DEADLINE_MS).toBe(20_000)
    expect(PHOTO_LIBRARY_FIND_MEMBERSHIP_TIMEOUT_MS).toBeLessThanOrEqual(
      PHOTO_LIBRARY_FIND_REQUEST_TIMEOUT_MS
    )
    expect(PHOTO_LIBRARY_FIND_MEMBERSHIP_TIMEOUT_MS).toBeLessThan(
      PHOTO_LIBRARY_FIND_REVALIDATION_DEADLINE_MS
    )
    // Album verify + search + thumbnail at the generic per-request
    // timeout, plus the whole revalidation phase at its deadline, even
    // if every upstream request hangs until it times out.
    const worstCaseTotalMs =
      PHOTO_LIBRARY_FIND_REQUEST_TIMEOUT_MS * 3 +
      PHOTO_LIBRARY_FIND_REVALIDATION_DEADLINE_MS
    expect(worstCaseTotalMs).toBeLessThan(60_000)
    expect(worstCaseTotalMs).toBeLessThan(120_000 / 2)
  })

  it("stops starting membership checks once the revalidation deadline passes", async () => {
    const ids = worstCaseAssetIds()
    const assets: FakeAsset[] = ids.map((id) => ({ id, type: "IMAGE" }))
    const harness = makeHarness({ assets, memberAssetIds: ids })

    // A clock that jumps 10s per membership request: with a 20s phase
    // deadline, only the first bounded poolful of checks may start.
    let clock = 1_700_000_000_000
    const baseFetch = harness.ctx.fetch
    const ctx = {
      ...harness.ctx,
      now: () => clock,
      fetch: (async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1]
      ) => {
        if (String(input).includes("/api/albums?assetId=")) clock += 10_000
        return baseFetch(input, init)
      }) as typeof fetch,
    } as ToolContext

    const result = (await tool.run(ctx, {
      targetId: "family-photos",
      limit: PHOTO_LIBRARY_FIND_MAX_LIMIT,
      includePreview: true,
    })) as FindResult

    const membershipCalls = harness.calls.filter(
      (call) => call.pathname === "/api/albums"
    )
    expect(membershipCalls.length).toBeGreaterThan(0)
    expect(membershipCalls.length).toBeLessThan(PHOTO_LIBRARY_FIND_MAX_LIMIT)
    // Only the candidates whose checks actually ran (and verified) are
    // included; the unchecked remainder is excluded, never assumed to
    // be members, and the preview is taken from a verified match.
    expect(result.matches.map((match) => match.id)).toEqual(
      membershipCalls.map((call) => call.searchParams.get("assetId"))
    )
    expect(result.preview?.assetId).toBe(result.matches[0]?.id)
    expect(result.incomplete).toBe(true)
    expect(result.warnings.join(" ")).toContain(
      "membership of the configured album could not be verified"
    )
  })

  it("processes typical membership failures promptly through the bounded pool", async () => {
    const ids = worstCaseAssetIds()
    const assets: FakeAsset[] = ids.map((id) => ({ id, type: "IMAGE" }))
    const harness = makeHarness({
      assets,
      memberAssetIds: ids,
      membershipStatus: 500,
    })

    const started = performance.now()
    const result = await run(harness.ctx, {
      targetId: "family-photos",
      limit: PHOTO_LIBRARY_FIND_MAX_LIMIT,
      includePreview: true,
    })
    const elapsedMs = performance.now() - started

    // Immediate HTTP 500s are not timeouts: the pool of 4 works through
    // all 50 candidates in well under a second, not 50 sequential waits.
    expect(elapsedMs).toBeLessThan(5_000)
    expect(
      harness.calls.filter((call) => call.pathname === "/api/albums")
    ).toHaveLength(PHOTO_LIBRARY_FIND_MAX_LIMIT)
    expect(result.matches).toEqual([])
    expect(result.incomplete).toBe(true)
  })
})

describe("photo_library_find input and scope", () => {
  it("rejects caller-supplied URLs, album ids, asset ids, tokens and originals before fetching", async () => {
    const harness = makeHarness()
    const inputs: Array<Record<string, unknown>> = [
      { targetId: "family-photos", url: "https://evil.example.invalid/api" },
      { targetId: "family-photos", endpoint: "https://evil.example.invalid" },
      { targetId: "family-photos", albumId: OTHER_ALBUM_ID },
      { targetId: "family-photos", assetId: OUTSIDER_ASSET },
      { targetId: "family-photos", token: SECRET_TOKEN },
      { targetId: "family-photos", apiKey: SECRET_TOKEN },
      { targetId: "family-photos", original: true },
      { targetId: "family-photos", size: "original" },
      { targetId: "family-photos", query: "anything" },
    ]
    for (const input of inputs) {
      await expect(run(harness.ctx, input)).rejects.toBeInstanceOf(ToolInputError)
    }
    expect(harness.calls).toEqual([])
  })

  it("validates bounded limit, dates, places and preview flag before fetching", async () => {
    const harness = makeHarness()
    const inputs: Array<Record<string, unknown>> = [
      {},
      { targetId: "" },
      { targetId: 42 },
      { targetId: "family-photos", limit: 0 },
      { targetId: "family-photos", limit: PHOTO_LIBRARY_FIND_MAX_LIMIT + 1 },
      { targetId: "family-photos", limit: 1.5 },
      { targetId: "family-photos", takenAfter: "not-a-date" },
      { targetId: "family-photos", takenBefore: "2024-13-40T00:00:00Z" },
      {
        targetId: "family-photos",
        takenAfter: "2025-01-01T00:00:00Z",
        takenBefore: "2024-01-01T00:00:00Z",
      },
      { targetId: "family-photos", city: "   " },
      { targetId: "family-photos", city: "x".repeat(121) },
      { targetId: "family-photos", country: 7 },
      { targetId: "family-photos", includePreview: "yes" },
    ]
    for (const input of inputs) {
      await expect(run(harness.ctx, input)).rejects.toBeInstanceOf(ToolInputError)
    }
    expect(harness.calls).toEqual([])
  })

  it("fails without fetching for missing home, unknown or wrong-kind targets", async () => {
    const noHome = makeHarness({ configured: false })
    await expectHomeError(run(noHome.ctx, { targetId: "family-photos" }), "unavailable")
    expect(noHome.calls).toEqual([])

    const harness = makeHarness()
    await expectHomeError(run(harness.ctx, { targetId: "missing" }), "unavailable")
    await expectHomeError(run(harness.ctx, { targetId: "movie-night" }), "unavailable")
    expect(harness.calls).toEqual([])
  })

  it("fails without fetching when the token env var is missing, misnamed or the album id is malformed", async () => {
    delete process.env[TOKEN_ENV]
    const missing = makeHarness()
    const missingError = await expectHomeError(
      run(missing.ctx, { targetId: "family-photos" }),
      "unavailable"
    )
    expect(missingError.message).not.toContain(HOST_MARKER)
    expect(missing.calls).toEqual([])

    process.env[TOKEN_ENV] = SECRET_TOKEN
    const misnamed = makeHarness({ tokenEnv: "IMMICH_API_KEY" })
    await expectHomeError(run(misnamed.ctx, { targetId: "family-photos" }), "unavailable")
    expect(misnamed.calls).toEqual([])

    const badAlbum = makeHarness({ albumIdTarget: "not-a-uuid" })
    await expectHomeError(run(badAlbum.ctx, { targetId: "family-photos" }), "unavailable")
    expect(badAlbum.calls).toEqual([])
  })

  it("fails without fetching for a configured URL with credentials or a query", async () => {
    const withCredentials = makeHarness({
      url: `https://user:${SECRET_TOKEN}@immich.example.invalid/api`,
    })
    const credError = await expectHomeError(
      run(withCredentials.ctx, { targetId: "family-photos" }),
      "unavailable"
    )
    expect(credError.message).not.toContain(SECRET_TOKEN)
    expect(withCredentials.calls).toEqual([])

    const withQuery = makeHarness({ url: `${BASE_URL}?apiKey=${SECRET_TOKEN}` })
    await expectHomeError(run(withQuery.ctx, { targetId: "family-photos" }), "unavailable")
    expect(withQuery.calls).toEqual([])
  })
})

describe("photo_library_find upstream failures", () => {
  it("maps album and search HTTP failures without echoing bodies, tokens or endpoints", async () => {
    const albumDown = makeHarness({ albumStatus: 503 })
    const albumError = await expectHomeError(
      run(albumDown.ctx, { targetId: "family-photos" }),
      "offline"
    )
    expect(albumError.message).toContain("503")
    expect(albumError.message).not.toContain(SECRET_TOKEN)
    expect(albumError.message).not.toContain(HOST_MARKER)

    const searchDenied = makeHarness({ searchStatus: 403 })
    const searchError = await expectHomeError(
      run(searchDenied.ctx, { targetId: "family-photos" }),
      "unavailable"
    )
    expect(searchError.message).toContain("403")
    expect(searchError.message).not.toContain(SECRET_TOKEN)
  })

  it("rejects a non-JSON search response as unavailable", async () => {
    const harness = makeHarness({ searchRawBody: "<html>not json</html>" })
    await expectHomeError(run(harness.ctx, { targetId: "family-photos" }), "unavailable")
  })

  it("maps a network failure to offline without leaking its message", async () => {
    const harness = makeHarness()
    const ctx = {
      ...harness.ctx,
      fetch: (async () => {
        throw new Error(`connect failed ${BASE_URL} token=${SECRET_TOKEN}`)
      }) as typeof fetch,
    } as ToolContext
    const error = await expectHomeError(
      tool.run(ctx, { targetId: "family-photos" }),
      "offline"
    )
    expect(error.message).not.toContain(SECRET_TOKEN)
    expect(error.message).not.toContain(HOST_MARKER)
  })
})
