import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { readdir } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, it, vi } from "vitest"
import type { ToolContext } from "../types.ts"
import { GATEWAY_MAX_RESULT_BYTES } from "../protocol.ts"
import {
  LOCAL_QUERY_TABLE_DEADLINE_MS,
  LOCAL_QUERY_TABLE_DEFAULT_LIMIT,
  LOCAL_QUERY_TABLE_MAX_BYTES,
  LOCAL_QUERY_TABLE_MAX_LIMIT,
  LOCAL_QUERY_TABLE_MAX_RESULT_BYTES,
  LOCAL_QUERY_TABLE_MAX_SCAN_ROWS,
  LOCAL_QUERY_TABLE_MAX_VALUE_CHARS,
  probeSqliteCtor,
  tool,
} from "./local-query-table.ts"

interface QueryRow {
  [column: string]: unknown
}

interface DescribeTable {
  name: string
  type: string
  columns: Array<{ name: string; type: string | null; notNull?: boolean; pk?: boolean }>
}

interface QueryResult {
  targetId: string
  file: string
  format: string
  mode: string
  table: string | null
  columns: string[]
  rows: QueryRow[]
  rowCount: number
  scannedRows: number
  complete: boolean
  incomplete: boolean
  truncated: boolean
  timedOut: boolean
  warnings: string[]
  tables?: DescribeTable[]
}

interface OpenCall {
  targetId: string
  file: string
  maxBytes: number
}

interface FileFixture {
  name?: string
  bytes: Buffer
}

function csvBytes(text: string): Buffer {
  return Buffer.from(text, "utf8")
}

