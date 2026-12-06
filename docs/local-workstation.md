# Local workstation tools

OFI OFO's [home tools](home-tools.md) address equipment on the LAN
through Home Assistant and similar adapters. The **local workstation** tools
described here address a configured window, workspace, browser companion,
photo source or Git checkout. A remote assistant gets a grant-scoped slice
of the workstation. Add targets under **Devices › Add Device** and grant them in each
agent's **Access** (or edit the JSON in **Settings › Advanced**);
discovery via `home_list_devices` has its own grant and does not grant tool access.

## Architecture

```text
cloud/LAN agent ──MCP/REST (scoped key)──► gateway
                                             │
        per-tool + per-target grants ────────┤  ToolContext.home.targets
                                             │  (only granted targets)
                                             ▼
                              src/home/<tool>.ts modules
                                             │
        ┌──────────────────┬─────────────────┼──────────────────┬───────────────┐
        ▼                  ▼                 ▼                  ▼               ▼
   local X11 session   WorkspaceAccess   browser          Immich /       local
   (DISPLAY env,       adapter (open/    companion        album API      repo root
   xdotool,            publish/pick)     (endpoint +      (url +         (git
   import)             + local binaries  token env +      token env)     checkout)
                                        origins)
```

Shared rules for the local tools shown above (see
[Remote desktop](remote-desktop.md) for companion-specific controls):

- **Owner-configured routing only.** The caller supplies a logical
  `targetId` and tool arguments; window ids, filesystem roots, endpoints,
  tokens, albums and origins come from the owner's home configuration and
  are never returned by `home_list_devices` or echoed in results/errors.
- **Fixed transports, no arbitrary execution.** Binary helpers run fixed
  commands with argument arrays and bounded output/timeouts. Callers
  cannot supply shell commands, extra tool flags or absolute paths.
- **Honest confirmation.** A write reports what the transport actually
  confirmed (submitted, accepted, published artifact id, bounded
  snapshot) and never upgrades that into a claim about the physical or
  application-level effect.

## Target kinds and tools

