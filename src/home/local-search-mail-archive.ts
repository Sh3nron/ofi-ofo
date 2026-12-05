import { performance } from "node:perf_hooks"
import { ToolInputError, assertObject, schema, str, stringProperty } from "../tools/validate.ts"
import type { ToolDefinition } from "../types.ts"
import { HomeToolError, requireHome, requireTarget, type WorkspaceAccess } from "./contract.ts"

export const MAIL_ARCHIVE_MAX_BYTES = 4 * 1024 * 1024
export const MAIL_ARCHIVE_DEADLINE_MS = 5_000
export const MAIL_ARCHIVE_MAX_RESULT_BYTES = 48 * 1024
const MAX_MESSAGES = 5_000
const MAX_HEADER_BYTES = 32 * 1024
const MAX_TEXT_BYTES = 256 * 1024
const MAX_PARTS = 64
const MAX_DEPTH = 8
const MAX_LIMIT = 100
const SNIPPET_CHARS = 360
const METADATA_CHARS = 300
const ARTIFACT_ID = /^art_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const ENVELOPE = /^From [^ \t\r\n]+ (?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) +\d{1,2} \d{2}:\d{2}(?::\d{2})?(?: [A-Za-z0-9+-]{1,8})? \d{4}(?: [^\r\n]*)?\r?$/
const CONTROLS = /[\p{Cc}\p{Cf}]/u
const TIMEOUT_MESSAGE = "The mail archive search reached its time limit."

function parseFile(input: Record<string, unknown>): string {
  const file = str(input, "file", { min: 1, max: 512 })
  if (ARTIFACT_ID.test(file)) return file
  if (
    !/\.mbox$/i.test(file) || file.startsWith("art_") || file.startsWith("~") ||
    /[:\\]/.test(file) || CONTROLS.test(file) ||
    file.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new ToolInputError("file must be a selected artifact id or a workspace-relative .mbox path")
  }
  return file
}

function optionalText(input: Record<string, unknown>, key: string, max: number): string | undefined {
  if (!Object.hasOwn(input, key)) return undefined
  const value = str(input, key, { min: 1, max })
  if (CONTROLS.test(value)) throw new ToolInputError(`${key} has an unexpected format`)
  return value
}

function dateFilter(input: Record<string, unknown>, key: string): number | undefined {
  const value = optionalText(input, key, 10)
  if (value === undefined) return undefined
  const timestamp = Date.parse(value)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(timestamp) ||
    new Date(timestamp).toISOString().slice(0, 10) !== value) {
    throw new ToolInputError(`${key} must be a UTC calendar date in YYYY-MM-DD format`)
  }
  return timestamp
}

function messageDate(value: string | undefined): number | null {
  if (!value || value.length > 128) return null
  const date = /^(?:[A-Za-z]{3}, +)?(\d{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2})(?::(\d{2}))? ([+-]\d{4}|UT|UTC|GMT)(?: +\([^()]*\))?$/i.exec(value)
  if (!date) return null
  const [, day, month, year, hour, minute, seconds = "00", zone] = date
  const local = Date.parse(`${day} ${month} ${year} ${hour}:${minute}:${seconds} GMT`)
  const calendar = new Date(local)
  if (!Number.isFinite(local) || calendar.getUTCDate() !== Number(day) ||
    calendar.getUTCFullYear() !== Number(year) || Number(hour) > 23 ||
    Number(minute) > 59 || Number(seconds) > 59) {
    return null
  }
  if (!/^[+-]/.test(zone)) return local
  const zoneHours = Number(zone.slice(1, 3))
  const zoneMinutes = Number(zone.slice(3))
  if (zoneHours > 23 || zoneMinutes > 59) return null
  const offset = (zoneHours * 60 + zoneMinutes) * 60_000
  return local + (zone.startsWith("-") ? offset : -offset)
}

function clean(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").replaceAll("<", "‹").replaceAll(">", "›").trim()
}

type Headers = Map<string, string>

