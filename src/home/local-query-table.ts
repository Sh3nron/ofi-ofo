import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { HomeToolError, requireHome, requireTarget } from "./contract.ts"
import { GATEWAY_MAX_RESULT_BYTES } from "../protocol.ts"
import type { ToolContext, ToolDefinition } from "../types.ts"
import {
  ToolInputError,
  num,
  schema,
  str,
  stringProperty,
  numberProperty,
} from "../tools/validate.ts"

/**
 * Bounds for one `local_query_table` call. The file is read through the
 * scoped workspace access with a byte cap, row scanning stops at a fixed
 * number of examined rows, and only a bounded number of rows is returned.
 * Whenever a bound stops a query early the result is marked incomplete
 * (and, during the row scan, truncated/timed out) instead of silently
 * presenting a partial answer as a complete one.
 */
export const LOCAL_QUERY_TABLE_MAX_BYTES = 4 * 1024 * 1024
export const LOCAL_QUERY_TABLE_MAX_SCAN_ROWS = 10_000
export const LOCAL_QUERY_TABLE_DEFAULT_LIMIT = 100
export const LOCAL_QUERY_TABLE_MAX_LIMIT = 500
export const LOCAL_QUERY_TABLE_DEADLINE_MS = 5_000
export const LOCAL_QUERY_TABLE_MAX_COLUMNS = 100
export const LOCAL_QUERY_TABLE_MAX_FILTERS = 20
export const LOCAL_QUERY_TABLE_MAX_GROUP_COLUMNS = 5
/** Returned string values longer than this are truncated (and flagged). */
export const LOCAL_QUERY_TABLE_MAX_VALUE_CHARS = 1_000
/**
 * Serialized-result ceiling this tool guarantees, with margin under the
 * gateway's 256 KiB result cap (see GATEWAY_MAX_RESULT_BYTES). Row/cell
 * bounds alone cannot prove this (500 rows × 100 columns × 1,000-character
 * values is megabytes of JSON), so trailing rows are shed to fit and the
 * result is flagged incomplete/truncated when that happens.
 */
export const LOCAL_QUERY_TABLE_MAX_RESULT_BYTES =
  Math.floor(GATEWAY_MAX_RESULT_BYTES * 0.875)

export const LOCAL_QUERY_TABLE_AGGREGATES = ["sum", "count", "avg", "min", "max"] as const
export type LocalQueryAggregateFn = (typeof LOCAL_QUERY_TABLE_AGGREGATES)[number]

export const LOCAL_QUERY_TABLE_FILTER_OPS = ["eq", "ne", "lt", "lte", "gt", "gte"] as const
export type LocalQueryFilterOp = (typeof LOCAL_QUERY_TABLE_FILTER_OPS)[number]

const MAX_TARGET_ID_LENGTH = 200
const MAX_FILE_LENGTH = 512
const MAX_NAME_LENGTH = 128
const MAX_FILTER_VALUE_CHARS = 1_000
const MAX_KNOWN_LISTED = 20
const SQLITE_MAGIC = "SQLite format 3\0"
const SAFE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

const ALLOWED_INPUT_KEYS = new Set([
  "targetId",
  "file",
  "format",
  "mode",
  "table",
  "columns",
  "filters",
  "aggregate",
  "limit",
])

const FILTER_OP_SQL: Record<LocalQueryFilterOp, string> = {
  eq: "=",
  ne: "!=",
  lt: "<",
  lte: "<=",
  gt: ">",
  gte: ">=",
}

/** Word operators are canonical; a few symbol spellings are accepted too. */
const FILTER_OP_ALIASES: Record<string, LocalQueryFilterOp> = {
  eq: "eq",
  ne: "ne",
  lt: "lt",
  lte: "lte",
  gt: "gt",
  gte: "gte",
  "=": "eq",
  "==": "eq",
  "!=": "ne",
  "<>": "ne",
  "<": "lt",
  "<=": "lte",
  ">": "gt",
  ">=": "gte",
}

type Scalar = string | number | boolean | null
type RawCell = string | number | bigint | boolean | null | Uint8Array | undefined
type RawRow = Record<string, RawCell>

interface FilterSpec {
  column: string
  op: LocalQueryFilterOp
  value: Scalar
}

interface AggregateSpec {
  fn: LocalQueryAggregateFn
  /** Raw requested column name; resolved against the known columns later. */
  column?: string
  /** Raw requested group-by column names. */
  groupBy: string[]
}

interface ResolvedFilter {
  column: string
  op: LocalQueryFilterOp
  value: Scalar
}

interface ResolvedAggregate {
  fn: LocalQueryAggregateFn
  column?: string
  groupBy: string[]
}

interface ResolvedQuery {
  /** Non-aggregate projection (canonical column names). */
  columns: string[]
  filters: ResolvedFilter[]
  aggregate?: ResolvedAggregate
}

interface DescribeColumn {
  name: string
  type: string | null
  notNull?: boolean
  pk?: boolean
}

interface DescribeTable {
  name: string
  type: "table"
  columns: DescribeColumn[]
}

interface BranchOutcome {
  table: string | null
  tables?: DescribeTable[]
  columns: string[]
  rows: Array<Record<string, unknown>>
  scannedRows: number
  limitTruncated: boolean
  scanTruncated: boolean
  timedOut: boolean
  valueTruncated: boolean
}

type NowFn = () => number

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasPresent(input: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(input, key) && input[key] !== undefined
}

function assertClosedKeys(
  input: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string
): void {
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new ToolInputError(`${label} does not accept a ${key.slice(0, 60)} argument`)
    }
  }
}

/**
 * Validate a caller-supplied table/column name as a *name* (bounded, no
 * control characters). Whether it is actually usable is decided afterwards
 * by matching it against the known tables/columns of the opened file;
 * unknown names are rejected there, and known names are always quoted as
 * identifiers when they reach SQL, never interpolated as syntax.
 */
function parseName(value: unknown, label: string): string {
  if (typeof value !== "string") throw new ToolInputError(`${label} must be a string`)
  const trimmed = value.trim()
  if (!trimmed) throw new ToolInputError(`${label} is required`)
  if (trimmed.length > MAX_NAME_LENGTH) {
    throw new ToolInputError(`${label} must be at most ${MAX_NAME_LENGTH} characters`)
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new ToolInputError(`${label} has an unexpected format`)
  }
  return trimmed
}

function parseOptionalName(
  input: Record<string, unknown>,
  key: string
): string | undefined {
  if (!hasPresent(input, key)) return undefined
  return parseName(input[key], key)
}

/**
 * The workspace contract's exact artifact selector form, `artifact:<UUID>`.
 * Such a selector also looks like a one-segment relative path, so the
 * artifact shape takes precedence: it is preserved byte-for-byte (letter
 * case included) when passed to `workspace.open`, never reinterpreted or
 * rejected as a path.
 */
const ARTIFACT_SELECTOR_PATTERN =
  /^artifact:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The `file` argument is either the name/id of an artifact selected for
 * this caller or a relative path under the workspace target's approved
 * root. Absolute paths, `..` traversal, backslashes and control characters
 * are rejected here; final containment inside the approved root is the job
 * of `workspace.open`, and this tool never opens anything itself.
 */
function parseFile(input: Record<string, unknown>): string {
  const file = str(input, "file", { min: 1, max: MAX_FILE_LENGTH })
  if (ARTIFACT_SELECTOR_PATTERN.test(file)) return file
  if (
    /[\x00-\x1f\x7f\\]/.test(file) ||
    file.startsWith("/") ||
    file.startsWith("~") ||
    /^[A-Za-z]:/.test(file) ||
    file.endsWith("/") ||
    file.split("/").includes("..")
  ) {
    throw new ToolInputError(
      "file must be a selected artifact name or a relative path without '..' segments"
    )
  }
  return file
}

