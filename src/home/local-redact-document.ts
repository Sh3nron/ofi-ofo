import { lstat, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { performance } from "node:perf_hooks"
import { promisify } from "node:util"
import { deflate } from "node:zlib"
import { schema, stringProperty } from "../tools/validate.ts"
import type { ToolContext, ToolDefinition } from "../types.ts"
import { HomeToolError, requireHome, requireTarget } from "./contract.ts"

const MAX_INPUT = 8 * 1024 * 1024
const MAX_OUTPUT = 16 * 1024 * 1024
const MAX_PAGES = 8
const RASTER_SCALE = 1600
const MAX_SIDE = RASTER_SCALE + 1 // Allow rounding in Poppler's raster dimensions.
const MAX_RASTER_BYTES = MAX_SIDE * MAX_SIDE * 3 + 64
const MAX_RECTANGLES = 64
const MAX_REPLACEMENTS = 32
const MAX_LITERAL = 1024
const MAX_MATCHES = 100_000
const DEADLINE_MS = 45_000
const TEXT_CONTROLS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/
const compress = promisify(deflate)

interface Replacement {
  find: string
  replace: string
}

interface Rectangle {
  page: number
  x: number
  y: number
  width: number
  height: number
}

function invalid(message: string): HomeToolError {
  return new HomeToolError("invalid", message)
}

function unavailable(message: string): HomeToolError {
  return new HomeToolError("unavailable", message)
}

function parseObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key))) {
    throw invalid("Arguments and redaction rules must use the supported fields only.")
  }
  return value as Record<string, unknown>
}

function parseList<T>(value: unknown, max: number, parse: (entry: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > max) {
    throw invalid(`Supply between 1 and ${max} redaction rules.`)
  }
  return Array.from(value, parse)
}

function parseReplacement(value: unknown): Replacement {
  const { find, replace } = parseObject(value, ["find", "replace"])
  if (typeof find !== "string" || !find.length || typeof replace !== "string" ||
    [find, replace].some((text) =>
      text.length > MAX_LITERAL || TEXT_CONTROLS.test(text) || /[\uD800-\uDFFF]/u.test(text))) {
    throw invalid(`Each replacement requires a non-empty find and a replace string of at most ${MAX_LITERAL} characters.`)
  }
  return { find, replace }
}

function coordinate(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw invalid("Rectangle coordinates and page numbers must be bounded integers.")
  }
  return value
}

function parseRectangle(value: unknown): Rectangle {
  const entry = parseObject(value, ["page", "x", "y", "width", "height"])
  return {
    page: coordinate(entry.page, 1, MAX_PAGES),
    x: coordinate(entry.x, 0, MAX_SIDE - 1),
    y: coordinate(entry.y, 0, MAX_SIDE - 1),
    width: coordinate(entry.width, 1, MAX_SIDE),
    height: coordinate(entry.height, 1, MAX_SIDE),
  }
}

function redactText(bytes: Buffer, replacements: Replacement[], timeLeft: () => number): Buffer {
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new HomeToolError("unsupported", "Text input must be valid UTF-8.")
  }
  if (TEXT_CONTROLS.test(text)) {
    throw new HomeToolError("unsupported", "Text input contains binary control characters.")
  }
  let totalMatches = 0
  let outputSize = bytes.length
  for (const [index, { find, replace }] of replacements.entries()) {
    timeLeft()
    let count = 0
    let offset = 0
    while ((offset = text.indexOf(find, offset)) !== -1) {
      count++
      offset += find.length
      if (totalMatches + count > MAX_MATCHES) {
        throw new HomeToolError("too_large", `Text redaction exceeds ${MAX_MATCHES} matches.`)
      }
    }
    if (!count) throw invalid(`Replacement ${index + 1} found no exact match.`)
    totalMatches += count
    outputSize += count * (Buffer.byteLength(replace) - Buffer.byteLength(find))
    if (outputSize > MAX_OUTPUT) {
      throw new HomeToolError("too_large", "The replacement output exceeds 16 MiB.")
    }
    text = text.replaceAll(find, () => replace)
  }
  if (replacements.some(({ find }) => text.includes(find))) {
    throw invalid("A requested literal remains after the replacements; nothing was published.")
  }
  return Buffer.from(text, "utf8")
}

