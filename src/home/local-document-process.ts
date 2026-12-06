import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { ToolContext, ToolDefinition } from "../types.ts"
import { schema, stringProperty } from "../tools/validate.ts"
import {
  HomeToolError,
  requireHome,
  requireTarget,
  type WorkspaceAccess,
  type WorkspaceArtifact,
} from "./contract.ts"

/**
 * Fixed document operations on workspace files: merge PDFs, extract a PDF's
 * text layer, and OCR one image into a searchable PDF. The caller selects
 * inputs only by workspace artifact id or by relative workspace path; all
 * subprocess arguments are generated inside a private temporary directory
 * and there is no shell, so no caller-supplied path, option or command ever
 * reaches a binary.
 */

/** Whole-call deadline. The gateway kills a tool call at 120 s; this tool
 * stops starting new work at 90 s so workspace reads, the subprocess, the
 * output read and the publish all fit inside that bound when chained. */
export const DOCUMENT_PROCESS_DEADLINE_MS = 90_000
/** Per-binary caps; every exec also receives only the time left before the
 * whole-call deadline, whichever is smaller. */
export const PDF_MERGE_TIMEOUT_MS = 60_000
export const PDF_TEXT_TIMEOUT_MS = 30_000
export const IMAGE_OCR_TIMEOUT_MS = 60_000

/** Largest single input (PDF or image) read from the workspace. */
export const MAX_DOCUMENT_INPUT_BYTES = 16 * 1024 * 1024
/** Largest combined size of all inputs of one call. */
export const MAX_TOTAL_INPUT_BYTES = 32 * 1024 * 1024
/** Most PDFs one merge may combine. */
export const MAX_MERGE_INPUTS = 10
/**
 * Largest artifact this tool may publish: the shared workspace
 * per-artifact cap. Every published output — merged PDF, extracted text
 * and OCR searchable PDF — is limited to this, whatever the operation.
 * (The total *input* cap below stays higher because a merge legitimately
 * combines several inputs into one capped artifact.)
 */
export const MAX_OUTPUT_ARTIFACT_BYTES = 16 * 1024 * 1024
/**
 * Largest UTF-8 prefix of extracted text returned inline in the result.
 * The full bounded text is published as an artifact; only this preview
 * travels in the RPC JSON. 12 KiB stays far below the gateway's 256 KiB
 * result limit even under worst-case JSON escaping, where a one-byte
 * control character expands to a six-character `\u00XX` escape (a 6x
 * expansion of 12 KiB is still only ~72 KiB of JSON).
 */
export const MAX_TEXT_PREVIEW_BYTES = 12 * 1024
/** stdout/stderr capture passed to ctx.exec for the fixed binaries. */
export const MAX_EXEC_OUTPUT_BYTES = 64 * 1024

const MAX_TARGET_ID_LENGTH = 200
const MAX_ARTIFACT_ID_LENGTH = 200
const MAX_FILE_LENGTH = 1024

export const DOCUMENT_OPERATIONS = [
  "merge_pdfs",
  "extract_text",
  "ocr_to_pdf",
] as const
export type DocumentOperation = (typeof DOCUMENT_OPERATIONS)[number]

const PDF_MERGE_NAME = "merged.pdf"
const EXTRACTED_TEXT_NAME = "extracted.txt"
const SEARCHABLE_PDF_NAME = "searchable.pdf"

const PDF_SIGNATURE = Buffer.from("%PDF-", "utf8")
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex")
const JPEG_SIGNATURE = Buffer.from("ffd8ff", "hex")
const TIFF_LE_SIGNATURE = Buffer.from([0x49, 0x49, 0x2a, 0x00])
const TIFF_BE_SIGNATURE = Buffer.from([0x4d, 0x4d, 0x00, 0x2a])

function invalid(message: string): HomeToolError {
  return new HomeToolError("invalid", message)
}

function unavailable(message: string): HomeToolError {
  return new HomeToolError("unavailable", message)
}

type ImageFormat = "png" | "jpeg" | "tiff"

