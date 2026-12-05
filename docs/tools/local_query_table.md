# `local_query_table`

Queries one CSV or SQLite file that was shared through a granted workspace
target, using only structured selections. It is a read-only tool
(`effect: "read"`), scoped to a single workspace target: the file is opened
exclusively through `ctx.home.workspace.open(targetId, file, maxBytes)`, so
callers can only reach artifacts selected for them or relative paths under
the target's approved root — never an arbitrary path.

**There is no raw SQL.** Arguments such as `sql`, `query`, `where` or
`orderBy` are rejected outright. The caller picks a known table and known
columns, applies allowlisted equality/comparison filters whose values are
always data (bound parameters for SQLite, in-memory comparisons for CSV),
and may request one simple aggregation (`sum`/`count`/`avg`/`min`/`max`,
optionally grouped). Identifiers are checked against the tables and columns
actually present in the file before they are used.

Each call performs one bounded read of the file. There is no index, cache
or background scan: when a bound (bytes, scanned rows, returned rows,
serialized result size or time) stops a query early, the result says so
(`incomplete`/`truncated`/`timedOut` plus a warning) instead of presenting
partial data as complete.

## Inputs

The handler accepts exactly these fields (`additionalProperties: false`):

| Field      | Type                     | Required | Description                                                                                  |
| ---------- | ------------------------ | -------- | -------------------------------------------------------------------------------------------- |
| `targetId` | string                   | yes      | Id of a granted workspace target (`kind: "workspace"`), 1–200 characters.                    |
| `file`     | string                   | yes      | Selected artifact name/id shared for this caller (the exact `artifact:<UUID>` selector form is preserved unchanged), or a relative path under the target's approved root, 1–512 characters. See "File scoping". |
| `format`   | `"csv"` \| `"sqlite"`    | no       | File format. Omit to detect it (below).                                                      |
| `mode`     | `"query"` \| `"describe"` | no     | `"query"` (default) reads rows; `"describe"` only lists known real tables and their columns. |
| `table`    | string                   | no       | SQLite real table name (must be known; required when the database has more than one; views/virtual tables cannot be queried). For CSV, a label for the single table, a simple identifier when given. 1–128 characters. |
| `columns`  | string[]                 | no       | Columns to return, in order, 1–100 names of 1–128 characters. Omit for all known columns. Not combinable with `aggregate`. |
| `filters`  | array or object          | no       | Structured filters, combined with AND, at most 20. See "Filters".                            |
| `aggregate`| object                   | no       | `{ fn, column, groupBy }`; see "Aggregates". Not combinable with `columns`.                  |
| `limit`    | number (integer)         | no       | Maximum rows (or groups) to return: default 100, maximum 500.                                |

In `describe` mode only `targetId`, `file`, `format`, `mode` and `table`
may be given; `columns`, `filters`, `aggregate` and `limit` are rejected.

### File scoping

`file` is passed verbatim to `workspace.open(targetId, file, maxBytes)`
with `maxBytes` = 4 MiB, and this tool opens nothing itself. The value is
either:

- a **selected artifact** name/id shared to this caller (for example an id
  returned by `local_pick_file`). The exact contract selector form
  `artifact:<UUID>` (hex UUID, case-insensitive) is recognised as an
  artifact selector and passed to `workspace.open` **byte-for-byte
  unchanged** — never normalised and never reinterpreted as a path, even
  though it also looks like a one-segment relative path, or
- a **relative path** under the workspace target's approved root
  (for example `sales.csv` or `data/sales.db`).

Rejected before anything is opened: absolute paths (`/...`, `~/...`,
`C:...`), `..` path segments, backslashes, trailing `/`, empty or
over-512-character values, and control characters. Containment inside the
approved root is enforced by the workspace access layer. The result echoes
only the base name of the opened file, never a local path.

### Format detection

When `format` is omitted, the format is detected from the opened file's
name (an explicit `format` always wins):

1. Name ends in `.sqlite`, `.sqlite3` or `.db` → SQLite.
2. Name ends in `.csv` or `.tsv` → CSV (`.tsv` uses a tab delimiter).
3. otherwise the bytes are inspected: the `SQLite format 3\0` header means
   SQLite, anything else is treated as CSV. This covers selected artifacts
   whose stored names carry no extension.

## CSV files

- Decoded as UTF-8 (a leading byte-order mark is stripped); invalid UTF-8,
  NUL bytes or an unterminated quoted field are malformed-file errors.
