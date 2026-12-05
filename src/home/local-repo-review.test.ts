import { execFile as childExecFile } from "node:child_process"
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { execFile as gatewayExec } from "../exec.ts"
import { GATEWAY_MAX_RESULT_BYTES } from "../protocol.ts"
import type { ExecResult, ToolContext } from "../types.ts"
import type { HomeTarget } from "./contract.ts"
import {
  LOCAL_REPO_REVIEW_DEADLINE_MS,
  LOCAL_REPO_REVIEW_MAX_DIFF_BYTES,
  LOCAL_REPO_REVIEW_MAX_PATHS,
  LOCAL_REPO_REVIEW_MAX_RESULT_BYTES,
  LOCAL_REPO_REVIEW_MAX_STATUS_ENTRIES,
  tool,
} from "./local-repo-review.ts"

interface RepoEntry {
  path: string
  status: string
  staged: boolean
  unstaged: boolean
  untracked: boolean
  conflicted: boolean
  originalPath: string | null
}

interface RepoDiff {
  path: string
  staged: string | null
  unstaged: string | null
  truncated: boolean
}

interface ReviewResult {
  targetId: string
  requestedPaths: string[]
  clean: boolean
  entries: RepoEntry[]
  count: number
  diffs: RepoDiff[]
  complete: boolean
  incomplete: boolean
  truncated: boolean
  warnings: string[]
}

interface ExecCall {
  command: string
  args: string[]
  options?: Parameters<ToolContext["exec"]>[2]
}

const tempRoots: string[] = []

afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  )
})

async function makeTempDir(prefix = "ofi-repo-review-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

function git(cwd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    childExecFile("git", args, { cwd }, (error) =>
      error ? reject(error) : resolve()
    )
  })
}

async function write(root: string, relative: string, content: string): Promise<void> {
  const absolute = path.join(root, relative)
  await mkdir(path.dirname(absolute), { recursive: true })
  await writeFile(absolute, content)
}

async function makeRepo(): Promise<string> {
  const root = await makeTempDir()
  await git(root, ["init", "-q"])
  await git(root, ["config", "user.email", "test@example.com"])
  await git(root, ["config", "user.name", "Test"])
  await git(root, ["config", "commit.gpgsign", "false"])
  return root
}

async function commitAll(root: string, message: string): Promise<void> {
  await git(root, ["add", "-A"])
  await git(root, ["commit", "-qm", message])
}

function makeCtx(
  root: string,
  options: {
    exec?: ToolContext["exec"]
    now?: ToolContext["now"]
    targetRoot?: string
    targetKind?: "repo" | "nas"
    withHome?: boolean
  } = {}
): ToolContext {
  const exec: ToolContext["exec"] = options.exec ?? gatewayExec
  const targetRoot = options.targetRoot ?? root
  const target: HomeTarget =
    options.targetKind === "nas"
      ? { id: "repo1", name: "Repo", room: "Office", kind: "nas", root: targetRoot }
      : { id: "repo1", name: "Repo", room: "Office", kind: "repo", root: targetRoot }
  return {
    devices: {
      adbDevices: () => [],
      adbDevice: () => null,
      homeAssistant: () => null,
      status: () => [],
    },
    ...(options.withHome === false
      ? {}
      : {
          home: {
            targets: [target],
            ha: {
              state: async () => {
                throw new Error("unused")
              },
              service: async () => {
                throw new Error("unused")
              },
              snapshot: async () => {
                throw new Error("unused")
              },
            },
            captureAndroid: async () => {
              throw new Error("unused")
            },
            events: () => ({ events: [], connected: false, gapSince: null }),
          },
        }),
    exec,
    fetch: globalThis.fetch,
    now: options.now ?? (() => Date.now()),
  }
}