/** Sniff an image from its signature bytes; null when not PNG, JPEG or TIFF. */
export function detectImageFormat(bytes: Uint8Array): ImageFormat | null {
  const buffer = Buffer.from(bytes)
  if (buffer.subarray(0, PNG_SIGNATURE.byteLength).equals(PNG_SIGNATURE)) {
    return "png"
  }
  if (buffer.subarray(0, JPEG_SIGNATURE.byteLength).equals(JPEG_SIGNATURE)) {
    return "jpeg"
  }
  if (
    buffer.subarray(0, 4).equals(TIFF_LE_SIGNATURE) ||
    buffer.subarray(0, 4).equals(TIFF_BE_SIGNATURE)
  ) {
    return "tiff"
  }
  return null
}

/**
 * The workspace contract's artifact selector form, `artifact:<UUID>`.
 * Such a selector also *looks like* a one-segment relative path, so
 * artifact shape takes precedence wherever the two overlap: an exact
 * `artifact:<UUID>` selector is preserved unchanged when passed to
 * `workspace.open`, never reinterpreted (or rejected) as a path.
 */
const ARTIFACT_SELECTOR_PATTERN =
  /^artifact:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const BARE_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** True when a selector has the contract's exact `artifact:<UUID>` shape. */
export function isArtifactSelector(selector: string): boolean {
  return ARTIFACT_SELECTOR_PATTERN.test(selector)
}

/**
 * Canonicalize an `artifactIds` entry for `workspace.open`: the full
 * `artifact:<UUID>` form is preserved byte-for-byte, a bare UUID is
 * normalized to that same contract form, and any other id shape is passed
 * through unchanged for the workspace to resolve.
 */
function normalizeArtifactSelector(selector: string): string {
  if (isArtifactSelector(selector)) return selector
  if (BARE_UUID_PATTERN.test(selector)) {
    return `artifact:${selector.toLowerCase()}`
  }
  return selector
}

/**
 * UTF-8-byte-bounded prefix of `text` for inline return. Iterates code
 * points so a multi-byte character is never split across the cap, and
 * stops as soon as the cap would be exceeded (`truncated` then reports
 * that more text exists beyond the preview).
 */
function previewText(
  text: string,
  maxBytes: number
): { preview: string; previewTruncated: boolean } {
  let preview = ""
  let bytes = 0
  for (const character of text) {
    const characterBytes = Buffer.byteLength(character, "utf8")
    if (bytes + characterBytes > maxBytes) {
      return { preview, previewTruncated: true }
    }
    preview += character
    bytes += characterBytes
  }
  return { preview, previewTruncated: false }
}

function isPdf(bytes: Uint8Array): boolean {
  return Buffer.from(bytes)
    .subarray(0, PDF_SIGNATURE.byteLength)
    .equals(PDF_SIGNATURE)
}

interface ParsedInput {
  targetId: string
  operation: DocumentOperation
  /** Exactly one source kind; `selectors` keeps the caller's order. */
  source: "artifactIds" | "files"
  selectors: string[]
}

const ALLOWED_INPUT_KEYS = new Set([
  "targetId",
  "operation",
  "artifactIds",
  "files",
])

function parseSelectorList(
  value: unknown,
  key: "artifactIds" | "files",
  maxSelectorLength: number
): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    throw invalid(`${key} must be an array of strings.`)
  }
  if (value.length > MAX_MERGE_INPUTS) {
    throw invalid(
      `${key} must contain at most ${MAX_MERGE_INPUTS} entries.`
    )
  }
  const selectors = value.map((entry) => {
    if (typeof entry !== "string") {
      throw invalid(`${key} entries must be strings.`)
    }
    const selector = entry.trim()
    if (!selector) {
      throw invalid(`${key} entries must not be empty.`)
    }
    if (selector.length > maxSelectorLength) {
      throw invalid(
        `${key} entries must be at most ${maxSelectorLength} characters.`
      )
    }
    // eslint-disable-next-line no-control-regex
    if (/[\s\u0000-\u001f\u007f-\u009f\\]/.test(selector)) {
      throw invalid(
        `${key} entries must not contain whitespace, control characters or backslashes.`
      )
    }
    return selector
  })
  if (new Set(selectors).size !== selectors.length) {
    throw invalid(`${key} entries must not repeat the same input.`)
  }
  return selectors
}