function parseEnum(
  input: Record<string, unknown>,
  key: string,
  values: readonly string[],
  fallback?: string
): string {
  if (!hasPresent(input, key)) {
    if (fallback !== undefined) return fallback
    throw new ToolInputError(`${key} is required`)
  }
  const value = input[key]
  if (typeof value !== "string" || !values.includes(value.trim())) {
    throw new ToolInputError(`${key} must be one of: ${values.join(", ")}`)
  }
  return value.trim()
}

function parseColumns(input: Record<string, unknown>): string[] | undefined {
  if (!hasPresent(input, "columns")) return undefined
  const value = input.columns
  if (!Array.isArray(value)) throw new ToolInputError("columns must be a list of column names")
  if (value.length < 1) throw new ToolInputError("columns must have at least 1 item")
  if (value.length > LOCAL_QUERY_TABLE_MAX_COLUMNS) {
    throw new ToolInputError(
      `columns must have at most ${LOCAL_QUERY_TABLE_MAX_COLUMNS} items`
    )
  }
  return value.map((entry) => parseName(entry, "columns entry"))
}

function parseFilterValue(value: unknown, label: string): Scalar {
  if (value === null) return null
  if (typeof value === "boolean") return value
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new ToolInputError(`${label} must be a finite number`)
    return value
  }
  if (typeof value === "string") {
    if (value.length > MAX_FILTER_VALUE_CHARS) {
      throw new ToolInputError(
        `${label} must be at most ${MAX_FILTER_VALUE_CHARS} characters`
      )
    }
    return value
  }
  throw new ToolInputError(`${label} must be a string, number, boolean or null`)
}

function parseFilterOp(value: unknown): LocalQueryFilterOp {
  if (value === undefined || value === null) return "eq"
  if (typeof value !== "string") throw new ToolInputError("filters op must be a string")
  const op = FILTER_OP_ALIASES[value.trim().toLowerCase()]
  if (!op) {
    throw new ToolInputError(
      `filters op must be one of: ${LOCAL_QUERY_TABLE_FILTER_OPS.join(", ")}`
    )
  }
  return op
}

function assertFilterValueForOp(op: LocalQueryFilterOp, value: Scalar): void {
  if (value === null && op !== "eq" && op !== "ne") {
    throw new ToolInputError("filters with lt, lte, gt or gte need a non-null value")
  }
}

function parseFilters(input: Record<string, unknown>): FilterSpec[] {
  if (!hasPresent(input, "filters")) return []
  const value = input.filters

  // Shorthand object form: { columnName: value, ... } means equality.
  if (isPlainObject(value)) {
    const entries = Object.entries(value)
    if (entries.length > LOCAL_QUERY_TABLE_MAX_FILTERS) {
      throw new ToolInputError(
        `filters must have at most ${LOCAL_QUERY_TABLE_MAX_FILTERS} entries`
      )
    }
    return entries.map(([column, entryValue]) => {
      const name = parseName(column, "filters column")
      const parsed = parseFilterValue(entryValue, "filters value")
      assertFilterValueForOp("eq", parsed)
      return { column: name, op: "eq" as const, value: parsed }
    })
  }

  if (!Array.isArray(value)) {
    throw new ToolInputError("filters must be a list of filter objects or an object of equality values")
  }
  if (value.length > LOCAL_QUERY_TABLE_MAX_FILTERS) {
    throw new ToolInputError(
      `filters must have at most ${LOCAL_QUERY_TABLE_MAX_FILTERS} items`
    )
  }
  return value.map((entry, index) => {
    const label = `filters[${index}]`
    if (!isPlainObject(entry)) throw new ToolInputError(`${label} must be an object`)
    assertClosedKeys(entry, new Set(["column", "op", "value", "equals"]), label)
    const column = parseName(entry.column, `${label}.column`)
    const op = parseFilterOp(entry.op)
    let filterValue: unknown
    if (Object.hasOwn(entry, "value")) filterValue = entry.value
    else if (Object.hasOwn(entry, "equals")) filterValue = entry.equals
    else throw new ToolInputError(`${label}.value is required`)
    const parsed = parseFilterValue(filterValue, `${label}.value`)
    assertFilterValueForOp(op, parsed)
    return { column, op, value: parsed }
  })
}

function parseAggregate(input: Record<string, unknown>): AggregateSpec | undefined {
  if (!hasPresent(input, "aggregate")) return undefined
  const value = input.aggregate
  if (!isPlainObject(value)) throw new ToolInputError("aggregate must be an object")
  assertClosedKeys(value, new Set(["fn", "column", "groupBy"]), "aggregate")
  if (typeof value.fn !== "string") throw new ToolInputError("aggregate.fn is required")
  const fn = value.fn.trim().toLowerCase()
  if (!(LOCAL_QUERY_TABLE_AGGREGATES as readonly string[]).includes(fn)) {
    throw new ToolInputError(
      `aggregate.fn must be one of: ${LOCAL_QUERY_TABLE_AGGREGATES.join(", ")}`
    )
  }
  const aggregateFn = fn as LocalQueryAggregateFn
  let column: string | undefined
  if (hasPresent(value, "column")) {
    column = parseName(value.column, "aggregate.column")
  } else if (aggregateFn !== "count") {
    throw new ToolInputError(`aggregate.column is required for ${aggregateFn}`)
  }

  let groupBy: string[] = []
  if (hasPresent(value, "groupBy")) {
    const raw = value.groupBy
    const list = typeof raw === "string" ? [raw] : raw
    if (!Array.isArray(list)) {
      throw new ToolInputError("aggregate.groupBy must be a column name or a list of column names")
    }
    if (list.length < 1 || list.length > LOCAL_QUERY_TABLE_MAX_GROUP_COLUMNS) {
      throw new ToolInputError(
        `aggregate.groupBy must have between 1 and ${LOCAL_QUERY_TABLE_MAX_GROUP_COLUMNS} items`
      )
    }
    groupBy = list.map((entry) => parseName(entry, "aggregate.groupBy entry"))
  }
  return { fn: aggregateFn, ...(column !== undefined ? { column } : {}), groupBy }
}

/** Join known names for an error message, bounded so it stays readable. */
function listKnown(names: readonly string[]): string {
  const shown = names.slice(0, MAX_KNOWN_LISTED).join(", ")
  return names.length > MAX_KNOWN_LISTED ? `${shown}, …` : shown
}

/**
 * Resolve a caller-supplied name against the known names of the opened
 * file. Exact match wins; otherwise a unique case-insensitive match is
 * accepted and canonicalised. Anything else is rejected with the list of
 * known names, so an injection-shaped name is simply an unknown name.
 */
function resolveKnownName(
  raw: string,
  known: readonly string[],
  label: "column" | "table"
): string {
  const exact = known.find((name) => name === raw)
  if (exact !== undefined) return exact
  const folded = raw.toLowerCase()
  const matches = known.filter((name) => name.toLowerCase() === folded)
  if (matches.length === 1) return matches[0]!
  if (matches.length > 1) {
    throw new ToolInputError(
      `${label} "${raw}" is ambiguous; known ${label}s: ${listKnown(known)}`
    )
  }
  throw new ToolInputError(
    `Unknown ${label} "${raw}". Known ${label}s: ${listKnown(known)}`
  )
}

function resolveColumns(
  requested: readonly string[] | undefined,
  known: readonly string[],
  label: string
): string[] {
  if (known.length > LOCAL_QUERY_TABLE_MAX_COLUMNS) {
    throw new ToolInputError(
      `${label} has too many columns to query (maximum ${LOCAL_QUERY_TABLE_MAX_COLUMNS})`
    )
  }
  const resolved = (requested ?? known).map((name) =>
    resolveKnownName(name, known, "column")
  )
  if (new Set(resolved).size !== resolved.length) {
    throw new ToolInputError("columns must not contain duplicates")
  }
  return resolved
}

