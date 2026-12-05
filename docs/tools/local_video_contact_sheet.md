# `local_video_contact_sheet`

Sample a workspace video into a JPEG grid and publish the sheet as a new
artifact in the same workspace. Rendering runs on the gateway with FFmpeg.

**Effect:** `write` (publishes a workspace artifact).

## Inputs

| Field | Required | Description |
| --- | --- | --- |
| `targetId` | Yes | A configured `workspace` target granted for this tool. |
| `file` | Yes | A workspace-relative video path or shared artifact reference. URLs, absolute paths, and parent-directory traversal are rejected. |
| `frameCount` | No | Maximum number of sampled frames (integer `1`–`12`, default `6`). |

```json
{
  "targetId": "media-workspace",
  "file": "footage/holiday.mp4",
  "frameCount": 6
}
```

## Sampling and result

The tool selects the first playable video stream, excluding attached cover
images. When `ffprobe` reports a duration, the tool samples the first frame
available in each evenly spaced time bucket. It prefers the video stream's
duration and falls back to the container's reported duration when the stream
has none. If duration is unavailable, it samples one-second buckets starting
at the first decoded frame and reports `durationSeconds: null`.

The result includes the workspace `artifactId` and `artifact` descriptor,
the detected `sourceContainer`, `durationSeconds`, and a `sheet` object
with `mimeType`, `width`, `height`, `rows`, `columns`, `frameCount`, and
`timestampsSeconds`. Timestamp entries correspond to filled tiles in
row-major order and come from the rendered frames' presentation times,
relative to the first decoded video frame. An unavailable frame timestamp
is `null`. The grid can contain blank cells if fewer frames are available
than requested. Timestamps are in the result, not overlaid on the JPEG.

Use `local_read_artifact` with the same workspace target and returned
`artifactId` to retrieve the JPEG with a separate `local_read_artifact`
grant. If the JPEG is at most 160 KiB, MCP includes it as native image
content with only MIME type and capture time in `preview` metadata. REST
returns the preview as a base64 image envelope when present.

## Runtime and limits

- Requires `ffmpeg` on the gateway `PATH` with the selected input demuxer
  and decoder, standard video filters, the MJPEG encoder, and the `image2`
  muxer. `ffprobe` is optional.
- Workspace inputs are capped at 16 MiB. The tool identifies the input
  container from the bytes, ignores the filename extension, and forces the
  matching allowlisted demuxer in both commands. Accepts MP4, MOV, M4V,
  3GP, MKV, WebM, AVI, MPEG-TS, MPEG, FLV, ASF/WMV, and Ogg with video.
  Playlists and concat manifests are not accepted.
- Both commands allow only `file` and `pipe` protocols, and external
  QuickTime track references are disabled. The video is staged as `input.bin`
  in a fresh private temp directory and removed with the generated sheet
  when the call ends.
- Tiles are at most 320 × 180 pixels, with at most three columns and four
  rows. The JPEG is capped at 2 MiB, and FFmpeg's input decoder is capped
  at 9 million pixels per frame. Probe and render deadlines are 5 and
  45 seconds, respectively.
- The tool publishes only after rendering and validating the JPEG. An
  unsupported container, undecodable source, timeout, or oversize result
  does not publish an artifact.
