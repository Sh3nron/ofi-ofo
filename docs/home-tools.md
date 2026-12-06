# Home tools

OFI OFO gives a remote assistant named access to equipment you choose on your
LAN. The assistant passes IDs such as `living_room_tv`; it does not supply IPs,
entity IDs, filesystem paths, or device credentials to these tools.

## Set up access

1. Pair Home Assistant or an Android phone in **Devices**. For a printer,
   find its IPP queue URL. For a NAS, mount the folder on the gateway first.
2. Create an agent under **Agents**. **Can view** (`viewer`) can read;
   **Can control** (`operator`) can also run writes allowed by the agent.
3. Add each target under **Devices › Add Device**, then open the agent and
   tick it in that agent's **Access** (narrow it to specific tools there if
   needed). Power users can edit the same targets and grants as JSON in
   **Settings › Advanced**; that editor lists active key IDs and paired
   Android and desktop IDs. Use a key's ID, not its bearer token.

The configuration is opt-in. A tool must be enabled, allowed by the key's
ordinary tool scope and role, and granted for the target. An existing key
configured for all tools still needs explicit home grants. The directory tool
has its own grant: seeing an entry does not grant the ability to operate it.
The new grants do not change permissions for legacy tools such as
`homeassistant_call_service` or `http_request`; review those separately when
setting up a new key.

For workspace artifacts and workstation tools, see [Local workstation tools](local-workstation.md).

For example, share the living-room media stack and a hall sensor with one key.
Replace `key_example` and the Home Assistant IDs with local values:

```json
{
  "targets": [
    {
      "id": "living_room_tv",
      "name": "Living-room TV",
      "room": "Living Room",
      "kind": "media",
      "display": "media_player.tv",
      "playback": "media_player.streaming_box",
      "audio": "media_player.soundbar",
      "actions": ["pause", "play", "set_volume", "select_source"],
      "sources": ["HDMI 1"]
    },
    {
      "id": "hall_door",
      "name": "Hall door",
      "room": "Hall",
      "kind": "entity",
      "entityId": "binary_sensor.hall_door",
      "events": true
    }
  ],
  "grants": [
    { "keyId": "key_example", "tool": "home_list_devices", "targets": ["living_room_tv", "hall_door"] },
    { "keyId": "key_example", "tool": "home_get_room_state", "targets": ["living_room_tv", "hall_door"] },
    { "keyId": "key_example", "tool": "home_get_events", "targets": ["hall_door"] },
    { "keyId": "key_example", "tool": "media_control", "targets": ["living_room_tv"] }
  ]
}
```

IDs start with a lowercase letter and use lowercase letters, digits, `_` or `-`.
Keep IDs stable when renaming or moving a device. If you replace a target with
a different device, use a new ID and grant access to that new target explicitly.
The dashboard rejects a save that changes the destination of a shared ID.

## Target types and tool contracts

Each target has `id`, `name`, `room`, and `kind`, followed by the fields below.

| Tool | Target and setup | Adapter or runtime dependency |
| --- | --- | --- |
| [`home_list_devices`](tools/home_list_devices.md) | Any shared target | Gateway directory |
| [`home_get_room_state`](tools/home_get_room_state.md) | `entity`: `entityId`; `media`: any configured `playback`, `display`, or `audio` role | Home Assistant |
| [`home_get_events`](tools/home_get_events.md) | `entity`: `entityId` and `events: true` | Home Assistant WebSocket |
| [`home_run_scene`](tools/home_run_scene.md) | `scene`: `entityId` for a `scene.*` or `script.*` | Home Assistant |
| [`android_screenshot`](tools/android_screenshot.md) | `android`: `deviceId` from Devices | ADB; FFmpeg if the screenshot needs resizing |
| [`android_read_screen`](tools/android_read_screen.md) | `android`: `deviceId` from Devices | ADB and the phone's UIAutomator |
| [`camera_snapshot`](tools/camera_snapshot.md) | `camera`: `entityId` for a `camera.*` | Home Assistant; FFmpeg if the snapshot needs resizing |
| [`media_control`](tools/media_control.md) | `media`: role IDs and `actions`; `sources` allowlists input selection | Home Assistant |
| [`home_announce`](tools/home_announce.md) | `speaker`: `players` array and `ttsEntity` | Home Assistant TTS |
| [`printer_submit_job`](tools/printer_submit_job.md) | `printer`: `url` for an `ipp://` or `ipps://` queue | An IPP printer accepting PDF directly |
| [`nas_find_document`](tools/nas_find_document.md) | `nas`: `root` for a local read-only mount | Linux filesystem; `pdftotext` for text-layer PDFs |

For JPEG/PNG camera imports, grant
[`android_import_photos`](tools/android_import_photos.md) on a workspace
target configured with the paired phone's `photoDeviceId`.

For Docker, mount NAS folders read-only at a dedicated path in the container,
such as `/mnt/manuals`, and make them readable by UID `10001`. That's the path
you enter as `root`. Bare-metal installs need `ffmpeg` and `pdftotext` for
resizing and PDF extraction respectively; the shipped Docker image and
Proxmox installer include them.

## What the assistant can actually confirm

- **Media:** The streamer can report a title only if its integration exposes
  it. A display reporting `HDMI 1` or a streamer reporting an app name is not
  a title. Controls only use the explicitly paired role endpoints.
- **Images:** MCP sends a native PNG/JPEG image plus retrieval metadata.
  REST returns the image as base64. Retrieval time is the gateway's clock,
  not proof that the source camera captured the sensor frame at that time.
- **Writes:** Scene, playback, speech, and print requests can be accepted
  before a physical action occurs. An ambiguous print result should be
  checked at the printer before resubmitting.
- **History:** Events start after you enable collection. An empty range
  during a Home Assistant disconnect does not prove nothing happened.
  Enable events on at most one target per Home Assistant entity. Event
  history is bounded; captured images, spoken text, print jobs, and document
  contents are not copied into that history.

## Integration status

The automated suite uses scoped device fixtures for Home Assistant, ADB,
IPP, and mounted files. Device-specific behavior (camera freshness,
available media services, supported IPP document formats, and wake/sleep
behavior) still needs a check on the actual equipment before relying on it.

For local automation, the signed-in dashboard exposes `GET /api/home`
and `PUT /api/home`. Obtain `revision` from `GET` and send
`{ "revision": "...", "config": { "targets": [], "grants": [] } }` to
`PUT`. A `409` means the configuration changed since it was read. These
endpoints are absent from the tunnel listener.
