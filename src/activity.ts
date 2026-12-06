import { createReadStream } from "node:fs"
import { createInterface } from "node:readline"
import { itemLabel, itemMatches, toolGroupId } from "./access-catalog.ts"
import type { AuditEntry, AuditQuery, DeviceConfig } from "./types.ts"
import type { HomeConfig } from "./home/contract.ts"
import type { SshConfig } from "./ssh/config.ts"

export type ActivityRange = "24h" | "7d" | "30d" | "all"

export interface ActivityStats {
  range: ActivityRange
  buckets: Array<{ at: number; calls: number; errors: number }>
  total: number
  errors: number
  previousTotal: number
  byItem: Array<{ id: string; name: string; calls: number }>
  byTool: Array<{ tool: string; calls: number }>
}

export interface ActivityStatsQuery {
  range: ActivityRange
  keyId?: string
  item?: string
  /** Limit every total, bucket and breakdown to succeeded or failed calls. */
  ok?: boolean
}

export interface ActivityContext {
  home: HomeConfig
  ssh: SshConfig
  devices: DeviceConfig
}

const MAX_HISTORY_LINES = 200_000
const MAX_PAGE_LIMIT = 500
const MAX_EXPORT_ROWS = 50_000
const RANGE_MS: Record<Exclude<ActivityRange, "all">, number> = {
  "24h": 24 * 3600_000,
  "7d": 7 * 24 * 3600_000,
  "30d": 30 * 24 * 3600_000,
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function shortString(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length > 0
    ? value.slice(0, max)
    : undefined
}

/** Parse one JSONL line into the public audit shape, dropping unknown fields. */
export function parseAuditLine(line: string): AuditEntry | null {
  if (line.trim() === "") return null
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return null
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const at = finiteNumber(record.at)
  const tool = shortString(record.tool, 100)
  if (at === null || !tool) return null
  const effect = record.effect === "write" ? "write" : "read"
  const via = record.via === "cloud" ? "cloud" : "local"
  const caller = shortString(record.caller, 100) ?? "unknown"
  const durationMs = finiteNumber(record.durationMs) ?? 0
  const keyId = shortString(record.keyId, 100)
  const item = shortString(record.item, 120)
  const error = shortString(record.error, 300)
  const id = shortString(record.id, 100)
  return {
    ...(id !== undefined ? { id } : {}),
    at,
    tool,
    effect,
    via,
    caller,
    ...(keyId !== undefined ? { keyId } : {}),
    ...(item !== undefined ? { item } : {}),
    ok: record.ok === true,
    durationMs: Math.max(0, Math.round(durationMs)),
    ...(error !== undefined ? { error } : {}),
  }
}

async function scanFiles(
  paths: string[],
  visit: (entry: AuditEntry) => void
): Promise<void> {
  let lines = 0
  for (const path of paths) {
    if (lines >= MAX_HISTORY_LINES) return
    let stream
    try {
      stream = createReadStream(path, { encoding: "utf8" })
    } catch {
      continue
    }
    const reader = createInterface({ input: stream, crlfDelay: Infinity })
    try {
      for await (const line of reader) {
        lines += 1
        if (lines > MAX_HISTORY_LINES) return
        const entry = parseAuditLine(line)
        if (entry) visit(entry)
      }
    } catch {
      // A rotating file can disappear mid-read; keep what was read.
    } finally {
      reader.close()
      stream.destroy()
    }
  }
}

function matches(entry: AuditEntry, query: AuditQuery): boolean {
  if (query.tool && entry.tool !== query.tool) return false
  if (query.via && entry.via !== query.via) return false
  if (query.ok !== undefined && entry.ok !== query.ok) return false
  if (query.since !== undefined && entry.at < query.since) return false
  if (query.keyId !== undefined && entry.keyId !== query.keyId) return false
  if (query.item !== undefined) {
    const item = entry.item ?? toolGroupId(entry.tool)
    if (!itemMatches(item, query.item)) return false
  }
  if (query.dashboard && (entry.keyId || entry.caller !== "dashboard")) {
    return false
  }
  return true
}

/** Keep at most `limit` newest entries, ascending, without buffering history. */
class Newest {
  #entries: AuditEntry[] = []
  readonly limit: number

  constructor(limit: number) {
    this.limit = limit
  }

  add(entry: AuditEntry): void {
    if (this.#entries.length >= this.limit && entry.at <= this.#entries[0].at) {
      return
    }
    let low = 0
    let high = this.#entries.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (this.#entries[mid].at < entry.at) low = mid + 1
      else high = mid
    }
    this.#entries.splice(low, 0, entry)
    if (this.#entries.length > this.limit) this.#entries.shift()
  }

  newestFirst(): AuditEntry[] {
    return [...this.#entries].reverse()
  }
}

export function auditPaths(path: string): string[] {
  return [`${path}.1`, path]
}

/**
 * One page of activity. Without `before` the in-memory ring answers; with a
 * cursor the rotated JSONL files are streamed so history beyond 500 entries is
 * reachable.
 */
export async function pageAudit(
  path: string,
  ring: AuditEntry[],
  query: AuditQuery,
  options: { limit?: number; before?: number } = {}
): Promise<{ entries: AuditEntry[]; nextBefore?: number }> {
  const limit = Math.min(
    Math.max(Math.round(options.limit ?? 100), 1),
    MAX_PAGE_LIMIT
  )
  let entries: AuditEntry[]
  if (options.before === undefined) {
    entries = ring.filter((entry) => matches(entry, query)).slice(0, limit)
  } else {
    const before = options.before
    const newest = new Newest(limit)
    await scanFiles(auditPaths(path), (entry) => {
      if (entry.at >= before) return
      if (matches(entry, query)) newest.add(entry)
    })
    entries = newest.newestFirst()
  }
  return {
    entries,
    ...(entries.length === limit ? { nextBefore: entries[entries.length - 1].at } : {}),
  }
}

/** Every matching entry (bounded, newest first) for CSV export. */
export async function collectAudit(
  path: string,
  query: AuditQuery
): Promise<AuditEntry[]> {
  const newest = new Newest(MAX_EXPORT_ROWS)
  await scanFiles(auditPaths(path), (entry) => {
    if (matches(entry, query)) newest.add(entry)
  })
  return newest.newestFirst()
}

export function planActivityBuckets(
  range: ActivityRange,
  now: number,
  earliest?: number
): { start: number; bucketMs: number; count: number; previousStart?: number } {
  if (range !== "all") {
    const bucketMs =
      range === "24h" ? 3600_000 : range === "7d" ? 6 * 3600_000 : 24 * 3600_000
    const count = range === "24h" ? 24 : range === "7d" ? 28 : 30
    const end = Math.floor(now / bucketMs) * bucketMs
    const start = end - (count - 1) * bucketMs
    return { start, bucketMs, count, previousStart: start - RANGE_MS[range] }
  }
  const sizes = [
    60_000,
    5 * 60_000,
    15 * 60_000,
    30 * 60_000,
    3600_000,
    6 * 3600_000,
    24 * 3600_000,
    7 * 24 * 3600_000,
    30 * 24 * 3600_000,
  ]
  if (earliest === undefined || !Number.isFinite(earliest) || earliest >= now) {
    const bucketMs = 3600_000
    return { start: Math.floor(now / bucketMs) * bucketMs, bucketMs, count: 1 }
  }
  let bucketMs = sizes[sizes.length - 1]
  for (const size of sizes) {
    const end = Math.floor(now / size) * size
    const start = Math.floor(earliest / size) * size
    if (Math.floor((end - start) / size) + 1 <= 60) {
      bucketMs = size
      break
    }
  }
  const end = Math.floor(now / bucketMs) * bucketMs
  const rawStart = Math.floor(earliest / bucketMs) * bucketMs
  const start = Math.max(rawStart, end - 59 * bucketMs)
  return { start, bucketMs, count: Math.floor((end - start) / bucketMs) + 1 }
}

export async function computeActivityStats(
  path: string,
  context: ActivityContext,
  query: ActivityStatsQuery,
  now = Date.now()
): Promise<ActivityStats> {
  const filter: AuditQuery = {
    ...(query.keyId ? { keyId: query.keyId } : {}),
    ...(query.item ? { item: query.item } : {}),
    ...(query.ok !== undefined ? { ok: query.ok } : {}),
  }
  let earliest: number | undefined
  if (query.range === "all") {
    await scanFiles(auditPaths(path), (entry) => {
      if (!matches(entry, filter)) return
      if (earliest === undefined || entry.at < earliest) earliest = entry.at
    })
  }
  const plan = planActivityBuckets(query.range, now, earliest)
  const buckets = Array.from({ length: plan.count }, (_, index) => ({
    at: plan.start + index * plan.bucketMs,
    calls: 0,
    errors: 0,
  }))
  let total = 0
  let errors = 0
  let previousTotal = 0
  const byItem = new Map<string, number>()
  const byTool = new Map<string, number>()

  await scanFiles(auditPaths(path), (entry) => {
    if (!matches(entry, filter)) return
    if (entry.at >= plan.start && entry.at <= now) {
      total += 1
      if (!entry.ok) errors += 1
      const index = Math.floor((entry.at - plan.start) / plan.bucketMs)
      const bucket = buckets[index]
      if (bucket) {
        bucket.calls += 1
        if (!entry.ok) bucket.errors += 1
      }
      const item = entry.item ?? toolGroupId(entry.tool)
      byItem.set(item, (byItem.get(item) ?? 0) + 1)
      byTool.set(entry.tool, (byTool.get(entry.tool) ?? 0) + 1)
      return
    }
    if (
      plan.previousStart !== undefined &&
      entry.at >= plan.previousStart &&
      entry.at < plan.start
    ) {
      previousTotal += 1
    }
  })

  const label = (id: string) =>
    itemLabel(id, context.home, context.ssh.logins, context.ssh.servers, context.devices.adb)

  return {
    range: query.range,
    buckets,
    total,
    errors,
    previousTotal,
    byItem: [...byItem.entries()]
      .map(([id, calls]) => ({ id, name: label(id), calls }))
      .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)),
    byTool: [...byTool.entries()]
      .map(([tool, calls]) => ({ tool, calls }))
      .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool)),
  }
}

