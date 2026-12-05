import { lstat, realpath } from "node:fs/promises"
import path from "node:path"
import type { ExecResult, ToolContext, ToolDefinition } from "../types.ts"
import {
  ToolInputError,
  assertObject,
  list,
  schema,
  str,
  stringProperty,
} from "../tools/validate.ts"
import { HomeToolError, requireHome, requireTarget } from "./contract.ts"

/**
 * Bounds for a single `local_repo_review` call. The repository can be
 * arbitrarily dirty, so every part of the review is capped: how much status
 * output is read, how many entries are returned, how many paths are diffed,
 * how many diff bytes are returned in total, how long the whole call may
 * run, and — separately, at the end — the size of the final serialized JSON.
 * Raw byte caps do not bound JSON size (a control character is one raw byte
 * but up to six bytes (`\uXXXX`) once escaped, and a 1,024-character path
 * repeated across 200 entries multiplies likewise), so the finished result
 * is measured as JSON and diff data is shed until it fits well under the
 * gateway's 256 KiB result cap. When any bound stops the review early the
 * result says so (`truncated` / `incomplete`) instead of claiming the
 * repository was fully reviewed.
 */
export const LOCAL_REPO_REVIEW_DEADLINE_MS = 10_000
export const LOCAL_REPO_REVIEW_MAX_PATHS = 20
export const LOCAL_REPO_REVIEW_MAX_STATUS_ENTRIES = 200
export const LOCAL_REPO_REVIEW_STATUS_MAX_BYTES = 64 * 1024
export const LOCAL_REPO_REVIEW_MAX_DIFF_PATHS = 20
export const LOCAL_REPO_REVIEW_MAX_DIFF_BYTES = 64 * 1024
export const LOCAL_REPO_REVIEW_MAX_TOTAL_DIFF_BYTES = 128 * 1024
export const LOCAL_REPO_REVIEW_MAX_PATH_LENGTH = 1024
/** Internal serialized-result budget, with margin under the gateway's 256 KiB cap. */
export const LOCAL_REPO_REVIEW_MAX_RESULT_BYTES = 224 * 1024

const MAX_TARGET_ID_LENGTH = 200
const UNAVAILABLE_TARGET_MESSAGE = "That repository target is not available."
const TIMEOUT_MESSAGE = "That repository review timed out."
const TRUNCATED_WARNING =
  "The review was truncated at a size or count limit, so some changes or diffs may be missing."
const DIFFS_SHED_WARNING =
  "Some diffs were omitted to fit the result size limit."

interface RepoEntry {
  /** Path relative to the configured repository root, never absolute. */
  path: string
  /** The two porcelain XY status codes, e.g. `" M"`, `"MM"`, `"??"`. */
  status: string
  /** True when the index (staged) side of the entry differs from HEAD. */
  staged: boolean
  /** True when the worktree side of the entry differs from the index. */
  unstaged: boolean
  /** True for untracked (`??`) entries. Their bodies are never read. */
  untracked: boolean
  /** True for unmerged entries; conflicted paths are never diffed. */
  conflicted: boolean
  /** Previous path for staged renames/copies, relative, or null. */
  originalPath: string | null
}

interface RepoDiff {
  path: string
  /** Staged (`git diff --cached`) diff text, or null when there is none. */
  staged: string | null
  /** Unstaged (`git diff`) diff text, or null when there is none. */
  unstaged: string | null
  /** True when either diff was cut at the per-diff byte cap. */
  truncated: boolean
}

interface GitRun {
  code: number
  stdout: string
  timedOut: boolean
}

/**
 * Path names whose tracked contents are never returned. The repository owner
 * configuring a target does not make this tool a safe channel for secrets:
 * a diff of `.env`, a private key or a credential file would put the secret
 * straight into a caller-visible (possibly cloud-model-visible) result, so
 * such paths are listed by name only and their diffs are withheld. Matching
 * is on the lower-cased basename (plus any `.git` segment), so it applies in
 * every directory.
 */
const SENSITIVE_BASENAMES = new Set([
  ".envrc",
  ".netrc",
  ".npmrc",
  "credentials",
])
const SENSITIVE_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".keystore",
  ".kdbx",
])

