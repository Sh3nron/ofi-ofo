import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it, vi } from "vitest"
import { execFile } from "../exec.ts"
import type { ToolContext } from "../types.ts"
import type { WorkspaceAccess } from "./contract.ts"
import { tool } from "./local-redact-document.ts"

const file = "art_7c501f45-6394-45da-8d98-bb74c8f40bd6"
const request = { targetId: "docs", file }
const replacements = [{ find: "secret", replace: "[redacted]" }]
const box = { page: 1, x: 128, y: 288, width: 720, height: 176 }

function workspace(name: string, input: Buffer) {
  const open = vi.fn<WorkspaceAccess["open"]>(async (_, __, maxBytes) => ({
    name, bytes: input.subarray(0, maxBytes),
  }))
  const publish = vi.fn<WorkspaceAccess["publish"]>(async (_, name, bytes) => ({
    artifactId: "new-artifact", name, size: bytes.length,
  }))
  const exec = vi.fn<ToolContext["exec"]>(execFile)
  const ctx = {
    home: { targets: [{ id: "docs", kind: "workspace" }], workspace: { open, publish } },
    exec,
  } as unknown as ToolContext
  return { ctx, open, publish, exec }
}

describe("local_redact_document text", () => {
  it("publishes new UTF-8 bytes, replacing every exact match literally", async () => {
    const input = Buffer.from("\uFEFFid.*😀\tkeep\r\nid.*😀\r\nsecret!")
    const { ctx, open, publish, exec } = workspace("confidential.txt", input)
    const output = Buffer.from("\uFEFF$&\tkeep\r\n$&\r\n!")
    const result = await tool.run(ctx, {
      ...request, replacements: [{ find: "id.*😀", replace: "$&" }, { find: "secret", replace: "" }],
    })
    expect(open).toHaveBeenCalledExactlyOnceWith("docs", file, 8 * 1024 * 1024 + 1)
    expect(publish).toHaveBeenCalledExactlyOnceWith("docs", "redacted.txt", output)
    expect(exec).not.toHaveBeenCalled()
    expect(result).toEqual({
      targetId: "docs", artifact: { artifactId: "new-artifact", name: "redacted.txt", size: output.length },
    })
    expect(Buffer.from(publish.mock.calls[0]![2]).includes("id.*😀")).toBe(false)
    expect(Buffer.from(publish.mock.calls[0]![2]).includes("secret")).toBe(false)
    expect(input.toString()).toContain("secret")
  })

  it("rejects missing matches and literals reintroduced by later replacements", async () => {
    const { ctx, publish } = workspace("draft.txt", Buffer.from("secret token"))
    await expect(tool.run(ctx, {
      ...request, replacements: [{ find: "Secret", replace: "R" }],
    })).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("no exact match") })
    await expect(tool.run(ctx, {
      ...request, replacements: [...replacements, { find: "token", replace: "secret" }],
    })).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("remains") })
    expect(publish).not.toHaveBeenCalled()
  })

  it("allows deleting all input content", async () => {
    const { ctx, publish } = workspace("draft.txt", Buffer.from("secret"))
    await tool.run(ctx, { ...request, replacements: [{ find: "secret", replace: "" }] })
    expect(publish).toHaveBeenCalledExactlyOnceWith("docs", "redacted.txt", Buffer.alloc(0))
  })

  it("rejects truncated oversize input and replacement expansion before publication", async () => {
    const oversizedInput = workspace("draft.txt", Buffer.alloc(9 * 1024 * 1024, 0x61))
    await expect(tool.run(oversizedInput.ctx, { ...request, replacements }))
      .rejects.toMatchObject({ code: "too_large", message: expect.stringContaining("selected file") })
    expect(oversizedInput.publish).not.toHaveBeenCalled()

    const oversizedOutput = workspace("draft.txt", Buffer.alloc(20_000, 0x61))
    await expect(tool.run(oversizedOutput.ctx, {
      ...request, replacements: [{ find: "a", replace: "x".repeat(1024) }],
    })).rejects.toMatchObject({ code: "too_large", message: expect.stringContaining("replacement output") })
    expect(oversizedOutput.publish).not.toHaveBeenCalled()
  })

  it.each([
    ["misnamed.txt", Buffer.from("%PDF-1.4\nsecret")],
    ["office.docx", Buffer.from("secret")],
    ["invalid.txt", Buffer.from([0xff])],
    ["binary.txt", Buffer.from("secret\0other")],
  ])("rejects unsupported format %s", async (name, bytes) => {
    const { ctx, publish } = workspace(name, bytes)
    await expect(tool.run(ctx, { ...request, replacements })).rejects.toMatchObject({ code: "unsupported" })
    expect(publish).not.toHaveBeenCalled()
  })

  it("validates scope and rule shape before opening the file", async () => {
    const { ctx, open, publish } = workspace("draft.txt", Buffer.from("secret"))
    for (const badFile of ["/tmp/draft.txt", "../draft.txt", "C:/draft.txt", "docs\\draft.txt"]) {
      await expect(tool.run(ctx, { ...request, file: badFile, replacements })).rejects.toMatchObject({ code: "invalid" })
    }
    for (const rules of [
      { replacements, rectangles: [box] },
      { replacements: [{ find: "", replace: "R" }] },
      { rectangles: [{ ...box, x: -1 }] },
      { rectangles: [{ ...box, command: "redact" }] },
    ]) {
      await expect(tool.run(ctx, { ...request, ...rules })).rejects.toMatchObject({ code: "invalid" })
    }
    await expect(tool.run(ctx, { ...request, targetId: "other", replacements }))
      .rejects.toMatchObject({ code: "unavailable" })
    expect(open).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
  })
})

