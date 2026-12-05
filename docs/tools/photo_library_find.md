# `photo_library_find`

Find assets in the one Immich album configured for a `photos` home target,
with bounded date/place filters and an optional thumbnail-size preview of
the first verified match. It is a read-only tool (`effect: "read"`),
scoped to a single configured target: the caller supplies only the gateway
`targetId`, never an Immich URL, album id, asset id or token.

Each call performs, in order:

1. `GET /albums/{configuredAlbumId}?withoutAssets=true` — verify the
   configured album (id equality is checked) without ever reading an
   album object with its assets embedded.
2. `POST /search/metadata` — one first-page search confined server-side
   to that album by `albumIds: [configuredAlbumId]`, asking for at most
   `limit` items. No further pages are requested.
3. `GET /albums?assetId={id}` per candidate — independent revalidation
   that the asset really is in the configured album. A search response
   is never treated as proof of membership on its own.
4. Optionally, `GET /assets/{firstVerifiedId}/thumbnail?size=thumbnail`
   for the preview. Originals are never requested.

## Setup

A `photos` target in the home config looks like:

```json
{
  "id": "family-photos",
  "name": "Family Photos",
  "room": "Media",
  "kind": "photos",
  "url": "http://192.168.1.10:2283/api",
  "tokenEnv": "OFIOFO_COMPANION_IMMICH",
  "albumId": "11111111-2222-4333-8444-555555555555"
}
```

- `url` may be the instance origin (`http://host:2283`) or the API base
  (`http://host:2283/api`); an origin-only value gets `/api` appended.
  Credentials, query strings and fragments in the configured URL are
  rejected. The configured URL never appears in results or errors.
- `tokenEnv` must name an `OFIOFO_COMPANION_*` environment variable
  holding an Immich API key. The key is sent only in the `x-api-key`
  header — never as a query parameter, which servers and proxies log —
  and is never returned by this tool.
- `albumId` must be a UUID. The API key needs the matching Immich
  permissions: `album.read` (album verification and membership checks),
  `asset.read` (metadata search) and `asset.view` (thumbnail preview).

## Inputs

| Field           | Type    | Required | Description                                                                 |
| --------------- | ------- | -------- | --------------------------------------------------------------------------- |
| `targetId`      | string  | yes      | Gateway id of a configured `photos` target, e.g. `family-photos`.           |
| `limit`         | number  | no       | Maximum matches from the first page: integer, default 10, maximum 50.       |
| `takenAfter`    | string  | no       | ISO date-time; only assets with `fileCreatedAt` at or after it match. Date-only values are read as midnight UTC. |
| `takenBefore`   | string  | no       | ISO date-time; only assets with `fileCreatedAt` at or before it match.      |
| `city`          | string  | no       | Exact EXIF city name, as stored by Immich (upstream comparison is case-sensitive). |
| `state`         | string  | no       | Exact EXIF state/province name, same semantics as `city`.                   |
| `country`       | string  | no       | Exact EXIF country name, same semantics as `city`.                          |
| `includePreview`| boolean | no       | Also return a thumbnail-size preview of the first verified match. Default `false`. |

With no filters the call is an explicitly limited album preview: it
returns the newest `limit` assets of the configured album (search order
is descending by taken date), nothing more. `takenAfter` must not be
after `takenBefore`. Any other field — including `url`, `albumId`,
`assetId`, `token`, `apiKey`, `original` or `size` — is rejected before
any upstream request is made.

## Result

```json
{
  "targetId": "family-photos",
  "album": { "id": "11111111-2222-4333-8444-555555555555", "name": "Family Album", "assetCount": 42 },
  "filters": { "limit": 5, "city": "Springfield" },
  "matches": [
    {
      "id": "aaaaaaaa-1111-4111-8111-111111111111",
      "type": "IMAGE",
      "takenAt": "2024-06-15T10:30:00.000Z",
      "originalFileName": "birthday.jpg",
      "mimeType": "image/jpeg",
      "width": 4000,
      "height": 3000,
      "place": { "city": "Springfield", "state": "Illinois", "country": "USA" }
    }
  ],
  "count": 1,
  "complete": true,
  "incomplete": false,
  "truncated": false,
  "warnings": [],
  "preview": null
}
```

- `album` is the verified configured album (name and asset count are
  taken from the verification response when well-formed).
