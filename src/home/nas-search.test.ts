import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { ExecResult, ToolContext } from "../types.ts"
import {
  NAS_FIND_DEADLINE_MS,
  NAS_FIND_EXCERPT_MAX_CHARS,
  NAS_FIND_MAX_DEPTH,
  NAS_FIND_MAX_ENTRIES,
  NAS_FIND_MAX_LIMIT,
  NAS_FIND_MAX_PDF_TEXT_BYTES,
  NAS_FIND_MAX_TEXT_BYTES,
  NAS_FIND_PDF_TIMEOUT_MS,
  tool,
} from "./nas-search.ts"

interface NasMatch {
  path: string
  excerpt: string
}

interface NasResult {
  targetId: string
  query: string
  matches: NasMatch[]
  count: number
  complete: boolean
  incomplete: boolean
  truncated: boolean
  scannedFiles: number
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
    tempRoots
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true }))
  )
})

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "ofi-nas-test-"))
  tempRoots.push(root)
  return root
}

async function write(root: string, relative: string, content: string) {
  const absolute = path.join(root, relative)
  await mkdir(path.dirname(absolute), { recursive: true })
  await writeFile(absolute, content)
}

function decodeExecInput(call: ExecCall): string {
  const input = call.options?.input
  if (typeof input === "string") return input
  if (input instanceof Uint8Array) return Buffer.from(input).toString("utf8")
  return ""
}

