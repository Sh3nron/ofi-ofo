# `local_ebook_lookup`

Search an approved workspace EPUB for a literal phrase. This read-only tool
requires a grant for the `workspace` target and uses `WorkspaceAccess.open` to
enforce the caller’s existing workspace scope. It requires `/usr/bin/python3`
(Python 3.9 or newer with the standard library) on the gateway. Docker and
Proxmox installs include it; for a manual install, use the system's `python3`
package.

## Input

| Field | Required | Meaning |
| --- | --- | --- |
| `targetId` | Yes | Granted workspace target ID. |
| `file` | Yes | Workspace artifact ID (`art_…`), such as one returned by an approved `local_pick_file`, or a relative path under the target’s approved root. The workspace file name must end in `.epub`. |
| `query` | Yes | Literal phrase, up to 200 characters. Searches ignore case and collapse runs of whitespace; punctuation is literal. |
| `limit` | No | Maximum number of excerpts, from 1 to 10; default 5. |

```json
{ "targetId": "books", "file": "shelf/railway.epub", "query": "night train", "limit": 3 }
```

## Results and coverage

The result includes `targetId`, the workspace file `name`, and `packageMember`,
the primary OPF path inside the EPUB. `matches` are returned in spine order.
Each match has a 1-based `spineIndex`, an archive `member` path, a `chapter`
label (first nonempty body heading, then document title, otherwise `null`), and
an `excerpt` containing the match and up to 80 characters of context on either
side. These locations identify spine documents; labels do not establish
print chapter numbers or page numbers.

`coverage.spineEntries` counts all entries in the primary spine, including
nonlinear entries. `scanned` counts XHTML entries searched, including empty
bodies. `skippedUnsupported` counts other spine media types. `skippedSize`
counts XHTML entries above 2 MiB, and `skippedBudget` counts XHTML entries that
would exceed the 80-document or 16 MiB cumulative chapter scan budget.
`matchesTruncated` means more matches were found in the scanned text than the
tool returned; a skipped entry might contain other matches regardless of this
flag. The tool continues checking coverage after reaching the excerpt limit.

The search follows the primary OPF manifest and spine; it has no
all-files fallback. It searches XHTML body text, omitting scripts, styles,
embedded objects, foreign elements and subtrees with a `hidden` attribute.
CSS is not applied. There is no OCR, no Calibre library access, and no
alternate-rendition or manifest-fallback traversal.

## Limits and failures

- The workspace input must be smaller than 16 MiB. A read at that boundary
  may be a prefix of a larger workspace file, so the tool rejects it.
- Archives must have a valid EPUB mimetype entry and a single-disk ZIP with
  stored or deflated members. The tool checks archive structure, rejects
  unsafe paths, conflicting or duplicate headers, and symlinks, and limits
  the directory to 4,096 members and 128 MiB of declared expanded data.
  It verifies the size and checksum of each member it reads.
- The container and OPF each have a 2 MiB limit. A malformed package or any
  malformed XHTML document selected for scanning fails the call. XML is
  depth- and node-limited; DTDs and entities declared by them are rejected.
  A bare `<!DOCTYPE html>` is allowed in XHTML.
- Archive members are never extracted. Only the container, primary OPF,
  EPUB mimetype marker and bounded spine XHTML members are read. Remote
  references cannot be used as paths to those members. Links, media and
  stylesheets are not followed or loaded, and HTML and scripts are not
  executed.
- The parser runs with a ten-second timeout and a bounded response. Its
  staging directory is private and removed after the call.
