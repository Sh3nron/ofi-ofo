import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname } from "node:path"
import type { AuditEntry, AuditQuery } from "./types.ts"

const MAX_BYTES = 5 * 1024 * 1024
const MEMORY_LIMIT = 500

/**
 * Append-only JSONL audit trail plus a small in-memory ring for the UI. The
 * file rotates once at 5 MB; the previous file is kept as `.1`.
 */
export class AuditLog {
  readonly path: string
  #entries: AuditEntry[] = []
  #listeners = new Set<(entry: AuditEntry) => void>()

  constructor(path: string) {
    this.path = path
    if (!existsSync(dirname(path)))
      mkdirSync(dirname(path), { recursive: true })
    this.#loadTail()
  }

  #loadTail() {
    if (!existsSync(this.path)) return
    try {
      const size = statSync(this.path).size
      const start = Math.max(0, size - 512 * 1024)
      const text = readFileSync(this.path, "utf8")
      const tail = start > 0 ? text.slice(start) : text
      for (const line of tail.split("\n")) {
        if (!line.trim()) continue
        try {
          this.#entries.push(JSON.parse(line) as AuditEntry)
        } catch {
          // A torn final line after a crash is not worth failing boot for.
        }
      }
      this.#entries = this.#entries.slice(-MEMORY_LIMIT)
    } catch {
      this.#entries = []
    }
  }

  append(entry: AuditEntry): AuditEntry {
    this.#entries.push(entry)
    if (this.#entries.length > MEMORY_LIMIT) {
      this.#entries.splice(0, this.#entries.length - MEMORY_LIMIT)
    }
    try {
      if (existsSync(this.path) && statSync(this.path).size > MAX_BYTES) {
        renameSync(this.path, `${this.path}.1`)
      }
      appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
    } catch {
      // Auditing must never make a tool call fail.
    }
    for (const listener of this.#listeners) listener(entry)
    return entry
  }

  recent(query: AuditQuery = {}): AuditEntry[] {
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 500)
    return this.#entries
      .filter((entry) => {
        if (query.tool && entry.tool !== query.tool) return false
        if (query.via && entry.via !== query.via) return false
        if (query.ok !== undefined && entry.ok !== query.ok) return false
        if (query.since && entry.at < query.since) return false
        return true
      })
      .slice(-limit)
      .reverse()
  }

  subscribe(listener: (entry: AuditEntry) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Test helper: the file is the source of truth for exports. */
  readAll(): AuditEntry[] {
    if (!existsSync(this.path)) return []
    return readFileSync(this.path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as AuditEntry)
  }

  /** Truncate the current file (the UI's "clear log" action). */
  clear(): void {
    this.#entries = []
    writeFileSync(this.path, "", { mode: 0o600 })
  }
}