function sqliteBytes(setup: string): Buffer {
  // File-backed fixtures (not DatabaseSync.serialize(), which Node 22.18
  // lacks) so this suite also runs on the minimum supported runtime.
  const dir = mkdtempSync(path.join(os.tmpdir(), "ofi-local-query-test-"))
  const file = path.join(dir, "fixture.db")
  try {
    const db = new DatabaseSync(file)
    try {
      if (setup.trim()) db.exec(setup)
    } finally {
      db.close()
    }
    return readFileSync(file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function stagedDirNames(entries: string[]): string[] {
  return entries
    .filter((entry) =>
      entry.startsWith(`ofi-local-query-table-${process.pid}-`)
    )
    .sort()
}

async function currentStagedDirs(): Promise<string[]> {
  return stagedDirNames(await readdir(os.tmpdir()))
}

function makeCtx(options: {
  files?: Record<string, FileFixture>
  openImpl?: (
    targetId: string,
    file: string,
    maxBytes: number
  ) => Promise<{ name: string; bytes: Buffer }> | { name: string; bytes: Buffer }
  now?: ToolContext["now"]
  withHome?: boolean
  withWorkspace?: boolean
} = {}): { ctx: ToolContext; openCalls: OpenCall[] } {
  const openCalls: OpenCall[] = []
  const files = options.files ?? {}
  const workspace = {
    open: async (targetId: string, file: string, maxBytes: number) => {
      openCalls.push({ targetId, file, maxBytes })
      if (options.openImpl) return options.openImpl(targetId, file, maxBytes)
      const fixture = files[file]
      if (!fixture) {
        // Deliberately leaky generic failure: the tool must wrap it.
        throw new Error(`ENOENT no such file /private/secret/path for ${file}`)
      }
      return { name: fixture.name ?? file, bytes: fixture.bytes }
    },
    publish: async () => {
      throw new Error("unused")
    },
    pick: async () => {
      throw new Error("unused")
    },
  }
  const ctx: ToolContext = {
    devices: {
      adbDevices: () => [],
      adbDevice: () => null,
      homeAssistant: () => null,
      status: () => [],
    },
    ...(options.withHome === false
      ? {}
      : {
          home: {
            targets: [
              { id: "ws1", name: "Workspace", room: "Office", kind: "workspace" as const },
              { id: "ws2", name: "Other workspace", room: "Office", kind: "workspace" as const, root: "/srv/ws2" },
              { id: "nas1", name: "NAS", room: "Office", kind: "nas" as const, root: "/srv/nas" },
            ],
            ha: {
              state: async () => {
                throw new Error("unused")
              },
              service: async () => {
                throw new Error("unused")
              },
              snapshot: async () => {
                throw new Error("unused")
              },
            },
            captureAndroid: async () => {
              throw new Error("unused")
            },
            events: () => ({ events: [], connected: false, gapSince: null }),
            ...(options.withWorkspace === false ? {} : { workspace }),
          },
        }),
    exec: async () => {
      throw new Error("unused")
    },
    fetch: globalThis.fetch,
    now: options.now ?? (() => Date.now()),
  }
  return { ctx, openCalls }
}

async function run(
  ctx: ToolContext,
  input: Record<string, unknown>
): Promise<QueryResult> {
  return (await tool.run(ctx, input)) as QueryResult
}

function incrementingNow(step = 1_000, start = 1_000): () => number {
  let current = start
  return () => {
    const value = current
    current += step
    return value
  }
}

const SALES_CSV = [
  "region,item,units,price,active",
  "north,pen,3,1.5,true",
  "south,pen,5,2.5,false",
  "north,book,2,10,true",
  "",
].join("\n")

describe("local_query_table schema", () => {
  it("advertises exact closed schema with structured filters and aggregates", () => {
    expect(tool.name).toBe("local_query_table")
    expect(tool.effect).toBe("read")
    const schema = tool.inputSchema as {
      type: string
      required: string[]
      additionalProperties: boolean
      properties: Record<string, Record<string, unknown>>
    }
    expect(schema.type).toBe("object")
    expect(schema.required).toEqual(["targetId", "file"])
    expect(schema.additionalProperties).toBe(false)
    expect(Object.keys(schema.properties).sort()).toEqual([
      "aggregate",
      "columns",
      "file",
      "filters",
      "format",
      "limit",
      "mode",
      "table",
      "targetId",
    ])
    expect(schema.properties.format?.enum).toEqual(["csv", "sqlite"])
    expect(schema.properties.mode?.enum).toEqual(["query", "describe"])
    expect(schema.properties.limit).toMatchObject({
      type: "number",
      integer: true,
      minimum: 1,
      maximum: LOCAL_QUERY_TABLE_MAX_LIMIT,
    })
    const aggregate = schema.properties.aggregate as {
      required: string[]
      additionalProperties: boolean
      properties: Record<string, Record<string, unknown>>
    }
    expect(aggregate.required).toEqual(["fn"])
    expect(aggregate.additionalProperties).toBe(false)
    expect(aggregate.properties.fn?.enum).toEqual(["sum", "count", "avg", "min", "max"])
    expect(JSON.stringify(schema.properties.filters)).toContain('"eq"')
  })
})

describe("local_query_table CSV", () => {
  it("selects all columns by default with string values in file order", async () => {
    const { ctx } = makeCtx({ files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } } })
    const result = await run(ctx, { targetId: "ws1", file: "sales.csv" })
    expect(result).toMatchObject({
      targetId: "ws1",
      file: "sales.csv",
      format: "csv",
      mode: "query",
      table: "sales",
      columns: ["region", "item", "units", "price", "active"],
      rowCount: 3,
      scannedRows: 3,
      complete: true,
      incomplete: false,
      truncated: false,
      timedOut: false,
      warnings: [],
    })
    expect(result.rows[0]).toEqual({
      region: "north",
      item: "pen",
      units: "3",
      price: "1.5",
      active: "true",
    })
  })

  it("selects an explicit subset in the requested order", async () => {
    const { ctx } = makeCtx({ files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } } })
    const result = await run(ctx, {
      targetId: "ws1",
      file: "sales.csv",
      columns: ["price", "region"],
    })
    expect(result.columns).toEqual(["price", "region"])
    expect(result.rows[0]).toEqual({ price: "1.5", region: "north" })
    expect(Object.keys(result.rows[0]!)).toEqual(["price", "region"])
  })

  it("parses quoted commas, doubled quotes, embedded newlines, CRLF and a BOM", async () => {
    const text =
      "\uFEFFname,note\r\n\"Ada, A.\",\"say \"\"hi\"\"\"\r\nBob,\"line1\nline2\"\r\n"
    const { ctx } = makeCtx({ files: { "people.csv": { bytes: csvBytes(text) } } })
    const result = await run(ctx, { targetId: "ws1", file: "people.csv" })
    expect(result.rows).toEqual([
      { name: "Ada, A.", note: 'say "hi"' },
      { name: "Bob", note: "line1\nline2" },
    ])
  })

  it("trims headers, pads missing trailing cells with null and skips blank lines", async () => {
    const text = " a , b , c \n\n1,2\n3,4,5\n"
    const { ctx } = makeCtx({ files: { "t.csv": { bytes: csvBytes(text) } } })
    const result = await run(ctx, { targetId: "ws1", file: "t.csv", columns: ["c", "a"] })
    expect(result.columns).toEqual(["c", "a"])
    expect(result.rows).toEqual([
      { c: null, a: "1" },
      { c: "5", a: "3" },
    ])
    expect(result.scannedRows).toBe(2)
  })

  it("uses tab delimiter for .tsv files", async () => {
    const { ctx } = makeCtx({ files: { "t.tsv": { bytes: csvBytes("a\tb\n1\t2\n") } } })
    const result = await run(ctx, { targetId: "ws1", file: "t.tsv" })
    expect(result.format).toBe("csv")
    expect(result.rows).toEqual([{ a: "1", b: "2" }])
  })

  it("accepts a selected artifact id whose returned name carries the extension", async () => {
    const { ctx, openCalls } = makeCtx({
      files: {
        art_abc123: { name: "sales.csv", bytes: csvBytes(SALES_CSV) },
      },
    })
    const result = await run(ctx, { targetId: "ws1", file: "art_abc123" })
    expect(openCalls).toEqual([
      { targetId: "ws1", file: "art_abc123", maxBytes: LOCAL_QUERY_TABLE_MAX_BYTES },
    ])
    expect(result.file).toBe("sales.csv")
    expect(result.format).toBe("csv")
    expect(result.rowCount).toBe(3)
  })

  it("labels a CSV table from the table argument, requiring a simple identifier", async () => {
    const { ctx } = makeCtx({ files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } } })
    const labeled = await run(ctx, { targetId: "ws1", file: "sales.csv", table: "orders" })
    expect(labeled.table).toBe("orders")
    await expect(
      run(ctx, { targetId: "ws1", file: "sales.csv", table: "my table" })
    ).rejects.toThrow(/simple identifier/)
  })

  it("rejects malformed CSV: unterminated quote, extra fields, duplicate headers, empty and binary", async () => {
    const cases: Array<{ text?: string; bytes?: Buffer; message: RegExp }> = [
      { text: 'a,b\n"unclosed,2\n', message: /unterminated/ },
      { text: "a,b\n1,2,3\n", message: /more fields than the header/ },
      { text: "a,a\n1,2\n", message: /duplicate/ },
      { text: "", message: /empty|no header/ },
      { text: "\n\n", message: /empty|no header/ },
      { bytes: Buffer.from("a,b\n1,\u0000\n", "utf8"), message: /binary|malformed/ },
      { bytes: Buffer.from([0x61, 0x2c, 0x62, 0x0a, 0xff, 0xfe]), message: /UTF-8/ },
    ]
    for (const fixture of cases) {
      const { ctx } = makeCtx({
        files: { "bad.csv": { bytes: fixture.bytes ?? csvBytes(fixture.text ?? "") } },
      })
      await expect(run(ctx, { targetId: "ws1", file: "bad.csv" })).rejects.toThrow(
        fixture.message
      )
    }
  })

  it("rejects an empty header name and too many headers", async () => {
    const emptyHeader = makeCtx({
      files: { "t.csv": { bytes: csvBytes("a,,c\n1,2,3\n") } },
    })
    await expect(run(emptyHeader.ctx, { targetId: "ws1", file: "t.csv" })).rejects.toThrow(
      /empty column name/
    )
    const wide = Array.from({ length: 101 }, (_, i) => `c${i}`).join(",")
    const wideCtx = makeCtx({
      files: { "t.csv": { bytes: csvBytes(`${wide}\n${"1,".repeat(100)}1\n`) } },
    })
    await expect(run(wideCtx.ctx, { targetId: "ws1", file: "t.csv" })).rejects.toThrow(
      /too many columns/
    )
  })

  it("truncates overlong returned values and marks the result incomplete (not truncated)", async () => {
    const long = "x".repeat(LOCAL_QUERY_TABLE_MAX_VALUE_CHARS + 1)
    const { ctx } = makeCtx({
      files: { "t.csv": { bytes: csvBytes(`a\n${long}\n`) } },
    })
    const result = await run(ctx, { targetId: "ws1", file: "t.csv" })
    expect((result.rows[0]!.a as string).length).toBe(LOCAL_QUERY_TABLE_MAX_VALUE_CHARS)
    expect(result.incomplete).toBe(true)
    expect(result.complete).toBe(false)
    expect(result.truncated).toBe(false)
    expect(result.warnings.join(" ")).toContain("truncated")
  })

  it("stops at the result limit with a peek row and reports truncation", async () => {
    const { ctx } = makeCtx({ files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } } })
    const result = await run(ctx, { targetId: "ws1", file: "sales.csv", limit: 2 })
    expect(result.rowCount).toBe(2)
    // The extra peek row that proves more matches exist was scanned.
    expect(result.scannedRows).toBe(3)
    expect(result.truncated).toBe(true)
    expect(result.incomplete).toBe(true)
    expect(result.warnings.join(" ")).toContain("result limit")
  })

  it("stops at the scan cap in aggregate mode and reports a partial aggregate", async () => {
    const lines = ["n", ...Array.from({ length: LOCAL_QUERY_TABLE_MAX_SCAN_ROWS + 5 }, () => "1")]
    const { ctx } = makeCtx({ files: { "big.csv": { bytes: csvBytes(lines.join("\n")) } } })
    const result = await run(ctx, {
      targetId: "ws1",
      file: "big.csv",
      aggregate: { fn: "count" },
    })
    expect(result.scannedRows).toBe(LOCAL_QUERY_TABLE_MAX_SCAN_ROWS)
    expect(result.rows).toEqual([{ value: LOCAL_QUERY_TABLE_MAX_SCAN_ROWS }])
    expect(result.truncated).toBe(true)
    expect(result.incomplete).toBe(true)
    expect(result.warnings.join(" ")).toContain("scan limit")
  })

  it("returns a partial result when the deadline passes during the CSV scan", async () => {
    const lines = ["n", ...Array.from({ length: 500 }, (_, i) => String(i))]
    const { ctx } = makeCtx({
      files: { "many.csv": { bytes: csvBytes(lines.join("\n")) } },
      now: incrementingNow(),
    })
    const result = await run(ctx, { targetId: "ws1", file: "many.csv", limit: 500 })
    expect(result.timedOut).toBe(true)
    expect(result.incomplete).toBe(true)
    expect(result.warnings.join(" ")).toContain("time limit")
    expect(result.rowCount).toBeGreaterThan(0)
    expect(result.rowCount).toBeLessThan(500)
    expect(result.scannedRows).toBeLessThan(500)
  })
})

