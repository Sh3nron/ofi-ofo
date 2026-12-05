import { crc32, deflateRawSync, gzipSync } from "node:zlib"
import { describe, expect, it, vi } from "vitest"
import type { ToolContext } from "../types.ts"
import { tool } from "./local-archive-inspect.ts"

type ZipFixture = {
  path: string
  data?: Buffer
  packed?: Buffer
  size?: number
  method?: number
  flags?: number
  attrs?: number
  extra?: Buffer
  localName?: string
  descriptor?: "signed" | "unsigned"
}

function zip(...members: ZipFixture[]): Buffer {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const member of members) {
    const name = Buffer.from(member.path)
    const localName = Buffer.from(member.localName ?? member.path)
    const data = member.data ?? Buffer.alloc(0)
    const extra = member.extra ?? Buffer.alloc(0)
    const method = member.method ?? 0
    const flags = (member.flags ?? 0x0800) | (member.descriptor ? 8 : 0)
    const packed = member.packed ?? (method === 8 ? deflateRawSync(data) : data)
    const crc = crc32(data)
    const size = member.size ?? data.length
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(localName.length, 26)
    local.writeUInt16LE(extra.length, 28)
    const metadata = Buffer.alloc(12)
    metadata.writeUInt32LE(crc)
    metadata.writeUInt32LE(packed.length, 4)
    metadata.writeUInt32LE(size, 8)
    if (!member.descriptor) metadata.copy(local, 14)
    const record = [local, localName, extra, packed]
    if (member.descriptor === "signed") record.push(Buffer.from("504b0708", "hex"))
    if (member.descriptor) record.push(metadata)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50)
    entry.writeUInt16LE(0x0314, 4)
    entry.writeUInt16LE(20, 6)
    entry.writeUInt16LE(flags, 8)
    entry.writeUInt16LE(method, 10)
    metadata.copy(entry, 16)
    entry.writeUInt16LE(name.length, 28)
    entry.writeUInt16LE(extra.length, 30)
    entry.writeUInt32LE(member.attrs ?? 0, 38)
    entry.writeUInt32LE(offset, 42)
    locals.push(...record)
    central.push(entry, name, extra)
    offset += record.reduce((sum, bytes) => sum + bytes.length, 0)
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(members.length, 8)
  end.writeUInt16LE(members.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

function tar(...members: Array<{ path: string; data?: string; type?: string; prefix?: string }>): Buffer {
  const records = members.flatMap(({ path, data = "", type = "0", prefix = "" }) => {
    const header = Buffer.alloc(512)
    const payload = Buffer.from(data)
    header.write(path)
    header.write("0000644\0", 100)
    header.write(payload.length.toString(8).padStart(11, "0"), 124)
    header.write("        ", 148)
    header.write(type, 156)
    header.write("ustar\0" + "00", 257)
    header.write(prefix, 345)
    const checksum = header.reduce((sum, value) => sum + value, 0)
    header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148)
    return [header, payload, Buffer.alloc((512 - (payload.length % 512)) % 512)]
  })
  return Buffer.concat([...records, Buffer.alloc(1024)])
}

const input = { targetId: "ws1", file: "art_123e4567-e89b-12d3-a456-426614174000" }

function setup(bytes: Buffer) {
  const open = vi.fn(async (_targetId: string, _file: string, cap: number) => ({
    name: "misleading-name.txt",
    bytes: bytes.subarray(0, cap),
  }))
  const publish = vi.fn(async (_targetId: string, name: string, content: Uint8Array) => ({
    artifactId: "art_123e4567-e89b-12d3-a456-426614174001",
    name,
    size: content.length,
  }))
  const exec = vi.fn()
  const ctx = {
    home: {
      targets: [{ id: "ws1", kind: "workspace" }, { id: "nas1", kind: "nas" }],
      workspace: { open, publish },
    },
    exec,
  } as unknown as ToolContext
  return { ctx, open, publish, exec }
}