function resolveFilterSpecs(
  filters: readonly FilterSpec[],
  known: readonly string[]
): ResolvedFilter[] {
  return filters.map((filter) => ({
    column: resolveKnownName(filter.column, known, "column"),
    op: filter.op,
    value: filter.value,
  }))
}

function resolveAggregateSpec(
  aggregate: AggregateSpec | undefined,
  known: readonly string[]
): ResolvedAggregate | undefined {
  if (!aggregate) return undefined
  const groupBy = aggregate.groupBy.map((name) =>
    resolveKnownName(name, known, "column")
  )
  if (new Set(groupBy).size !== groupBy.length) {
    throw new ToolInputError("aggregate.groupBy must not contain duplicates")
  }
  return {
    fn: aggregate.fn,
    ...(aggregate.column !== undefined
      ? { column: resolveKnownName(aggregate.column, known, "column") }
      : {}),
    groupBy,
  }
}

function resolveQuery(
  rawColumns: readonly string[] | undefined,
  filters: readonly FilterSpec[],
  aggregate: AggregateSpec | undefined,
  known: readonly string[]
): ResolvedQuery {
  return {
    columns: aggregate ? [] : resolveColumns(rawColumns, known, "The table"),
    filters: resolveFilterSpecs(filters, known),
    ...(aggregate ? { aggregate: resolveAggregateSpec(aggregate, known)! } : {}),
  }
}

/** Numeric interpretation of a cell/value, or null when it is not finite-numeric. */
function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value === "bigint") {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) &&
      value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : null
  }
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) return null
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

interface CollectorState {
  valueTruncated: boolean
}

function normalizeCell(value: unknown, state: CollectorState): unknown {
  if (value === undefined || value === null) return null
  if (typeof value === "string") {
    if (value.length > LOCAL_QUERY_TABLE_MAX_VALUE_CHARS) {
      state.valueTruncated = true
      return value.slice(0, LOCAL_QUERY_TABLE_MAX_VALUE_CHARS)
    }
    return value
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value === "bigint") {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) &&
      value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value.toString()
  }
  if (typeof value === "boolean") return value
  if (value instanceof Uint8Array) return { $bytes: value.byteLength }
  return null
}

/**
 * Compare one CSV cell against a structured filter. This is the in-memory
 * counterpart of the parameterized SQL generated for SQLite:
 * - a null filter value tests for a missing/null cell (`eq`/`ne` only),
 * - a missing cell never matches a non-null comparison (SQL-like),
 * - numeric filter values compare numerically when the cell parses as a
 *   finite number and never match otherwise (except `ne`),
 * - boolean filters match the cell text `true`/`false` (or `1`/`0`),
 * - string filters match exactly for `eq`/`ne`; ordering compares
 *   numerically when both sides are numeric strings, else lexicographically.
 */
function csvCellMatches(cell: string | null, filter: ResolvedFilter): boolean {
  const { op, value } = filter
  if (value === null) return op === "eq" ? cell === null : cell !== null
  if (cell === null) return false

  if (typeof value === "number") {
    const numeric = toFiniteNumber(cell)
    if (numeric === null) return op === "ne"
    switch (op) {
      case "eq": return numeric === value
      case "ne": return numeric !== value
      case "lt": return numeric < value
      case "lte": return numeric <= value
      case "gt": return numeric > value
      case "gte": return numeric >= value
    }
  }
  if (typeof value === "boolean") {
    const lowered = cell.trim().toLowerCase()
    const truthy = lowered === "true" || lowered === "1"
    const falsy = lowered === "false" || lowered === "0"
    const equal = value ? truthy : falsy
    if (op === "eq") return equal
    if (op === "ne") return !equal
    return false
  }
  // String filter value.
  if (op === "eq") return cell === value
  if (op === "ne") return cell !== value
  const cellNumber = toFiniteNumber(cell)
  const valueNumber = toFiniteNumber(value)
  if (cellNumber !== null && valueNumber !== null) {
    switch (op) {
      case "lt": return cellNumber < valueNumber
      case "lte": return cellNumber <= valueNumber
      case "gt": return cellNumber > valueNumber
      case "gte": return cellNumber >= valueNumber
      default: return false
    }
  }
  switch (op) {
    case "lt": return cell < value
    case "lte": return cell <= value
    case "gt": return cell > value
    case "gte": return cell >= value
    default: return false
  }
}

interface GroupAccumulator {
  keyValues: RawCell[]
  rows: number
  nonNull: number
  numericCount: number
  numericSum: number
  hasBest: boolean
  best: unknown
}

interface Collector {
  scannedRows: number
  /** True once a (limit + 1)-th matching row was seen in row mode. */
  peekFull: boolean
  state: CollectorState
  process(row: RawRow): void
  finish(): {
    rows: Array<Record<string, unknown>>
    columns: string[]
    limitTruncated: boolean
  }
}

function groupKeyPart(value: RawCell): string {
  if (value === undefined || value === null) return "null:"
  if (value instanceof Uint8Array) return `blob:${Buffer.from(value).toString("base64")}`
  return `${typeof value}:${String(value)}`
}

/**
 * The shared query engine over source rows. CSV rows arrive unfiltered, so
 * filters are applied here; SQLite rows arrive already filtered by its
 * parameterized WHERE clause (`applyFilters: false`) and only projection /
 * aggregation happen here. Aggregation is computed in this engine (over at
 * most the scanned-row cap of source rows) so CSV and SQLite behave alike.
 */
function makeCollector(
  resolved: ResolvedQuery,
  limit: number,
  applyFilters: boolean
): Collector {
  const state: CollectorState = { valueTruncated: false }
  const groups = new Map<string, GroupAccumulator>()
  const outRows: Array<Record<string, unknown>> = []
  const aggregate = resolved.aggregate

  // The aggregate output column is always a plain value column; pick a name
  // that cannot collide with a group-by column also named "value".
  let aggregateAlias = "value"
  if (aggregate) {
    for (const candidate of ["value", "aggregate", "aggregateValue"]) {
      if (!aggregate.groupBy.includes(candidate)) {
        aggregateAlias = candidate
        break
      }
    }
  }

  const collector: Collector = {
    scannedRows: 0,
    peekFull: false,
    state,
    process(row: RawRow): void {
      collector.scannedRows += 1
      if (applyFilters) {
        for (const filter of resolved.filters) {
          const cell = row[filter.column]
          const cellString = cell === undefined || cell === null ? null : String(cell)
          if (!csvCellMatches(cellString, filter)) return
        }
      }

      if (!aggregate) {
        if (outRows.length > limit) return
        const projected: Record<string, unknown> = {}
        for (const column of resolved.columns) {
          projected[column] = normalizeCell(row[column], state)
        }
        outRows.push(projected)
        if (outRows.length > limit) collector.peekFull = true
        return
      }

      const keyValues = aggregate.groupBy.map((column) => row[column] ?? null)
      const key = keyValues.map(groupKeyPart).join("\u0000")
      let group = groups.get(key)
      if (!group) {
        group = {
          keyValues,
          rows: 0,
          nonNull: 0,
          numericCount: 0,
          numericSum: 0,
          hasBest: false,
          best: undefined,
        }
        groups.set(key, group)
      }
      group.rows += 1
      if (aggregate.column === undefined) return
      const value = row[aggregate.column] ?? null
      if (value !== null) group.nonNull += 1
      const numeric = toFiniteNumber(value)
      if (numeric !== null) {
        group.numericCount += 1
        group.numericSum += numeric
      }
      if ((aggregate.fn === "min" || aggregate.fn === "max") && value !== null &&
        !(value instanceof Uint8Array)) {
        if (!group.hasBest) {
          group.hasBest = true
          group.best = value
        } else {
          const bestNumeric = toFiniteNumber(group.best)
          const candidateNumeric = toFiniteNumber(value)
          let candidateWins: boolean
          if (bestNumeric !== null && candidateNumeric !== null) {
            candidateWins = aggregate.fn === "min"
              ? candidateNumeric < bestNumeric
              : candidateNumeric > bestNumeric
          } else {
            const candidateText = String(value)
            const bestText = String(group.best)
            candidateWins = aggregate.fn === "min"
              ? candidateText < bestText
              : candidateText > bestText
          }
          if (candidateWins) group.best = value
        }
      }
    },
    finish(): {
      rows: Array<Record<string, unknown>>
      columns: string[]
      limitTruncated: boolean
    } {
      if (!aggregate) {
        collector.peekFull = outRows.length > limit
        return {
          rows: outRows.slice(0, limit),
          columns: [...resolved.columns],
          limitTruncated: collector.peekFull,
        }
      }
      // An ungrouped aggregate over an empty set still yields one row
      // (count 0, other functions null), matching SQL aggregate semantics.
      const groupList = groups.size > 0
        ? [...groups.values()]
        : aggregate.groupBy.length === 0
          ? [{
              keyValues: [],
              rows: 0,
              nonNull: 0,
              numericCount: 0,
              numericSum: 0,
              hasBest: false,
              best: undefined,
            } satisfies GroupAccumulator]
          : []
      const all = groupList.map((group) => {
        const out: Record<string, unknown> = {}
        aggregate.groupBy.forEach((column, index) => {
          out[column] = normalizeCell(group.keyValues[index], state)
        })
        let value: unknown
        switch (aggregate.fn) {
          case "count":
            value = aggregate.column === undefined ? group.rows : group.nonNull
            break
          case "sum":
            value = group.numericCount > 0 ? group.numericSum : null
            break
          case "avg":
            value = group.numericCount > 0
              ? group.numericSum / group.numericCount
              : null
            break
          case "min":
          case "max": {
            if (!group.hasBest) value = null
            else {
              const numeric = toFiniteNumber(group.best)
              value = numeric !== null ? numeric : normalizeCell(group.best, state)
            }
            break
          }
        }
        out[aggregateAlias] = value
        return out
      })
      return {
        rows: all.slice(0, limit),
        columns: [...aggregate.groupBy, aggregateAlias],
        limitTruncated: all.length > limit,
      }
    },
  }
  return collector
}