- The first non-blank row is the header. Header names are trimmed of
  surrounding whitespace; there must be 1–100 of them, none empty and none
  duplicated. Blank lines elsewhere are skipped and not counted as scanned.
- The parser is a bounded single forward pass handling quoted fields with
  embedded commas, doubled quotes (`""`), newlines inside quotes, and
  CRLF/CR/LF row endings. It stops yielding rows at the scan cap/time
  limit rather than parsing the whole file.
- A data row with more fields than the header is a malformed-file error.
  A row with fewer fields is padded with `null` for the missing trailing
  columns (distinct from a present-but-empty field, which is `""`).
- All CSV values are strings in row output; numbers stay text unless an
  aggregate converts them (below).
- The logical table name is the `table` argument when given (it must match
  `^[A-Za-z_][A-Za-z0-9_]*$`), otherwise derived from the file-name stem
  with non-identifier characters replaced by `_` (`t_` is prefixed when it
  starts with a digit; `csv` when nothing usable remains).

## SQLite files

- Access uses Node's built-in **`node:sqlite`** module, loaded dynamically
  at call time. It is a runtime capability, optional per platform: when the
  module or its `DatabaseSync` export is unavailable — or when a
  capability probe on throwaway in-memory databases shows the runtime
  cannot enforce `readOnly: true` or cannot provide `PRAGMA table_list`
  (see below) — the tool fails SQLite calls with an `unsupported` error
  while CSV calls keep working. **No package is ever installed.** The
  minimum supported runtime, Node 22.18, provides `node:sqlite` and
  passes the probe (verified against Node 22.18 and current Node).
- The workspace layer returns bytes, not a path, so the bytes are staged
  to a private temporary copy — a `0700` directory created with `mkdtemp`
  under the OS temp dir, a `0600` file created exclusively — and opened
  read-only with extension loading disabled under both constructor option
  spellings (`allowExtension: false` on newer Node,
  `enableLoadExtension: false` on Node 22; runtimes ignore option keys
  they do not know). Before any user schema is read, hardening is then
  re-asserted as each runtime permits: `enableDefensive(true)` where that
  method exists (it is absent on Node 22.18), `enableLoadExtension(false)`
  where it exists, and `PRAGMA trusted_schema = OFF` where the pragma
  exists, so schema objects in a hostile file cannot smuggle executable
  SQL functions into the connection. The staged copy and directory are
  always removed when the call finishes, including on error. The staged
  path never appears in results or errors.
- Only the single opened file's bytes are available: a database in WAL
  mode whose latest frames live in a `-wal` sidecar file cannot be seen
  completely through this tool. Checkpoint/close the database (or use a
  rollback-journal database) for exact contents.
- Known tables are real tables only, taken from `PRAGMA table_list`
  filtered to `type = 'table'` in the `main` schema, excluding internal
  `sqlite_*` objects (such as `sqlite_sequence`), ordered by name.
  `table_list` — unlike `sqlite_master`, whose `type = 'table'` also
  matches virtual tables — distinguishes `table` from `view`, `virtual`
  and `shadow`, so **views, virtual tables and their shadow tables are
  never read, queried or described**. As defence in depth, any
  would-be shadow (`<virtual-table>_<suffix>`) of a virtual table present
  in the file is also excluded. Columns come from `PRAGMA table_info`.
  When `table` is omitted it is inferred only if exactly one real table
  exists; otherwise the call is rejected listing the known tables.
- Row order for plain tables is `rowid` order; `WITHOUT ROWID` tables
  keep their natural scan order.
- Cell typing on output: integers that fit in a safe JavaScript integer are
  numbers, larger integers are strings (read as `BigInt` internally so
  nothing is rounded), reals are numbers, text is passed through, `NULL`
  is `null`, and `BLOB` values are reported as `{ "$bytes": <length> }`
  without their content.

## Filters

Canonical form — a list of at most 20 objects:

```json
{ "column": "region", "op": "eq", "value": "north" }
```

- `column` (required): a known column name (see name resolution below).
- `op`: one of `eq`, `ne`, `lt`, `lte`, `gt`, `gte`. It may be omitted,
  which means `eq`. The symbol spellings `=`, `==`, `!=`, `<>`, `<`, `<=`,
  `>`, `>=` are also accepted.
