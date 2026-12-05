import { randomInt } from "node:crypto"
import type { ToolContext, ToolDefinition } from "../types.ts"
import { schema, stringProperty } from "../tools/validate.ts"
import { HomeToolError, requireHome, requireTarget } from "./contract.ts"

/** Maximum decoded PDF size accepted by this MVP: 512 KiB. */
export const MAX_PDF_BYTES = 512 * 1024
/** Canonical base64 expands three bytes to four characters, including padding. */
export const MAX_PDF_BASE64_LENGTH = Math.ceil(MAX_PDF_BYTES / 3) * 4
export const MAX_JOB_NAME_LENGTH = 128
const MAX_PRINTER_URL_LENGTH = 2000
const MAX_PRINTER_PATH_LENGTH = 1024
const MAX_TARGET_ID_LENGTH = 200
const REQUEST_TIMEOUT_MS = 10_000
const MAX_RESPONSE_BYTES = 32 * 1024
const IPP_PRINT_JOB_OPERATION = 0x0002

const BLOCKED_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
])

function invalid(message: string): HomeToolError {
  return new HomeToolError("invalid", message)
}

export interface ResolvedPrinterIppUrl {
  /** HTTP(S) URL to POST the IPP request to. */
  httpUrl: URL
  /** Canonical IPP printer URI for the `printer-uri` operation attribute. */
  ippUri: string
}

/**
 * Validate a locally configured printer target URL and convert it for
 * transport. Only `ipp://` and `ipps://` URLs configured by the operator are
 * accepted; they become `http://` / `https://` with port 631 when the config
 * omits a port. The assistant never supplies this URL: it comes from the
 * allowlisted printer target chosen by `targetId`.
 */
