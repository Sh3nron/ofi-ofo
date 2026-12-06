# `local_repo_review`

Reviews one configured Git checkout read-only: it returns bounded
`git status --porcelain` entries plus bounded staged and unstaged diffs for
tracked paths. It is a read tool (`effect: "read"`), scoped to a single
repository target (`kind: "repo"` in the home config). The checkout root
comes only from that target's configuration — **callers cannot supply,
override or escape it**: there is no root, path-to-root or repository
argument, only `targetId` and an optional selection of relative paths
inside the checkout.

The only commands ever run are fixed-argument `git status` and `git diff`
invocations (see *Security properties*). There is no checkout, fetch,
network access, commit, stash or any other Git command, and no shell.

## Inputs

| Field      | Type     | Required | Description                                                                 |
| ---------- | -------- | -------- | --------------------------------------------------------------------------- |
| `targetId` | string   | yes      | Id of a configured repository target (`kind: "repo"`).                      |
| `paths`    | string[] | no       | Strict repository-relative paths scoping the review (see below).           |

The schema is closed and that is enforced **at runtime**, not just in the
advertised schema: any argument key other than `targetId` and `paths`
(a `root`, `command`, `cwd`, …) — or a non-object argument — is rejected
before git runs, even if a transport forgets to validate the schema.

### `paths` selection

- Each entry must be a strict repository-relative path: non-empty, no
  absolute paths, no `..`, `.` or empty segments, no backslashes, no
  leading `-`, `!`, `:` or `~`, and no glob or pathspec-magic characters
  (`*`, `?`, `[`, `]`, `{`, `}`, `:(`). Anything else is rejected before
  git runs. A directory path is allowed and selects everything under it.
- At most 20 paths; duplicates are removed.
- Selected paths scope the status (only changes under them are listed) and
  select which tracked paths get diffs.
- Sensitive-named paths (`.env*`, `.envrc`, `.netrc`, `.npmrc`,
  `credentials*`, `id_rsa*`/`id_ed25519*`/`id_ecdsa*`/`id_dsa*`,
  `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.keystore`, `*.kdbx`, and anything
  under `.git/`) cannot be selected at all: naming one rejects the call.
- Omitting `paths` reviews the whole checkout: status for everything, and
  diffs for the first changed tracked paths within the bounds below.

## Result

```json
{
  "targetId": "repo1",
  "requestedPaths": ["src/a.txt"],
  "clean": false,
  "entries": [
    {
      "path": "src/a.txt",
      "status": "MM",
      "staged": true,
      "unstaged": true,
      "untracked": false,
      "conflicted": false,
      "originalPath": null
    }
  ],
  "count": 1,
  "diffs": [
    {
      "path": "src/a.txt",
      "staged": "diff --git a/src/a.txt b/src/a.txt\n…",
      "unstaged": "diff --git a/src/a.txt b/src/a.txt\n…",
      "truncated": false
    }
  ],
  "complete": true,
  "incomplete": false,
  "truncated": false,
  "warnings": []
}
```

- `entries[].path` is always relative to the configured checkout root.
  Absolute local paths never appear anywhere in the result.
- `entries[].status` is the two-letter porcelain XY code. `staged` means
  the index side differs from `HEAD`; `unstaged` means the worktree side
  differs from the index. `originalPath` is set for staged renames/copies.
- `clean` is true when the (possibly scoped) status lists no entries.
- `diffs` has one entry per tracked path that was diffed, in status order.
  `staged`/`unstaged` hold the `git diff --cached` / `git diff` output for
  that path, or `null` when that side has no change (or could not be read).
- `complete` / `incomplete` report whether the review covered everything
  it set out to cover. The review is incomplete when a bound truncated it,
  when the serialized-size bound (below) shed diff data,
  the deadline stopped it, status entries could not be parsed, a diff
  failed, or sensitive/symlinked/conflicted paths were listed without
  diffs. `truncated` specifically means a size/count bound cut the result
  short. `warnings` explains each case in generic terms.
- Untracked files appear as `??` entries with `untracked: true` and are
  **never** diffed: their bodies are not read. A warning notes this
  whenever untracked entries are present.

## Bounds

| Bound                              | Value                                             |
| ---------------------------------- | ------------------------------------------------- |
| Overall time                       | 10 seconds                                        |
| `paths` accepted                   | 20                                                |
| Status entries returned            | 200                                               |
| Status output read                 | 64 KiB                                            |
| Paths diffed                       | 20                                                |
| One diff (staged or unstaged)      | 64 KiB                                            |
| All diffs combined                 | 128 KiB                                           |
| Path length                        | 1,024 characters                                  |
| Serialized result (final JSON)     | 224 KiB internal budget (gateway limit 256 KiB)   |

Each git invocation also receives the remaining time budget and its byte
cap as its `exec` timeout/output limit. A diff larger than its cap is cut
at the cap and flagged (`diffs[].truncated`, plus the global `truncated`).
Binary files show git's usual "Binary files differ" placeholder; raw
binary content is never returned.

