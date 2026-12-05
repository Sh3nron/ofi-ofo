# android_read_screen

Read the current screen of a configured Android phone as a flattened list of UI nodes from its UIAutomator hierarchy.

- **Effect:** read
- **Scope:** Android targets granted to the caller for this tool

## Input

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `targetId` | string | yes | Id of the configured Android target to read. |

The input schema accepts no other fields. There is no option for a device
serial, an ADB command or arguments, a shell command, an app/package filter,
or a node filter: the paired device behind the scoped target is resolved by
the gateway from its configured devices, and the gateway runs one fixed
UIAutomator dump for that device.

A `targetId` that is missing, not a string, unknown, outside the caller's
scope for this tool, or that belongs to a target of another kind is rejected
without invoking ADB. A scoped target whose configured device record is
missing or has no paired serial is also rejected before any ADB call.

## What happens on the phone

The gateway uses the configured paired serial for the selected target and
performs a fixed sequence of ADB operations with a unique, gateway-chosen
temporary file name under `/data/local/tmp/`:

1. dump the current UIAutomator hierarchy to that temporary file
   (`adb shell uiautomator dump <temp-file>`),
2. read the file back (`adb exec-out cat <temp-file>`) under a byte cap,
3. remove the temporary file (`adb shell rm -f <temp-file>`).

The dump file deliberately lives in `/data/local/tmp` rather than shared
`/sdcard` storage, so no other app can read the screen contents while the
file exists. Stock `uiautomator dump` accepts an arbitrary destination
path and writes it from the shell process, and `/data/local/tmp` is the
shell-writable temporary directory on stock Android builds, so this is a
supported destination for the stock command. There is no fallback to
shared storage: a build that denied writing there would fail the read
instead (see Limitations).

Cleanup is attempted whatever the dump or read-back did, and a cleanup
failure does not change the reported result. Beyond creating and removing
that one temporary dump file, the tool does not change the phone: it never
taps, types, swipes, launches an app, or runs a caller-supplied command,
argument list, or shell text.

## Output

The tool returns this envelope:

```json
{
  "targetId": "android-living-room",
  "capturedAt": 1700000000000,
  "warning": "Sensitive information visible on the selected phone's current screen may be included in this result. Password and editable-field values are omitted; handle all other screen text as private.",
  "screen": {
    "package": "com.example.app",
    "rotation": 0
  },
  "nodes": [
    {
      "text": "Hello & welcome",
      "className": "android.widget.TextView",
      "bounds": { "left": 10, "top": 20, "right": 500, "bottom": 80 },
      "clickable": false,
      "checked": false,
      "selected": false,
      "enabled": true
    },
    {
      "className": "android.widget.EditText",
      "bounds": { "left": 10, "top": 200, "right": 800, "bottom": 280 },
      "clickable": true,
      "checked": false,
      "selected": false,
      "enabled": true,
      "password": true,
      "editable": true
    }
  ],
  "truncated": false
}
```

| Field | Description |
| --- | --- |
| `targetId` | The resolved Android target id from the input. |
| `capturedAt` | Read timestamp in epoch milliseconds, taken after the dump is read back. |
| `warning` | Always present. States that sensitive information visible on the selected phone's current screen may be included, and that password and editable-field values are omitted. |
| `screen.package` | Package name of the app currently in the foreground, when the dump carries a valid one. Omitted otherwise. |
| `screen.rotation` | Display rotation (0–3) from the dump, when present and valid. Omitted otherwise. |
| `nodes` | One entry per UI node, in hierarchy order. See below. |
| `truncated` | `true` when the node list was cut short — either because the dump contained more than 500 nodes, or because returning all of them would have exceeded the serialized-result budget below. |

Each node entry carries only the fields the dump actually provided:

| Node field | Description |
| --- | --- |
| `text` | The node's text label, with XML entities decoded. Omitted when empty, and always omitted for password and editable fields. |
| `contentDescription` | The node's content description, for unlabelled controls. Same omission rules as `text`. |
| `className` | The node's widget class, when it is a well-formed class name. |
| `bounds` | `{ left, top, right, bottom }` pixel bounds parsed from the dump. Omitted when the dump's bounds are malformed. |
| `clickable` | `true`/`false` from the dump; omitted when the dump value is not a boolean. |
| `checked` | `true`/`false` from the dump; present for checkable nodes such as checkboxes and switches. Omitted when not a boolean. |
| `selected` | `true`/`false` from the dump's native `selected` attribute (for example the currently selected tab or list item). Omitted when the dump does not report a boolean. |
| `enabled` | `true`/`false` from the dump's native `enabled` attribute. Omitted when the dump does not report a boolean. |
| `password` | `true` when the node is a password field. Its `text` and `contentDescription` are never returned. |
| `editable` | `true` when the node is an editable input (an `EditText`-family widget, or marked editable in the dump). Its typed `text` and `contentDescription` are never returned. |