- `value` (required; `equals` is accepted as an alias): a string (at most
  1000 characters), a finite number, a boolean, or `null`. Objects and
  arrays are rejected. Ordering operators (`lt`/`lte`/`gt`/`gte`) require
  a non-null value.

Shorthand form — a plain object mapping column names to equality values,
for example `{ "region": "north", "active": true }`, is accepted too and
is equivalent to `eq` filters.

Semantics:

- A `null` value tests for a missing/`NULL` cell: `eq` matches missing
  cells, `ne` matches present ones.
- For SQLite the generated `WHERE` uses bound parameters (`?`) for every
  value — caller text never becomes SQL syntax — and SQLite's own type
  comparison rules apply. Booleans are bound as `1`/`0`.
- For CSV the same filters are applied in memory: a missing cell never
  matches a non-null comparison; numeric filter values compare numerically
  when the cell parses as a finite number (and never match otherwise,
  except `ne`); boolean filters match the cell text `true`/`false` (also
  `1`/`0`); string filters match exactly for `eq`/`ne`, and for ordering
  compare numerically when both sides are numeric strings, otherwise
  lexicographically.

## Aggregates

`aggregate` is an object with exactly these fields:

| Field     | Type                         | Required | Description                                             |
| --------- | ---------------------------- | -------- | ------------------------------------------------------- |
| `fn`      | `"sum"` \| `"count"` \| `"avg"` \| `"min"` \| `"max"` | yes | Aggregation function (case-insensitive). |
| `column`  | string                       | no       | Known column to aggregate. Required for every `fn` except `count`; for `count`, omitting it counts rows. |
| `groupBy` | string \| string[]           | no       | One known column, or 1–5 known columns, to group by. Duplicates are rejected. |

- `columns` cannot be combined with `aggregate`.
- Output rows contain the group-by columns plus one aggregate column named
  `value` (or `aggregate`, then `aggregateValue`, if a group-by column
  already uses that name). The `columns` result field lists the actual
  output columns.
- `count` without `column` counts rows fed to the aggregate; with a column
  it counts rows where that value is present (not `NULL`/missing; a
  present empty CSV field counts).
- `sum`/`avg` accumulate finite numeric values only (numbers, and numeric
  text); non-numeric and missing values are ignored.
- `min`/`max` compare numerically when values are numeric, otherwise as
  text, and return a number when the winning value is numeric.
- An ungrouped aggregate over an empty match set still returns one row:
  `count` yields `0`, the other functions yield `null`. A grouped
  aggregate over an empty set returns no rows.
- Aggregates run over the rows that pass the filters, up to the scanned-row
  cap below; a partial aggregate is flagged incomplete like any partial
  result. Group rows are returned in first-appearance order, and `limit`
  caps the number of groups returned.

## Name resolution

Table and column names supplied by the caller are resolved against the
names actually present in the opened file: an exact match wins, otherwise
a unique case-insensitive match is canonicalised. Unknown names are
rejected with a message listing the known names (so a name such as
`a; DROP TABLE a` is simply not a known table/column, and nothing is
executed). Names that reach generated SQLite SQL are always quoted as
identifiers with embedded quotes escaped; values are always bound
parameters.

## Bounds

| Bound                              | Value                                             |
| ---------------------------------- | ------------------------------------------------- |
| File read (`workspace.open`)       | 4 MiB (4,194,304 bytes)                           |
| Overall time                       | 5 seconds                                         |
| Scanned rows                       | 10,000                                            |
| Returned rows / groups (`limit`)   | default 100, maximum 500                          |
| Known columns per table            | 100 (query; `describe` still lists more)          |
| Filters                            | 20                                                |
| Group-by columns                   | 5                                                 |
| Filter string values               | 1,000 characters                                  |
| Returned string values             | truncated at 1,000 characters (flagged)           |
| Tables listed by `describe`        | 100                                               |
| Serialized result JSON             | 224 KiB (229,376 bytes), below the gateway's 256 KiB cap; trailing rows/tables/columns shed to fit (flagged) |

`scannedRows` counts rows examined by this tool: for CSV, data rows
processed (blank lines excluded, including the one extra "peek" row that
proves more matches exist beyond `limit`); for SQLite, rows returned by
the bounded read after its parameterized `WHERE` clause (including the
peek row), so it may be smaller than the rows SQLite inspected internally
to find them; for `describe`, 0.