const STATS_CACHE = new Map<
  string,
  { version: number; home: string; ssh: string; devices: string; value: ActivityStats }
>()

/** Stats are immutable between audit appends; cache the last few queries. */
export async function cachedActivityStats(
  path: string,
  context: ActivityContext,
  query: ActivityStatsQuery,
  version: number,
  now = Date.now()
): Promise<ActivityStats> {
  const key = JSON.stringify([
    path,
    query.range,
    query.keyId ?? "",
    query.item ?? "",
    query.ok === undefined ? "" : query.ok ? "ok" : "error",
    Math.floor(now / 60_000),
  ])
  const home = JSON.stringify(context.home)
  const ssh = JSON.stringify(context.ssh)
  const devices = JSON.stringify(context.devices)
  const hit = STATS_CACHE.get(key)
  if (
    hit &&
    hit.version === version &&
    hit.home === home &&
    hit.ssh === ssh &&
    hit.devices === devices
  ) {
    return hit.value
  }
  const value = await computeActivityStats(path, context, query, now)
  STATS_CACHE.set(key, { version, home, ssh, devices, value })
  if (STATS_CACHE.size > 16) {
    const oldest = STATS_CACHE.keys().next().value
    if (oldest !== undefined) STATS_CACHE.delete(oldest)
  }
  return value
}

function csvField(value: string): string {
  const safe = /^[=+\-@]/.test(value) ? `'${value}` : value
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}

export function auditCsv(entries: AuditEntry[]): string {
  const lines = [
    "time,at,tool,effect,via,caller,keyId,item,ok,durationMs,error",
  ]
  for (const entry of entries) {
    lines.push(
      [
        new Date(entry.at).toISOString(),
        String(entry.at),
        entry.tool,
        entry.effect,
        entry.via,
        entry.caller,
        entry.keyId ?? "",
        entry.item ?? toolGroupId(entry.tool),
        entry.ok ? "true" : "false",
        String(entry.durationMs),
        entry.error ?? "",
      ]
        .map(csvField)
        .join(",")
    )
  }
  return `${lines.join("\r\n")}\r\n`
}