- `matches[]` is an allowlist projection of each verified asset: id,
  type (`IMAGE`/`VIDEO`/`AUDIO`/`OTHER`), taken date
  (`fileCreatedAt`, falling back to `localDateTime`), bare file name
  (directory components stripped), MIME type, dimensions, and EXIF
  city/state/country. Server filesystem paths (`originalPath`),
  coordinates, checksums, owner details and every other upstream field
  are dropped.
- `filters` echoes the effective bounded filters actually sent upstream
  (dates normalised to ISO UTC).
- `preview`, when `includePreview` was set and a match verified, is
  `{ assetId, image: { mimeType, data, capturedAt } }` in the shared
  home-image shape: PNG or JPEG base64, at most 160 KiB, with
  `capturedAt` being the gateway retrieval time. Otherwise it is `null`.
  One maximal thumbnail is about 218 KiB once base64-encoded, so the
  tool measures the exact serialized result against a 224 KiB internal
  budget (32 KiB below the gateway's 256 KiB result limit): if
  thumbnail plus metadata would exceed it, just the thumbnail is
  dropped — all verified matches are kept — with an explicit warning
  and `incomplete: true`. Metadata alone cannot reach the budget on
  its own (50 matches of already-capped fields, worst-case escaped,
  are roughly 100 KiB), but as a safety net trailing matches would be
  dropped with a warning before the tool would ever return an
  oversized result.

## Completeness: `complete`, `incomplete`, `truncated`, `warnings`

Treat `incomplete: true` as "these are the verified matches found within
the bounds", never as proof that nothing else exists.

- `truncated` is true when results may be missing: Immich reported a
  next page, more items came back than `limit`, a candidate was excluded
  because album membership could not be verified, or a malformed item
  was skipped.
- `complete` is additionally false when a requested preview could not be
  retrieved within the size limit, or was dropped because including it
  would exceed the serialized-result budget (the metadata matches are
  still returned, with `preview: null` and an explicit warning). If
  matches ever had to be dropped to fit the result budget, that is
  flagged with a warning and `truncated: true` as well.
- `warnings` explains each case above in generic terms. Warnings never
  contain upstream error bodies, endpoints, paths or credentials.

## Verified Immich API surface (versions)

Verified against the official Immich server source and API docs for the
v2 line (checked at `v2.3.1`) and the v3 line (checked at `v3.3.5` and
current `main`):

| Endpoint | Used for | Version notes |
| --- | --- | --- |
| `GET /albums/{id}?withoutAssets=true` | Album verification (`album.read`) | In v2, `AlbumInfoDto.withoutAssets` makes the response carry `assets: []` instead of every asset, so this call stays small. In v3 the `assets` property was removed from `AlbumResponseDto` entirely (see the official v3 migration notes, which point album readers at metadata search instead); the parameter is then simply ignored. |
| `POST /search/metadata` | Album-confined candidate search (`asset.read`) | Uses the flat `MetadataSearchDto` shape: `albumIds`, `page`, `size`, `order: "desc"`, `withExif: true`, `withDeleted: false`, `takenAfter`/`takenBefore` (compared against `fileCreatedAt`) and `city`/`state`/`country` (compared against EXIF fields). This shape is stable in v2 and still served by the v3 legacy search branch; the server applies `albumIds` through its album-membership join and requires album-read access. From v3.2.0 the flat fields are deprecated in favour of a structured `filter` tree with cursor pagination; because the two shapes are mutually exclusive upstream and the legacy branch remains supported in v3.x, this tool deliberately uses the flat shape and must be revisited before upstream removes it (tracked upstream as a v4 removal). |
| `GET /albums?assetId={id}` | Per-asset membership revalidation (`album.read`) | `GetAlbumsDto.assetId` ("only returns albums that contain the asset") exists in v2 and current v3 sources and considers shared albums. This is what stops a search response — including one from a server too old to honour `albumIds`, which would otherwise return global results — from leaking other albums' assets: unverified candidates are excluded and the result is marked incomplete. |
| `GET /assets/{id}/thumbnail?size=thumbnail` | Optional preview (`asset.view`) | `AssetMediaSize` permits `thumbnail`, `preview` and `fullsize`; the server's thumbnail service rejects `original` here, and `fullsize` can redirect to the original file for web-supported images. This tool therefore requests `thumbnail` only, with redirects never followed, and never calls `/assets/{id}/original`. |

Auth is the `x-api-key` header for API keys, per the official Immich
API docs and server auth code. Requests use `redirect: "error"`.
Timeouts: 6 seconds for album verification, search and the thumbnail;
membership checks get at most 3 seconds each inside a 20-second
wall-clock deadline for the whole revalidation phase (concurrency 4,
search order preserved, no new check starts after the deadline, and
unchecked candidates are excluded). Even if every upstream request
hung until its timeout, a call is bounded by roughly
6s + 6s + 20s + 6s = 38 seconds — comfortably below the gateway's
120-second tool timeout — while typical immediate failures
(connection refused, HTTP 5xx) finish the phase in well under a second.

## Bounds

| Bound | Value |
| --- | --- |
| Matches requested/returned (`limit`) | default 10, maximum 50, first page only (`page: 1`, `size: limit`) |
| Album verification response | 512 KiB read cap |
| Search response | 512 KiB read cap |
| Membership response per asset | 256 KiB read cap, at most 100 albums considered |
| Preview image | thumbnail size only, 160 KiB raw cap, PNG/JPEG sniffed |
| Serialized result | at most 224 KiB measured (gateway limit 256 KiB); thumbnail dropped first with a warning if it would not fit |
| Per-request timeout | 6 seconds (album, search, thumbnail); 3 seconds per membership check |
| Revalidation phase | 20-second wall-clock deadline, concurrency 4; worst-case total ≈38 seconds |
| Dates | normalised ISO date-times; `takenAfter` ≤ `takenBefore` |
| Place filters | 1–120 characters, exact upstream match |

## Failures

- Missing/ungranted/non-`photos` target, malformed configured URL,
  non-`OFIOFO_COMPANION_*` token variable, missing token or malformed
  configured album id: generic `unavailable` error before any request.
- Album verification returning a different album id than configured:
  `unavailable`, and no search is performed.
- HTTP errors from Immich: only the numeric status is reported
  (5xx → `offline`, other statuses → `unavailable`); error bodies are
  never read or echoed. Timeouts map to `timeout`, other transport
  failures to `offline`.
- Oversized or non-JSON upstream responses fail the call (`too_large` /
  `unavailable`) rather than being truncated into seeming-valid data.
  The one deliberate exception is the optional preview: an oversized,
  unavailable, or result-budget-exceeding preview omits just the image,
  keeps the verified matches, and marks the result incomplete with a
  warning.

## Security properties

- **Configured album only.** The album id, instance URL and token
  variable come from the locally configured target resolved through the
  home contract. Callers cannot supply or override any of them; unknown
  arguments are rejected before fetching.
- **Membership is proven, not assumed.** Candidates are requested with
  the server-side `albumIds` filter *and* revalidated one by one via
  `GET /albums?assetId=...` before inclusion or preview. Anything that
  does not verify as a member of the configured album is excluded.
- **No originals.** Previews use `size=thumbnail` only; the original
  endpoint and the `fullsize`/`preview` sizes are never requested, and
  redirects are never followed.
- **No secret or endpoint leakage.** Results and errors contain no API
  key, no configured or caller-supplied URL, no upstream error body, no
  server filesystem path (file names are reduced to a bare name) and no
  coordinates.
- **Bounded everything.** Result count, page, response bytes for every
  endpoint, preview bytes, filter lengths, the exact serialized result
  size (thumbnail dropped first, then trailing matches, never silently),
  per-request time and the total revalidation phase are all capped
  above, and partial outcomes are reported through
  `complete`/`incomplete`/`truncated` instead of being hidden.

## Example call

```json
{
  "targetId": "family-photos",
  "takenAfter": "2024-01-01",
  "takenBefore": "2024-12-31",
  "city": "Springfield",
  "limit": 5,
  "includePreview": true
}
```

## Limitations

- Place filters are exact, case-sensitive EXIF matches as stored by
  Immich; assets without EXIF place data cannot match them. There is no
  free-text, person, tag or smart search in this tool.
- Only the first page is ever requested, so with no filters you see the
  newest `limit` assets; use the date/place filters to slice deeper
  into the album. There is no offset/cursor input.
- Locked (hidden) assets are not surfaced: `visibility` is left unset,
  so the server default (timeline / not-locked for API keys) applies.
- The preview is a thumbnail, not a full-size image: for some assets it
  may be small, WebP-encoded (unsupported here, reported as a missing
  preview), above the 160 KiB cap, or dropped (with a warning) because
  including a maximal thumbnail alongside a full page of worst-case
  metadata would exceed the gateway's 256 KiB result limit.
- The membership revalidation makes one extra request per candidate
  (bounded concurrency 4, 20-second phase deadline). On servers whose
  `GET /albums?assetId=` behaves differently, or if checks run past
  the deadline, results degrade to "excluded + incomplete" rather than
  leaking non-album assets or running anywhere near the gateway's
  120-second tool timeout.
