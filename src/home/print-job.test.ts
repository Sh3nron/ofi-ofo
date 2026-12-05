import { describe, expect, it } from "vitest"
import type { ToolContext } from "../types.ts"
import { HomeToolError, type HomeTarget } from "./contract.ts"
import {
  MAX_PDF_BASE64_LENGTH,
  MAX_PDF_BYTES,
  decodeCanonicalPdfBase64,
  encodeIppPrintJobRequest,
  parseIppPrintJobResponse,
  resolvePrinterIppUrl,
  tool,
} from "./print-job.ts"

const PDF_BYTES = Buffer.from(
  "%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n%%EOF\n",
  "utf8"
)
const PDF_BASE64 = PDF_BYTES.toString("base64")

interface CapturedCall {
  url: unknown
  init?: RequestInit
}

interface FakeRequest {
  body: Buffer
  requestId: number
}

function ippAttribute(
  tag: number,
  name: string,
  value: string | Buffer | number
): Buffer {
  const nameBytes = Buffer.from(name, "utf8")
  let valueBytes: Buffer
  if (typeof value === "number") {
    valueBytes = Buffer.alloc(4)
    valueBytes.writeInt32BE(value, 0)
  } else if (typeof value === "string") {
    valueBytes = Buffer.from(value, "utf8")
  } else {
    valueBytes = value
  }
  const prefix = Buffer.alloc(3)
  prefix.writeUInt8(tag, 0)
  prefix.writeUInt16BE(nameBytes.byteLength, 1)
  const length = Buffer.alloc(2)
  length.writeUInt16BE(valueBytes.byteLength, 0)
  return Buffer.concat([prefix, nameBytes, length, valueBytes])
}

interface IppResponseOptions {
  statusCode?: number
  requestId: number
  jobId?: number | null
  jobUri?: string | null
  statusMessage?: string
}

function buildIppResponseBytes(options: IppResponseOptions): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt8(1, 0)
  header.writeUInt8(1, 1)
  header.writeUInt16BE(options.statusCode ?? 0, 2)
  header.writeUInt32BE(options.requestId >>> 0, 4)
  const parts: Buffer[] = [header, Buffer.from([0x01])]
  if (options.statusMessage !== undefined) {
    parts.push(ippAttribute(0x41, "status-message", options.statusMessage))
  }
  parts.push(Buffer.from([0x02]))
  if (options.jobId !== null && options.jobId !== undefined) {
    parts.push(ippAttribute(0x12, "job-id", options.jobId))
  }
  if (options.jobUri) {
    parts.push(ippAttribute(0x45, "job-uri", options.jobUri))
  }
  parts.push(Buffer.from([0x03]))
  return Buffer.concat(parts)
}

function ippResponseFor(
  request: FakeRequest,
  options: Omit<IppResponseOptions, "requestId"> & { requestId?: number } = {}
): Response {
  return new Response(
    buildIppResponseBytes({
      requestId: options.requestId ?? request.requestId,
      statusCode: options.statusCode ?? 0,
      jobId: options.jobId === undefined ? 42 : options.jobId,
      jobUri:
        options.jobUri === undefined
          ? "ipp://printer.local/jobs/42"
          : options.jobUri,
      statusMessage: options.statusMessage,
    }),
    { status: 200, headers: { "content-type": "application/ipp" } }
  )
}