function entity(source: string): { headers: Headers; body: string } | null {
  const prefix = source.slice(0, MAX_HEADER_BYTES)
  const separator = /\r?\n\r?\n|^\r?\n/.exec(prefix)
  if (!separator) return null
  const fields = prefix.slice(0, separator.index).replace(/\r?\n[ \t]+/g, " ")
  const headers: Headers = new Map()
  if (fields) {
    for (const line of fields.split(/\r?\n/)) {
      const match = /^([!-9;-~]+):[ \t]*([^\r\n\0]*)$/.exec(line)
      if (!match) return null
      const key = match[1].toLowerCase()
      if (headers.has(key) && /^(?:content-|from$|subject$|date$)/.test(key)) return null
      headers.set(key, match[2].trim())
    }
  }
  return { headers, body: source.slice(separator.index + separator[0].length) }
}

function decodeCharset(bytes: Buffer, charset: string): string | null {
  const label = charset.toLowerCase()
  if (label === "us-ascii" || label === "ascii") {
    return bytes.some((byte) => byte > 127) ? null : bytes.toString("ascii")
  }
  if (label === "iso-8859-1" || label === "latin1") return bytes.toString("latin1")
  if (label !== "utf-8" && label !== "utf8" && label !== "windows-1252") return null
  try {
    return new TextDecoder(label, { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

function decodeBase64(value: string): Buffer | null {
  if (value.length % 4 || /[^A-Za-z0-9+/=]/.test(value)) return null
  const decoded = Buffer.from(value, "base64")
  return decoded.toString("base64") === value ? decoded : null
}

function decodeQuotedPrintable(value: string): Buffer | null {
  if (/=(?![a-f0-9]{2})/i.test(value) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\xff]/.test(value)) {
    return null
  }
  return Buffer.from(value.replace(/=([a-f0-9]{2})/gi, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16))), "latin1")
}

function decodeHeader(value: string | undefined): string | null {
  if (value === undefined) return null
  const words = /=\?([^?\s]{1,80})\?([bq])\?([^?\s]+)\?=/gi
  let cursor = 0
  let decoded = ""
  for (const word of value.matchAll(words)) {
    const raw = value.slice(cursor, word.index)
    if (raw.includes("=?")) return null
    const prefix = decodeCharset(Buffer.from(raw, "latin1"), "utf-8")
    if (prefix === null) return null
    if (cursor === 0 || prefix.trim()) decoded += prefix
    const bytes = word[2].toLowerCase() === "b"
      ? decodeBase64(word[3])
      : decodeQuotedPrintable(word[3].replaceAll("_", " "))
    const text = bytes && decodeCharset(bytes, word[1])
    if (text === null) return null
    decoded += text
    cursor = word.index + word[0].length
  }
  const raw = value.slice(cursor)
  if (raw.includes("=?")) return null
  const suffix = decodeCharset(Buffer.from(raw, "latin1"), "utf-8")
  return suffix === null ? null : clean(decoded + suffix)
}

/** Read MIME tokens and quoted parameters without interpreting comments or RFC 2231 values. */
function mimeField(value: string): { token: string; params: Map<string, string> } | null {
  const end = value.indexOf(";")
  const token = (end < 0 ? value : value.slice(0, end)).trim().toLowerCase()
  if (!/^[a-z0-9!#$%&'*+.^_`{|}~-]+(?:\/[a-z0-9!#$%&'*+.^_`{|}~-]+)?$/.test(token)) return null
  const params = new Map<string, string>()
  if (end < 0) return { token, params }
  const parameter = /;[ \t]*([a-z0-9!#$%&'*+.^_`{|}~-]+)[ \t]*=[ \t]*(?:"((?:[^"\\]|\\.)*)"|([a-z0-9!#$%&'*+.^_`{|}~-]+))[ \t]*/iy
  parameter.lastIndex = end
  while (parameter.lastIndex < value.length) {
    const match = parameter.exec(value)
    if (!match) return null
    const key = match[1].toLowerCase()
    if (params.has(key)) return null
    params.set(key, match[2] === undefined ? match[3] : match[2].replace(/\\(.)/g, "$1"))
  }
  return { token, params }
}

interface MimeScan {
  checkTime: () => void
  parts: number
  incomplete: boolean
  text: string[]
}

function scanPlainText(headers: Headers, body: string, depth: number, scan: MimeScan): void {
  scan.checkTime()
  if (++scan.parts > MAX_PARTS || depth > MAX_DEPTH) {
    scan.incomplete = true
    return
  }
  const type = mimeField(headers.get("content-type") ?? "text/plain")
  const disposition = mimeField(headers.get("content-disposition") ?? "inline")
  if (!type?.token.includes("/") || !disposition || disposition.token.includes("/")) {
    scan.incomplete = true
    return
  }
  if (disposition.token !== "inline" ||
    [...type.params.keys(), ...disposition.params.keys()].some((key) => /^(?:name|filename)(?:\*|$)/.test(key))) {
    return
  }

  const encoding = (headers.get("content-transfer-encoding") ?? "7bit").toLowerCase()
  const identity = encoding === "7bit" || encoding === "8bit" || encoding === "binary"
  if (type.token === "multipart/mixed" || type.token === "multipart/alternative") {
    const boundary = type.params.get("boundary")
    if (!identity || !boundary || !/^[a-z0-9'()+_,./:=? -]{1,70}$/i.test(boundary) ||
      boundary.endsWith(" ")) {
      scan.incomplete = true
      return
    }
    const marker = boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const delimiters = new RegExp(`(?:^|\\n)--${marker}(--)?[ \\t]*\\r?(?=\\n|$)`, "g")
    let start: number | null = null
    const previousTextCount = scan.text.length
    for (const delimiter of body.matchAll(delimiters)) {
      scan.checkTime()
      if (start !== null) {
        const part = entity(body.slice(start, delimiter.index))
        if (!part) scan.incomplete = true
        else scanPlainText(part.headers, part.body, depth + 1, scan)
      }
      if (delimiter[1] && start !== null) return
      if (delimiter[1] || scan.parts >= MAX_PARTS) break
      start = delimiter.index + delimiter[0].length + 1
    }
    // This container was not verified through a closing boundary.
    scan.text.length = previousTextCount
    scan.incomplete = true
    return
  }
  if (type.token !== "text/plain") {
    if (type.token.startsWith("multipart/")) scan.incomplete = true
    return
  }
  if (body.length > MAX_TEXT_BYTES || [...type.params.keys()].some((key) => key.startsWith("charset*"))) {
    scan.incomplete = true
    return
  }
  // Reverse one layer of MBOX quoting on body lines only.
  const value = body.replace(/^>(?=>*From )/gm, "")
  let bytes: Buffer | null = null
  if (identity) {
    if (encoding !== "7bit" || !/[\x80-\xff]/.test(value)) bytes = Buffer.from(value, "latin1")
  } else if (encoding === "base64") {
    bytes = decodeBase64(value.replace(/[ \t\r\n]/g, ""))
  } else if (encoding === "quoted-printable") {
    const unpadded = value.replace(/[ \t]+(\r?\n|$)?/g, (space, end?: string) => end ?? space)
    bytes = decodeQuotedPrintable(unpadded.replace(/=\r?\n/g, ""))
  }
  const text = bytes && decodeCharset(bytes, type.params.get("charset") ?? "us-ascii")
  if (text === null || text.includes("\0")) {
    scan.incomplete = true
    return
  }
  scan.text.push(clean(text))
}

function literal(value: string | undefined): RegExp | undefined {
  return value === undefined ? undefined : new RegExp(
    clean(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu"
  )
}

function clip(value: string | null, max: number): string | null {
  if (value === null) return null
  const clipped = value.length > max ? `${value.slice(0, max - 1)}…` : value
  // In Unicode mode this matches only unpaired surrogates at a slice edge.
  return clipped.replace(/[\ud800-\udfff]/gu, "\uFFFD")
}

function snippet(text: string, matchOffset: number): string | null {
  if (!text) return null
  const start = Math.max(0, matchOffset - 80)
  return clip(`${start ? "…" : ""}${text.slice(start, start + SNIPPET_CHARS + 1)}`, SNIPPET_CHARS)
}

async function openArchive(workspace: WorkspaceAccess, targetId: string, file: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      workspace.open(targetId, file, MAIL_ARCHIVE_MAX_BYTES + 1),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new HomeToolError("timeout", TIMEOUT_MESSAGE)), MAIL_ARCHIVE_DEADLINE_MS)
      }),
    ])
  } catch (error) {
    if (error instanceof HomeToolError) throw error
    throw new HomeToolError("unavailable", "That mail archive is not available.")
  } finally {
    clearTimeout(timer)
  }
}