The serialized-result bound is enforced last, on the assembled result
(measured exactly as the gateway measures it: UTF-8 bytes of
`JSON.stringify(result)`). The row/cell bounds above cannot prove it —
500 rows × 100 columns × 1,000-character values is megabytes of JSON — so
when the assembled result would exceed 224 KiB, trailing rows are shed
(keeping an in-order prefix; for `describe`, trailing tables, then
trailing columns of the last kept table) until it fits. Shedding sets
`truncated: true`, `incomplete: true` and adds the result-size warning
below, `rowCount` is adjusted to the rows actually returned, and
`scannedRows` still reports how many rows were examined. Small results
are never shed.

Deadline handling has two shapes, both explicit:

- If the deadline passes **before** row reading begins (during open or
  metadata resolution), the call fails with a `timeout` error.
- If it passes **during** the row scan (checked between rows), the rows
  collected so far are returned with `timedOut: true`, `incomplete: true`
  and a time-limit warning.

## Result

Query mode:

```json
{
  "targetId": "ws1",
  "file": "sales.csv",
  "format": "csv",
  "mode": "query",
  "table": "sales",
  "columns": ["region", "units"],
  "rows": [{ "region": "north", "units": "3" }],
  "rowCount": 1,
  "scannedRows": 3,
  "complete": true,
  "incomplete": false,
  "truncated": false,
  "timedOut": false,
  "warnings": []
}
```

Describe mode returns the same envelope with `rows: []`, `rowCount: 0`,
`scannedRows: 0` and an additional `tables` array:

```json
{
  "targetId": "ws1",
  "file": "people.db",
  "format": "sqlite",
  "mode": "describe",
  "table": null,
  "columns": [],
  "rows": [],
  "rowCount": 0,
  "scannedRows": 0,
  "complete": true,
  "incomplete": false,
  "truncated": false,
  "timedOut": false,
  "warnings": [],
  "tables": [
    {
      "name": "people",
      "type": "table",
      "columns": [
        { "name": "id", "type": "INTEGER", "notNull": false, "pk": true },
        { "name": "name", "type": "TEXT", "notNull": true, "pk": false }
      ]
    }
  ]
}
```

Fields:

- `file` is the base name of the opened file; local paths are never returned.
- `table` is the canonical SQLite real-table name, the CSV label, or
  `null` (SQLite `describe` without an explicit `table`).
- `columns` is the exact list of columns present in each row object (for
  aggregates: the group-by columns plus the aggregate alias).
- `rowCount` is `rows.length` after any result-size shedding.
- `complete`/`incomplete`: the result is incomplete when a bound stopped
  the scan early, the deadline passed mid-scan, a returned value was
  truncated, or trailing results were shed to fit the serialized-size
  bound. Treat incomplete results as "what was found so far".
- `truncated` is true when rows/groups may be missing because of the
  result limit, the scan cap, the deadline, the describe table cap, or
  serialized-size shedding.
- `warnings` contains generic explanations, using these exact messages
  when applicable:
  - `More matching rows exist beyond the returned result limit.`
  - `More groups exist beyond the returned result limit.`
  - `The scan stopped at a scan limit, so results may be incomplete.`
  - `The query stopped at the time limit, so results may be incomplete.`
  - `Some returned values were longer than 1000 characters and were truncated.`
  - `Trailing results were dropped to fit the gateway result-size limit, so results may be incomplete.`

For SQLite `describe`, `tables[].columns[]` carries `name`, the declared
`type` (`null` when none), `notNull` and `pk` from `PRAGMA table_info`;
for CSV `describe` it carries `name` and `type: null` per header.

## Errors

- `invalid` — malformed arguments (missing/empty `targetId` or `file`,
  bad `limit`/`mode`/`format`, bad filter or aggregate shape, raw-SQL
  arguments, unexpected arguments), a `file` that is absolute or contains
  `..` segments, unknown/ambiguous table or column names, CSV files that
  are empty, non-UTF-8, binary or structurally malformed (unterminated
  quote, a row wider than the header, empty or duplicate header names),
  and files SQLite cannot open or read as a database. Messages never
  contain local paths or raw parser/SQLite error text.
- `unavailable` — home tools are not configured, the target is not a
  granted workspace target, workspace file access is not configured, the
  workspace layer cannot open the file, or it returns something other
  than bytes. Underlying workspace errors are wrapped generically
  (`That file is not available.`) unless they are already coded home
  errors, which pass through unchanged.
