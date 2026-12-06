import { existsSync } from "node:fs"
import { readFile, readdir, truncate, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import type { ExecResult, ToolContext } from "../types.ts"
import {
  HomeToolError,
  type HomeTarget,
  type WorkspaceAccess,
} from "./contract.ts"
import {
  DOCUMENT_OPERATIONS,
  DOCUMENT_PROCESS_DEADLINE_MS,
  MAX_DOCUMENT_INPUT_BYTES,
  MAX_EXEC_OUTPUT_BYTES,
  MAX_OUTPUT_ARTIFACT_BYTES,
  MAX_TEXT_PREVIEW_BYTES,
  MAX_TOTAL_INPUT_BYTES,
  PDF_MERGE_TIMEOUT_MS,
  PDF_TEXT_TIMEOUT_MS,
  IMAGE_OCR_TIMEOUT_MS,
  isArtifactSelector,
  tool,
} from "./local-document-process.ts"

const TEST_UUID = "123e4567-e89b-12d3-a456-426614174000"
const TEST_UUID_2 = "123e4567-e89b-12d3-a456-426614174001"
const ARTIFACT_ONE = `artifact:${TEST_UUID}`
const ARTIFACT_TWO = `artifact:${TEST_UUID_2}`

const NOW = 1_700_000_000_000

const PDF_ONE = Buffer.from("%PDF-1.4\npage-one-marker\n%%EOF\n", "utf8")
const PDF_TWO = Buffer.from("%PDF-1.4\npage-two-marker\n%%EOF\n", "utf8")
const PNG_BYTES = Buffer.concat([
  Buffer.from("89504e470d0a1a0a", "hex"),
  Buffer.from("png-image-payload", "utf8"),
])
const JPEG_BYTES = Buffer.concat([
  Buffer.from("ffd8ffe000104a464946", "hex"),
  Buffer.from("jpeg-image-payload", "utf8"),
])
const TIFF_BYTES = Buffer.concat([
  Buffer.from([0x49, 0x49, 0x2a, 0x00]),
  Buffer.from("tiff-image-payload", "utf8"),
])
const EXTRACTED_TEXT = "Quarterly report extracted text.\n"

const WORKSPACE_TARGET: HomeTarget = {
  id: "local-docs",
  name: "Local documents",
  room: "Local",
  kind: "workspace",
}

interface OpenCall {
  targetId: string
  file: string
  maxBytes: number
}

interface PublishCall {
  targetId: string
  name: string
  bytes: Buffer
}

interface WorkspaceOptions {
  artifacts?: Record<string, Uint8Array>
  files?: Record<string, Uint8Array>
  /** Return oversized bytes anyway, bypassing the scoped maxBytes check. */
  ignoreMaxBytes?: boolean
  openError?: unknown
  publishError?: unknown
}

function makeWorkspace(options: WorkspaceOptions = {}): {
  access: WorkspaceAccess
  openCalls: OpenCall[]
  publishCalls: PublishCall[]
} {
  const openCalls: OpenCall[] = []
  const publishCalls: PublishCall[] = []
  const access: WorkspaceAccess = {
    async open(targetId, file, maxBytes) {
      openCalls.push({ targetId, file, maxBytes })
      if (options.openError !== undefined) throw options.openError
      const bytes =
        options.artifacts?.[file] ?? options.files?.[file]
      if (!bytes) {
        throw new Error(`no such workspace entry ${file} under /secret/home`)
      }
      if (!options.ignoreMaxBytes && bytes.byteLength > maxBytes) {
        throw new HomeToolError(
          "too_large",
          "That workspace document is too large."
        )
      }
      return { name: path.basename(file), bytes: Buffer.from(bytes) }
    },
    async publish(targetId, name, bytes) {
      if (options.publishError !== undefined) throw options.publishError
      publishCalls.push({
        targetId,
        name,
        bytes: Buffer.from(bytes),
      })
      return {
        artifactId: `artifact-${publishCalls.length}`,
        name,
        size: bytes.byteLength,
      }
    },
    async pick() {
      throw new Error("pick must not be called by local_document_process")
    },
  }
  return { access, openCalls, publishCalls }
}

interface ExecCall {
  command: string
  args: string[]
  options?: { timeoutMs?: number; input?: string | Uint8Array; maxBytes?: number }
}

type ExecHandler = (call: ExecCall) => Promise<ExecResult>

const ok = (): ExecResult => ({ code: 0, stdout: "", stderr: "", timedOut: false })

async function defaultExecHandler(call: ExecCall): Promise<ExecResult> {
  const [first, second, ...rest] = call.args
  if (call.command === "pdfunite") {
    const output = call.args[call.args.length - 1] as string
    const inputs = call.args.slice(0, -1)
    const parts: Buffer[] = [Buffer.from("%PDF-1.7\n% merged\n", "utf8")]
    for (const input of inputs) parts.push(await readFile(input))
    await writeFile(output, Buffer.concat(parts))
    return ok()
  }
  if (call.command === "pdftotext") {
    await writeFile(second as string, EXTRACTED_TEXT, "utf8")
    return ok()
  }
  if (call.command === "tesseract") {
    expect(rest).toEqual(["pdf"])
    const input = await readFile(first as string)
    await writeFile(
      `${second}.pdf`,
      Buffer.concat([Buffer.from("%PDF-1.7\n% searchable\n", "utf8"), input])
    )
    return ok()
  }
  throw new Error(`unexpected command ${call.command}`)
}

function makeFakeExec(handler: ExecHandler = defaultExecHandler): {
  exec: ToolContext["exec"]
  calls: ExecCall[]
} {
  const calls: ExecCall[] = []
  const exec: ToolContext["exec"] = async (command, args, options) => {
    const call: ExecCall = { command, args: [...args], options }
    calls.push(call)
    return handler(call)
  }
  return { exec, calls }
}

interface Harness {
  ctx: ToolContext
  openCalls: OpenCall[]
  publishCalls: PublishCall[]
  execCalls: ExecCall[]
}

function makeHarness(
  options: {
    workspace?: WorkspaceOptions
    workspaceAccess?: WorkspaceAccess
    targets?: HomeTarget[]
    execHandler?: ExecHandler
    now?: () => number
    withWorkspace?: boolean
    withExec?: boolean
  } = {}
): Harness {
  const workspace = makeWorkspace(options.workspace)
  const fakeExec = makeFakeExec(options.execHandler)
  const ctx = {
    devices: {
      adbDevices: () => [],
      adbDevice: () => null,
      homeAssistant: () => null,
      status: () => [],
    },
    home: {
      targets: options.targets ?? [WORKSPACE_TARGET],
      ha: {
        state: async () => {
          throw new Error("HA state must not be called")
        },
        service: async () => {
          throw new Error("HA service must not be called")
        },
        snapshot: async () => {
          throw new Error("HA snapshot must not be called")
        },
      },
      captureAndroid: async () => {
        throw new Error("captureAndroid must not be called")
      },
      events: () => ({ events: [], connected: false, gapSince: null }),
      ...(options.withWorkspace === false
        ? {}
        : { workspace: options.workspaceAccess ?? workspace.access }),
    },
    exec: options.withExec === false ? undefined : fakeExec.exec,
    fetch: async () => {
      throw new Error("fetch must not be called")
    },
    now: options.now ?? (() => NOW),
  } as unknown as ToolContext
  return {
    ctx,
    openCalls: workspace.openCalls,
    publishCalls: workspace.publishCalls,
    execCalls: fakeExec.calls,
  }
}

async function expectHomeError(
  promise: Promise<unknown>,
  code: HomeToolError["code"],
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

const TEMP_PREFIX = `ofi-document-process-${process.pid}-`

async function tempDirs(): Promise<string[]> {
  return (await readdir(tmpdir()))
    .filter((entry) => entry.startsWith(TEMP_PREFIX))
    .sort()
}

async function expectNoTempLeftovers(before: string[]): Promise<void> {
  expect(await tempDirs()).toEqual(before)
}

function basenameArgs(call: ExecCall): string[] {
  return call.args.map((arg) => path.basename(arg))
}

describe("local_document_process registration", () => {
  it("is a write tool with a fixed operation enum and exactly one input source", () => {
    expect(tool.name).toBe("local_document_process")
    expect(tool.effect).toBe("write")
    expect(tool.tags).toContain("workspace")
    expect(tool.description).toContain("pdfunite")
    expect(tool.description).toContain("pdftotext")
    expect(tool.description).toContain("tesseract")
    expect(tool.description).toContain("No shell")
    expect(tool.description).toContain("previewTruncated")
    // Published outputs align to the shared workspace per-artifact cap,
    // while the total input cap stays at 32 MiB.
    expect(MAX_OUTPUT_ARTIFACT_BYTES).toBe(16 * 1024 * 1024)
    expect(MAX_DOCUMENT_INPUT_BYTES).toBe(16 * 1024 * 1024)
    expect(MAX_TOTAL_INPUT_BYTES).toBe(32 * 1024 * 1024)
    expect(MAX_TEXT_PREVIEW_BYTES).toBe(12 * 1024)

    const inputSchema = tool.inputSchema as {
      additionalProperties?: unknown
      required?: string[]
      properties?: Record<string, Record<string, unknown>>
    }
    expect(inputSchema.additionalProperties).toBe(false)
    expect(inputSchema.required).toEqual(["targetId", "operation"])
    expect(Object.keys(inputSchema.properties ?? {}).sort()).toEqual([
      "artifactIds",
      "files",
      "operation",
      "targetId",
    ])
    expect(inputSchema.properties?.operation?.enum).toEqual([
      ...DOCUMENT_OPERATIONS,
    ])
    // The whole-call deadline must leave chained reads, the subprocess,
    // the output read and publishing inside the gateway's 120 s limit.
    expect(DOCUMENT_PROCESS_DEADLINE_MS).toBeLessThan(120_000)
    expect(PDF_MERGE_TIMEOUT_MS).toBeLessThanOrEqual(DOCUMENT_PROCESS_DEADLINE_MS)
    expect(PDF_TEXT_TIMEOUT_MS).toBeLessThanOrEqual(DOCUMENT_PROCESS_DEADLINE_MS)
    expect(IMAGE_OCR_TIMEOUT_MS).toBeLessThanOrEqual(DOCUMENT_PROCESS_DEADLINE_MS)
  })
})

describe("local_document_process merge_pdfs", () => {
  it("merges selected artifacts in order and publishes merged.pdf", async () => {
    const before = await tempDirs()
    const harness = makeHarness({
      workspace: {
        artifacts: { "sel-one": PDF_ONE, "sel-two": PDF_TWO },
      },
    })

    const result = (await tool.run(harness.ctx, {
      targetId: "local-docs",
      operation: "merge_pdfs",
      artifactIds: ["sel-one", "sel-two"],
    })) as Record<string, unknown>

    expect(harness.openCalls).toEqual([
      { targetId: "local-docs", file: "sel-one", maxBytes: MAX_DOCUMENT_INPUT_BYTES },
      { targetId: "local-docs", file: "sel-two", maxBytes: MAX_DOCUMENT_INPUT_BYTES },
    ])
    expect(harness.execCalls).toHaveLength(1)
    const call = harness.execCalls[0] as ExecCall
    expect(call.command).toBe("pdfunite")
    expect(basenameArgs(call)).toEqual([
      "input-0.pdf",
      "input-1.pdf",
      "output.pdf",
    ])
    // Every generated path shares one private temp dir, and no
    // caller-supplied selector ever reaches the subprocess.
    const dirs = new Set(call.args.map((arg) => path.dirname(arg)))
    expect(dirs.size).toBe(1)
    expect(call.args.join(" ")).not.toContain("sel-one")
    expect(call.args.join(" ")).not.toContain("sel-two")
    expect(call.options?.maxBytes).toBe(MAX_EXEC_OUTPUT_BYTES)
    expect(call.options?.timeoutMs).toBeGreaterThan(0)
    expect(call.options?.timeoutMs).toBeLessThanOrEqual(PDF_MERGE_TIMEOUT_MS)
    expect(call.options?.input).toBeUndefined()

    expect(harness.publishCalls).toHaveLength(1)
    const published = harness.publishCalls[0] as PublishCall
    expect(published.targetId).toBe("local-docs")
    expect(published.name).toBe("merged.pdf")
    expect(published.bytes.subarray(0, 5)).toEqual(Buffer.from("%PDF-"))
    const one = published.bytes.indexOf("page-one-marker")
    const two = published.bytes.indexOf("page-two-marker")
    expect(one).toBeGreaterThanOrEqual(0)
    expect(two).toBeGreaterThan(one)

    expect(result).toMatchObject({
      targetId: "local-docs",
      operation: "merge_pdfs",
      outputBytes: published.bytes.byteLength,
      inputCount: 2,
      totalInputBytes: PDF_ONE.byteLength + PDF_TWO.byteLength,
      artifact: {
        artifactId: "artifact-1",
        name: "merged.pdf",
        size: published.bytes.byteLength,
      },
    })
    // The private temp dir is tidied on success too.
    expect(existsSync(path.dirname(call.args[0] as string))).toBe(false)
    await expectNoTempLeftovers(before)
  })

  it("merges relative workspace files without passing their paths to pdfunite", async () => {
    const harness = makeHarness({
      workspace: {
        files: { "docs/first.pdf": PDF_ONE, "second.pdf": PDF_TWO },
      },
    })

    const result = (await tool.run(harness.ctx, {
      targetId: "local-docs",
      operation: "merge_pdfs",
      files: ["docs/first.pdf", "second.pdf"],
    })) as Record<string, unknown>

    expect(harness.openCalls.map((call) => call.file)).toEqual([
      "docs/first.pdf",
      "second.pdf",
    ])
    const joinedArgs = (harness.execCalls[0] as ExecCall).args.join(" ")
    expect(joinedArgs).not.toContain("docs/first.pdf")
    expect(joinedArgs).not.toContain("first.pdf")
    expect(joinedArgs).not.toContain("second.pdf")
    expect(result.artifact).toMatchObject({ name: "merged.pdf" })
    expect(harness.publishCalls).toHaveLength(1)
  })
})

describe("local_document_process extract_text", () => {
  it("extracts PDF text, publishes extracted.txt and returns it as an untruncated preview", async () => {
    const before = await tempDirs()
    const harness = makeHarness({
      workspace: { artifacts: { "the-report": PDF_ONE } },
    })

    const result = (await tool.run(harness.ctx, {
      targetId: "local-docs",
      operation: "extract_text",
      artifactIds: ["the-report"],
    })) as Record<string, unknown>

    expect(harness.execCalls).toHaveLength(1)
    const call = harness.execCalls[0] as ExecCall
    expect(call.command).toBe("pdftotext")
    expect(basenameArgs(call)).toEqual(["input-0.pdf", "output.txt"])
    expect(call.args.join(" ")).not.toContain("the-report")
    expect(call.options?.timeoutMs).toBeLessThanOrEqual(PDF_TEXT_TIMEOUT_MS)

    expect(harness.publishCalls).toHaveLength(1)
    const published = harness.publishCalls[0] as PublishCall
    expect(published.name).toBe("extracted.txt")
    expect(published.bytes.toString("utf8")).toBe(EXTRACTED_TEXT)

    expect(result).toMatchObject({
      targetId: "local-docs",
      operation: "extract_text",
      preview: EXTRACTED_TEXT,
      previewTruncated: false,
      textBytes: Buffer.byteLength(EXTRACTED_TEXT),
      inputBytes: PDF_ONE.byteLength,
      artifact: {
        artifactId: "artifact-1",
        name: "extracted.txt",
        size: Buffer.byteLength(EXTRACTED_TEXT),
      },
    })
    // The full text travels as the published artifact, never inline
    // under a `text` field of unbounded size.
    expect(result).not.toHaveProperty("text")
    expect(existsSync(path.dirname(call.args[0] as string))).toBe(false)
    await expectNoTempLeftovers(before)
  })

  it("publishes the full text but returns only a bounded preview when it exceeds the preview cap", async () => {
    const fullText = "a".repeat(20_000)
    const harness = makeHarness({
      workspace: { artifacts: { a: PDF_ONE } },
      execHandler: async (call) => {
        await writeFile(call.args[1] as string, fullText, "utf8")
        return ok()
      },
    })

    const result = (await tool.run(harness.ctx, {
      targetId: "local-docs",
      operation: "extract_text",
      artifactIds: ["a"],
    })) as Record<string, unknown>

    // Full bounded text is in the published artifact…
    expect(harness.publishCalls).toHaveLength(1)
    expect((harness.publishCalls[0] as PublishCall).bytes.toString("utf8")).toBe(
      fullText
    )
    expect((harness.publishCalls[0] as PublishCall).bytes.byteLength).toBe(20_000)
    // …while the RPC result carries only the 12 KiB-cap preview.
    expect(result.preview).toBe("a".repeat(MAX_TEXT_PREVIEW_BYTES))
    expect(result.previewTruncated).toBe(true)
    expect(result.textBytes).toBe(20_000)
    expect(result).not.toHaveProperty("text")
    expect((result.artifact as { size: number }).size).toBe(20_000)
  })

  it("never splits a multi-byte character at the preview boundary", async () => {
    // 1 + 2*10000 UTF-8 bytes: the cap falls in the middle of an 'é',
    // so the preview must stop one character earlier (12287 bytes).
    const fullText = `a${"é".repeat(10_000)}`
    const harness = makeHarness({
      workspace: { artifacts: { a: PDF_ONE } },
      execHandler: async (call) => {
        await writeFile(call.args[1] as string, fullText, "utf8")
        return ok()
      },
    })

    const result = (await tool.run(harness.ctx, {
      targetId: "local-docs",
      operation: "extract_text",
      artifactIds: ["a"],
    })) as Record<string, unknown>

    expect(result.preview).toBe(`a${"é".repeat(6_143)}`)
    expect(Buffer.byteLength(result.preview as string, "utf8")).toBe(12_287)
    expect(result.previewTruncated).toBe(true)
    expect(result.textBytes).toBe(20_001)
    expect((harness.publishCalls[0] as PublishCall).bytes.byteLength).toBe(20_001)
  })

  it("keeps the result JSON far below the gateway limit under worst-case escaping", async () => {
    // NUL is one UTF-8 byte but six JSON bytes (`\u0000`): the maximum
    // expansion a 12 KiB preview can undergo in JSON.stringify.
    const fullText = "\u0000".repeat(20_000)
    const harness = makeHarness({
      workspace: { artifacts: { a: PDF_ONE } },
      execHandler: async (call) => {
        await writeFile(call.args[1] as string, fullText, "utf8")
        return ok()
      },
    })

    const result = (await tool.run(harness.ctx, {
      targetId: "local-docs",
      operation: "extract_text",
      artifactIds: ["a"],
    })) as Record<string, unknown>

    expect(result.preview).toBe("\u0000".repeat(MAX_TEXT_PREVIEW_BYTES))
    expect(result.previewTruncated).toBe(true)
    expect((harness.publishCalls[0] as PublishCall).bytes.byteLength).toBe(20_000)
    const jsonBytes = Buffer.byteLength(JSON.stringify(result), "utf8")
    expect(jsonBytes).toBeLessThan(256 * 1024)
    // Even the theoretical worst case (every preview byte escaping 6x)
    // plus this result's other fields cannot approach the gateway cap.
    expect(MAX_TEXT_PREVIEW_BYTES * 6).toBeLessThan(256 * 1024)
    expect(jsonBytes).toBeLessThan(MAX_TEXT_PREVIEW_BYTES * 6 + 1024)
  })
})

describe("local_document_process artifact selectors", () => {
  it("preserves the contract artifact:<UUID> form unchanged in artifactIds", async () => {
    expect(isArtifactSelector(ARTIFACT_ONE)).toBe(true)
    expect(isArtifactSelector(TEST_UUID)).toBe(false)
    expect(isArtifactSelector("docs/report.pdf")).toBe(false)

    const harness = makeHarness({
      workspace: {
        artifacts: { [ARTIFACT_ONE]: PDF_ONE, [ARTIFACT_TWO]: PDF_TWO },
      },
    })

    const result = (await tool.run(harness.ctx, {
      targetId: "local-docs",
      operation: "merge_pdfs",
      artifactIds: [ARTIFACT_ONE, ARTIFACT_TWO],
    })) as Record<string, unknown>

    // Passed to workspace.open byte-for-byte, as the contract form.
    expect(harness.openCalls.map((call) => call.file)).toEqual([
      ARTIFACT_ONE,
      ARTIFACT_TWO,
    ])
    expect(result.artifact).toMatchObject({ name: "merged.pdf" })
    expect(harness.publishCalls).toHaveLength(1)
  })

  it("normalizes a bare UUID in artifactIds to the artifact:<UUID> contract form", async () => {
    const harness = makeHarness({
      // Keyed only by the prefixed form: passing the bare UUID through
      // unchanged would not resolve.
      workspace: { artifacts: { [ARTIFACT_ONE]: PDF_ONE } },
    })

    const result = (await tool.run(harness.ctx, {
      targetId: "local-docs",
      operation: "extract_text",
      artifactIds: [TEST_UUID],
    })) as Record<string, unknown>

    expect(harness.openCalls.map((call) => call.file)).toEqual([ARTIFACT_ONE])
    expect(result.operation).toBe("extract_text")
    expect(harness.publishCalls).toHaveLength(1)
  })

  it("preserves artifact:<UUID> in files instead of treating it as a path", async () => {
    const harness = makeHarness({
      workspace: { artifacts: { [ARTIFACT_ONE]: PDF_ONE } },
    })

    const result = (await tool.run(harness.ctx, {
      targetId: "local-docs",
      operation: "extract_text",
      files: [ARTIFACT_ONE],
    })) as Record<string, unknown>

    // The ambiguous selector keeps its artifact form at workspace.open.
    expect(harness.openCalls.map((call) => call.file)).toEqual([ARTIFACT_ONE])
    expect(result.operation).toBe("extract_text")
    expect(harness.publishCalls).toHaveLength(1)
  })

  it("rejects the same artifact given as bare UUID and artifact:<UUID>", async () => {
    const harness = makeHarness({
      workspace: { artifacts: { [ARTIFACT_ONE]: PDF_ONE } },
    })

    await expectHomeError(
      tool.run(harness.ctx, {
        targetId: "local-docs",
        operation: "merge_pdfs",
        artifactIds: [TEST_UUID, ARTIFACT_ONE],
      }),
      "invalid",
      /must not repeat/
    )
    expect(harness.openCalls).toHaveLength(0)
    expect(harness.execCalls).toHaveLength(0)
  })
})

describe("local_document_process ocr_to_pdf", () => {
  it("OCRs a PNG image to a searchable PDF via tesseract's pdf output", async () => {
    const harness = makeHarness({
      workspace: { files: { "scan.png": PNG_BYTES } },
    })

    const result = (await tool.run(harness.ctx, {
      targetId: "local-docs",
      operation: "ocr_to_pdf",
      files: ["scan.png"],
    })) as Record<string, unknown>

    expect(harness.execCalls).toHaveLength(1)
    const call = harness.execCalls[0] as ExecCall
    expect(call.command).toBe("tesseract")
    expect(basenameArgs(call)).toEqual(["input-0.png", "output", "pdf"])
    expect(call.args.join(" ")).not.toContain("scan.png")
    expect(call.options?.timeoutMs).toBeLessThanOrEqual(IMAGE_OCR_TIMEOUT_MS)

    expect(harness.publishCalls).toHaveLength(1)
    const published = harness.publishCalls[0] as PublishCall
    expect(published.name).toBe("searchable.pdf")
    expect(published.bytes.subarray(0, 5)).toEqual(Buffer.from("%PDF-"))

    expect(result).toMatchObject({
      targetId: "local-docs",
      operation: "ocr_to_pdf",
      detectedImageFormat: "png",
      inputBytes: PNG_BYTES.byteLength,
      outputBytes: published.bytes.byteLength,
      artifact: { artifactId: "artifact-1", name: "searchable.pdf" },
    })
  })

  it("sniffs JPEG and TIFF signatures and stages matching extensions", async () => {
    const cases: Array<{ bytes: Buffer; format: string; staged: string }> = [
      { bytes: JPEG_BYTES, format: "jpeg", staged: "input-0.jpg" },
      { bytes: TIFF_BYTES, format: "tiff", staged: "input-0.tif" },
    ]
    for (const { bytes, format, staged } of cases) {
      const harness = makeHarness({
        workspace: { artifacts: { "the-image": bytes } },
      })
      const result = (await tool.run(harness.ctx, {
        targetId: "local-docs",
        operation: "ocr_to_pdf",
        artifactIds: ["the-image"],
      })) as Record<string, unknown>
      expect(result.detectedImageFormat).toBe(format)
      expect(basenameArgs(harness.execCalls[0] as ExecCall)[0]).toBe(staged)
      expect(
        (harness.execCalls[0] as ExecCall).args.join(" ")
      ).not.toContain("the-image")
    }
  })
})

describe("local_document_process input validation", () => {
  it("rejects bad operations, sources and selector shapes before any workspace read", async () => {
    const harness = makeHarness({
      workspace: { artifacts: { a: PDF_ONE, b: PDF_TWO } },
    })
    const invalidInputs: Array<Record<string, unknown>> = [
      { targetId: "local-docs", operation: "rotate", artifactIds: ["a", "b"] },
      { targetId: "local-docs", operation: "merge_pdfs" },
      {
        targetId: "local-docs",
        operation: "merge_pdfs",
        artifactIds: ["a", "b"],
        files: ["x.pdf"],
      },
      { targetId: "local-docs", operation: "merge_pdfs", artifactIds: [] },
      { targetId: "local-docs", operation: "merge_pdfs", artifactIds: ["a"] },
      {
        targetId: "local-docs",
        operation: "extract_text",
        artifactIds: ["a", "b"],
      },
      {
        targetId: "local-docs",
        operation: "merge_pdfs",
        artifactIds: ["a", "a"],
      },
      {
        targetId: "local-docs",
        operation: "merge_pdfs",
        artifactIds: ["a/b", "b"],
      },
      { targetId: "local-docs", operation: "merge_pdfs", artifactIds: "a" },
      { targetId: "local-docs", operation: "merge_pdfs", artifactIds: [42] },
      { targetId: "local-docs", operation: "merge_pdfs", files: ["/etc/passwd.pdf", "b.pdf"] },
      { targetId: "local-docs", operation: "merge_pdfs", files: ["../secret.pdf", "b.pdf"] },
      { targetId: "local-docs", operation: "merge_pdfs", files: ["a//b.pdf", "c.pdf"] },
      { targetId: "local-docs", operation: "merge_pdfs", files: ["a\\b.pdf", "c.pdf"] },
      { targetId: "local-docs", operation: "merge_pdfs", files: ["./a.pdf", "c.pdf"] },
      {
        targetId: "local-docs",
        operation: "merge_pdfs",
        artifactIds: ["a", "b"],
        command: "pdfunite /etc/passwd out.pdf",
      },
      {
        targetId: "local-docs",
        operation: "merge_pdfs",
        artifactIds: ["a", "b"],
        path: "/tmp/document.pdf",
      },
      { targetId: "   ", operation: "merge_pdfs", artifactIds: ["a", "b"] },
      { operation: "merge_pdfs", artifactIds: ["a", "b"] },
    ]

    for (const input of invalidInputs) {
      await expectHomeError(tool.run(harness.ctx, input), "invalid")
    }
    expect(harness.openCalls).toHaveLength(0)
    expect(harness.execCalls).toHaveLength(0)
    expect(harness.publishCalls).toHaveLength(0)
  })

  it("rejects non-PDF inputs for PDF operations as unsupported, before any exec", async () => {
    const before = await tempDirs()
    const harness = makeHarness({
      workspace: {
        artifacts: {
          good: PDF_ONE,
          "not-a-pdf": Buffer.from("hello, not a pdf"),
        },
      },
    })

    await expectHomeError(
      tool.run(harness.ctx, {
        targetId: "local-docs",
        operation: "merge_pdfs",
        artifactIds: ["good", "not-a-pdf"],
      }),
      "unsupported",
      /%PDF-/
    )
    await expectHomeError(
      tool.run(harness.ctx, {
        targetId: "local-docs",
        operation: "extract_text",
        artifactIds: ["not-a-pdf"],
      }),
      "unsupported",
      /%PDF-/
    )
    expect(harness.execCalls).toHaveLength(0)
    expect(harness.publishCalls).toHaveLength(0)
    await expectNoTempLeftovers(before)
  })

  it("rejects unsupported image signatures and empty inputs", async () => {
    const harness = makeHarness({
      workspace: {
        artifacts: {
          gif: Buffer.from("GIF89a not an accepted image", "utf8"),
          empty: Buffer.alloc(0),
        },
      },
    })

    await expectHomeError(
      tool.run(harness.ctx, {
        targetId: "local-docs",
        operation: "ocr_to_pdf",
        artifactIds: ["gif"],
      }),
      "unsupported",
      /PNG, JPEG or TIFF/
    )
    await expectHomeError(
      tool.run(harness.ctx, {
        targetId: "local-docs",
        operation: "extract_text",
        artifactIds: ["empty"],
      }),
      "invalid",
      /empty/
    )
    expect(harness.execCalls).toHaveLength(0)
    expect(harness.publishCalls).toHaveLength(0)
  })

  it("enforces the per-input cap even when workspace.open returns more than asked", async () => {
    const oversized = Buffer.alloc(MAX_DOCUMENT_INPUT_BYTES + 1, 0x20)
    oversized.write("%PDF-1.4\n", 0, "utf8")
    const harness = makeHarness({
      workspace: { artifacts: { big: oversized }, ignoreMaxBytes: true },
    })

    await expectHomeError(
      tool.run(harness.ctx, {
        targetId: "local-docs",
        operation: "extract_text",
        artifactIds: ["big"],
      }),
      "too_large",
      /input limit/
    )
    expect(harness.execCalls).toHaveLength(0)
    expect(harness.publishCalls).toHaveLength(0)
  })
})

describe("local_document_process scope", () => {
  it("only uses an allowlisted workspace target", async () => {
    const harness = makeHarness({
      workspace: { artifacts: { a: PDF_ONE } },
    })

    await expectHomeError(
      tool.run(harness.ctx, {
        targetId: "unknown-docs",
        operation: "extract_text",
        artifactIds: ["a"],
      }),
      "unavailable",
      /not available/
    )

    const entityHarness = makeHarness({
      targets: [
        {
          id: "local-docs",
          name: "Lamp",
          room: "Office",
          kind: "entity",
          entityId: "light.office",
        } as HomeTarget,
      ],
      workspace: { artifacts: { a: PDF_ONE } },
    })
    await expectHomeError(
      tool.run(entityHarness.ctx, {
        targetId: "local-docs",
        operation: "extract_text",
        artifactIds: ["a"],
      }),
      "unavailable",
      /not available/
    )

    expect(harness.openCalls).toHaveLength(0)
    expect(entityHarness.openCalls).toHaveLength(0)
    expect(harness.execCalls).toHaveLength(0)
  })

  it("fails as unavailable without reading anything when workspace access or exec is missing", async () => {
    const noWorkspace = makeHarness({
      withWorkspace: false,
      workspace: { artifacts: { a: PDF_ONE } },
    })
    await expectHomeError(
      tool.run(noWorkspace.ctx, {
        targetId: "local-docs",
        operation: "extract_text",
        artifactIds: ["a"],
      }),
      "unavailable",
      /Workspace access is not configured/
    )
    expect(noWorkspace.execCalls).toHaveLength(0)

    const noExec = makeHarness({
      withExec: false,
      workspace: { artifacts: { a: PDF_ONE } },
    })
    await expectHomeError(
      tool.run(noExec.ctx, {
        targetId: "local-docs",
        operation: "extract_text",
        artifactIds: ["a"],
      }),
      "unavailable",
      /No local document processor/
    )
    expect(noExec.openCalls).toHaveLength(0)
  })

  it("wraps generic workspace read errors without leaking paths", async () => {
    const before = await tempDirs()
    const harness = makeHarness({
      workspace: {
        artifacts: { a: PDF_ONE },
        openError: new Error("ENOENT /home/someone/secret/report.pdf"),
      },
    })

    const error = await expectHomeError(
      tool.run(harness.ctx, {
        targetId: "local-docs",
        operation: "extract_text",
        artifactIds: ["a"],
      }),
      "unavailable",
      /could not be read/
    )
    expect(error.message).not.toContain("/home/someone/secret")
    expect(harness.execCalls).toHaveLength(0)
    expect(harness.publishCalls).toHaveLength(0)
    await expectNoTempLeftovers(before)
  })
})

describe("local_document_process binary failures", () => {
  it("reports each missing binary as unavailable with its install hint and publishes nothing", async () => {
    const cases: Array<{
      operation: string
      input: Record<string, unknown>
      workspace: WorkspaceOptions
      binary: string
      hint: RegExp
    }> = [
      {
        operation: "merge_pdfs",
        input: { artifactIds: ["a", "b"] },
        workspace: { artifacts: { a: PDF_ONE, b: PDF_TWO } },
        binary: "pdfunite",
        hint: /poppler-utils/,
      },
      {
        operation: "extract_text",
        input: { artifactIds: ["a"] },
        workspace: { artifacts: { a: PDF_ONE } },
        binary: "pdftotext",
        hint: /poppler-utils/,
      },
      {
        operation: "ocr_to_pdf",
        input: { artifactIds: ["a"] },
        workspace: { artifacts: { a: PNG_BYTES } },
        binary: "tesseract",
        hint: /tesseract-ocr/,
      },
    ]

    for (const testCase of cases) {
      const harness = makeHarness({
        workspace: testCase.workspace,
        execHandler: async () => ({
          code: 127,
          stdout: "",
          stderr: "spawn /home/someone/secret/bin ENOENT",
          timedOut: false,
        }),
      })
      const error = await expectHomeError(
        tool.run(harness.ctx, {
          targetId: "local-docs",
          operation: testCase.operation,
          ...testCase.input,
        }),
        "unavailable",
        new RegExp(`${testCase.binary} is not installed`)
      )
      expect(error.message).toMatch(testCase.hint)
      expect(error.message).not.toContain("/home/someone/secret")
      expect(error.message).not.toContain("ENOENT")
      expect(harness.execCalls).toHaveLength(1)
      expect(harness.publishCalls).toHaveLength(0)
      const stagedDir = path.dirname(
        (harness.execCalls[0] as ExecCall).args[0] as string
      )
      expect(existsSync(stagedDir)).toBe(false)
    }
  })

  it("treats a thrown ENOENT from exec as a missing binary, without leaking it", async () => {
    const failure = new Error("spawn pdftotext ENOENT /secret/bin/pdftotext") as Error & {
      code?: string
    }
    failure.code = "ENOENT"
    const harness = makeHarness({
      workspace: { artifacts: { a: PDF_ONE } },
      execHandler: async () => {
        throw failure
      },
    })

    const error = await expectHomeError(
      tool.run(harness.ctx, {
        targetId: "local-docs",
        operation: "extract_text",
        artifactIds: ["a"],
      }),
      "unavailable",
      /pdftotext is not installed.*poppler-utils/
    )
    expect(error.message).not.toContain("/secret/bin")
    expect(harness.publishCalls).toHaveLength(0)
  })

  it("reports a binary failure generically, without subprocess stderr", async () => {
    const harness = makeHarness({
      workspace: { artifacts: { a: PDF_ONE } },
      execHandler: async () => ({
        code: 1,
        stdout: "",
        stderr: "Syntax Error: wrong password for /secret/report.pdf",
        timedOut: false,
      }),
    })

    const error = await expectHomeError(
      tool.run(harness.ctx, {
        targetId: "local-docs",
        operation: "extract_text",
        artifactIds: ["a"],
      }),
      "unavailable",
      /could not process the input \(exit 1\)/
    )
    expect(error.message).not.toContain("Syntax Error")
    expect(error.message).not.toContain("/secret/report.pdf")
    expect(harness.publishCalls).toHaveLength(0)
  })

  it("maps a subprocess timeout to a timeout error and publishes nothing", async () => {
    const harness = makeHarness({
      workspace: { artifacts: { a: PDF_ONE } },
      execHandler: async () => ({
        code: 124,
        stdout: "",
        stderr: "",
        timedOut: true,
      }),
    })

    await expectHomeError(
      tool.run(harness.ctx, {
        targetId: "local-docs",
        operation: "extract_text",
        artifactIds: ["a"],
      }),
      "timeout",
      /timed out/
    )
    expect(harness.publishCalls).toHaveLength(0)
  })

  it("stops at the whole-call deadline after exec instead of publishing", async () => {
    let clock = NOW
    const harness = makeHarness({
      workspace: { artifacts: { a: PDF_ONE } },
      now: () => clock,
      execHandler: async (call) => {
        const result = await defaultExecHandler(call)
        clock = NOW + DOCUMENT_PROCESS_DEADLINE_MS + 1
        return result
      },
    })

    await expectHomeError(
      tool.run(harness.ctx, {
        targetId: "local-docs",
        operation: "extract_text",
        artifactIds: ["a"],
      }),
      "timeout",
      /deadline/
    )
    expect(harness.publishCalls).toHaveLength(0)
    const stagedDir = path.dirname(
      (harness.execCalls[0] as ExecCall).args[0] as string
    )
    expect(existsSync(stagedDir)).toBe(false)
  })
})

describe("local_document_process output validation", () => {
  it("rejects a merged output that is not a PDF", async () => {
    const harness = makeHarness({
      workspace: { artifacts: { a: PDF_ONE, b: PDF_TWO } },
      execHandler: async (call) => {
        const output = call.args[call.args.length - 1] as string
        await writeFile(output, "not a pdf at all", "utf8")
        return ok()
      },
    })

    await expectHomeError(
      tool.run(harness.ctx, {
        targetId: "local-docs",
        operation: "merge_pdfs",
        artifactIds: ["a", "b"],
      }),
      "unavailable",
      /did not produce a PDF/
    )
    expect(harness.publishCalls).toHaveLength(0)
  })

  it("rejects a missing output file", async () => {
    const harness = makeHarness({
      workspace: { artifacts: { a: PDF_ONE, b: PDF_TWO } },
      execHandler: async () => ok(),
    })

    await expectHomeError(
      tool.run(harness.ctx, {
        targetId: "local-docs",
        operation: "merge_pdfs",
        artifactIds: ["a", "b"],
      }),
      "unavailable",
      /produced no PDF output/
    )
    expect(harness.publishCalls).toHaveLength(0)
  })

  it("rejects a PDF output over the 16 MiB per-artifact cap by size before publishing", async () => {
    const harness = makeHarness({
      workspace: { artifacts: { a: PDF_ONE, b: PDF_TWO } },
      execHandler: async (call) => {
        const output = call.args[call.args.length - 1] as string
        await writeFile(output, "%PDF-1.7\n", "utf8")
        // Sparse oversize: proves the size cap is decided from stat,
        // without the tool reading the whole file back first.
        await truncate(output, MAX_OUTPUT_ARTIFACT_BYTES + 1)
        return ok()
      },
    })

    await expectHomeError(
      tool.run(harness.ctx, {
        targetId: "local-docs",
        operation: "merge_pdfs",
        artifactIds: ["a", "b"],
      }),
      "too_large",
      /exceeds the .* limit/
    )
    expect(harness.publishCalls).toHaveLength(0)
  })

  it("rejects extracted text over the 16 MiB per-artifact cap instead of publishing it truncated", async () => {
    const harness = makeHarness({
      workspace: { artifacts: { a: PDF_ONE } },
      execHandler: async (call) => {
        const output = call.args[1] as string
        await writeFile(output, "text", "utf8")
        // Sparse oversize past the shared per-artifact cap: the tool
        // rejects from the stat size, before reading or publishing.
        await truncate(output, MAX_OUTPUT_ARTIFACT_BYTES + 1)
        return ok()
      },
    })

    await expectHomeError(
      tool.run(harness.ctx, {
        targetId: "local-docs",
        operation: "extract_text",
        artifactIds: ["a"],
      }),
      "too_large",
      /exceeds the .* limit/
    )
    expect(harness.publishCalls).toHaveLength(0)
  })

  it("rejects extracted text that is not valid UTF-8", async () => {
    const harness = makeHarness({
      workspace: { artifacts: { a: PDF_ONE } },
      execHandler: async (call) => {
        await writeFile(call.args[1] as string, Buffer.from([0xff, 0xfe, 0xfd]))
        return ok()
      },
    })

    await expectHomeError(
      tool.run(harness.ctx, {
        targetId: "local-docs",
        operation: "extract_text",
        artifactIds: ["a"],
      }),
      "unavailable",
      /not valid UTF-8/
    )
    expect(harness.publishCalls).toHaveLength(0)
  })

  it("reports publish failures without leaking workspace errors", async () => {
    const harness = makeHarness({
      workspace: {
        artifacts: { a: PDF_ONE },
        publishError: new Error("disk full at /secret/workspace/path"),
      },
    })

    const error = await expectHomeError(
      tool.run(harness.ctx, {
        targetId: "local-docs",
        operation: "extract_text",
        artifactIds: ["a"],
      }),
      "unavailable",
      /could not be published/
    )
    expect(error.message).not.toContain("/secret/workspace")
  })
})