describe("local_archive_inspect", () => {
  it("lists ZIP names, kinds and sizes via the scoped workspace without publishing", async () => {
    const { ctx, open, publish, exec } = setup(zip(
      { path: "docs/", attrs: 0x41ed0010 },
      { path: "docs/plan.txt", data: Buffer.from("abc") },
      { path: "docs/雪.txt", data: Buffer.from("hello"), method: 8, descriptor: "signed" },
      { path: "docs/empty", descriptor: "unsigned" },
    ))
    await expect(tool.run(ctx, input)).resolves.toEqual({
      targetId: "ws1",
      format: "zip",
      entries: [
        { path: "docs/", kind: "directory", size: 0 },
        { path: "docs/plan.txt", kind: "file", size: 3 },
        { path: "docs/雪.txt", kind: "file", size: 5 },
        { path: "docs/empty", kind: "file", size: 0 },
      ],
    })
    expect(open).toHaveBeenCalledExactlyOnceWith("ws1", input.file, 8 * 1024 * 1024 + 1)
    expect(publish).not.toHaveBeenCalled()
    expect(exec).not.toHaveBeenCalled()
  })

  it("copies only the exact selected ZIP member bytes to a new scoped artifact", async () => {
    const data = Buffer.from([0x00, 0xff, 0x80])
    const { ctx, open, publish } = setup(zip(
      { path: "docs/Plan", data: Buffer.from("other") },
      { path: "docs/plan", data, method: 8, descriptor: "unsigned" },
    ))
    const file = "approved/records.zip"
    await expect(tool.run(ctx, { ...input, file, member: "docs/plan" })).resolves.toMatchObject({
      format: "zip",
      member: "docs/plan",
      artifact: { name: "archive-member.bin", size: 3 },
    })
    expect(open).toHaveBeenCalledExactlyOnceWith("ws1", file, 8 * 1024 * 1024 + 1)
    expect(publish).toHaveBeenCalledExactlyOnceWith("ws1", "archive-member.bin", data)
  })

  it("lists ustar paths including a prefix, and copies an empty regular member", async () => {
    const { ctx, publish } = setup(tar(
      { path: "docs/", type: "5" },
      { path: "a.txt", prefix: "docs", data: "hello" },
      { path: "empty" },
    ))
    await expect(tool.run(ctx, { ...input, member: "empty" })).resolves.toMatchObject({
      format: "tar",
      entries: [
        { path: "docs/", kind: "directory", size: 0 },
        { path: "docs/a.txt", kind: "file", size: 5 },
        { path: "empty", kind: "file", size: 0 },
      ],
      member: "empty",
      artifact: { size: 0 },
    })
    expect(publish).toHaveBeenCalledExactlyOnceWith("ws1", "archive-member.bin", Buffer.alloc(0))
  })

  it.each([zip(), tar()])("lists an empty archive", async (bytes) => {
    const { ctx, publish } = setup(bytes)
    await expect(tool.run(ctx, input)).resolves.toMatchObject({ entries: [] })
    expect(publish).not.toHaveBeenCalled()
  })

  it.each(["Docs/plan", "docs/*", "docs", "docs/"])("rejects a non-exact or directory selection %s", async (member) => {
    const { ctx, publish } = setup(zip({ path: "docs/" }, { path: "docs/plan" }))
    await expect(tool.run(ctx, { ...input, member })).rejects.toMatchObject({ code: "invalid" })
    expect(publish).not.toHaveBeenCalled()
  })

  it.each([
    ["traversal", zip({ path: "../outside" }), "invalid"],
    ["absolute path", tar({ path: "/outside" }), "invalid"],
    ["drive path", zip({ path: "C:/outside" }), "invalid"],
    ["backslash", zip({ path: "dir\\outside" }), "invalid"],
    ["NUL name", zip({ path: "a\0b" }), "invalid"],
    ["ZIP symlink", zip({ path: "link", attrs: 0xa1ff0000, data: Buffer.from("elsewhere") }), "unsupported"],
    ["ZIP reparse point", zip({ path: "link", attrs: 0x0400 }), "unsupported"],
    ["TAR symlink", tar({ path: "link", type: "2" }), "unsupported"],
    ["TAR hard link", tar({ path: "link", type: "1" }), "unsupported"],
    ["TAR FIFO", tar({ path: "pipe", type: "6" }), "unsupported"],
    ["TAR pax extension", tar({ path: "pax", type: "x" }), "unsupported"],
    ["duplicate file", zip({ path: "dup" }, { path: "dup" }), "invalid"],
    ["file as directory", tar({ path: "a" }, { path: "a/b" }), "invalid"],
    ["mismatched local name", zip({ path: "honest", localName: "../bad" }), "invalid"],
    ["unknown ZIP extension", zip({ path: "file", extra: Buffer.from("6e750000", "hex") }), "unsupported"],
    ["malformed ZIP extension", zip({ path: "file", extra: Buffer.from("55540400", "hex") }), "invalid"],
    ["encrypted ZIP", zip({ path: "file", flags: 1 }), "unsupported"],
    ["unknown ZIP compression", zip({ path: "file", method: 12 }), "unsupported"],
    ["trailing ZIP data", Buffer.concat([zip({ path: "ok" }), Buffer.from("junk")]), "invalid"],
    ["truncated TAR", tar({ path: "ok" }).subarray(0, 1024), "invalid"],
    ["gzip", gzipSync(tar({ path: "ok" })), "unsupported"],
    ["unknown format", Buffer.from("not an archive"), "unsupported"],
  ] as const)("rejects %s", async (_label, bytes, code) => {
    const { ctx, publish } = setup(bytes)
    await expect(tool.run(ctx, input)).rejects.toMatchObject({ code })
    expect(publish).not.toHaveBeenCalled()
  })

  it("validates all payloads before publishing the selected member", async () => {
    const bytes = zip({ path: "selected" }, { path: "other", data: Buffer.from("original") })
    bytes[30 + "selected".length + 30 + "other".length] ^= 0xff
    const { ctx, publish } = setup(bytes)
    await expect(tool.run(ctx, { ...input, member: "selected" })).rejects.toMatchObject({ code: "invalid" })
    expect(publish).not.toHaveBeenCalled()
  })

  it.each([
    ["large input", Buffer.concat([Buffer.alloc(8 * 1024 * 1024), Buffer.from("x")]), "too_large"],
    ["member count", tar(...Array.from({ length: 129 }, (_, i) => ({ path: `member-${i}` }))), "too_large"],
    ["compression ratio", zip({ path: "bomb", method: 8, data: Buffer.alloc(1024 * 1024) }), "too_large"],
    ["expanded member", zip({ path: "large", method: 8, packed: Buffer.alloc(100_000), size: 17 * 1024 * 1024 }), "too_large"],
    ["expanded total", zip(...[1, 2, 3].map((i) => ({
      path: `member-${i}`, method: 8, packed: Buffer.alloc(70_000), size: 12 * 1024 * 1024,
    }))), "too_large"],
    ["Deflate output exceeds declared size", zip({ path: "bomb", method: 8, data: Buffer.alloc(1024 * 1024), size: 16 }), "invalid"],
    ["trailing data inside Deflate member", zip({
      path: "bomb",
      method: 8,
      data: Buffer.from("data"),
      packed: Buffer.concat([deflateRawSync(Buffer.from("data")), Buffer.from("junk")]),
    }), "invalid"],
  ] as const)("enforces the bounds for %s", async (_label, bytes, code) => {
    const { ctx, publish } = setup(bytes)
    await expect(tool.run(ctx, { ...input, member: "bomb" })).rejects.toMatchObject({ code })
    expect(publish).not.toHaveBeenCalled()
  })

  it.each([
    { command: "tar" },
    { flags: ["-x"] },
    { outputPath: "new-file" },
    { file: "../outside.zip" },
    { file: " /tmp/outside.zip" },
    { member: null },
    { targetId: "nas1" },
    { targetId: "ungranted-workspace" },
  ])("rejects invalid or out-of-scope input before opening the workspace: %o", async (overrides) => {
    const { ctx, open, publish, exec } = setup(zip())
    await expect(tool.run(ctx, { ...input, ...overrides })).rejects.toMatchObject({
      code: "targetId" in overrides ? "unavailable" : "invalid",
    })
    expect(open).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
    expect(exec).not.toHaveBeenCalled()
  })
})