export function resolvePrinterIppUrl(rawUrl: string): ResolvedPrinterIppUrl {
  if (typeof rawUrl !== "string") {
    throw invalid("Configured printer target URL is invalid.")
  }
  const trimmed = rawUrl.trim()
  if (
    !trimmed ||
    trimmed.length > MAX_PRINTER_URL_LENGTH ||
    /[\s\u0000-\u001f\u007f]/.test(trimmed) ||
    trimmed.includes("\\") ||
    /(^|\/)\.\.?(\/|$)/.test(trimmed)
  ) {
    throw invalid("Configured printer target URL is invalid.")
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw invalid("Configured printer target URL is invalid.")
  }
  if (parsed.protocol !== "ipp:" && parsed.protocol !== "ipps:") {
    throw new HomeToolError(
      "unsupported",
      "Configured printer target URL must use ipp:// or ipps://."
    )
  }
  if (parsed.username || parsed.password) {
    throw invalid("Configured printer target URL must not contain credentials.")
  }
  const hostname = parsed.hostname.toLowerCase()
  const unrooted = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname
  if (!hostname || BLOCKED_HOSTS.has(hostname) || BLOCKED_HOSTS.has(unrooted)) {
    throw invalid("Configured printer target URL host is not allowed.")
  }
  if (parsed.port !== "" && Number(parsed.port) === 0) {
    throw invalid("Configured printer target URL port must not be 0.")
  }
  if (parsed.search || parsed.hash) {
    throw invalid(
      "Configured printer target URL must not contain a query or fragment."
    )
  }
  if (
    parsed.pathname.length < 2 ||
    parsed.pathname === "/" ||
    parsed.pathname.length > MAX_PRINTER_PATH_LENGTH ||
    parsed.pathname.includes("\\")
  ) {
    throw invalid(
      "Configured printer target URL must include an explicit printer path, for example /ipp/print."
    )
  }

  const transportScheme = parsed.protocol === "ipps:" ? "https" : "http"
  const httpUrl = new URL(
    parsed.href.replace(/^ipps?:\/\//, `${transportScheme}://`)
  )
  const ippUrl = new URL(parsed.href)
  if (parsed.port === "") {
    httpUrl.port = "631"
    ippUrl.port = "631"
  }
  return { httpUrl, ippUri: ippUrl.href }
}

/**
 * Decode canonical standard base64 holding one PDF. Canonical means the
 * standard `+/` alphabet, correct padding to a multiple of four, no
 * whitespace or URL-safe alphabet, and bytes that re-encode to exactly the
 * same string. The decoded document must begin with the `%PDF-` header.
 */
export function decodeCanonicalPdfBase64(value: unknown): Buffer {
  if (typeof value !== "string") {
    throw invalid("pdfBase64 is required and must be a string.")
  }
  if (value.length > MAX_PDF_BASE64_LENGTH) {
    throw new HomeToolError(
      "too_large",
      `pdfBase64 decodes to more than the ${MAX_PDF_BYTES}-byte (512 KiB) PDF limit.`
    )
  }
  // Flat alphabet/padding scan only (no repeated 4-character group, which can
  // exhaust the regexp stack on a near-limit ~700k-character payload). The
  // length check here plus canonical re-encode equality below enforce exact
  // padding placement and zero padding bits; whitespace and the URL-safe
  // alphabet are excluded by the character class.
  if (
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(value)
  ) {
    throw invalid(
      "pdfBase64 must be canonical standard base64 with padding and no whitespace."
    )
  }
  const decoded = Buffer.from(value, "base64")
  if (decoded.byteLength === 0) {
    throw invalid("pdfBase64 must decode to a non-empty PDF document.")
  }
  if (decoded.byteLength > MAX_PDF_BYTES) {
    throw new HomeToolError(
      "too_large",
      `PDF document is ${decoded.byteLength} bytes; the limit is ${MAX_PDF_BYTES} bytes (512 KiB).`
    )
  }
  if (decoded.toString("base64") !== value) {
    throw invalid(
      "pdfBase64 must be canonical standard base64 with padding and no whitespace."
    )
  }
  if (!decoded.subarray(0, 5).equals(Buffer.from("%PDF-", "utf8"))) {
    throw invalid("pdfBase64 must decode to a PDF document starting with %PDF-.")
  }
  return decoded
}

function parseJobName(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string") {
    throw invalid("jobName must be a string.")
  }
  const trimmed = value.trim()
  if (!trimmed) {
    throw invalid("jobName must not be empty.")
  }
  if (
    trimmed.length > MAX_JOB_NAME_LENGTH ||
    Buffer.byteLength(trimmed, "utf8") > 255 ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f-\u009f]/.test(trimmed)
  ) {
    throw invalid(
      `jobName must be at most ${MAX_JOB_NAME_LENGTH} characters and contain no control characters.`
    )
  }
  return trimmed
}

interface PrintJobInput {
  targetId: string
  pdf: Buffer
  jobName?: string
}

const ALLOWED_INPUT_KEYS = new Set(["targetId", "pdfBase64", "jobName"])

function parsePrintJobInput(input: Record<string, unknown>): PrintJobInput {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw invalid("arguments must be an object.")
  }
  const unsupportedKeys = Object.keys(input)
    .filter((key) => !ALLOWED_INPUT_KEYS.has(key))
    .sort()
  if (unsupportedKeys.length > 0) {
    throw invalid(
      `Unsupported argument(s): ${unsupportedKeys.join(", ")}. printer_submit_job accepts only targetId, pdfBase64, and optional jobName; URLs, file paths, and commands are not accepted.`
    )
  }

  const rawTargetId = input.targetId
  if (typeof rawTargetId !== "string" || !rawTargetId.trim()) {
    throw invalid("targetId is required and must be a string.")
  }
  const targetId = rawTargetId.trim()
  if (targetId.length > MAX_TARGET_ID_LENGTH) {
    throw invalid(`targetId must be at most ${MAX_TARGET_ID_LENGTH} characters.`)
  }

  return {
    targetId,
    pdf: decodeCanonicalPdfBase64(input.pdfBase64),
    jobName: parseJobName(input.jobName),
  }
}

