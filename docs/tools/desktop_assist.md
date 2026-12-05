# `desktop_assist`

Inspect one owner-configured window on the gateway machine's desktop, send
that exact window allowlisted navigation keys or short typed text, or capture
a PNG screenshot of only that window. This is a **write** tool: keyboard
input changes whatever is showing in that window, so ask the user before
sending keys or text they did not ask for.

## Scope: Linux X11 only

`desktop_assist` works only when **all** of the following hold:

- the gateway runs on **Linux**;
- the gateway process runs **inside its local desktop session** — the same
  user session that owns the window, with a usable `DISPLAY` (for example
  `:0`) in its environment;
- that session is an **X11 session** (`XDG_SESSION_TYPE=x11`), and `xdotool`
  is installed on the gateway host (the `screenshot` action additionally
  needs ImageMagick's `import` program).

It does **not** support:

- **Wayland** — native Wayland windows cannot be inspected or driven this
  way, and current xdotool releases refuse Wayland/XWayland themselves. The
  tool refuses Wayland sessions (`XDG_SESSION_TYPE=wayland` or a set
  `WAYLAND_DISPLAY`) even if an XWayland `DISPLAY` happens to be present;
- **native macOS or Windows** — there is no macOS/Windows path at all;
- headless, SSH-forwarded-without-a-local-session, or otherwise remote
  displays — with no local `DISPLAY` the call fails as unavailable instead
  of guessing at a desktop.

`inspect` reports the window title and geometry only, never window
contents. The separate `screenshot` action captures the configured window's
pixels only — never the whole desktop (see [Screenshot](#screenshot)).

## Configuration

A desktop target is configured by the owner (see `src/home/contract.ts`):

```json
{
  "id": "main-window",
  "name": "Main window",
  "room": "Office",
  "kind": "desktop",
  "windowId": "0x03e00007"
}
```

`windowId` is the hexadecimal X11 window id (for example as shown by
`xdotool search --name <title>` in the desktop session). It is owner-set
routing configuration, exactly like an entity id behind another target: the
caller chooses only the logical target `id` and can never supply a window
id, a pid, coordinates, or a keysym themselves. Find the id again whenever
the window is recreated — see [stale window ids](#stale-window-ids).

## Inputs

| Field      | Required | Description                                                                 |
| ---------- | -------- | --------------------------------------------------------------------------- |
| `targetId` | yes      | Logical id of a granted desktop target. Not an X11 window id.               |
| `action`   | yes      | `inspect`, `press_key`, `type_text`, or `screenshot`.                        |
| `key`      | only for `press_key` | One allowlisted navigation key (table below).                    |
| `text`     | only for `type_text` | 1–200 characters, no control characters or newlines.          |

No other arguments are accepted: unknown fields (a caller-supplied
`windowId`, coordinates, a `command`, a `focus` flag, …) fail the call
before anything runs. `key` with `inspect`/`type_text`, and `text` with
`inspect`/`press_key`, are likewise rejected.

### Allowlisted keys

`press_key` accepts exactly these navigation keys, mapped internally to
fixed xdotool keysyms:

| `key`        | xdotool keysym   | Typical use                |
| ------------ | ---------------- | -------------------------- |
| `tab`        | `Tab`            | move to next field/item    |
| `shift_tab`  | `ISO_Left_Tab`   | move to previous field/item |
| `escape`     | `Escape`         | dismiss/cancel             |
| `up`         | `Up`             | move selection up          |
| `down`       | `Down`           | move selection down        |
| `left`       | `Left`           | move selection left        |
| `right`      | `Right`          | move selection right       |
| `page_up`    | `Page_Up`        | scroll up a page           |
| `page_down`  | `Page_Down`      | scroll down a page         |
| `home`       | `Home`           | start of list/field        |
| `end`        | `End`            | end of list/field          |
| `space`      | `space`          | activate/scroll            |

Deliberately excluded: Enter/Return (could submit a form or run a terminal
command), BackSpace/Delete (could delete text), function keys, every
modifier combination (no `Ctrl+C`, no `Alt+Tab`), printable shortcut keys,
key repeats, and raw keysyms. One call presses one key, once.

### `type_text` rules

- At most 200 characters; longer text is rejected, never truncated.
- No control characters and no newlines/carriage returns (the tool cannot
  press Enter, so typed text cannot by itself submit a form or run a
  command line — a following `press_key` cannot press Enter either).
- Blank text is rejected.
- The text is passed to xdotool as a single argument **after a `--`
  separator**: `xdotool type --window <id> -- <text>`. xdotool parses its
  options with `getopt_long_only`, for which `--` reliably ends option
  parsing, so text beginning with `--` (for example `--file …` or
  `--window …`) is typed literally into the window instead of being read
  as xdotool options. There is no shell anywhere in the invocation.
- Typed text is never echoed back in the result (only its character
  length) and never appears in error messages.

### `screenshot` rules

- The capture is the single fixed command
  `import -silent -window <configured window id> png:-` (ImageMagick),
  run without a shell through the bounded binary exec helper, with a
  10-second timeout and a capture cap one byte above the shared 160 KiB
  image limit. PNG bytes arrive on stdout; they are never routed through
  the UTF-8 text exec.
- **Only that window, ever.** There is no `-window root`, `-screen`,
  crop, resize, coordinate, or interactive click/region option anywhere
  in the invocation, and none can be supplied by the caller. If the
  configured window cannot be confirmed mapped with a usable size, no
  capture is attempted — there is no whole-desktop fallback.
- The window is confirmed mapped/viewable preflight (the same checks as
  keyboard input). ImageMagick warns that capturing an unmapped or
  obscured window yields blank or overlapping contents, so unmapped
  windows are refused; note that if another window overlaps part of the
  configured window at capture time, the overlapping pixels are what
  `import` captures.
- A PNG larger than 160 KiB fails as `too_large` and is not returned;
  large or photographic windows may therefore be unusable as screenshots.
  No resizing/second capture is attempted.
- After capture the window identity is re-checked (pid + process start
  time). If the process behind the id changed during capture, the image
  is **discarded** and the call fails, rather than returning a screenshot
  that may show a different window. A post-check that merely cannot be
  completed (window closed right after capture) still returns the image
  with `postCheck: "unavailable"` and `identityConsistent: null`.

## Behavior

- **Per-window only, never a fallback.** Keyboard input is sent with
  `xdotool key --window <configured id>` / `xdotool type --window <id> -- …`
  to the exact configured window, and screenshots are captured with
  `import -window <configured id>` for that window only. The tool never
  focuses or activates a window, never uses the mouse or screen
  coordinates, never targets the currently focused window, and never uses
  another window (or the whole desktop) when the configured one cannot be
  confirmed. No arbitrary command, xdotool subcommand, keysym, repeat
  count, or delay can be supplied.
- **Preflight confirmation.** Before any write, the tool inspects the
  configured window and confirms:
  - `xdotool getwindowname <id>` answers (the id still exists);
  - `xdotool getwindowgeometry --shell <id>` answers with a `WINDOW=` value
    equal to the configured id and a non-zero width/height;
  - the window is currently *viewable/mapped* (`xdotool search
    --onlyvisible`, by owning pid when the application publishes one);
  - the owning process identity (pid from `_NET_WM_PID` plus the
    `/proc/<pid>/stat` start time when readable) is captured for
    comparison after dispatch.
  If confirmation fails, nothing is sent.
- **Exactly one dispatch.** A write makes one `key` or `type` invocation.
  Failures are never retried automatically, because a retry could press the
  key or type the text twice.
- **Post-check.** After dispatch the tool inspects the same window again
  and reports whether the owning process identity stayed consistent. A
  title or geometry change after input is normal (navigation changes
  both) and is simply reported, not treated as an identity change.

### Stale window ids

X11 window ids can be reused after a window closes. The shared target
contract currently pins only `windowId` — there is no owner-configured
expected title or pid to compare against — so the tool can confirm that
*an* id exists, is viewable, and keeps the same owning process across the
call, but it cannot prove that an id reused *before* the first call still
names the window the owner originally configured. When a window is closed
and recreated, re-check and update its `windowId` in the owner
configuration. Even with that care, a window can close between the
preflight check and dispatch (an unavoidable race for userspace X11
clients); the post-check detects a process change during the call and
reports it via `identityConsistent: false`.

## Results

### `inspect`

```json
{
  "status": "inspected",
  "targetId": "main-window",
  "action": "inspect",
  "window": {
    "title": "Settings",
    "geometry": { "x": 10, "y": 20, "width": 800, "height": 600, "screen": 0 },
    "mapped": true,
    "ownerProcessKnown": true
  }
}
```

- `title` — the window title as one bounded line (at most 200 characters,
  control characters removed), or `null` when the window has no title.
- `geometry` — position and size in pixels plus screen number.
- `mapped` — whether the window is currently viewable (`IsViewable`):
  `true`/`false` when xdotool could confirm it, `null` when it could not.
  An existing but unmapped/minimized window is reported, not an error.
- `ownerProcessKnown` — whether the application publishes an owning pid.
  The pid itself, the window id, and any process details are never
  returned.

### `press_key` / `type_text`

```json
{
  "status": "submitted",
  "submitted": true,
  "performedConfirmed": false,
  "targetId": "main-window",
  "action": "press_key",
  "key": "down",
  "identityConsistent": true,
  "postCheck": "inspected",
  "window": { "title": "Settings", "geometry": { "x": 10, "y": 20, "width": 800, "height": 600, "screen": 0 }, "mapped": true, "ownerProcessKnown": true }
}
```

**Submitted is not performed.** `submitted: true` means only that xdotool
exited successfully after submitting synthetic key events to that window.
With `--window`, xdotool sends events via `XSendEvent`, and many
applications ignore synthetic (`send_event`) input entirely — so
`performedConfirmed` is always `false`: the tool never claims the keypress
or text actually took effect in the application. There is no way to
confirm the effect from title/geometry alone, and the tool does not invent
one.

Other fields:

- `key` (for `press_key`) or `textLength` (for `type_text`, character
  count only — the text is never echoed);
- `identityConsistent` — `true` when the owning pid/start time before and
  after dispatch match, `false` when the process behind the id changed
  during the call, `null` when it could not be verified (no pid published,
  start time unreadable, or the post-check failed);
- `postCheck` — `"inspected"` when the window was re-inspected after
  dispatch, `"unavailable"` when it could not be (the input was still
  submitted; check the window yourself);
- `window` — the post-dispatch inspect snapshot, or `null`.

A failed dispatch is an error, not a `submitted` result. Note the honest
double-negative cases: a non-zero xdotool exit "may have been partially
entered" (for `type_text`, some characters may have landed), and a timeout
"may have been submitted" — check the window before retrying either way.

### `screenshot`

```json
{
  "status": "captured",
  "targetId": "main-window",
  "action": "screenshot",
  "image": { "mimeType": "image/png", "data": "<base64, at most 160 KiB decoded>", "capturedAt": 1796505600000 },
  "identityConsistent": true,
  "postCheck": "inspected",
  "window": { "title": "Settings", "geometry": { "x": 10, "y": 20, "width": 800, "height": 600, "screen": 0 }, "mapped": true, "ownerProcessKnown": true }
}
```

`image` is the same bounded PNG/JPEG shape other image tools return
(here always PNG ≤ 160 KiB decoded). `capturedAt` is the gateway clock at
capture. `identityConsistent` and `postCheck` mean the same as for
keyboard actions; an identity change during capture discards the image
(see above) instead of returning it.

## Errors

| Code         | Meaning |
| ------------ | ------- |
| `invalid`    | Malformed input: missing `targetId`/`action`, unknown action, missing/out-of-allowlist `key`, missing/blank/overlong/control-containing `text`, a field supplied for the wrong action, any extra argument, or a configured `windowId` that is not a hexadecimal X11 id. Nothing is executed. |
| `unsupported` | Not a Linux X11 desktop: non-Linux host (including native macOS/Windows), or a Wayland session. Nothing is executed. |
| `unavailable` | No home context/target granted, no usable `DISPLAY` (no local desktop session), `xdotool` not installed on the gateway, the configured window does not exist / answers for a different id / is not currently mapped with a usable size (nothing submitted or captured), xdotool did not confirm submission (input may have been partially entered), ImageMagick `import` not installed or capture failed, capture output was not a PNG, or the window identity changed during capture (image discarded). |
| `too_large`   | The window's PNG screenshot exceeds the 160 KiB image limit. Nothing is returned and no resized/whole-desktop fallback is attempted. |
| `timeout`     | Inspecting timed out (nothing confirmed), dispatch timed out (input may have been submitted), or capturing timed out (no image returned). Check the window before retrying. |

Errors never echo the configured window id, the typed text, underlying
xdotool stderr (which can contain local paths), or process details.

## Examples

Inspect the configured window:

```json
{ "targetId": "main-window", "action": "inspect" }
```

Move the selection down in that exact window:

```json
{ "targetId": "main-window", "action": "press_key", "key": "down" }
```

Type a short query into that exact window (no Enter is pressed):

```json
{ "targetId": "main-window", "action": "type_text", "text": "search terms" }
```

Capture only that exact window as a PNG (never the whole desktop):

```json
{ "targetId": "main-window", "action": "screenshot" }
```
