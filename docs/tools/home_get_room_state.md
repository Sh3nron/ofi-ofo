# `home_get_room_state`

Read-only snapshot of the devices configured for one room: lights, sensors,
climate, plugs and media setups. It answers "what is happening in this room
right now?" without taking any action.

The tool only ever sees `home.targets` for the current caller — the grants
layer pre-scopes those targets to what the caller may use — so it can only
report rooms and devices the caller was granted. It never returns raw Home
Assistant entity ids; targets are identified by their configured logical
`id`/`name`.

## Input

| Field | Required | Notes |
| --- | --- | --- |
| `room` | yes | Matched **exactly, case-insensitively** against the `room` of granted `entity` and `media` targets. Surrounding whitespace is ignored. At most 100 characters. |

```json
{ "room": "Living Room" }
```

- `"living room"` and `"Living Room"` are the same lookup; the result echoes
  the room name with the casing from configuration.
- A partial name such as `"living"` does **not** match.
- A room with no granted entity/media targets is not an error: the result
  simply has `targets: []`. The tool does not enumerate rooms the caller
  cannot see.
- A missing, blank, non-string or over-long `room` is rejected as invalid
  input before anything is read.
- Targets of other kinds (`scene`, `android`, …) in the same room are
  ignored by this tool.
- If no home context is configured at all, the call fails with an
  `unavailable` error instead of returning an empty room.

## Output

```json
{
  "room": "Living Room",
  "queriedAt": 1767355200000,
  "queriedAtIso": "2026-01-02T12:00:00.000Z",
  "targets": [
    {
      "id": "temperature",
      "name": "temperature",
      "kind": "entity",
      "status": "on",
      "roles": [
        {
          "role": "entity",
          "status": "on",
          "state": "21.5",
          "lastUpdated": "2026-01-02T11:59:30.000Z",
          "ageMs": 30000,
          "freshness": "fresh",
          "attributes": { "unit_of_measurement": "°C", "device_class": "temperature" }
        }
      ]
    },
    {
      "id": "living-room-media",
      "name": "living-room-media",
      "kind": "media",
      "status": "on",
      "roles": [
        {
          "role": "playback",
          "status": "on",
          "state": "playing",
          "lastUpdated": "2026-01-02T11:59:45.000Z",
          "ageMs": 15000,
          "freshness": "fresh",
          "attributes": {
            "media_title": "Example Film",
            "media_duration": 5400,
            "app_name": "StreamerApp",
            "volume_level": 0.8,
            "is_volume_muted": false
          }
        },
        {
          "role": "display",
          "status": "on",
          "state": "on",
          "lastUpdated": "2026-01-02T11:58:00.000Z",
          "ageMs": 120000,
          "freshness": "fresh",
          "attributes": {
            "app_name": "HDMI 1",
            "source": "HDMI 1",
            "volume_level": 0.4,
            "is_volume_muted": false
          }
        }
      ]
    }
  ],
  "truncated": false
}
```

Fields:

- `room` — configured casing when something matched, otherwise the room as
  requested.
- `queriedAt` / `queriedAtIso` — the gateway observation time: when the
  gateway took this snapshot, on the gateway clock. This is the "we asked
  just now" timestamp, as opposed to each role's `lastUpdated`, which is
  when Home Assistant last updated that entity (see Freshness). Every
  `ageMs` is measured against `queriedAt`.
- `targets` — in configuration order, at most 50 (see Boundaries).
- `truncated` — `true` when not everything matched is reported: either
  more than 50 targets matched and only the first 50 (in configuration
  order) are reported, or the output-size budget dropped trailing targets
  (see Boundaries). Individual roles skipped by the upstream read budget
  do not set this flag; they are visible as per-role errors instead.

### Roles

Each target reports one entry per **role**:

- An `entity` target has a single `entity` role.
- A `media` target has up to three roles, always in this order:
  `playback`, `display`, `audio`. Unconfigured roles are omitted, not
  invented. A media target with no roles at all reports `status: "unknown"`,
  `roles: []` and an `unavailable` error on the target — and does not stop
  the rest of the room being reported.