/**
 * Bounded CSV row parser: a single forward pass over the already
 * byte-capped text, yielding one row at a time so the caller can stop at
 * the scan cap without parsing the rest. Handles quoted fields (commas,
 * quotes doubled as `""`, and newlines inside quotes) and CRLF/CR/LF row
 * endings. An unterminated quote at end of input is a malformed-file error.
 */
function* csvRows(
  text: string,
  delimiter: string
): Generator<string[]> {
  let field = ""
  let row: string[] = []
  let inQuotes = false
  let fieldQuoted = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!
    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"'
          index += 1
        } else {
          inQuotes = false
        }
      } else {
        field += char
      }
      continue
    }
    if (char === '"' && field === "" && !fieldQuoted) {
      inQuotes = true
      fieldQuoted = true
    } else if (char === delimiter) {
      row.push(field)
      field = ""
      fieldQuoted = false
    } else if (char === "\r" || char === "\n") {
      if (char === "\r" && text[index + 1] === "\n") index += 1
      row.push(field)
      field = ""
      fieldQuoted = false
      const completed = row
      row = []
      yield completed
    } else {
      field += char
    }
  }
  if (inQuotes) throw new ToolInputError("The CSV file is malformed (unterminated quoted field)")
  if (field !== "" || row.length > 0 || fieldQuoted) {
    row.push(field)
    yield row
  }
}

function isBlankRow(row: readonly string[]): boolean {
  return row.length === 1 && row[0] === ""
}

/** Derive a display table label for a CSV file from its file name stem. */
function csvTableLabel(displayName: string, requested: string | undefined): string {
  if (requested !== undefined) {
    if (!SAFE_IDENTIFIER.test(requested)) {
      throw new ToolInputError("table must be a simple identifier for a CSV file")
    }
    return requested
  }
  const stem = path.basename(displayName).replace(/\.[^.]*$/, "")
  const sanitized = stem.replace(/[^A-Za-z0-9_]/g, "_").replace(/^_+|_+$/g, "")
  if (!sanitized) return "csv"
  return /^[0-9]/.test(sanitized) ? `t_${sanitized}` : sanitized
}

interface QueryRequest {
  mode: "query" | "describe"
  table?: string
  rawColumns?: string[]
  filters: FilterSpec[]
  aggregate?: AggregateSpec
  limit: number
}

function queryCsv(
  bytes: Buffer,
  delimiter: string,
  displayName: string,
  request: QueryRequest,
  isPastDeadline: () => boolean,
  assertNotPastDeadline: () => void
): BranchOutcome {
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    throw new ToolInputError("The CSV file is not valid UTF-8 text")
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  if (text.includes("\0")) {
    throw new ToolInputError("The CSV file is malformed (binary content)")
  }

  const rows = csvRows(text, delimiter)
  let header: string[] | undefined
  let rawRowNumber = 0
  try {
    for (;;) {
      const next = rows.next()
      if (next.done) break
      rawRowNumber += 1
      if (isBlankRow(next.value)) continue
      header = next.value
      break
    }
  } catch (error) {
    if (error instanceof ToolInputError) throw error
    throw new ToolInputError("The CSV file is malformed")
  }
  if (!header) {
    throw new ToolInputError("The CSV file is empty or has no header row")
  }
  const headers = header.map((name) => name.trim())
  if (headers.length > LOCAL_QUERY_TABLE_MAX_COLUMNS) {
    throw new ToolInputError(
      `The CSV file has too many columns (maximum ${LOCAL_QUERY_TABLE_MAX_COLUMNS})`
    )
  }
  if (headers.some((name) => name === "")) {
    throw new ToolInputError("The CSV header row contains an empty column name")
  }
  if (new Set(headers).size !== headers.length) {
    throw new ToolInputError("The CSV header row contains duplicate column names")
  }

  const table = csvTableLabel(displayName, request.table)
  if (request.mode === "describe") {
    return {
      table,
      tables: [{
        name: table,
        type: "table",
        columns: headers.map((name) => ({ name, type: null })),
      }],
      columns: [],
      rows: [],
      scannedRows: 0,
      limitTruncated: false,
      scanTruncated: false,
      timedOut: false,
      valueTruncated: false,
    }
  }

  assertNotPastDeadline()
  const resolved = resolveQuery(request.rawColumns, request.filters, request.aggregate, headers)
  const collector = makeCollector(resolved, request.limit, true)

  let scanTruncated = false
  let timedOut = false
  for (;;) {
    let next: IteratorResult<string[]>
    try {
      next = rows.next()
    } catch (error) {
      if (error instanceof ToolInputError) throw error
      throw new ToolInputError("The CSV file is malformed")
    }
    if (next.done) break
    rawRowNumber += 1
    const cells = next.value
    if (isBlankRow(cells)) continue
    if (collector.scannedRows >= LOCAL_QUERY_TABLE_MAX_SCAN_ROWS) {
      scanTruncated = true
      break
    }
    if (rawRowNumber % 25 === 0 && isPastDeadline()) {
      timedOut = true
      break
    }
    if (cells.length > headers.length) {
      throw new ToolInputError(
        `The CSV file is malformed (a row near row ${rawRowNumber} has more fields than the header)`
      )
    }
    const row: RawRow = {}
    headers.forEach((name, index) => {
      row[name] = index < cells.length ? cells[index]! : null
    })
    collector.process(row)
    if (collector.peekFull) break
  }

  const finished = collector.finish()
  return {
    table,
    columns: finished.columns,
    rows: finished.rows,
    scannedRows: collector.scannedRows,
    limitTruncated: finished.limitTruncated,
    scanTruncated,
    timedOut,
    valueTruncated: collector.state.valueTruncated,
  }
}

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

