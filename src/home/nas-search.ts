import { constants as fsConstants, type Dir } from "node:fs"
import { lstat, open, opendir, readlink, realpath, stat } from "node:fs/promises"
import path from "node:path"
import type { ToolContext, ToolDefinition } from "../types.ts"
import {
  num,
  numberProperty,
  schema,
  str,
  stringProperty,
} from "../tools/validate.ts"
import { HomeToolError, requireHome, requireTarget } from "./contract.ts"

/**
 * Bounds for a single `nas_find_document` call. A NAS can be arbitrarily
 * large, so every part of the scan is capped and the result says when a cap
 * stopped the scan from being complete.
 */
export const NAS_FIND_MAX_DEPTH = 6
export const NAS_FIND_MAX_ENTRIES = 2_000
export const NAS_FIND_MAX_FILES = 1_000
export const NAS_FIND_DEFAULT_LIMIT = 10
export const NAS_FIND_MAX_LIMIT = 50
export const NAS_FIND_MAX_TEXT_BYTES = 1024 * 1024
export const NAS_FIND_MAX_PDF_BYTES = 4 * 1024 * 1024
export const NAS_FIND_MAX_PDF_TEXT_BYTES = 1024 * 1024
export const NAS_FIND_DEADLINE_MS = 10_000
export const NAS_FIND_PDF_TIMEOUT_MS = 5_000
export const NAS_FIND_EXCERPT_MAX_CHARS = 320

const MAX_QUERY_LENGTH = 200
const MAX_TARGET_ID_LENGTH = 200
const EXCERPT_BEFORE_CHARS = 80
const EXCERPT_AFTER_CHARS = 160

const SUPPORTED_TEXT_EXTENSIONS = new Set([".txt", ".md"])
const PDF_EXTENSION = ".pdf"

interface NasMatch {
  /** Path relative to the configured NAS root, never an absolute path. */
  path: string
  excerpt: string
}

interface BoundedRead {
  bytes: Buffer
  /** Size reported by fstat for the opened file, which may exceed the read. */
  size: number
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * Build a short, single-line excerpt around the first case-insensitive match
 * of `query` in `text`, or return null when there is no match. Whitespace is
 * collapsed so the excerpt fits one line, and ellipses mark cut context.
 */
function excerptFor(text: string, query: string): string | null {
  const match = new RegExp(escapeRegExp(query), "i").exec(text)
  if (!match) return null
  const index = match.index
  const matchLength = match[0].length
  let end = Math.min(text.length, index + matchLength + EXCERPT_AFTER_CHARS)
  let start = Math.max(0, index - EXCERPT_BEFORE_CHARS)
  if (end - start > NAS_FIND_EXCERPT_MAX_CHARS) {
    end = start + NAS_FIND_EXCERPT_MAX_CHARS
  }
  const slice = text.slice(start, end).replace(/\s+/g, " ").trim()
  return `${start > 0 ? "…" : ""}${slice}${end < text.length ? "…" : ""}`
}

/** True when `candidate` is `root` itself or lexically underneath it. */
function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  )
}

/** Render an OS relative path with forward slashes for stable output. */
function toPosixPath(relative: string): string {
  return relative.split(path.sep).join("/")
}

