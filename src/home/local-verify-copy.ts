import { createHash } from "node:crypto"
import { constants, type BigIntStats } from "node:fs"
import { open, opendir, readlink, type FileHandle } from "node:fs/promises"
import { posix } from "node:path"
import type { ToolDefinition } from "../types.ts"
import { ToolInputError, assertObject, schema, str, stringProperty } from "../tools/validate.ts"
import { HomeToolError, requireHome, requireTarget } from "./contract.ts"

const MAX_ENTRIES = 160
const MAX_BYTES = 16 * 1024 * 1024
const MAX_PATH_BYTES = 384
const MAX_DEPTH = 12
const DEADLINE_MS = 8_000
const MAX_ACTIVE = 4
const INPUT_KEYS = new Set(["targetId", "sourceFolder", "copyFolder"])

// Linux O_PATH is not exported by Node. Inspect the inode without opening a
// device, FIFO, socket, or symlink for I/O. Reopen only a pinned regular file
// for reads via its kernel-provided descriptor link.
const O_PATH = 0o10000000
const INSPECT_FLAGS = O_PATH | constants.O_NOFOLLOW
const READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK
const DELETED_SUFFIX = Buffer.from(" (deleted)")
let active = 0

type Status = "match" | "missing" | "extra" | "changed" | "unreadable" | "unverified"
type IssueStatus = "missing" | "unreadable" | "unverified"
type Reason = "absent" | "io_error" | "unsupported_entry" | "unstable" | "byte_limit" | "not_directory"
type Limit = "entry_limit" | "path_limit" | "byte_limit"
type Issue = { status: IssueStatus; reason: Reason }
type Entry = {
  path: string
  status: Status
  source?: Issue
  copy?: Issue
  reason?: Reason
  olderCopy?: boolean
}
type Opened = { handle: FileHandle; path: string; stats: BigIntStats }
type Lookup = { node: Opened } | { issue: Issue }
type Scan = {
  deadline: number
  expired: boolean
  scanned: number
  bytesRead: number
  buffer: Buffer
  limits: Set<Limit>
  entries: Entry[]
}

class EntryError extends Error {
  readonly status: IssueStatus
  readonly reason: Reason

  constructor(status: IssueStatus, reason: Reason) {
    super(reason)
    this.status = status
    this.reason = reason
  }
}

class DeadlineError extends Error {}

function checkTime(scan: Scan): void {
  if (scan.expired || performance.now() >= scan.deadline) throw new DeadlineError()
}

function issue(error: unknown): Issue {
  if (error instanceof DeadlineError) throw error
  if (error instanceof EntryError) return { status: error.status, reason: error.reason }
  return { status: "unreadable", reason: "io_error" }
}

function safeRelative(path: string): boolean {
  if (!path || path.startsWith("/") || /^[a-z]:/i.test(path) ||
      /[\\\u0000-\u001f\u007f-\u009f\ufffd]/u.test(path) ||
      Buffer.byteLength(path) > MAX_PATH_BYTES ||
      Buffer.from(path).toString("utf8") !== path) return false
  const parts = path.split("/")
  return parts.length <= MAX_DEPTH &&
    parts.every((part) => part !== "" && part !== "." && part !== "..")
}

function folderArgument(input: Record<string, unknown>, key: string): string {
  const value = input[key]
  if (typeof value !== "string" || !value.trim() || !safeRelative(value)) {
    throw new ToolInputError(`${key} must be a strict relative folder path within the workspace`)
  }
  return value
}

function fdPath(handle: FileHandle): string {
  return `/proc/self/fd/${handle.fd}`
}

function close(handle?: FileHandle): Promise<void> | undefined {
  return handle?.close().catch(() => {})
}

async function checkLocation(scan: Scan, handle: FileHandle, expected: string): Promise<void> {
  checkTime(scan)
  const actual = await readlink(fdPath(handle), { encoding: "buffer" })
  checkTime(scan)
  if (actual.subarray(-DELETED_SUFFIX.length).equals(DELETED_SUFFIX) ||
      !actual.equals(Buffer.from(expected))) {
    throw new EntryError("unverified", "unstable")
  }
}

