# `local_pick_file`

Ask the owner to pick one file for a granted workspace target. The call
does not block: it records (or re-checks) a pending request and returns
immediately. Only the signed-in owner can approve a request, in the
dashboard under **Requests** (the bell in the top bar), by picking a file
there. A caller can never approve its own request.

- **Effect:** `read` (it only opens a pending owner request and
  discloses nothing; the dashboard administrator separately approves any
  disclosure of a file)
- **Scope:** `workspace` targets only (see `HOME_TOOLS` in
  `src/home/contract.ts`), and only targets granted to the caller for
  this tool. Because the effect is `read`, a viewer key with this exact
  grant may open a request; approval is rechecked against the gateway's
  current policy for this tool and target.
- **Downloads need a separate grant:** an approved pick only releases
  the artifact id to the requesting caller. Reading the file's contents
  afterwards additionally requires a `local_read_artifact` grant for the
  same target (checked when that tool runs); approval here does not
  grant download access.

## Input

| Field      | Type   | Required | Meaning |
| ---------- | ------ | -------- | ------- |
| `targetId` | string | yes      | Gateway id of a workspace target the caller is allowed to use, for example `desk-files`. Use `home_list_devices` to discover ids. |
| `message`  | string | yes      | Short, friendly explanation shown to the owner with the request, for example `Please pick Maya's invoice PDF.` At most 300 characters after trimming. |

There are no other inputs. In particular, callers cannot pass a file
path, a file name, a URL or origin, an artifact or request id, or any
approval field (`approved`, `approve`, `autoApprove`, …): anything other
than `targetId` and `message` is rejected before the workspace service is
touched, and the caller can therefore never auto-approve its own request
or reach a file by path. An unknown, ungranted or non-workspace
`targetId` fails without creating a request.

## Waiting result

If no approved file is ready yet, the call returns immediately (it never
blocks waiting for the owner):

```json
{
  "targetId": "desk-files",
  "status": "waiting",
  "requestId": "req-42",
  "message": "Waiting for the owner to pick a file under Requests in the dashboard. Submit this same targetId and message again later to check whether a file was approved."
}
```

`requestId` identifies the pending request. Tell the user to open
**Requests** in the gateway dashboard (the bell in the top bar; **See all**
opens the full list) and pick the file there.

## Checking again (polling)

To check whether the owner has approved a file, submit this tool again
with the **exact same `targetId` and `message`**. The gateway's shared
workspace service de-duplicates the pending request for that
caller/target/message instead of creating a second one, and the repeat
call returns the same `requestId` while still waiting. Changing the
message asks for a different request, so keep the wording identical when
polling. Requests expire 24 hours after they are created (the gateway's
default retention); after expiry a repeat call creates a fresh request.

## Approved result

Once the owner has picked a file, the repeat call returns only the
artifact's public fields — never a path, root or origin:

```json
{
  "targetId": "desk-files",
  "status": "approved",
  "artifactId": "art-7",
  "name": "invoice.pdf",
  "size": 4321
}
```

- `artifactId` is the opaque id to use with a separately scoped read
  tool (for example `local_read_artifact`). There is no path input to
  those tools either.
- `name` is the picked file's display name only.
- `size` is the file size in bytes.

The picked file itself stays in gateway-managed workspace storage. It is
not placed at a caller-visible path and is only ever retrieved by
`artifactId`, through a tool whose own grant covers this workspace
target, by the same caller it was picked for. The artifact id resolves
for 24 hours from approval (the gateway's default retention); after that
it expires and a new request is needed. (If the owner instead approves a
path relative to the workspace target's configured root, the file stays
where it is mounted and the artifact references it under the same
rules.)

## Limits and failures

- `message` is required, must be non-empty after trimming, and is
  rejected (never truncated) above 300 characters.
- Only workspace targets granted to the caller for `local_pick_file`
  can be named; anything else fails (`unavailable`) with no request
  created.
- If the workspace service is not attached, the call fails
  (`unavailable`, "This workspace is not configured.").
- A malformed service result fails generically (`unavailable`); extra
  service fields such as paths or origins are stripped, never returned.
- Service failures propagate as errors; no waiting or approved result is
  invented.

## Example

```json
{ "targetId": "desk-files", "message": "Please pick the invoice PDF." }
```

Then, to check again, submit exactly the same object.
