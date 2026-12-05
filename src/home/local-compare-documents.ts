import type { ToolContext, ToolDefinition } from "../types.ts"
import { ToolInputError, assertObject, schema, str, stringProperty } from "../tools/validate.ts"
import { HomeToolError, requireHome, requireTarget, type WorkspaceAccess } from "./contract.ts"

const MAX_FILE_LENGTH = 1024
const MAX_INPUT_BYTES = 4 * 1024 * 1024
const MAX_TEXT_BYTES = 1024 * 1024
const MAX_PDF_PAGES = 200
const MAX_LINES = 25_000
const DEADLINE_MS = 25_000
const PDF_TIMEOUT_MS = 10_000
const MAX_EXCERPT_CHARACTERS = 512
// Budget the JSON-escaped entries, leaving room for metadata and the RPC wrapper.
const MAX_CHANGE_BYTES_PER_SIDE = 40 * 1024
const PDF_SIGNATURE = Buffer.from("%PDF-")

interface Line {
  text: string
  line: number
  page?: number
}

function workspaceSelector(file: string): string {
  const artifact = /^artifact:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(file)
  // The gateway workspace API uses the same opaque id returned by local_pick_file.
  // Translate before reading so a named artifact cannot fall through to a path.
  if (artifact) return `art_${artifact[1].toLowerCase()}`
  if (
    /^[a-z][a-z0-9+.-]*:/i.test(file) ||
    /[\\\u0000-\u001f\u007f-\u009f]/.test(file) ||
    file.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new ToolInputError("files must be relative workspace paths or artifact:<UUID> selectors")
  }
  return file
}

function timeout(): HomeToolError {
  return new HomeToolError("timeout", "Document comparison timed out.")
}

async function openDocument(
  workspace: WorkspaceAccess,
  targetId: string,
  selector: string,
  remainingMs: number
): Promise<Buffer> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const opened = await Promise.race([
      workspace.open(targetId, selector, MAX_INPUT_BYTES + 1),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeout()), remainingMs)
      }),
    ])
    if (!opened || !Buffer.isBuffer(opened.bytes)) {
      throw new HomeToolError("unavailable", "The workspace did not return readable document bytes.")
    }
    if (opened.bytes.byteLength > MAX_INPUT_BYTES) {
      throw new HomeToolError("too_large", "Each document must be at most 4 MiB.")
    }
    return opened.bytes
  } catch (error) {
    if (error instanceof HomeToolError) throw error
    throw new HomeToolError("unavailable", "A selected workspace document could not be read.")
  } finally {
    clearTimeout(timer)
  }
}

async function extractPdfPages(ctx: ToolContext, bytes: Buffer, remainingMs: number): Promise<string[]> {
  let result
  try {
    result = await ctx.exec(
      "pdftotext",
      ["-f", "1", "-l", String(MAX_PDF_PAGES + 1), "-enc", "UTF-8", "-eol", "unix", "-", "-"],
      { input: bytes, timeoutMs: Math.min(PDF_TIMEOUT_MS, remainingMs), maxBytes: MAX_TEXT_BYTES + 1 }
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      throw new HomeToolError("unavailable", "PDF comparison requires pdftotext (poppler-utils) on the gateway.")
    }
    throw new HomeToolError("unavailable", "PDF text extraction could not be run.")
  }
  if (result.timedOut) throw timeout()
  if (result.code === 127) {
    throw new HomeToolError("unavailable", "PDF comparison requires pdftotext (poppler-utils) on the gateway.")
  }
  if (result.code !== 0) {
    throw new HomeToolError("unsupported", "The PDF text could not be read. Check whether the PDF is damaged or protected.")
  }
  if (Buffer.byteLength(result.stdout) > MAX_TEXT_BYTES) {
    throw new HomeToolError("too_large", "The extracted PDF text exceeds 1 MiB.")
  }
  // Poppler appends a form feed after every page, including empty pages.
  // Keep internal empty entries so subsequent pages retain their numbering.
  const pages = result.stdout.split("\f")
  if (pages.at(-1) !== "") {
    throw new HomeToolError("unavailable", "PDF text extraction did not return complete page boundaries.")
  }
  pages.pop()
  if (pages.length > MAX_PDF_PAGES) {
    throw new HomeToolError("too_large", `PDFs must have at most ${MAX_PDF_PAGES} pages.`)
  }
  return pages
}

function decodeText(bytes: Buffer): string {
  if (bytes.byteLength > MAX_TEXT_BYTES) {
    throw new HomeToolError("too_large", "Plain text documents must be at most 1 MiB.")
  }
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    throw new HomeToolError("unsupported", "Only UTF-8 plain text and text-layer PDFs are supported.")
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text)) {
    throw new HomeToolError("unsupported", "Only UTF-8 plain text and text-layer PDFs are supported.")
  }
  return text
}