type SqliteModuleShape = {
  DatabaseSync?: unknown
  default?: { DatabaseSync?: unknown }
}
type SqliteCtor = new (
  path: string,
  options?: Record<string, unknown>
) => DatabaseSync

const SQLITE_UNSUPPORTED_MESSAGE =
  "SQLite tables need Node's built-in node:sqlite module with enforced read-only opening and PRAGMA table_list support, " +
  "which is not available in this runtime. No package will be installed."

function unsupportedSqlite(): HomeToolError {
  return new HomeToolError("unsupported", SQLITE_UNSUPPORTED_MESSAGE)
}

/**
 * Capability-probe a DatabaseSync constructor on throwaway in-memory
 * databases (never on user data): the runtime must (a) provide
 * `PRAGMA table_list`, which distinguishes real tables from views, virtual
 * tables and shadow tables, and (b) actually enforce `readOnly: true`.
 * Anything less is reported honestly as `unsupported` by the caller —
 * CSV queries never touch this path and keep working. The minimum
 * supported runtime (Node 22.18) provides both; this probe exists for
 * runtimes whose node:sqlite is older or differently built.
 */
export function probeSqliteCtor(ctor: SqliteCtor): boolean {
  let writable: DatabaseSync | undefined
  try {
    writable = new ctor(":memory:")
    writable.exec("CREATE TABLE local_query_table_probe(x)")
    const rows = writable.prepare("PRAGMA table_list").all() as unknown as
      Array<Record<string, unknown>>
    if (!rows.some((row) =>
      row.name === "local_query_table_probe" && row.type === "table")) {
      return false
    }
  } catch {
    return false
  } finally {
    try {
      writable?.close()
    } catch {
      // Probe cleanup is best-effort.
    }
  }

  let readOnlyDb: DatabaseSync | undefined
  try {
    readOnlyDb = new ctor(":memory:", { open: true, readOnly: true })
    let enforced = false
    try {
      readOnlyDb.exec("CREATE TABLE local_query_table_probe(x)")
    } catch {
      enforced = true
    }
    return enforced
  } catch {
    return false
  } finally {
    try {
      readOnlyDb?.close()
    } catch {
      // Probe cleanup is best-effort.
    }
  }
}

/**
 * Load Node's built-in SQLite module on demand. It is a capability of the
 * runtime, not a package: when the module (or its DatabaseSync export, or
 * the probed read-only/table_list capabilities) is unavailable the tool
 * reports `unsupported` and never installs anything.
 */
async function loadSqliteCtor(): Promise<SqliteCtor> {
  let mod: SqliteModuleShape
  try {
    mod = (await import("node:sqlite")) as unknown as SqliteModuleShape
  } catch {
    throw unsupportedSqlite()
  }
  const ctor = mod.DatabaseSync ?? mod.default?.DatabaseSync
  if (typeof ctor !== "function") throw unsupportedSqlite()
  const sqliteCtor = ctor as SqliteCtor
  if (!probeSqliteCtor(sqliteCtor)) throw unsupportedSqlite()
  return sqliteCtor
}