function ippAttribute(
  valueTag: number,
  name: string,
  value: string | Buffer
): Buffer {
  const nameBytes = Buffer.from(name, "utf8")
  const valueBytes =
    typeof value === "string" ? Buffer.from(value, "utf8") : value
  const tagAndNameLength = Buffer.alloc(3)
  tagAndNameLength.writeUInt8(valueTag, 0)
  tagAndNameLength.writeUInt16BE(nameBytes.byteLength, 1)
  const valueLength = Buffer.alloc(2)
  valueLength.writeUInt16BE(valueBytes.byteLength, 0)
  return Buffer.concat([tagAndNameLength, nameBytes, valueLength, valueBytes])
}

export interface IppPrintJobRequestInput {
  requestId: number
  printerUri: string
  jobName?: string
  pdf: Uint8Array
}

/**
 * Encode one standard IPP/1.1 Print-Job request: operation attributes in
 * group 0x01, the end-of-attributes marker, then the raw PDF document data.
 */
export function encodeIppPrintJobRequest(
  input: IppPrintJobRequestInput
): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt8(1, 0)
  header.writeUInt8(1, 1)
  header.writeUInt16BE(IPP_PRINT_JOB_OPERATION, 2)
  header.writeUInt32BE(input.requestId >>> 0, 4)

  const parts: Buffer[] = [
    header,
    Buffer.from([0x01]),
    // attributes-charset (charset, 0x47)
    ippAttribute(0x47, "attributes-charset", "utf-8"),
    // attributes-natural-language (naturalLanguage, 0x48)
    ippAttribute(0x48, "attributes-natural-language", "en-us"),
    // printer-uri (uri, 0x45)
    ippAttribute(0x45, "printer-uri", input.printerUri),
    // requesting-user-name (nameWithoutLanguage, 0x42)
    ippAttribute(0x42, "requesting-user-name", "ofi-ofo"),
  ]
  if (input.jobName !== undefined) {
    // job-name (nameWithoutLanguage, 0x42)
    parts.push(ippAttribute(0x42, "job-name", input.jobName))
  }
  parts.push(
    // document-format (mimeMediaType, 0x49)
    ippAttribute(0x49, "document-format", "application/pdf"),
    Buffer.from([0x03]),
    Buffer.from(input.pdf)
  )
  return Buffer.concat(parts)
}

export interface ParsedIppPrintJobResponse {
  statusCode: number
  requestId: number
  jobId: number | null
  jobUri: string | null
  statusMessage: string | null
}

function sanitizeIppText(bytes: Uint8Array, maxLength: number): string {
  const text = new TextDecoder("utf-8").decode(bytes)
  const cleaned = text
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  return cleaned.slice(0, maxLength)
}

function sanitizeJobUri(bytes: Uint8Array): string | null {
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    return null
  }
  if (
    text.length === 0 ||
    text.length > 1024 ||
    /[\s\\\u0000-\u001f\u007f]/.test(text) ||
    !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(text)
  ) {
    return null
  }
  return text
}

/**
 * Parse a bounded IPP Print-Job response. Throws a plain Error with a static
 * reason string for truncated or malformed input; callers turn that into an
 * ambiguous-outcome error because the printer may already have accepted the
 * job before its response was garbled.
 *
 * `jobUri` and `statusMessage` are low-level decoder details kept for
 * internal tests only: printer-supplied values can contain endpoint
 * addresses, local paths, or echoed job text, so the public tool must never
 * surface them in results or errors.
 */
