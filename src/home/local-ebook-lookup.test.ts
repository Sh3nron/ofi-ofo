import { execFileSync, spawnSync } from "node:child_process"
import { stat } from "node:fs/promises"
import { describe, expect, it, vi } from "vitest"
import { execFile } from "../exec.ts"
import type { ToolContext } from "../types.ts"
import { HomeToolError } from "./contract.ts"
import { tool } from "./local-ebook-lookup.ts"

const PYTHON = "/usr/bin/python3"
const hasPython = spawnSync(PYTHON, ["-I", "-S", "-c", "import zipfile, zlib, xml.parsers.expat"]).status === 0
const target = { kind: "workspace", id: "books", name: "Books", room: "study" } as const
const args = { targetId: target.id, file: "art_72f348e7-da78-44b9-a321-d68a4db4fece", query: "night   TRAIN" }

function context(bytes: Buffer, name = "Railway.epub") {
  const open = vi.fn(async () => ({ name, bytes }))
  const forbidden = vi.fn(() => { throw new Error("Unexpected external access") })
  const ctx: ToolContext = {
    home: {
      targets: [target],
      ha: { state: forbidden, service: forbidden, snapshot: forbidden },
      captureAndroid: forbidden,
      events: forbidden,
      workspace: { open, pick: forbidden, publish: forbidden },
    },
    devices: {
      adbDevices: forbidden,
      adbDevice: forbidden,
      homeAssistant: forbidden,
      status: forbidden,
    },
    exec: vi.fn(execFile),
    fetch: forbidden,
    now: Date.now,
  }
  return { ctx, open, forbidden }
}

const container = `<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">
  <rootfiles><rootfile full-path="OPS/package.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`
const xhtml = (body: string, title = "Railway") =>
  `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><head><title>${title}</title></head><body>${body}</body></html>`
const packageXml = (items: string, refs: string) => `<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">urn:example:railway</dc:identifier>
    <dc:title>Railway</dc:title><dc:language>en</dc:language>
    <meta property="dcterms:modified">2026-12-05T00:00:00Z</meta>
  </metadata><manifest>${items}
    <item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/>
  </manifest><spine>${refs}</spine></package>`
const chapterItem = (id: string, href: string) =>
  `<item id="${id}" href="${href}" media-type="application/xhtml+xml"/>`

// Build a real EPUB ZIP, including the first, uncompressed mimetype member.
function epub(options: {
  first?: string
  package?: string
  extra?: Array<[string, string, number?]>
  container?: string
} = {}) {
  const entries: Array<[string, string, number?]> = [
    ["META-INF/container.xml", options.container ?? container],
    ["OPS/package.opf", options.package ?? packageXml(
      chapterItem("last", "last.xhtml") + chapterItem("first", "../Text/Caf%C3%A9.xhtml"),
      '<itemref idref="first"/><itemref idref="last"/>'
    )],
    ["OPS/nav.xhtml", xhtml('<nav xmlns:epub="http://www.idpf.org/2007/ops" epub:type="toc"><h1>Contents</h1><ol><li><a href="../Text/Caf%C3%A9.xhtml">night train</a></li></ol></nav>')],
    ["OPS/last.xhtml", xhtml("<p>A night train ends the route.</p>", "Arrival")],
    ["Text/Café.xhtml", options.first ?? xhtml(
      '<h1>Departure &amp; tickets</h1><p>The <em>Night</em> train left the station.</p>' +
      '<script>night train</script><p hidden="hidden">night train</p>' +
      '<img src="https://example.invalid/track" alt="night train"/>' +
      '<a href="https://example.invalid/night-train">Timetable</a>'
    )],
    ...(options.extra ?? []),
  ]
  return execFileSync(PYTHON, ["-I", "-S", "-c", `
import io, json, sys, zipfile
buffer = io.BytesIO()
with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as out:
    mime = zipfile.ZipInfo("mimetype")
    out.writestr(mime, "application/epub+zip")
    for name, text, *mode in json.load(sys.stdin):
        info = zipfile.ZipInfo(name)
        if mode:
            info.external_attr = mode[0] << 16
        out.writestr(info, text, compress_type=zipfile.ZIP_DEFLATED)
sys.stdout.buffer.write(buffer.getvalue())
`], { input: JSON.stringify(entries), maxBuffer: 1024 * 1024 })
}