Media attributes belong to the role whose Home Assistant entity reported
them. There is deliberately **no merged "now playing" title on the media
target**:

- A streamer reporting `media_title` puts that title on its `playback` role.
- A TV reporting `source: "HDMI 1"` puts an input label on its `display`
  role. An input/source label is not a title, and the tool never treats it
  as one.
- `app_name` is reported as `app_name`. It is never promoted to a title,
  and when no role reports a `media_title`, no title appears anywhere —
  absence of a title is the correct answer, not a gap to fill in.

If the same Home Assistant entity backs several roles (or an entity target
and a media role), it is read once and each role reports that same snapshot
under its own label.

### Status vocabulary

Per role, `status` is derived from the raw Home Assistant `state` (kept
verbatim, bounded, in `state`):

| Role `status` | Meaning |
| --- | --- |
| `on` | HA reports anything other than `off`/`unknown`/`unavailable` — e.g. `on`, `playing`, `paused`, `heat`, `open`, or a numeric sensor reading. The exact value is in `state`. |
| `off` | HA reports `off`. The device is reachable and reporting that it is off. |
| `offline` | HA reports `unavailable`: Home Assistant currently cannot reach the device. This is **not** the same as `off`. |
| `unknown` | HA reports `unknown` (or an empty state). |
| `error` | The state could not be read at all. The role carries `state: null` and an `error: { code, message }`; `message` is a stable generic string that never embeds entity ids, URLs or provider responses. This includes roles never sent upstream because the snapshot's read budget ran out: those carry code `timeout` with message "Home Assistant state read skipped to keep this room snapshot within its time budget." — the read was skipped deliberately, not attempted and failed. |

Per target, `status` collapses its roles without inventing a power state:

- One role: the target status is that role's status.
- Several roles, all reporting on/off: `on` if any role is `on`, else `off`.
- Some roles reporting and some `error`/`offline`/`unknown`: `partial`.
- No role reporting a power state: `offline` if every role is offline,
  `error` if every role errored, otherwise `unknown`.

A failed or offline role never fails the whole room, or even the whole
target: the remaining roles and targets are reported normally.

### Freshness

Each successful role reports Home Assistant's `lastUpdated` timestamp for
that entity, plus:

- `ageMs` — milliseconds between `queriedAt` and `lastUpdated`, or `null`
  when the timestamp is missing, unparseable, or implausibly in the future
  (more than 60 s ahead of the gateway clock; minor skew is clamped to 0).
- `freshness` — labelled from `ageMs`: `fresh` when ≤ 5 minutes, `stale`
  when older, `unknown` when `ageMs` is `null`.

Read these labels for what they are: **the age of Home Assistant's last
reported update for that entity — not the health of this fetch.** HA's
`last_updated` advances when the entity's state or attributes in HA
change. A light that has been off (or on) for hours has an old
`lastUpdated` because nothing about it has changed in HA — that is expected
and says nothing about whether the gateway could reach HA; the fetch
plainly succeeded at `queriedAt`, the gateway observation time reported at
the top level. So `stale` here means "HA's report for this entity has
stood unchanged for over 5 minutes", never "this data failed to arrive" or
"this device is unhealthy". A timestamp that is present but not trusted
for age purposes is still echoed in `lastUpdated`.

### Attributes whitelist

Only a fixed allowlist of Home Assistant attributes is copied, and only
when the value has the expected runtime type (strings ≤ 300 chars after
trimming, numbers finite, short numeric arrays). Everything else — entity
pictures, URLs, `supported_features`, integration-specific objects and
anything unrecognised — is dropped, so an integration cannot widen the
result by adding attributes.

Kept attributes by theme:

- **Media:** `media_title`, `media_artist`, `media_album_name`,
  `media_duration`, `media_position`, `app_name`, `source`, `volume_level`,
  `is_volume_muted`, `volume_muted`, `shuffle`, `repeat`.
- **Environment/climate:** `unit_of_measurement`, `device_class`,
  `temperature`, `current_temperature`, `humidity`, `current_humidity`,
  `pressure`, `dew_point`, `illuminance`, `battery_level`, `battery`,
  `hvac_mode`, `hvac_action`, `preset_mode`, `fan_mode`, `swing_mode`,
  `target_temp_low`, `target_temp_high`.