const INPUTS = {
  targetId: stringProperty("Granted workspace target id.", { minLength: 1, maxLength: 200 }),
  file: stringProperty("Selected artifact id or workspace-relative .mbox path.", { minLength: 1, maxLength: 512 }),
  query: stringProperty("Literal text to find in the subject or supported plain-text body.", { minLength: 1, maxLength: 200 }),
  sender: stringProperty("Literal substring of the decoded From header.", { minLength: 1, maxLength: 200 }),
  since: stringProperty("Inclusive UTC start day (YYYY-MM-DD)."),
  until: stringProperty("Exclusive UTC end day (YYYY-MM-DD)."),
  limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT, default: 20 },
}

interface MailMatch {
  messageNumber: number
  from: string | null
  subject: string | null
  date: string | null
  snippet: string | null
}

export const tool: ToolDefinition = {
  name: "local_search_mail_archive",
  title: "Search a local mail archive",
  description:
    "Search one approved workspace MBOX export with a literal text query, sender or UTC day range. " +
    "Returns bounded metadata and plain-text snippets in archive order. No mailbox accounts, HTML or attachments.",
  effect: "read",
  tags: ["workspace", "mail"],
  inputSchema: schema(INPUTS, ["targetId", "file"]),
  async run(ctx, input) {
    const args = assertObject(input)
    if (Reflect.ownKeys(args).some((key) => !Object.hasOwn(INPUTS, key))) {
      throw new ToolInputError("Unexpected mail archive search argument")
    }
    const targetId = str(args, "targetId", { min: 1, max: 200 })
    const file = parseFile(args)
    const query = literal(optionalText(args, "query", 200))
    const sender = literal(optionalText(args, "sender", 200))
    const since = dateFilter(args, "since")
    const until = dateFilter(args, "until")
    const limit = Object.hasOwn(args, "limit") ? args.limit : 20
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new ToolInputError(`limit must be an integer between 1 and ${MAX_LIMIT}`)
    }
    if (!query && !sender && since === undefined && until === undefined) {
      throw new ToolInputError("Provide at least one of query, sender, since or until")
    }
    if (since !== undefined && until !== undefined && since >= until) {
      throw new ToolInputError("since must be earlier than until")
    }

    const home = requireHome(ctx.home)
    requireTarget(home, targetId, "workspace")
    if (!home.workspace) throw new HomeToolError("unavailable", "Workspace access is not available.")
    const deadline = performance.now() + MAIL_ARCHIVE_DEADLINE_MS
    const clockDeadline = ctx.now() + MAIL_ARCHIVE_DEADLINE_MS
    const checkTime = () => {
      if (performance.now() >= deadline || ctx.now() >= clockDeadline) {
        throw new HomeToolError("timeout", TIMEOUT_MESSAGE)
      }
    }
    const opened = await openArchive(home.workspace, targetId, file)
    checkTime()
    if (!Buffer.isBuffer(opened?.bytes)) {
      throw new HomeToolError("unavailable", "That mail archive is not available.")
    }
    const byteLimited = opened.bytes.length > MAIL_ARCHIVE_MAX_BYTES
    const source = opened.bytes.subarray(0, MAIL_ARCHIVE_MAX_BYTES).toString("latin1")
    const firstNewline = source.indexOf("\n")
    if (source && (firstNewline < 0 || firstNewline > 1024 || !ENVELOPE.test(source.slice(0, firstNewline)))) {
      throw new HomeToolError("unsupported", "Expected an uncompressed MBOX archive.")
    }

    const matches: MailMatch[] = []
    const warnings = new Set<string>()
    let scannedMessages = 0
    let timedOut = false
    let truncated = byteLimited
    if (byteLimited) warnings.add("The archive byte limit was reached; the final partial record was excluded.")
    const examine = (start: number, end: number): boolean => {
      checkTime()
      if (scannedMessages >= MAX_MESSAGES) {
        warnings.add("The message scan limit was reached.")
        truncated = true
        return false
      }
      scannedMessages++
      const message = entity(source.slice(start, end))
      if (!message || !message.headers.size) {
        warnings.add("The scan stopped at malformed or oversized message headers.")
        truncated = true
        return false
      }
      if (message.headers.has("content-length")) {
        warnings.add("The scan stopped at a Content-Length record; length-framed MBOX variants are unsupported.")
        truncated = true
        return false
      }
      const from = decodeHeader(message.headers.get("from"))
      const subject = decodeHeader(message.headers.get("subject"))
      const timestamp = messageDate(message.headers.get("date"))
      if ((from === null && message.headers.has("from")) || (subject === null && message.headers.has("subject"))) {
        warnings.add("Some sender or subject headers could not be decoded.")
      }
      if (since !== undefined || until !== undefined) {
        if (timestamp === null) {
          warnings.add("Messages without a supported Date header were excluded by the date filter.")
          return true
        }
        if ((since !== undefined && timestamp < since) || (until !== undefined && timestamp >= until)) return true
      }
      if (sender && !sender.test(from ?? "")) return true

      const scan: MimeScan = { checkTime, parts: 0, incomplete: false, text: [] }
      scanPlainText(message.headers, message.body, 0, scan)
      if (scan.incomplete) warnings.add("Some plain text could not be searched due to unsupported, malformed or oversized MIME content.")
      const bodyMatch = query ? scan.text.find((text) => query.test(text)) : undefined
      if (query && bodyMatch === undefined && !query.test(subject ?? "")) return true
      if (matches.length >= limit) {
        warnings.add("More matches exist beyond the result limit.")
        truncated = true
        return false
      }
      const body = bodyMatch ?? scan.text.find(Boolean) ?? ""
      matches.push({
        messageNumber: scannedMessages,
        from: clip(from, METADATA_CHARS),
        subject: clip(subject, METADATA_CHARS),
        date: timestamp === null ? null : new Date(timestamp).toISOString(),
        snippet: snippet(body, query?.exec(body)?.index ?? 0),
      })
      return true
    }

    try {
      let start = firstNewline + 1
      let scanToEnd = source.length > 0
      for (const candidate of source.matchAll(/\nFrom /g)) {
        checkTime()
        const next = source.indexOf("\n", candidate.index + 1)
        if (next < 0 || next - candidate.index > 1024 ||
          !ENVELOPE.test(source.slice(candidate.index + 1, next))) continue
        if (!examine(start, candidate.index + 1)) {
          scanToEnd = false
          break
        }
        start = next + 1
      }
      if (scanToEnd && !byteLimited) examine(start, source.length)
      checkTime()
    } catch (error) {
      if (!(error instanceof HomeToolError) || error.code !== "timeout") throw error
      warnings.add(TIMEOUT_MESSAGE)
      timedOut = true
      truncated = true
    }

    const result = {
      format: "mbox",
      matches,
      scannedMessages,
      timedOut,
      truncated,
      incomplete: warnings.size > 0,
      warnings: [...warnings],
    }
    if (Buffer.byteLength(JSON.stringify(result)) > MAIL_ARCHIVE_MAX_RESULT_BYTES) {
      result.truncated = true
      result.incomplete = true
      result.warnings.push("Trailing matches were omitted to fit the serialized result limit.")
      do {
        matches.pop()
      } while (Buffer.byteLength(JSON.stringify(result)) > MAIL_ARCHIVE_MAX_RESULT_BYTES)
    }
    return result
  },
}