describe("local_query_table CSV filters", () => {
  it("applies eq by default, explicit ops, and the equality-object shorthand", async () => {
    const { ctx } = makeCtx({ files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } } })
    const implicit = await run(ctx, {
      targetId: "ws1",
      file: "sales.csv",
      columns: ["item"],
      filters: [{ column: "region", value: "north" }],
    })
    expect(implicit.rows).toEqual([{ item: "pen" }, { item: "book" }])

    const shorthand = await run(ctx, {
      targetId: "ws1",
      file: "sales.csv",
      columns: ["units"],
      filters: { region: "south" },
    })
    expect(shorthand.rows).toEqual([{ units: "5" }])

    await expect(
      run(ctx, {
        targetId: "ws1",
        file: "sales.csv",
        filters: [{ column: "region", op: "eq", equals: "south" }],
        columns: ["units"],
      })
    ).resolves.toMatchObject({ rows: [{ units: "5" }] })
  })

  it("combines filters with AND and compares numbers numerically", async () => {
    const { ctx } = makeCtx({ files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } } })
    const result = await run(ctx, {
      targetId: "ws1",
      file: "sales.csv",
      columns: ["item", "units"],
      filters: [
        { column: "active", op: "eq", value: true },
        { column: "units", op: "gt", value: 2 },
      ],
    })
    expect(result.rows).toEqual([{ item: "pen", units: "3" }])
  })

  it("supports ne and string ordering comparisons", async () => {
    const { ctx } = makeCtx({ files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } } })
    const notPen = await run(ctx, {
      targetId: "ws1",
      file: "sales.csv",
      columns: ["item"],
      filters: [{ column: "item", op: "ne", value: "pen" }],
    })
    expect(notPen.rows).toEqual([{ item: "book" }])

    const before = await run(ctx, {
      targetId: "ws1",
      file: "sales.csv",
      columns: ["region"],
      filters: [{ column: "region", op: "lt", value: "south" }],
    })
    expect(before.rows).toEqual([{ region: "north" }, { region: "north" }])
  })

  it("matches a null filter to missing padded cells and treats filter text as data", async () => {
    const text = "id,note\n1,x' OR 1=1 --\n2\n"
    const { ctx } = makeCtx({ files: { "t.csv": { bytes: csvBytes(text) } } })
    const missing = await run(ctx, {
      targetId: "ws1",
      file: "t.csv",
      columns: ["id"],
      filters: [{ column: "note", op: "eq", value: null }],
    })
    expect(missing.rows).toEqual([{ id: "2" }])

    const literal = await run(ctx, {
      targetId: "ws1",
      file: "t.csv",
      columns: ["id"],
      filters: [{ column: "note", op: "eq", value: "x' OR 1=1 --" }],
    })
    expect(literal.rows).toEqual([{ id: "1" }])
  })

  it("rejects bad operators, non-scalar values, ordering against null and missing values", async () => {
    const { ctx } = makeCtx({ files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } } })
    const base = { targetId: "ws1", file: "sales.csv" }
    await expect(
      run(ctx, { ...base, filters: [{ column: "region", op: "contains", value: "n" }] })
    ).rejects.toThrow(/op must be one of/)
    await expect(
      run(ctx, { ...base, filters: [{ column: "region", op: "eq", value: { x: 1 } }] })
    ).rejects.toThrow(/string, number, boolean or null/)
    await expect(
      run(ctx, { ...base, filters: [{ column: "region", op: "lt", value: null }] })
    ).rejects.toThrow(/non-null/)
    await expect(
      run(ctx, { ...base, filters: [{ column: "region", op: "eq" }] })
    ).rejects.toThrow(/value is required/)
    await expect(
      run(ctx, { ...base, filters: [{ value: "north" }] })
    ).rejects.toThrow(/column/)
    await expect(
      run(ctx, {
        ...base,
        filters: Array.from({ length: 21 }, () => ({ column: "region", value: "x" })),
      })
    ).rejects.toThrow(/at most 20/)
    await expect(
      run(ctx, { ...base, filters: [{ column: "region", op: "eq", value: "x".repeat(1001) }] })
    ).rejects.toThrow(/at most 1000 characters/)
  })

  it("rejects unknown and ambiguous columns, listing the known columns", async () => {
    const { ctx } = makeCtx({ files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } } })
    await expect(
      run(ctx, { targetId: "ws1", file: "sales.csv", columns: ["nope"] })
    ).rejects.toThrow(/Unknown column "nope"\. Known columns: region, item, units, price, active/)
    await expect(
      run(ctx, {
        targetId: "ws1",
        file: "sales.csv",
        filters: [{ column: "nope", value: 1 }],
      })
    ).rejects.toThrow(/Unknown column "nope"/)
    await expect(
      run(ctx, { targetId: "ws1", file: "sales.csv", columns: ["region; DROP TABLE x"] })
    ).rejects.toThrow(/Unknown column/)

    const ambiguous = makeCtx({
      files: { "t.csv": { bytes: csvBytes("ID,Id\n1,2\n") } },
    })
    await expect(
      run(ambiguous.ctx, { targetId: "ws1", file: "t.csv", columns: ["id"] })
    ).rejects.toThrow(/ambiguous/)
  })

  it("resolves column names case-insensitively to their canonical spelling", async () => {
    const { ctx } = makeCtx({ files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } } })
    const result = await run(ctx, {
      targetId: "ws1",
      file: "sales.csv",
      columns: ["REGION"],
      filters: [{ column: "Item", op: "eq", value: "book" }],
    })
    expect(result.columns).toEqual(["region"])
    expect(result.rows).toEqual([{ region: "north" }])
  })
})