export const tool: ToolDefinition = {
  name: "nas_find_document",
  title: "Find a document on the NAS",
  description:
    "Search the contents of .txt, .md and text-layer PDF documents under one configured NAS folder for case-insensitive text. " +
    "Returns paths relative to that NAS folder together with a short excerpt around the first match in each file. " +
    "The search is bounded (depth, entry count, file size and time) and never follows symlinks; when a bound or an unreadable " +
    "file stops the scan early the result is marked incomplete instead of claiming every document was searched. " +
    "PDF text comes from the local pdftotext binary when it is installed; without it PDFs are skipped and reported as unsupported.",
  effect: "read",
  tags: ["nas"],
  inputSchema: schema(
    {
      targetId: stringProperty(
        "Configured NAS target id from the home targets. Only targets of kind nas can be used.",
        { maxLength: MAX_TARGET_ID_LENGTH }
      ),
      query: stringProperty(
        "Case-insensitive text to search for in document contents.",
        { minLength: 1, maxLength: MAX_QUERY_LENGTH }
      ),
      limit: numberProperty(
        `Maximum matches to return (default ${NAS_FIND_DEFAULT_LIMIT}, maximum ${NAS_FIND_MAX_LIMIT}).`,
        { integer: true, minimum: 1, maximum: NAS_FIND_MAX_LIMIT }
      ),
    },
    ["targetId", "query"]
  ),
  async run(ctx: ToolContext, input: Record<string, unknown>) {
    const targetId = str(input, "targetId", { max: MAX_TARGET_ID_LENGTH })
    const query = str(input, "query", {
      min: 1,
      max: MAX_QUERY_LENGTH,
    })
    const limit = num(input, "limit", {
      fallback: NAS_FIND_DEFAULT_LIMIT,
      integer: true,
      min: 1,
      max: NAS_FIND_MAX_LIMIT,
    })

    const home = requireHome(ctx.home)
    const target = requireTarget(home, targetId, "nas")

    // The descriptor-level symlink checks below rely on Linux /proc/self/fd;
    // there is no equally strong portable substitute against a directory
    // being swapped for a symlink mid-scan, so other platforms are refused
    // early rather than searched with weaker guarantees. The gateway's
    // supported installs are Linux anyway.
    if (process.platform !== "linux") {
      throw new HomeToolError(
        "unsupported",
        "NAS document search is only supported on Linux."
      )
    }

    // The configured root is admin-supplied, so it is canonicalised once with
    // realpath. Everything below it is reached without following symlinks and
    // is validated against this canonical root before use. Failures here are
    // reported generically: the local root path never leaves the gateway.
    let rootReal: string
    try {
      if (typeof target.root !== "string" || !target.root.trim()) {
        throw new Error("NAS target has no root")
      }
      const configuredRoot = path.resolve(target.root)
      rootReal = await realpath(configuredRoot)
      if (rootReal !== configuredRoot || rootReal === path.parse(rootReal).root) {
        throw new Error("NAS target must be a specific directory without symlinks")
      }
      const rootStat = await stat(rootReal)
      if (!rootStat.isDirectory()) throw new Error("NAS target is not a folder")
    } catch {
      throw new HomeToolError("unavailable", "That NAS target is not available.")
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
    const deadline = now() + NAS_FIND_DEADLINE_MS

    const matches: NasMatch[] = []
    let visitedEntries = 0
    let examinedFiles = 0
    let scannedFiles = 0
    let deadlineHit = false
    let entryLimitHit = false
    let fileLimitHit = false
    let depthHit = false
    let resultLimitHit = false
    let hadReadErrors = false
    let hadUnsearchableFiles = false
    let hadOversizedFiles = false
    let pdfUnsupported = false

    const pastDeadline = (): boolean => {
      if (now() > deadline) {
        deadlineHit = true
        return true
      }
      return false
    }

    /**
     * Global stop condition shared by every recursion level: once any cap
     * (deadline, entries, files, results) fires, all ancestor walks unwind
     * instead of resuming their loops. Without this propagation a subfolder
     * hitting the result limit would let its parent keep searching.
     */
    const shouldStop = (): boolean =>
      entryLimitHit || fileLimitHit || resultLimitHit || pastDeadline()

    /**
     * Read at most `maxBytes` from an already-lstat'd regular file without
     * following a symlink planted after the lstat. The open is defensive:
     * O_NONBLOCK means even a path raced into a FIFO cannot block the open,
     * and O_NOFOLLOW refuses a final-component symlink outright. The opened
     * handle is then checked three ways before a single byte is read: fstat
     * must be a regular file with the vetted device+inode, and on Linux the
     * descriptor's own path via /proc/self/fd/<fd> must be exactly the
     * expected path under the canonical root. That last check catches a
     * parent directory swapped for a symlink between vetting and open,
     * which O_NOFOLLOW alone cannot see. Returns null to skip the file.
     */
    const readBounded = async (
      absolutePath: string,
      expectedDev: number,
      expectedIno: number,
      maxBytes: number
    ): Promise<BoundedRead | null> => {
      let handle: Awaited<ReturnType<typeof open>> | undefined
      try {
        handle = await open(
          absolutePath,
          fsConstants.O_RDONLY |
            (fsConstants.O_NONBLOCK ?? 0) |
            (fsConstants.O_NOFOLLOW ?? 0)
        )
      } catch (error) {
        // ELOOP means the path became a symlink after lstat; skipping it is
        // the no-symlinks policy, not a scan failure.
        if ((error as NodeJS.ErrnoException | undefined)?.code !== "ELOOP") {
          hadReadErrors = true
        }
        return null
      }
      try {
        const handleStat = await handle.stat()
        if (!handleStat.isFile()) return null
        if (handleStat.dev !== expectedDev || handleStat.ino !== expectedIno) {
          hadReadErrors = true
          return null
        }
        const descriptorPath = await readlink(
          `/proc/self/fd/${handle.fd}`
        ).catch(() => null)
        if (
          descriptorPath === null ||
          descriptorPath !== absolutePath ||
          !isInside(rootReal, descriptorPath)
        ) {
          hadReadErrors = true
          return null
        }
        const toRead = Math.min(handleStat.size, maxBytes)
        const buffer = Buffer.alloc(toRead)
        let offset = 0
        while (offset < toRead) {
          const { bytesRead } = await handle.read(
            buffer,
            offset,
            toRead - offset,
            offset
          )
          if (bytesRead === 0) break
          offset += bytesRead
        }
        return { bytes: buffer.subarray(0, offset), size: handleStat.size }
      } catch {
        hadReadErrors = true
        return null
      } finally {
        await handle.close().catch(() => {})
      }
    }

    /**
     * Extract the text layer with the trusted local `pdftotext` binary, fed
     * the bounded PDF bytes on stdin (`pdftotext - -`) through ctx.exec. No
     * shell is involved and no file path is passed to the subprocess. A
     * missing binary (spawn failure / exit 127) marks PDFs unsupported for
     * the rest of this scan instead of failing it; the subprocess's own
     * error output is never propagated because it can mention local paths.
     */
    const extractPdfText = async (bytes: Buffer): Promise<string | null> => {
      if (typeof ctx.exec !== "function") {
        pdfUnsupported = true
        return null
      }
      const remainingMs = deadline - now()
      if (remainingMs <= 0) {
        deadlineHit = true
        return null
      }
      let result
      try {
        result = await ctx.exec("pdftotext", ["-", "-"], {
          timeoutMs: Math.min(NAS_FIND_PDF_TIMEOUT_MS, remainingMs),
          // Exact bounded bytes on stdin keep binary PDFs intact where a
          // UTF-8 string round-trip would corrupt them.
          input: Buffer.from(bytes),
          maxBytes: NAS_FIND_MAX_PDF_TEXT_BYTES,
        })
      } catch {
        pdfUnsupported = true
        return null
      }
      if (result.timedOut) {
        hadUnsearchableFiles = true
        return null
      }
      const stderr = typeof result.stderr === "string" ? result.stderr : ""
      if (
        result.code === 127 ||
        /ENOENT|no such file|not found/i.test(stderr)
      ) {
        pdfUnsupported = true
        return null
      }
      if (result.code !== 0) {
        hadUnsearchableFiles = true
        return null
      }
      const stdout = typeof result.stdout === "string" ? result.stdout : ""
      if (Buffer.byteLength(stdout, "utf8") >= NAS_FIND_MAX_PDF_TEXT_BYTES) {
        // Output was capped by the exec limit; the text we searched is a
        // prefix of the document's text layer.
        hadOversizedFiles = true
      }
      return stdout
    }

    const searchFile = async (
      absolutePath: string,
      relativePath: string,
      extension: string,
      dev: number,
      ino: number
    ): Promise<void> => {
      const isPdf = extension === PDF_EXTENSION
      if (isPdf && pdfUnsupported) return
      const read = await readBounded(
        absolutePath,
        dev,
        ino,
        isPdf ? NAS_FIND_MAX_PDF_BYTES : NAS_FIND_MAX_TEXT_BYTES
      )
      if (!read) return

      let text: string
      if (isPdf) {
        if (read.size > NAS_FIND_MAX_PDF_BYTES) {
          // A truncated PDF cannot be fed to pdftotext, so it is skipped
          // rather than searched partially.
          hadOversizedFiles = true
          return
        }
        const extracted = await extractPdfText(read.bytes)
        if (extracted === null) return
        text = extracted
      } else {
        if (read.bytes.includes(0)) {
          // NUL bytes mean this is not really text; do not guess a decoding.
          hadUnsearchableFiles = true
          return
        }
        if (read.size > NAS_FIND_MAX_TEXT_BYTES) {
          hadOversizedFiles = true
        }
        text = read.bytes.toString("utf8")
      }

      scannedFiles += 1
      const excerpt = excerptFor(text, query)
      if (excerpt !== null) {
        matches.push({ path: toPosixPath(relativePath), excerpt })
      }
    }

    /**
     * Depth-first walk driven by streaming `opendir` iteration: entries are
     * produced one at a time, so a folder with a huge number of entries
     * never allocates a full listing up front, and the scan can stop the
     * moment a global cap fires. `dirDepth` is the depth of the directory
     * being read (0 for the root); subdirectories deeper than
     * NAS_FIND_MAX_DEPTH are pruned and reported through `depthHit`.
     * `shouldStop()` is checked at every level so a cap hit deep in the
     * tree unwinds all ancestor walks.
     */
    const walk = async (
      relativeDir: string,
      dirDepth: number
    ): Promise<void> => {
      if (shouldStop()) return
      const absoluteDir =
        relativeDir === "" ? rootReal : path.join(rootReal, relativeDir)
      if (!isInside(rootReal, absoluteDir)) {
        hadReadErrors = true
        return
      }
      try {
        // Re-validate the directory's canonical path immediately before
        // reading it: it must be exactly the lexical path under the
        // canonical root. A mismatch means a symlink is involved on the
        // way in (or was swapped in after vetting), so it is not read.
        const canonical = await realpath(absoluteDir)
        if (canonical !== absoluteDir || !isInside(rootReal, canonical)) {
          hadReadErrors = true
          return
        }
      } catch {
        hadReadErrors = true
        return
      }
      if (shouldStop()) return
      let dir: Dir | undefined
      try {
        dir = await opendir(absoluteDir)
        for await (const dirent of dir) {
          const name = dirent.name
          if (shouldStop()) return
          visitedEntries += 1
          if (visitedEntries > NAS_FIND_MAX_ENTRIES) {
            entryLimitHit = true
            return
          }
          const relativePath =
            relativeDir === "" ? name : path.join(relativeDir, name)
          const absolutePath = path.join(rootReal, relativePath)
          if (!isInside(rootReal, absolutePath)) {
            hadReadErrors = true
            continue
          }
          let entryStat
          try {
            entryStat = await lstat(absolutePath)
          } catch {
            hadReadErrors = true
            continue
          }
          // Symlinks are never followed, whether they point to files or to
          // folders: following one could escape the configured NAS root.
          if (entryStat.isSymbolicLink()) continue
          if (entryStat.isDirectory()) {
            const childDepth = dirDepth + 1
            if (childDepth > NAS_FIND_MAX_DEPTH) {
              depthHit = true
              continue
            }
            await walk(relativePath, childDepth)
            if (shouldStop()) return
            continue
          }
          // Only regular files are opened. FIFOs, sockets and devices are
          // rejected here, before any open that could block or misbehave.
          if (!entryStat.isFile()) continue
          const extension = path.extname(name).toLowerCase()
          if (
            !SUPPORTED_TEXT_EXTENSIONS.has(extension) &&
            extension !== PDF_EXTENSION
          ) {
            continue
          }
          if (examinedFiles >= NAS_FIND_MAX_FILES) {
            fileLimitHit = true
            return
          }
          examinedFiles += 1
          await searchFile(
            absolutePath,
            relativePath,
            extension,
            entryStat.dev,
            entryStat.ino
          )
          if (matches.length >= limit) {
            resultLimitHit = true
            return
          }
        }
      } catch {
        hadReadErrors = true
      } finally {
        await dir?.close().catch(() => {})
      }
    }

    await walk("", 0)

    const scanStoppedEarly =
      deadlineHit || entryLimitHit || fileLimitHit || resultLimitHit
    const truncated = scanStoppedEarly || depthHit
    const incomplete =
      truncated ||
      hadReadErrors ||
      hadUnsearchableFiles ||
      hadOversizedFiles ||
      pdfUnsupported

    const warnings: string[] = []
    if (pdfUnsupported) {
      warnings.push(
        "PDF text extraction is unavailable because pdftotext is not installed; PDF files were skipped. Install the poppler-utils package to search PDFs."
      )
    }
    if (deadlineHit) {
      warnings.push(
        "The search stopped at the time limit, so results may be incomplete."
      )
    }
    if (entryLimitHit || fileLimitHit) {
      warnings.push(
        "The search stopped at a scan limit, so results may be incomplete."
      )
    }
    if (depthHit) {
      warnings.push("Some folders were too deep to search.")
    }
    if (resultLimitHit) {
      warnings.push("More matches may exist beyond the result limit.")
    }
    if (hadOversizedFiles) {
      warnings.push("Some files were too large to search completely.")
    }
    if (hadReadErrors || hadUnsearchableFiles) {
      warnings.push("Some files or folders could not be read or searched.")
    }

    return {
      targetId,
      query,
      matches,
      count: matches.length,
      complete: !incomplete,
      incomplete,
      truncated,
      scannedFiles,
      warnings,
    }
  },
}