export function parseIppPrintJobResponse(
  bytes: Uint8Array,
  expectedRequestId: number
): ParsedIppPrintJobResponse {
  if (bytes.byteLength < 8) {
    throw new Error("response is shorter than the IPP header")
  }
  const major = bytes[0]
  const minor = bytes[1]
  if (major !== 1 || (minor !== 0 && minor !== 1)) {
    throw new Error("unsupported IPP version in response")
  }
  const statusCode = ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0)
  const requestId =
    ((bytes[4] ?? 0) * 0x1000000 +
      ((bytes[5] ?? 0) << 16) +
      ((bytes[6] ?? 0) << 8) +
      (bytes[7] ?? 0)) >>>
    0
  if (requestId !== expectedRequestId) {
    throw new Error("response request-id does not match the request")
  }

  let offset = 8
  let group = 0
  let currentName = ""
  let ended = false
  let jobId: number | null = null
  let jobUri: string | null = null
  let statusMessage: string | null = null

  while (offset < bytes.byteLength) {
    const tag = bytes[offset] ?? 0
    offset += 1
    if (tag === 0x03) {
      ended = true
      break
    }
    if (tag >= 0x01 && tag <= 0x09) {
      group = tag
      currentName = ""
      continue
    }
    if (tag < 0x10) {
      throw new Error("unexpected delimiter or reserved tag in response")
    }
    if (offset + 2 > bytes.byteLength) {
      throw new Error("truncated attribute name length")
    }
    const nameLength = ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0)
    offset += 2
    if (offset + nameLength > bytes.byteLength) {
      throw new Error("truncated attribute name")
    }
    let name = currentName
    if (nameLength > 0) {
      const nameBytes = bytes.subarray(offset, offset + nameLength)
      try {
        name = new TextDecoder("utf-8", { fatal: true }).decode(nameBytes)
      } catch {
        throw new Error("invalid UTF-8 in attribute name")
      }
      if (!/^[a-z][a-z0-9-]*$/.test(name)) {
        throw new Error("invalid attribute name in response")
      }
      currentName = name
    } else if (!currentName) {
      throw new Error("additional value without a preceding attribute")
    }
    offset += nameLength
    if (offset + 2 > bytes.byteLength) {
      throw new Error("truncated attribute value length")
    }
    const valueLength = ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0)
    offset += 2
    if (offset + valueLength > bytes.byteLength) {
      throw new Error("truncated attribute value")
    }
    const value = bytes.subarray(offset, offset + valueLength)
    offset += valueLength

    if (name === "job-id") {
      if (tag !== 0x12 || valueLength !== 4) {
        throw new Error("malformed job-id attribute")
      }
      const parsedJobId =
        (((value[0] ?? 0) << 24) |
          ((value[1] ?? 0) << 16) |
          ((value[2] ?? 0) << 8) |
          (value[3] ?? 0)) >>
        0
      if (parsedJobId < 0) {
        throw new Error("negative job-id in response")
      }
      if (jobId !== null && jobId !== parsedJobId) {
        throw new Error("conflicting job-id attributes in response")
      }
      jobId = parsedJobId
    } else if (name === "job-uri" && jobUri === null && tag === 0x45) {
      jobUri = sanitizeJobUri(value)
    } else if (
      name === "status-message" &&
      group === 0x01 &&
      statusMessage === null &&
      tag === 0x41
    ) {
      const cleaned = sanitizeIppText(value, 200)
      statusMessage = cleaned || null
    }
  }
  if (!ended) {
    throw new Error("missing end-of-attributes marker")
  }
  return { statusCode, requestId, jobId, jobUri, statusMessage }
}

class ResponseTooLargeError extends Error {}

async function cancelBodyBestEffort(body: unknown): Promise<void> {
  try {
    const cancel = (body as { cancel?: unknown } | null)?.cancel
    if (typeof cancel === "function") {
      await (cancel as (this: unknown) => Promise<unknown>).call(body)
    }
  } catch {
    // The response is already being abandoned.
  }
}