function isSensitivePath(repoPath: string): boolean {
  const segments = repoPath.split("/").map((segment) => segment.toLowerCase())
  if (segments.includes(".git")) return true
  const base = segments[segments.length - 1] ?? ""
  if (base === ".env" || base.startsWith(".env.")) return true
  if (base.startsWith("credentials.")) return true
  if (SENSITIVE_BASENAMES.has(base)) return true
  if (/^id_(rsa|ed25519|ecdsa|dsa)(\.|$)/.test(base)) return true
  return SENSITIVE_EXTENSIONS.has(path.posix.extname(base))
}

/**
 * Validate one caller-supplied path. Only strict repository-relative paths
 * are accepted: no absolute paths, no `..` or empty/dot segments, no
 * backslashes, no leading `-`/`!`/`:`/`~/`, and no pathspec magic or glob
 * characters (`*`, `?`, `[`, `]`, `{`, `}`, `:(`). The diff/status calls also
 * pass `--literal-pathspecs`, so even a path that slipped past this check
 * could not act as a pattern — but the strictness here is deliberate
 * defence in depth, and it means a caller can never address anything
 * outside the configured checkout.
 */
function validateRelativePath(value: unknown): string {
  const fail = (): never => {
    throw new ToolInputError("paths must be strict relative paths within the repository")
  }
  if (typeof value !== "string") fail()
  const relative = (value as string).trim()
  if (
    !relative ||
    relative.length > LOCAL_REPO_REVIEW_MAX_PATH_LENGTH ||
    /[\x00-\x1f\x7f]/.test(relative)
  ) {
    fail()
  }
  if (
    relative.includes("\\") ||
    path.posix.isAbsolute(relative) ||
    path.win32.isAbsolute(relative) ||
    relative.startsWith("-") ||
    relative.startsWith(":") ||
    relative.startsWith("!") ||
    relative.startsWith("~") ||
    relative.includes(":(") ||
    /[*?[\]{}]/.test(relative)
  ) {
    fail()
  }
  const segments = relative.split("/")
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    fail()
  }
  return relative
}

const ALLOWED_INPUT_KEYS = new Set(["targetId", "paths"])

/**
 * The advertised schema is closed (`additionalProperties: false`); enforce
 * that at runtime too, not just in the schema document. Any key other than
 * `targetId`/`paths` — string- or symbol-keyed, present or not — is rejected
 * before anything is read beyond the arguments themselves, so a caller
 * cannot smuggle a root, command, ref or any other field past validation
 * even if a transport forgets to validate against the schema. The offending
 * key is never echoed into the error message.
 */
function assertClosedInput(input: Record<string, unknown>): Record<string, unknown> {
  const args = assertObject(input)
  for (const key of Reflect.ownKeys(args)) {
    if (typeof key !== "string" || !ALLOWED_INPUT_KEYS.has(key)) {
      throw new ToolInputError("arguments must contain only targetId and paths")
    }
  }
  return args
}

function parseRequestedPaths(input: Record<string, unknown>): string[] {
  const raw = list(input, "paths", {
    required: false,
    max: LOCAL_REPO_REVIEW_MAX_PATHS,
  })
  const seen = new Set<string>()
  const paths: string[] = []
  for (const item of raw) {
    const relative = validateRelativePath(item)
    if (isSensitivePath(relative)) {
      throw new ToolInputError("paths must not target sensitive files")
    }
    if (!seen.has(relative)) {
      seen.add(relative)
      paths.push(relative)
    }
  }
  return paths
}

/** Porcelain paths come from the repository itself; accept only contained ones. */
function isSafeReturnedPath(repoPath: string): boolean {
  if (
    !repoPath ||
    repoPath.length > LOCAL_REPO_REVIEW_MAX_PATH_LENGTH ||
    repoPath.includes("\0") ||
    path.posix.isAbsolute(repoPath) ||
    path.win32.isAbsolute(repoPath)
  ) {
    return false
  }
  return repoPath
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..")
}