async function querySqlite(
  bytes: Buffer,
  request: QueryRequest,
  isPastDeadline: () => boolean,
  assertNotPastDeadline: () => void
): Promise<BranchOutcome> {
  const DatabaseSyncCtor = await loadSqliteCtor()
  assertNotPastDeadline()

  // The workspace layer hands us bytes, not a path, so stage a private
  // copy (0700 directory, 0600 file, exclusive create) and open it
  // read-only. The staged copy and its directory are always removed.
  let dir: string | undefined
  let db: DatabaseSync | undefined
  try {
    try {
      dir = await mkdtemp(
        path.join(os.tmpdir(), `ofi-local-query-table-${process.pid}-`)
      )
      await chmod(dir, 0o700).catch(() => {})
      const stagedPath = path.join(dir, "staged.db")
      await writeFile(stagedPath, bytes, { mode: 0o600, flag: "wx" })
      // Read-only is mandatory and probed above. Extension loading is
      // disabled under both option spellings (allowExtension on newer
      // Node, enableLoadExtension on Node 22); runtimes ignore option
      // keys they do not know, and the hardening below re-asserts the
      // settings through the methods/pragmas each runtime does have.
      db = new DatabaseSyncCtor(stagedPath, {
        open: true,
        readOnly: true,
        allowExtension: false,
        enableLoadExtension: false,
      })
    } catch (error) {
      if (error instanceof HomeToolError) throw error
      throw new HomeToolError("invalid", "That file is not a readable SQLite database")
    }
    // Feature-detected hardening, applied before any user schema is read:
    // defensive mode where the runtime has it (absent on Node 22.18),
    // extension loading off where the method exists, and trusted_schema
    // OFF so schema objects (views/triggers/functions from a hostile file)
    // cannot smuggle executable SQL functions into this connection. We
    // never read views or virtual tables, but defence in depth costs
    // nothing; each step is best-effort "as the native options permit".
    try {
      if (typeof db.enableDefensive === "function") db.enableDefensive(true)
    } catch {
      // Defensive mode is best-effort hardening on top of read-only open.
    }
    try {
      if (typeof db.enableLoadExtension === "function") {
        db.enableLoadExtension(false)
      }
    } catch {
      // Extension loading was disabled at construction where supported.
    }
    try {
      const trusted = db.prepare("PRAGMA trusted_schema").all() as unknown as
        Array<Record<string, unknown>>
      if (trusted.length > 0) db.exec("PRAGMA trusted_schema = OFF")
    } catch {
      // Older runtimes without the pragma have no trusted-schema concept
      // to switch off; the read-only, no-views/no-virtuals rules remain.
    }

    // Real tables only, taken from PRAGMA table_list: sqlite_master's
    // type='table' also matches virtual tables (CREATE VIRTUAL TABLE),
    // while table_list distinguishes 'table' from 'view', 'virtual' and
    // 'shadow'. This tool never reads views, virtual tables, or the
    // shadow tables backing them (fts5/rtree internal storage), so none
    // of those are queryable or describable here. Only the main schema
    // counts, and internal sqlite_* tables (sqlite_sequence, ...) are
    // excluded. As belt-and-braces on top of the pragma's own types, any
    // would-be shadow of a virtual table (<virtual>_<suffix>) is also
    // excluded should a build ever report shadows as plain tables.
    interface TableListRow { schema: unknown; name: unknown; type: unknown }
    let tableRows: TableListRow[]
    try {
      tableRows = db.prepare("PRAGMA table_list").all() as unknown as
        TableListRow[]
    } catch {
      throw new HomeToolError("invalid", "That file is not a readable SQLite database")
    }
    const virtualNames: string[] = []
    for (const row of tableRows) {
      if (row.schema === "main" && row.type === "virtual" &&
        typeof row.name === "string") {
        virtualNames.push(row.name)
      }
    }
    const knownTables: Array<{ name: string; type: "table" }> = []
    for (const row of tableRows) {
      if (row.schema !== "main" || row.type !== "table" ||
        typeof row.name !== "string" || row.name.startsWith("sqlite_")) {
        continue
      }
      const candidateName: string = row.name
      if (virtualNames.some((virtual) => candidateName.startsWith(`${virtual}_`))) {
        continue
      }
      knownTables.push({ name: candidateName, type: "table" })
    }
    knownTables.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    const readColumns = (tableName: string): DescribeColumn[] => {
      let pragmaRows: Array<Record<string, unknown>>
      try {
        pragmaRows = db!
          .prepare(`PRAGMA table_info(${quoteIdentifier(tableName)})`)
          .all() as unknown as Array<Record<string, unknown>>
      } catch {
        throw new HomeToolError("invalid", "That SQLite database could not be read")
      }
      const columns: DescribeColumn[] = []
      for (const row of pragmaRows) {
        if (typeof row.name !== "string") continue
        columns.push({
          name: row.name,
          type: typeof row.type === "string" && row.type !== "" ? row.type : null,
          notNull: row.notnull === 1 || row.notnull === true,
          pk: typeof row.pk === "number" && row.pk > 0,
        })
      }
      return columns
    }

    if (request.mode === "describe") {
      let selected = knownTables
      if (request.table !== undefined) {
        const canonical = resolveKnownName(
          request.table,
          knownTables.map((entry) => entry.name),
          "table"
        )
        selected = knownTables.filter((entry) => entry.name === canonical)
      }
      const MAX_DESCRIBED_TABLES = 100
      const truncated = selected.length > MAX_DESCRIBED_TABLES
      const tables = selected
        .slice(0, MAX_DESCRIBED_TABLES)
        .map((entry) => ({
          name: entry.name,
          type: entry.type,
          columns: readColumns(entry.name),
        }))
      return {
        table: request.table !== undefined
          ? resolveKnownName(
              request.table,
              knownTables.map((entry) => entry.name),
              "table"
            )
          : null,
        tables,
        columns: [],
        rows: [],
        scannedRows: 0,
        limitTruncated: false,
        scanTruncated: truncated,
        timedOut: false,
        valueTruncated: false,
      }
    }

    // Resolve the table: an explicit name must be a known real table, and
    // an omitted name is only accepted when there is exactly one.
    let tableName: string
    if (request.table !== undefined) {
      tableName = resolveKnownName(
        request.table,
        knownTables.map((entry) => entry.name),
        "table"
      )
    } else if (knownTables.length === 1) {
      tableName = knownTables[0]!.name
    } else if (knownTables.length === 0) {
      throw new ToolInputError("The SQLite database has no tables to query")
    } else {
      throw new ToolInputError(
        `table is required; known tables: ${listKnown(knownTables.map((entry) => entry.name))}`
      )
    }

    const knownColumns = readColumns(tableName).map((column) => column.name)
    if (knownColumns.length === 0) {
      throw new ToolInputError("That table has no readable columns")
    }
    if (knownColumns.length > LOCAL_QUERY_TABLE_MAX_COLUMNS) {
      throw new ToolInputError(
        `That table has too many columns to query (maximum ${LOCAL_QUERY_TABLE_MAX_COLUMNS})`
      )
    }
    const resolved = resolveQuery(
      request.rawColumns,
      request.filters,
      request.aggregate,
      knownColumns
    )
    assertNotPastDeadline()

    // Deterministic source order for plain tables: rowid order. WITHOUT
    // ROWID tables (always real tables here) keep their natural scan order.
    let orderBy = ""
    {
      let declaration: unknown
      try {
        const row = db
          .prepare("SELECT sql FROM sqlite_master WHERE name = ?")
          .get(tableName) as Record<string, unknown> | undefined
        declaration = row?.sql
      } catch {
        declaration = undefined
      }
      if (typeof declaration !== "string" || !/without\s+rowid/i.test(declaration)) {
        orderBy = " ORDER BY rowid"
      }
    }

    // Build the SELECT from allowlisted identifiers only. Every filter
    // value is a bound parameter (`?`); no caller text reaches the SQL
    // string itself.
    const whereClauses: string[] = []
    const params: Array<string | number> = []
    for (const filter of resolved.filters) {
      const columnSql = quoteIdentifier(filter.column)
      if (filter.value === null) {
        whereClauses.push(
          filter.op === "ne" ? `${columnSql} IS NOT NULL` : `${columnSql} IS NULL`
        )
      } else {
        whereClauses.push(`${columnSql} ${FILTER_OP_SQL[filter.op]} ?`)
        params.push(typeof filter.value === "boolean" ? (filter.value ? 1 : 0) : filter.value)
      }
    }

    const aggregate = resolved.aggregate
    const selectColumns = aggregate
      ? [...new Set([
          ...aggregate.groupBy,
          ...(aggregate.column !== undefined ? [aggregate.column] : []),
        ])]
      : resolved.columns
    if (selectColumns.length === 0) {
      // count(*) with no group-by and no column: select a constant.
      selectColumns.push(resolved.columns[0] ?? knownColumns[0]!)
    }
    const selectList = selectColumns
      .map((column) => `${quoteIdentifier(column)} AS ${quoteIdentifier(column)}`)
      .join(", ")
    const whereSql = whereClauses.length ? ` WHERE ${whereClauses.join(" AND ")}` : ""
    const sqlLimit = aggregate
      ? LOCAL_QUERY_TABLE_MAX_SCAN_ROWS + 1
      : request.limit + 1
    const sql =
      `SELECT ${selectList} FROM ${quoteIdentifier(tableName)}${whereSql}${orderBy} LIMIT ?`

    const collector = makeCollector(resolved, request.limit, false)
    let scanTruncated = false
    let timedOut = false
    try {
      const statement = db.prepare(sql)
      try {
        // Feature-detected: present on Node 22.18+, absent on some older
        // builds, whose lossy number results degrade gracefully.
        if (typeof statement.setReadBigInts === "function") {
          statement.setReadBigInts(true)
        }
      } catch {
        // Older runtimes without readBigInts still return usable numbers.
      }
      const iterator = statement.iterate(...params, sqlLimit) as unknown as
        Iterator<Record<string, unknown>> & {
          return?: (value?: unknown) => IteratorResult<Record<string, unknown>>
        }
      try {
        for (;;) {
          if (aggregate && collector.scannedRows >= LOCAL_QUERY_TABLE_MAX_SCAN_ROWS) {
            const peek = iterator.next()
            scanTruncated = !peek.done
            break
          }
          if (collector.scannedRows > 0 && collector.scannedRows % 25 === 0 &&
            isPastDeadline()) {
            timedOut = true
            break
          }
          const step = iterator.next()
          if (step.done) break
          collector.process(step.value as RawRow)
          if (collector.peekFull) break
        }
      } finally {
        try {
          iterator.return?.()
        } catch {
          // Closing the cursor is best-effort; the database close follows.
        }
      }
    } catch (error) {
      if (error instanceof HomeToolError || error instanceof ToolInputError) throw error
      throw new HomeToolError("invalid", "That SQLite database could not be read")
    }

    const finished = collector.finish()
    return {
      table: tableName,
      columns: finished.columns,
      rows: finished.rows,
      scannedRows: collector.scannedRows,
      limitTruncated: finished.limitTruncated,
      scanTruncated,
      timedOut,
      valueTruncated: collector.state.valueTruncated,
    }
  } finally {
    try {
      db?.close()
    } catch {
      // Already closed; removal below still runs.
    }
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }
}

function detectFormat(
  displayName: string,
  file: string,
  bytes: Buffer,
  requested: "csv" | "sqlite" | undefined
): "csv" | "sqlite" {
  if (requested) return requested
  const candidates = [displayName.toLowerCase(), file.toLowerCase()]
  for (const candidate of candidates) {
    if (/\.(sqlite3|sqlite|db)$/.test(candidate)) return "sqlite"
    if (/\.(csv|tsv)$/.test(candidate)) return "csv"
  }
  const head = bytes.subarray(0, SQLITE_MAGIC.length).toString("latin1")
  if (head === SQLITE_MAGIC) return "sqlite"
  return "csv"
}

function extensionDelimiter(displayName: string, file: string): string {
  const candidate = `${displayName} ${file}`.toLowerCase()
  return /\.tsv(\s|$)/.test(candidate) ? "\t" : ","
}

