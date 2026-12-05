# `home_announce`

Announce a short spoken message on the speakers configured for one granted
speaker target, using Home Assistant text-to-speech. This is a **write**
tool: it makes real speakers talk, so ask the user before announcing
something they did not ask for.

## Inputs

| Field      | Required | Description                                                                              |
| ---------- | -------- | ---------------------------------------------------------------------------------------- |
| `targetId` | yes      | Logical id of a granted speaker target. Not a Home Assistant entity id.                  |
| `text`     | yes      | Announcement text, 1–300 Unicode code points after trimming. Longer text is rejected.     |

No other inputs are accepted — unknown fields are rejected at runtime, as
with the other write tools. In particular, callers cannot supply a media
player entity id, a speaker group, a TTS entity, a service, a volume, or a
language, and any such extra field fails the call before Home Assistant is
touched.

## Configuration

A speaker target is configured by the owner (see `src/home/contract.ts`):

```json
{
  "id": "downstairs",
  "name": "Downstairs speakers",
  "room": "Hallway",
  "kind": "speaker",
  "players": ["media_player.kitchen", "media_player.hallway"],
  "ttsEntity": "tts.google_translate"
}
```

`players` is the fixed list of media player entity ids to announce on, and
`ttsEntity` is the fixed Home Assistant TTS entity to speak through. The
caller only ever sees and chooses the logical `id`. The shared home config
caps a speaker target at 8 players; the tool enforces the same bound.

## Behavior

- For each configured player, the tool calls exactly one Home Assistant
  service — the fixed `tts.speak` — with:

  ```json
  {
    "entity_id": "<ttsEntity>",
    "media_player_entity_id": "<player>",
    "message": "<text>"
  }
  ```

  No other Home Assistant service or entity read is performed.
- `targetId` must be a speaker target granted to the caller for this tool.
  An ungranted target, a non-speaker target, or a raw entity id passed as
  `targetId` is rejected without any Home Assistant call.
- Text over 300 Unicode code points is rejected outright — never truncated
  — so what is spoken can never silently differ in meaning from what the
  caller asked for.
- Fanout is bounded: duplicate players in the configuration are attempted
  once, at most 8 players are attempted, at most 4 announcements run
  concurrently, and each player is attempted exactly once — there are no
  retries, so a failed speaker is never handed the announcement twice.

## Result

A successful or partially successful call returns one status per configured
player, in configured order, keyed by index instead of entity id so the
owner's entity ids are not surfaced:

```json
{
  "targetId": "downstairs",
  "accepted": 2,
  "failed": 1,
  "players": [
    { "index": 0, "status": "accepted" },
    { "index": 1, "status": "failed", "error": "That speaker did not accept the announcement." },
    { "index": 2, "status": "accepted" }
  ]
}
```

`accepted` means only that the TTS upstream accepted the `tts.speak`
request for that speaker. It is **not** proof that the speaker physically
played the announcement aloud — the speaker may be off, muted, or the
playback may fail after Home Assistant accepted the call. The announcement
text itself is never echoed in the result.

If no player accepts — every configured speaker failed, players beyond
the fanout bound were the only ones left, or the target has no usable
players/TTS entity — the call throws a single generic error,
`No speaker accepted the announcement.`

## Errors and privacy

Per-speaker failures are reported as the generic message
`That speaker did not accept the announcement.`; the underlying Home
Assistant error is discarded. Neither thrown errors nor per-speaker errors
contain the announcement text, any entity id, or underlying device error
text, so nothing about the spoken message can reach the caller or the
audit log through a failure.