function validateRelativeFile(file: string): void {
  // An exact `artifact:<UUID>` entry matches both the artifact-selector
  // shape and a one-segment relative-path shape; artifact wins. It is
  // passed to workspace.open unchanged rather than validated as a path.
  if (isArtifactSelector(file)) return
  const segments = file.split("/")
  if (
    file.startsWith("/") ||
    /^[A-Za-z]:/.test(file) ||
    segments.some(
      (segment) => segment === "" || segment === "." || segment === ".."
    )
  ) {
    throw invalid(
      "files entries must be relative workspace paths without empty, '.' or '..' segments."
    )
  }
}

function validateArtifactId(artifactId: string): void {
  if (
    artifactId === "." ||
    artifactId === ".." ||
    artifactId.includes("/")
  ) {
    throw invalid("artifactIds entries must be workspace artifact ids.")
  }
}

function parseInput(input: Record<string, unknown>): ParsedInput {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw invalid("arguments must be an object.")
  }
  const unsupportedKeys = Object.keys(input)
    .filter((key) => !ALLOWED_INPUT_KEYS.has(key))
    .sort()
  if (unsupportedKeys.length > 0) {
    throw invalid(
      `Unsupported argument(s): ${unsupportedKeys.join(", ")}. ` +
        "local_document_process accepts only targetId, operation, and one of artifactIds or files; " +
        "absolute paths, commands and subprocess options are not accepted."
    )
  }

  const rawTargetId = input.targetId
  if (typeof rawTargetId !== "string" || !rawTargetId.trim()) {
    throw invalid("targetId is required and must be a string.")
  }
  const targetId = rawTargetId.trim()
  if (targetId.length > MAX_TARGET_ID_LENGTH) {
    throw invalid(
      `targetId must be at most ${MAX_TARGET_ID_LENGTH} characters.`
    )
  }

  const rawOperation = input.operation
  if (typeof rawOperation !== "string") {
    throw invalid(
      `operation is required and must be one of: ${DOCUMENT_OPERATIONS.join(", ")}.`
    )
  }
  const operation = rawOperation.trim()
  if (!(DOCUMENT_OPERATIONS as readonly string[]).includes(operation)) {
    throw invalid(
      `operation must be one of: ${DOCUMENT_OPERATIONS.join(", ")}.`
    )
  }

  const artifactIds = parseSelectorList(
    input.artifactIds,
    "artifactIds",
    MAX_ARTIFACT_ID_LENGTH
  )
  const files = parseSelectorList(input.files, "files", MAX_FILE_LENGTH)
  if (artifactIds !== undefined && files !== undefined) {
    throw invalid(
      "Pass either artifactIds or files, not both: mixing the two would make the input order ambiguous."
    )
  }
  if (artifactIds === undefined && files === undefined) {
    throw invalid(
      "Pass artifactIds (selected artifacts) or files (relative workspace paths) to choose the input document(s)."
    )
  }

  const source = artifactIds !== undefined ? "artifactIds" : "files"
  const rawSelectors = (artifactIds ?? files) as string[]
  if (rawSelectors.length === 0) {
    throw invalid(`${source} must name at least one input.`)
  }
  let selectors: string[]
  if (source === "files") {
    rawSelectors.forEach(validateRelativeFile)
    selectors = rawSelectors
  } else {
    // Canonicalize to the contract's `artifact:<UUID>` form first, so a
    // bare UUID and its prefixed form also collide as duplicates.
    selectors = rawSelectors.map(normalizeArtifactSelector)
    selectors.forEach(validateArtifactId)
    if (new Set(selectors).size !== selectors.length) {
      throw invalid("artifactIds entries must not repeat the same input.")
    }
  }

  const typedOperation = operation as DocumentOperation
  if (typedOperation === "merge_pdfs" && selectors.length < 2) {
    throw invalid("merge_pdfs requires at least two PDF inputs.")
  }
  if (typedOperation !== "merge_pdfs" && selectors.length !== 1) {
    throw invalid(`${typedOperation} requires exactly one input.`)
  }

  return { targetId, operation: typedOperation, source, selectors }
}

