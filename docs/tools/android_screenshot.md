# android_screenshot

Capture a single still screenshot from a configured Android device.

- **Effect:** read
- **Scope:** Android targets granted to the caller for this tool

## Input

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `targetId` | string | yes | Id of the configured Android target to capture from. |

The input schema accepts no other fields. There is no option for a device
serial, an ADB command or arguments, a shell command, a capture size, or a
capture interval: the configured device behind the scoped target is resolved
by the gateway and passed internally to its bounded Android capture
transport.

A `targetId` that is missing, not a string, unknown, outside the caller's
scope for this tool, or that belongs to a target of another kind is rejected
without attempting a capture.

## Output

The tool returns exactly this envelope:

```json
{
  "targetId": "android-living-room",
  "image": {
    "mimeType": "image/png",
    "data": "<base64-encoded image bytes>",
    "capturedAt": 1700000000000
  }
}
```

| Field | Description |
| --- | --- |
| `targetId` | The resolved Android target id from the input. |
| `image.mimeType` | `image/png` or `image/jpeg`, detected from the returned bytes. |
| `image.data` | Base64-encoded image bytes, without a `data:` URL prefix. |
| `image.capturedAt` | Capture timestamp in epoch milliseconds, taken after the capture completes. |

The example above uses placeholder values only.

## Limitations

- **160 KiB maximum.** Images larger than 160 KiB (160 × 1024 = 163,840
  bytes) are rejected as `too_large`. The tool does not resize, recompress,
  crop, or retry a larger image at a smaller size.
- **PNG or JPEG only.** Captures that are neither PNG nor JPEG are rejected
  as `unavailable`.
- **One still image per call.** There is no continuous capture, video,
  streaming, screen recording, or polling mode, and no interval or frame
  count option.
- **No arbitrary ADB access.** The tool accepts no ADB binary, command,
  arguments, shell, serial override, or input events. It only asks the
  gateway's capture transport to capture the configured device for the
  scoped target.
- **Capture can fail.** For example, an offline device or a locked/off
  screen can make the underlying capture fail; that failure is returned as
  an error and no image envelope is produced.
- **Treat the image as private.** A screenshot contains whatever was on the
  device's screen at capture time. Handle the returned image as sensitive
  device data and do not copy it into documentation or logs.

## Errors

| Code | Meaning |
| --- | --- |
| `invalid` | `targetId` is missing or is not a non-empty string. |
| `unavailable` | The home tool is not configured, the target is not available in the caller's scope, or the capture was not a PNG or JPEG. |
| `too_large` | The captured image is above the 160 KiB limit. |
| transport codes | A capture failure reported by the gateway's Android capture transport, such as `offline` or `timeout`, is propagated unchanged. |

## Example

Request:

```json
{ "targetId": "android-living-room" }
```

Successful response: the `{ targetId, image }` envelope shown above, with a
real base64 payload in place of the placeholder.