/** Two pages with a real text layer, a cropped and rotated second page, document metadata and an attachment. */
function pdfFixture(pageLimit = 2, withSecret = true): Buffer {
  const stream = (body: string, dictionary = "") => `<< /Length ${Buffer.byteLength(body)} ${dictionary} >>\nstream\n${body}\nendstream`
  const publicDrawing = "0 0 1 rg 65 73 4 2 re f"
  const confidentialDrawing = "\n1 0 0 rg 10 73 4 2 re f\n0 g BT /F1 5 Tf 10 75 Td (SECRET_BODY) Tj ET"
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R /Names << /EmbeddedFiles << /Names [(hidden.txt) 8 0 R] >> >> >>",
    `<< /Type /Pages /Count ${pageLimit} /Kids [${Array.from({ length: pageLimit }, (_, index) =>
      `${index === 0 ? 3 : index === 1 ? 4 : 8 + index} 0 R`).join(" ")}] >>`,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /CropBox [10 20 70 50] /Rotate 90 /Resources << >> /Contents 7 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    stream(publicDrawing + (withSecret ? confidentialDrawing : "")),
    stream("0 1 0 rg 20 30 4 4 re f"),
    "<< /Type /Filespec /F (hidden.txt) /EF << /F 9 0 R >> >>",
    stream("SECRET_ATTACHMENT", "/Type /EmbeddedFile"),
    ...Array.from({ length: pageLimit - 2 }, () => "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 5] /Resources << >> >>"),
  ]
  objects.push("<< /Title (SECRET_METADATA) /Author (SECRET_AUTHOR) >>")
  let document = "%PDF-1.4\n"
  const offsets = ["0000000000 65535 f \n"]
  for (const [index, object] of objects.entries()) {
    offsets.push(`${String(document.length).padStart(10, "0")} 00000 n \n`)
    document += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  return Buffer.from(`${document}xref\n0 ${offsets.length}\n${offsets.join("")}trailer\n<< /Size ${offsets.length} /Root 1 0 R /Info ${objects.length} 0 R >>\nstartxref\n${document.length}\n%%EOF\n`)
}

const binaries = ["prlimit", "pdftoppm", "pdftotext", "pdfimages", "pdfinfo", "pdfdetach"]
const hasPoppler = binaries.every((name) => existsSync(`/usr/bin/${name}`))
const poppler = (binary: string, ...args: string[]) => execFileSync(`/usr/bin/${binary}`, args, {
  timeout: 10_000, maxBuffer: 1024 * 1024,
}).toString()