describe("local_ebook_lookup scope", () => {
  it("reads only the named, granted workspace target", async () => {
    const { ctx, open } = context(Buffer.alloc(1))
    expect(tool.effect).toBe("read")
    await expect(tool.run(ctx, { ...args, targetId: "other" })).rejects.toMatchObject({ code: "unavailable" })
    await expect(tool.run(ctx, { ...args, network: true })).rejects.toThrow("Only targetId")
    await expect(tool.run(ctx, { ...args, limit: "1" })).rejects.toThrow("limit")
    expect(open).not.toHaveBeenCalled()
  })

  it("propagates workspace denial without invoking the reader", async () => {
    const { ctx, open } = context(Buffer.alloc(1))
    open.mockRejectedValue(new HomeToolError("unavailable", "Artifact not available."))
    await expect(tool.run(ctx, args)).rejects.toThrow("Artifact not available.")
    expect(ctx.exec).not.toHaveBeenCalled()
  })

  it("rejects an input at the workspace prefix limit and unsupported formats", async () => {
    const large = context(Buffer.alloc(16 * 1024 * 1024))
    const other = context(Buffer.alloc(1), "book.pdf")
    await expect(tool.run(large.ctx, args)).rejects.toMatchObject({ code: "too_large" })
    await expect(tool.run(other.ctx, args)).rejects.toMatchObject({ code: "unsupported" })
    expect(large.ctx.exec).not.toHaveBeenCalled()
    expect(other.ctx.exec).not.toHaveBeenCalled()
  })

  it("reports a missing local parser and removes its private staging directory", async () => {
    const { ctx } = context(Buffer.alloc(1))
    ctx.exec = vi.fn(async (command, [, , , , staged]) => {
      expect(command).toBe(PYTHON)
      expect((await stat(staged)).mode & 0o777).toBe(0o600)
      return { code: 127, timedOut: false, stdout: "", stderr: "ENOENT" }
    })
    await expect(tool.run(ctx, args)).rejects.toMatchObject({ code: "unavailable" })
    const staged = vi.mocked(ctx.exec).mock.calls[0][1][4]
    await expect(stat(staged)).rejects.toMatchObject({ code: "ENOENT" })
  })
})