describe("local_query_table CSV aggregates", () => {
  it("computes sum, avg, min and max over numeric text as numbers", async () => {
    const { ctx } = makeCtx({ files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } } })
    const sum = await run(ctx, {
      targetId: "ws1",
      file: "sales.csv",
      aggregate: { fn: "sum", column: "units" },
    })
    expect(sum.rows).toEqual([{ value: 10 }])
    expect(sum.columns).toEqual(["value"])

    const avg = await run(ctx, {
      targetId: "ws1",
      file: "sales.csv",
      aggregate: { fn: "AVG", column: "price" },
    })
    expect(avg.rows[0]!.value).toBeCloseTo((1.5 + 2.5 + 10) / 3)

    const min = await run(ctx, {
      targetId: "ws1",
      file: "sales.csv",
      aggregate: { fn: "min", column: "units" },
    })
    expect(min.rows).toEqual([{ value: 2 }])

    const max = await run(ctx, {
      targetId: "ws1",
      file: "sales.csv",
      aggregate: { fn: "max", column: "price" },
    })
    expect(max.rows).toEqual([{ value: 10 }])
  })

  it("counts rows and non-missing values, ignoring non-numeric values for sum", async () => {
    const text = "n,v\n1,\n2\n3,x\n4,5\n"
    const { ctx } = makeCtx({ files: { "t.csv": { bytes: csvBytes(text) } } })
    const countRows = await run(ctx, {
      targetId: "ws1",
      file: "t.csv",
      aggregate: { fn: "count" },
    })
    expect(countRows.rows).toEqual([{ value: 4 }])

    const countColumn = await run(ctx, {
      targetId: "ws1",
      file: "t.csv",
      aggregate: { fn: "count", column: "v" },
    })
    // Empty-but-present field counts; the padded-missing cell does not.
    expect(countColumn.rows).toEqual([{ value: 3 }])

    const sum = await run(ctx, {
      targetId: "ws1",
      file: "t.csv",
      aggregate: { fn: "sum", column: "v" },
    })
    expect(sum.rows).toEqual([{ value: 5 }])
  })

  it("returns one aggregate row for an empty match set (count 0, sum null)", async () => {
    const { ctx } = makeCtx({ files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } } })
    const filters = [{ column: "region", op: "eq", value: "nowhere" }]
    const count = await run(ctx, {
      targetId: "ws1",
      file: "sales.csv",
      filters,
      aggregate: { fn: "count" },
    })
    expect(count.rows).toEqual([{ value: 0 }])
    const sum = await run(ctx, {
      targetId: "ws1",
      file: "sales.csv",
      filters,
      aggregate: { fn: "sum", column: "units" },
    })
    expect(sum.rows).toEqual([{ value: null }])
  })

  it("groups by one or more columns in first-appearance order", async () => {
    const { ctx } = makeCtx({ files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } } })
    const byRegion = await run(ctx, {
      targetId: "ws1",
      file: "sales.csv",
      aggregate: { fn: "sum", column: "units", groupBy: "region" },
    })
    expect(byRegion.columns).toEqual(["region", "value"])
    expect(byRegion.rows).toEqual([
      { region: "north", value: 5 },
      { region: "south", value: 5 },
    ])

    const byBoth = await run(ctx, {
      targetId: "ws1",
      file: "sales.csv",
      aggregate: { fn: "count", groupBy: ["region", "active"] },
    })
    expect(byBoth.rows).toEqual([
      { region: "north", active: "true", value: 2 },
      { region: "south", active: "false", value: 1 },
    ])
  })

  it("uses lexicographic min/max for non-numeric text", async () => {
    const { ctx } = makeCtx({ files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } } })
    const min = await run(ctx, {
      targetId: "ws1",
      file: "sales.csv",
      aggregate: { fn: "min", column: "item" },
    })
    expect(min.rows).toEqual([{ value: "book" }])
  })

  it("avoids an aggregate alias collision with a group column named value", async () => {
    const { ctx } = makeCtx({
      files: { "t.csv": { bytes: csvBytes("value,n\na,3\na,4\n") } },
    })
    const result = await run(ctx, {
      targetId: "ws1",
      file: "t.csv",
      aggregate: { fn: "sum", column: "n", groupBy: "value" },
    })
    expect(result.columns).toEqual(["value", "aggregate"])
    expect(result.rows).toEqual([{ value: "a", aggregate: 7 }])
  })

  it("rejects invalid aggregates and aggregation/column combinations", async () => {
    const { ctx } = makeCtx({ files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } } })
    const base = { targetId: "ws1", file: "sales.csv" }
    await expect(run(ctx, { ...base, aggregate: { fn: "median", column: "units" } })).rejects.toThrow(
      /aggregate\.fn must be one of/
    )
    await expect(run(ctx, { ...base, aggregate: { fn: "sum" } })).rejects.toThrow(
      /aggregate\.column is required for sum/
    )
    await expect(
      run(ctx, { ...base, aggregate: { fn: "sum", column: "units", joins: "x" } })
    ).rejects.toThrow(/does not accept a joins/)
    await expect(
      run(ctx, {
        ...base,
        columns: ["units"],
        aggregate: { fn: "sum", column: "units" },
      })
    ).rejects.toThrow(/columns cannot be combined with aggregate/)
    await expect(
      run(ctx, { ...base, aggregate: { fn: "sum", column: "units", groupBy: ["region", "region"] } })
    ).rejects.toThrow(/must not contain duplicates/)
    await expect(
      run(ctx, { ...base, aggregate: { fn: "sum", column: "nope" } })
    ).rejects.toThrow(/Unknown column "nope"/)
  })
})

describe("local_query_table serialized result bound", () => {
  it("sheds trailing CSV rows to stay under the gateway result cap and flags truncation", async () => {
    // 500 rows x two 1,000-character values: ~1 MB of JSON before shaping,
    // far above the 256 KiB gateway cap even though every individual
    // bound (limit, cell size) is respected.
    const wide = `${"x".repeat(LOCAL_QUERY_TABLE_MAX_VALUE_CHARS)},${"y".repeat(LOCAL_QUERY_TABLE_MAX_VALUE_CHARS)}`
    const text = ["a,b", ...Array.from({ length: 500 }, () => wide)].join("\n")
    const { ctx } = makeCtx({ files: { "wide.csv": { bytes: csvBytes(text) } } })
    const result = await run(ctx, { targetId: "ws1", file: "wide.csv", limit: 500 })

    const serialized = Buffer.byteLength(JSON.stringify(result), "utf8")
    expect(serialized).toBeLessThanOrEqual(LOCAL_QUERY_TABLE_MAX_RESULT_BYTES)
    expect(serialized).toBeLessThan(GATEWAY_MAX_RESULT_BYTES)
    expect(LOCAL_QUERY_TABLE_MAX_RESULT_BYTES).toBeLessThan(GATEWAY_MAX_RESULT_BYTES)
    // Trailing rows were shed: fewer rows returned than the limit allows,
    // the kept rows are a prefix, and the status says so honestly.
    expect(result.rowCount).toBeGreaterThan(0)
    expect(result.rowCount).toBeLessThan(500)
    expect(result.rows).toHaveLength(result.rowCount)
    expect(result.rows[0]).toEqual({
      a: "x".repeat(LOCAL_QUERY_TABLE_MAX_VALUE_CHARS),
      b: "y".repeat(LOCAL_QUERY_TABLE_MAX_VALUE_CHARS),
    })
    expect(result.truncated).toBe(true)
    expect(result.incomplete).toBe(true)
    expect(result.complete).toBe(false)
    expect(result.warnings.join(" ")).toContain("result-size limit")
  })

  it("sheds trailing SQLite rows to stay under the gateway result cap", async () => {
    const wide = "z".repeat(LOCAL_QUERY_TABLE_MAX_VALUE_CHARS)
    const values = Array.from({ length: 500 }, () => `('${wide}','${wide}')`).join(",")
    const bytes = sqliteBytes(`CREATE TABLE wide(a TEXT, b TEXT); INSERT INTO wide VALUES ${values};`)
    const { ctx } = makeCtx({ files: { "wide.db": { bytes } } })
    const result = await run(ctx, {
      targetId: "ws1",
      file: "wide.db",
      table: "wide",
      limit: 500,
    })
    const serialized = Buffer.byteLength(JSON.stringify(result), "utf8")
    expect(serialized).toBeLessThanOrEqual(LOCAL_QUERY_TABLE_MAX_RESULT_BYTES)
    expect(serialized).toBeLessThan(GATEWAY_MAX_RESULT_BYTES)
    expect(result.rowCount).toBeGreaterThan(0)
    expect(result.rowCount).toBeLessThan(500)
    expect(result.truncated).toBe(true)
    expect(result.incomplete).toBe(true)
    expect(result.warnings.join(" ")).toContain("result-size limit")
  })

  it("does not shed small results and measures them within the bound", async () => {
    const { ctx } = makeCtx({ files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } } })
    const result = await run(ctx, { targetId: "ws1", file: "sales.csv" })
    expect(Buffer.byteLength(JSON.stringify(result), "utf8"))
      .toBeLessThanOrEqual(LOCAL_QUERY_TABLE_MAX_RESULT_BYTES)
    expect(result.rowCount).toBe(3)
    expect(result.complete).toBe(true)
    expect(result.truncated).toBe(false)
    expect(result.warnings).toEqual([])
  })
})