describe.skipIf(!hasPoppler)("local_redact_document PDF integration", () => {
  it("retains only the masked RGB pixels and drops recoverable text, metadata and attachments", async () => {
    const input = pdfFixture()
    const { ctx, publish, exec } = workspace("private.pdf", input)
    const testDir = await mkdtemp(path.join(tmpdir(), "ofi-redact-test-"))
    try {
      const original = path.join(testDir, "original.pdf")
      const result = path.join(testDir, "result.pdf")
      await writeFile(original, input)
      expect(poppler("pdftotext", original, "-")).toContain("SECRET_BODY")
      expect(poppler("pdfinfo", original)).toContain("SECRET_METADATA")
      expect(poppler("pdfdetach", "-list", original)).toContain("hidden.txt")

      exec.mockImplementation(async (command, args, options) => {
        expect(command).toBe("/usr/bin/prlimit")
        expect(args.join(" ")).not.toContain("private.pdf")
        expect(args.join(" ")).not.toContain(file)
        const staged = args.find((arg) => arg.endsWith("/source.pdf"))
        if (staged) {
          expect((await stat(path.dirname(staged))).mode & 0o777).toBe(0o700)
          expect((await stat(staged)).mode & 0o777).toBe(0o600)
        }
        return execFile(command, args, options)
      })
      await expect(tool.run(ctx, { ...request, rectangles: [box] })).resolves.toMatchObject({ pages: 2 })
      expect(publish).toHaveBeenCalledTimes(1)
      const [targetId, outputName, output] = publish.mock.calls[0]!
      expect([targetId, outputName]).toEqual(["docs", "redacted.pdf"])
      const source = exec.mock.calls[0]![1].find((arg) => arg.endsWith("/source.pdf"))!
      expect(existsSync(path.dirname(source))).toBe(false)
      await writeFile(result, output)

      expect(poppler("pdftotext", result, "-")).toBe("\f\f")
      expect(poppler("pdfinfo", result)).not.toMatch(/SECRET_|Title:|Author:/)
      expect(poppler("pdfdetach", "-list", result)).toContain("0 embedded files")
      expect(Buffer.from(output).toString("latin1")).not.toMatch(/SECRET_|\/Info\b|\/Metadata\b|\/EmbeddedFiles\b|\/Font\b/)

      const originalRaster = path.join(testDir, "original-page")
      const extractedImage = path.join(testDir, "embedded")
      poppler("pdftoppm", "-scale-to", "1600", "-cropbox", original, originalRaster)
      poppler("pdfimages", result, extractedImage)
      expect((await readdir(testDir)).filter((name) => name.startsWith("embedded-")).sort())
        .toEqual(["embedded-000.ppm", "embedded-001.ppm"])

      const originalPage = await readFile(`${originalRaster}-1.ppm`)
      const header = Buffer.from("P6\n1600 1600\n255\n")
      expect(originalPage.subarray(0, header.length).equals(header)).toBe(true)
      const redPixel = header.length + (410 * 1600 + 165) * 3
      expect([...originalPage.subarray(redPixel, redPixel + 3)]).toEqual([255, 0, 0])
      const publicOnly = path.join(testDir, "public.pdf")
      const publicRaster = path.join(testDir, "public-page")
      await writeFile(publicOnly, pdfFixture(2, false))
      poppler("pdftoppm", "-f", "1", "-l", "1", "-singlefile", "-scale-to", "1600", "-cropbox", publicOnly, publicRaster)
      const expectedMasked = await readFile(`${publicRaster}.ppm`)
      for (let y = box.y; y < box.y + box.height; y++) {
        const start = header.length + (y * 1600 + box.x) * 3
        expectedMasked.fill(0, start, start + box.width * 3)
      }
      // Compare the extracted image, not just the rendered result. This
      // catches a recoverable original image behind an overlay. The reference
      // also has no sensitive drawing, so this catches pixels left outside the box.
      expect((await readFile(`${extractedImage}-000.ppm`)).equals(expectedMasked)).toBe(true)
      const secondPage = await readFile(`${originalRaster}-2.ppm`)
      expect((await readFile(`${extractedImage}-001.ppm`)).equals(secondPage)).toBe(true)
    } finally {
      await rm(testDir, { recursive: true, force: true })
    }
  })

  it("does not publish when a rectangle misses the page bounds or page count exceeds the cap", async () => {
    const bounded = workspace("input.pdf", pdfFixture())
    await expect(tool.run(bounded.ctx, { ...request, rectangles: [{ ...box, x: 1500 }] }))
      .rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("outside") })
    await expect(tool.run(bounded.ctx, { ...request, rectangles: [{ ...box, page: 3 }] }))
      .rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("does not exist") })
    expect(bounded.publish).not.toHaveBeenCalled()

    const tooManyPages = workspace("input.pdf", pdfFixture(9))
    await expect(tool.run(tooManyPages.ctx, { ...request, rectangles: [box] }))
      .rejects.toMatchObject({ code: "too_large", message: expect.stringContaining("at most 8 pages") })
    expect(tooManyPages.publish).not.toHaveBeenCalled()
  })

  it("fails closed if the text-layer verifier returns text", async () => {
    const { ctx, publish, exec } = workspace("input.pdf", pdfFixture())
    exec.mockImplementation((command, args, options) => args.includes("/usr/bin/pdftotext")
      ? Promise.resolve({ stdout: "unexpected text", stderr: "", code: 0, timedOut: false })
      : execFile(command, args, options))
    await expect(tool.run(ctx, { ...request, rectangles: [box] }))
      .rejects.toMatchObject({ code: "unavailable", message: expect.stringContaining("verification") })
    expect(publish).not.toHaveBeenCalled()
  })
})

it("does not publish after a timed-out or unavailable PDF subprocess", async () => {
  const { ctx, publish, exec } = workspace("input.pdf", pdfFixture())
  exec.mockResolvedValueOnce({ stdout: "", stderr: "", code: 124, timedOut: true })
  await expect(tool.run(ctx, { ...request, rectangles: [box] })).rejects.toMatchObject({ code: "timeout" })
  exec.mockResolvedValueOnce({ stdout: "", stderr: "private source diagnostic", code: 127, timedOut: false })
  await expect(tool.run(ctx, { ...request, rectangles: [box] })).rejects.toMatchObject({
    code: "unavailable", message: expect.not.stringContaining("private source diagnostic"),
  })
  expect(publish).not.toHaveBeenCalled()
})