describe.skipIf(!hasPython)("local_ebook_lookup EPUB parser", () => {
  it("searches actual spine order, attributing visible text without searching unlisted assets", async () => {
    const { ctx, open, forbidden } = context(epub())
    await expect(tool.run(ctx, args)).resolves.toEqual({
      targetId: "books",
      name: "Railway.epub",
      packageMember: "OPS/package.opf",
      coverage: { spineEntries: 2, scanned: 2, skippedUnsupported: 0, skippedSize: 0, skippedBudget: 0 },
      matches: [
        {
          spineIndex: 1, member: "Text/Café.xhtml", chapter: "Departure & tickets",
          excerpt: "Departure & tickets The Night train left the station. Timetable",
        },
        {
          spineIndex: 2, member: "OPS/last.xhtml", chapter: "Arrival",
          excerpt: "A night train ends the route.",
        },
      ],
      matchesTruncated: false,
    })
    expect(open).toHaveBeenCalledExactlyOnceWith("books", args.file, 16 * 1024 * 1024)
    expect(forbidden).not.toHaveBeenCalled()
  })

  it("reports capped hits while still scanning the rest of the spine", async () => {
    const { ctx, open } = context(epub({ first: xhtml(`<p>${"x".repeat(500)} [.] ${"y".repeat(500)} [.]</p>`) }))
    await expect(tool.run(ctx, { ...args, file: "shelf/book.epub", query: "[.]", limit: 1 })).resolves.toMatchObject({
      coverage: { scanned: 2 },
      matches: [{ excerpt: `…${"x".repeat(79)} [.] ${"y".repeat(79)}…` }],
      matchesTruncated: true,
    })
    expect(open).toHaveBeenCalledExactlyOnceWith("books", "shelf/book.epub", 16 * 1024 * 1024)
  })

  it("accounts for unsupported, oversized and budget-skipped entries without fallback", async () => {
    const chapters = Array.from({ length: 81 }, (_, index) => `chapter${index}`)
    const { ctx } = context(epub({
      package: packageXml(
        '<item id="picture" href="picture.svg" media-type="image/svg+xml"/>' +
        chapterItem("big", "big.xhtml") + chapters.map((id) => chapterItem(id, `${id}.xhtml`)).join(""),
        '<itemref idref="picture"/><itemref idref="big"/>' + chapters.map((id) => `<itemref idref="${id}"/>`).join("")
      ),
      extra: [
        ["OPS/picture.svg", "<svg>night train</svg>"],
        ["OPS/big.xhtml", xhtml(`<p>${"x".repeat(2 * 1024 * 1024)}night train</p>`)],
        ...chapters.map((id): [string, string] => [
          `OPS/${id}.xhtml`, xhtml(id === "chapter80" ? "<p>night train</p>" : "<p>Nothing.</p>"),
        ]),
      ],
    }))
    await expect(tool.run(ctx, args)).resolves.toMatchObject({
      coverage: { spineEntries: 83, scanned: 80, skippedUnsupported: 1, skippedSize: 1, skippedBudget: 1 },
      matches: [],
      matchesTruncated: false,
    })
  })

  it.each([
    ["bad signature", () => Buffer.from("not a zip")],
    ["trailing data", () => Buffer.concat([epub(), Buffer.from("trailing")])],
    ["ZIP traversal", () => epub({ extra: [["../escape.xhtml", xhtml("<p>night train</p>")]] })],
    ["ZIP symlink", () => epub({ extra: [["symlink", "/etc/passwd", 0o120777]] })],
    ["undecodable chapter", () => epub({ first: xhtml("<p>missing closing tag") })],
    ["external entity", () => epub({
      container: `<!DOCTYPE container [<!ENTITY leak SYSTEM "file:///etc/passwd">]>${container.replace("OPS/package.opf", "&leak;")}`,
    })],
    ["external doctype", () => epub({
      first: xhtml("<p>night train</p>").replace("<!DOCTYPE html>", '<!DOCTYPE html SYSTEM "https://example.invalid/dtd">'),
    })],
    ["remote spine member", () => epub({
      package: packageXml(chapterItem("remote", "https://example.invalid/page.xhtml"), '<itemref idref="remote"/>'),
    })],
    ["escaping spine member", () => epub({
      package: packageXml(chapterItem("outside", "%2e%2e/%2e%2e/outside.xhtml"), '<itemref idref="outside"/>'),
    })],
    ["encoded separator", () => epub({
      package: packageXml(chapterItem("alias", "..%2FText/Caf%C3%A9.xhtml"), '<itemref idref="alias"/>'),
    })],
    ["dishonest deflate size", () => {
      const bytes = epub()
      const centralStart = bytes.readUInt32LE(bytes.length - 6)
      const containerCentral = centralStart + 46 + Buffer.byteLength("mimetype")
      const containerLocal = bytes.readUInt32LE(containerCentral + 42)
      bytes.writeUInt32LE(1, containerCentral + 24)
      bytes.writeUInt32LE(1, containerLocal + 22)
      return bytes
    }],
  ])("rejects %s", async (_kind, makeBytes) => {
    await expect(tool.run(context(makeBytes()).ctx, args)).rejects.toMatchObject({ code: "invalid" })
  })

  it("rejects a declared archive expansion above 128 MiB without opening other assets", async () => {
    const bytes = epub()
    const centralStart = bytes.readUInt32LE(bytes.length - 6)
    const containerCentral = centralStart + 46 + Buffer.byteLength("mimetype")
    bytes.writeUInt32LE(129 * 1024 * 1024, containerCentral + 24)
    await expect(tool.run(context(bytes).ctx, args)).rejects.toMatchObject({ code: "too_large" })
  })
})