function displayNameFrom(openedName: unknown, file: string): string {
  if (typeof openedName === "string" && openedName.trim()) {
    const base = openedName.trim().split(/[\\/]/).pop() ?? ""
    if (base && !/[\x00-\x1f\x7f]/.test(base)) return base.slice(0, MAX_FILE_LENGTH)
  }
  return file.split("/").pop() ?? file
}

const RESULT_SIZE_WARNING =
  "Trailing results were dropped to fit the gateway result-size limit, so results may be incomplete."

function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8")
}

/**
 * Guarantee the serialized result stays below LOCAL_QUERY_TABLE_MAX_RESULT_BYTES
 * (itself below the gateway's 256 KiB cap, measured exactly as the gateway
 * measures it: UTF-8 bytes of JSON.stringify(result)). The per-row and
 * per-value bounds cannot prove this on their own — 500 rows of 100 columns
 * of 1,000-character values is megabytes of JSON — so when the assembled
 * result is too large, trailing rows are shed (keeping a prefix, in order),
 * and for `describe` trailing tables, then trailing columns of the last
 * kept table. Shedding flags the result incomplete/truncated with a
 * warning and fixes `rowCount`; it never silently looks complete.
 *
 * Sizing is done with one serialization per row/table/column (total work
 * proportional to the output once), plus an envelope overhead measured with
 * empty collections; a final measure-and-shed polish loop absorbs the few
 * bytes changed by the flag/warning text itself.
 */
function enforceResultSize(result: Record<string, unknown>): void {
  if (serializedBytes(result) <= LOCAL_QUERY_TABLE_MAX_RESULT_BYTES) return

  let shed = false
  const markShed = (): void => {
    if (shed) return
    shed = true
    result.truncated = true
    result.incomplete = true
    result.complete = false
    if (Array.isArray(result.warnings) &&
      !result.warnings.includes(RESULT_SIZE_WARNING)) {
      result.warnings.push(RESULT_SIZE_WARNING)
    }
  }

  const rows = result.rows
  if (Array.isArray(rows) && rows.length > 0) {
    const rowBytes = rows.map((row) => serializedBytes(row))
    let total = serializedBytes({ ...result, rows: [], rowCount: 0 })
    let keep = 0
    for (const bytes of rowBytes) {
      const added = bytes + (keep > 0 ? 1 : 0)
      if (total + added > LOCAL_QUERY_TABLE_MAX_RESULT_BYTES) break
      total += added
      keep += 1
    }
    if (keep < rows.length) {
      rows.length = keep
      markShed()
    }
  }

  const tables = result.tables
  if (Array.isArray(tables) && tables.length > 0) {
    const tableBytes = tables.map((table) => serializedBytes(table))
    let total = serializedBytes({ ...result, rows: [], tables: [] })
    let keep = 0
    for (const bytes of tableBytes) {
      const added = bytes + (keep > 0 ? 1 : 0)
      if (total + added > LOCAL_QUERY_TABLE_MAX_RESULT_BYTES) break
      total += added
      keep += 1
    }
    if (keep === 0) {
      // Even the first table alone overflows: keep it, but shed its
      // trailing columns until it fits.
      tables.length = 1
      const first = tables[0] as { columns?: unknown[] }
      const columns = first?.columns
      if (Array.isArray(columns) && columns.length > 0) {
        let columnTotal = serializedBytes({
          ...result,
          rows: [],
          tables: [{ ...first, columns: [] }],
        })
        let keepColumns = 0
        for (const column of columns) {
          const added = serializedBytes(column) + (keepColumns > 0 ? 1 : 0)
          if (columnTotal + added > LOCAL_QUERY_TABLE_MAX_RESULT_BYTES) break
          columnTotal += added
          keepColumns += 1
        }
        columns.length = keepColumns
      }
      markShed()
    } else if (keep < tables.length) {
      tables.length = keep
      markShed()
    }
  }

  if (Array.isArray(result.rows)) result.rowCount = result.rows.length

  // Polish: measure the actual result (flag/warning text and rowCount digit
  // changes included) and shed one trailing item at a time until it fits.
  // The prefix math above means this loop runs at most a few times; every
  // iteration strictly shrinks the result, and the envelope without
  // rows/tables is bounded well under the cap by the input bounds.
  while (serializedBytes(result) > LOCAL_QUERY_TABLE_MAX_RESULT_BYTES) {
    const currentRows = result.rows
    if (Array.isArray(currentRows) && currentRows.length > 0) {
      currentRows.pop()
      result.rowCount = currentRows.length
      markShed()
      continue
    }
    const currentTables = result.tables
    if (Array.isArray(currentTables) && currentTables.length > 0) {
      const last = currentTables[currentTables.length - 1] as
        | { columns?: unknown[] }
        | undefined
      if (Array.isArray(last?.columns) && last.columns.length > 0) {
        last.columns.pop()
      } else {
        currentTables.pop()
      }
      markShed()
      continue
    }
    break
  }
  if (Array.isArray(result.rows)) result.rowCount = result.rows.length
}

