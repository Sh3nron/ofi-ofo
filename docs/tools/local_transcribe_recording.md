# `local_transcribe_recording`

Transcribes one **60-second window** of one recording the user has already
selected in their workspace, entirely with binaries on the gateway host. By
default the window is the first 60 seconds; pass `startSeconds` to transcribe
later windows of a long interview in chunks (for example `0`, `60`, `120`, …).
The result is always marked partial: at most that one window is transcribed,
and a recording may continue before and/or after it.

- **Effect:** `read` (with `publishArtifact: true` the caller explicitly asks
  for one transcript file to be published to the workspace)
- **Scope:** `workspace` targets only (see `HOME_TOOLS` in
  `src/home/contract.ts`)
- **No network:** nothing is downloaded and no cloud transcription service
  is contacted. Audio is decoded and transcribed locally.

## Setup (administrator)

Two local binaries and one local model file are required. The gateway never
installs or downloads any of them.

### 1. Install `ffmpeg`

Debian/Ubuntu:

```sh
sudo apt install ffmpeg
```

macOS:

```sh
brew install ffmpeg
```

### 2. Install whisper.cpp (`whisper-cli`)

Build [whisper.cpp](https://github.com/ggml-org/whisper.cpp) from source (or
install a package that provides it) so the `whisper-cli` binary is on the
gateway host's `PATH`, for example by building the upstream project and
installing its binary:

```sh
git clone https://github.com/ggml-org/whisper.cpp
cd whisper.cpp
cmake -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build --config Release
sudo install -m 0755 build/bin/whisper-cli /usr/local/bin/whisper-cli
```

### 3. Place a model file locally and point the gateway at it

Download a ggml model by hand (for example `ggml-base.bin` from the
whisper.cpp models) onto the gateway host, then set the environment
variable **`OFIOFO_WHISPER_MODEL`** to its path in the gateway's own
environment — for a systemd service, `Environment=OFIOFO_WHISPER_MODEL=/srv/models/ggml-base.bin`;
for a direct source run, in the environment file you pass to
`node --env-file=...`. Restart the gateway after changing it.

Callers cannot choose the model: the variable is administrator
configuration, never a tool input, and its value is never returned in tool
results. Smaller models (`ggml-tiny.bin`, `ggml-base.bin`) transcribe the
60-second segment fastest; larger models are more accurate but may hit the
time budget on slow hardware.

### 4. Configure the workspace target and grant

Add a `workspace` target in the home config and grant this tool on it, as
with the other workspace tools. The user selects a recording in that
workspace (for example with `local_pick_file`, which yields an artifact id
to pass as the `artifact:<UUID>` selector); `local_transcribe_recording`
then opens that one selected file through the scoped workspace
(`ctx.home.workspace.open(targetId, file, maxBytes)`).

If `OFIOFO_WHISPER_MODEL` is unset, `ffmpeg` is missing, `whisper-cli` is
missing, or the configured model cannot be loaded, the tool returns
`status: "unavailable"` with an explanatory warning and no fabricated
transcript, instead of failing opaquely.

## Input