interface LoadedInput {
  bytes: Buffer
}

function errorText(error: unknown): string {
  if (error instanceof Error) return `${error.name} ${error.message}`
  return String(error)
}

function isMissingBinaryError(error: unknown): boolean {
  const text = errorText(error).toLowerCase()
  return text.includes("enoent") || text.includes("not found")
}

export const tool: ToolDefinition = {
  name: "local_document_process",
  title: "Convert or read a document",
  description:
    "Run one fixed document operation on workspace files chosen by targetId " +
    "plus artifactIds (selected artifacts) or files (relative workspace " +
    "paths) — exactly one of the two. Operations: merge_pdfs (combine at " +
    "least two PDFs, in the given order, into merged.pdf via pdfunite), " +
    "extract_text (one PDF to extracted.txt via pdftotext; the full text " +
    "is published as the artifact and only a preview of at most 12 KiB " +
    "UTF-8, flagged by previewTruncated, is returned inline), and ocr_to_pdf (one PNG, JPEG or TIFF " +
    "image to a searchable searchable.pdf via tesseract). The result " +
    "artifact is published back to the same workspace target and its " +
    "metadata ({ artifactId, name, size }) is returned. No shell, command, " +
    "subprocess option, absolute path or output name may be supplied: the " +
    "tool writes inputs under generated names in a private temporary " +
    "directory and only ever runs pdfunite, pdftotext or tesseract with " +
    "fixed arguments. Inputs are limited to 16 MiB each and 32 MiB in " +
    "total; every published artifact is limited to the workspace " +
    "per-artifact cap of 16 MiB. An artifactIds entry in the contract " +
    "form artifact:<UUID> is preserved unchanged (a bare UUID is " +
    "normalized to that form). If pdftotext/pdfunite (poppler-utils) or tesseract " +
    "(tesseract-ocr) is not installed on the gateway, the call fails as " +
    "unavailable naming the missing dependency and publishes nothing.",
  effect: "write",
  tags: ["workspace", "documents"],
  inputSchema: schema(
    {
      targetId: stringProperty(
        "Id of a configured workspace target, for example from home_list_devices. All reads and the published result stay inside this target.",
        { maxLength: MAX_TARGET_ID_LENGTH }
      ),
      operation: stringProperty(
        "Fixed operation: merge_pdfs (at least two PDFs), extract_text (exactly one PDF) or ocr_to_pdf (exactly one PNG, JPEG or TIFF image).",
        {
          maxLength: 32,
          enum: [...DOCUMENT_OPERATIONS],
        }
      ),
      artifactIds: {
        type: "array",
        description:
          "Ids of artifacts already shared to this workspace target, in processing order: the contract form artifact:<UUID> is preserved unchanged, a bare UUID is normalized to artifact:<UUID>. Pass this or files, never both.",
        items: { type: "string", minLength: 1, maxLength: MAX_ARTIFACT_ID_LENGTH },
        maxItems: MAX_MERGE_INPUTS,
      },
      files: {
        type: "array",
        description:
          "Relative workspace paths under the target, in processing order. Absolute paths and '..' segments are rejected. An entry exactly matching artifact:<UUID> keeps that artifact-selector form instead of being treated as a path. Pass this or artifactIds, never both.",
        items: { type: "string", minLength: 1, maxLength: MAX_FILE_LENGTH },
        maxItems: MAX_MERGE_INPUTS,
      },
    },
    ["targetId", "operation"]
  ),
  async run(ctx: ToolContext, input: Record<string, unknown>) {
    const parsed = parseInput(input)
    const home = requireHome(ctx?.home)
    const target = requireTarget(home, parsed.targetId, "workspace")

    const workspace: WorkspaceAccess | undefined = home.workspace
    if (!workspace ||
      typeof workspace.open !== "function" ||
      typeof workspace.publish !== "function") {
      throw unavailable(
        "Workspace access is not configured for this target; no document was read."
      )
    }
    if (typeof ctx?.exec !== "function") {
      throw unavailable(
        "No local document processor is available on the gateway; no document was read."
      )
    }

    const now = (): number => {
      try {
        const value =
          typeof ctx.now === "function" ? ctx.now() : Date.now()
        return Number.isFinite(value) ? value : Date.now()
      } catch {
        return Date.now()
      }
    }
    const startedAt = now()
    const deadline = startedAt + DOCUMENT_PROCESS_DEADLINE_MS
    const checkDeadline = (stage: string): number => {
      const remainingMs = deadline - now()
      if (remainingMs <= 0) {
        throw new HomeToolError(
          "timeout",
          `Document processing exceeded the ${DOCUMENT_PROCESS_DEADLINE_MS / 1000}-second deadline before ${stage}; no artifact was published.`
        )
      }
      return remainingMs
    }

    const binaryHints: Record<string, string> = {
      pdfunite: "Install the poppler-utils package on the gateway.",
      pdftotext: "Install the poppler-utils package on the gateway.",
      tesseract: "Install the tesseract-ocr package on the gateway.",
    }

    /**
     * Run one fixed binary with generated arguments only. The subprocess's
     * own stderr is never surfaced: it can mention private temporary paths
     * or document contents. A missing binary (exit 127 / ENOENT) is
     * reported as unavailable with the install hint; a timeout is a
     * timeout; any other failure is a generic unavailable.
     */
    const execFixed = async (
      command: string,
      args: string[],
      timeoutCapMs: number
    ): Promise<void> => {
      const timeoutMs = Math.min(timeoutCapMs, checkDeadline(`starting ${command}`))
      let result
      try {
        result = await ctx.exec(command, args, {
          timeoutMs,
          maxBytes: MAX_EXEC_OUTPUT_BYTES,
        })
      } catch (error) {
        if (isMissingBinaryError(error)) {
          throw unavailable(
            `${command} is not installed on the gateway. ${binaryHints[command] ?? ""} No artifact was published.`
          )
        }
        throw unavailable(
          `${command} could not be run on the gateway; no artifact was published.`
        )
      }
      if (!result || typeof result !== "object") {
        throw unavailable(
          `${command} did not return a result; no artifact was published.`
        )
      }
      if (result.timedOut) {
        throw new HomeToolError(
          "timeout",
          `${command} timed out processing the document; no artifact was published.`
        )
      }
      if (result.code === 127) {
        throw unavailable(
          `${command} is not installed on the gateway. ${binaryHints[command] ?? ""} No artifact was published.`
        )
      }
      if (result.code !== 0) {
        const exit =
          Number.isInteger(result.code) && result.code >= 0
            ? ` (exit ${result.code})`
            : ""
        throw unavailable(
          `${command} could not process the input${exit}; no artifact was published.`
        )
      }
    }

    const outputLabel = (kind: "pdf" | "text"): string =>
      kind === "pdf" ? "PDF" : "text"

    /**
     * Read a generated output file only after lstat has proven it is a
     * regular file within the byte cap; oversized or non-regular outputs
     * are rejected without being read into memory.
     */
    const readGeneratedOutput = async (
      dir: string,
      basename: string,
      maxBytes: number,
      kind: "pdf" | "text"
    ): Promise<Buffer> => {
      checkDeadline(`reading the ${outputLabel(kind)} output`)
      const outputPath = path.join(dir, basename)
      let info
      try {
        info = await lstat(outputPath)
      } catch {
        throw unavailable(
          `The document processor produced no ${outputLabel(kind)} output; no artifact was published.`
        )
      }
      if (info.isSymbolicLink() || !info.isFile()) {
        throw unavailable(
          `The document processor did not produce a regular ${outputLabel(kind)} file; no artifact was published.`
        )
      }
      if (info.size > maxBytes) {
        throw new HomeToolError(
          "too_large",
          `The ${outputLabel(kind)} output exceeds the ${maxBytes}-byte limit, so it was not read or published.`
        )
      }
      let bytes: Buffer
      try {
        bytes = await readFile(outputPath)
      } catch {
        throw unavailable(
          `The ${outputLabel(kind)} output could not be read; no artifact was published.`
        )
      }
      if (bytes.byteLength > maxBytes) {
        throw new HomeToolError(
          "too_large",
          `The ${outputLabel(kind)} output exceeds the ${maxBytes}-byte limit, so it was not published.`
        )
      }
      if (kind === "pdf") {
        if (bytes.byteLength === 0) {
          throw unavailable(
            "The document processor produced an empty PDF; no artifact was published."
          )
        }
        if (!isPdf(bytes)) {
          throw unavailable(
            "The document processor did not produce a PDF; no artifact was published."
          )
        }
      }
      return bytes
    }

    /** Publish through the scoped workspace and return sanitized metadata. */
    const publishResult = async (
      name: string,
      bytes: Buffer
    ): Promise<WorkspaceArtifact> => {
      checkDeadline("publishing the result artifact")
      let artifact: WorkspaceArtifact
      try {
        artifact = await workspace.publish(target.id, name, bytes)
      } catch (error) {
        if (error instanceof HomeToolError) throw error
        throw unavailable(
          "The processed document could not be published to the workspace."
        )
      }
      if (!artifact || typeof artifact.artifactId !== "string" || !artifact.artifactId) {
        throw unavailable(
          "The workspace did not confirm the published artifact; the result cannot be relied on."
        )
      }
      return {
        artifactId: artifact.artifactId,
        name:
          typeof artifact.name === "string" && artifact.name
            ? artifact.name
            : name,
        size:
          typeof artifact.size === "number" &&
          Number.isFinite(artifact.size) &&
          artifact.size >= 0
            ? artifact.size
            : bytes.byteLength,
      }
    }

    let dir: string | undefined
    try {
      try {
        dir = await mkdtemp(
          path.join(tmpdir(), `ofi-document-process-${process.pid}-`)
        )
      } catch {
        throw unavailable(
          "A private temporary directory could not be created for document processing."
        )
      }

      // Read and validate every input through the scoped workspace before
      // anything touches disk, in the caller's order.
      const loaded: LoadedInput[] = []
      let totalInputBytes = 0
      for (const selector of parsed.selectors) {
        checkDeadline("reading workspace inputs")
        let opened: { name: string; bytes: Buffer }
        try {
          opened = await workspace.open(
            target.id,
            selector,
            MAX_DOCUMENT_INPUT_BYTES
          )
        } catch (error) {
          if (error instanceof HomeToolError) throw error
          throw unavailable(
            "A selected workspace document could not be read; no artifact was published."
          )
        }
        if (!opened || !(opened.bytes instanceof Uint8Array)) {
          throw unavailable(
            "The workspace did not return readable bytes for a selected document; no artifact was published."
          )
        }
        const bytes = Buffer.from(opened.bytes)
        if (bytes.byteLength === 0) {
          throw invalid("A selected workspace document is empty.")
        }
        if (bytes.byteLength > MAX_DOCUMENT_INPUT_BYTES) {
          throw new HomeToolError(
            "too_large",
            `A selected document exceeds the ${MAX_DOCUMENT_INPUT_BYTES}-byte input limit; no artifact was published.`
          )
        }
        totalInputBytes += bytes.byteLength
        if (totalInputBytes > MAX_TOTAL_INPUT_BYTES) {
          throw new HomeToolError(
            "too_large",
            `The selected documents exceed the ${MAX_TOTAL_INPUT_BYTES}-byte total input limit; no artifact was published.`
          )
        }
        loaded.push({ bytes })
      }

      const writeGenerated = async (
        basename: string,
        bytes: Buffer
      ): Promise<string> => {
        const filePath = path.join(dir as string, basename)
        try {
          await writeFile(filePath, bytes, { mode: 0o600, flag: "wx" })
        } catch {
          throw unavailable(
            "A document could not be staged for processing; no artifact was published."
          )
        }
        return filePath
      }

      if (parsed.operation === "merge_pdfs") {
        const inputPaths: string[] = []
        for (const [index, entry] of loaded.entries()) {
          if (!isPdf(entry.bytes)) {
            throw new HomeToolError(
              "unsupported",
              "merge_pdfs requires every input to be a PDF (starting with the %PDF- signature)."
            )
          }
          inputPaths.push(
            await writeGenerated(`input-${index}.pdf`, entry.bytes)
          )
        }
        const outputPath = path.join(dir, "output.pdf")
        await execFixed("pdfunite", [...inputPaths, outputPath], PDF_MERGE_TIMEOUT_MS)
        const merged = await readGeneratedOutput(
          dir,
          "output.pdf",
          MAX_OUTPUT_ARTIFACT_BYTES,
          "pdf"
        )
        const artifact = await publishResult(PDF_MERGE_NAME, merged)
        return {
          targetId: target.id,
          operation: parsed.operation,
          artifact,
          outputBytes: merged.byteLength,
          inputCount: loaded.length,
          totalInputBytes,
        }
      }

      if (parsed.operation === "extract_text") {
        const entry = loaded[0] as LoadedInput
        if (!isPdf(entry.bytes)) {
          throw new HomeToolError(
            "unsupported",
            "extract_text requires a PDF input (starting with the %PDF- signature)."
          )
        }
        const inputPath = await writeGenerated("input-0.pdf", entry.bytes)
        const outputPath = path.join(dir, "output.txt")
        await execFixed("pdftotext", [inputPath, outputPath], PDF_TEXT_TIMEOUT_MS)
        const textBytes = await readGeneratedOutput(
          dir,
          "output.txt",
          MAX_OUTPUT_ARTIFACT_BYTES,
          "text"
        )
        let text: string
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(textBytes)
        } catch {
          throw unavailable(
            "The extracted text was not valid UTF-8; no artifact was published."
          )
        }
        // Publish the full bounded text; return only a UTF-8-bounded
        // preview inline so the RPC JSON stays far below the gateway's
        // 256 KiB result limit even under worst-case JSON escaping.
        const { preview, previewTruncated } = previewText(
          text,
          MAX_TEXT_PREVIEW_BYTES
        )
        const artifact = await publishResult(EXTRACTED_TEXT_NAME, textBytes)
        return {
          targetId: target.id,
          operation: parsed.operation,
          artifact,
          preview,
          previewTruncated,
          textBytes: textBytes.byteLength,
          inputBytes: entry.bytes.byteLength,
        }
      }

      // ocr_to_pdf
      const entry = loaded[0] as LoadedInput
      const imageFormat = detectImageFormat(entry.bytes)
      if (!imageFormat) {
        throw new HomeToolError(
          "unsupported",
          "ocr_to_pdf requires a PNG, JPEG or TIFF image input (checked by file signature)."
        )
      }
      const extension =
        imageFormat === "png" ? "png" : imageFormat === "jpeg" ? "jpg" : "tif"
      const inputPath = await writeGenerated(
        `input-0.${extension}`,
        entry.bytes
      )
      const outputBase = path.join(dir, "output")
      await execFixed("tesseract", [inputPath, outputBase, "pdf"], IMAGE_OCR_TIMEOUT_MS)
      const pdf = await readGeneratedOutput(
        dir,
        "output.pdf",
        MAX_OUTPUT_ARTIFACT_BYTES,
        "pdf"
      )
      const artifact = await publishResult(SEARCHABLE_PDF_NAME, pdf)
      return {
        targetId: target.id,
        operation: parsed.operation,
        artifact,
        outputBytes: pdf.byteLength,
        inputBytes: entry.bytes.byteLength,
        detectedImageFormat: imageFormat,
      }
    } finally {
      if (dir !== undefined) {
        await rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    }
  },
}
