# `home_list_devices`

List the home devices and scenes a caller may use, from the gateway's
configured device directory. Use this first to discover the stable public
`id` to pass to the other home tools.

## Scope

- **Read-only directory listing.** The tool reads only the configured target
  directory already scoped to the caller for this tool. It does not scan the
  network, probe devices, call Home Assistant, capture a screen or snapshot,
  or contact anything on the LAN.
- **Permission-scoped.** Only targets the gateway placed in this caller's
  context for `home_list_devices` can appear. A device that is configured
  but not granted to this caller for this tool is invisible here, and
  listing never widens a grant.
- **Configured, not live.** Listing reports no state and does not check
  reachability: a listed device is configured and permitted, not
  necessarily online.
- **Public data only.** Each entry exposes exactly `id`, `name`, `room`,
  `kind` and `capabilities`. Internal Home Assistant entity ids, Android
  device ids or serials, media player/display/audio entities, speaker
  players and text-to-speech entities, printer URLs, NAS paths, source
  lists, credentials, hosts and other links are never returned.

## Inputs

Both inputs are optional. Together they narrow the listing; omit both to
list everything the caller may use.

| Input | Type | Meaning |
| --- | --- | --- |
| `room` | string, optional | Configured room **display name**, for example `"Living Room"`. Surrounding whitespace is trimmed and the match is **case-insensitive and exact** — `"kitchen"` matches the room `Kitchen`, but `"Kit"` and `"Kitchen North"` do not. It is not a room slug or id. At most 100 characters, using display-name characters only (no path separators, colons or control characters). |
| `kind` | string, optional | Device kind, one of `entity`, `scene`, `android`, `camera`, `media`, `speaker`, `printer`, `nas`, `workspace`, `browser`, `desktop`, `remote_desktop`, `photos`, `repo`. |

Anything else is rejected as invalid input, as is a missing home
configuration (the tool reports `unavailable` when home tools are not
configured).

## Output

```json
{
  "devices": [
    {
      "id": "kitchen_light",
      "name": "Kitchen Light",
      "room": "Kitchen",
      "kind": "entity",
      "capabilities": ["get_state", "events"]
    },
    {
      "id": "tv_living",
      "name": "Living Room TV",
      "room": "Living Room",
      "kind": "media",
      "capabilities": ["play", "pause", "set_volume"]
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `id` | Stable public target id configured in the gateway. Pass it to the other home tools. It does not change when the target is renamed. |
| `name` | Configured display name. Renaming a target changes this, never its `id`. |
| `room` | Configured room display name. The `room` filter matches this value. |
| `kind` | Target kind: `entity`, `scene`, `android`, `camera`, `media`, `speaker`, `printer`, `nas`, `workspace`, `browser`, `desktop`, `remote_desktop`, `photos` or `repo`. |
| `capabilities` | Public capability labels for the kind (below). For `media`, these are the target's configured supported actions. |

Entries are returned in a deterministic order — by `room`, then `name`
(both case-insensitive), then `id`, then `kind` — so repeated calls over
the same directory return the same sequence regardless of configuration
order.

### Capabilities vocabulary

| Kind | Capabilities |
| --- | --- |
| `entity` | `get_state`, plus `events` when the target has event history enabled |
| `scene` | `run` |
| `android` | `screenshot` |
| `camera` | `snapshot` |
| `media` | The target's configured actions, for example `play`, `pause`, `set_volume`, `mute`, `unmute`, `power_on`, `power_off`, `select_source` |
| `speaker` | `announce` |
| `printer` | `submit_job` |
| `nas` | `find_document` |
| `workspace` | `pick_file`, `read_artifact`, `document_process`, `transcribe_recording`, `query_table`, `video_clip`, `archive_inspect`, `compare_documents`, `video_contact_sheet`, `search_mail_archive`, `redact_document`, `ebook_lookup`; plus `restore_file` and `verify_copy` when the target has a `root`, and `import_photos` when it has a `photoDeviceId` |
| `browser` | `read_shared_tab`, `control` |
| `desktop` | `inspect`, `press_key`, `type_text`, `screenshot` |
| `remote_desktop` | `snapshot`, `read_controls`, `move`, `click`, `key`, `type` |
| `photos` | `find_photos` |
| `repo` | `repo_review` |

Capabilities describe what the other home tools can do with the public
`id`; they reveal nothing about how the target is reached internally.

## Examples

List everything the caller may use:

```json
{}
```

List one room by its configured display name (any letter case):

```json
{ "room": "living room" }
```

List one kind everywhere:

```json
{ "kind": "camera" }
```

Combine both filters:

```json
{ "room": "Kitchen", "kind": "media" }
```

A filter that matches nothing returns an empty list, not an error:

```json
{ "devices": [] }
```

## Errors

- `unavailable` — home tools are not configured for this gateway.
- `invalid` — `room` is not a safe display name (for example it contains
  `/`, `\`, `:`, or a control character, or is over 100 characters), or
  `kind` is not one of the kinds listed above.
