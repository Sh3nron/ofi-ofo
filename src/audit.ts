import { randomUUID } from "node:crypto"
import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname } from "node:path"
import { itemMatches, toolGroupId } from "./access-catalog.ts"
import type { AuditEntry, AuditQuery } from "./types.ts"

const MAX_BYTES = 5 * 1024 * 1024
const TAIL_BYTES = 512 * 1024
const MEMORY_LIMIT = 500

/**
 * Append-only JSONL audit trail plus a small in-memory ring for the UI. The
 * file rotates once at 5 MB; the previous file is kept as `.1`.
 */
export class AuditLog {
  readonly path: string
  #entries: AuditEntry[] = []
  #listeners = new Set<(entry: AuditEntry) => void>()
  #version = 0

  constructor(path: string) {
    this.path = path
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.#loadTail()
  }

  /** Bumped on every append/clear so cached aggregates can be invalidated. */
  get version(): number {
    return this.#version
  }

  #loadTail() {
    let fd: number | undefined
    try {
      fd = openSync(this.path, "r")
      const size = fstatSync(fd).size
      const start = Math.max(0, size - TAIL_BYTES)
      // Include one byte before the window to tell whether it starts mid-line.
      const offset = Math.max(0, start - 1)
      const buffer = Buffer.alloc(size - offset)
      const bytes = readSync(fd, buffer, 0, buffer.length, offset)
      const lines = buffer.toString("utf8", 0, bytes).split("\n")
      if (start > 0) lines.shift()
      for (const line of lines) {
        if (line === "") continue
        try {
          const entry = JSON.parse(line)
          if (entry && typeof entry.at === "number" && typeof entry.tool === "string") {
            // Old archives may contain tool arguments. Never expose them via the API.
            delete entry.input
            this.#entries.push(entry as AuditEntry)
          }
        } catch {
          // A torn final line after a crash is not worth failing boot for.
        }
      }
      this.#entries = this.#entries.slice(-MEMORY_LIMIT)
    } catch {
      // The log might not exist yet. History is best effort.
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }

  append(entry: AuditEntry): void {
    // New entries get a stable id for live de-duplication. Older entries read
    // from disk simply keep working without one.
    if (!entry.id) entry.id = `aud_${randomUUID()}`
    this.#version += 1
    this.#entries.push(entry)
    if (this.#entries.length > MEMORY_LIMIT) {
      this.#entries.splice(0, this.#entries.length - MEMORY_LIMIT)
    }
    try {
      if ((statSync(this.path, { throwIfNoEntry: false })?.size ?? 0) >= MAX_BYTES) {
        renameSync(this.path, `${this.path}.1`)
      }
      appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
    } catch {
      // Auditing must never make a tool call fail.
    }
    for (const listener of this.#listeners) listener(entry)
  }

  recent(query: AuditQuery = {}): AuditEntry[] {
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 500)
    const entries: AuditEntry[] = []
    for (let index = this.#entries.length - 1; index >= 0 && entries.length < limit; index--) {
      const entry = this.#entries[index]
      if (query.tool && entry.tool !== query.tool) continue
      if (query.via && entry.via !== query.via) continue
      if (query.ok !== undefined && entry.ok !== query.ok) continue
      if (query.since !== undefined && entry.at < query.since) continue
      if (query.keyId !== undefined && entry.keyId !== query.keyId) continue
      if (query.item !== undefined) {
        const item = entry.item ?? toolGroupId(entry.tool)
        if (!itemMatches(item, query.item)) continue
      }
      if (query.dashboard && (entry.keyId || entry.caller !== "dashboard")) continue
      entries.push(entry)
    }
    return entries
  }

  subscribe(listener: (entry: AuditEntry) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Truncate the current file (the UI's "clear log" action). */
  clear(): void {
    this.#version += 1
    writeFileSync(this.path, "", { mode: 0o600 })
    this.#entries = []
  }
}
