# `local_video_clip`

Cut a clip of at most 30 seconds from a video held in a configured workspace
target, entirely on the gateway host, and publish the clip back to the same
workspace target as a new MP4 artifact.

The call result contains only that artifact's identifier (plus the clip's
measured size/duration). It never contains video bytes, base64, or a data
URL: fetch the published artifact from the workspace by its `artifactId`.

**Effect:** `write` (a new artifact is published to the workspace target).

## Runtime requirements

`local_video_clip` needs the following on the **gateway host**; nothing is
downloaded or installed by the tool, and no clip or source file is ever
uploaded to the internet.

- **ffmpeg on `PATH`** (invoked as `ffmpeg` through the gateway's normal
  no-shell `ctx.exec` transport). The build must provide:
  - the `libx264` video encoder and the `aac` audio encoder;
  - the `mp4` muxer;
  - the `file` and `pipe` input/output protocols (the only protocols the
    tool allows).

  Check a candidate host with:

  ```shell
  ffmpeg -hide_banner -encoders | grep -E 'libx264|aac'
  ffmpeg -hide_banner -muxers | grep mp4
  ```

  Without ffmpeg, or without `libx264`, the tool fails with `unavailable`
  and says so; it does not silently fall back to another encoder.

`ffprobe` is **not** required: container detection and output validation
 are done from the file bytes in-process.

- **A writable private temp directory.** The source bytes are staged under
  `os.tmpdir()` in a fresh directory created with `mkdtemp`
  (`ofi-local-video-clip-…`, mode `0700`); the staged input is written mode
  `0600` and the directory is removed after the call, on success and on
  failure alike. The temp area needs room for the source (at most 128 MiB)
  plus the encoded clip.

- **A configured workspace target with workspace access wired up.** Only
  targets of kind `workspace` granted for `local_video_clip` can be used
  (`HOME_TOOLS` in `src/home/contract.ts`), and the gateway's home context
  must provide `ctx.home.workspace` with `open(targetId, file, maxBytes)`
  and `publish(targetId, name, bytes)`. The tool reads and writes **only**
  through those two scoped methods; it never opens a caller-named path on
  the gateway filesystem itself. Example target:

  ```json
  {
    "id": "media-workspace",
    "name": "Media workspace",
    "room": "Office",
    "kind": "workspace",
    "root": "/srv/media"
  }
  ```

- **CPU/time budget.** Clipping re-encodes at most 30 seconds of video.
  ffmpeg is given a 60 second deadline (`LOCAL_VIDEO_FFMPEG_TIMEOUT_MS`),
  comfortably inside the gateway's 120 second tool timeout
  (`TOOL_TIMEOUT_MS` in `src/tools/execute.ts`), so a slow encode surfaces
  as this tool's `timeout` error instead of a gateway timeout.

## Inputs

| Field | Required | Description |
| --- | --- | --- |
| `targetId` | yes | Id of an allowlisted `workspace` target granted for this tool. |
| `file` | yes | Workspace-relative path or shared artifact reference for the source video, as accepted by the scoped workspace `open`. Must not be a URL, absolute path, Windows drive/backslash path, or contain `..` traversal. The container is detected from the bytes, not from this name. |
| `startSeconds` | no | Clip start offset in seconds; default `0`, at least `0`, at most `86400`. Rounded to milliseconds. |
| `durationSeconds` | yes | Clip duration in seconds; greater than `0` and at most `30`. |

No other arguments are accepted. URLs, absolute paths, ffmpeg flags,
filters, codecs, output paths and commands are rejected before any file is
opened, so the caller cannot steer ffmpeg beyond the fixed command below.

## Behaviour

For each call, in order:

1. Validate the arguments and resolve `targetId` to a workspace target the
   caller may use.
2. Read the source through the scoped workspace only:
   `workspace.open(targetId, file, 134217728)` (128 MiB).
3. Reject an empty source, then sniff the **actual container** from the
   first bytes. Recognised: MP4, MOV, M4V and 3GP (ISO BMFF `ftyp` brands),
   MOV-family files starting with `moov`/`mdat`/`free`/…, MKV and WebM
   (EBML `DocType`), AVI (`RIFF…AVI`), MPEG-TS (repeated `0x47` sync),
   MPEG programme stream, FLV, ASF/WMV (GUID header) and Ogg. A text file
   named `movie.mkv` is rejected here; an MKV named `movie.mp4` is accepted
   as MKV.
