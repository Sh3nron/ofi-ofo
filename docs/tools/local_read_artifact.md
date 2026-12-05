# `local_read_artifact`

Read one bounded chunk of a workspace artifact by `artifactId` only.
Files enter the gateway workspace when the owner picks one for a
`local_pick_file` request (or a tool publishes one); they are then read
back exclusively by the opaque id returned for that caller — never by
path.

- **Effect:** `read`
- **Scope:** `workspace` targets only (see `HOME_TOOLS` in
  `src/home/contract.ts`), and only targets granted to the caller for
  this tool. Reading an artifact therefore requires a separate
  `local_read_artifact` grant for the same target as the
  `local_pick_file` grant that produced the artifact id: owner approval
  of a pick releases the id, but it does not by itself grant download
  access. The artifact must also belong to the same caller and the same
  target it was created for.

## Input

| Field        | Type    | Required | Meaning |
| ------------ | ------- | -------- | ------- |
| `targetId`   | string  | yes      | Gateway id of a workspace target the caller is allowed to use. |
| `artifactId` | string  | yes      | Opaque id previously returned to this caller for this target, for example by an approved `local_pick_file` call. |
| `offset`     | integer | no       | Decoded bytes already read; start of this chunk. Default `0`. |
| `maxBytes`   | integer | no       | Decoded bytes to return in this chunk. Default and maximum `65536` (64 KiB). |

There are no other inputs. In particular, callers cannot pass a path, a
file name or a URL: anything other than the fields above is rejected,
and an artifact id belonging to another caller or another target fails
with the same generic error as a missing id, so ids cannot be probed
across callers.

## Result

```json
{
  "targetId": "desk-files",
  "artifactId": "art-123",
  "name": "invoice.pdf",
  "size": 4321,
  "offset": 0,
  "data": "<base64-encoded chunk>",
  "nextOffset": 64,
  "eof": false
}
```

- `data` is the base64 encoding of the decoded bytes
  `offset … nextOffset`.
- `nextOffset` is `offset + (decoded bytes in data)`. Submit it as the
  next call's `offset`.
- `eof` is true once `nextOffset` reaches `size`. An `offset` exactly
  equal to `size` returns an empty chunk with `eof: true`; an offset
  beyond `size` fails (`invalid`) instead of returning empty data.
- `size` is the artifact's current size in bytes. For artifacts picked
  from a mounted workspace root this is the mounted file's size at read
  time (see below).

## Limits and failures

- One call returns at most 64 KiB of decoded bytes, regardless of
  `maxBytes` requests above that (such requests are rejected).
- Stored artifacts are capped at 16 MiB when they are published or
  uploaded through the dashboard. Artifacts picked from a mounted root
  are referenced where they lie; chunked reads still bound each call.
- Artifacts expire after the gateway's bounded retention window (24
  hours from publication or approval by default); afterwards the id
  stops resolving (`unavailable`).
- Unknown, ungranted or non-workspace targets fail before any read. A
  caller that holds `local_pick_file` for a target but no
  `local_read_artifact` grant for it gets no targets for this tool and
  cannot download, even for an artifact id it legitimately received.
- Missing, expired and other callers' artifact ids all fail with the
  same generic `unavailable` error.
- If the workspace service is not attached, the call fails
  (`unavailable`, "This workspace is not configured.").

## Mounted files

When the owner approves a request by picking a file under a workspace
target's configured root, the artifact references that mounted file.
Each read revalidates the path: it must stay under the target's root as
configured at approval time, and no component may be a symlink — a file
swapped for a symlink after approval stops resolving instead of being
followed.

## Example

```json
{ "targetId": "desk-files", "artifactId": "art-123", "offset": 64, "maxBytes": 65536 }
```