Resource ids, ADB serials, hostnames, ports, and device ids are never
returned.

The example above uses placeholder values only.

## Privacy model

- **No app allowlist.** In this baseline any app can be in the foreground
  of the selected phone, and whatever is on screen is read and reported
  (subject to the password/editable filtering below). The foreground app's
  package name is returned as `screen.package` so the caller can see which
  app was read.
- **Only the selected phone.** Only the phone behind the scoped `targetId`
  is read. No other device is contacted, and its identifiers are not
  exposed in the result or in errors.
- **Screen text is treated as sensitive by default.** The tool assumes
  anything visible on the phone — messages, notifications, email, account
  and banking details, one-time codes shown in plain text — may be
  included in `text`/`contentDescription` and returns it. Every result
  carries the `warning` field saying so. Only grant this tool to callers
  who should be able to see the selected phone's current screen, and treat
  results as private device data: do not copy them into documentation or
  logs.
- **Passwords and typed input are filtered.** Nodes marked as password
  fields, and nodes that are editable inputs, keep their class, bounds and
  flags but never their values: neither `text` nor `contentDescription`
  is returned for them.
- **Generic errors.** Dump failures and unparseable dumps are reported
  with fixed messages. Dump contents and ADB output/stderr are never
  echoed into an error.

## Limitations

- **Bounded dump.** The XML read back is capped at 1 MiB; larger dumps
  are rejected as `too_large`. That cap is sized so even a dump whose
  500 nodes each carry two 500-character labels is trimmed at output
  (below) rather than rejected here. The parser also rejects dumps with
  more than 2,000 elements or nesting deeper than 128, and attribute
  values longer than 16,384 characters.
- **Bounded output.** At most 500 nodes are returned, and individual
  labels are capped at 500 characters. Node and label caps alone cannot
  keep the result small — 500 nodes with two long labels each would
  serialize far beyond the gateway's 256 KiB limit on results — so the
  tool also enforces a serialized-result budget of 192 KiB (three
  quarters of that limit). When the full list would exceed the budget,
  a document-order prefix of the nodes is returned instead, with
  `truncated: true`. The read never fails merely because the screen was
  large, and the returned JSON always fits comfortably under the
  gateway limit.
- **Temporary dump location.** The dump is written to a unique file
  under `/data/local/tmp`, which the stock `uiautomator` command can use
  (it takes an arbitrary destination path and runs as the shell user,
  who owns that directory). Builds that denied writing there would make
  the dump fail rather than fall back to shared storage; no fallback is
  attempted, so the dump never sits in world-readable shared storage.
- **Strict XML, no DTD.** The dump is parsed by a small built-in reader
  with no third-party dependency. Documents containing a `DOCTYPE` or any
  other `<!...>` declaration (the internal subset is where entity-expansion
  attacks live) are rejected outright. Only the five predefined entities
  (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`) and numeric character
  references are decoded — in a single pass, so `&amp;lt;` stays the
  literal text `&lt;`. Unknown entities, mismatched or unclosed tags,
  duplicate attributes, multiple roots, and non-whitespace outside the
  root are all rejected as an unreadable dump.
- **One snapshot per call.** The result describes the hierarchy at dump
  time. There is no watching, polling, or streaming mode, and the screen
  can change between the dump and the caller's next action.
- **No app interaction.** Despite reading bounds and
  clickable/checked/selected/enabled state for context, the tool cannot
  tap, type, launch, or otherwise act on what it reads, and accepts no
  input events or ADB arguments.
- **Locked or off screens can fail.** A device that is offline, locked
  down, or denies the dump makes the underlying capture fail; that failure
  is returned as an error and no partial result is produced.

## Errors

| Code | Meaning |
| --- | --- |
| `invalid` | `targetId` is missing or is not a non-empty string. |
| `unavailable` | The home tool is not configured; the target is not available in the caller's scope; the configured device is missing or no longer paired; ADB is not installed; the dump could not be started or read; or the returned dump is not well-formed bounded XML (including any dump containing a `DOCTYPE`). |
| `offline` | The paired device did not return a screen dump (for example it is offline or unauthorized). |
| `timeout` | The dump or read-back did not finish before its deadline. |
| `too_large` | The dump exceeded the 1 MiB byte cap or the parser's element bound. |

## Example

Request:

```json
{ "targetId": "android-living-room" }
```

Successful response: the envelope shown above, with the selected phone's
current nodes in place of the placeholder entries.
