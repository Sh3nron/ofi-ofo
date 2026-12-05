import * as fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GATEWAY_MAX_RESULT_BYTES } from "../protocol.ts"
import type { ToolContext } from "../types.ts"
import type { HomeTarget } from "./contract.ts"
import { tool } from "./local-verify-copy.ts"

vi.mock(import("node:fs/promises"), async (importOriginal) => {
  const original = await importOriginal()
  return { ...original, open: vi.fn(original.open) }
})

const args = { targetId: "backup", sourceFolder: "source", copyFolder: "copy" }

function context(targets: HomeTarget[]): ToolContext {
  return {
    devices: { adbDevices: () => [], adbDevice: () => null, homeAssistant: () => null, status: () => [] },
    home: {
      targets,
      ha: {
        state: async () => { throw new Error("unexpected Home Assistant call") },
        service: async () => { throw new Error("unexpected Home Assistant call") },
        snapshot: async () => { throw new Error("unexpected Home Assistant call") },
      },
      captureAndroid: async () => { throw new Error("unexpected Android call") },
      events: () => { throw new Error("unexpected event read") },
    },
    exec: async () => { throw new Error("unexpected command") },
    fetch: async () => { throw new Error("unexpected network request") },
    now: Date.now,
  }
}

describe.skipIf(process.platform !== "linux")("local_verify_copy", () => {
  let temp: string
  let root: string
  let target: Extract<HomeTarget, { kind: "workspace" }>

  const run = (overrides: Record<string, unknown> = {}) =>
    tool.run(context([target]), { ...args, ...overrides })

  beforeEach(async () => {
    temp = await fs.mkdtemp(path.join(os.tmpdir(), "ofi-verify-"))
    root = path.join(temp, "workspace")
    target = { id: args.targetId, kind: "workspace", name: "Backup", room: "Office", root }
    await fs.mkdir(path.join(root, "source"), { recursive: true })
    await fs.mkdir(path.join(root, "copy"))
  })

  afterEach(async () => {
    vi.mocked(fs.open).mockReset()
    vi.useRealTimers()
    await fs.rm(temp, { recursive: true, force: true })
  })

  it("hashes same-size files and distinguishes old content, missing, extra, and type changes", async () => {
    for (const folder of ["source", "copy"]) {
      await fs.mkdir(path.join(root, folder, "nested"))
      await fs.writeFile(path.join(root, folder, "nested/same"), "private-content")
    }
    await fs.writeFile(path.join(root, "source/stale"), "new")
    await fs.writeFile(path.join(root, "copy/stale"), "old")
    await fs.utimes(path.join(root, "copy/stale"), 1, 1)
    await fs.utimes(path.join(root, "copy/nested/same"), 1, 1)
    await fs.writeFile(path.join(root, "source/changed"), "new")
    await fs.writeFile(path.join(root, "copy/changed"), "substantially different")
    await fs.utimes(path.join(root, "source/changed"), 1, 1)
    await fs.writeFile(path.join(root, "source/missing"), "")
    await fs.writeFile(path.join(root, "copy/extra"), "")
    await fs.mkdir(path.join(root, "source/type"))
    await fs.writeFile(path.join(root, "copy/type"), "")

    const result = await run()
    expect(result).toMatchObject({
      status: "different",
      complete: true,
      limits: [],
      entries: [
        { path: "changed", status: "changed", olderCopy: false },
        { path: "extra", status: "extra", source: { status: "missing" } },
        { path: "missing", status: "missing", copy: { status: "missing" } },
        { path: "nested/same", status: "match" },
        { path: "stale", status: "changed", olderCopy: true },
        { path: "type", status: "changed" },
      ],
    })
    expect(JSON.stringify(result)).not.toContain(temp)
    expect(JSON.stringify(result)).not.toContain("private-content")
    expect(await fs.readFile(path.join(root, "copy/stale"), "utf8")).toBe("old")
  })

  it("accepts matching empty directories and zero-byte files", async () => {
    for (const folder of ["source", "copy"]) {
      await fs.mkdir(path.join(root, folder, "empty-dir"))
      await fs.writeFile(path.join(root, folder, "empty-file"), "")
    }
    await expect(run()).resolves.toMatchObject({
      status: "match", complete: true, bytesRead: 0,
      entries: [{ path: "empty-file", status: "match" }],
    })
  })

  it.each(["/etc", "../outside", "source/../copy", "source//nested", "source/./nested", ".", "C:/outside", "\\\\server\\share", "source\0"])(
    "rejects unsafe folder argument %s", async (value) => {
      await expect(run({ sourceFolder: value })).rejects.toThrow("strict relative folder path")
    }
  )

  it("rejects root overrides, other target kinds, ungranted targets, and rootless workspaces", async () => {
    await expect(run({ root: temp })).rejects.toThrow("only targetId, sourceFolder and copyFolder")
    await expect(run({ targetId: "ungranted" })).rejects.toMatchObject({ code: "unavailable" })
    await expect(tool.run(context([{ ...target, kind: "nas", root }]), args))
      .rejects.toMatchObject({ code: "unavailable" })
    await expect(tool.run(context([{ ...target, root: undefined }]), args))
      .rejects.toMatchObject({ code: "unavailable" })
  })

  it("distinguishes an absent folder from a path that cannot be read as a folder", async () => {
    await fs.writeFile(path.join(root, "not-a-folder"), "private-content")
    await expect(run({ copyFolder: "absent" })).resolves.toMatchObject({
      status: "different", complete: true,
      entries: [{ path: ".", status: "missing", copy: { status: "missing", reason: "absent" } }],
    })
    await expect(run({ copyFolder: "not-a-folder" })).resolves.toMatchObject({
      status: "incomplete", complete: false,
      entries: [{ path: ".", status: "unreadable", copy: { status: "unreadable", reason: "not_directory" } }],
    })
  })

  it("never follows folder components, browsed file links or browsed directory links", async () => {
    const outside = path.join(temp, "outside")
    await fs.mkdir(outside)
    await fs.writeFile(path.join(outside, "secret"), "private-content")
    await fs.symlink(outside, path.join(root, "link"))
    await fs.symlink(outside, path.join(root, "source/folder"))
    await fs.symlink(path.join(outside, "secret"), path.join(root, "source/file"))
    await fs.symlink(path.join(root, "source"), path.join(root, "copy/internal"))
    for (const sourceFolder of ["link", "link/missing"]) {
      await expect(run({ sourceFolder })).resolves.toMatchObject({
        status: "incomplete", complete: false,
        entries: [{ path: ".", status: "unverified", source: { reason: "unsupported_entry" } }],
      })
    }
    const result = await run()
    expect(result).toMatchObject({
      status: "incomplete", bytesRead: 0, entries: [
        { path: "file", status: "unverified", source: { reason: "unsupported_entry" } },
        { path: "folder", status: "unverified", source: { reason: "unsupported_entry" } },
        { path: "internal", status: "unverified", copy: { reason: "unsupported_entry" } },
      ],
    })
    expect(JSON.stringify(result)).not.toContain(temp)
    expect(JSON.stringify(result)).not.toContain("secret")
  })

  it("refuses a configured root with a symlink ancestor", async () => {
    const alias = path.join(temp, "alias")
    await fs.symlink(temp, alias)
    target.root = path.join(alias, "workspace")
    await expect(run()).rejects.toMatchObject({
      code: "unavailable", message: "That mounted workspace is not available.",
    })
  })

  it("does not open a replacement symlink for file I/O after listing", async () => {
    const outside = path.join(temp, "secret")
    const file = path.join(root, "source/file")
    await fs.writeFile(outside, "private-content")
    await fs.writeFile(file, "bytes")
    await fs.writeFile(path.join(root, "copy/file"), "bytes")
    const { open } = await vi.importActual<typeof fs>("node:fs/promises")
    let swapped = false
    vi.mocked(fs.open).mockImplementation(async (name, flags, mode) => {
      if (!swapped && typeof name === "string" && name.endsWith("/file")) {
        swapped = true
        await fs.unlink(file)
        await fs.symlink(outside, file)
      }
      return open(name, flags, mode)
    })
    await expect(run()).resolves.toMatchObject({ status: "incomplete", bytesRead: 0 })
    expect(swapped).toBe(true)
  })

  it("bounds combined bytes without calling a prefix match a full match", async () => {
    for (const folder of ["source", "copy"]) {
      const file = path.join(root, folder, "sparse")
      await fs.writeFile(file, "")
      await fs.truncate(file, 9 * 1024 * 1024)
    }
    await expect(run()).resolves.toMatchObject({
      status: "incomplete", complete: false, bytesRead: 0, limits: ["byte_limit"],
      entries: [{ path: "sparse", status: "unverified", reason: "byte_limit" }],
    })
  })

  it("bounds incremental directory scanning and serialized output", async () => {
    await Promise.all(Array.from({ length: 170 }, (_, index) =>
      fs.writeFile(path.join(root, "source", `${'"'.repeat(240)}${index}`), "")
    ))
    const result = await run()
    expect(result).toMatchObject({
      status: "incomplete", complete: false, entriesScanned: 160, limits: ["entry_limit"],
    })
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(GATEWAY_MAX_RESULT_BYTES)
  })

  it("returns a deadline error even if a filesystem call has not returned", async () => {
    vi.useFakeTimers()
    const calls: unknown[] = []
    let resume!: () => void
    const blocked = new Promise<void>((resolve) => { resume = resolve })
    vi.mocked(fs.open).mockImplementation(async (name) => {
      calls.push(name)
      await blocked
      throw new Error("filesystem call finally returned")
    })
    const pending = run()
    const failure = expect(pending).rejects.toMatchObject({ code: "timeout" })
    try {
      await vi.advanceTimersByTimeAsync(8_000)
      await failure
      expect(calls).toEqual(["/"])
    } finally {
      resume()
    }
  })
})