function makeCtx(
  root: string,
  options: {
    exec?: ToolContext["exec"]
    now?: ToolContext["now"]
    targetRoot?: string
    targetId?: string
    withHome?: boolean
  } = {}
): ToolContext {
  const exec: ToolContext["exec"] =
    options.exec ??
    (async (): Promise<ExecResult> => ({
      code: 0,
      stdout: "",
      stderr: "",
      timedOut: false,
    }))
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
            targets: [
              {
                id: options.targetId ?? "nas1",
                name: "NAS",
                room: "Office",
                kind: "nas" as const,
                root: options.targetRoot ?? root,
              },
            ],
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

async function run(
  ctx: ToolContext,
  input: Record<string, unknown>
): Promise<NasResult> {
  return (await tool.run(ctx, input)) as NasResult
}

describe("nas_find_document", () => {
  it("finds text in .txt and .md files with relative paths and excerpts", async () => {
    const root = await makeRoot()
    await write(root, "notes.md", "The house has a Needle in a haystack.")
    await write(root, "docs/report.txt", "a needle for the report")
    await write(root, "docs/UPPER.MD", "NEEDLE in caps")
    await write(root, "docs/ignored.log", "needle but wrong type")

    const result = await run(makeCtx(root), {
      targetId: "nas1",
      query: "needle",
    })

    expect(result.targetId).toBe("nas1")
    expect(result.query).toBe("needle")
    expect(result.count).toBe(3)
    // Streaming directory order is filesystem-dependent, so compare sorted.
    expect(result.matches.map((match) => match.path).sort()).toEqual([
      "docs/UPPER.MD",
      "docs/report.txt",
      "notes.md",
    ])
    expect(
      result.matches.find((match) => match.path === "notes.md")?.excerpt
    ).toContain("Needle")
    expect(result.complete).toBe(true)
    expect(result.incomplete).toBe(false)
    expect(result.truncated).toBe(false)
    expect(result.warnings).toEqual([])
    // Filenames are relative and the local root never leaks into results.
    expect(JSON.stringify(result)).not.toContain(root)
    for (const match of result.matches) {
      expect(path.isAbsolute(match.path)).toBe(false)
    }
  })

  it("requires targetId and query and only accepts configured nas targets", async () => {
    const root = await makeRoot()
    const ctx = makeCtx(root)

    await expect(run(ctx, { query: "x" })).rejects.toThrow(
      "targetId is required"
    )
    await expect(run(ctx, { targetId: "nas1" })).rejects.toThrow(
      "query is required"
    )
    await expect(
      run(ctx, { targetId: "nas1", query: "x", limit: 0 })
    ).rejects.toThrow("limit must be at least 1")
    await expect(
      run(ctx, {
        targetId: "nas1",
        query: "x",
        limit: NAS_FIND_MAX_LIMIT + 1,
      })
    ).rejects.toThrow(`limit must be at most ${NAS_FIND_MAX_LIMIT}`)
    await expect(
      run(ctx, { targetId: "missing", query: "x" })
    ).rejects.toMatchObject({ code: "unavailable" })
    await expect(
      run(makeCtx(root, { withHome: false }), {
        targetId: "nas1",
        query: "x",
      })
    ).rejects.toMatchObject({ code: "unavailable" })
    // A root that does not exist is reported generically, without the path.
    await expect(
      run(makeCtx(root, { targetRoot: path.join(root, "no-such-dir") }), {
        targetId: "nas1",
        query: "x",
      })
    ).rejects.toMatchObject({
      code: "unavailable",
      message: "That NAS target is not available.",
    })
  })

  it("never follows symlinked files or folders out of the root", async () => {
    const root = await makeRoot()
    const outside = await makeRoot()
    await write(root, "good.txt", "needle in a real file")
    await write(outside, "secret.txt", "needle outside the root")
    await write(outside, "folder/inner.txt", "needle in an outside folder")
    await symlink(path.join(outside, "secret.txt"), path.join(root, "link.txt"))
    await symlink(outside, path.join(root, "linkdir"), "dir")

    const result = await run(makeCtx(root), {
      targetId: "nas1",
      query: "needle",
    })

    expect(result.matches.map((match) => match.path)).toEqual(["good.txt"])
    expect(JSON.stringify(result)).not.toContain(outside)
    expect(result.scannedFiles).toBe(1)
  })

  it("rejects a configured root replaced by a symlink", async () => {
    const root = await makeRoot()
    const outside = await makeRoot()
    const alias = path.join(root, "mounted")
    await write(outside, "secret.txt", "needle outside the configured mount")
    await symlink(outside, alias, "dir")
    await expect(run(makeCtx(root, { targetRoot: alias }), {
      targetId: "nas1",
      query: "needle",
    })).rejects.toMatchObject({ code: "unavailable" })
  })

  it("rejects non-regular files instead of opening them", async () => {
    const root = await makeRoot()
    await write(root, "real.txt", "needle in a real file")
    // A FIFO named like a document must be skipped by type, never opened:
    // opening it for reading would block the search forever.
    await new Promise<void>((resolve, reject) => {
      execFile("mkfifo", [path.join(root, "pipe.txt")], (error) =>
        error ? reject(error) : resolve()
      )
    })

    const result = await run(makeCtx(root), {
      targetId: "nas1",
      query: "needle",
    })

    expect(result.matches.map((match) => match.path)).toEqual(["real.txt"])
    expect(result.complete).toBe(true)
  })

  it("stops at the result limit and reports the scan as incomplete", async () => {
    const root = await makeRoot()
    await write(root, "a.txt", "needle a")
    await write(root, "b.txt", "needle b")
    await write(root, "c.txt", "needle c")

    const result = await run(makeCtx(root), {
      targetId: "nas1",
      query: "needle",
      limit: 2,
    })

    expect(result.count).toBe(2)
    for (const match of result.matches) {
      expect(["a.txt", "b.txt", "c.txt"]).toContain(match.path)
    }
    expect(result.truncated).toBe(true)
    expect(result.incomplete).toBe(true)
    expect(result.complete).toBe(false)
    expect(result.warnings.join(" ")).toContain("result limit")
  })

  it("propagates the result limit out of subfolders", async () => {
    const root = await makeRoot()
    await write(root, "a/one.txt", "needle one")
    await write(root, "b/two.txt", "needle two")
    await write(root, "c/three.txt", "needle three")

    const result = await run(makeCtx(root), {
      targetId: "nas1",
      query: "needle",
      limit: 1,
    })

    // Exactly one match: a cap hit inside a subfolder must stop the whole
    // scan, not just that subfolder's walk.
    expect(result.count).toBe(1)
    expect(result.matches).toHaveLength(1)
    expect(result.truncated).toBe(true)
    expect(result.incomplete).toBe(true)
  })

  it("stops at the entry cap in a large directory", async () => {
    const root = await makeRoot()
    // More entries than the scan cap, none of them searchable documents:
    // streaming iteration must stop at the cap instead of listing all.
    for (let index = 0; index < NAS_FIND_MAX_ENTRIES + 5; index += 1) {
      await writeFile(path.join(root, `filler-${index}.log`), "filler")
    }

    const result = await run(makeCtx(root), {
      targetId: "nas1",
      query: "needle",
    })

    expect(result.matches).toEqual([])
    expect(result.truncated).toBe(true)
    expect(result.incomplete).toBe(true)
    expect(result.warnings.join(" ")).toContain("scan limit")
  })

  it("does not descend beyond the bounded depth", async () => {
    const root = await makeRoot()
    await write(root, "shallow.txt", "needle shallow")
    const deepRelative = path.join(
      ...Array.from(
        { length: NAS_FIND_MAX_DEPTH + 2 },
        (_, index) => `d${index}`
      ),
      "deep.txt"
    )
    await write(root, deepRelative, "needle deep")

    const result = await run(makeCtx(root), {
      targetId: "nas1",
      query: "needle",
    })

    expect(result.matches.map((match) => match.path)).toEqual([
      "shallow.txt",
    ])
    expect(result.incomplete).toBe(true)
    expect(result.warnings.join(" ")).toContain("too deep")
  })

  it("stops at the deadline and reports an incomplete scan", async () => {
    const root = await makeRoot()
    await write(root, "a.txt", "needle a")
    let calls = 0
    const now = () => {
      calls += 1
      return calls === 1 ? 1_000 : 1_000 + NAS_FIND_DEADLINE_MS + 1
    }

    const result = await run(makeCtx(root, { now }), {
      targetId: "nas1",
      query: "needle",
    })

    expect(result.matches).toEqual([])
    expect(result.scannedFiles).toBe(0)
    expect(result.incomplete).toBe(true)
    expect(result.warnings.join(" ")).toContain("time limit")
  })

  it("keeps excerpts bounded around the match", async () => {
    const root = await makeRoot()
    await write(
      root,
      "long.txt",
      `${"x ".repeat(600)}needle${" y".repeat(600)}`
    )

    const result = await run(makeCtx(root), {
      targetId: "nas1",
      query: "needle",
    })

    expect(result.count).toBe(1)
    const excerpt = result.matches[0]?.excerpt ?? ""
    expect(excerpt).toContain("needle")
    expect(excerpt.length).toBeLessThanOrEqual(
      NAS_FIND_EXCERPT_MAX_CHARS + 2
    )
    expect(excerpt.startsWith("…")).toBe(true)
    expect(excerpt.endsWith("…")).toBe(true)
  })

  it("searches only a bounded prefix of oversized text files", async () => {
    const root = await makeRoot()
    await write(
      root,
      "big.txt",
      `${"a".repeat(NAS_FIND_MAX_TEXT_BYTES + 16)} needle`
    )

    const result = await run(makeCtx(root), {
      targetId: "nas1",
      query: "needle",
    })

    expect(result.matches).toEqual([])
    expect(result.incomplete).toBe(true)
    expect(result.warnings.join(" ")).toContain("too large")
  })

  it("extracts PDF text via pdftotext fed on stdin, without a shell", async () => {
    const root = await makeRoot()
    await write(root, "report.pdf", "%PDF-1.4\npdf-bytes-needle\n")
    const calls: ExecCall[] = []
    const exec: ToolContext["exec"] = async (command, args, options) => {
      calls.push({ command, args, options })
      return {
        code: 0,
        stdout: "Quarterly report about the Needle project.",
        stderr: "",
        timedOut: false,
      }
    }

    const result = await run(makeCtx(root, { exec }), {
      targetId: "nas1",
      query: "needle",
    })

    expect(calls).toHaveLength(1)
    expect(calls[0]?.command).toBe("pdftotext")
    expect(calls[0]?.args).toEqual(["-", "-"])
    expect(decodeExecInput(calls[0]!)).toContain("pdf-bytes-needle")
    expect(calls[0]?.options?.maxBytes).toBe(NAS_FIND_MAX_PDF_TEXT_BYTES)
    expect(calls[0]?.options?.timeoutMs).toBeGreaterThan(0)
    expect(calls[0]?.options?.timeoutMs).toBeLessThanOrEqual(
      NAS_FIND_PDF_TIMEOUT_MS
    )
    expect(result.matches).toHaveLength(1)
    expect(result.matches[0]?.path).toBe("report.pdf")
    expect(result.matches[0]?.excerpt).toContain("Needle")
    expect(result.complete).toBe(true)
  })

  it("reports PDFs as unsupported when pdftotext is missing, without leaking errors", async () => {
    const root = await makeRoot()
    await write(root, "a.pdf", "%PDF-1.4 a")
    await write(root, "b.pdf", "%PDF-1.4 b")
    let execCalls = 0
    const exec: ToolContext["exec"] = async () => {
      execCalls += 1
      return {
        code: 127,
        stdout: "",
        stderr: `spawn pdftotext ENOENT ${path.join(root, "a.pdf")}`,
        timedOut: false,
      }
    }

    const result = await run(makeCtx(root, { exec }), {
      targetId: "nas1",
      query: "needle",
    })

    // The missing binary is detected once and not retried for every PDF.
    expect(execCalls).toBe(1)
    expect(result.matches).toEqual([])
    expect(result.incomplete).toBe(true)
    expect(result.warnings.join(" ")).toContain("pdftotext")
    expect(result.warnings.join(" ")).toContain("poppler-utils")
    expect(JSON.stringify(result)).not.toContain(root)
    expect(JSON.stringify(result)).not.toContain("ENOENT")
  })

  it("skips a PDF pdftotext cannot parse and keeps scanning", async () => {
    const root = await makeRoot()
    await write(root, "broken.pdf", "%PDF-1.4 not really a pdf")
    await write(root, "notes.txt", "needle in text")
    const exec: ToolContext["exec"] = async () => ({
      code: 1,
      stdout: "",
      stderr: "Syntax Error: wrong password",
      timedOut: false,
    })

    const result = await run(makeCtx(root, { exec }), {
      targetId: "nas1",
      query: "needle",
    })

    expect(result.matches.map((match) => match.path)).toEqual(["notes.txt"])
    expect(result.incomplete).toBe(true)
    expect(JSON.stringify(result)).not.toContain("Syntax Error")
  })
})
