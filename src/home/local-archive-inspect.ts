import { crc32, inflateRaw } from "node:zlib"
import type { ToolContext, ToolDefinition } from "../types.ts"
import { schema, stringProperty } from "../tools/validate.ts"
import { HomeToolError, requireHome, requireTarget } from "./contract.ts"
import { WORKSPACE_MAX_ARTIFACT_BYTES } from "./workspace.ts"

const MAX_INPUT_BYTES = 8 * 1024 * 1024
const MAX_TOTAL_BYTES = 32 * 1024 * 1024
const MAX_ENTRIES = 128
const MAX_PATH_BYTES = 512
const MAX_RATIO = 200
const ZIP_END = 0x06054b50
const ZIP_CENTRAL = 0x02014b50
const ZIP_LOCAL = 0x04034b50
const ZIP_DESCRIPTOR = 0x08074b50
const TAR_BLOCK = 512
const TAR_POSIX = Buffer.from("ustar\0" + "00")
const TAR_GNU = Buffer.from("ustar  \0")
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

type Entry = { path: string; kind: "file" | "directory"; size: number }
type ArchiveEntry = Entry & { payload: Buffer; zip?: { method: number; crc: number } }

function malformed(): never {
  throw new HomeToolError("invalid", "Archive is malformed or truncated.")
}

function unsupported(message: string): never {
  throw new HomeToolError("unsupported", message)
}

function tooLarge(message: string): never {
  throw new HomeToolError("too_large", message)
}

function decodeName(bytes: Buffer): string {
  try {
    return utf8.decode(bytes)
  } catch {
    return malformed()
  }
}

function safePath(name: string): boolean {
  return Buffer.byteLength(name) <= MAX_PATH_BYTES &&
    !/[:\\\p{Cc}\p{Bidi_Control}]/u.test(name) &&
    name.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
}

function validateEntries(entries: ArchiveEntry[]): void {
  const kinds = new Map<string, Entry["kind"]>()
  let total = 0
  for (const entry of entries) {
    const name = entry.kind === "directory" ? entry.path.replace(/\/$/, "") : entry.path
    if (!safePath(name) || kinds.has(name)) {
      throw new HomeToolError("invalid", "Archive contains an unsafe or duplicate member path.")
    }
    kinds.set(name, entry.kind)
    total += entry.size
    if (entry.size > WORKSPACE_MAX_ARTIFACT_BYTES || total > MAX_TOTAL_BYTES) {
      tooLarge("Archive exceeds the expanded member or total byte limit.")
    }
  }
  for (const name of kinds.keys()) {
    for (let slash = name.indexOf("/"); slash !== -1; slash = name.indexOf("/", slash + 1)) {
      if (kinds.get(name.slice(0, slash)) === "file") {
        throw new HomeToolError("invalid", "An archive member path has a regular file as its parent.")
      }
    }
  }
}

function zipEnd(bytes: Buffer): number {
  // The EOCD is 22 bytes plus at most 65535 bytes of archive comment.
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 22 - 0xffff); offset--) {
    if (bytes.readUInt32LE(offset) === ZIP_END &&
        offset + 22 + bytes.readUInt16LE(offset + 20) === bytes.length) return offset
  }
  return malformed()
}

function validateZipExtra(extra: Buffer): void {
  const seen = new Set<number>()
  for (let offset = 0; offset < extra.length;) {
    if (offset + 4 > extra.length) malformed()
    const tag = extra.readUInt16LE(offset)
    const length = extra.readUInt16LE(offset + 2)
    offset += 4 + length
    if (offset > extra.length || seen.has(tag)) malformed()
    seen.add(tag)
    // Timestamp and UID/GID metadata do not affect the name, type or payload.
    if (tag !== 0x5455 && tag !== 0x7875 && tag !== 0x000a) {
      unsupported("ZIP uses unsupported extra metadata.")
    }
  }
}