function sameInode(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

async function checkUnchanged(scan: Scan, node: Opened, handle = node.handle): Promise<void> {
  await checkLocation(scan, handle, node.path)
  const before = node.stats
  const after = await handle.stat({ bigint: true })
  checkTime(scan)
  if (!sameInode(before, after) || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    throw new EntryError("unverified", "unstable")
  }
}

// Resolve exactly one component against a pinned directory. The only links
// followed anywhere are the kernel's /proc/self/fd links for our own live
// handles. Check exact descriptor names (including after reading) to detect
// directories or files that were moved or unlinked during the verification.
async function openNode(scan: Scan, parent: Opened, name: string): Promise<Opened> {
  await checkLocation(scan, parent.handle, parent.path)
  const path = posix.join(parent.path, name)
  let handle: FileHandle
  try {
    handle = await open(`${fdPath(parent.handle)}/${name}`, INSPECT_FLAGS)
  } catch (error) {
    await checkLocation(scan, parent.handle, parent.path)
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new EntryError("missing", "absent")
    }
    throw error
  }
  try {
    await checkLocation(scan, handle, path)
    const stats = await handle.stat({ bigint: true })
    checkTime(scan)
    if (!stats.isDirectory() && !stats.isFile()) {
      throw new EntryError("unverified", "unsupported_entry")
    }
    return { handle, path, stats }
  } catch (error) {
    await close(handle)
    throw error
  }
}

async function openFolder(scan: Scan, parent: Opened, parts: string[]): Promise<Opened> {
  let current = parent
  try {
    for (const part of parts) {
      const child = await openNode(scan, current, part)
      if (current !== parent) await close(current.handle)
      current = child
      if (!current.stats.isDirectory()) throw new EntryError("unreadable", "not_directory")
    }
    return current
  } catch (error) {
    if (current !== parent) await close(current.handle)
    throw error
  }
}

async function lookup(openEntry: () => Promise<Opened>, listed = false): Promise<Lookup> {
  try {
    return { node: await openEntry() }
  } catch (error) {
    const problem = issue(error)
    if (listed && problem.status === "missing") {
      return { issue: { status: "unverified", reason: "unstable" } }
    }
    return { issue: problem }
  }
}

async function listNames(scan: Scan, node: Opened, prefix: string): Promise<Set<string>> {
  const names = new Set<string>()
  if (scan.scanned >= MAX_ENTRIES) {
    scan.limits.add("entry_limit")
    return names
  }
  await checkUnchanged(scan, node)
  const dir = await opendir(fdPath(node.handle), { bufferSize: 1 })
  try {
    while (scan.scanned < MAX_ENTRIES) {
      checkTime(scan)
      const child = await dir.read()
      if (!child) return names
      scan.scanned += 1
      const relative = prefix + child.name
      // Reject lossy UTF-8 decoding and unsafe display paths before looking up
      // a name; an invalid byte sequence must never alias a different entry.
      if (!child.name.includes("/") && safeRelative(relative)) names.add(child.name)
      else scan.limits.add("path_limit")
    }
    scan.limits.add("entry_limit")
    return names
  } finally {
    await dir.close().catch(() => {})
  }
}

async function hashFile(scan: Scan, node: Opened): Promise<string> {
  await checkUnchanged(scan, node)
  const handle = await open(fdPath(node.handle), READ_FLAGS)
  try {
    await checkUnchanged(scan, node, handle)
    const hash = createHash("sha256")
    const size = Number(node.stats.size)
    let offset = 0
    while (offset < size) {
      checkTime(scan)
      const { bytesRead } = await handle.read(scan.buffer, 0, Math.min(scan.buffer.length, size - offset), offset)
      scan.bytesRead += bytesRead
      if (bytesRead === 0) throw new EntryError("unverified", "unstable")
      hash.update(scan.buffer.subarray(0, bytesRead))
      offset += bytesRead
    }
    checkTime(scan)
    // Even a zero-size file needs an EOF check: pseudo-files can report a
    // length of zero despite having content, and a regular file can grow.
    const { bytesRead } = await handle.read(scan.buffer, 0, 1, size)
    scan.bytesRead += bytesRead
    if (bytesRead !== 0) throw new EntryError("unverified", "unstable")
    await checkUnchanged(scan, node, handle)
    return hash.digest("hex")
  } finally {
    await close(handle)
  }
}

