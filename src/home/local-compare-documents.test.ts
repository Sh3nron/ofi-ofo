import { spawnSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it, vi } from "vitest"
import { execFile } from "../exec.ts"
import { GATEWAY_MAX_RESULT_BYTES } from "../protocol.ts"
import type { ToolContext } from "../types.ts"
import { HomeToolError, type HomeTarget, type WorkspaceAccess } from "./contract.ts"
import { tool } from "./local-compare-documents.ts"
import { createWorkspaceService } from "./workspace.ts"

const target: HomeTarget = { id: "docs", name: "Documents", room: "Office", kind: "workspace" }
const input = { targetId: target.id, files: ["before.txt", "after.txt"] }
const pdfSignature = Buffer.from("%PDF-1.4")
const hasPdfToText = spawnSync("pdftotext", ["-v"]).status === 0

function context(workspace: WorkspaceAccess, exec?: ToolContext["exec"]): ToolContext {
  return {
    devices: { adbDevices: vi.fn(), adbDevice: vi.fn(), homeAssistant: vi.fn(), status: vi.fn() },
    fetch: vi.fn<typeof fetch>(),
    now: Date.now,
    home: {
      targets: [target],
      workspace,
      ha: { state: vi.fn(), service: vi.fn(), snapshot: vi.fn() },
      captureAndroid: vi.fn(),
      events: vi.fn(),
    },
    exec: exec ?? (async () => { throw new Error("Unexpected exec") }),
  }
}

function fixture(before: string | Buffer, after: string | Buffer, exec?: ToolContext["exec"]) {
  const open = vi.fn<WorkspaceAccess["open"]>(async (_targetId, file, maxBytes) => ({
    name: file,
    bytes: Buffer.from(file === "before.txt" ? before : after).subarray(0, maxBytes),
  }))
  const pick = vi.fn<WorkspaceAccess["pick"]>()
  const publish = vi.fn<WorkspaceAccess["publish"]>()
  const ctx = context({ open, pick, publish }, exec)
  return { ctx, open, pick, publish }
}

function makePdf(pageTexts: string[]): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pageTexts.length} /Kids [${pageTexts.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]
  for (const [i, text] of pageTexts.entries()) {
    const stream = text ? `BT /F1 12 Tf 30 100 Td (${text}) Tj ET\n` : ""
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}endstream`
    )
  }
  let pdf = "%PDF-1.4\n"
  const offsets = objects.map((object, i) => {
    const offset = pdf.length
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`
    return offset
  })
  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  pdf += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, "ascii")
}