function readZip(bytes: Buffer): ArchiveEntry[] {
  const end = zipEnd(bytes)
  const count = bytes.readUInt16LE(end + 10)
  const centralSize = bytes.readUInt32LE(end + 12)
  const centralStart = bytes.readUInt32LE(end + 16)
  if (bytes.readUInt32LE(end + 4) || bytes.readUInt16LE(end + 8) !== count ||
      count === 0xffff || centralSize === 0xffffffff || centralStart === 0xffffffff) {
    unsupported("Multi-disk and ZIP64 archives are not supported.")
  }
  if (count > MAX_ENTRIES) tooLarge("Archive has too many members.")
  if (centralStart + centralSize !== end) malformed()

  const records: Array<{ start: number; end: number }> = []
  const entries: ArchiveEntry[] = []
  let central = centralStart
  for (let index = 0; index < count; index++) {
    if (central + 46 > end || bytes.readUInt32LE(central) !== ZIP_CENTRAL) malformed()
    const version = bytes.readUInt16LE(central + 6)
    const flags = bytes.readUInt16LE(central + 8)
    const method = bytes.readUInt16LE(central + 10)
    const crc = bytes.readUInt32LE(central + 16)
    const packed = bytes.readUInt32LE(central + 20)
    const size = bytes.readUInt32LE(central + 24)
    const nameLength = bytes.readUInt16LE(central + 28)
    const extraLength = bytes.readUInt16LE(central + 30)
    const commentLength = bytes.readUInt16LE(central + 32)
    const attrs = bytes.readUInt32LE(central + 38)
    const local = bytes.readUInt32LE(central + 42)
    if (version > 20 || (flags & ~(method === 8 ? 0x080e : 0x0808)) ||
        (method !== 0 && method !== 8) || bytes.readUInt16LE(central + 34) ||
        packed === 0xffffffff || size === 0xffffffff || local === 0xffffffff) {
      unsupported("ZIP must be single-disk, unencrypted, and use Store or Deflate without ZIP64.")
    }
    const nameEnd = central + 46 + nameLength
    const next = nameEnd + extraLength + commentLength
    if (next > end) malformed()
    // Allow one additional byte for a directory's trailing slash.
    if (nameLength > MAX_PATH_BYTES + 1) tooLarge("Archive member path is too long.")
    const nameBytes = bytes.subarray(central + 46, nameEnd)
    if (!(flags & 0x0800) && nameBytes.some((byte) => byte >= 0x80)) {
      unsupported("ZIP member names must be ASCII or marked UTF-8.")
    }
    const path = decodeName(nameBytes)
    validateZipExtra(bytes.subarray(nameEnd, nameEnd + extraLength))
    central = next

    const kind = path.endsWith("/") ? "directory" : "file"
    const modeType = (attrs >>> 16) & 0xf000
    // The high word holds Unix mode; the low word can indicate a DOS volume
    // label or a Windows reparse point, neither of which is a plain member.
    if ((modeType && modeType !== 0x8000 && modeType !== 0x4000) || (attrs & 0x0408)) {
      unsupported("ZIP contains a link or special member.")
    }
    if ((kind === "directory" && (size || modeType === 0x8000)) ||
        (kind === "file" && (modeType === 0x4000 || (attrs & 0x10)))) malformed()
    if (method === 0 && packed !== size) malformed()
    if (method === 8 && size > packed * MAX_RATIO) {
      tooLarge("ZIP member exceeds the allowed compression ratio.")
    }

    if (local + 30 > centralStart || bytes.readUInt32LE(local) !== ZIP_LOCAL ||
        bytes.readUInt16LE(local + 4) !== version || bytes.readUInt16LE(local + 6) !== flags ||
        bytes.readUInt16LE(local + 8) !== method || bytes.readUInt16LE(local + 26) !== nameLength) {
      malformed()
    }
    const localNameEnd = local + 30 + nameLength
    const dataStart = localNameEnd + bytes.readUInt16LE(local + 28)
    const dataEnd = dataStart + packed
    if (dataEnd > centralStart || !bytes.subarray(local + 30, localNameEnd).equals(nameBytes)) malformed()
    validateZipExtra(bytes.subarray(localNameEnd, dataStart))
    const localValues = [bytes.readUInt32LE(local + 14), bytes.readUInt32LE(local + 18), bytes.readUInt32LE(local + 22)]
    const expected = [crc, packed, size]
    const usesDescriptor = Boolean(flags & 8)
    if (localValues.some((value, i) => value !== expected[i] && !(usesDescriptor && value === 0))) malformed()

    let recordEnd = dataEnd
    if (usesDescriptor) {
      const matches = (offset: number) => offset + 12 <= centralStart &&
        expected.every((value, i) => bytes.readUInt32LE(offset + i * 4) === value)
      if (dataEnd + 16 <= centralStart && bytes.readUInt32LE(dataEnd) === ZIP_DESCRIPTOR && matches(dataEnd + 4)) {
        recordEnd += 16
      } else if (matches(dataEnd)) {
        recordEnd += 12
      } else {
        malformed()
      }
    }
    records.push({ start: local, end: recordEnd })
    entries.push({ path, kind, size, payload: bytes.subarray(dataStart, dataEnd), zip: { method, crc } })
  }

  // Require a single contiguous set of local records. Reject overlapping
  // members or hidden local records omitted from the central directory.
  let nextLocal = 0
  for (const record of records.sort((a, b) => a.start - b.start)) {
    if (record.start !== nextLocal) malformed()
    nextLocal = record.end
  }
  if (nextLocal !== centralStart || central !== end) malformed()
  return entries
}

