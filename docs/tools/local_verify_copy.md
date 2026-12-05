# `local_verify_copy`

Verify a folder copy against its source on a Linux gateway. The tool compares
relative names, file/directory types, and SHA-256 hashes of corresponding
regular files. It never copies, deletes, or writes files, and it returns
neither file contents nor hashes.

## Setup and inputs

Configure a `workspace` home target whose mounted root contains both folders,
then grant the caller `local_verify_copy` for that target. For example, the
owner can mount the source and backup as separate sibling directories under
one dedicated workspace and expose both mounts read-only to the gateway.
The gateway needs Linux `/proc/self/fd` and permission to list and read the
folders. The workspace root and its ancestors must be real directories.

```json
{
  "targetId": "backup",
  "sourceFolder": "source/photos",
  "copyFolder": "copy/photos"
}
```

All three fields are required; other fields are rejected. The folder paths
must name two distinct folders inside that target. Absolute paths, root
overrides, other target IDs, backslashes, empty components, `.` and `..` are
not accepted as folder paths.

## Reading the result

- Top-level `status` is `match` for a complete match, `different` for a complete
  comparison with differences, and `incomplete` if any part is unreadable,
  unverified, or omitted at a limit. `complete`, `entriesScanned`, `bytesRead`,
  and `limits` describe coverage.
- Each `entries[].path` is relative to the two selected folders; `.` identifies
  the selected folder itself. A directory found on only one side is reported
  once for the entire subtree. Matching directories are implicit, including
  empty directories.
- `missing` means an expected entry or requested folder is absent. `extra`
  means an entry exists only in the copy. When present, the `source` and `copy`
  fields identify what happened on each side.
- `changed` means the types differ or the content hashes differ. For files
  with different content, `olderCopy` means the copy's modification time
  precedes the source's. That's a clue to staleness, not a history of when
  the backup ran; identical contents match even with different timestamps.
- `unreadable` indicates a filesystem error or a requested folder path
  containing a non-directory. `unverified` indicates a skipped special file
  or symlink, a detected concurrent change, or a file pair over the byte
  limit. Neither status implies that an entry is missing or that it matches.

The gateway walks one component at a time using pinned Linux descriptors and
checks their locations. It skips symlinks rather than following them, even
when the link points inside the workspace. It also skips devices, sockets,
and other non-regular, non-directory entries. Results and errors contain no
host paths or symlink targets. The report compares inventory and file contents;
it does not verify ownership, permissions, or other backup metadata. It is not
an atomic filesystem snapshot; verify quiescent folders or mounted snapshots
if files may change during the run.

## Limits

Each call scans up to 160 directory entries and reads at most 16 MiB of file
data total across both folders. Folder arguments and reported relative paths
are limited to 384 UTF-8 bytes and 12 components. Names that cannot be safely
represented are omitted and reported through `limits`. Large files are never
verified from a prefix. The call returns a `timeout` error after an 8-second
deadline. A stalled kernel filesystem operation can finish later; it does not
continue into more verification reads after the deadline.
