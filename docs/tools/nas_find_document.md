# `nas_find_document`

Searches the contents of documents stored under one configured NAS folder
and returns a short excerpt around the first match in each file. It is a
read-only tool (`effect: "read"`), scoped to a single NAS target: the caller
can only search the root configured for that target, never an arbitrary
path supplied in the call.

Each call performs one live, bounded walk of the folder. There is no
background index, crawler, monitor or cache: files changed between calls
are seen by the next call, and a call on a very large share stops at the
bounds below instead of running until it finishes the whole tree.

## Inputs

| Field      | Type   | Required | Description                                                                 |
| ---------- | ------ | -------- | --------------------------------------------------------------------------- |
| `targetId` | string | yes      | Id of a configured NAS target (`kind: "nas"` in the home config).           |
| `query`    | string | yes      | Case-insensitive text to search for in document contents, 1–200 characters. |
| `limit`    | number | no       | Maximum matches to return (integer, default 10, maximum 50).                |

`targetId` and `query` must be non-empty after trimming. A `limit` below 1,
above 50, or non-integer is rejected, matching the advertised schema.

## What is searched

Only regular files whose names end in `.txt`, `.md` or `.pdf`
(case-insensitive) are searched:

- `.txt` and `.md` files are decoded as UTF-8. A file whose bounded read
  contains NUL bytes is treated as binary and skipped.
- `.pdf` files are searched through their embedded text layer (see the
  `pdftotext` dependency below). Scanned/image-only PDFs have no text
  layer and will not match; there is no OCR.

Matching is a case-insensitive substring search over file contents, not
over file names. At most one excerpt — around the first match — is returned
per file. Excerpts have whitespace collapsed to single spaces and are at
most about 320 characters.

## Bounds

Every dimension of the scan is capped so one call stays cheap and honest:

| Bound                            | Value                                                  |
| -------------------------------- | ------------------------------------------------------ |
| Directory depth below the root   | 6 levels                                               |
| Entries examined (files + dirs)  | 2,000                                                  |
| Candidate documents searched     | 1,000                                                  |
| Overall time                     | 10 seconds                                             |
| `pdftotext` per PDF              | 5 seconds, also limited by the overall deadline        |
| Text file read                   | first 1 MiB                                            |
| PDF read fed to `pdftotext`      | 4 MiB                                                  |
| PDF text accepted                | 1 MiB                                                  |
| Matches returned (`limit`)       | default 10, maximum 50                                 |
| Excerpt                          | about 320 characters                                   |

Oversized `.txt`/`.md` files are searched only in the prefix that was
read; oversized PDFs are skipped rather than truncated, because a cut-off
PDF cannot be parsed reliably. Either case marks the result incomplete.

## Result

```json
{
  "targetId": "nas1",
  "query": "needle",
  "matches": [
    { "path": "docs/report.txt", "excerpt": "…a Needle in a haystack…" }
  ],
  "count": 1,
  "complete": true,
  "incomplete": false,
  "truncated": false,
  "scannedFiles": 12,
  "warnings": []
}
```

- `matches[].path` is always relative to the configured NAS root, using
  forward slashes. Absolute local paths are never returned.
- `count` is `matches.length`.
- `scannedFiles` is the number of candidate documents whose contents were
  actually searched (read for text files, extracted for PDFs).
- `complete` / `incomplete` report whether the whole configured tree was
  searched. The scan is marked incomplete when it stopped at a bound, when
  a folder was pruned for depth, when a file or folder could not be read
  or searched, when a file was too large to search completely, when PDFs
  could not be extracted, or when the result limit stopped the scan early.
- `truncated` is true when results may be missing because of a bound: the
  result limit, an entry/file limit, the deadline, or depth pruning.
- `warnings` contains generic, human-readable explanations for the above.
  Warnings never include local paths or raw subprocess/OS error text.

Treat `incomplete: true` as "these are the matches found so far", not as
proof that no other document matches.

## PDF text: the `pdftotext` dependency

PDF support uses the trusted local **`pdftotext`** binary, invoked through
the gateway's no-shell `exec` with a fixed argument list:

```sh
pdftotext - -
```

The bounded PDF bytes (at most 4 MiB, read from the already-validated
file) are fed to the process on stdin and its stdout is searched. No shell
is involved and no local file path is passed to the subprocess.

`pdftotext` is part of the **poppler-utils** package, which is the only
system dependency of this tool (there are no other new dependencies):

- Debian/Ubuntu: `sudo apt install poppler-utils`
- macOS: `brew install poppler`

If `pdftotext` is not installed, text and Markdown files are still
searched, PDFs are skipped, and the result carries
`incomplete: true` plus a warning naming the missing dependency. A PDF
that `pdftotext` cannot parse (corrupt, encrypted, …) is likewise skipped
and reported through the generic "could not be read or searched" warning.

## Security properties

- **Scoped root only.** The search root comes from the configured NAS
  target resolved through the home contract (`requireTarget` with kind
  `nas`); callers cannot supply or escape it.
- **No symlinks.** Configure the mount's real path; a root that resolves through
  a symlink is rejected. Symlinked files and folders inside the root are never
  followed. Every directory's `realpath` is checked immediately before it
  is read, files are opened defensively with `O_NONBLOCK|O_NOFOLLOW` (so
  even a path raced into a FIFO cannot block the open), and the opened
  file handle must still be the vetted file (device + inode). On Linux —
  the only supported platform, see below — the descriptor's actual path
  via `/proc/self/fd/<fd>` must also resolve to exactly the expected path
  under the canonical root before any byte is read, which catches a
  parent directory swapped for a symlink after vetting.
- **Regular files only.** FIFOs, sockets and devices are rejected by type
  before any open, so a hostile or odd NAS entry cannot block the search.
- **Containment checked.** Every candidate path is validated to lie under
  the canonical root before it is read or descended into.
- **Streaming traversal.** Directories are consumed with bounded `opendir`
  iteration rather than loaded into a full listing up front, and hitting
  any cap (entries, files, results, deadline) unwinds the whole recursive
  walk, not just the current folder.
- **Linux only.** The `/proc/self/fd` descriptor check has no portable
  equivalent against mid-scan directory swaps on mutable mounts, so on
  non-Linux platforms the tool refuses early with an `unsupported` error
  instead of searching with weaker guarantees. The gateway's supported
  installs are Linux.
- **No shell, no subprocess beyond `pdftotext`.** The only external
  process is `pdftotext` with fixed arguments and bounded input, output
  and time.
- **No path or error leakage.** Results contain only root-relative paths
  and generic warnings. The configured root, OS error text and
  `pdftotext` stderr never appear in the output.
- **Bounded everything.** Depth, entries, candidate files, bytes read,
  bytes extracted, excerpts, result count and wall-clock time are all
  capped above.

Excerpts are document content: only return them to callers who are
authorised to read the NAS share, as with any other search result.

## Example call

```json
{ "targetId": "nas1", "query": "house insurance", "limit": 5 }
```

## Limitations

- File names are not searched; only contents of `.txt`, `.md` and
  text-layer `.pdf` files.
- Only the first match per file is excerpted.
- No OCR for scanned PDFs, and no support for other formats (`.docx`,
  `.odt`, RTF, …).
- Traversal is depth-first in streaming directory order (the order the
  filesystem yields entries, which may vary between calls on a changing
  share). That order decides which matches and folders survive when the
  bounds cut a large tree short, which is why incomplete results must
  never be read as "no other document matches".