The raw caps above do **not** by themselves bound the JSON the gateway
serializes: escaping expands control and quote characters several-fold
(one raw `\x01` byte becomes the six bytes `\u0001`), and long pathnames
repeat across up to 200 entries and again in `requestedPaths`. So the
finished result is measured as serialized JSON and, if it exceeds the
224 KiB internal budget (safely under the gateway's 256 KiB discard
limit), data is shed — preferring to retain status — in this order:
trailing diff texts (`unstaged` before `staged`, last diff entry first),
then whole trailing diff entries, then trailing status entries. Shed diff
entries are flagged `truncated` and a "Some diffs were omitted to fit the
result size limit" warning is added; the global `truncated`/`incomplete`
flags are set either way. Status entries are therefore retained in full
whenever possible, and only a prefix is shed if the pathnames alone bust
the budget.

## Security properties

- **Configured root only.** The root is taken from the `repo` target
  resolved through the home contract (`requireTarget` with kind `repo`).
  There is no caller input for a root, repository URL or ref-range, and the
  schema rejects additional properties. Configure the checkout's real
  path: a root that is a symlink, resolves through a symlink, is not a
  directory, or is the filesystem root is refused with a generic error.
- **Fixed, read-only argv.** Every invocation is exactly:

  ```sh
  git --no-optional-locks -c core.fsmonitor=false -C <configured-root> --literal-pathspecs status --porcelain=v1 -z --untracked-files=all -- <paths…>
  git --no-optional-locks -c core.fsmonitor=false -C <configured-root> --literal-pathspecs diff [--cached] --no-ext-diff --no-textconv --no-color -- <path>
  ```

  `--no-optional-locks` keeps status/diff from taking or refreshing the
  index lock. `-c core.fsmonitor=false` overrides repository config so a
  configured fsmonitor helper program is never executed, and
  `--no-ext-diff` / `--no-textconv` stop `diff.external` and textconv
  drivers from running. `--literal-pathspecs` plus a literal `--` before
  every pathspec means paths are never patterns. No shell is involved.
- **Strict relative selection.** Caller paths are validated as described
  above before git runs; git-returned paths are re-validated to be
  contained relative paths before they are returned or diffed.
- **Symlinks are not followed into diffs.** The root must not be a symlink
  (see above), and a path whose components under the root include a
  symlink is listed by name only, without a diff.
- **Secrets are not diffed.** Caller-selected sensitive paths are rejected
  outright. Sensitive-named tracked paths found by a whole-checkout review
  are listed by name only — their contents never enter the result — and a
  rename from a sensitive name is likewise withheld. Untracked files are
  always name-only, whatever their name.
- **Conflicts are listed, not diffed.** Unmerged entries are reported with
  `conflicted: true` and no diff, rather than risking a combined-diff dump.
- **Bounded everything.** Time, status bytes, entries, diffed paths, per-
  diff bytes, total diff bytes and caller path count/length are capped as
  listed above, and early stops are reported rather than hidden.
- **No path or error leakage.** Results contain only checkout-relative
  paths. Failures (missing checkout, not a git repository, git errors,
  timeouts) return generic messages; git's stderr — which routinely embeds
  the absolute checkout path — is never propagated.
- **Closed arguments at runtime.** Unknown argument keys are rejected by
  the tool itself before any git invocation, matching the advertised
  `additionalProperties: false` schema; there is no ignored-field channel
  for smuggling a root, command or ref past validation.
- **Serialized result bounded.** The final JSON is measured and kept within
  a 224 KiB internal budget (gateway limit: 256 KiB) by shedding diff data
  before status data, as described under *Bounds*, so a maximally escaped
  diff or a list of maximal-length pathnames cannot make the gateway
  discard the whole review as `too_large`.

## Example calls

Whole checkout (status plus diffs for the first changed tracked paths):

```json
{ "targetId": "repo1" }
```

Selected paths only:

```json
{ "targetId": "repo1", "paths": ["src/a.txt", "docs"] }
```

## Limitations

- The configured root should be the checkout (worktree) root itself. A
  bare repository has no worktree status and is reported as unavailable.
  If the root is a subdirectory of a larger checkout, changes outside it
  cannot be reviewed: paths are interpreted relative to the configured
  root and git-relative entries pointing outside it are skipped as
  malformed (marked incomplete).
- Untracked file contents are never returned, by design. To review a new
  file's contents, track it (`git add`) first and review it as a staged
  path in a checkout you control.
- Without `paths`, diffs are taken in status order up to the bounds; a
  very dirty checkout should be reviewed with an explicit `paths`
  selection instead of relying on the first 20 diffed paths.
- Rename detection follows git's defaults (including repository config);
  with an explicit `paths` selection, a rename may be reported as a
  deletion plus an addition rather than a rename, because git's rename
  detection hardens under pathspec scoping.
- Non-UTF-8 file names are decoded by the exec layer and may be mangled;
  paths longer than 1,024 characters are skipped and marked incomplete.
- In extreme cases (for example 200 entries with ~1,000-character,
  quote-heavy pathnames) even the status list alone can exceed the
  serialized budget; trailing entries are then shed after all diff data,
  retaining a prefix of the status with `truncated: true`. Scope the
  review with `paths` to avoid this.
- This tool reports the state of the checkout at call time; it does not
  watch for changes between calls.