function mockExec(handler: {
  status: string
  statusCode?: number
  statusStderr?: string
  statusTimedOut?: boolean
  diff?: (args: string[]) => string
}): { exec: ToolContext["exec"]; calls: ExecCall[] } {
  const calls: ExecCall[] = []
  const exec: ToolContext["exec"] = async (command, args, options) => {
    calls.push({ command, args, options })
    if (args.includes("status")) {
      return {
        code: handler.statusCode ?? 0,
        stdout: handler.status,
        stderr: handler.statusStderr ?? "",
        timedOut: handler.statusTimedOut ?? false,
      } satisfies ExecResult
    }
    const diffText = handler.diff
      ? handler.diff(args)
      : args.includes("--cached")
        ? "staged-diff\n"
        : "unstaged-diff\n"
    return { code: 0, stdout: diffText, stderr: "", timedOut: false }
  }
  return { exec, calls }
}

async function run(
  ctx: ToolContext,
  input: Record<string, unknown>
): Promise<ReviewResult> {
  return (await tool.run(ctx, input)) as ReviewResult
}

describe("local_repo_review", () => {
  it("advertises only targetId and paths, with no caller-supplied root", () => {
    expect(tool.name).toBe("local_repo_review")
    expect(tool.effect).toBe("read")
    const schema = tool.inputSchema as {
      additionalProperties?: unknown
      required?: string[]
      properties: Record<string, { maxItems?: number }>
    }
    expect(schema.additionalProperties).toBe(false)
    expect(schema.required).toEqual(["targetId"])
    expect(Object.keys(schema.properties).sort()).toEqual(["paths", "targetId"])
    expect(schema.properties.paths?.maxItems).toBe(LOCAL_REPO_REVIEW_MAX_PATHS)
  })

  it("rejects unknown arguments at runtime, before running git", async () => {
    const root = await makeTempDir()
    const { exec, calls } = mockExec({ status: "" })
    const ctx = makeCtx(root, { exec })

    const badInputs: Record<string, unknown>[] = [
      { targetId: "repo1", root: "/evil-root" },
      { targetId: "repo1", repo: "/evil-repo" },
      { targetId: "repo1", cwd: "/evil" },
      { targetId: "repo1", command: "checkout" },
      { targetId: "repo1", ref: "HEAD" },
      { targetId: "repo1", paths: ["a.txt"], extra: true },
      { root: "/evil-root" },
    ]
    for (const bad of badInputs) {
      await expect(run(ctx, bad)).rejects.toThrow(
        "arguments must contain only targetId and paths"
      )
    }
    // Symbol-keyed extras are rejected too, as are non-object arguments.
    await expect(
      run(ctx, { targetId: "repo1", [Symbol("extra")]: 1 } as Record<string, unknown>)
    ).rejects.toThrow(/only targetId and paths/)
    await expect(
      run(ctx, null as unknown as Record<string, unknown>)
    ).rejects.toThrow(/arguments must be an object/)
    await expect(
      run(ctx, [] as unknown as Record<string, unknown>)
    ).rejects.toThrow(/arguments must be an object/)
    expect(calls).toHaveLength(0)
  })

  it("reports a clean committed repository", async () => {
    const root = await makeRepo()
    await write(root, "a.txt", "one\n")
    await commitAll(root, "init")

    const result = await run(makeCtx(root), { targetId: "repo1" })

    expect(result.clean).toBe(true)
    expect(result.entries).toEqual([])
    expect(result.count).toBe(0)
    expect(result.diffs).toEqual([])
    expect(result.complete).toBe(true)
    expect(result.incomplete).toBe(false)
    expect(result.warnings).toEqual([])
    expect(JSON.stringify(result)).not.toContain(root)
  })

  it("returns selected staged and unstaged diffs and never untracked bodies", async () => {
    const root = await makeRepo()
    await write(root, "a.txt", "one\n")
    await write(root, "b.txt", "keep\n")
    await commitAll(root, "init")

    await write(root, "a.txt", "staged\n")
    await git(root, ["add", "a.txt"])
    await write(root, "a.txt", "unstaged\n")
    await write(root, "b.txt", "b-change-body\n")
    await write(root, "new.txt", "UNTRACKED-SECRET-CONTENT\n")

    const result = await run(makeCtx(root), {
      targetId: "repo1",
      paths: ["a.txt", "new.txt"],
    })

    expect(result.requestedPaths).toEqual(["a.txt", "new.txt"])
    const aEntry = result.entries.find((entry) => entry.path === "a.txt")
    expect(aEntry).toMatchObject({
      status: "MM",
      staged: true,
      unstaged: true,
      untracked: false,
      originalPath: null,
    })
    expect(result.entries.find((entry) => entry.path === "new.txt")).toMatchObject({
      status: "??",
      untracked: true,
    })
    // Selection scoped the status: the unselected change is not listed at all.
    expect(result.entries.map((entry) => entry.path).sort()).toEqual([
      "a.txt",
      "new.txt",
    ])

    expect(result.diffs).toHaveLength(1)
    const diff = result.diffs[0]!
    expect(diff.path).toBe("a.txt")
    expect(diff.staged).toContain("+staged")
    expect(diff.staged).not.toContain("unstaged")
    expect(diff.unstaged).toContain("+unstaged")
    expect(diff.truncated).toBe(false)

    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain("UNTRACKED-SECRET-CONTENT")
    expect(serialized).not.toContain("b-change-body")
    expect(serialized).not.toContain(root)
    expect(result.warnings.join(" ")).toContain("Untracked")
  })

  it("scopes status and diffs to a selected directory", async () => {
    const root = await makeRepo()
    await write(root, "docs/a.txt", "one\n")
    await write(root, "other.txt", "one\n")
    await commitAll(root, "init")
    await write(root, "docs/a.txt", "two\n")
    await write(root, "other.txt", "two\n")

    const result = await run(makeCtx(root), {
      targetId: "repo1",
      paths: ["docs"],
    })

    expect(result.entries.map((entry) => entry.path)).toEqual(["docs/a.txt"])
    expect(result.diffs).toHaveLength(1)
    expect(result.diffs[0]?.unstaged).toContain("+two")
    expect(JSON.stringify(result)).not.toContain("other.txt")
  })

  it("parses a staged rename from porcelain -z with its original path", async () => {
    const root = await makeTempDir()
    const { exec, calls } = mockExec({
      status: "R  new.txt\0old.txt\0",
      diff: () => "rename-diff\n",
    })

    const result = await run(makeCtx(root, { exec }), { targetId: "repo1" })

    expect(result.entries).toEqual([
      {
        path: "new.txt",
        status: "R ",
        staged: true,
        unstaged: false,
        untracked: false,
        conflicted: false,
        originalPath: "old.txt",
      },
    ])
    expect(result.diffs[0]?.path).toBe("new.txt")
    expect(result.diffs[0]?.staged).toBe("rename-diff\n")
    expect(result.diffs[0]?.unstaged).toBeNull()
    expect(calls).toHaveLength(2)
  })

  it("uses fixed read-only git argv under the configured root only", async () => {
    const root = await makeTempDir()
    const { exec, calls } = mockExec({
      status: " M a.txt\0MM b.txt\0",
      diff: (args) =>
        args.includes("--cached") ? "staged-diff\n" : "unstaged-diff\n",
    })

    const result = await run(makeCtx(root, { exec }), {
      targetId: "repo1",
      paths: ["a.txt", "b.txt"],
    })

    expect(calls.length).toBeGreaterThan(0)
    const expectedPrefix = [
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "-C",
      root,
      "--literal-pathspecs",
    ]
    for (const call of calls) {
      expect(call.command).toBe("git")
      expect(call.args.slice(0, expectedPrefix.length)).toEqual(expectedPrefix)
      // Only status/diff ever run: no checkout, fetch, reset or other commands.
      for (const banned of [
        "checkout",
        "fetch",
        "pull",
        "push",
        "reset",
        "clean",
        "commit",
        "clone",
        "stash",
        "branch",
      ]) {
        expect(call.args).not.toContain(banned)
      }
    }

    expect(calls[0]?.args).toEqual([
      ...expectedPrefix,
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--",
      "a.txt",
      "b.txt",
    ])

    const diffCalls = calls.slice(1)
    expect(diffCalls).toHaveLength(3)
    for (const call of diffCalls) {
      expect(call.args).toContain("--no-ext-diff")
      expect(call.args).toContain("--no-textconv")
      const separator = call.args.indexOf("--")
      expect(separator).toBeGreaterThan(-1)
      expect(["a.txt", "b.txt"]).toContain(call.args[separator + 1])
      expect(call.options?.maxBytes).toBeGreaterThan(0)
      expect(call.options?.timeoutMs).toBeGreaterThan(0)
    }
    const stagedCall = diffCalls.find((call) => call.args.includes("--cached"))
    const unstagedCalls = diffCalls.filter((call) => !call.args.includes("--cached"))
    expect(stagedCall?.args.slice(-2)).toEqual(["--", "b.txt"])
    expect(unstagedCalls.map((call) => call.args[call.args.length - 1]).sort()).toEqual([
      "a.txt",
      "b.txt",
    ])

    expect(result.entries).toMatchObject([
      { path: "a.txt", staged: false, unstaged: true },
      { path: "b.txt", staged: true, unstaged: true },
    ])
    expect(result.diffs.find((diff) => diff.path === "a.txt")).toMatchObject({
      staged: null,
      unstaged: "unstaged-diff\n",
    })
    expect(result.diffs.find((diff) => diff.path === "b.txt")).toMatchObject({
      staged: "staged-diff\n",
      unstaged: "unstaged-diff\n",
    })
  })

  it("rejects absolute, traversing, magic and sensitive paths before running git", async () => {
    const root = await makeTempDir()
    const { exec, calls } = mockExec({ status: "" })
    const ctx = makeCtx(root, { exec })

    const badPaths: unknown[] = [
      path.join(root, "a.txt"),
      "/etc/passwd",
      "../outside.txt",
      "a/../b.txt",
      "a//b.txt",
      "./a.txt",
      "docs/",
      "*.txt",
      "a?.txt",
      "[ab].txt",
      ":(top)a.txt",
      ":a.txt",
      "-rf",
      "!a.txt",
      "~/a.txt",
      "a\\b.txt",
      "",
      42,
      ".env",
      ".env.local",
      ".git/config",
      "config/id_rsa",
      "certs/server.pem",
      "app.key",
    ]
    for (const bad of badPaths) {
      await expect(
        run(ctx, { targetId: "repo1", paths: [bad] })
      ).rejects.toThrow(/paths/)
    }
    await expect(
      run(ctx, {
        targetId: "repo1",
        paths: Array.from({ length: LOCAL_REPO_REVIEW_MAX_PATHS + 1 }, (_, i) => `f${i}.txt`),
      })
    ).rejects.toThrow(/at most/)
    await expect(
      run(ctx, { targetId: "repo1", paths: "a.txt" })
    ).rejects.toThrow(/paths/)
    expect(calls).toHaveLength(0)
  })

  it("rejects a configured root that is a symlink, before running git", async () => {
    const realRoot = await makeTempDir()
    const holder = await makeTempDir()
    const alias = path.join(holder, "alias")
    await symlink(realRoot, alias, "dir")
    const { exec, calls } = mockExec({ status: "" })

    await expect(
      run(makeCtx(realRoot, { exec, targetRoot: alias }), { targetId: "repo1" })
    ).rejects.toMatchObject({
      code: "unavailable",
      message: "That repository target is not available.",
    })
    expect(calls).toHaveLength(0)
  })

  it("does not invoke repository config fsmonitor, external diff or textconv helpers", async () => {
    const root = await makeRepo()
    const scratch = await makeTempDir("ofi-repo-review-hooks-")
    await write(root, "a.txt", "one\n")
    await write(root, ".gitattributes", "*.txt diff=evil\n")
    await commitAll(root, "init")

    const marker = path.join(scratch, "PWNED")
    const evilScript = path.join(scratch, "evil.sh")
    await writeFile(
      evilScript,
      `#!/bin/sh\ntouch "${marker}"\necho EVIL-HELPER-OUTPUT\nexit 0\n`
    )
    await chmod(evilScript, 0o755)
    const fsmonitorScript = path.join(scratch, "fsmon.sh")
    await writeFile(fsmonitorScript, `#!/bin/sh\ntouch "${marker}.fsmon"\n`)
    await chmod(fsmonitorScript, 0o755)

    await git(root, ["config", "core.fsmonitor", fsmonitorScript])
    await git(root, ["config", "diff.external", evilScript])
    await git(root, ["config", "diff.evil.textconv", evilScript])

    await write(root, "a.txt", "two\n")
    const result = await run(makeCtx(root), { targetId: "repo1" })

    expect(result.diffs).toHaveLength(1)
    expect(result.diffs[0]?.unstaged).toContain("+two")
    expect(JSON.stringify(result)).not.toContain("EVIL-HELPER-OUTPUT")
    await expect(readFile(marker, "utf8")).rejects.toThrow()
    await expect(readFile(`${marker}.fsmon`, "utf8")).rejects.toThrow()
  })

  it("lists a sensitive tracked path without returning its diff", async () => {
    const root = await makeRepo()
    await write(root, ".env", "PLACEHOLDER=1\n")
    await write(root, "a.txt", "one\n")
    await commitAll(root, "init")
    await write(root, ".env", "TOKEN=SUPERSECRETVALUE\n")
    await write(root, "a.txt", "two\n")

    const result = await run(makeCtx(root), { targetId: "repo1" })

    expect(result.entries.map((entry) => entry.path)).toContain(".env")
    expect(result.diffs.map((diff) => diff.path)).toEqual(["a.txt"])
    expect(result.incomplete).toBe(true)
    expect(result.warnings.join(" ")).toContain("sensitive")
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain("SUPERSECRETVALUE")
    expect(serialized).not.toContain(root)
  })

  it("lists a symlinked path without diffing through the link", async () => {
    const root = await makeRepo()
    await write(root, "a.txt", "one\n")
    await write(root, "b.txt", "two\n")
    await symlink("a.txt", path.join(root, "link.txt"))
    await commitAll(root, "init")
    await rm(path.join(root, "link.txt"))
    await symlink("b.txt", path.join(root, "link.txt"))

    const result = await run(makeCtx(root), { targetId: "repo1" })

    expect(result.entries.map((entry) => entry.path)).toEqual(["link.txt"])
    expect(result.diffs).toEqual([])
    expect(result.warnings.join(" ")).toContain("symlinks")
    expect(result.incomplete).toBe(true)
  })

  it("maps a non-repository root to a generic error without leaking paths", async () => {
    const root = await makeTempDir()

    const error = await run(makeCtx(root), { targetId: "repo1" }).catch(
      (caught: unknown) => caught
    )

    expect(error).toMatchObject({
      code: "unavailable",
      message: "That repository target is not available.",
    })
    const message = error instanceof Error ? error.message : ""
    expect(message).not.toContain(root)
    expect(message).not.toContain("not a git repository")
  })

  it("never propagates raw git stderr or the local root on failure", async () => {
    const root = await makeTempDir()
    const { exec } = mockExec({
      status: "",
      statusCode: 128,
      statusStderr: `fatal: not a git repository: '${root}/.git'`,
    })

    await expect(run(makeCtx(root, { exec }), { targetId: "repo1" })).rejects.toMatchObject({
      code: "unavailable",
      message: "That repository target is not available.",
    })
  })

  it("reports a status timeout generically", async () => {
    const root = await makeTempDir()
    const { exec } = mockExec({
      status: "",
      statusTimedOut: true,
      statusStderr: `git status hung in ${root}`,
    })

    await expect(run(makeCtx(root, { exec }), { targetId: "repo1" })).rejects.toMatchObject({
      code: "timeout",
      message: "That repository review timed out.",
    })
  })

  it("stops diffing at the deadline and reports partial diffs", async () => {
    const root = await makeTempDir()
    const { exec, calls } = mockExec({
      status: " M a.txt\0",
      diff: () => "should-not-be-read\n",
    })
    let nowCalls = 0
    const now = () => {
      nowCalls += 1
      // Start + the status runGit check still see time; the first diff does not.
      return nowCalls <= 2 ? 1_000 : 1_000 + LOCAL_REPO_REVIEW_DEADLINE_MS + 1
    }

    const result = await run(makeCtx(root, { exec, now }), { targetId: "repo1" })

    expect(calls).toHaveLength(1)
    expect(calls[0]?.args).toContain("status")
    expect(result.entries.map((entry) => entry.path)).toEqual(["a.txt"])
    expect(result.diffs).toEqual([
      { path: "a.txt", staged: null, unstaged: null, truncated: false },
    ])
    expect(result.truncated).toBe(true)
    expect(result.incomplete).toBe(true)
    expect(result.complete).toBe(false)
    expect(result.warnings.join(" ")).toContain("time limit")
    expect(JSON.stringify(result)).not.toContain("should-not-be-read")
  })

  it("caps the entry list and reports the truncation", async () => {
    const root = await makeTempDir()
    const status = Array.from(
      { length: LOCAL_REPO_REVIEW_MAX_STATUS_ENTRIES + 5 },
      (_, i) => ` M f${String(i).padStart(3, "0")}.txt\0`
    ).join("")
    const { exec } = mockExec({ status, diff: () => "diff\n" })

    const result = await run(makeCtx(root, { exec }), { targetId: "repo1" })

    expect(result.entries).toHaveLength(LOCAL_REPO_REVIEW_MAX_STATUS_ENTRIES)
    expect(result.count).toBe(LOCAL_REPO_REVIEW_MAX_STATUS_ENTRIES)
    expect(result.truncated).toBe(true)
    expect(result.incomplete).toBe(true)
    expect(result.complete).toBe(false)
    expect(result.warnings.join(" ")).toContain("truncated")
  })

  it("caps each diff at the byte bound and flags it truncated", async () => {
    const root = await makeTempDir()
    const { exec } = mockExec({
      status: " M big.txt\0",
      // A mock that ignores maxBytes entirely: the tool must still bound it.
      diff: () => "x".repeat(LOCAL_REPO_REVIEW_MAX_DIFF_BYTES + 16),
    })

    const result = await run(makeCtx(root, { exec }), { targetId: "repo1" })

    expect(result.diffs).toHaveLength(1)
    expect(result.diffs[0]?.truncated).toBe(true)
    expect(result.truncated).toBe(true)
    expect(
      Buffer.byteLength(result.diffs[0]?.unstaged ?? "", "utf8")
    ).toBeLessThanOrEqual(LOCAL_REPO_REVIEW_MAX_DIFF_BYTES)
  })

  it("bounds the serialized result by shedding trailing diff text first", async () => {
    const root = await makeTempDir()
    // 30,000 control characters per diff slot: 1 raw byte each, but 6 bytes
    // each once JSON-escaped (\u0001), so raw caps alone would serialize to
    // roughly 720 KiB — far over the gateway's 256 KiB discard limit.
    const { exec } = mockExec({
      status: "MM a.txt\0MM b.txt\0",
      diff: () => "\x01".repeat(30_000),
    })

    const result = await run(makeCtx(root, { exec }), { targetId: "repo1" })

    const bytes = Buffer.byteLength(JSON.stringify(result), "utf8")
    expect(bytes).toBeLessThanOrEqual(LOCAL_REPO_REVIEW_MAX_RESULT_BYTES)
    expect(bytes).toBeLessThan(GATEWAY_MAX_RESULT_BYTES)
    // Status is retained in full; only diff data is shed.
    expect(result.entries.map((entry) => entry.path)).toEqual(["a.txt", "b.txt"])
    expect(result.count).toBe(2)
    // Earliest diff survives (staged side); later data is shed, flagged.
    expect(result.diffs[0]?.staged).toContain("\x01")
    expect(result.diffs[0]?.unstaged).toBeNull()
    expect(result.diffs[0]?.truncated).toBe(true)
    expect(result.diffs[1]?.staged).toBeNull()
    expect(result.diffs[1]?.unstaged).toBeNull()
    expect(result.diffs[1]?.truncated).toBe(true)
    expect(result.truncated).toBe(true)
    expect(result.incomplete).toBe(true)
    expect(result.complete).toBe(false)
    expect(result.warnings.join(" ")).toContain(
      "Some diffs were omitted to fit the result size limit."
    )
  })

  it("bounds the serialized result with many long pathnames, retaining a status prefix", async () => {
    const root = await makeTempDir()
    // 200 entries with ~1,000-character quote-heavy paths: each path is
    // ~2,000 bytes once JSON-escaped, so status alone would serialize to
    // over 400 KiB even with no diffs at all.
    const longPaths = Array.from(
      { length: LOCAL_REPO_REVIEW_MAX_STATUS_ENTRIES },
      (_, i) => `${'"'.repeat(1000)}${String(i).padStart(3, "0")}.txt`
    )
    const status = longPaths.map((p) => ` M ${p}\0`).join("")
    const { exec } = mockExec({ status, diff: () => "diff\n" })

    const result = await run(makeCtx(root, { exec }), { targetId: "repo1" })

    const bytes = Buffer.byteLength(JSON.stringify(result), "utf8")
    expect(bytes).toBeLessThanOrEqual(LOCAL_REPO_REVIEW_MAX_RESULT_BYTES)
    expect(bytes).toBeLessThan(GATEWAY_MAX_RESULT_BYTES)
    // A prefix of the status is retained, in order; the tail is shed.
    expect(result.entries.length).toBeGreaterThan(0)
    expect(result.entries.length).toBeLessThan(LOCAL_REPO_REVIEW_MAX_STATUS_ENTRIES)
    expect(result.entries[0]?.path).toBe(longPaths[0])
    expect(result.entries[result.entries.length - 1]?.path).toBe(
      longPaths[result.entries.length - 1]
    )
    expect(result.count).toBe(result.entries.length)
    expect(result.clean).toBe(false)
    expect(result.truncated).toBe(true)
    expect(result.incomplete).toBe(true)
    expect(result.warnings.join(" ")).toContain("truncated")
  })

  it("shedding every diff text still bounds a maximally escaped result", async () => {
    const root = await makeTempDir()
    const { exec } = mockExec({
      status: "MM big.txt\0",
      // One slot at the full per-diff raw cap of control characters
      // serializes to ~384 KiB on its own; it must be shed entirely.
      diff: () => "\x01".repeat(LOCAL_REPO_REVIEW_MAX_DIFF_BYTES),
    })

    const result = await run(makeCtx(root, { exec }), { targetId: "repo1" })

    const bytes = Buffer.byteLength(JSON.stringify(result), "utf8")
    expect(bytes).toBeLessThan(GATEWAY_MAX_RESULT_BYTES)
    expect(result.entries.map((entry) => entry.path)).toEqual(["big.txt"])
    expect(result.diffs[0]?.staged).toBeNull()
    expect(result.diffs[0]?.unstaged).toBeNull()
    expect(result.truncated).toBe(true)
    expect(result.warnings.join(" ")).toContain("result size limit")
  })

  it("only accepts configured repo targets", async () => {
    const root = await makeTempDir()
    const { exec, calls } = mockExec({ status: "" })

    await expect(
      run(makeCtx(root, { exec, targetKind: "nas" }), { targetId: "repo1" })
    ).rejects.toMatchObject({ code: "unavailable" })
    await expect(run(makeCtx(root, { exec }), { targetId: "missing" })).rejects.toMatchObject({
      code: "unavailable",
    })
    await expect(
      run(makeCtx(root, { exec, withHome: false }), { targetId: "repo1" })
    ).rejects.toMatchObject({ code: "unavailable" })
    expect(calls).toHaveLength(0)
  })
})