function allZero(bytes: Buffer): boolean {
  return !bytes.some((byte) => byte !== 0)
}

function tarOctal(bytes: Buffer): number {
  const field = bytes.toString("latin1")
  if (!/^ *[0-7]+[ \0]*$/.test(field)) malformed()
  return Number.parseInt(field, 8)
}

function tarName(bytes: Buffer): string {
  const nul = bytes.indexOf(0)
  if (nul === -1) return decodeName(bytes)
  if (!allZero(bytes.subarray(nul))) malformed()
  return decodeName(bytes.subarray(0, nul))
}

function readTar(bytes: Buffer): ArchiveEntry[] {
  if (bytes.length % TAR_BLOCK !== 0) malformed()
  const entries: ArchiveEntry[] = []
  for (let offset = 0; offset + TAR_BLOCK <= bytes.length;) {
    const header = bytes.subarray(offset, offset + TAR_BLOCK)
    if (allZero(header)) {
      if (bytes.length - offset < 2 * TAR_BLOCK || !allZero(bytes.subarray(offset))) malformed()
      return entries
    }
    if (entries.length === MAX_ENTRIES) tooLarge("Archive has too many members.")

    const magic = header.subarray(257, 265)
    const posix = magic.equals(TAR_POSIX)
    if (!posix && !magic.equals(TAR_GNU)) unsupported("Only ustar and basic GNU TAR headers are supported.")
    let checksum = 0
    for (const [i, byte] of header.entries()) checksum += i >= 148 && i < 156 ? 32 : byte
    if (checksum !== tarOctal(header.subarray(148, 156))) malformed()
    const type = header[156]
    if ((type !== 0 && type !== 0x30 && type !== 0x35) || !allZero(header.subarray(157, 257))) {
      unsupported("TAR contains a link, special member or extended header.")
    }
    if (!allZero(header.subarray(posix ? 500 : 345))) {
      unsupported("TAR contains unsupported header extensions.")
    }
    const size = tarOctal(header.subarray(124, 136))
    const kind = type === 0x35 ? "directory" : "file"
    if (kind === "directory" && size !== 0) malformed()
    const name = tarName(header.subarray(0, 100))
    const prefix = posix ? tarName(header.subarray(345, 500)) : ""
    const start = offset + TAR_BLOCK
    const end = start + size
    offset = start + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK
    if (offset > bytes.length || !allZero(bytes.subarray(end, offset))) malformed()
    entries.push({ path: prefix ? `${prefix}/${name}` : name, kind, size, payload: bytes.subarray(start, end) })
  }
  return malformed()
}

async function checkedPayload(entry: ArchiveEntry): Promise<Buffer> {
  if (!entry.zip) return entry.payload
  let data = entry.payload
  if (entry.zip.method === 8) {
    // The advertised size is already bounded. Cap actual output separately
    // and check zlib consumed exactly the compressed bytes in this record.
    data = await new Promise<Buffer>((resolve, reject) => {
      inflateRaw(data, { maxOutputLength: Math.max(1, entry.size), info: true }, (error, output) => {
        const result = output as unknown as { buffer: Buffer; engine: { bytesWritten: number } }
        if (error || result.engine.bytesWritten !== entry.payload.length) {
          reject(new HomeToolError("invalid", "ZIP member has invalid Deflate data or exceeds its declared size."))
        } else {
          resolve(result.buffer)
        }
      })
    })
  }
  if (data.length !== entry.size || crc32(data) !== entry.zip.crc) malformed()
  return data
}