- `too_large` — the workspace layer reports the file above the cap, or
  returns more than 4 MiB of bytes despite the requested cap.
- `unsupported` — the format is SQLite but this runtime provides no
  usable `node:sqlite` module, or the capability probe shows it cannot
  enforce read-only opening / provide `PRAGMA table_list`. Nothing is
  installed as a fallback, and CSV queries are unaffected.
- `timeout` — the 5-second deadline passed before row reading began
  (mid-scan timeouts return a partial result instead; see above).

## Security properties

- **Scoped access only.** The target must be a workspace target granted to
  this caller for this tool (`requireTarget` with kind `workspace`), and
  the file is read only through `workspace.open` with the 4 MiB cap. No
  path supplied by the caller is opened directly.
- **No raw SQL, ever.** The input is closed (`additionalProperties:
  false`, enforced again in the handler); `sql`/`query`/`where`/`orderBy`
  keys are rejected by name; there are no joins, expressions, functions or
  ordering clauses to smuggle syntax through.
- **Known names only, real tables only.** Tables and columns must resolve
  to names present in the file, and SQLite tables must be real tables per
  `PRAGMA table_list` — views, virtual tables, their shadow tables and
  internal `sqlite_*` tables are neither listed nor readable. Generated
  SQLite identifiers are quoted with embedded quotes escaped, and the
  database is opened read-only (enforcement probed at runtime) with
  extension loading disabled, defensive mode where available, and
  `trusted_schema` off where the pragma exists, so even a generated
  statement could not write or load code.
- **Parameterized values.** Every filter value reaches SQLite as a bound
  `?` parameter (booleans as `1`/`0`, `null` as `IS [NOT] NULL`); CSV
  filters are pure in-memory comparisons. Injection-shaped values match
  literally or not at all.
- **Private staging.** SQLite bytes are staged into a freshly created
  `0700` directory as a `0600` exclusively-created file, opened read-only,
  and removed afterwards on every path.
- **Bounded everything.** File bytes, scanned rows, returned rows/groups,
  known columns, filters, value lengths, table listings, wall-clock
  time (checked between rows) and the serialized result size (224 KiB,
  under the gateway's 256 KiB cap, with trailing results shed and flagged
  when needed) are all capped, and every cap that cuts a result short is
  reported in the result.
- **No leakage.** Results contain only the file's base name and table
  data; errors are generic and never echo local paths, staged paths,
  workspace/OS error text, or filter values.

## Examples

Describe a database before querying it:

```json
{ "targetId": "ws1", "file": "data/people.db", "mode": "describe" }
```

Select and filter a CSV:

```json
{
  "targetId": "ws1",
  "file": "sales.csv",
  "columns": ["region", "units"],
  "filters": [{ "column": "region", "op": "eq", "value": "north" }],
  "limit": 50
}
```

Aggregate a SQLite table, grouped:

```json
{
  "targetId": "ws1",
  "file": "data/people.db",
  "table": "people",
  "filters": [{ "column": "active", "op": "eq", "value": true }],
  "aggregate": { "fn": "avg", "column": "age", "groupBy": "active" }
}
```

## Limitations

- One file, one table per call: no joins, no subqueries, no expressions,
  no caller-controlled ordering (CSV file order; SQLite `rowid` order for
  plain tables).
- No `contains`/pattern filter: only `eq`, `ne`, `lt`, `lte`, `gt`, `gte`.
- CSV values are text; numeric meaning exists only where the filter and
  aggregate semantics above define it. CSV `count(column)` counts a
  present empty field but not a missing padded cell.
- SQLite aggregates are computed over at most 10,000 rows matching the
  filters; beyond that the aggregate is partial and flagged.
- Tables with more than 100 columns can be described but not queried.
- A single-file SQLite copy cannot include un-checkpointed WAL content
  (see above).
- Returned text values longer than 1,000 characters are truncated and the
  result flagged incomplete; use a narrower selection rather than
  expecting whole large cells back.
- SQLite views and virtual tables (FTS, RTREE, …) are deliberately not
  readable through this tool — only real tables are queried or described.
- Results are guaranteed to serialize under the gateway's 256 KiB cap: a
  wide 500-row result may have trailing rows shed to fit 224 KiB, flagged
  `incomplete`/`truncated` with the result-size warning. Narrow the
  selection or `limit` when you need every row.