| Field             | Type    | Required | Meaning |
| ----------------- | ------- | -------- | ------- |
| `targetId`        | string  | yes      | Gateway id of a `workspace` target the caller is allowed to use. |
| `file`            | string  | yes      | Selector for the one recording to transcribe, as selected in the workspace: either an `artifact:<UUID>` selector (for example `artifact:123e4567-e89b-42d3-a456-426614174000`), passed to the scoped workspace untouched, or a relative file name under the workspace. Absolute paths, `\`, `..` steps and malformed artifact selectors are rejected before the workspace is asked. |
| `startSeconds`    | number  | no       | Start of the 60-second window to transcribe, in seconds into the recording (default `0`, maximum seven days; fractions are rounded to milliseconds). Returned segment timestamps are offset onto the original timeline. |
| `publishArtifact` | boolean | no       | When `true`, publish the full transcript text as a `<name>.transcript.txt` workspace artifact on success (default `false`). |

There are no other inputs. In particular, callers cannot pass a file-system
path, a URL, a command, extra `ffmpeg`/`whisper-cli` arguments, a model
path, or a language: any unknown field is rejected, and an unknown,
ungranted or non-workspace `targetId` fails before anything is opened.

## How it runs

1. The recording is opened through the scoped workspace with a hard size
   bound (see below).
2. Its leading bytes must carry a **recognised recording signature** —
   WAV/AIFF, FLAC, Ogg, MP3 (ID3 or frame sync), ADTS AAC, MP4/MOV-family
   (ftyp box), Matroska/WebM, ASF, RealMedia, AMR, AU, CAF, AVI, MPEG-PS or
   MPEG-TS. Anything else is rejected (`unsupported`) before ffmpeg runs.
   Playlists and manifests (m3u/m3u8, DASH MPD, ffconcat scripts, …) are
   instructions to fetch or reference other files, not recordings, and have
   no signature here. Extensions are never trusted.
3. Its bytes are written to a fixed-name file inside a fresh private
   temporary directory (`mkdtemp` under the OS temp dir, mode `0700`),
   which is removed on every outcome. No caller-supplied name ever becomes
   a filesystem path. A seekable file (rather than a pipe) is used so
   containers with their index at the end, such as some `.m4a`/`.mp4`
   recordings, decode correctly.
4. Local `ffmpeg` normalizes only the requested 60-second window to the
   mono 16 kHz 16-bit WAV whisper.cpp expects, with a fixed argument list.
   Input protocols are restricted to `file,pipe` and the demuxer to the
   single format matching the recognised signature, so the input cannot
   make ffmpeg fetch a network URL or follow references to other files
   (the private input sits alone in its temporary directory besides):

   ```text
   ffmpeg -protocol_whitelist file,pipe -format_whitelist <demuxer> -nostdin -v error -threads 1 -i <private-input> [-ss <startSeconds>] -t 60 -vn -ac 1 -ar 16000 -c:a pcm_s16le -f wav -y <private-wav>
   ```

   `-ss` is output seeking (present only when `startSeconds > 0`), which is
   sample-accurate; ffmpeg decodes and discards up to the window start,
   still inside its time budget.

5. Local `whisper-cli` transcribes that WAV using the model named by
   `OFIOFO_WHISPER_MODEL`, writing segment JSON to a private generated
   path, again with a fixed argument list:

   ```text
   whisper-cli -m <OFIOFO_WHISPER_MODEL> -f <private-wav> -oj -of <private-prefix> -np
   ```

   Both commands run through the gateway's no-shell `exec` with bounded
   output capture; neither receives shell metacharacters, URLs or
   caller-controlled arguments.
6. The bounded whisper JSON is parsed into timestamped segments (from the
   millisecond `offsets`, falling back to the `timestamps` strings),
   offset by `startSeconds` onto the recording's original timeline.
   Segments with invalid timing or empty text are skipped and reported,
   never given invented timestamps. When `publishArtifact` is set, the
   full transcript text is published first; the inline `transcript` and
   `segments` are then fitted to the serialized size budget below by
   measuring the actual JSON encoding.

## Result

```json
{
  "targetId": "desk",
  "file": "meeting.m4a",
  "status": "ok",
  "partial": true,
  "complete": false,
  "startSeconds": 120,
  "endSeconds": 180,
  "segmentSeconds": 60,
  "transcript": "Hello world. Second segment.",
  "segments": [
    { "startSeconds": 120, "endSeconds": 121.2, "text": "Hello world." },
    { "startSeconds": 121.5, "endSeconds": 123.25, "text": "Second segment." }
  ],
  "warnings": [
    "Only the 60-second window from 120 to 180 seconds into the recording was transcribed; audio before and after that window was not transcribed, so this transcript is partial."
  ],
  "artifact": null
}
```

- `status` is `"ok"` when whisper-cli produced a transcription, or
  `"unavailable"` when ffmpeg, `whisper-cli` or the configured model is
  unavailable (see setup above). An unavailable result has empty
  `transcript`/`segments` and explains what an administrator must install
  or set; it never contains a fabricated transcript.
- `partial` is always `true` and `complete` always `false`: only the
  requested 60-second window is transcribed, and the tool does not claim
  anything about audio outside it. The first warning always states the
  exact window that was (or would have been) transcribed.
- `startSeconds`/`endSeconds` echo the requested window on the recording's
  timeline (`endSeconds` is `startSeconds + 60` and may lie beyond the end
  of the recording, whose duration the tool does not know). To transcribe a
  whole interview, call repeatedly with `startSeconds` stepping by 60 and
  concatenate the windows yourself; each call is partial on its own.
- `segmentSeconds` is the 60-second window length.
- `transcript` is the inline segment texts joined with single spaces.
  `segments[].startSeconds`/`endSeconds` are on the original timeline
  (whisper's timestamps plus `startSeconds`).
- The serialized result is always **under 256 KiB**: the gateway rejects
  larger results outright, and JSON escaping can expand some characters
  six-fold with the transcript repeating every segment's text, so inline
  segments are dropped or shortened until the measured encoding fits. When
  that happens `warnings` says so, and the fuller text is preserved in the
  published artifact (next bullet) rather than lost.
- `warnings` explains the partial scope and any dropped segments,
  truncation, missing speech or publication failure. Warnings are generic:
  they never contain local paths, the model path, or raw subprocess stderr.
- `artifact` is the published transcript file
  (`{ artifactId, name, size }`) carrying the **full** transcript text when
  `publishArtifact: true` was passed and publication succeeded, otherwise
  `null`. A publication failure does not discard the inline transcript; it
  is reported in `warnings`.

## Bounds

Every dimension of the call is capped so the cumulative wall time stays
under the gateway's 120-second tool limit:

| Bound                          | Value |
| ------------------------------ | ----- |
| Overall deadline               | 110 seconds from call start, with 5 seconds reserved for reading output and publishing; `ffmpeg` gets at most 30 of those seconds and `whisper-cli` gets whatever remains |
| Recording opened               | complete file must fit in 64 MiB (the workspace read is asked for one byte past the limit so an oversized file is rejected whole, never transcribed from a silently cut prefix) |
| Normalized WAV                 | at most 4 MiB (60 s of 16 kHz mono 16-bit audio is about 1.9 MiB) |
| Subprocess stdout/stderr       | 64 KiB captured per command |
| Whisper JSON                   | at most 512 KiB |
| Segments parsed                | at most 120, each at most 16,384 characters |
| Window start (`startSeconds`)  | 0 to 604,800 seconds (seven days) |
| Serialized inline result       | strictly under 256 KiB, measured on the actual JSON encoding (segments dropped/shortened to fit; fuller text goes to the artifact) |

## Failures

- Missing/ungranted/non-workspace `targetId`, missing workspace access, or
  a recording the workspace cannot open: the call fails; workspace errors
  are propagated by code but generic messages are replaced so local paths
  never leak.
- Oversized or empty recording: fails (`too_large` / `invalid`) before any
  subprocess runs.
- Unrecognised signature — including playlists, manifests and concat
  scripts that reference other files or URLs: fails (`unsupported`) before
  ffmpeg runs; nothing is fetched and no other local file is referenced.
- Missing `ffmpeg`, missing `whisper-cli`, unset `OFIOFO_WHISPER_MODEL`,
  or a model `whisper-cli` cannot load: a structured
  `status: "unavailable"` result (see above) — no transcript is invented.
- Undecodable recording, other `ffmpeg`/`whisper-cli` failures, or
  unreadable whisper output: the call fails (`unavailable`) with a generic
  message; subprocess stderr is used only as a signal and never returned.
- Timeout: if the cumulative deadline is exhausted before or during a
  subprocess, the call fails (`timeout`) rather than returning a partial
  transcript dressed up as complete.

## Limitations

- Only one 60-second window is transcribed per call, always. Use
  `startSeconds` stepping by 60 for later windows. Coverage honesty is per
  call: a window past the end of the recording simply finds no speech, and
  the tool cannot tell (and does not claim) whether the recording continues
  beyond a window. Late windows also cost ffmpeg decode-and-discard time
  from the start of the file, bounded by the same time budget.
- Only containers/codecs with a recognised recording signature are
  accepted; raw headerless audio and unusual formats are rejected even
  though ffmpeg could decode some of them.
- Speech-recognition accuracy depends on the administrator's model size,
  the language (whisper auto-detects it), and recording quality. Music,
  noise and overlapping speakers degrade results; there is no speaker
  diarization.
- The complete recording must fit the 64 MiB bound even though only its
  first minute is used, because the scoped workspace hands over whole
  files.
- Transcripts are returned to the caller and, only when requested,
  published to the workspace as a `.txt` file. Treat them as sensitive
  recording content, like the recording itself.