function makeFetch(
  handler: (request: FakeRequest) => Promise<Response> | Response
): { calls: CapturedCall[]; fetchImpl: typeof fetch } {
  const calls: CapturedCall[] = []
  const fetchImpl = (async (
    input: unknown,
    init?: RequestInit
  ): Promise<Response> => {
    calls.push({ url: input, init })
    const body = Buffer.from(init?.body as Uint8Array)
    return handler({ body, requestId: body.readUInt32BE(4) })
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

function printerTarget(overrides: Partial<HomeTarget> = {}): HomeTarget {
  return {
    id: "office-printer",
    name: "Office Printer",
    room: "Office",
    kind: "printer",
    url: "ipp://printer.local/ipp/print",
    ...overrides,
  } as HomeTarget
}

function makeCtx(
  fetchImpl: typeof fetch,
  options: {
    targets?: HomeTarget[]
    withHome?: boolean
  } = {}
): ToolContext {
  const targets = options.targets ?? [printerTarget()]
  return {
    fetch: fetchImpl,
    home:
      options.withHome === false
        ? undefined
        : {
            targets,
            ha: {
              state: async () => {
                throw new Error("not used by printer_submit_job")
              },
              service: async () => {
                throw new Error("not used by printer_submit_job")
              },
              snapshot: async () => {
                throw new Error("not used by printer_submit_job")
              },
            },
            captureAndroid: async () => {
              throw new Error("not used by printer_submit_job")
            },
            events: () => ({ events: [], connected: false, gapSince: null }),
          },
  } as unknown as ToolContext
}

async function runAccepted(
  printerUrl = "ipp://printer.local/ipp/print"
): Promise<{
  result: Record<string, unknown>
  calls: CapturedCall[]
}> {
  const { calls, fetchImpl } = makeFetch((request) =>
    ippResponseFor(request, {
      jobUri: "ipp://secret-printer.local:631/jobs/42",
      statusMessage:
        "Accepted Quarterly report from /home/someone/secret/report.pdf at ipp://secret-printer.local:631/ipp/print",
    })
  )
  const ctx = makeCtx(fetchImpl, {
    targets: [printerTarget({ url: printerUrl })],
  })
  const result = (await tool.run(ctx, {
    targetId: "office-printer",
    pdfBase64: PDF_BASE64,
    jobName: "Quarterly report",
  })) as Record<string, unknown>
  return { result, calls }
}

async function expectHomeError(
  promise: Promise<unknown>,
  code: string,
  pattern?: RegExp
): Promise<HomeToolError> {
  let caught: unknown
  try {
    await promise
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(HomeToolError)
  const homeError = caught as HomeToolError
  expect(homeError.code).toBe(code)
  if (pattern) expect(homeError.message).toMatch(pattern)
  return homeError
}

describe("resolvePrinterIppUrl", () => {
  it("converts ipp/ipps to HTTP(S) on port 631 by default and preserves explicit ports", () => {
    expect(resolvePrinterIppUrl("ipp://printer.local/ipp/print").httpUrl.href).toBe(
      "http://printer.local:631/ipp/print"
    )
    expect(
      resolvePrinterIppUrl("ipp://printer.local/ipp/print").ippUri
    ).toBe("ipp://printer.local:631/ipp/print")
    expect(resolvePrinterIppUrl("ipps://printer.local/ipp/print").httpUrl.href).toBe(
      "https://printer.local:631/ipp/print"
    )
    expect(
      resolvePrinterIppUrl("ipp://printer.local:6310/ipp/print").httpUrl.href
    ).toBe("http://printer.local:6310/ipp/print")
    expect(
      resolvePrinterIppUrl("ipp://192.168.1.50/printers/main").httpUrl.href
    ).toBe("http://192.168.1.50:631/printers/main")
  })

  it("rejects non-IPP schemes as unsupported", async () => {
    await expectHomeError(
      Promise.resolve().then(() => resolvePrinterIppUrl("http://printer.local/ipp/print")),
      "unsupported",
      /ipp:\/\//
    )
    expect(() => resolvePrinterIppUrl("https://printer.local/ipp/print")).toThrow(
      HomeToolError
    )
    expect(() => resolvePrinterIppUrl("file:///etc/passwd")).toThrow(HomeToolError)
  })

  it("rejects credentials, query, fragment, root paths, traversal and metadata hosts", () => {
    const invalid = [
      "ipp://user:pass@printer.local/ipp/print",
      "ipp://printer.local/ipp/print?queue=main",
      "ipp://printer.local/ipp/print#fragment",
      "ipp://printer.local/",
      "ipp://printer.local",
      "ipp://printer.local/ipp/../print",
      "ipp://printer.local\\ipp\\print",
      "ipp://printer.local:0/ipp/print",
      "ipp://169.254.169.254/ipp/print",
      "ipp://metadata.google.internal/ipp/print",
      "ipp:///ipp/print",
      "not a url",
      "",
    ]
    for (const value of invalid) {
      expect(() => resolvePrinterIppUrl(value)).toThrow(HomeToolError)
    }
  })
})

describe("decodeCanonicalPdfBase64", () => {
  it("decodes a canonical PDF payload", () => {
    expect(decodeCanonicalPdfBase64(PDF_BASE64)).toEqual(PDF_BYTES)
    expect(MAX_PDF_BYTES).toBe(512 * 1024)
    expect(MAX_PDF_BASE64_LENGTH).toBe(Math.ceil(MAX_PDF_BYTES / 3) * 4)
  })

  it("decodes a canonical PDF at exactly the maximum size", () => {
    const maxPdf = Buffer.alloc(MAX_PDF_BYTES, 0x20)
    maxPdf.write("%PDF-1.4\n", 0, "utf8")
    const encoded = maxPdf.toString("base64")
    expect(encoded).toHaveLength(MAX_PDF_BASE64_LENGTH)
    expect(decodeCanonicalPdfBase64(encoded)).toEqual(maxPdf)
  })

  it("rejects whitespace, missing padding, URL-safe alphabet and non-canonical padding bits", () => {
    const withNewline = `${PDF_BASE64.slice(0, 8)}\n${PDF_BASE64.slice(8)}`
    const invalid = [
      withNewline,
      ` ${PDF_BASE64} `,
      "QQ",
      "AB-_",
      "QR==",
      "",
      `data:application/pdf;base64,${PDF_BASE64}`,
    ]
    for (const value of invalid) {
      expect(() => decodeCanonicalPdfBase64(value)).toThrow(HomeToolError)
    }
    expect(() => decodeCanonicalPdfBase64(42)).toThrow(HomeToolError)
    expect(() => decodeCanonicalPdfBase64(undefined)).toThrow(HomeToolError)
  })

  it("rejects non-PDF payloads", () => {
    const notPdf = Buffer.from("hello world, not a pdf", "utf8").toString("base64")
    expect(() => decodeCanonicalPdfBase64(notPdf)).toThrow(/%PDF-/)
  })

  it("rejects PDFs over 512 KiB as too_large", async () => {
    const oversized = Buffer.alloc(MAX_PDF_BYTES + 1, 0x20)
    oversized.write("%PDF-1.4\n", 0, "utf8")
    await expectHomeError(
      Promise.resolve().then(() =>
        decodeCanonicalPdfBase64(oversized.toString("base64"))
      ),
      "too_large",
      /512 KiB/
    )
  })
})

describe("encodeIppPrintJobRequest", () => {
  it("encodes an IPP/1.1 Print-Job request followed by the raw PDF", () => {
    const body = encodeIppPrintJobRequest({
      requestId: 0x01020304,
      printerUri: "ipp://printer.local:631/ipp/print",
      jobName: "Quarterly report",
      pdf: PDF_BYTES,
    })
    expect(body[0]).toBe(1)
    expect(body[1]).toBe(1)
    expect(body.readUInt16BE(2)).toBe(0x0002)
    expect(body.readUInt32BE(4)).toBe(0x01020304)
    expect(body[8]).toBe(0x01)
    expect(body.includes(Buffer.from("attributes-charset"))).toBe(true)
    expect(body.includes(Buffer.from("utf-8"))).toBe(true)
    expect(body.includes(Buffer.from("printer-uri"))).toBe(true)
    expect(body.includes(Buffer.from("ipp://printer.local:631/ipp/print"))).toBe(
      true
    )
    expect(body.includes(Buffer.from("job-name"))).toBe(true)
    expect(body.includes(Buffer.from("Quarterly report"))).toBe(true)
    expect(body.includes(Buffer.from("document-format"))).toBe(true)
    expect(body.includes(Buffer.from("application/pdf"))).toBe(true)
    const pdfStart = body.byteLength - PDF_BYTES.byteLength
    expect(body[pdfStart - 1]).toBe(0x03)
    expect(body.subarray(pdfStart)).toEqual(PDF_BYTES)
  })

  it("omits job-name when no job name is supplied", () => {
    const body = encodeIppPrintJobRequest({
      requestId: 7,
      printerUri: "ipps://printer.local:631/ipp/print",
      pdf: PDF_BYTES,
    })
    expect(body.includes(Buffer.from("job-name"))).toBe(false)
  })
})

describe("parseIppPrintJobResponse (internal decoder)", () => {
  it("keeps job-uri and status-message as internal decoder details only", () => {
    const bytes = buildIppResponseBytes({
      requestId: 12345,
      statusCode: 0,
      jobId: 42,
      jobUri: "ipp://secret-printer.local:631/jobs/42",
      statusMessage: "Accepted /home/someone/secret/report.pdf",
    })
    expect(parseIppPrintJobResponse(bytes, 12345)).toEqual({
      statusCode: 0,
      requestId: 12345,
      jobId: 42,
      jobUri: "ipp://secret-printer.local:631/jobs/42",
      statusMessage: "Accepted /home/someone/secret/report.pdf",
    })
    expect(() => parseIppPrintJobResponse(bytes, 999)).toThrow(
      /request-id does not match/
    )
  })
})

describe("printer_submit_job registration", () => {
  it("exposes only targetId, pdfBase64 and jobName as a write tool", () => {
    expect(tool.name).toBe("printer_submit_job")
    expect(tool.effect).toBe("write")
    expect(tool.tags).toEqual(["printer"])
    expect(tool.description).toMatch(/physically printed/)
    expect(tool.description).toMatch(/do not retry automatically/i)
    const schema = tool.inputSchema as {
      additionalProperties?: unknown
      required?: string[]
      properties?: Record<string, { maxLength?: number }>
    }
    expect(schema.additionalProperties).toBe(false)
    expect(schema.required).toEqual(["targetId", "pdfBase64"])
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual([
      "jobName",
      "pdfBase64",
      "targetId",
    ])
    expect(schema.properties?.pdfBase64?.maxLength).toBe(MAX_PDF_BASE64_LENGTH)
  })
})

describe("printer_submit_job accepted jobs", () => {
  it("posts one IPP Print-Job to the converted URL and reports the job-id without claiming physical printing", async () => {
    const { result, calls } = await runAccepted()
    expect(calls).toHaveLength(1)
    expect(String(calls[0]?.url)).toBe("http://printer.local:631/ipp/print")
    expect(calls[0]?.init?.method).toBe("POST")
    expect(calls[0]?.init?.redirect).toBe("error")
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal)
    const headers = calls[0]?.init?.headers as Record<string, string>
    expect(headers["content-type"]).toBe("application/ipp")

    const sentBody = Buffer.from(calls[0]?.init?.body as Uint8Array)
    expect(sentBody.readUInt32BE(4)).toBe(result.requestId)
    expect(sentBody.includes(Buffer.from("Quarterly report"))).toBe(true)
    expect(sentBody.subarray(sentBody.byteLength - PDF_BYTES.byteLength)).toEqual(
      PDF_BYTES
    )

    expect(result).toMatchObject({
      targetId: "office-printer",
      accepted: true,
      status: "accepted",
      jobId: 42,
      pdfBytes: PDF_BYTES.byteLength,
      documentFormat: "application/pdf",
      ippStatusCode: 0,
      physicalPrintConfirmed: false,
    })
    // Printer-supplied job-uri/status-message (and echoed job text) must not
    // leak into the public result, even though the fake printer sent them.
    expect(result).not.toHaveProperty("jobUri")
    expect(result).not.toHaveProperty("printerMessage")
    const publicResult = JSON.stringify(result)
    expect(publicResult).not.toContain("secret-printer.local")
    expect(publicResult).not.toContain("/home/someone/secret/report.pdf")
    expect(publicResult).not.toContain("Quarterly report")
    expect(String(result.message)).toMatch(/does not confirm/)
    expect(String(result.message)).toMatch(/physically printed/)
  })

  it("converts ipps targets to HTTPS port 631 in both transport and printer-uri", async () => {
    const { calls } = await runAccepted("ipps://printer.local/ipp/print")
    expect(String(calls[0]?.url)).toBe("https://printer.local:631/ipp/print")
    const sentBody = Buffer.from(calls[0]?.init?.body as Uint8Array)
    expect(sentBody.includes(Buffer.from("ipps://printer.local:631/ipp/print"))).toBe(
      true
    )
  })

  it("accepts a successful-ok warning status when a job-id is returned", async () => {
    const { fetchImpl } = makeFetch((request) =>
      ippResponseFor(request, { statusCode: 0x0001 })
    )
    const result = (await tool.run(makeCtx(fetchImpl), {
      targetId: "office-printer",
      pdfBase64: PDF_BASE64,
    })) as Record<string, unknown>
    expect(result.jobId).toBe(42)
    expect(result.ippStatusCode).toBe(1)
    expect(result.accepted).toBe(true)
  })
})

describe("printer_submit_job input validation", () => {
  it("rejects caller-supplied URLs, files and commands without fetching", async () => {
    const { calls, fetchImpl } = makeFetch((request) => ippResponseFor(request))
    const ctx = makeCtx(fetchImpl)
    const extras: Array<Record<string, unknown>> = [
      { url: "ipp://evil.local/ipp/print" },
      { file: "/tmp/document.pdf" },
      { path: "/tmp/document.pdf" },
      { command: "lp /tmp/document.pdf" },
    ]
    for (const extra of extras) {
      await expectHomeError(
        tool.run(ctx, {
          targetId: "office-printer",
          pdfBase64: PDF_BASE64,
          ...extra,
        }),
        "invalid",
        /URLs, file paths, and commands are not accepted/
      )
    }
    expect(calls).toHaveLength(0)
  })

  it("rejects bad PDFs, job names and missing fields without fetching", async () => {
    const { calls, fetchImpl } = makeFetch((request) => ippResponseFor(request))
    const ctx = makeCtx(fetchImpl)
    await expectHomeError(
      tool.run(ctx, { targetId: "office-printer", pdfBase64: "AB-_==" }),
      "invalid",
      /canonical/
    )
    await expectHomeError(
      tool.run(ctx, {
        targetId: "office-printer",
        pdfBase64: Buffer.from("not a pdf").toString("base64"),
      }),
      "invalid",
      /%PDF-/
    )
    await expectHomeError(
      tool.run(ctx, {
        targetId: "office-printer",
        pdfBase64: PDF_BASE64,
        jobName: "x".repeat(129),
      }),
      "invalid",
      /jobName/
    )
    await expectHomeError(
      tool.run(ctx, {
        targetId: "office-printer",
        pdfBase64: PDF_BASE64,
        jobName: "bad\nname",
      }),
      "invalid",
      /jobName/
    )
    await expectHomeError(tool.run(ctx, { pdfBase64: PDF_BASE64 }), "invalid")
    await expectHomeError(tool.run(ctx, { targetId: "office-printer" }), "invalid")
    expect(calls).toHaveLength(0)
  })

  it("rejects oversized PDFs before fetching", async () => {
    const { calls, fetchImpl } = makeFetch((request) => ippResponseFor(request))
    const oversized = Buffer.alloc(MAX_PDF_BYTES + 1, 0x20)
    oversized.write("%PDF-1.4\n", 0, "utf8")
    await expectHomeError(
      tool.run(makeCtx(fetchImpl), {
        targetId: "office-printer",
        pdfBase64: oversized.toString("base64"),
      }),
      "too_large",
      /512 KiB/
    )
    expect(calls).toHaveLength(0)
  })

  it("only uses an allowlisted printer target from the home context", async () => {
    const { calls, fetchImpl } = makeFetch((request) => ippResponseFor(request))
    await expectHomeError(
      tool.run(makeCtx(fetchImpl), {
        targetId: "unknown-printer",
        pdfBase64: PDF_BASE64,
      }),
      "unavailable",
      /not available/
    )

    const entityOnly = makeCtx(fetchImpl, {
      targets: [
        {
          id: "office-printer",
          name: "Lamp",
          room: "Office",
          kind: "entity",
          entityId: "light.office",
        } as HomeTarget,
      ],
    })
    await expectHomeError(
      tool.run(entityOnly, {
        targetId: "office-printer",
        pdfBase64: PDF_BASE64,
      }),
      "unavailable"
    )
    await expectHomeError(
      tool.run(makeCtx(fetchImpl, { withHome: false }), {
        targetId: "office-printer",
        pdfBase64: PDF_BASE64,
      }),
      "unavailable",
      /not configured/
    )
    expect(calls).toHaveLength(0)
  })

  it("rejects an invalid configured printer URL before fetching", async () => {
    const { calls, fetchImpl } = makeFetch((request) => ippResponseFor(request))
    const ctx = makeCtx(fetchImpl, {
      targets: [printerTarget({ url: "http://printer.local/ipp/print" })],
    })
    await expectHomeError(
      tool.run(ctx, { targetId: "office-printer", pdfBase64: PDF_BASE64 }),
      "unsupported",
      /ipp:\/\//
    )
    expect(calls).toHaveLength(0)
  })
})

describe("printer_submit_job offline and ambiguous outcomes", () => {
  it("reports refused connections as offline and not submitted, with one attempt", async () => {
    const failure = new Error("fetch failed") as Error & { cause?: unknown }
    failure.cause = { code: "ECONNREFUSED", message: "connect ECONNREFUSED" }
    const { calls, fetchImpl } = makeFetch(() => {
      throw failure
    })
    const error = await expectHomeError(
      tool.run(makeCtx(fetchImpl), {
        targetId: "office-printer",
        pdfBase64: PDF_BASE64,
      }),
      "offline",
      /not submitted/
    )
    expect(error.message).not.toMatch(/ambiguous/i)
    expect(calls).toHaveLength(1)
  })

  it("reports DNS failures as offline and not submitted", async () => {
    const failure = new Error("fetch failed") as Error & { cause?: unknown }
    failure.cause = { code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND" }
    const { calls, fetchImpl } = makeFetch(() => {
      throw failure
    })
    await expectHomeError(
      tool.run(makeCtx(fetchImpl), {
        targetId: "office-printer",
        pdfBase64: PDF_BASE64,
      }),
      "offline",
      /unreachable/
    )
    expect(calls).toHaveLength(1)
  })

  it("reports timeouts as ambiguous timeouts and never retries", async () => {
    const failure = new Error("The operation was aborted due to timeout")
    failure.name = "TimeoutError"
    const { calls, fetchImpl } = makeFetch(() => {
      throw failure
    })
    const error = await expectHomeError(
      tool.run(makeCtx(fetchImpl), {
        targetId: "office-printer",
        pdfBase64: PDF_BASE64,
      }),
      "timeout",
      /Ambiguous print outcome/
    )
    expect(error.message).toMatch(/may have accepted/)
    expect(error.message).toMatch(/Do not retry automatically/)
    expect(calls).toHaveLength(1)
  })

  it("reports connection resets after dispatch as ambiguous and never retries", async () => {
    const failure = new Error("fetch failed") as Error & { cause?: unknown }
    failure.cause = { code: "ECONNRESET", message: "socket hang up" }
    const { calls, fetchImpl } = makeFetch(() => {
      throw failure
    })
    await expectHomeError(
      tool.run(makeCtx(fetchImpl), {
        targetId: "office-printer",
        pdfBase64: PDF_BASE64,
      }),
      "unavailable",
      /Ambiguous print outcome/
    )
    expect(calls).toHaveLength(1)
  })
})

describe("printer_submit_job malformed upstream responses", () => {
  it("treats a non-IPP 200 body as ambiguous malformed, never retried", async () => {
    const { calls, fetchImpl } = makeFetch(
      () => new Response("not an ipp response", { status: 200 })
    )
    const error = await expectHomeError(
      tool.run(makeCtx(fetchImpl), {
        targetId: "office-printer",
        pdfBase64: PDF_BASE64,
      }),
      "unavailable",
      /malformed/
    )
    expect(error.message).toMatch(/Ambiguous print outcome/)
    expect(error.message).toMatch(/may have accepted/)
    expect(error.message).toMatch(/Do not retry automatically/)
    expect(calls).toHaveLength(1)
  })

  it("treats a mismatched request-id as ambiguous malformed without decoder details", async () => {
    const { calls, fetchImpl } = makeFetch((request) =>
      ippResponseFor(request, { requestId: request.requestId + 1 })
    )
    const error = await expectHomeError(
      tool.run(makeCtx(fetchImpl), {
        targetId: "office-printer",
        pdfBase64: PDF_BASE64,
      }),
      "unavailable",
      /malformed/
    )
    // The specific decoder reason stays internal (see the parser test above).
    expect(error.message).not.toMatch(/request-id does not match/)
    expect(error.message).toMatch(/Ambiguous print outcome/)
    expect(error.message).toMatch(/Do not retry automatically/)
    expect(calls).toHaveLength(1)
  })

  it("treats a truncated IPP response as ambiguous malformed", async () => {
    const { calls, fetchImpl } = makeFetch((request) => {
      const full = buildIppResponseBytes({ requestId: request.requestId, jobId: 42 })
      return new Response(full.subarray(0, 12), { status: 200 })
    })
    await expectHomeError(
      tool.run(makeCtx(fetchImpl), {
        targetId: "office-printer",
        pdfBase64: PDF_BASE64,
      }),
      "unavailable",
      /malformed/
    )
    expect(calls).toHaveLength(1)
  })

  it("treats success without a job-id as ambiguous", async () => {
    const { calls, fetchImpl } = makeFetch((request) =>
      ippResponseFor(request, { jobId: null })
    )
    await expectHomeError(
      tool.run(makeCtx(fetchImpl), {
        targetId: "office-printer",
        pdfBase64: PDF_BASE64,
      }),
      "unavailable",
      /no job-id/
    )
    expect(calls).toHaveLength(1)
  })

  it("treats an unexpected IPP status as ambiguous malformed without printer-supplied details", async () => {
    const { calls, fetchImpl } = makeFetch((request) =>
      ippResponseFor(request, {
        statusCode: 0x0100,
        jobId: null,
        jobUri: "ipp://secret-printer.local:631/jobs/42",
        statusMessage:
          "Odd status for Quarterly report at ipp://secret-printer.local:631/ipp/print",
      })
    )
    const error = await expectHomeError(
      tool.run(makeCtx(fetchImpl), {
        targetId: "office-printer",
        pdfBase64: PDF_BASE64,
      }),
      "unavailable",
      /malformed.*unexpected IPP status 0x0100/
    )
    expect(error.message).toMatch(/Ambiguous print outcome/)
    expect(error.message).toMatch(/Do not retry automatically/)
    expect(error.message).not.toContain("secret-printer.local")
    expect(error.message).not.toContain("Quarterly report")
    expect(calls).toHaveLength(1)
  })

  it("bounds the response and treats oversized responses as ambiguous", async () => {
    const { calls, fetchImpl } = makeFetch((request) => {
      const valid = buildIppResponseBytes({ requestId: request.requestId, jobId: 42 })
      return new Response(
        Buffer.concat([valid, Buffer.alloc(32 * 1024 + 1024, 0x61)]),
        { status: 200 }
      )
    })
    const error = await expectHomeError(
      tool.run(makeCtx(fetchImpl), {
        targetId: "office-printer",
        pdfBase64: PDF_BASE64,
      }),
      "unavailable",
      /Ambiguous print outcome/
    )
    expect(error.message).toMatch(/exceeded the 32768-byte limit/)
    expect(calls).toHaveLength(1)
  })
})

describe("printer_submit_job upstream rejections", () => {
  it("reports IPP client errors as conclusive rejections without printer-supplied details", async () => {
    const { calls, fetchImpl } = makeFetch((request) =>
      ippResponseFor(request, {
        statusCode: 0x0405,
        jobId: null,
        jobUri: "ipp://secret-printer.local:631/jobs/42",
        statusMessage:
          "Cannot print Quarterly report from /home/someone/secret/report.pdf at ipp://secret-printer.local:631/ipp/print",
      })
    )
    const error = await expectHomeError(
      tool.run(makeCtx(fetchImpl), {
        targetId: "office-printer",
        pdfBase64: PDF_BASE64,
      }),
      "unsupported",
      /Printer rejected the print job.*0x0405/
    )
    expect(error.message).not.toMatch(/ambiguous/i)
    expect(error.message).not.toContain("secret-printer.local")
    expect(error.message).not.toContain("/home/someone/secret/report.pdf")
    expect(error.message).not.toContain("Quarterly report")
    expect(calls).toHaveLength(1)
  })

  it("reports IPP server errors as conclusive rejections", async () => {
    const { calls, fetchImpl } = makeFetch((request) =>
      ippResponseFor(request, { statusCode: 0x0500, jobId: null, jobUri: null })
    )
    const error = await expectHomeError(
      tool.run(makeCtx(fetchImpl), {
        targetId: "office-printer",
        pdfBase64: PDF_BASE64,
      }),
      "unavailable",
      /Printer rejected the print job.*0x0500/
    )
    expect(error.message).not.toMatch(/ambiguous/i)
    expect(calls).toHaveLength(1)
  })

  it("does not follow redirects returned by the printer", async () => {
    const { calls, fetchImpl } = makeFetch(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://printer.local/other" },
        })
    )
    await expectHomeError(
      tool.run(makeCtx(fetchImpl), {
        targetId: "office-printer",
        pdfBase64: PDF_BASE64,
      }),
      "unavailable",
      /redirect, which is not followed/
    )
    expect(calls).toHaveLength(1)
    expect(calls[0]?.init?.redirect).toBe("error")
  })

  it("maps HTTP errors by status without claiming acceptance", async () => {
    const notFound = makeFetch(() => new Response("missing", { status: 404 }))
    await expectHomeError(
      tool.run(makeCtx(notFound.fetchImpl), {
        targetId: "office-printer",
        pdfBase64: PDF_BASE64,
      }),
      "unsupported",
      /HTTP 404/
    )
    expect(notFound.calls).toHaveLength(1)

    const broken = makeFetch(() => new Response("broken", { status: 500 }))
    await expectHomeError(
      tool.run(makeCtx(broken.fetchImpl), {
        targetId: "office-printer",
        pdfBase64: PDF_BASE64,
      }),
      "unavailable",
      /HTTP 500/
    )
    expect(broken.calls).toHaveLength(1)
  })
})