function parseInput(input: Record<string, unknown>): { targetId: string; file: string; member?: string } {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some((key) => key !== "targetId" && key !== "file" && key !== "member")) {
    throw new HomeToolError("invalid", "Specify only targetId, file and optional member.")
  }
  const { targetId, file, member } = input
  if (typeof targetId !== "string" || !targetId.trim() || targetId.length > 200) {
    throw new HomeToolError("invalid", "targetId must name a configured workspace target.")
  }
  if (typeof file !== "string" || !safePath(file.trim())) {
    throw new HomeToolError("invalid", "file must be a workspace artifact id or a safe relative path.")
  }
  if (member !== undefined && (typeof member !== "string" || !safePath(member))) {
    throw new HomeToolError("invalid", "member must be an exact, safe regular-file member path.")
  }
  return { targetId: targetId.trim(), file: file.trim(), member }
}

export const tool: ToolDefinition = {
  name: "local_archive_inspect",
  title: "Inspect a local archive",
  description:
    "List a scoped workspace ZIP (Store/Deflate) or uncompressed ustar/basic GNU TAR. " +
    "Optionally copy one regular-file member by its exact path into a new artifact in the same workspace. " +
    "At most 8 MiB input and 128 members. Unsafe paths, links, special members, and unsupported formats are rejected.",
  effect: "write",
  tags: ["workspace", "archives"],
  inputSchema: schema({
    targetId: stringProperty("Id of the configured workspace target.", { maxLength: 200 }),
    file: stringProperty("Approved workspace artifact id or relative path within the target.", { maxLength: MAX_PATH_BYTES }),
    member: stringProperty("Exact case-sensitive path of one regular file to copy. Omit to list only.", { maxLength: MAX_PATH_BYTES }),
  }, ["targetId", "file"]),
  async run(ctx: ToolContext, input: Record<string, unknown>) {
    const { targetId, file, member } = parseInput(input)
    const home = requireHome(ctx.home)
    const target = requireTarget(home, targetId, "workspace")
    const workspace = home.workspace
    if (!workspace || typeof workspace.open !== "function" ||
        (member !== undefined && typeof workspace.publish !== "function")) {
      throw new HomeToolError("unavailable", "Workspace access is not configured.")
    }

    // Workspace open can return a truncated prefix. Read one extra byte
    // so a valid archive at the cap cannot hide unchecked trailing data.
    const { bytes } = await workspace.open(target.id, file, MAX_INPUT_BYTES + 1)
    if (bytes.length > MAX_INPUT_BYTES) tooLarge("Archive exceeds the 8 MiB input limit.")
    const signature = bytes.length < 4 ? 0 : bytes.readUInt32LE(0)
    const firstBlock = bytes.subarray(0, TAR_BLOCK)
    const tarMagic = bytes.subarray(257, 262).equals(TAR_POSIX.subarray(0, 5))
    let format: "zip" | "tar"
    let entries: ArchiveEntry[]
    if (signature === ZIP_LOCAL || signature === ZIP_END) {
      format = "zip"
      entries = readZip(bytes)
    } else if (tarMagic || (firstBlock.length === TAR_BLOCK && allZero(firstBlock))) {
      format = "tar"
      entries = readTar(bytes)
    } else {
      return unsupported("Only ZIP and uncompressed TAR archives are supported.")
    }

    validateEntries(entries)
    let selected: Buffer | undefined
    for (const entry of entries) {
      const payload = await checkedPayload(entry)
      if (entry.path === member && entry.kind === "file") selected = payload
    }
    const result = {
      targetId: target.id,
      format,
      entries: entries.map(({ path, kind, size }) => ({ path, kind, size })),
    }
    if (member === undefined) return result
    if (!selected) throw new HomeToolError("invalid", "No regular file matches the exact member path.")
    const { artifactId, name, size } = await workspace.publish(target.id, "archive-member.bin", selected)
    return { ...result, member, artifact: { artifactId, name, size } }
  },
}