- **Lights/covers:** `brightness`, `color_mode`, `rgb_color`, `hs_color`,
  `current_position`, `current_tilt_position`.

For a plain sensor (temperature, humidity, …) the reading itself is the HA
`state` string; `unit_of_measurement` and `device_class` say what it means.

## Boundaries

The gateway abandons a tool call after 120 s and discards everything,
partial results included, so a single room snapshot must never be able to
spend that long upstream. The work per call is bounded three ways:

- **At most 20 distinct upstream reads** (`ha.state` calls) per snapshot,
  at most **4 concurrent**. 50 media targets × 3 roles would otherwise be
  up to 150 reads; at the shared adapter's ~6 s per-request deadline that
  could not finish inside 120 s. The budget is allocated fairly and
  deterministically: primary roles (`entity`/`playback`) for all targets
  first, then `display` roles, then `audio` roles, configuration order
  breaking ties. Each distinct Home Assistant entity counts once against
  the budget however many roles or targets reference it, and is read
  **exactly once** if scheduled.
- **No new read starts after 30 s** of scheduling (measured from
  `queriedAt`). Reads already running are awaited, not abandoned —
  `ha.state` offers no cancellation signal, and the adapter owns each
  request's own deadline — so the snapshot finishes at roughly the 30 s
  scheduling budget plus one adapter deadline (~6 s), and the 20-read cap
  binds at about the same point (~30 s at full concurrency). Either way a
  completed snapshot lands comfortably inside the gateway's 120 s.
- Roles not reached — beyond the 20-read budget, or still queued when the
  30 s scheduling budget expires — are **not silently dropped**. They are
  reported as per-role `timeout` errors ("…skipped to keep this room
  snapshot within its time budget."), so targets beyond the budget still
  appear, with their known configuration and an honest "not read this
  time", and targets straddling the budget report `partial`.

Reporting is likewise bounded so a large room cannot lose its snapshot to
the gateway's 256 KiB result cap:

- At most **50 targets** are reported per call (`truncated` flags the cut
  when more matched).
- The serialized result is held to **224 KiB**. If the full snapshot would
  exceed that, attributes are stripped from the last roles backwards
  (every role keeps its `state` and `status`; only the expendable
  attribute detail goes, earliest targets keep theirs), and only if that
  is still not enough are trailing targets dropped, with `truncated`
  set. Check `truncated` and per-role errors before concluding a device
  is absent.

Per-role failures (including upstream timeouts, reported with code
`timeout`) are captured in the result instead of failing the call. Only a
completely unconfigured home context, or invalid input, fails the call
itself.

## Fixtures vs. hardware

The unit tests (`src/home/room-state.test.ts`) run against a fake
`HomeAssistantAdapter` with fixed fixture states and a fixed clock. They
prove the shaping contract: room matching, role attribution (HDMI source
never becomes a title; the streamer's title stays on `playback`), offline
versus off, partial failures, freshness math, deduplication, the
concurrency cap, the 20-read budget with its fair scheduling order and
30 s start cutoff (via a fake clock), the 224 KiB output budget, and the
attribute whitelist.

They do **not** prove anything about a real installation. In particular:

- Whether a given TV integration exposes `media_title`, only `source`, or
  neither is an integration property — many TVs only ever report an input
  label, in which case "no title" is the truthful result.
- Attribute names/types above follow Home Assistant's `media_player`,
  `climate`, `light`, `cover` and sensor conventions; a device whose
  integration reports differently will simply have those attributes dropped.
- Real `unavailable` behaviour (unplugged device, standby, integration
  outage) and real `lastUpdated` cadence can only be confirmed against the
  configured Home Assistant.

To verify on hardware: configure the same targets against a real HA
instance, call the tool for the room, and compare each role against the
entity's entry in HA's developer-tools **States** view — checking that
`state`, `lastUpdated` and the whitelisted attributes match the role that
reported them, that an unplugged device shows `offline` while a switched-off
one shows `off`, and that no entity ids appear anywhere in the result.
