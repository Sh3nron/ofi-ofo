# `camera_snapshot`

Take one still snapshot from a configured camera and return it as a
base64-encoded PNG or JPEG.

- **Effect:** `read`
- **Scope:** `camera` targets only (see `HOME_TOOLS` in
  `src/home/contract.ts`)

## Input

| Field      | Type   | Required | Meaning |
| ---------- | ------ | -------- | ------- |
| `targetId` | string | yes      | Gateway id of a camera target the caller is allowed to use, for example `front-door`. Use `home_list_devices` to discover ids. |

There are no other inputs. In particular, callers cannot pass a Home
Assistant entity id, a snapshot URL or a stream address: the gateway
resolves `targetId` to the camera entity configured for that target and
asks the shared Home Assistant adapter for one still frame. Anything
other than `targetId` is rejected, and an unknown, ungranted or
non-camera target fails without contacting Home Assistant.

## Result

```json
{
  "targetId": "front-door",
  "image": {
    "mimeType": "image/png",
    "data": "<base64-encoded image>",
    "capturedAt": 1700000000000
  }
}
```

- `targetId` echoes the configured camera target that was snapshotted.
- `image.mimeType` is sniffed from the returned bytes and is either
  `image/png` or `image/jpeg`.
- `image.data` is the base64-encoded PNG or JPEG bytes.
- `image.capturedAt` is the time, in milliseconds since the epoch, at
  which the gateway **retrieved** the image — `ctx.now()` after the
  Home Assistant snapshot call returns. It is not a guaranteed sensor
  capture time: the gateway cannot know when the camera sensor exposed
  the frame, only when it received the bytes.

The shared Home Assistant adapter request disables caching, so a
snapshot call is intended to fetch the current frame rather than a
cached `entity_picture`. This tool makes exactly one adapter call per
invocation and does not retry.

## Limits and failures

Images must be PNG or JPEG and at most 160 KiB
(`HOME_IMAGE_MAX_BYTES`). There is no healthy-looking placeholder:

- a non-PNG/JPEG or empty response fails (`unavailable`);
- an oversized response fails (`too_large`) and is never truncated
  into a seemingly valid image;
- an adapter or Home Assistant failure propagates as an error and no
  image is returned;
- a missing, ungranted or non-camera `targetId` fails before any
  camera is contacted.

## Not a stream

`camera_snapshot` is a one-shot still. It does not open a video or
streaming connection, does not accept a stream URL, and does not start
or stop recording on the camera.