function lookupDifference(path: string, source?: Issue, copy?: Issue): Entry {
  let status: Status = "missing"
  if (source?.status === "missing" && !copy && path !== ".") status = "extra"
  if (source?.status === "unreadable" || copy?.status === "unreadable") status = "unreadable"
  if (source?.status === "unverified" || copy?.status === "unverified") status = "unverified"
  return { path, status, source, copy }
}

async function compare(
  scan: Scan,
  path: string,
  findSource: () => Promise<Lookup>,
  findCopy: () => Promise<Lookup>,
): Promise<void> {
  const source = await findSource()
  let copy: Lookup | undefined
  const start = scan.entries.length
  try {
    copy = await findCopy()
    if ("issue" in source || "issue" in copy) {
      scan.entries.push(lookupDifference(
        path, "issue" in source ? source.issue : undefined, "issue" in copy ? copy.issue : undefined
      ))
      return
    }

    const left = source.node
    const right = copy.node
    if (left.stats.isDirectory() && right.stats.isDirectory()) {
      if (path === "." && sameInode(left.stats, right.stats)) {
        throw new HomeToolError("invalid", "Choose two distinct workspace folders.")
      }
      const prefix = path === "." ? "" : `${path}/`
      const sourceNames = await listNames(scan, left, prefix)
      const copyNames = await listNames(scan, right, prefix)
      for (const name of [...new Set([...sourceNames, ...copyNames])].sort()) {
        await compare(scan, prefix + name,
          () => lookup(() => openNode(scan, left, name), sourceNames.has(name)),
          () => lookup(() => openNode(scan, right, name), copyNames.has(name)),
        )
      }
    } else if (left.stats.isDirectory() !== right.stats.isDirectory()) {
      scan.entries.push({ path, status: "changed" })
    } else if (left.stats.size + right.stats.size + 2n > BigInt(MAX_BYTES - scan.bytesRead)) {
      scan.limits.add("byte_limit")
      throw new EntryError("unverified", "byte_limit")
    } else {
      const sourceHash = await hashFile(scan, left)
      const copyHash = await hashFile(scan, right)
      scan.entries.push(sourceHash === copyHash
        ? { path, status: "match" }
        : { path, status: "changed", olderCopy: right.stats.mtimeNs < left.stats.mtimeNs })
    }
    await checkUnchanged(scan, left)
    await checkUnchanged(scan, right)
  } catch (error) {
    if (error instanceof HomeToolError) throw error
    const problem = issue(error)
    // Descendant observations are not trustworthy if their directory changed.
    scan.entries.length = start
    scan.entries.push({ path, ...problem })
  } finally {
    await close("node" in source ? source.node.handle : undefined)
    await close(copy && "node" in copy ? copy.node.handle : undefined)
  }
}

async function verify(scan: Scan, rootPath: string, source: string, copy: string): Promise<void> {
  let anchor: FileHandle | undefined
  let root: Opened | undefined
  try {
    checkTime(scan)
    anchor = await open("/", INSPECT_FLAGS)
    await checkLocation(scan, anchor, "/")
    root = await openFolder(scan, {
      handle: anchor, path: "/", stats: await anchor.stat({ bigint: true }),
    }, rootPath.slice(1).split("/"))
  } catch (error) {
    if (error instanceof DeadlineError) throw error
    throw new HomeToolError("unavailable", "That mounted workspace is not available.")
  } finally {
    await close(anchor)
  }
  try {
    const mounted = root
    await compare(scan, ".",
      () => lookup(() => openFolder(scan, mounted, source.split("/"))),
      () => lookup(() => openFolder(scan, mounted, copy.split("/"))),
    )
    await checkLocation(scan, mounted.handle, mounted.path)
  } catch (error) {
    if (error instanceof HomeToolError || error instanceof DeadlineError) throw error
    throw new HomeToolError("unavailable", "That mounted workspace changed during verification.")
  } finally {
    await close(root.handle)
  }
}

