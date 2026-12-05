# `local_restore_file`

Copy a file from an explicitly named local backup snapshot into a new private
workspace artifact. Each successful restore creates its own artifact ID. The
backup and the original file are never modified.

- **Effect:** `write` — creates a gateway artifact.
- **Scope:** an administrator-configured `workspace` target granted to the
  caller for this tool. Retrieving the artifact requires a separate
  [`local_read_artifact`](local_read_artifact.md) grant for the same target
  and caller.

## Set up the backup export

Mount the backup export read-only on the gateway, and set the workspace
target's `root` to that mounted export directory. Grant access only to callers
who may read that export. The gateway uses the configured root and does not
mount a backup or verify the operating system's mount options.

The tool supports this directory layout:

```text
backup-export/                     # workspace target root
└── snapshots/
    ├── index.json                 # optional snapshot inventory
    ├── 2025-12-05/
    │   └── docs/report.txt
    └── 2025-12-04/
        └── docs/report.txt
```

Each named directory is an exported snapshot containing ordinary files in
their relative locations. Snapshot names are 1–64 ASCII letters, digits,
dots, underscores or hyphens, starting with a letter or digit. `index.json`
is reserved. Names are used as supplied; the tool never chooses the latest
snapshot or falls back to another one. It does not connect to backup services
or interpret repository, archive, or disk image formats.

## Restore

```json
{
  "targetId": "backup",
  "snapshot": "2025-12-05",
  "file": "docs/report.txt"
}
```

`action` defaults to `restore`. `file` is a slash-separated path relative to
the named snapshot directory. It is limited to 900 UTF-16 code units and 255
UTF-8 bytes per component. Absolute paths, empty components, `.` and `..`,
colons, backslashes, control characters, and leading or trailing whitespace
in a component are rejected. Workspace access also rejects symlinks and
non-regular files.

The result contains `targetId`, `snapshot`, `status: "published"`, `artifactId`,
the file's basename as `name`, and its size in bytes as `size`. It contains
neither a destination path nor file contents. Files larger than 8 MiB fail
with `too_large`; no partial copy is published. An absent or unreadable
snapshot file can return `unavailable` without distinguishing missing files
from filesystem failures. Artifacts follow normal workspace retention and
quota limits.

## Optional snapshot inventory

```json
{ "targetId": "backup", "action": "list_snapshots" }
```

The export may provide `snapshots/index.json`, a UTF-8 JSON array of up to
100 unique snapshot names and at most 8 KiB, for example:

```json
["2025-12-05", "2025-12-04"]
```

The result is `{ "targetId": "backup", "snapshots": ["2025-12-05", "2025-12-04"] }`.
The tool reports the names declared in the index, without verifying that the
directories exist or scanning the mount. A missing or unreadable inventory
fails rather than returning an empty list. Restoring an exact named snapshot
does not require the inventory.