async function runPoppler(
  ctx: ToolContext,
  program: "pdftoppm" | "pdftotext",
  args: string[],
  timeLeft: () => number
): Promise<string> {
  const timeoutMs = Math.min(30_000, timeLeft())
  let result
  try {
    result = await ctx.exec("/usr/bin/prlimit", [
      "--as=536870912:536870912", `--fsize=${MAX_RASTER_BYTES}:${MAX_RASTER_BYTES}`,
      "--core=0:0", "--", `/usr/bin/${program}`, ...args,
    ], { timeoutMs, maxBytes: 4096 })
  } catch {
    throw unavailable("PDF redaction requires prlimit (util-linux) and pdftoppm and pdftotext (Poppler) in /usr/bin.")
  }
  if (result.timedOut) throw new HomeToolError("timeout", `${program} exceeded its time limit.`)
  if (result.code !== 0 || result.stderr.length !== 0) {
    throw unavailable(`${program} failed or issued diagnostics. Check the PDF and that util-linux and Poppler are installed in /usr/bin.`)
  }
  return result.stdout
}

async function readRaster(filename: string): Promise<{ width: number; height: number; pixels: Buffer }> {
  const stat = await lstat(filename)
  if (!stat.isFile() || stat.size > MAX_RASTER_BYTES) {
    throw unavailable("Poppler returned an invalid or oversized page raster.")
  }
  const raster = await readFile(filename)
  const header = /^P6\n([1-9][0-9]{0,3}) ([1-9][0-9]{0,3})\n255\n/.exec(raster.subarray(0, 32).toString("latin1"))
  if (!header) throw unavailable("Poppler returned an unsupported page raster.")
  const width = Number(header[1])
  const height = Number(header[2])
  const pixels = raster.subarray(header[0].length)
  if (width > MAX_SIDE || height > MAX_SIDE || pixels.length !== width * height * 3) {
    throw unavailable("Poppler returned an invalid or oversized page raster.")
  }
  return { width, height, pixels }
}

/**
 * The only source-derived bytes this writer accepts are newly compressed RGB
 * pixels. The catalog, page objects and drawing commands are generated here;
 * no document objects, fonts, original streams, metadata or attachments are copied.
 */
class RasterPdf {
  private readonly chunks: Buffer[] = [Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", "latin1")]
  private readonly offsets = [0]
  private size = this.chunks[0]!.length

  constructor(pageCount: number) {
    const kids = Array.from({ length: pageCount }, (_, index) => `${3 + index * 3} 0 R`)
    this.addObject("<< /Type /Catalog /Pages 2 0 R >>")
    this.addObject(`<< /Type /Pages /Count ${pageCount} /Kids [${kids.join(" ")}] >>`)
  }

  private append(chunk: string | Buffer): void {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "ascii") : chunk
    if (this.size + bytes.length > MAX_OUTPUT) {
      throw new HomeToolError("too_large", "The rebuilt PDF exceeds 16 MiB.")
    }
    this.chunks.push(bytes)
    this.size += bytes.length
  }

  private addObject(dictionary: string, stream?: Buffer): void {
    const id = this.offsets.length
    this.offsets.push(this.size)
    this.append(`${id} 0 obj\n${dictionary}\n`)
    if (stream) {
      this.append("stream\n")
      this.append(stream)
      this.append("\nendstream\n")
    }
    this.append("endobj\n")
  }

