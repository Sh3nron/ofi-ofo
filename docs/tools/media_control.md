# `media_control`

Control one configured media target (for example a living-room TV, app and
speaker grouped as a single target) through Home Assistant. This is a write
tool: it changes real devices.

Use `home_list_devices` to discover media target ids and
`home_get_room_state` for detailed status. `media_control` itself only sends
an action and reports a small confirmation snapshot.

## Inputs

| Field | Required | Description |
| --- | --- | --- |
| `targetId` | yes | Configured media target id (not an entity id). |
| `action` | yes | One of `play`, `pause`, `set_volume`, `mute`, `unmute`, `power_on`, `power_off`, `select_source`. |
| `volume` | only for `set_volume` | Integer from 0 to 100. Converted to Home Assistant's 0–1 `volume_level` fraction (`40` → `0.4`). |
| `source` | only for `select_source` | A source exactly as allowlisted for that target in its configured `sources` (for example `HDMI 1`). |

No other arguments are accepted. In particular there is no arbitrary
`data` object, no caller-supplied entity id and no caller-supplied service:
the payload sent to Home Assistant is built only from the schema above.

## Fixed endpoint routing

Each media target may configure up to three Home Assistant `media_player`
endpoints. An action goes **only** to the endpoint for its role:

| Actions | Endpoint role | Home Assistant service | Payload beyond `entity_id` |
| --- | --- | --- | --- |
| `play`, `pause` | `playback` | `media_player.media_play`, `media_player.media_pause` | — |
| `set_volume` | `audio` | `media_player.volume_set` | `volume_level` (0–1 fraction) |
| `mute`, `unmute` | `audio` | `media_player.volume_mute` | `is_volume_muted` (`true` / `false`) |
| `power_on`, `power_off` | `display` | `media_player.turn_on`, `media_player.turn_off` | — |
| `select_source` | `display` | `media_player.select_source` | `source` |

There is **no fallback**. If the endpoint for an action's role is not
configured on the target, the call fails as unsupported and nothing is sent
to a different endpoint — even if another endpoint on the same target could
technically perform a similar action. Acting on the wrong device is worse
than reporting that the right one is not configured.

Two further capability gates apply locally, before anything is sent:

- the action must be in the target's configured `actions` list;
- for `select_source`, the source must be in the target's configured
  `sources` allowlist. A target with no configured sources cannot select a
  source at all.

## Response

A successful Home Assistant service call returns `status: "accepted"`:

```json
{
  "status": "accepted",
  "targetId": "living-room",
  "action": "set_volume",
  "role": "audio",
  "confirmationStatus": "confirmed",
  "confirmation": {
    "state": "idle",
    "volumeLevel": 0.4,
    "isVolumeMuted": false
  }
}
```

The public response identifies the target only by its stable `targetId` and
`role`. It deliberately does not expose internal Home Assistant entity ids
or raw service names (the routing table above is the internal mapping, not
part of the response), and service-call errors do not echo them either.

After the service call is accepted, the tool re-reads the **routed endpoint's**
state and returns a bounded confirmation snapshot from it:

- `state` — the endpoint's state string (truncated to 100 characters);
- `volumeLevel` — `volume_level` when it is a number between 0 and 1;
- `isVolumeMuted` — `is_volume_muted` when it is a boolean;
- `source` — `source` when it is a string (truncated to 100 characters);
  this is what confirms an HDMI or app source selection.

Confirmation is deliberately just a snapshot of what the routed endpoint
reported; it is not proof that a transition finished, and no expected state
is asserted. Individual attribute values of the wrong type or out of range
are omitted from the snapshot; legitimate falsy values (`volumeLevel: 0`,
`isVolumeMuted: false`) are kept.

Two cases are distinguished:

- `confirmationStatus: "confirmed"` with a `confirmation` object — the
  endpoint's state was read back as a well-formed object with a usable state.
- `confirmationStatus: "unavailable"` with `confirmation: null` — the
  service call was accepted, but reading the endpoint back failed or was
  rejected as a falsey/malformed confirmation: a falsy or non-object read,
  an array, a missing/falsy/non-string/blank state, Home Assistant's
  `unavailable`/`unknown` sentinel states, or attributes that are missing or
  not a plain object. The action may still have taken effect.

### What confirmation never contains

No programme or film titles, artists, content ids, pictures or source lists
are returned. An app or HDMI input usually cannot identify what is playing
anyway, so claiming a title from such an endpoint would be inventing it.
Use `home_get_room_state` for status reporting.

## Errors

| Error code | Meaning |
| --- | --- |
| `invalid` | Malformed input: missing `targetId`/`action`, unknown action, missing/out-of-range/non-integer `volume`, missing `source`, `volume` or `source` supplied for the wrong action, or any extra argument. Nothing is sent to Home Assistant. |
| `unsupported` | The target does not allow this action, has no endpoint configured for the action's role (no fallback is attempted), or the requested source is not allowlisted for the target. Nothing is sent. |
| `unavailable` | No home context is configured, the target is not available to the caller (unknown id, a target of a different kind, or not granted), or Home Assistant did not accept the service call. A rejected service call is surfaced as an error, not as `accepted`. |

## Examples

Play on the living-room target's playback (app) endpoint:

```json
{ "targetId": "living-room", "action": "play" }
```

Set the living-room audio endpoint to 40%:

```json
{ "targetId": "living-room", "action": "set_volume", "volume": 40 }
```

Switch the living-room display to HDMI 1 (only if `HDMI 1` is in that
target's allowlisted sources):

```json
{ "targetId": "living-room", "action": "select_source", "source": "HDMI 1" }
```
