import { afterEach, describe, expect, it } from "vitest"
import { parseAuditLine } from "../../activity.ts"
import type { AuditEntry } from "../../types.ts"
import { startTestGateway, type TestGateway } from "./test-gateway.ts"

let gateway: TestGateway | undefined

afterEach(async () => {
  await gateway?.close()
  gateway = undefined
})

function entry(overrides: Partial<AuditEntry>): AuditEntry {
  return {
    at: Date.now(),
    tool: "system_info",
    effect: "read",
    via: "cloud",
    caller: "Script",
    ok: true,
    durationMs: 3,
    ...overrides,
  }
}

describe("activity stats", () => {
  it("buckets calls, errors, previous window and per-item totals", async () => {
    const now = Date.now()
    gateway = await startTestGateway({
      home: {
        targets: [{ id: "printer", name: "Office printer", room: "Office", kind: "printer", url: "ipp://p/ipp" }],
        grants: [],
      },
      devices: {
        adb: [{ id: "dev_1", name: "Phone", host: "192.168.1.2", port: 5555, serial: "192.168.1.2:5555", allowPackages: [], createdAt: 1 }],
        homeAssistant: null,
      },
      audit: [
        entry({ at: now - 1000, tool: "printer_submit_job", effect: "write", item: "home:printer", keyId: "key_1", ok: false }),
        entry({ at: now - 2000, item: "gateway", keyId: "key_1" }),
        entry({ at: now - 3000, tool: "adb_status", item: "android:dev_1", keyId: "key_2" }),
        entry({ at: now - 30 * 3600_000, tool: "network_probe", keyId: "key_1" }),
      ],
    })
    const gw = gateway
    const stats = await gw.call("/api/activity/stats?range=24h")
    expect(stats.status).toBe(200)
    expect(stats.json.buckets).toHaveLength(24)
    expect(stats.json.total).toBe(3)
    expect(stats.json.errors).toBe(1)
    expect(stats.json.previousTotal).toBe(1)
    expect(stats.json.byItem).toEqual(
      expect.arrayContaining([
        { id: "home:printer", name: "Office printer", calls: 1 },
        { id: "gateway", name: "Gateway", calls: 1 },
        { id: "android:dev_1", name: "Phone", calls: 1 },
      ])
    )
    expect(stats.json.byTool[0]).toMatchObject({ calls: 1 })
    expect(stats.json.buckets.reduce((sum: number, bucket: { calls: number }) => sum + bucket.calls, 0)).toBe(3)

    const keyed = await gw.call("/api/activity/stats?range=24h&keyId=key_1")
    expect(keyed.json.total).toBe(2)
    const android = await gw.call("/api/activity/stats?range=24h&item=android")
    expect(android.json.total).toBe(1)
    expect(android.json.byItem).toEqual([{ id: "android:dev_1", name: "Phone", calls: 1 }])

    const failed = await gw.call("/api/activity/stats?range=24h&ok=false")
    expect(failed.json.total).toBe(1)
    expect(failed.json.errors).toBe(1)
    expect(failed.json.byTool).toEqual([
      { tool: "printer_submit_job", calls: 1 },
    ])
    expect(failed.json.byItem).toEqual([
      { id: "home:printer", name: "Office printer", calls: 1 },
    ])
    expect(
      failed.json.buckets.reduce(
        (sum: number, bucket: { calls: number }) => sum + bucket.calls,
        0
      )
    ).toBe(1)

    const succeeded = await gw.call("/api/activity/stats?range=24h&ok=true")
    expect(succeeded.json.total).toBe(2)
    expect(succeeded.json.errors).toBe(0)
    expect(succeeded.json.byTool).toHaveLength(2)
    expect((await gw.call("/api/activity/stats?range=24h&ok=nope")).status).toBe(
      400
    )

    for (const [range, length] of [["7d", 28], ["30d", 30]] as const) {
      const result = await gw.call(`/api/activity/stats?range=${range}`)
      expect(result.json.buckets).toHaveLength(length)
    }
    const all = await gw.call("/api/activity/stats?range=all")
    expect(all.json.previousTotal).toBe(0)
    expect(all.json.buckets.length).toBeLessThanOrEqual(60)
    expect(all.json.total).toBe(4)
    expect((await gw.call("/api/activity/stats?range=nope")).status).toBe(400)
  })
})

describe("activity list and export", () => {
  it("pages beyond the 500-entry ring and exports CSV", async () => {
    const now = Date.now()
    const entries: AuditEntry[] = []
    for (let index = 0; index < 600; index += 1) {
      entries.push(entry({ at: now - (599 - index) * 1000, caller: `Agent ${index}` }))
    }
    entries.push(entry({ at: now + 1000, tool: "adb_status", caller: "=HYPERLINK(\"x\")", durationMs: 4 }))
    gateway = await startTestGateway({ audit: entries })
    const gw = gateway

    const first = await gw.call("/api/audit?limit=100")
    expect(first.status).toBe(200)
    expect(first.json.entries).toHaveLength(100)
    expect(first.json.entries[0].at).toBe(now + 1000)
    expect(first.json.entries[0].id).toMatch(/^aud_/)
    expect(
      new Set(first.json.entries.map((item: AuditEntry) => item.id)).size
    ).toBe(100)
    const cursor = first.json.nextBefore
    expect(cursor).toBe(first.json.entries.at(-1).at)

    const second = await gw.call(`/api/audit?limit=100&before=${cursor}`)
    expect(second.json.entries).toHaveLength(100)
    expect(second.json.entries[0].at).toBeLessThan(cursor)
    expect(second.json.entries.every((item: AuditEntry) => item.at < cursor)).toBe(true)
    expect(second.json.entries[0].at).not.toBe(first.json.entries.at(-1).at)

    // Entries below the 500-entry ring come from audit.jsonl.
    const deep = await gw.call(
      `/api/audit?limit=100&before=${now - 549 * 1000}`
    )
    expect(deep.json.entries).toHaveLength(50)
    expect(deep.json.entries.at(-1).at).toBe(now - 599 * 1000)
    expect(deep.json.nextBefore).toBeUndefined()

    const android = await gw.call("/api/audit?item=android&limit=10")
    expect(android.json.entries).toEqual([
      expect.objectContaining({ tool: "adb_status" }),
    ])

    const csv = await gw.call("/api/audit/export.csv?tool=adb_status")
    expect(csv.status).toBe(200)
    expect(csv.headers.get("content-type")).toContain("text/csv")
    expect(csv.headers.get("content-disposition")).toContain("activity.csv")
    expect(csv.text.split("\r\n")[0]).toBe(
      "time,at,tool,effect,via,caller,keyId,item,ok,durationMs,error"
    )
    expect(csv.text).toContain("'=HYPERLINK")
    expect(csv.text).toContain("adb_status")

    expect((await gw.call("/api/audit?before=nope")).status).toBe(400)
  })

  it("keeps old entries without an id readable", () => {
    const legacy = parseAuditLine(
      JSON.stringify({
        at: 10,
        tool: "system_info",
        effect: "read",
        via: "local",
        caller: "Old entry",
        ok: true,
        durationMs: 1,
      })
    )
    expect(legacy).toBeTruthy()
    expect(legacy?.id).toBeUndefined()
    expect(legacy?.tool).toBe("system_info")

    const modern = parseAuditLine(
      JSON.stringify({
        id: "aud_example",
        at: 11,
        tool: "adb_status",
        effect: "read",
        via: "cloud",
        caller: "New entry",
        ok: true,
        durationMs: 2,
      })
    )
    expect(modern?.id).toBe("aud_example")
  })
})