describe("local_query_table SQLite", () => {
  const peopleDb = () =>
    sqliteBytes(
      "CREATE TABLE people(id INTEGER PRIMARY KEY, name TEXT, age INTEGER, active INTEGER);" +
        "INSERT INTO people VALUES (1,'Ada',36,1),(2,'Bob',NULL,0),(3,'Cid',41,1);"
    )

  it("queries the only table by default, preserving SQLite types", async () => {
    const { ctx } = makeCtx({ files: { "people.db": { bytes: peopleDb() } } })
    const result = await run(ctx, { targetId: "ws1", file: "people.db" })
    expect(result).toMatchObject({
      format: "sqlite",
      table: "people",
      columns: ["id", "name", "age", "active"],
      rowCount: 3,
      complete: true,
    })
    expect(result.rows[0]).toEqual({ id: 1, name: "Ada", age: 36, active: 1 })
    expect(result.rows[1]).toEqual({ id: 2, name: "Bob", age: null, active: 0 })
  })

  it("returns blobs as byte counts and unsafe integers as strings", async () => {
    const bytes = sqliteBytes(
      "CREATE TABLE t(id INTEGER, data BLOB, big INTEGER);" +
        "INSERT INTO t VALUES (1, X'0102FF', 9007199254740993);"
    )
    const { ctx } = makeCtx({ files: { "t.sqlite": { bytes } } })
    const result = await run(ctx, { targetId: "ws1", file: "t.sqlite" })
    expect(result.rows).toEqual([
      { id: 1, data: { $bytes: 3 }, big: "9007199254740993" },
    ])
  })

  it("requires an explicit table when several exist and rejects unknown or injection-shaped names", async () => {
    const bytes = sqliteBytes(
      "CREATE TABLE a(x INTEGER); CREATE TABLE b(y TEXT); INSERT INTO a VALUES (1);"
    )
    const { ctx } = makeCtx({ files: { "multi.db": { bytes } } })
    await expect(run(ctx, { targetId: "ws1", file: "multi.db" })).rejects.toThrow(
      /table is required; known tables: a, b/
    )
    const picked = await run(ctx, { targetId: "ws1", file: "multi.db", table: "A" })
    expect(picked.table).toBe("a")
    expect(picked.rows).toEqual([{ x: 1 }])

    await expect(
      run(ctx, { targetId: "ws1", file: "multi.db", table: "missing" })
    ).rejects.toThrow(/Unknown table "missing"\. Known tables: a, b/)
    await expect(
      run(ctx, { targetId: "ws1", file: "multi.db", table: "a; DROP TABLE a" })
    ).rejects.toThrow(/Unknown table/)
    await expect(
      run(ctx, { targetId: "ws1", file: "multi.db", table: "a", columns: ["x\"; DROP TABLE a; --"] })
    ).rejects.toThrow(/Unknown column/)
    // The same bytes still query fine afterwards: nothing was executed.
    const after = await run(ctx, { targetId: "ws1", file: "multi.db", table: "a" })
    expect(after.rows).toEqual([{ x: 1 }])
  })

  it("never reads views, virtual tables, shadow tables or system tables", async () => {
    const bytes = sqliteBytes(
      "CREATE TABLE real_table(x INTEGER); INSERT INTO real_table VALUES (7);" +
        "CREATE TABLE ai(id INTEGER PRIMARY KEY AUTOINCREMENT, y TEXT);" +
        "INSERT INTO ai(y) VALUES ('one');" +
        "CREATE VIEW v AS SELECT x + 1 AS x FROM real_table;" +
        "CREATE VIRTUAL TABLE ft USING fts5(content);" +
        "INSERT INTO ft(content) VALUES ('hello');"
    )
    const { ctx } = makeCtx({ files: { "mixed.db": { bytes } } })

    // Only real main-schema tables are describable: no view v, no virtual
    // ft, none of ft's shadow tables, and no sqlite_sequence.
    const described = await run(ctx, {
      targetId: "ws1",
      file: "mixed.db",
      mode: "describe",
    })
    expect(described.tables?.map((t) => t.name)).toEqual(["ai", "real_table"])
    expect(described.tables?.every((t) => t.type === "table")).toBe(true)
    expect(JSON.stringify(described.tables)).not.toContain("sqlite_sequence")

    for (const forbidden of ["v", "ft", "ft_data", "ft_content", "sqlite_sequence"]) {
      await expect(
        run(ctx, { targetId: "ws1", file: "mixed.db", table: forbidden })
      ).rejects.toThrow(/Unknown table/)
    }

    // Omitting the table lists only the real tables as choices.
    await expect(run(ctx, { targetId: "ws1", file: "mixed.db" })).rejects.toThrow(
      /table is required; known tables: ai, real_table/
    )

    // And the real table still queries normally.
    const result = await run(ctx, {
      targetId: "ws1",
      file: "mixed.db",
      table: "real_table",
    })
    expect(result.rows).toEqual([{ x: 7 }])
  })

  it("applies parameterized equality, comparison, null and boolean filters", async () => {
    const { ctx } = makeCtx({ files: { "people.db": { bytes: peopleDb() } } })
    const base = { targetId: "ws1", file: "people.db", table: "people", columns: ["name"] }

    const older = await run(ctx, {
      ...base,
      filters: [{ column: "age", op: "gte", value: 36 }],
    })
    expect(older.rows).toEqual([{ name: "Ada" }, { name: "Cid" }])

    const nullAge = await run(ctx, {
      ...base,
      filters: [{ column: "age", op: "eq", value: null }],
    })
    expect(nullAge.rows).toEqual([{ name: "Bob" }])

    const active = await run(ctx, {
      ...base,
      filters: [{ column: "active", op: "eq", value: true }],
    })
    expect(active.rows).toEqual([{ name: "Ada" }, { name: "Cid" }])

    const injection = await run(ctx, {
      ...base,
      filters: [{ column: "name", op: "eq", value: "Ada' OR 1=1 --" }],
    })
    expect(injection.rows).toEqual([])
  })

  it("matches an injection-shaped string literally when a row really holds it", async () => {
    const evil = "x' OR 1=1 --"
    const escaped = evil.replaceAll("'", "''")
    const bytes = sqliteBytes(
      `CREATE TABLE t(label TEXT); INSERT INTO t VALUES ('${escaped}'), ('plain');`
    )
    const { ctx } = makeCtx({ files: { "t.db": { bytes } } })
    const result = await run(ctx, {
      targetId: "ws1",
      file: "t.db",
      filters: [{ column: "label", op: "eq", value: evil }],
    })
    expect(result.rows).toEqual([{ label: evil }])
  })

  it("computes SQLite aggregates with filters and grouping", async () => {
    const { ctx } = makeCtx({ files: { "people.db": { bytes: peopleDb() } } })
    const grouped = await run(ctx, {
      targetId: "ws1",
      file: "people.db",
      table: "people",
      filters: [{ column: "active", op: "eq", value: 1 }],
      aggregate: { fn: "avg", column: "age", groupBy: "active" },
    })
    expect(grouped.rows).toEqual([{ active: 1, value: 38.5 }])

    const counted = await run(ctx, {
      targetId: "ws1",
      file: "people.db",
      table: "people",
      aggregate: { fn: "count", column: "age" },
    })
    expect(counted.rows).toEqual([{ value: 2 }])

    const maxed = await run(ctx, {
      targetId: "ws1",
      file: "people.db",
      table: "people",
      aggregate: { fn: "max", column: "name" },
    })
    expect(maxed.rows).toEqual([{ value: "Cid" }])
  })

  it("rejects duplicate selected columns and tables with too many columns", async () => {
    const { ctx } = makeCtx({ files: { "people.db": { bytes: peopleDb() } } })
    await expect(
      run(ctx, {
        targetId: "ws1",
        file: "people.db",
        table: "people",
        columns: ["name", "NAME"],
      })
    ).rejects.toThrow(/must not contain duplicates/)

    const wideColumns = Array.from(
      { length: 101 },
      (_, i) => `c${i} INTEGER`
    ).join(", ")
    const wideBytes = sqliteBytes(`CREATE TABLE wide(${wideColumns});`)
    const wideCtx = makeCtx({ files: { "wide.db": { bytes: wideBytes } } })
    await expect(
      run(wideCtx.ctx, { targetId: "ws1", file: "wide.db", table: "wide" })
    ).rejects.toThrow(/too many columns/)
  })

  it("rejects corrupt SQLite bytes with a generic invalid error", async () => {
    const { ctx } = makeCtx({
      files: { "bad.db": { bytes: Buffer.from("this is not a sqlite database") } },
    })
    const error = (await run(ctx, { targetId: "ws1", file: "bad.db" }).catch(
      (e: unknown) => e
    )) as Error
    expect(error).toMatchObject({
      code: "invalid",
      message: "That file is not a readable SQLite database",
    })
    expect(String(error.message)).not.toContain("this is not a sqlite database")
  })

  it("handles an empty SQLite file: describe shows nothing, query has no table", async () => {
    const { ctx } = makeCtx({ files: { "empty.sqlite": { bytes: Buffer.alloc(0) } } })
    const described = await run(ctx, {
      targetId: "ws1",
      file: "empty.sqlite",
      mode: "describe",
    })
    expect(described.tables).toEqual([])
    await expect(run(ctx, { targetId: "ws1", file: "empty.sqlite" })).rejects.toThrow(
      /no tables to query/
    )
  })

  it("sniffs the SQLite header for opaque artifact names and honors format override", async () => {
    const { ctx } = makeCtx({
      files: {
        art_sqlite: { name: "art_sqlite", bytes: peopleDb() },
        "people.data": { name: "people.data", bytes: peopleDb() },
      },
    })
    const sniffed = await run(ctx, { targetId: "ws1", file: "art_sqlite" })
    expect(sniffed.format).toBe("sqlite")
    expect(sniffed.table).toBe("people")

    const forced = await run(ctx, {
      targetId: "ws1",
      file: "people.data",
      format: "sqlite",
    })
    expect(forced.format).toBe("sqlite")

    const { ctx: csvCtx } = makeCtx({
      files: { "sales.blob": { bytes: csvBytes(SALES_CSV) } },
    })
    await expect(
      run(csvCtx, { targetId: "ws1", file: "sales.blob", format: "sqlite" })
    ).rejects.toMatchObject({ code: "invalid" })
  })

  it("stages SQLite bytes privately and removes the staged copy afterwards", async () => {
    const before = await currentStagedDirs()
    const { ctx } = makeCtx({ files: { "people.db": { bytes: peopleDb() } } })
    await run(ctx, { targetId: "ws1", file: "people.db" })
    expect(JSON.stringify(await run(ctx, { targetId: "ws1", file: "people.db" }))).not.toContain(
      "ofi-local-query-table-"
    )
    expect(await currentStagedDirs()).toEqual(before)
  })

  it("stops at the result limit for SQLite rows", async () => {
    const { ctx } = makeCtx({ files: { "people.db": { bytes: peopleDb() } } })
    const result = await run(ctx, {
      targetId: "ws1",
      file: "people.db",
      table: "people",
      limit: 2,
    })
    expect(result.rowCount).toBe(2)
    expect(result.scannedRows).toBe(3)
    expect(result.truncated).toBe(true)
    expect(result.warnings.join(" ")).toContain("result limit")
  })

  it("stops at the scan cap for SQLite aggregates", async () => {
    const bytes = sqliteBytes(
      "CREATE TABLE t(n INTEGER);" +
        `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < ${LOCAL_QUERY_TABLE_MAX_SCAN_ROWS + 5}) ` +
        "INSERT INTO t SELECT x FROM c;"
    )
    const { ctx } = makeCtx({ files: { "big.db": { bytes } } })
    const result = await run(ctx, {
      targetId: "ws1",
      file: "big.db",
      aggregate: { fn: "count" },
    })
    expect(result.scannedRows).toBe(LOCAL_QUERY_TABLE_MAX_SCAN_ROWS)
    expect(result.rows).toEqual([{ value: LOCAL_QUERY_TABLE_MAX_SCAN_ROWS }])
    expect(result.incomplete).toBe(true)
  })

  it("returns a partial result when the deadline passes during the SQLite scan", async () => {
    const bytes = sqliteBytes(
      "CREATE TABLE t(n INTEGER);" +
        "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 500) " +
        "INSERT INTO t SELECT x FROM c;"
    )
    const { ctx } = makeCtx({
      files: { "many.db": { bytes } },
      now: incrementingNow(),
    })
    const result = await run(ctx, {
      targetId: "ws1",
      file: "many.db",
      aggregate: { fn: "sum", column: "n" },
    })
    expect(result.timedOut).toBe(true)
    expect(result.incomplete).toBe(true)
    expect(result.scannedRows).toBeGreaterThan(0)
    expect(result.scannedRows).toBeLessThan(500)
  })

  it("describes SQLite tables and columns, optionally for one table", async () => {
    const bytes = sqliteBytes(
      "CREATE TABLE a(id INTEGER PRIMARY KEY, label TEXT NOT NULL);" +
        "CREATE TABLE b(x REAL); CREATE VIEW v AS SELECT x FROM b;"
    )
    const { ctx } = makeCtx({ files: { "d.db": { bytes } } })
    const all = await run(ctx, { targetId: "ws1", file: "d.db", mode: "describe" })
    expect(all.mode).toBe("describe")
    expect(all.rows).toEqual([])
    // The view v in the fixture is never listed (real tables only).
    expect(all.tables?.map((t) => t.name)).toEqual(["a", "b"])
    expect(all.tables?.[0]).toEqual({
      name: "a",
      type: "table",
      columns: [
        { name: "id", type: "INTEGER", notNull: false, pk: true },
        { name: "label", type: "TEXT", notNull: true, pk: false },
      ],
    })
    expect(all.tables?.every((t) => t.type === "table")).toBe(true)

    const one = await run(ctx, {
      targetId: "ws1",
      file: "d.db",
      mode: "describe",
      table: "b",
    })
    expect(one.table).toBe("b")
    expect(one.tables?.map((t) => t.name)).toEqual(["b"])

    await expect(
      run(ctx, { targetId: "ws1", file: "d.db", mode: "describe", table: "nope" })
    ).rejects.toThrow(/Unknown table/)
  })

  it("caps the number of tables listed in describe mode", async () => {
    const setup = Array.from(
      { length: 105 },
      (_, i) => `CREATE TABLE t${i}(x INTEGER);`
    ).join("")
    const { ctx } = makeCtx({ files: { "many.db": { bytes: sqliteBytes(setup) } } })
    const result = await run(ctx, { targetId: "ws1", file: "many.db", mode: "describe" })
    expect(result.tables).toHaveLength(100)
    expect(result.truncated).toBe(true)
    expect(result.incomplete).toBe(true)
  })
})

