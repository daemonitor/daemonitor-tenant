// A Supabase report leans on the last one, and its findings alert beside its verdict.
import assert from "node:assert/strict"
import { sqlClient } from "../server/fleet/db"
import { freshSql } from "./sqlite"
import { ingest } from "../server/fleet/ingest"
import { serviceHistory } from "../server/fleet/history"
import { history } from "../server/fleet/external"
import { hashKey } from "../server/fleet/keys"
import { clientStateToService } from "~/utils/fleetAdapter"

const sql = freshSql()
const db = sqlClient(sql)
await db.from("systems").insert({ user_id: "owner", name: "app", slug: "app", key_hash: await hashKey("k1") })
const pushed: string[] = []
// Spaced out, so no two history rows share a millisecond and swap places.
const push = async (body: any) => (await new Promise((r) => setTimeout(r, 3)), ingest(db, { push: async (p: any) => { pushed.push(p.title) } } as any,
  { headers: { "x-system-key": "k1", "x-unique-id": "supabase-abc", "x-type": "supabase" }, body, clientIp: null }))
const row = async () => (await db.from("client_states").select("id, system_id, data, status, status_reason").eq("unique_id", "supabase-abc").single()).data
const open = async () => (await db.from("notifications").select("source_detail, type").is("resolved_at", null).order("source_detail")).data

const HOUR = 3_600_000, at = Date.now()
const svc = (name: string, ok = true) => ({ name, status: ok ? "ACTIVE_HEALTHY" : "UNHEALTHY" })
const report = (total: number, idle: number, more: any = {}) => ({
  kind: "supabase", ref: "abc", name: "shop", reachable: true, projectStatus: "ACTIVE_HEALTHY", services: [svc("db"), svc("storage")], errors: [],
  metrics: { cpuTotalSec: total, cpuIdleSec: idle, memPct: 61.4, diskPct: 40, connections: 19, maxConnections: 60 }, ...more,
})
const advisors = (...findings: any[]) => ({ at, findings })
const rls = { name: "rls_disabled", title: "RLS disabled", level: "ERROR", count: 2, type: "table", items: ["a", "b"] }

// CPU needs two readings, and a restart starts over.
await push(report(1000, 900, { advisors: advisors(), backup: { at, last: at - 9 * HOUR, pitr: false } }))
assert.equal((await row()).data.metrics.cpuPct, undefined)
await push(report(1100, 975))
assert.equal((await row()).data.metrics.cpuPct, 25)
await push(report(1100, 975))
assert.equal((await row()).data.metrics.cpuPct, 25, "the same reading served twice keeps its figure")
assert.equal((await row()).data.backup.last, at - 9 * HOUR, "the hourly answer is kept in between")
assert.equal((await row()).status, "online")
await push(report(50, 40))
assert.equal((await row()).data.metrics.cpuPct, undefined)

// History holds the figures only.
const { data: hist } = await db.from("client_state_history").select("data").order("created_at")
assert.ok(hist.every((h: any) => !("advisors" in h.data) && !("backup" in h.data) && !("cpuTotalSec" in h.data.metrics)))
const { id, system_id } = await row()
const scope: any = { all: true, systems: new Set(), alertSystems: new Set() }
// Reports a test sends at once, spread evenly over the last hour.
const spreadOut = () => {
  const ids = sql.exec<{ id: string }>("select id from client_state_history order by created_at, rowid").toArray()
  ids.forEach((r, i) => sql.exec("update client_state_history set created_at = ? where id = ?", new Date(Date.now() - ((ids.length - i - 0.5) * 3_600_000) / ids.length).toISOString(), r.id))
}
spreadOut()
const series = (await serviceHistory(db, scope, { id, range: "1h" })).metrics!
assert.deepEqual([series.CPU, series.MEM, series.DISK, series.CONNS], [[null, 25, 25, null], [61, 61, 61, 61], [40, 40, 40, 40], [19, 19, 19, 19]])
assert.deepEqual((await history(db, scope, system_id, id, 60)).points, [25, 25])