async function documentLines(ctx: ToolContext, bytes: Buffer, remainingMs: number) {
  const pdf = bytes.subarray(0, PDF_SIGNATURE.length).equals(PDF_SIGNATURE)
  const pages = pdf ? await extractPdfPages(ctx, bytes, remainingMs) : [decodeText(bytes)]
  const lines: Line[] = []
  const pagesWithoutText: number[] = []
  for (const [pageIndex, page] of pages.entries()) {
    const start = lines.length
    for (const [lineIndex, text] of page.split(/\r\n?|\n/).entries()) {
      if (!text.trim()) continue
      lines.push({ text, line: lineIndex + 1, ...(pdf ? { page: pageIndex + 1 } : {}) })
      if (lines.length > MAX_LINES) {
        throw new HomeToolError("too_large", `Each document must have at most ${MAX_LINES} nonblank lines.`)
      }
    }
    if (pdf && lines.length === start) pagesWithoutText.push(pageIndex + 1)
  }
  if (pdf && lines.length === 0) {
    throw new HomeToolError("unsupported", "The PDF has no extractable text. OCR is not performed by this tool.")
  }
  return {
    lines,
    summary: {
      format: pdf ? "pdf" : "text",
      lineCount: lines.length,
      ...(pdf ? { pageCount: pages.length, pagesWithoutText } : {}),
    },
  }
}

function excerpt({ text, ...location }: Line): Line & { textTruncated?: true } {
  if (text.length <= MAX_EXCERPT_CHARACTERS) return { ...location, text }
  // In UTF-16, any 512 code points occupy at most 1024 code units.
  const prefix = text.slice(0, MAX_EXCERPT_CHARACTERS * 2)
  const characters = Array.from(prefix)
  if (characters.length <= MAX_EXCERPT_CHARACTERS && prefix.length === text.length) {
    return { ...location, text }
  }
  return {
    ...location,
    text: characters.slice(0, MAX_EXCERPT_CHARACTERS).join(""),
    textTruncated: true,
  }
}

function findChanges(source: Line[], other: Line[]) {
  const available = new Map<string, number>()
  for (const { text } of other) {
    available.set(text, (available.get(text) ?? 0) + 1)
  }
  let count = 0
  let usedBytes = 0
  let truncated = false
  const lines: ReturnType<typeof excerpt>[] = []
  for (const line of source) {
    const matches = available.get(line.text) ?? 0
    if (matches > 0) {
      available.set(line.text, matches - 1)
      continue
    }
    count += 1
    if (usedBytes >= MAX_CHANGE_BYTES_PER_SIDE) continue
    const entry = excerpt(line)
    const bytes = Buffer.byteLength(JSON.stringify(entry)) + 1
    if (usedBytes + bytes > MAX_CHANGE_BYTES_PER_SIDE) {
      usedBytes = MAX_CHANGE_BYTES_PER_SIDE
      continue
    }
    lines.push(entry)
    usedBytes += bytes
    truncated ||= entry.textTruncated === true
  }
  return { count, lines, truncated: truncated || lines.length < count }
}

export const tool: ToolDefinition = {
  name: "local_compare_documents",
  title: "Compare two local documents",
  description:
    "Read two files chosen by the caller from one granted workspace and compare their nonblank lines. " +
    "Pass files in before/after order, using relative workspace paths, artifact:<UUID> selectors, or existing workspace artifact ids. " +
    "Supports UTF-8 plain text and PDF text layers (requires pdftotext; no OCR). " +
    "Reports line occurrences added and removed with source line and PDF page numbers. " +
    "Reordering alone does not count as additions or removals. This is a textual comparison and writes no artifact.",
  effect: "read",
  tags: ["workspace", "documents"],
  inputSchema: schema(
    {
      targetId: stringProperty("Id of a granted workspace target.", { minLength: 1, maxLength: 200 }),
      files: {
        type: "array",
        description: "Exactly two caller-approved documents in before/after order.",
        items: { type: "string", minLength: 1, maxLength: MAX_FILE_LENGTH },
        minItems: 2,
        maxItems: 2,
      },
    },
    ["targetId", "files"]
  ),
  async run(ctx, input) {
    assertObject(input)
    if (Object.keys(input).some((key) => key !== "targetId" && key !== "files")) {
      throw new ToolInputError("Pass only targetId and files")
    }
    const targetId = str(input, "targetId", { min: 1, max: 200 })
    if (!Array.isArray(input.files) || input.files.length !== 2) {
      throw new ToolInputError("files must contain exactly two documents in before/after order")
    }
    const { 0: beforeInput, 1: afterInput } = input.files
    const files = { before: beforeInput, after: afterInput }
    const beforeFile = str(files, "before", { min: 1, max: MAX_FILE_LENGTH })
    const afterFile = str(files, "after", { min: 1, max: MAX_FILE_LENGTH })
    const beforeSelector = workspaceSelector(beforeFile)
    const afterSelector = workspaceSelector(afterFile)

    const home = requireHome(ctx.home)
    const target = requireTarget(home, targetId, "workspace")
    if (typeof home.workspace?.open !== "function") {
      throw new HomeToolError("unavailable", "This workspace is not configured.")
    }
    const deadline = performance.now() + DEADLINE_MS
    const remainingMs = () => {
      const remaining = Math.floor(deadline - performance.now())
      if (remaining <= 0) throw timeout()
      return remaining
    }
    const beforeBytes = await openDocument(home.workspace, target.id, beforeSelector, remainingMs())
    const afterBytes = await openDocument(home.workspace, target.id, afterSelector, remainingMs())
    const before = await documentLines(ctx, beforeBytes, remainingMs())
    const after = await documentLines(ctx, afterBytes, remainingMs())
    const sameText =
      before.lines.length === after.lines.length &&
      before.lines.every((line, index) => line.text === after.lines[index].text)
    const additions = findChanges(after.lines, before.lines)
    const removals = findChanges(before.lines, after.lines)
    remainingMs()
    return {
      targetId: target.id,
      before: { file: beforeFile, ...before.summary },
      after: { file: afterFile, ...after.summary },
      sameText,
      additions,
      removals,
    }
  },
}