describe("local_query_table describe mode for CSV", () => {
  it("lists CSV headers without reading rows", async () => {
    const { ctx } = makeCtx({ files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } } })
    const result = await run(ctx, {
      targetId: "ws1",
      file: "sales.csv",
      mode: "describe",
    })
    expect(result.tables).toEqual([
      {
        name: "sales",
        type: "table",
        columns: [
          { name: "region", type: null },
          { name: "item", type: null },
          { name: "units", type: null },
          { name: "price", type: null },
          { name: "active", type: null },
        ],
      },
    ])
    expect(result.scannedRows).toBe(0)
    expect(result.rows).toEqual([])
  })

  it("rejects query-only arguments in describe mode before opening the file", async () => {
    const { ctx, openCalls } = makeCtx({
      files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } },
    })
    for (const extra of [
      { columns: ["region"] },
      { filters: { region: "north" } },
      { aggregate: { fn: "count" } },
      { limit: 5 },
    ]) {
      await expect(
        run(ctx, { targetId: "ws1", file: "sales.csv", mode: "describe", ...extra })
      ).rejects.toThrow(/not accepted with mode "describe"/)
    }
    expect(openCalls).toEqual([])
  })
})

describe("local_query_table SQLite capability handling", () => {
  type SqliteCtorArg = Parameters<typeof probeSqliteCtor>[0]

  function fakeSqliteCtor(options: {
    rows: Array<Record<string, unknown>>
    enforceReadOnly: boolean
  }): SqliteCtorArg {
    class FakeDatabaseSync {
      private readonly readOnly: boolean
      constructor(path: string, ctorOptions?: Record<string, unknown>) {
        void path
        this.readOnly = ctorOptions?.readOnly === true
      }
      exec(sql: string): void {
        if (options.enforceReadOnly && this.readOnly && sql.includes("CREATE TABLE")) {
          throw new Error("attempt to write a readonly database")
        }
      }
      prepare(sql: string): { all: () => Array<Record<string, unknown>> } {
        void sql
        return { all: () => options.rows }
      }
      close(): void {}
    }
    return FakeDatabaseSync as unknown as SqliteCtorArg
  }

  it("probes the real built-in DatabaseSync as capable (including Node 22.18)", () => {
    expect(probeSqliteCtor(
      DatabaseSync as unknown as SqliteCtorArg
    )).toBe(true)
  })

  it("rejects constructors without PRAGMA table_list support", () => {
    expect(probeSqliteCtor(fakeSqliteCtor({
      rows: [],
      enforceReadOnly: true,
    }))).toBe(false)
  })

  it("rejects constructors that do not enforce read-only opening", () => {
    expect(probeSqliteCtor(fakeSqliteCtor({
      rows: [{ name: "local_query_table_probe", type: "table" }],
      enforceReadOnly: false,
    }))).toBe(false)
  })

  it("accepts a capable fake constructor", () => {
    expect(probeSqliteCtor(fakeSqliteCtor({
      rows: [{ name: "local_query_table_probe", type: "table" }],
      enforceReadOnly: true,
    }))).toBe(true)
  })

  it("marks SQLite unsupported when node:sqlite is unavailable, while CSV keeps working", async () => {
    vi.doMock("node:sqlite", () => ({ DatabaseSync: undefined, default: {} }))
    try {
      const { ctx } = makeCtx({
        files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } },
      })
      const failure = await run(ctx, {
        targetId: "ws1",
        file: "sales.csv",
        format: "sqlite",
      }).catch((e: unknown) => e)
      expect(failure).toMatchObject({ code: "unsupported" })
      expect(String((failure as Error).message)).toContain(
        "No package will be installed"
      )

      // CSV never touches node:sqlite, so it is unaffected.
      const csv = await run(ctx, { targetId: "ws1", file: "sales.csv" })
      expect(csv.format).toBe("csv")
      expect(csv.rowCount).toBe(3)
    } finally {
      vi.doUnmock("node:sqlite")
    }
  })
})