describe("local_compare_documents", () => {
  it("compares exact nonblank line occurrences, preserves source positions, and does not write", async () => {
    const { ctx, open, pick, publish } = fixture(
      "\ufeffHeading\r\n\r\nrepeat\r\nold text\r\nrepeat\r\n",
      "Heading\nrepeat\nnew text\n"
    )
    expect(await tool.run(ctx, input)).toEqual({
      targetId: target.id,
      before: { file: "before.txt", format: "text", lineCount: 4 },
      after: { file: "after.txt", format: "text", lineCount: 3 },
      sameText: false,
      additions: { count: 1, lines: [{ line: 3, text: "new text" }], truncated: false },
      removals: {
        count: 2,
        lines: [{ line: 4, text: "old text" }, { line: 5, text: "repeat" }],
        truncated: false,
      },
    })
    expect(open.mock.calls.map(([id, file]) => [id, file])).toEqual([
      [target.id, "before.txt"], [target.id, "after.txt"],
    ])
    expect(pick).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
    expect(tool.effect).toBe("read")
  })

  it("distinguishes reordered lines from equal text, while ignoring blank lines and line endings", async () => {
    const reordered = fixture("alpha\nbeta\n", "beta\nalpha\n")
    expect(await tool.run(reordered.ctx, input)).toMatchObject({
      sameText: false,
      additions: { count: 0 },
      removals: { count: 0 },
    })
    const equal = fixture("alpha\nbeta\n", "alpha\r\n \r\nbeta")
    expect(await tool.run(equal.ctx, input)).toMatchObject({ sameText: true })
  })

  it.each(["/etc/passwd", "../secret", "nested/../secret", "C:\\secret", "https://site.test", "artifact:invalid"])(
    "validates both selectors before opening either file (%s)",
    async (file) => {
      const { ctx, open } = fixture("before", "after")
      await expect(tool.run(ctx, { ...input, files: ["before.txt", file] })).rejects.toThrow("relative workspace")
      expect(open).not.toHaveBeenCalled()
    }
  )

  it("requires a granted workspace target", async () => {
    const { ctx, open } = fixture("before", "after")
    await expect(tool.run(ctx, { ...input, targetId: "other" })).rejects.toMatchObject({ code: "unavailable" })
    expect(open).not.toHaveBeenCalled()
  })

  it("resolves real scoped artifacts and mounted relative paths through the workspace service", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ofi-compare-test-"))
    const mountedTarget = { ...target, root }
    const service = createWorkspaceService({ rootDir: path.join(root, "store") })
    try {
      await writeFile(path.join(root, "before.txt"), "old line")
      const owner = service.forPrincipal("key:owner", [mountedTarget])
      const artifact = await owner.publish(target.id, "after.txt", Buffer.from("new line"))
      const other = service.forPrincipal("key:other", [mountedTarget])
      const selector = `artifact:${artifact.artifactId.slice(4).toUpperCase()}`
      const comparison = { ...input, files: ["before.txt", selector] }
      expect(await tool.run(context(owner), comparison)).toMatchObject({
        additions: { lines: [{ text: "new line", line: 1 }] },
      })
      await expect(tool.run(context(other), comparison)).rejects.toMatchObject({ code: "unavailable" })
    } finally {
      await service.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("takes PDF page/line provenance from bounded stdout and never passes selectors to pdftotext", async () => {
    const exec = vi.fn<ToolContext["exec"]>(async () => ({
      code: 0, stdout: "heading\n\nold line\n\f\fend\n\f", stderr: "", timedOut: false,
    }))
    const { ctx } = fixture(pdfSignature, "heading\nnew line\nend", exec)
    expect(await tool.run(ctx, input)).toMatchObject({
      before: { format: "pdf", pageCount: 3, pagesWithoutText: [2] },
      additions: { lines: [{ line: 2, text: "new line" }] },
      removals: { lines: [{ page: 1, line: 3, text: "old line" }] },
    })
    expect(exec).toHaveBeenCalledExactlyOnceWith(
      "pdftotext",
      ["-f", "1", "-l", "201", "-enc", "UTF-8", "-eol", "unix", "-", "-"],
      { input: pdfSignature, timeoutMs: 10_000, maxBytes: 1024 * 1024 + 1 }
    )
  })

  it.skipIf(!hasPdfToText)("extracts text from real PDFs with a blank intervening page", async () => {
    const before = makePdf(["same heading", "", "old terms"])
    const after = makePdf(["same heading", "", "new terms"])
    const { ctx } = fixture(before, after, execFile)
    expect(await tool.run(ctx, input)).toMatchObject({
      before: { format: "pdf", pageCount: 3, pagesWithoutText: [2] },
      after: { format: "pdf", pageCount: 3, pagesWithoutText: [2] },
      additions: { count: 1, lines: [{ page: 3, line: 1, text: "new terms" }] },
      removals: { count: 1, lines: [{ page: 3, line: 1, text: "old terms" }] },
    })
  })

  it.each([
    { stdout: "\f\f", code: 0, timedOut: false, expected: "unsupported" },
    { stdout: "partial output\n", code: 0, timedOut: false, expected: "unavailable" },
    { stdout: "x\n\f".repeat(201), code: 0, timedOut: false, expected: "too_large" },
    { stdout: "x".repeat(1024 * 1024) + "\f", code: 0, timedOut: false, expected: "too_large" },
    { stdout: "", code: 127, timedOut: false, expected: "unavailable" },
    { stdout: "", code: 124, timedOut: true, expected: "timeout" },
  ])("reports $expected for bounded PDF extraction failures", async ({ expected, ...result }) => {
    const { ctx } = fixture(pdfSignature, "", async () => ({ ...result, stderr: "/private/input.pdf" }))
    const outcome = tool.run(ctx, input)
    await expect(outcome).rejects.toMatchObject({ code: expected })
    await expect(outcome).rejects.not.toThrow("/private/input.pdf")
  })

  it("bounds workspace reads and rejects truncated or binary inputs", async () => {
    const oversized = fixture(Buffer.alloc(5 * 1024 * 1024), "")
    await expect(tool.run(oversized.ctx, input)).rejects.toMatchObject({ code: "too_large" })
    expect(oversized.open).toHaveBeenCalledExactlyOnceWith(target.id, "before.txt", 4 * 1024 * 1024 + 1)
    const binary = fixture(Buffer.from([0x00, 0x33, 0x00]), "text")
    await expect(tool.run(binary.ctx, input)).rejects.toMatchObject({ code: "unsupported" })
  })

  it("bounds line counts and compares large documents without a pairwise diff", async () => {
    const before = Array.from({ length: 25_000 }, (_, index) => `before ${index}\n`).join("")
    const after = Array.from({ length: 25_000 }, (_, index) => `after ${index}\n`).join("")
    const { ctx } = fixture(before, after)
    expect(await tool.run(ctx, input)).toMatchObject({
      additions: { count: 25_000, truncated: true },
      removals: { count: 25_000, truncated: true },
    })
    const oversized = fixture(before + "extra\n", after)
    await expect(tool.run(oversized.ctx, input)).rejects.toMatchObject({ code: "too_large" })
  })

  it("times out when a workspace read stalls", async () => {
    vi.useFakeTimers()
    try {
      const { ctx, open } = fixture("before", "after")
      open.mockImplementation(() => new Promise(() => {}))
      const outcome = expect(tool.run(ctx, input)).rejects.toMatchObject({ code: "timeout" })
      await vi.advanceTimersByTimeAsync(25_000)
      await outcome
      expect(open).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("clamps escaped JSON results while retaining exact change counts and whole code points", async () => {
    const before = '😀'.repeat(513) + '\n' + '"\\'.repeat(245).concat("old\n").repeat(1_900)
    const after = '"\\'.repeat(245).concat("new\n").repeat(1_900)
    const { ctx } = fixture(before, after)
    const result = await tool.run(ctx, input)
    expect(result).toMatchObject({
      additions: { count: 1_900, truncated: true },
      removals: {
        count: 1_901,
        truncated: true,
        lines: expect.arrayContaining([{ line: 1, text: "😀".repeat(512), textTruncated: true }]),
      },
    })
    expect(Buffer.byteLength(JSON.stringify({ text: JSON.stringify(result) }))).toBeLessThan(GATEWAY_MAX_RESULT_BYTES)
  })

  it("preserves safe errors from the workspace", async () => {
    const { ctx, open } = fixture("before", "after")
    const error = new HomeToolError("unavailable", "That artifact is not available.")
    open.mockRejectedValueOnce(error)
    await expect(tool.run(ctx, input)).rejects.toBe(error)
  })
})