  addPage(width: number, height: number, image: Buffer): void {
    const pageId = this.offsets.length
    const pageWidth = width / 2
    const pageHeight = height / 2
    const drawing = Buffer.from(`q\n${pageWidth} 0 0 ${pageHeight} 0 0 cm\n/Im0 Do\nQ\n`, "ascii")
    this.addObject(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /XObject << /Im0 ${pageId + 1} 0 R >> >> /Contents ${pageId + 2} 0 R >>`)
    this.addObject(`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${image.length} >>`, image)
    this.addObject(`<< /Length ${drawing.length} >>`, drawing)
  }

  finish(): Buffer {
    const startXref = this.size
    this.append(`xref\n0 ${this.offsets.length}\n0000000000 65535 f \n`)
    for (const offset of this.offsets.slice(1)) {
      this.append(`${String(offset).padStart(10, "0")} 00000 n \n`)
    }
    this.append(`trailer\n<< /Size ${this.offsets.length} /Root 1 0 R >>\nstartxref\n${startXref}\n%%EOF\n`)
    return Buffer.concat(this.chunks, this.size)
  }
}

async function redactPdf(
  ctx: ToolContext, bytes: Buffer, rectangles: Rectangle[], timeLeft: () => number
): Promise<{ bytes: Buffer; pages: number }> {
  let dir: string | undefined
  try {
    dir = await mkdtemp(path.join(tmpdir(), "ofi-redact-"))
    const source = path.join(dir, "source.pdf")
    const output = path.join(dir, "result.pdf")
    await writeFile(source, bytes, { mode: 0o600, flag: "wx" })
    await runPoppler(ctx, "pdftoppm", [
      "-f", "1", "-l", String(MAX_PAGES + 1), "-scale-to", String(RASTER_SCALE),
      "-cropbox", "-forcenum", source, path.join(dir, "page"),
    ], timeLeft)
    const files = (await readdir(dir))
      .filter((name) => /^page-\d+\.ppm$/.test(name))
      .map((name) => ({ name, page: Number(name.slice(5, -4)) }))
      .sort((a, b) => a.page - b.page)
    if (files.length > MAX_PAGES) {
      throw new HomeToolError("too_large", `PDF redaction supports at most ${MAX_PAGES} pages.`)
    }
    if (!files.length || files.some(({ page }, index) => page !== index + 1)) {
      throw unavailable("Poppler did not render a complete sequence of PDF pages.")
    }
    if (rectangles.some(({ page }) => page > files.length)) {
      throw invalid("A rectangle refers to a page that does not exist.")
    }
    const pdf = new RasterPdf(files.length)
    for (const { name, page } of files) {
      timeLeft()
      const { width, height, pixels } = await readRaster(path.join(dir, name))
      for (const rectangle of rectangles.filter((box) => box.page === page)) {
        const { x, y, width: boxWidth, height: boxHeight } = rectangle
        if (x + boxWidth > width || y + boxHeight > height) {
          throw invalid(`A rectangle lies outside the rendered dimensions of page ${page} (${width} × ${height} pixels).`)
        }
        for (let row = y; row < y + boxHeight; row++) {
          const start = (row * width + x) * 3
          pixels.fill(0, start, start + boxWidth * 3)
        }
      }
      pdf.addPage(width, height, await compress(pixels))
    }
    const rebuilt = pdf.finish()
    await writeFile(output, rebuilt, { mode: 0o600, flag: "wx" })
    const extracted = await runPoppler(ctx, "pdftotext", [output, "-"], timeLeft)
    if (extracted !== "\f".repeat(files.length)) {
      throw unavailable("The rebuilt PDF failed text-layer or page-count verification.")
    }
    return { bytes: rebuilt, pages: files.length }
  } catch (error) {
    if (error instanceof HomeToolError) throw error
    throw unavailable("PDF redaction or verification could not be completed.")
  } finally {
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {
        throw unavailable("The private PDF staging directory could not be removed.")
      })
    }
  }
}

export const tool: ToolDefinition = {
  name: "local_redact_document",
  title: "Hide private details in a document",
  description:
    "Create a new workspace artifact from one approved .txt or .pdf file. " +
    "Use exact case-sensitive replacements for UTF-8 .txt or explicit page rectangles " +
    "for .pdf (one-based page, top-left pixel coordinates on the rotated crop-box raster scaled to 1600 pixels). " +
    "PDF output is image-only and verified with pdftotext before publishing. The tool does not discover sensitive content.",
  effect: "write",
  tags: ["workspace", "documents"],
  inputSchema: {
    ...schema({
      targetId: stringProperty("Configured workspace target ID.", { minLength: 1, maxLength: 200 }),
      file: stringProperty("Approved workspace artifact ID or relative file path.", { minLength: 1, maxLength: 1024 }),
      replacements: {
        type: "array", minItems: 1, maxItems: MAX_REPLACEMENTS,
        description: "For .txt only. In order, replace every exact occurrence; use an empty replace to delete.",
        items: schema({
          find: stringProperty("Non-empty literal to remove.", { minLength: 1, maxLength: MAX_LITERAL }),
          replace: stringProperty("Literal replacement, possibly empty.", { maxLength: MAX_LITERAL }),
        }, ["find", "replace"]),
      },
      rectangles: {
        type: "array", minItems: 1, maxItems: MAX_RECTANGLES,
        description: "For .pdf only. Coordinates are integers on the rotated crop-box raster. X runs right and Y down.",
        items: schema({
          page: { type: "integer", minimum: 1, maximum: MAX_PAGES },
          x: { type: "integer", minimum: 0, maximum: MAX_SIDE - 1 },
          y: { type: "integer", minimum: 0, maximum: MAX_SIDE - 1 },
          width: { type: "integer", minimum: 1, maximum: MAX_SIDE },
          height: { type: "integer", minimum: 1, maximum: MAX_SIDE },
        }, ["page", "x", "y", "width", "height"]),
      },
    }, ["targetId", "file"]),
    oneOf: [{ required: ["replacements"] }, { required: ["rectangles"] }],
  },
  async run(ctx, input) {
    const deadline = performance.now() + DEADLINE_MS
    const timeLeft = (): number => {
      const remaining = Math.floor(deadline - performance.now())
      if (remaining < 1) throw new HomeToolError("timeout", "Document redaction exceeded its deadline.")
      return remaining
    }
    const { targetId, file, replacements, rectangles } =
      parseObject(input, ["targetId", "file", "replacements", "rectangles"])
    if (typeof targetId !== "string" || !targetId.trim() || targetId.length > 200) {
      throw invalid("targetId must identify a configured workspace.")
    }
    if (typeof file !== "string" || !file.trim() || file.length > 1024 ||
      /[\\\x00-\x1f\x7f-\x9f]/.test(file) || /^[A-Za-z]:/.test(file.trim()) ||
      file.trim().split("/").some((segment) => !segment || segment === "." || segment === "..")) {
      throw invalid("file must be an approved artifact ID or a relative workspace path.")
    }
    if ((replacements === undefined) === (rectangles === undefined)) {
      throw invalid("Supply either replacements for text or rectangles for PDF.")
    }
    const edits = replacements === undefined ? undefined : parseList(replacements, MAX_REPLACEMENTS, parseReplacement)
    const boxes = rectangles === undefined ? undefined : parseList(rectangles, MAX_RECTANGLES, parseRectangle)
    const home = requireHome(ctx.home)
    const target = requireTarget(home, targetId.trim(), "workspace")
    const workspace = home.workspace
    if (!workspace) throw unavailable("Workspace access is not configured.")
    if (boxes && typeof ctx.exec !== "function") throw unavailable("PDF processing is not configured.")

    let opened
    try {
      // Workspace open can return a prefix. Request one extra byte to detect
      // oversized sources rather than quietly redacting a truncated document.
      opened = await workspace.open(target.id, file.trim(), MAX_INPUT + 1)
    } catch (error) {
      if (error instanceof HomeToolError) throw error
      throw unavailable("The selected workspace file could not be opened.")
    }
    timeLeft()
    if (opened.bytes.length > MAX_INPUT) {
      throw new HomeToolError("too_large", "The selected file exceeds 8 MiB.")
    }

    const extension = path.extname(opened.name).toLowerCase()
    const pdfHeader = opened.bytes.subarray(0, 5).toString("ascii") === "%PDF-"
    let name: string
    let bytes: Buffer
    let pages: number | undefined
    if (edits && extension === ".txt" && !opened.bytes.subarray(0, 1024).includes("%PDF-")) {
      name = "redacted.txt"
      bytes = redactText(opened.bytes, edits, timeLeft)
    } else if (boxes && extension === ".pdf" && pdfHeader) {
      name = "redacted.pdf"
      const rebuilt = await redactPdf(ctx, opened.bytes, boxes, timeLeft)
      bytes = rebuilt.bytes
      pages = rebuilt.pages
    } else {
      throw new HomeToolError("unsupported", "Use replacements with a UTF-8 .txt file or rectangles with a .pdf file starting with %PDF-.")
    }

    timeLeft()
    let artifact
    try {
      artifact = await workspace.publish(target.id, name, bytes)
    } catch (error) {
      if (error instanceof HomeToolError) throw error
      throw unavailable("The redacted artifact could not be published.")
    }
    return { targetId: target.id, artifact, ...(pages === undefined ? {} : { pages }) }
  },
}