// Totals become rates over the CPU's own clock, and the slow answers stay out of history.
const reading = (cpu: number, bytes: number, more: any = {}) => ({ ...report(cpu, cpu * 0.9), ...more, metrics: { cpuTotalSec: cpu, cpuIdleSec: cpu * 0.9, cpus: 4, netInTotal: bytes, swapBytes: 0, cacheBytes: 2048, diskPct: 40, diskUsedBytes: 900, diskTotalBytes: 1000 } })
await push(reading(1000, 5000, { traffic: { at, services: [] }, database: { at, totalBytes: 700, cacheHitPct: 99.9, tables: [{ name: "orders", bytes: 500 }], queries: [] } }))
await push(reading(1240, 11000))
assert.equal((await row()).data.metrics.netIn, 100, "240 CPU seconds on 4 CPUs is a minute")
await push(reading(1240, 11000))
assert.equal((await row()).data.metrics.netIn, 100, "a repeated reading keeps its rate")
assert.equal((await row()).data.database.tables[0].name, "orders")
await push(reading(1480, 9))
assert.equal((await row()).data.metrics.netIn, undefined, "a counter that went back has no rate")
spreadOut()
const rates = (await serviceHistory(db, scope, { id, range: "1h" })).metrics!
assert.deepEqual([rates["NET IN"], rates.SWAP, rates["MEM CACHE"]], [[...Array(5).fill(null), 100, 100, null], [null, null, null, null, 0, 0, 0, 0], [null, null, null, null, 2048, 2048, 2048, 2048]])
const { data: hist2 } = await db.from("client_state_history").select("data").order("created_at")
assert.ok(hist2.every((h: any) => !("traffic" in h.data) && !("database" in h.data) && !("netInTotal" in (h.data.metrics || {})) && !("cpus" in (h.data.metrics || {}))))
const shown = clientStateToService({ id, type: "supabase", data: (await row()).data } as any, { id: system_id, name: "app" } as any)
assert.deepEqual(shown.supabase!.disk!.parts, [{ name: "orders", bytes: 500 }, { name: "Other tables", bytes: 200 }, { name: "WAL and system", bytes: 200 }])
assert.ok(shown.metrics!.some((m: any) => m.label === "CACHE HITS" && m.value === "99.9%"))

// An advisor error alerts once, and a warning-level one never does.
await push(report(150, 130, { advisors: advisors(rls, { name: "mutable", title: "x", level: "WARN", count: 1 }) }))
assert.deepEqual(await open(), [{ source_detail: "supabase-abc:advisor:rls_disabled", type: "warning" }])
assert.deepEqual([(await row()).status, (await row()).status_reason], ["warning", "shop: RLS disabled, 2 tables (a, b)"])
await push(report(250, 220))
assert.equal(pushed.length, 1, "still true, said once")

// A service failing under it is held one report, alerts, and recovers alone.
const down = { services: [svc("db"), svc("storage", false)] }
await push(report(350, 310, down))
assert.equal((await open()).length, 1, "the standing finding doesn't skip the one-report hold")
await push(report(450, 400, down))
assert.deepEqual((await open()).map((o: any) => o.source_detail), ["supabase-abc", "supabase-abc:advisor:rls_disabled"])
await push(report(550, 490))
assert.deepEqual((await open()).map((o: any) => o.source_detail), ["supabase-abc:advisor:rls_disabled"])

// A project that can't be read keeps its findings, and its backup doesn't age.
await push({ kind: "supabase", ref: "abc", name: "shop", reachable: false, error: "HTTP 401 from api.supabase.com/v1/projects/abc" })
assert.equal((await open()).length, 1)
assert.match((await row()).status_reason, /refused the access token/)
await push(report(650, 580, { advisors: advisors(), backup: { at, last: at - 40 * HOUR, pitr: false } }))
assert.deepEqual((await open()).map((o: any) => o.source_detail), ["supabase-abc:backup"])
await push(report(750, 670, { backup: { at, last: at - HOUR, pitr: false } }))
assert.equal((await open()).length, 0)
assert.equal((await row()).status, "online")

console.log("supabase check: ok")