async function readBoundedResponse(response: Response): Promise<Uint8Array> {
  const body: unknown = response.body
  const getReader = (body as { getReader?: unknown } | null)?.getReader
  if (body && typeof getReader === "function") {
    const reader = (
      getReader as (this: unknown) => {
        read(): Promise<{ done: boolean; value?: unknown }>
        cancel(): Promise<unknown>
      }
    ).call(body)
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined || value === null) continue
      const chunk =
        value instanceof Uint8Array
          ? value
          : new TextEncoder().encode(
              typeof value === "string" ? value : String(value)
            )
      if (chunk.byteLength === 0) continue
      total += chunk.byteLength
      if (total > MAX_RESPONSE_BYTES) {
        try {
          await reader.cancel()
        } catch {
          // The oversized response is being abandoned as ambiguous.
        }
        throw new ResponseTooLargeError(
          `response exceeded ${MAX_RESPONSE_BYTES} bytes`
        )
      }
      chunks.push(chunk)
    }
    const bytes = new Uint8Array(total)
    let chunkOffset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, chunkOffset)
      chunkOffset += chunk.byteLength
    }
    return bytes
  }

  if (typeof response.arrayBuffer === "function") {
    const buffer = await response.arrayBuffer()
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
    if (bytes.byteLength > MAX_RESPONSE_BYTES) {
      throw new ResponseTooLargeError(
        `response exceeded ${MAX_RESPONSE_BYTES} bytes`
      )
    }
    return bytes
  }
  if (typeof response.text === "function") {
    const bytes = new TextEncoder().encode(await response.text())
    if (bytes.byteLength > MAX_RESPONSE_BYTES) {
      throw new ResponseTooLargeError(
        `response exceeded ${MAX_RESPONSE_BYTES} bytes`
      )
    }
    return bytes
  }
  if (body instanceof Uint8Array) {
    if (body.byteLength > MAX_RESPONSE_BYTES) {
      throw new ResponseTooLargeError(
        `response exceeded ${MAX_RESPONSE_BYTES} bytes`
      )
    }
    return body
  }
  if (typeof body === "string") {
    const bytes = new TextEncoder().encode(body)
    if (bytes.byteLength > MAX_RESPONSE_BYTES) {
      throw new ResponseTooLargeError(
        `response exceeded ${MAX_RESPONSE_BYTES} bytes`
      )
    }
    return bytes
  }
  throw new Error("response body cannot be read")
}

interface ErrorInfo {
  codes: Set<string>
  text: string
}

function collectErrorInfo(error: unknown): ErrorInfo {
  const codes = new Set<string>()
  const parts: string[] = []
  const seen = new Set<object>()
  let current: unknown = error
  for (let depth = 0; depth < 6 && current !== null; depth += 1) {
    if (typeof current !== "object" && typeof current !== "function") {
      parts.push(String(current).toLowerCase())
      break
    }
    const objectCurrent = current as object
    if (seen.has(objectCurrent)) break
    seen.add(objectCurrent)
    const record = current as Record<string, unknown>
    for (const key of ["name", "message", "code"] as const) {
      try {
        const value = record[key]
        if (typeof value === "string" && value) {
          parts.push(value.toLowerCase())
          if (key === "code") codes.add(value.toLowerCase())
        }
      } catch {
        // A hostile error object must not mask the original failure.
      }
    }
    try {
      current = record.cause
    } catch {
      break
    }
  }
  return { codes, text: parts.join(" ") }
}

function hasAnyToken(info: ErrorInfo, tokens: readonly string[]): boolean {
  return tokens.some(
    (token) => info.codes.has(token) || info.text.includes(token)
  )
}

function ambiguousOutcome(
  code: "unavailable" | "timeout",
  detail: string
): HomeToolError {
  return new HomeToolError(
    code,
    `Ambiguous print outcome: ${detail} The printer may have accepted the job, but no job-id was confirmed. Do not retry automatically; check the printer queue first to avoid a duplicate print.`
  )
}

function classifyDispatchFailure(error: unknown): HomeToolError {
  const info = collectErrorInfo(error)
  if (info.text.includes("redirect")) {
    return new HomeToolError(
      "unavailable",
      "Printer returned a redirect, which is not followed. The job was not submitted to the redirected address; reconfigure the printer target URL locally if needed."
    )
  }
  if (
    hasAnyToken(info, [
      "timeouterror",
      "aborterror",
      "etimedout",
      "timed out",
      "timeout",
      "aborted",
    ])
  ) {
    return ambiguousOutcome(
      "timeout",
      "the request timed out before a job-id was confirmed."
    )
  }
  if (
    hasAnyToken(info, [
      "econnrefused",
      "enotfound",
      "eai_again",
      "enetunreach",
      "ehostunreach",
      "getaddrinfo",
      "name or service not known",
      "nodename nor servname",
      "network is unreachable",
      "offline",
    ])
  ) {
    return new HomeToolError(
      "offline",
      "Printer is offline or unreachable. The connection failed before the printer accepted the job; the job was not submitted."
    )
  }
  return ambiguousOutcome(
    "unavailable",
    "the connection failed after the request was sent."
  )
}