| Kind | Owner-configured fields | Tools |
| --- | --- | --- |
| `desktop` | `windowId` (hex X11 ID) | `desktop_assist` |
| `remote_desktop` | `deviceId` (paired workstation) | `desktop_snapshot`, `desktop_read_controls`, `desktop_move`, `desktop_click`, `desktop_key`, `desktop_type` |
| `workspace` | optional `root` (approved directory) and `photoDeviceId` (paired Android source) | [Workspace tools listed below](#workspace) |
| `browser` | `endpoint`, `tokenEnv`, `origins` | `browser_read_shared_tab`, `browser_control` |
| `photos` | `url`, `tokenEnv`, `albumId` (Immich album) | `photo_library_find` |
| `repo` | `root` (Git checkout) | `local_repo_review` |

`home_list_devices` reports these public capabilities for the new kinds
(and no private routing field): `workspace` → `pick_file`,
`read_artifact`, `document_process`, `transcribe_recording`,
`query_table`, `video_clip`, `archive_inspect`, `compare_documents`,
`video_contact_sheet`, `search_mail_archive`, `redact_document`, `ebook_lookup`, plus
`restore_file` and `verify_copy` for mounted roots and `import_photos` for
workspaces with an Android photo source; `browser` → `read_shared_tab`, `control`;
`desktop` → `inspect`, `press_key`, `type_text`, `screenshot`;
`remote_desktop` → `snapshot`, `read_controls`, `move`, `click`, `key`, `type`;
`photos` → `find_photos`; `repo` → `repo_review`.

### Desktop (`desktop_assist`)

Documented in [`docs/tools/desktop_assist.md`](tools/desktop_assist.md).
The gateway process must run in its local **Linux X11** session; Wayland,
native macOS/Windows, and headless operation are refused. Input goes only
to the owner-configured window (`xdotool --window`, allowlisted navigation
keys, bounded `type_text` after `--`), and the optional screenshot is
ImageMagick `import -window <id>` for that window only — never the whole
desktop, never a focused-window or coordinate fallback. Window identity
(pid + process start time) is checked around dispatch/capture.

### Remote desktop

[Remote desktop](remote-desktop.md) uses a workstation companion with outbound
HTTPS polling. A dashboard session issues the pairing code; an interactive
user on the workstation starts a time-limited view or control share for a
specific agent key. Native adapters are provided for Linux X11, macOS, and
Windows, with the requirements and current verification coverage in the
remote desktop guide. Reading accessible controls uses a separate grant
and local window approval on Linux X11 with AT-SPI; it is unavailable on
Windows, macOS and Wayland. Local `desktop_assist` continues to use its own
X11 window target.

### Workspace

Workspace-backed tools share the `WorkspaceAccess` transport declared in
the contract (`src/home/contract.ts`): `open` reads an artifact shared to
the caller or a relative path under an explicitly approved target root,
`publish` stores a produced file as a downloadable artifact, and `pick`
asks the local user to choose a file. Artifacts are private to their caller
and target. Reading an artifact requires a separate `local_read_artifact`
grant; a grant for the tool that published it does not grant download access.

| Tool | What it does |
| --- | --- |
| [`local_pick_file`](tools/local_pick_file.md) | Ask the dashboard owner to pick or approve a file. |
| [`local_read_artifact`](tools/local_read_artifact.md) | Read the caller's artifact in bounded chunks. |
| [`local_document_process`](tools/local_document_process.md) | Extract text, merge PDFs or run OCR using local binaries. |
| [`local_compare_documents`](tools/local_compare_documents.md) | Compare bounded text or extracted PDF text. |
| [`local_redact_document`](tools/local_redact_document.md) | Publish a redacted copy of supported text or a rasterized PDF, leaving the source unchanged. |
| [`local_transcribe_recording`](tools/local_transcribe_recording.md) | Transcribe a local recording with an installed Whisper binary and model. |
| [`local_query_table`](tools/local_query_table.md) | Query a configured workspace input with the tool's read-only table operations. |
| [`local_video_clip`](tools/local_video_clip.md) | Publish a clip from a workspace video using FFmpeg. |
| [`local_video_contact_sheet`](tools/local_video_contact_sheet.md) | Publish a JPEG contact sheet with an optional small preview. |
| [`local_archive_inspect`](tools/local_archive_inspect.md) | Inspect a supported archive without extracting it to a caller-supplied destination. |
| [`local_search_mail_archive`](tools/local_search_mail_archive.md) | Search one bounded local MBOX and return sanitized plain-text snippets. |
| [`local_ebook_lookup`](tools/local_ebook_lookup.md) | Find literal phrases and excerpts in the spine of a local EPUB. |
| [`local_verify_copy`](tools/local_verify_copy.md) | Compare SHA-256 hashes under the approved workspace root on Linux. |
| [`local_restore_file`](tools/local_restore_file.md) | Copy one file from an exact named local snapshot into a new artifact. |
| [`android_import_photos`](tools/android_import_photos.md) | List Android camera photo names and copy selected JPEG/PNG originals to artifacts. |

For restores, set `root` to the dedicated, read-only mounted backup export.
For photo imports, use the exact paired Android ID from the dashboard as
`photoDeviceId`; no workspace `root` is necessary to store import artifacts.
To change the photo source on a shared workspace, use a new target ID and
grant it explicitly, or remove the existing target grants before sharing the
changed binding again.

### Browser companion

Browser targets do **not** give the gateway access to a browser profile.
A separate local browser companion process (`companion/browser.mjs` on
the workstation, driving upstream `browse mcp` and the browser extension
in the user's Chrome profile) holds the profile and tabs; the gateway
talks to it at the target's configured `endpoint` and only for the
configured `origins` allowlist (HTTPS required off-loopback).
`browser_read_shared_tab` and `browser_control` are the two narrow
operations over that companion: reading a deliberately shared tab and
controlling the shared tab within the origin allowlist. There is no
arbitrary browsing, cookie, history, or profile access through these
tools. See [`browser_control`](tools/browser_control.md).

Token environment roles are separate, and both processes must be given the
same secret value:

- **Gateway side (config):** `tokenEnv` in home config must name an
  `OFIOFO_COMPANION_*` variable (the config parser enforces this). The
  gateway reads that variable; if it is unset, it falls back to
  `OFIOFO_BROWSER_TOKEN`, then `OFIOFO_COMPANION_BROWSER_TOKEN`. The secret
  value never appears in config or results.
- **Workstation side (companion):** `companion/browser.mjs` reads
  `OFIOFO_BROWSER_TOKEN`, falling back to
  `OFIOFO_COMPANION_BROWSER_TOKEN`.

Tested against the paired Browse 0.3.1 extension in a disposable Chromium profile on a dedicated
relay — `open` → `snapshot` → ref `click` with the observed outcome,
`fill` + Enter, JPEG screenshot, human-Continue `handoff`, and `close`.
Toolbar lend/reclaim of a pre-existing user tab is **fake-upstream
tested only**: the published extension exposes no toolbar API reachable
by automation, so reclaim logic has no live counterpart yet. Firefox/BiDi
is likewise unverified. See the verification note in
[`browser_control`](tools/browser_control.md).

### Photos and repo

`photo_library_find` searches one owner-configured Immich album (`url` +
env-named token + `albumId`) — the gateway never enumerates other albums
or libraries (see [`photo_library_find`](tools/photo_library_find.md);
its optional preview uses the standard image envelope described under
[MCP image results](#mcp-image-results)). `local_repo_review` reviews one
owner-configured Git checkout (`root`) — the checkout path itself is
routing configuration and never leaves the gateway (see
[`local_repo_review`](tools/local_repo_review.md)).

### Approved SSH actions

Use [SSH access](ssh-access.md) for fixed read, run, or sudo actions on a
private OpenSSH server. SSH logins and action grants are configured
separately from Home access. Each agent grant names the exact login and
actions, and the gateway pins the remote host key. Calls go through the
existing authenticated gateway tool endpoint; OpenTunnel does not publish
an SSH listener, the SSH configuration editor, or credential management.

### MCP image results

Tools that return the standard `HomeImage` envelope
(`{ mimeType, data, capturedAt }`, at most 160 KiB decoded) are mapped
deliberately by the MCP layer (`src/mcp/server.ts`), never by generic
pass-through: the base64 payload is returned once as native MCP
`{type:"image"}` content, while the text block and `structuredContent`
carry only small metadata (target id, mime type, capture time — plus,
per tool, desktop identity/post-check fields or a photo `assetId`).
Covered envelopes today: `android_screenshot` / `camera_snapshot`
(`result.image`, behavior unchanged), `desktop_snapshot` (with `frameId`
and dimensions), `desktop_assist` screenshots
(`result.image` with `action:"screenshot"`), `browser_read_shared_tab`
screenshots (`result.image` with `action:"screenshot"`, handle/origin
kept as metadata), `photo_library_find` previews
(`result.preview.image` with `result.preview.assetId`, only when
present and validated; an invalid/oversized preview is stripped to
`{assetId, imageOmitted:true}` instead of forwarding its data), and
`local_video_contact_sheet` (`result.preview`, kept as MIME type and capture
time metadata alongside the published artifact ID).
Arbitrary upstream `image`-shaped content from unlisted tools is not
promoted — each new image-returning tool needs its own explicit
tool-name mapping with the same validation.

## Runtime packaging

Dependencies installed by the Docker image and the Debian/Ubuntu systemd
installer, unless noted:

| Binary | Package(s) | Used by |
| ------ | ---------- | ------- |
| `ffmpeg` | `ffmpeg` | `local_video_clip`, `local_video_contact_sheet`, image resizing |
| `pdftotext`, `pdfunite`, `pdftoppm` | `poppler-utils` | `nas_find_document`, `local_document_process`, PDF comparison and redaction |
| `/usr/bin/prlimit` | `util-linux-misc` (included in the Alpine image) / `util-linux` (Debian base system) | Bounds Poppler for PDF redaction |
| `/usr/bin/python3` (3.9+) | `python3` | `local_ebook_lookup` |
| `/usr/bin/ssh`, `/usr/bin/ssh-keygen` | `openssh-client-default` and `openssh-keygen` in the Alpine image; install `openssh-client` separately on Debian/Ubuntu | Approved SSH actions and login key validation |
| `git` | `git` | `local_repo_review` (fixed read-only argv; repository hooks/config helpers are suppressed by the tool) |
| `tesseract` + English data | `tesseract-ocr` + `tesseract-ocr-eng` (Debian) / `tesseract-ocr-data-eng` (Alpine) | `local_document_process` OCR |

Deliberately **external**, with honest `unavailable` outcomes when absent
rather than a silently degraded substitute:

- a Whisper binary **and model** for `local_transcribe_recording` — not
  shipped in either installer (model choice/size is the owner's);
- the browser companion process for the Browse workstation tools — a
  separate local process holding the browser profile;
- a local Linux X11 desktop session with `xdotool` and ImageMagick
  `import` for `desktop_assist` — a container or headless service has no
  such session; run the [remote desktop companion](remote-desktop.md) on
  the workstation to share its display from a headless gateway.

Live-check note for Docker: a bind-mounted Git checkout owned by a host
uid different from the container's `10001` may need ownership alignment
or Git's `safe.directory` handling; the tool
itself does not weaken Git's ownership checks silently.

## Trust boundaries

- Grants remain **per tool + per target**: a key granted
  `desktop_assist` on a window cannot use `local_video_clip` on any
  workspace, and vice versa. Listing (`home_list_devices`) has its own
  grant.
- Secrets are referenced, not stored in config: browser/photos tokens
  are environment-variable *names* (`OFIOFO_COMPANION_*`) resolved by the
  gateway process.
- Workspace mounts are resolved on the gateway. Browser companions and
  paired photo devices are reached through their configured transports.
  Remote desktop companions use separate pairing and device credentials
  on the OpenTunnel listener. Dashboard and admin routes stay unpublished.
