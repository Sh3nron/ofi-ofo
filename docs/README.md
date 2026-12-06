# OFI OFO documentation

OFI OFO is a self-hosted MCP gateway for the devices on your network. Start
with the [README](../README.md) for the pitch and a 60-second install, then
use this page to find the details.

## Install and operate

| Guide | What it covers |
| --- | --- |
| [Operator guide](operations.md) | Install choices, first run, keys and roles, device setup, the full 55-tool inventory, security notes, troubleshooting, updates, uninstall, environment variables. |
| [Architecture and API](design.md) | Process layout, trust boundaries, security model, HTTP contract, and MCP behavior. |
| [Security policy](../SECURITY.md) | Supported versions and private vulnerability reporting. |

## Give agents access

| Guide | What it covers |
| --- | --- |
| [Home access](home-tools.md) | Named rooms and devices, target kinds, per-tool grants, and honest result semantics. |
| [Local workstation tools](local-workstation.md) | Workspaces, documents, media, browser companions, photo libraries, Git checkouts, and runtime packaging. |
| [Remote desktop](remote-desktop.md) | Pair a workstation and supervise a time-limited view or control share over OpenTunnel. |
| [SSH access](ssh-access.md) | Fixed, owner-approved read, run, and sudo actions on private OpenSSH servers. |

## Tool reference

The [operator guide](operations.md#tools) lists every tool with its effect
and scope. These pages cover individual tools in depth.

### Home and devices

| Tool | Purpose |
| --- | --- |
| [`home_list_devices`](tools/home_list_devices.md) | List targets the caller may use. |
| [`home_get_room_state`](tools/home_get_room_state.md) | Read a room snapshot. |
| [`home_get_events`](tools/home_get_events.md) | Read recent opted-in state changes. |
| [`home_run_scene`](tools/home_run_scene.md) | Run a configured scene or script. |
| [`android_screenshot`](tools/android_screenshot.md) | Capture a still from a phone. |
| [`android_read_screen`](tools/android_read_screen.md) | Read the foreground UI hierarchy. |
| [`android_import_photos`](tools/android_import_photos.md) | Import camera originals into a workspace. |
| [`camera_snapshot`](tools/camera_snapshot.md) | Capture a still from a camera. |
| [`media_control`](tools/media_control.md) | Control playback, audio, or display. |
| [`home_announce`](tools/home_announce.md) | Speak a short announcement. |
| [`printer_submit_job`](tools/printer_submit_job.md) | Submit one PDF to an IPP printer. |
| [`nas_find_document`](tools/nas_find_document.md) | Search documents on an approved NAS mount. |

### Workspace, documents, and media

| Tool | Purpose |
| --- | --- |
| [`local_pick_file`](tools/local_pick_file.md) | Ask the owner to approve a file. |
| [`local_read_artifact`](tools/local_read_artifact.md) | Read an approved artifact in chunks. |
| [`local_query_table`](tools/local_query_table.md) | Query a CSV or SQLite file without raw SQL. |
| [`local_document_process`](tools/local_document_process.md) | Merge PDFs, extract text, or OCR. |
| [`local_compare_documents`](tools/local_compare_documents.md) | Compare two text or PDF documents. |
| [`local_redact_document`](tools/local_redact_document.md) | Publish a redacted text or PDF copy. |
| [`local_transcribe_recording`](tools/local_transcribe_recording.md) | Transcribe a 60-second window locally. |
| [`local_video_clip`](tools/local_video_clip.md) | Publish a short MP4 clip. |
| [`local_video_contact_sheet`](tools/local_video_contact_sheet.md) | Publish a JPEG frame grid. |
| [`local_archive_inspect`](tools/local_archive_inspect.md) | List or extract one archive member. |
| [`local_search_mail_archive`](tools/local_search_mail_archive.md) | Search a local MBOX export. |
| [`local_ebook_lookup`](tools/local_ebook_lookup.md) | Search an EPUB's reading order. |
| [`local_verify_copy`](tools/local_verify_copy.md) | Compare a folder copy with its source. |
| [`local_restore_file`](tools/local_restore_file.md) | Restore one file from a snapshot. |
| [`local_repo_review`](tools/local_repo_review.md) | Read bounded Git status and diffs. |
| [`photo_library_find`](tools/photo_library_find.md) | Find photos in one Immich album. |

### Browser and desktop

| Tool | Purpose |
| --- | --- |
| [`browser_read_shared_tab` and `browser_control`](tools/browser_control.md) | Read or operate a shared browser tab through a workstation companion. |
| [`desktop_assist`](tools/desktop_assist.md) | Inspect or send limited input to one local X11 window. |

Remote desktop tools (`desktop_snapshot`, `desktop_read_controls`,
`desktop_move`, `desktop_click`, `desktop_key`, `desktop_type`) are covered
in [Remote desktop](remote-desktop.md#mcp-tools). SSH tools (`ssh_read`,
`ssh_run`, `ssh_sudo`) are covered in [SSH access](ssh-access.md).

## Contribute

- [Contributing guide](../CONTRIBUTING.md) — development setup, repository
  map, tests, CI, and pull-request expectations.
- [Code of Conduct](../CODE_OF_CONDUCT.md)
- [Web UI credits](web-ui-credits.md)
- [License](../LICENSE) (MIT)