4. Stage the bytes at a generated path (`input.bin`, mode `0600`) inside a
   fresh private temp directory. The caller's file name never reaches
   ffmpeg.
5. Run exactly one fixed ffmpeg command (no shell), conceptually:

   ```text
   ffmpeg -hide_banner -nostdin -loglevel error -y \
     -protocol_whitelist file,pipe -max_pixels 34000000 \
     -ss <startSeconds> -i <generated input> \
     -t <durationSeconds> \
     -map 0:v:0 -map 0:a:0? -dn \
     -c:v libx264 -preset veryfast -crf 23 -maxrate 3M -bufsize 6M \
     -pix_fmt yuv420p -c:a aac -b:a 128k \
     -map_metadata -1 -movflags +faststart \
     -f mp4 <generated output>
   ```

   `-protocol_whitelist file,pipe` is set before `-i`: even if a source
   container internally references other streams/playlists, ffmpeg may only
   open local files or pipes, never `http(s):`, `ftp:`, `rtmp:` etc. Only
   the first video stream and (optionally) the first audio stream are kept;
   subtitles, data streams and container metadata are dropped. Output is
   re-encoded H.264/AAC MP4 rather than stream-copied, so the cut is
   frame-accurate at the requested start.
6. `stat` the generated output **before reading it back**: if it is over
   16 MiB the call fails with `too_large` naming the actual byte size, and
   nothing is published. The encoding caps (≈3 Mbit/s video + 128 kbit/s
   audio for ≤30 s) normally keep clips well under the limit, but the file
   check is authoritative.
7. Verify the output is a real MP4 carrying media (`ftyp` plus a non-empty
   `mdat`). ffmpeg exits `0` with an empty MP4 when the requested range
   produces no frames (e.g. `startSeconds` at/past the source end); that is
   reported as `invalid` instead of publishing an empty clip.
8. Publish through the scoped workspace only —
   `workspace.publish(targetId, <generatedName>, bytes)` — where the name
   is `<sanitised-source-stem>-clip-<start>-<duration>s-<random>.mp4`
   (never a path). The temp directory is then removed.

If the requested range extends past the end of the source, ffmpeg produces
a shorter clip containing the frames that do exist; the result's
`clip.durationSeconds` is the actual media duration read from the MP4
`mvhd` box, with the requested bound kept as
`clip.requestedDurationSeconds`.

## Result

```json
{
  "targetId": "media-workspace",
  "status": "published",
  "published": true,
  "artifactId": "art-123",
  "artifact": { "artifactId": "art-123", "name": "holiday-clip-1p250-2p500s-a1b2c3d4.mp4", "size": 123456 },
  "sourceContainer": "mkv",
  "sourceBytes": 9876543,
  "clip": {
    "startSeconds": 1.25,
    "durationSeconds": 2.5,
    "requestedDurationSeconds": 2.5,
    "container": "mp4",
    "bytes": 123456
  }
}
```

`artifactId`/`artifact` are the identifier returned by the workspace
`publish`. There are deliberately no byte fields: the gateway result limit
is never spent on a giant embedded video.

## Errors

Errors are home tool errors; ffmpeg diagnostics and temp paths are never
surfaced in messages.

| Code | Meaning |
| --- | --- |
| `invalid` | Bad arguments (unknown keys, URL/absolute/traversal `file`, missing fields); `durationSeconds` not in (0, 30] or `startSeconds` out of range; empty source; ffmpeg could not decode the source (corrupt/truncated, or codec this ffmpeg cannot decode); or the range produced no video frames. Nothing is published. |
| `unsupported` | The source bytes are not a recognised video container (extensions are ignored). Nothing is published. |
| `too_large` | Source over 128 MiB, clipped output over 16 MiB (actual size named), or the workspace itself rejects the size. Oversized output is never published. |
| `timeout` | ffmpeg did not finish within 60 seconds. Nothing is published. |
| `unavailable` | No workspace target/access or exec transport configured; source not available from the workspace; ffmpeg missing, lacks `libx264`, or failed generically (exit code named); private temp staging failed; or publishing failed / returned no artifact id. |

The tool makes exactly one ffmpeg attempt and never retries internally.
