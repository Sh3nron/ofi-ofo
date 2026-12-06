import {
  auditCsv,
  cachedActivityStats,
  collectAudit,
  type ActivityRange,
} from "../../activity.ts"
import type { AuditQuery } from "../../types.ts"
import { fail, json } from "../http.ts"
import type { Route } from "../http.ts"

const RANGES: readonly ActivityRange[] = ["24h", "7d", "30d", "all"]

function shortParam(
  value: string | null,
  max: number
): string | undefined | null {
  if (value === null || value === "") return undefined
  if (value.length > max) return null
  return value
}

function auditQuery(url: URL): AuditQuery | Response {
  const query: AuditQuery = {}
  const tool = shortParam(url.searchParams.get("tool"), 100)
  if (tool === null) return fail("Invalid tool filter.")
  if (tool) query.tool = tool
  const via = url.searchParams.get("via")
  if (via === "local" || via === "cloud") query.via = via
  const ok = url.searchParams.get("ok")
  if (ok === "true") query.ok = true
  else if (ok === "false") query.ok = false
  const since = url.searchParams.get("since")
  if (since !== null && since !== "") {
    const parsed = Number(since)
    if (!Number.isFinite(parsed)) return fail("Invalid since timestamp.")
    query.since = parsed
  }
  const keyId = shortParam(url.searchParams.get("keyId"), 100)
  if (keyId === null) return fail("Invalid keyId filter.")
  if (keyId) query.keyId = keyId
  const item = shortParam(url.searchParams.get("item"), 120)
  if (item === null) return fail("Invalid item filter.")
  if (item) query.item = item
  return query
}

export const activityRoutes: Route[] = [
  {
    method: "GET",
    path: "/api/activity/stats",
    auth: "session",
    async handler(ctx) {
      const rangeParam = ctx.url.searchParams.get("range") ?? "24h"
      if (!(RANGES as readonly string[]).includes(rangeParam)) {
        return fail("range must be 24h, 7d, 30d or all.")
      }
      const keyId = shortParam(ctx.url.searchParams.get("keyId"), 100)
      if (keyId === null) return fail("Invalid keyId filter.")
      const item = shortParam(ctx.url.searchParams.get("item"), 120)
      if (item === null) return fail("Invalid item filter.")
      const okParam = ctx.url.searchParams.get("ok")
      const ok =
        okParam === "true" ? true : okParam === "false" ? false : undefined
      if (okParam !== null && okParam !== "" && ok === undefined) {
        return fail("ok must be true or false.")
      }
      const stats = await cachedActivityStats(
        ctx.app.audit.path,
        {
          home: ctx.app.store.read("home"),
          ssh: ctx.app.store.read("ssh"),
          devices: ctx.app.store.read("devices"),
        },
        {
          range: rangeParam as ActivityRange,
          ...(keyId ? { keyId } : {}),
          ...(item ? { item } : {}),
          ...(ok !== undefined ? { ok } : {}),
        },
        ctx.app.audit.version
      )
      return json(stats)
    },
  },
  {
    method: "GET",
    path: "/api/audit/export.csv",
    auth: "session",
    async handler(ctx) {
      const query = auditQuery(ctx.url)
      if (query instanceof Response) return query
      const entries = await collectAudit(ctx.app.audit.path, query)
      return new Response(auditCsv(entries), {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "cache-control": "no-store",
          "content-disposition": 'attachment; filename="activity.csv"',
        },
      })
    },
  },
]