/**
 * Parse `git status --porcelain=v1 -z` output. With `-z` entries are
 * NUL-terminated, quoting is off, and a rename/copy is emitted as
 * `XY <new-path>\0<old-path>\0` (source and destination swapped relative to
 * the human format). Parsing stops at the entry cap instead of materialising
 * a huge listing; anything malformed stops parsing and is reported through
 * the caller's generic incomplete flag rather than raw error text.
 */
function parsePorcelainZ(stdout: string): {
  entries: RepoEntry[]
  malformed: boolean
  entryLimitHit: boolean
} {
  const entries: RepoEntry[] = []
  let malformed = false
  let entryLimitHit = false
  const tokens = stdout.split("\0")
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index] ?? ""
    if (token === "") {
      index += 1
      continue
    }
    if (token.length < 4 || token[2] !== " ") {
      malformed = true
      break
    }
    const status = token.slice(0, 2)
    if (![...status].every((code) => " MADRCTU?!".includes(code))) {
      malformed = true
      break
    }
    // Ignored files are not requested; skip defensively if one appears.
    if (status === "!!") {
      index += 1
      continue
    }
    const repoPath = token.slice(3)
    let originalPath: string | null = null
    let consumed = 1
    if (status.includes("R") || status.includes("C")) {
      const original = tokens[index + 1]
      if (original === undefined || original === "") {
        malformed = true
        break
      }
      originalPath = original
      consumed = 2
    }
    if (
      !isSafeReturnedPath(repoPath) ||
      (originalPath !== null && !isSafeReturnedPath(originalPath))
    ) {
      malformed = true
      break
    }
    const conflicted =
      status[0] === "U" || status[1] === "U" || status === "AA" || status === "DD"
    entries.push({
      path: repoPath,
      status,
      staged: status[0] !== " " && status[0] !== "?" && status[0] !== "!",
      unstaged: status[1] !== " " && status[1] !== "?" && status[1] !== "!",
      untracked: status === "??",
      conflicted,
      originalPath,
    })
    index += consumed
    if (entries.length > LOCAL_REPO_REVIEW_MAX_STATUS_ENTRIES) {
      entryLimitHit = true
      break
    }
  }
  return { entries, malformed, entryLimitHit }
}

function sliceToBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8")
  if (bytes.byteLength <= maxBytes) return text
  return bytes.subarray(0, maxBytes).toString("utf8")
}

/**
 * True when any existing component of `relative` under `root` is a symlink.
 * A missing component (a deleted tracked file, say) ends the walk: nothing
 * beyond it can be followed into the worktree. Diffs are withheld for such
 * paths, because git would otherwise read through the link.
 */
async function hasSymlinkComponent(root: string, relative: string): Promise<boolean> {
  let current = root
  for (const segment of relative.split("/")) {
    current = path.join(current, segment)
    let entryStat
    try {
      entryStat = await lstat(current)
    } catch {
      return false
    }
    if (entryStat.isSymbolicLink()) return true
  }
  return false
}

function nowMs(ctx: ToolContext): number {
  try {
    const value = typeof ctx.now === "function" ? ctx.now() : Date.now()
    return Number.isFinite(value) ? value : Date.now()
  } catch {
    return Date.now()
  }
}