export const tool: ToolDefinition = {
  name: "local_verify_copy",
  title: "Verify a local folder copy",
  description:
    "Compare the inventory and contents of two relative folders in one granted mounted workspace. " +
    "Reports missing, extra, changed, unreadable and unverified entries, and flags differing files " +
    "where the copy has an older modification timestamp. Read-only, Linux only, and bounded; " +
    "workspace roots, symlink targets, hashes and file contents are never returned.",
  effect: "read",
  tags: ["workspace"],
  inputSchema: schema({
    targetId: stringProperty("Configured mounted workspace target ID.", { minLength: 1, maxLength: 200 }),
    sourceFolder: stringProperty("Strict workspace-relative source folder.", { minLength: 1, maxLength: MAX_PATH_BYTES }),
    copyFolder: stringProperty("Strict workspace-relative folder containing the copy.", { minLength: 1, maxLength: MAX_PATH_BYTES }),
  }, ["targetId", "sourceFolder", "copyFolder"]),
  async run(ctx, input) {
    const args = assertObject(input)
    if (Reflect.ownKeys(args).some((key) => typeof key !== "string" || !INPUT_KEYS.has(key))) {
      throw new ToolInputError("arguments must contain only targetId, sourceFolder and copyFolder")
    }
    const targetId = str(args, "targetId", { min: 1, max: 200 })
    const sourceFolder = folderArgument(args, "sourceFolder")
    const copyFolder = folderArgument(args, "copyFolder")
    if (sourceFolder === copyFolder) throw new ToolInputError("Choose two distinct workspace folders.")

    const target = requireTarget(requireHome(ctx.home), targetId, "workspace")
    const configuredRoot = target.root
    if (typeof configuredRoot !== "string" || !configuredRoot.startsWith("/") ||
        configuredRoot.split("/").includes("..")) {
      throw new HomeToolError("unavailable", "That mounted workspace is not available.")
    }
    const root = posix.resolve(configuredRoot)
    if (root === "/") throw new HomeToolError("unavailable", "That mounted workspace is not available.")
    if (process.platform !== "linux") {
      throw new HomeToolError("unsupported", "Copy verification requires Linux with /proc/self/fd.")
    }
    if (active >= MAX_ACTIVE) throw new HomeToolError("unavailable", "Copy verification is busy. Try again later.")

    const scan: Scan = {
      deadline: performance.now() + DEADLINE_MS, expired: false, scanned: 0, bytesRead: 0,
      buffer: Buffer.alloc(64 * 1024), limits: new Set(), entries: [],
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        scan.expired = true
        reject(new DeadlineError())
      }, DEADLINE_MS)
    })
    active += 1
    try {
      // A kernel read on a stalled mount may outlive the response. Retain
      // its slot until it settles and closes the descriptors, and let no
      // further scan/read start past the deadline.
      await Promise.race([verify(scan, root, sourceFolder, copyFolder).finally(() => { active -= 1 }), timeout])
      checkTime(scan)
    } catch (error) {
      if (!(error instanceof DeadlineError)) throw error
      throw new HomeToolError("timeout", "Copy verification did not finish before the deadline.")
    } finally {
      clearTimeout(timer)
    }
    const complete = scan.limits.size === 0 &&
      !scan.entries.some((entry) => entry.status === "unreadable" || entry.status === "unverified")
    return {
      targetId: target.id, sourceFolder, copyFolder,
      status: complete ? (scan.entries.every((entry) => entry.status === "match") ? "match" : "different") : "incomplete",
      complete,
      entriesScanned: scan.scanned,
      bytesRead: scan.bytesRead,
      limits: [...scan.limits].sort(),
      entries: scan.entries,
    }
  },
}
