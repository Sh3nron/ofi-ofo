# `local_archive_inspect`

Lists the regular files and directories in an approved workspace archive.
Optionally, copies one regular file to a new artifact in the same workspace.
This is a write tool (`effect: "write"`) because copying creates an artifact.
Listing alone creates nothing.

## Inputs

| Field | Required | Description |
| --- | --- | --- |
| `targetId` | Yes | ID of a configured `workspace` target granted to the caller. |
| `file` | Yes | An approved workspace artifact ID (`art_…`) or a relative path under the target's configured root. |
| `member` | No | Exact, case-sensitive path of one regular file from the manifest. Paths are not normalized, and globbing is not supported. Omit this field to list only. |

Example:

```json
{
  "targetId": "local-files",
  "file": "records/bundle.zip",
  "member": "reports/summary.txt"
}
```

Both modes return `targetId`, `format` (`zip` or `tar`), and `entries`.
Each entry contains `path`, `kind` (`file` or `directory`), and uncompressed
`size` in bytes. The manifest uses archive order: ZIP central-directory
order or TAR header order. When copying, the result also contains `member`
and `artifact` (`artifactId`, `name`, `size`). The workspace artifact is named
`archive-member.bin` and contains the exact selected bytes, including for an
empty file. Member data is never returned inline.

## Formats and limits

- **ZIP:** single-disk, unencrypted ZIP with Store or Deflate, including
  ordinary 32-bit data descriptors. Names must be ASCII or marked UTF-8.
  ZIP64, self-extracting ZIPs, alternate filename metadata, and other
  compression methods are unsupported. Only extended timestamp, Info-ZIP
  UID/GID, and NTFS extra-field tags are accepted; their contents aren't used.
  ZIP payload lengths and CRCs are checked even for listing.
- **TAR:** uncompressed POSIX ustar or basic GNU TAR with regular-file and
  directory records, UTF-8 names, and octal sizes. Header checksums and
  block boundaries are checked; TAR does not provide per-file data checksums.
  PAX, GNU long-name and sparse extensions, legacy pre-ustar headers, and
  compressed TAR (including `.tar.gz`) are unsupported.
- The input limit is 8 MiB. At most 128 members are accepted, each with a
  path of at most 512 UTF-8 bytes (excluding a directory's trailing slash).
  Expanded limits are 16 MiB per member and 32 MiB total, with a maximum
  ZIP Deflate ratio of 200:1 per member. Actual Deflate output is capped
  at the declared member size and must match it exactly.

An archive is rejected if it contains absolute paths, drive paths,
backslashes, empty, `.` or `..` path segments, control characters, duplicate
paths, or a file used as another entry's parent. In particular, TARs whose
names start with `./` are rejected. Links and special files anywhere in the
archive are rejected, even when a different member is selected.

Invalid arguments, malformed archives, and missing selections fail as
`invalid`; unsupported formats or archive features fail as `unsupported`;
size, count, or compression-ratio violations fail as `too_large`. The tool
checks the full archive before publishing a copy. It uses the scoped
workspace API and in-memory parsing, with no shell, binary dependency,
caller-supplied output name, or filesystem extraction.