function classifyBodyFailure(error: unknown): HomeToolError {
  if (error instanceof ResponseTooLargeError) {
    return ambiguousOutcome(
      "unavailable",
      `the printer response was malformed because it exceeded the ${MAX_RESPONSE_BYTES}-byte limit.`
    )
  }
  const info = collectErrorInfo(error)
  if (
    hasAnyToken(info, [
      "timeouterror",
      "aborterror",
      "etimedout",
      "timed out",
      "timeout",
      "aborted",
    ])
  ) {
    return ambiguousOutcome(
      "timeout",
      "reading the printer response timed out before a job-id was confirmed."
    )
  }
  return ambiguousOutcome(
    "unavailable",
    "the printer response could not be read completely."
  )
}

function rejectedIppStatus(parsed: ParsedIppPrintJobResponse): HomeToolError {
  const status = parsed.statusCode
  const hex = `0x${status.toString(16).padStart(4, "0")}`
  const kind =
    status === 0x0405 ||
    status === 0x0406 ||
    status === 0x040a ||
    status === 0x040b ||
    status === 0x040f ||
    status === 0x0501 ||
    status === 0x0503 ||
    status === 0x0505
      ? "unsupported"
      : status >= 0x0500
        ? "unavailable"
        : "invalid"
  const className =
    status >= 0x0500
      ? "server-error"
      : status >= 0x0400
        ? "client-error"
        : "status"
  // Only the numeric IPP status class/code is reported. The printer-supplied
  // status-message is deliberately omitted: it can contain local paths,
  // endpoint addresses, or text echoed from the submitted job.
  return new HomeToolError(
    kind,
    `Printer rejected the print job (IPP ${className} status ${hex}). The printer did not return a job-id; the job was not accepted.`
  )
}