export const tool: ToolDefinition = {
  name: "local_query_table",
  title: "Query a local CSV or SQLite table",
  description:
    "Query one CSV or SQLite file shared through a granted workspace target, using only structured selections — never raw SQL. " +
    "Pass a workspace targetId and a file (a selected artifact name/id — the exact artifact:<UUID> selector form is preserved unchanged — or a relative path under that target's approved root). " +
    "For SQLite, pass table (required when the database has more than one real table) or omit it when there is exactly one; views and virtual tables are never read. " +
    "optionally select columns, apply equality/comparison filters with bound values, or compute a simple sum/count/avg/min/max, optionally grouped by one or more columns. " +
    "Use mode \"describe\" first when the tables or columns are unknown. " +
    "Reads are bounded (file size, scanned rows, returned rows and time); when a bound stops a query early the result is marked incomplete/truncated instead of looking complete. " +
    "SQLite files are opened read-only through Node's built-in node:sqlite module when the runtime provides it; nothing is installed.",
  effect: "read",
  tags: ["home"],
  inputSchema: schema(
    {
      targetId: stringProperty(
        "Id of a granted workspace target (kind workspace), as listed for this tool.",
        { minLength: 1, maxLength: MAX_TARGET_ID_LENGTH }
      ),
      file: stringProperty(
        "Selected artifact name/id shared for this caller, or a relative path under the workspace target's approved root, " +
          "for example \"sales.csv\", \"data/sales.db\", an artifact id from local_pick_file, or the exact artifact:<UUID> selector " +
          "(preserved unchanged when passed to the workspace). Absolute paths and '..' segments are rejected.",
        { minLength: 1, maxLength: MAX_FILE_LENGTH }
      ),
      format: stringProperty(
        "File format: \"csv\" or \"sqlite\". Omit to detect from the file name extension, or from the SQLite header for opaque artifact names.",
        { enum: ["csv", "sqlite"] }
      ),
      mode: stringProperty(
        "\"query\" (default) reads rows; \"describe\" only lists the known real tables and their columns (views and virtual tables are never read).",
        { enum: ["query", "describe"] }
      ),
      table: stringProperty(
        "SQLite real table name from the file (must be a known table; required when there is more than one; views/virtual tables cannot be queried). " +
          "For CSV this is only a label for the single table and must be a simple identifier when given.",
        { minLength: 1, maxLength: MAX_NAME_LENGTH }
      ),
      columns: {
        type: "array",
        description:
          "Columns to return, in order. Omit for all known columns. Names must be known columns of the table.",
        items: { type: "string", minLength: 1, maxLength: MAX_NAME_LENGTH },
        minItems: 1,
        maxItems: LOCAL_QUERY_TABLE_MAX_COLUMNS,
      },
      filters: {
        description:
          "Optional structured filters, combined with AND. Either a list of {column, op, value} objects " +
          "(op one of eq, ne, lt, lte, gt, gte; op may be omitted for eq; value is a string, number, boolean or null) " +
          "or a plain object mapping column names to equality values. Values are data only — for SQLite they are bound parameters, never SQL text.",
        anyOf: [
          {
            type: "array",
            maxItems: LOCAL_QUERY_TABLE_MAX_FILTERS,
            items: {
              type: "object",
              properties: {
                column: { type: "string", minLength: 1, maxLength: MAX_NAME_LENGTH },
                op: { enum: [...LOCAL_QUERY_TABLE_FILTER_OPS] },
                value: {},
              },
              required: ["column", "value"],
              additionalProperties: false,
            },
          },
          { type: "object", maxProperties: LOCAL_QUERY_TABLE_MAX_FILTERS },
        ],
      },
      aggregate: {
        type: "object",
        description:
          "Optional simple aggregation instead of row selection: {fn, column, groupBy}. " +
          "fn is one of sum, count, avg, min, max. column is required except for count, where omitting it counts rows. " +
          "groupBy is a column name or list of column names to group by. The aggregate result is returned in a \"value\" column.",
        properties: {
          fn: { enum: [...LOCAL_QUERY_TABLE_AGGREGATES] },
          column: { type: "string", minLength: 1, maxLength: MAX_NAME_LENGTH },
          groupBy: {
            anyOf: [
              { type: "string", minLength: 1, maxLength: MAX_NAME_LENGTH },
              {
                type: "array",
                items: { type: "string", minLength: 1, maxLength: MAX_NAME_LENGTH },
                minItems: 1,
                maxItems: LOCAL_QUERY_TABLE_MAX_GROUP_COLUMNS,
              },
            ],
          },
        },
        required: ["fn"],
        additionalProperties: false,
      },
      limit: numberProperty(
        `Maximum rows (or groups, for aggregates) to return: integer, default ${LOCAL_QUERY_TABLE_DEFAULT_LIMIT}, maximum ${LOCAL_QUERY_TABLE_MAX_LIMIT}.`,
        { integer: true, minimum: 1, maximum: LOCAL_QUERY_TABLE_MAX_LIMIT }
      ),
    },
    ["targetId", "file"]
  ),
  async run(ctx: ToolContext, input: Record<string, unknown>) {
    if (!isPlainObject(input)) throw new ToolInputError("arguments must be an object")
    // Raw SQL is never accepted, under any spelling of the idea.
    for (const key of Object.keys(input)) {
      if (["sql", "query", "where", "orderBy", "order_by"].includes(key)) {
        throw new ToolInputError(
          "raw SQL is not accepted; use structured columns, filters and aggregate instead"
        )
      }
    }
    assertClosedKeys(input, ALLOWED_INPUT_KEYS, "local_query_table")

    const targetId = str(input, "targetId", { max: MAX_TARGET_ID_LENGTH })
    const file = parseFile(input)

    const home = requireHome(ctx.home)
    const target = requireTarget(home, targetId, "workspace")
    const workspace = home.workspace
    if (!workspace || typeof workspace.open !== "function") {
      throw new HomeToolError(
        "unavailable",
        "Workspace file access is not available for that target."
      )
    }

    const mode = parseEnum(input, "mode", ["query", "describe"], "query") as
      | "query"
      | "describe"
    const format = hasPresent(input, "format")
      ? (parseEnum(input, "format", ["csv", "sqlite"]) as "csv" | "sqlite")
      : undefined
    const table = parseOptionalName(input, "table")

    if (mode === "describe") {
      for (const key of ["columns", "filters", "aggregate", "limit"]) {
        if (hasPresent(input, key)) {
          throw new ToolInputError(`${key} is not accepted with mode "describe"`)
        }
      }
    }

    const rawColumns = parseColumns(input)
    const filters = parseFilters(input)
    const aggregate = parseAggregate(input)
    if (aggregate && rawColumns !== undefined) {
      throw new ToolInputError("columns cannot be combined with aggregate")
    }
    const limit = mode === "describe"
      ? LOCAL_QUERY_TABLE_DEFAULT_LIMIT
      : num(input, "limit", {
          fallback: LOCAL_QUERY_TABLE_DEFAULT_LIMIT,
          integer: true,
          min: 1,
          max: LOCAL_QUERY_TABLE_MAX_LIMIT,
        })

    const nowFn: NowFn = () => {
      try {
        const value = typeof ctx.now === "function" ? ctx.now() : Date.now()
        return Number.isFinite(value) ? value : Date.now()
      } catch {
        return Date.now()
      }
    }
    const deadline = nowFn() + LOCAL_QUERY_TABLE_DEADLINE_MS
    const isPastDeadline = (): boolean => nowFn() > deadline
    const assertNotPastDeadline = (): void => {
      if (isPastDeadline()) {
        throw new HomeToolError("timeout", "The query timed out before reading rows.")
      }
    }

    let opened: { name: string; bytes: Buffer }
    try {
      opened = await workspace.open(target.id, file, LOCAL_QUERY_TABLE_MAX_BYTES)
    } catch (error) {
      if (error instanceof HomeToolError) throw error
      // The underlying message may contain local paths; never propagate it.
      throw new HomeToolError("unavailable", "That file is not available.")
    }
    if (!opened || typeof opened !== "object" ||
      !(opened.bytes instanceof Uint8Array)) {
      throw new HomeToolError("unavailable", "That file is not available.")
    }
    if (opened.bytes.byteLength > LOCAL_QUERY_TABLE_MAX_BYTES) {
      throw new HomeToolError(
        "too_large",
        `That file is above the ${LOCAL_QUERY_TABLE_MAX_BYTES} byte limit for this tool.`
      )
    }
    const bytes = Buffer.from(opened.bytes)
    assertNotPastDeadline()

    const displayName = displayNameFrom(opened.name, file)
    const resolvedFormat = detectFormat(displayName, file, bytes, format)
    const request: QueryRequest = {
      mode,
      ...(table !== undefined ? { table } : {}),
      ...(rawColumns !== undefined ? { rawColumns } : {}),
      filters,
      ...(aggregate ? { aggregate } : {}),
      limit,
    }

    const outcome = resolvedFormat === "sqlite"
      ? await querySqlite(bytes, request, isPastDeadline, assertNotPastDeadline)
      : queryCsv(
          bytes,
          extensionDelimiter(displayName, file),
          displayName,
          request,
          isPastDeadline,
          assertNotPastDeadline
        )

    const warnings: string[] = []
    if (outcome.limitTruncated) {
      warnings.push(
        aggregate
          ? "More groups exist beyond the returned result limit."
          : "More matching rows exist beyond the returned result limit."
      )
    }
    if (outcome.scanTruncated) {
      warnings.push(
        "The scan stopped at a scan limit, so results may be incomplete."
      )
    }
    if (outcome.timedOut) {
      warnings.push("The query stopped at the time limit, so results may be incomplete.")
    }
    if (outcome.valueTruncated) {
      warnings.push(
        `Some returned values were longer than ${LOCAL_QUERY_TABLE_MAX_VALUE_CHARS} characters and were truncated.`
      )
    }

    const truncated =
      outcome.limitTruncated || outcome.scanTruncated || outcome.timedOut
    const incomplete = truncated || outcome.valueTruncated

    const result: Record<string, unknown> = {
      targetId: target.id,
      file: displayName,
      format: resolvedFormat,
      mode,
      table: outcome.table,
      columns: outcome.columns,
      rows: outcome.rows,
      rowCount: outcome.rows.length,
      scannedRows: outcome.scannedRows,
      complete: !incomplete,
      incomplete,
      truncated,
      timedOut: outcome.timedOut,
      warnings,
    }
    if (mode === "describe") result.tables = outcome.tables ?? []
    // Final guarantee: the serialized result fits comfortably under the
    // gateway's 256 KiB cap. Shedding (when needed) flags the result
    // incomplete/truncated inside enforceResultSize.
    enforceResultSize(result)
    return result
  },
}