export const tool: ToolDefinition = {
  name: "local_repo_review",
  title: "Review a local Git repository",
  description:
    "Read-only review of one configured Git repository target: returns bounded `git status --porcelain` entries " +
    "(paths relative to the configured checkout) together with bounded staged and unstaged diffs for tracked paths. " +
    "The repository root comes only from the configured target — callers cannot supply or override an absolute path. " +
    "Pass `paths` (strict repository-relative paths) to scope the review and diff exactly those paths; without " +
    "`paths`, status covers the whole checkout and diffs are taken for the first changed tracked paths within the bounds. " +
    "Untracked files are listed by name only and their contents are never returned, and sensitive-named or symlinked " +
    "paths are listed without diffs. Only fixed read-only `git status`/`git diff` commands run (no checkout, fetch or " +
    "any other command), with fsmonitor, external diff and textconv disabled so repository config cannot execute helpers. " +
    "Unknown arguments are rejected, and the serialized result is bounded under the gateway size limit by shedding diff data first.",
  effect: "read",
  tags: ["repo"],
  inputSchema: schema(
    {
      targetId: stringProperty(
        "Configured repository target id from the home targets. Only targets of kind repo can be used; there is deliberately no way for a caller to supply a repository path.",
        { maxLength: MAX_TARGET_ID_LENGTH }
      ),
      paths: {
        type: "array",
        description:
          "Optional strict repository-relative paths (no absolute paths, no `..`, no globs or pathspec magic) to scope the status and select which tracked paths get staged/unstaged diffs. Sensitive-named paths (for example `.env` files, private keys, `.git` internals) cannot be selected. Omit to review the whole checkout, with diffs bounded to the first changed tracked paths.",
        items: {
          type: "string",
          minLength: 1,
          maxLength: LOCAL_REPO_REVIEW_MAX_PATH_LENGTH,
        },
        maxItems: LOCAL_REPO_REVIEW_MAX_PATHS,
      },
    },
    ["targetId"]
  ),
  async run(ctx: ToolContext, input: Record<string, unknown>) {
    const args = assertClosedInput(input)
    const targetId = str(args, "targetId", { max: MAX_TARGET_ID_LENGTH })
    const requestedPaths = parseRequestedPaths(args)

    const home = requireHome(ctx.home)
    const target = requireTarget(home, targetId, "repo")

    if (typeof ctx.exec !== "function") {
      throw new HomeToolError("unavailable", "This home tool is not configured.")
    }

    // The configured root is admin-supplied, so it is canonicalised once with
    // realpath and must already be that canonical path: a root that is (or
    // resolves through) a symlink, or the filesystem root itself, is refused.
    // Everything git is asked about is then addressed under this root, and
    // the root never appears in the result or in any error message.
    let root: string
    try {
      if (typeof target.root !== "string" || !target.root.trim()) {
        throw new Error("repository target has no root")
      }
      const configuredRoot = path.resolve(target.root)
      if (configuredRoot === path.parse(configuredRoot).root) {
        throw new Error("repository target must be a specific directory")
      }
      const rootStat = await lstat(configuredRoot)
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        throw new Error("repository target must be a directory without symlinks")
      }
      root = await realpath(configuredRoot)
      if (root !== configuredRoot || root === path.parse(root).root) {
        throw new Error("repository target must be a specific directory without symlinks")
      }
    } catch {
      throw new HomeToolError("unavailable", UNAVAILABLE_TARGET_MESSAGE)
    }

    const deadline = nowMs(ctx) + LOCAL_REPO_REVIEW_DEADLINE_MS
    let deadlineHit = false

    // Fixed git invocation shape for every call. `--no-optional-locks`
    // keeps status/diff from taking the index lock or refreshing it,
    // `-c core.fsmonitor=false` stops repository config from running an
    // fsmonitor helper program, and `--literal-pathspecs` (plus explicit
    // `--` before every pathspec and `--no-ext-diff`/`--no-textconv` on
    // diffs) stops both caller paths and repository config from turning a
    // read into pattern matching or helper execution. No shell is involved:
    // `ctx.exec` receives this exact argv. stderr is never propagated,
    // because git errors routinely embed the local checkout path.
    const gitPrefix: readonly string[] = [
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "-C",
      root,
      "--literal-pathspecs",
    ]

    const runGit = async (args: string[], maxBytes: number): Promise<GitRun | null> => {
      const remainingMs = deadline - nowMs(ctx)
      if (remainingMs <= 0) {
        deadlineHit = true
        return null
      }
      let result: ExecResult
      try {
        result = await ctx.exec("git", args, {
          timeoutMs: Math.min(remainingMs, LOCAL_REPO_REVIEW_DEADLINE_MS),
          maxBytes,
        })
      } catch {
        return { code: -1, stdout: "", timedOut: false }
      }
      if (!result || typeof result !== "object") {
        return { code: -1, stdout: "", timedOut: false }
      }
      return {
        code: typeof result.code === "number" ? result.code : -1,
        stdout: typeof result.stdout === "string" ? result.stdout : "",
        timedOut: result.timedOut === true,
      }
    }

    // --- Status ------------------------------------------------------------
    const statusRun = await runGit(
      [
        ...gitPrefix,
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--",
        ...requestedPaths,
      ],
      LOCAL_REPO_REVIEW_STATUS_MAX_BYTES
    )
    if (statusRun === null || statusRun.timedOut) {
      throw new HomeToolError("timeout", TIMEOUT_MESSAGE)
    }
    if (statusRun.code !== 0) {
      throw new HomeToolError("unavailable", UNAVAILABLE_TARGET_MESSAGE)
    }

    let truncated = false
    if (
      Buffer.byteLength(statusRun.stdout, "utf8") >= LOCAL_REPO_REVIEW_STATUS_MAX_BYTES
    ) {
      // The exec capture was capped; the entry list may be a prefix.
      truncated = true
    }
    const parsed = parsePorcelainZ(statusRun.stdout)
    const entries = parsed.entries.slice(0, LOCAL_REPO_REVIEW_MAX_STATUS_ENTRIES)
    if (parsed.entryLimitHit) truncated = true

    // --- Diff selection ------------------------------------------------------
    // Untracked entries are never diffed (their bodies are not read), and
    // sensitive, conflicted or symlinked paths are listed without diffs.
    // With no caller selection, diffs come from the changed tracked entries
    // themselves, in status order, within the path/byte bounds below.
    let sensitiveSkipped = false
    let conflictSkipped = false
    let symlinkSkipped = false
    let diffFailed = false

    const eligible = entries.filter((entry) => {
      if (entry.untracked) return false
      if (
        isSensitivePath(entry.path) ||
        (entry.originalPath !== null && isSensitivePath(entry.originalPath))
      ) {
        sensitiveSkipped = true
        return false
      }
      if (entry.conflicted) {
        conflictSkipped = true
        return false
      }
      return true
    })

    const diffs: RepoDiff[] = []
    let totalDiffBytes = 0
    let diffPathsAttempted = 0

    for (const entry of eligible) {
      if (!entry.staged && !entry.unstaged) continue
      if (diffPathsAttempted >= LOCAL_REPO_REVIEW_MAX_DIFF_PATHS) {
        truncated = true
        break
      }
      if (totalDiffBytes >= LOCAL_REPO_REVIEW_MAX_TOTAL_DIFF_BYTES) {
        truncated = true
        break
      }
      if (await hasSymlinkComponent(root, entry.path)) {
        symlinkSkipped = true
        continue
      }

      diffPathsAttempted += 1
      const diffEntry: RepoDiff = {
        path: entry.path,
        staged: null,
        unstaged: null,
        truncated: false,
      }
      let stop = false

      for (const kind of ["staged", "unstaged"] as const) {
        const wanted = kind === "staged" ? entry.staged : entry.unstaged
        if (!wanted) continue
        if (totalDiffBytes >= LOCAL_REPO_REVIEW_MAX_TOTAL_DIFF_BYTES) {
          truncated = true
          stop = true
          break
        }
        const cap = Math.min(
          LOCAL_REPO_REVIEW_MAX_DIFF_BYTES,
          LOCAL_REPO_REVIEW_MAX_TOTAL_DIFF_BYTES - totalDiffBytes
        )
        if (cap <= 0) {
          truncated = true
          stop = true
          break
        }
        const diffRun = await runGit(
          [
            ...gitPrefix,
            "diff",
            ...(kind === "staged" ? ["--cached"] : []),
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--",
            entry.path,
          ],
          cap
        )
        if (diffRun === null) {
          // Deadline reached; keep what was collected and stop diffing.
          stop = true
          break
        }
        if (diffRun.timedOut) {
          deadlineHit = true
          stop = true
          break
        }
        if (diffRun.code !== 0) {
          diffFailed = true
          continue
        }
        if (Buffer.byteLength(diffRun.stdout, "utf8") >= cap) {
          diffEntry.truncated = true
          truncated = true
        }
        const text = sliceToBytes(diffRun.stdout, cap)
        totalDiffBytes += Buffer.byteLength(text, "utf8")
        if (kind === "staged") diffEntry.staged = text
        else diffEntry.unstaged = text
      }

      diffs.push(diffEntry)
      if (stop) break
    }

    // A deadline stop mid-review is a bound truncating the result, like the
    // size/count caps above.
    if (deadlineHit) truncated = true

    const incomplete =
      truncated ||
      deadlineHit ||
      parsed.malformed ||
      diffFailed ||
      sensitiveSkipped ||
      symlinkSkipped ||
      conflictSkipped

    const warnings: string[] = []
    if (deadlineHit) {
      warnings.push(
        "The review stopped at the time limit, so some diffs may be missing."
      )
    }
    if (truncated) {
      warnings.push(TRUNCATED_WARNING)
    }
    if (parsed.malformed) {
      warnings.push("Some status entries could not be read.")
    }
    if (diffFailed) {
      warnings.push("Some diffs could not be read.")
    }
    if (sensitiveSkipped) {
      warnings.push("Some sensitive paths were listed without diffs.")
    }
    if (symlinkSkipped) {
      warnings.push("Some paths through symlinks were listed without diffs.")
    }
    if (conflictSkipped) {
      warnings.push("Some conflicted paths were listed without diffs.")
    }
    if (entries.some((entry) => entry.untracked)) {
      warnings.push(
        "Untracked files are listed by name only; their contents are not returned."
      )
    }

    const result = {
      targetId,
      requestedPaths,
      clean: entries.length === 0,
      entries,
      count: entries.length,
      diffs,
      complete: !incomplete,
      incomplete,
      truncated,
      warnings,
    }

    // --- Final serialized-size bound ---------------------------------------
    // The gateway rejects (and discards) any result whose JSON exceeds
    // 256 KiB, so the finished object — not just its raw parts — must fit.
    // Raw caps do not guarantee this: JSON escaping expands control and
    // quote characters several-fold, and long pathnames repeat across every
    // entry (and again in `requestedPaths`). Measure the actual serialized
    // result and shed data until it fits the internal budget, preferring to
    // retain status: first diff texts (last entry first, unstaged before
    // staged within an entry, so earlier diffs survive intact longest),
    // then whole trailing diff entries, and only then trailing status
    // entries. Anything shed sets `truncated` with an explanatory warning.
    // Termination under the budget is guaranteed: with diffs and entries
    // empty, the skeleton plus the bounded `requestedPaths`, `targetId` and
    // fixed warnings is far below the budget.
    let diffDataShed = false
    let entriesShed = false
    const overResultBudget = (): boolean =>
      Buffer.byteLength(JSON.stringify(result), "utf8") >
      LOCAL_REPO_REVIEW_MAX_RESULT_BYTES

    if (overResultBudget()) {
      for (let index = result.diffs.length - 1; index >= 0 && overResultBudget(); index -= 1) {
        const diffEntry = result.diffs[index]
        if (!diffEntry) continue
        for (const kind of ["unstaged", "staged"] as const) {
          if (!overResultBudget()) break
          if (diffEntry[kind] !== null) {
            diffEntry[kind] = null
            diffEntry.truncated = true
            diffDataShed = true
          }
        }
      }
      while (result.diffs.length > 0 && overResultBudget()) {
        result.diffs.pop()
        diffDataShed = true
      }
      while (result.entries.length > 0 && overResultBudget()) {
        result.entries.pop()
        entriesShed = true
      }
    }

    if (diffDataShed || entriesShed) {
      if (!result.truncated) {
        result.truncated = true
        result.warnings.push(TRUNCATED_WARNING)
      }
      result.incomplete = true
      result.complete = false
      if (diffDataShed) result.warnings.push(DIFFS_SHED_WARNING)
      result.count = result.entries.length
      // The fixed warnings just pushed add a few hundred bytes at most;
      // re-check and shed trailing entries if that tipped the result over.
      while (result.entries.length > 0 && overResultBudget()) {
        result.entries.pop()
        result.count = result.entries.length
      }
      while (result.diffs.length > 0 && overResultBudget()) {
        result.diffs.pop()
      }
    }

    return result
  },
}