describe("local_query_table scoping and input validation", () => {
  it("requires home config, a workspace target, and workspace access", async () => {
    const { ctx: noHome } = makeCtx({ withHome: false })
    await expect(run(noHome, { targetId: "ws1", file: "sales.csv" })).rejects.toMatchObject({
      code: "unavailable",
    })

    const { ctx, openCalls } = makeCtx({
      files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } },
    })
    await expect(run(ctx, { targetId: "missing", file: "sales.csv" })).rejects.toMatchObject({
      code: "unavailable",
    })
    // A granted non-workspace target cannot be used for file access.
    await expect(run(ctx, { targetId: "nas1", file: "sales.csv" })).rejects.toMatchObject({
      code: "unavailable",
    })
    expect(openCalls).toEqual([])

    const { ctx: noWorkspace } = makeCtx({ withWorkspace: false })
    await expect(
      run(noWorkspace, { targetId: "ws1", file: "sales.csv" })
    ).rejects.toMatchObject({ code: "unavailable" })
  })

  it("opens through workspace.open with the exact target, file and byte cap", async () => {
    const { ctx, openCalls } = makeCtx({
      files: { "sub/sales.csv": { bytes: csvBytes(SALES_CSV) } },
    })
    const result = await run(ctx, { targetId: "ws2", file: "sub/sales.csv" })
    expect(openCalls).toEqual([
      { targetId: "ws2", file: "sub/sales.csv", maxBytes: LOCAL_QUERY_TABLE_MAX_BYTES },
    ])
    expect(result.targetId).toBe("ws2")
  })

  it("passes the exact artifact:<UUID> selector to workspace.open unchanged", async () => {
    const uuid = "123e4567-e89b-12d3-a456-426614174000"
    const selector = `artifact:${uuid}`
    const { ctx, openCalls } = makeCtx({
      files: { [selector]: { name: "sales.csv", bytes: csvBytes(SALES_CSV) } },
    })
    const result = await run(ctx, { targetId: "ws1", file: selector })
    // Byte-for-byte: not normalized, not treated as a relative path.
    expect(openCalls).toEqual([
      { targetId: "ws1", file: selector, maxBytes: LOCAL_QUERY_TABLE_MAX_BYTES },
    ])
    expect(result.file).toBe("sales.csv")
    expect(result.rowCount).toBe(3)
  })

  it("preserves artifact:<UUID> letter case byte-for-byte", async () => {
    const selector = "artifact:123E4567-E89B-12D3-A456-426614174000"
    const { ctx, openCalls } = makeCtx({
      files: { [selector]: { name: "sales.csv", bytes: csvBytes(SALES_CSV) } },
    })
    const result = await run(ctx, { targetId: "ws1", file: selector })
    expect(openCalls[0]?.file).toBe(selector)
    expect(result.rowCount).toBe(3)
  })

  it("wraps workspace failures generically without leaking local paths", async () => {
    const { ctx } = makeCtx()
    const failure = run(ctx, { targetId: "ws1", file: "missing.csv" }).catch(
      (e: unknown) => e
    )
    const error = (await failure) as Error
    expect(error).toMatchObject({ code: "unavailable", message: "That file is not available." })
    expect(String(error.message)).not.toContain("/private/secret")
    expect(String(error.message)).not.toContain("ENOENT")
  })

  it("preserves coded workspace errors but rejects oversized or non-byte results", async () => {
    // Genuine HomeToolErrors from the workspace layer pass through untouched.
    const { HomeToolError } = await import("./contract.ts")
    const homeCoded = makeCtx({
      openImpl: async () => {
        throw new HomeToolError("too_large", "above the cap")
      },
    })
    await expect(
      run(homeCoded.ctx, { targetId: "ws1", file: "sales.csv" })
    ).rejects.toMatchObject({ code: "too_large" })

    const oversized = makeCtx({
      openImpl: async () => ({
        name: "big.csv",
        bytes: Buffer.alloc(LOCAL_QUERY_TABLE_MAX_BYTES + 1),
      }),
    })
    await expect(
      run(oversized.ctx, { targetId: "ws1", file: "big.csv" })
    ).rejects.toMatchObject({ code: "too_large" })

    const notBytes = makeCtx({
      openImpl: async () =>
        ({ name: "x.csv", bytes: "a,b\n1,2\n" }) as unknown as {
          name: string
          bytes: Buffer
        },
    })
    await expect(
      run(notBytes.ctx, { targetId: "ws1", file: "x.csv" })
    ).rejects.toMatchObject({ code: "unavailable" })
  })

  it("rejects absolute, traversing and malformed file arguments without opening anything", async () => {
    const badFiles = [
      "/etc/passwd",
      "../secret.csv",
      "a/../../secret.csv",
      "a\\b.csv",
      "C:\\secret.csv",
      "~/secret.csv",
      "dir/",
    ]
    for (const file of badFiles) {
      const { ctx, openCalls } = makeCtx()
      await expect(run(ctx, { targetId: "ws1", file })).rejects.toThrow(/relative path|selected artifact/)
      expect(openCalls).toEqual([])
    }
    const { ctx, openCalls } = makeCtx()
    await expect(run(ctx, { targetId: "ws1", file: "x".repeat(513) })).rejects.toThrow(
      /at most 512/
    )
    await expect(run(ctx, { targetId: "ws1" })).rejects.toThrow("file is required")
    await expect(run(ctx, { file: "sales.csv" })).rejects.toThrow("targetId is required")
    expect(openCalls).toEqual([])
  })

  it("rejects raw SQL arguments and any other unexpected arguments", async () => {
    const { ctx, openCalls } = makeCtx({
      files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } },
    })
    const base = { targetId: "ws1", file: "sales.csv" }
    for (const key of ["sql", "query", "where", "orderBy"]) {
      await expect(run(ctx, { ...base, [key]: "SELECT * FROM t" })).rejects.toThrow(
        /raw SQL is not accepted/
      )
    }
    await expect(run(ctx, { ...base, explain: true })).rejects.toThrow(
      /does not accept a explain/
    )
    expect(openCalls).toEqual([])
  })

  it("validates limit, mode, format and columns shapes", async () => {
    const { ctx } = makeCtx({ files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } } })
    const base = { targetId: "ws1", file: "sales.csv" }
    await expect(run(ctx, { ...base, limit: 0 })).rejects.toThrow(/at least 1/)
    await expect(run(ctx, { ...base, limit: LOCAL_QUERY_TABLE_MAX_LIMIT + 1 })).rejects.toThrow(
      /at most/
    )
    await expect(run(ctx, { ...base, limit: 1.5 })).rejects.toThrow(/whole number/)
    await expect(run(ctx, { ...base, mode: "explain" })).rejects.toThrow(/mode must be one of/)
    await expect(run(ctx, { ...base, format: "json" })).rejects.toThrow(/format must be one of/)
    await expect(run(ctx, { ...base, columns: [] })).rejects.toThrow(/at least 1/)
    await expect(run(ctx, { ...base, columns: "region" })).rejects.toThrow(/must be a list/)
    await expect(run(ctx, { ...base, columns: [42] })).rejects.toThrow(/must be a string/)
    await expect(
      run(ctx, { ...base, limit: 3, filters: [{ column: "region", op: "=", value: "north" }] })
    ).resolves.toMatchObject({ rowCount: 2 })
    expect(LOCAL_QUERY_TABLE_DEFAULT_LIMIT).toBe(100)
  })

  it("throws a coded timeout when the deadline passes before row reading begins", async () => {
    let calls = 0
    const now = () => {
      calls += 1
      return calls === 1 ? 1_000 : 1_000 + LOCAL_QUERY_TABLE_DEADLINE_MS + 1
    }
    const { ctx } = makeCtx({
      files: { "sales.csv": { bytes: csvBytes(SALES_CSV) } },
      now,
    })
    await expect(run(ctx, { targetId: "ws1", file: "sales.csv" })).rejects.toMatchObject({
      code: "timeout",
    })
  })

  it("never returns absolute local paths in results", async () => {
    const { ctx } = makeCtx({
      openImpl: async () => ({
        name: "/private/secret/sales.csv",
        bytes: csvBytes(SALES_CSV),
      }),
    })
    const result = await run(ctx, { targetId: "ws1", file: "sales.csv" })
    expect(result.file).toBe("sales.csv")
    expect(JSON.stringify(result)).not.toContain("/private/secret")
    expect(JSON.stringify(result)).not.toContain(os.tmpdir())
  })
})