export const tool: ToolDefinition = {
  name: "printer_submit_job",
  title: "Submit print job",
  description:
    "Submit exactly one PDF print job to a configured printer target on the " +
    "user's network. The printer target is chosen by targetId; its ipp:// or " +
    "ipps:// URL is configured locally on the gateway, so no URL, file path " +
    "or command may be supplied by the caller. pdfBase64 must be canonical " +
    "standard base64 (with padding, no whitespace) decoding to one PDF of at " +
    "most 512 KiB beginning with %PDF-. This is a write tool: it asks the " +
    "printer to create a real print job. A successful result means only that " +
    "the printer accepted the job and returned a job-id; it never confirms " +
    "that the document has physically printed. If the result is ambiguous, " +
    "the job may already have been accepted: do not retry automatically, and " +
    "check the printer queue first to avoid a duplicate print.",
  effect: "write",
  tags: ["printer"],
  inputSchema: schema(
    {
      targetId: stringProperty(
        "Id of a configured printer target, for example from home_list_devices. The printer URL itself is configured locally and must not be supplied.",
        { maxLength: MAX_TARGET_ID_LENGTH }
      ),
      pdfBase64: stringProperty(
        `Canonical standard base64 (standard alphabet, correct padding, no whitespace or data URL) encoding exactly one PDF document of at most ${MAX_PDF_BYTES} bytes (512 KiB) decoded, beginning with %PDF-.`,
        { maxLength: MAX_PDF_BASE64_LENGTH }
      ),
      jobName: stringProperty(
        `Optional short print job name, at most ${MAX_JOB_NAME_LENGTH} characters, with no control characters.`,
        { maxLength: MAX_JOB_NAME_LENGTH }
      ),
    },
    ["targetId", "pdfBase64"]
  ),
  async run(ctx: ToolContext, input: Record<string, unknown>) {
    const home = requireHome(ctx?.home)
    const parsedInput = parsePrintJobInput(input)
    const target = requireTarget(home, parsedInput.targetId, "printer")
    const resolved = resolvePrinterIppUrl(target.url)

    const fetchFn = ctx?.fetch ?? globalThis.fetch
    if (typeof fetchFn !== "function") {
      throw new HomeToolError("unavailable", "No HTTP transport is available.")
    }

    const requestId = randomInt(1, 0x7fffffff)
    const requestBody = encodeIppPrintJobRequest({
      requestId,
      printerUri: resolved.ippUri,
      jobName: parsedInput.jobName,
      pdf: parsedInput.pdf,
    })

    // Exactly one dispatch for exactly one job. Ambiguous failures below are
    // reported as such instead of being retried, because a retry could print
    // the same document twice.
    let response: Response
    try {
      response = await fetchFn(resolved.httpUrl.href, {
        method: "POST",
        headers: {
          "content-type": "application/ipp",
          accept: "application/ipp",
        },
        body: requestBody,
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      throw classifyDispatchFailure(error)
    }

    if (!response || typeof response !== "object") {
      throw ambiguousOutcome("unavailable", "the printer returned no response.")
    }
    const httpStatus =
      typeof response.status === "number" && Number.isFinite(response.status)
        ? response.status
        : response.ok === false
          ? 500
          : 200

    if (httpStatus >= 300 && httpStatus < 400) {
      await cancelBodyBestEffort(response.body)
      throw new HomeToolError(
        "unavailable",
        `Printer returned HTTP ${httpStatus} redirect, which is not followed. The job was not submitted to the redirected address; reconfigure the printer target URL locally if needed.`
      )
    }
    if (httpStatus < 200 || httpStatus >= 300) {
      await cancelBodyBestEffort(response.body)
      const code =
        httpStatus === 404 || httpStatus === 405 || httpStatus === 410
          ? "unsupported"
          : "unavailable"
      const hint =
        httpStatus === 401 || httpStatus === 403
          ? " Check the printer authentication and target configuration."
          : ""
      throw new HomeToolError(
        code,
        `Printer returned HTTP ${httpStatus} without an IPP job-id; the job was not accepted.${hint}`
      )
    }

    let responseBytes: Uint8Array
    try {
      responseBytes = await readBoundedResponse(response)
    } catch (error) {
      throw classifyBodyFailure(error)
    }

    let parsed: ParsedIppPrintJobResponse
    try {
      parsed = parseIppPrintJobResponse(responseBytes, requestId)
    } catch {
      // Decoder reasons stay internal to parseIppPrintJobResponse; the public
      // error carries only the generic malformed/ambiguous guidance.
      throw ambiguousOutcome(
        "unavailable",
        "the printer response was malformed."
      )
    }

    const successful =
      parsed.statusCode === 0x0000 ||
      parsed.statusCode === 0x0001 ||
      parsed.statusCode === 0x0002
    if (!successful) {
      if (parsed.statusCode >= 0x0400) {
        throw rejectedIppStatus(parsed)
      }
      throw ambiguousOutcome(
        "unavailable",
        `the printer response was malformed (unexpected IPP status 0x${parsed.statusCode
          .toString(16)
          .padStart(4, "0")}).`
      )
    }
    if (parsed.jobId === null) {
      throw ambiguousOutcome(
        "unavailable",
        "the printer reported success but returned no job-id."
      )
    }

    // Public result carries only the confirmed job-id/status. Printer-supplied
    // job-uri/status-message values (and the caller's job-name text) are never
    // echoed back: they can contain endpoint addresses or local paths.
    return {
      targetId: parsedInput.targetId,
      accepted: true,
      status: "accepted",
      jobId: parsed.jobId,
      pdfBytes: parsedInput.pdf.byteLength,
      documentFormat: "application/pdf",
      requestId: parsed.requestId,
      ippStatusCode: parsed.statusCode,
      physicalPrintConfirmed: false,
      message: `Printer accepted job ${parsed.jobId}, but this does not confirm that the document has physically printed.`,
    }
  },
}
