// History reads: the sampled series' derivations, scoping, and the shapes the
// detail views read. (The series were also compared against Postgres's own
// history_batch_series and history_value_series on real data: identical.)
import assert from "node:assert/strict"
import { freshSql } from "./sqlite"
import { sqlClient } from "../server/fleet/db"
import { scopeOf } from "../server/fleet/access"
import { barSeries, cfHistory, clock, countSlots, historyBatch, overviewHistory, probes, serviceHistory, systemEvents } from "../server/fleet/history"

const sql = freshSql()
const db = sqlClient(sql)
const sys = async (name: string) => (await db.from("systems").insert({ user_id: "owner", name, slug: name, key_hash: name }).select("id").single()).data.id
const A = await sys("a")
const B = await sys("b")
const state = async (system_id: string, unique_id: string, type: string) =>
  (await db.from("client_states").insert({ system_id, unique_id, type, data: {} }).select("id").single()).data.id
const os = await state(A, "os", "os")
const dock = await state(A, "docker-app", "docker")
const web = await state(B, "web-x", "web")
const zone = await state(B, "cf-domain-z", "cloudflare-domain")

// 30 minutes of reports, one a minute
const t0 = Date.now() - 30 * 60_000
for (let i = 0; i < 30; i++) {
  const at = new Date(t0 + i * 60_000).toISOString()
  const row = (system_id: string, unique_id: string, type: string, data: any) =>
    db.from("client_state_history").insert({ system_id, unique_id, type, data, created_at: at })
  // cpu times grow by 100 per sample, 25 of it idle: 75% busy
  await row(A, "os", "os", { cpus: [{ times: { user: 75 * i, idle: 25 * i } }], totalmem: 100, available: 40, disks: [{ pct: 12 }, { pct: 71.6 }], network: { rxRate: 3, txRate: 4 } })
  await row(A, "docker-app", "docker", { containers: [{ name: "web", cpu: 1.5, mem: 100 }, { name: "db", cpu: 2.25, mem: 200 }] })
  await row(B, "web-x", "web", { duration: 120.4, status: i === 29 ? 502 : i === 28 ? 0 : 200 })
  await row(B, "cf-domain-z", "cloudflare-domain", { domain: { trafficQuality: { suspectNetworks: { suspectShare: 0.25, suspects: [{ asn: 45102, share: 0.2 }] } } } })
}
await db.from("cf_zone_daily").insert({ system_id: B, unique_id: "cf-domain-z", day: new Date().toISOString().slice(0, 10), requests: 9, probes: 3, probe_paths: ["/xmlrpc.php"] })
await db.from("notifications").insert({ user_id: "owner", system_id: B, title: "t", message: "m", type: "error", source: "web", source_detail: "web:fail:x" })

await db.from("members").insert({ user_id: "owner", role: "owner" })
const { data: g } = await db.from("groups").insert({ user_id: "owner", name: "g" }).select("id").single()
await db.from("group_members").insert({ group_id: g.id, service_id: web })
await db.from("grants").insert({ resource_type: "group", resource_id: g.id, grantee_email: "g@x.test", grantee_id: "grp", role: "viewer" })
const owner = (await scopeOf(db, { sub: "owner", email: null, emailVerified: false }))!
const grp = (await scopeOf(db, { sub: "grp", email: null, emailVerified: false }))!

// the board's sparklines
const batch = await historyBatch(db, sql, owner, "1h")
const read = (a?: (number | null)[]) => a!.filter((v) => v != null)
assert.equal(batch[os].mem!.length, 48)
assert.ok(batch[os].mem!.slice(0, 23).every((v) => v == null) && batch[os].mem!.slice(24).every((v) => v != null), "half an hour of reports fills the right half of an hour")
assert.ok(read(batch[os].cpu).every((v) => v === 75), "os cpu from the delta between samples")
assert.ok(read(batch[os].mem).every((v) => v === 60))
assert.ok(read(batch[os].disk).every((v) => v === 72), "the fullest mount, rounded")
assert.ok(read(batch[os].net).every((v) => v === 7))
assert.ok(read(batch[dock].cpu).every((v) => v === 4), "containers summed and rounded")
assert.ok(read(batch[web].val).every((v) => v === 120))
assert.equal(batch[zone], undefined, "zones chart their daily threats, not this")
assert.deepEqual(Object.keys(await historyBatch(db, sql, grp, "1h")), [web], "a group grantee gets only the grouped service")

const overview = await overviewHistory(db, sql, owner, "1h")
assert.equal(overview.cpu.length, 60)
assert.ok(overview.cpu.at(-1)! > 0)

// one service's detail
const detail: any = await serviceHistory(db, owner, { id: dock, range: "1h" })
assert.deepEqual(Object.keys(detail.containers).sort(), ["db", "web"])
assert.equal(detail.containers.db.cpu.at(-1), 2.25, "one report in a slot passes through")
const osDetail: any = await serviceHistory(db, owner, { id: os, range: "1h" })
assert.equal(osDetail.cpu.length, osDetail.mem.length, "os mem aligned to cpu")
const zoneDetail: any = await serviceHistory(db, owner, { id: zone, range: "1h" })
assert.deepEqual(Object.keys(zoneDetail.suspects.byAsn), ["45102"])
assert.equal(zoneDetail.suspects.total.at(-1), 0.25)

// A web check's answers are counted by class, never averaged.
const webDetail: any = await serviceHistory(db, owner, { id: web, range: "1h" })
const count = (k: string) => webDetail.statuses[k].reduce((t: number, v: number | null) => t + (v ?? 0), 0)
assert.deepEqual(["2xx", "5xx", "none"].map(count), [28, 1, 1])
assert.deepEqual(countSlots([5, 6, 95], ["2xx", "5xx", "2xx"], 0, 100, 3), { "2xx": [1, null, 1], "5xx": [1, null, 0] })

// Readings on an even clock: ten slots of ten, averaged where two land in one.
{
  const at = [5, 25, 26, 45, 75, 85]
  const place = clock(at, 0, 100, 10)
  assert.deepEqual(place([1, 2, 4, 5, 8, 9]), [1, 2, 3, 4, 5, null, null, 8, 9, 9], "one late report is drawn through, a silence isn't")
  assert.deepEqual(place([1, 2, 4, undefined, 8, 9]), [1, 2, 3, null, null, null, null, 8, 9, 9], "nor is a report without the reading")
  assert.deepEqual(clock([15, 45, 75], 0, 100, 10, 3)([0, 3, 6]), [null, 0, 1, 2, 3, 4, 5, 6, 6, 6], "a slower pace is no gap")
  assert.deepEqual(place([]), [], "no readings, no series")
}
// A week with a two minute day at its end: that day takes a seventh of the chart.
{
  const week = await state(A, "week", "docker")
  const now = Date.now(), HOUR = 3_600_000
  const put = (at: number, cpu: number) => sql.exec("insert into client_state_history (id, unique_id, system_id, type, data, created_at) values (?,?,?,?,?,?)", crypto.randomUUID(), "week", A, "docker", JSON.stringify({ containers: [{ name: "x", cpu }] }), new Date(at).toISOString())
  for (let h = 24; h < 168; h++) if (h < 72 || h > 96) put(now - h * HOUR - 60_000, 1)
  for (let m = 0; m < 1440; m += 2) put(now - m * 60_000 - 1000, 50)
  const cpu = (await serviceHistory(db, owner, { id: week, range: "7d" })).cpu
  assert.equal(cpu.length, 168, "an hour a point")
  assert.ok(Math.abs(cpu.filter((v) => (v ?? 0) > 25).length - 24) <= 1, "a day is 24 of them")
  assert.ok(Math.abs(cpu.filter((v) => v == null).length - 25) <= 1, "a day of silence is a day wide")
  // More reports than one read takes: still the whole window, up to now.
  for (let i = 0; i < 6000; i++) put(now - i * 10_000 - 500, 50)
  const busy = (await serviceHistory(db, owner, { id: week, range: "7d" })).cpu
  assert.equal(busy.length, 168)
  assert.deepEqual([busy.at(-1), busy.at(-12), busy[2]], [50, 50, 1])
}
assert.deepEqual(await serviceHistory(db, grp, { id: os, range: "1h" }), { cpu: [], mem: [] }, "not yours reads as empty")

// zones: daily traffic and probes
assert.equal((await cfHistory(db, owner, zone, "30d")).series[0].requests, 9)
assert.equal("hosts" in (await cfHistory(db, owner, zone, "30d")), false, "nothing by hostname yet")
await db.from("cf_zone_hosts").insert({ system_id: B, unique_id: "cf-domain-z", data: { rows: [{ host: "a.example.com" }] } })
assert.equal((await cfHistory(db, owner, zone, "30d") as any).hosts.rows[0].host, "a.example.com")
assert.deepEqual(await cfHistory(db, grp, zone, "30d"), { series: [] }, "not yours, no hostnames either")
assert.deepEqual((await probes(db, owner)).rows.map((r: any) => [r.probes, r.paths]), [[3, ["/xmlrpc.php"]]])
assert.deepEqual((await probes(db, grp)).rows, [], "the zone isn't in the grantee's group")

// a system's event log: members yes, group grantees no
assert.equal((await systemEvents(db, owner, { systemId: B })).total, 1)
// Narrowed to one service: its findings, its status alerts, and cluster rows.
await db.from("notifications").insert([
  { user_id: "owner", system_id: B, title: "t", message: "m", type: "error", source: "web", source_detail: "web:fail:y", metadata: { service: "other" } },
  { user_id: "owner", system_id: B, title: "t", message: "m", type: "error", source: "status", source_detail: "web-x" },
  { user_id: "owner", system_id: B, title: "t", message: "m", type: "error", source: "cluster", source_detail: "c1" },
  { user_id: "owner", system_id: B, title: "t", message: "m", type: "error", source: "web", source_detail: "web:fail:z", metadata: { service: "web-x" } },
])
const narrowed = await systemEvents(db, owner, { systemId: B, service: "web-x", limit: 2 })
assert.equal(narrowed.total, 3)
assert.equal(narrowed.events.length, 2)
assert.equal((await systemEvents(db, owner, { systemId: B })).total, 5)
await assert.rejects(systemEvents(db, grp, { systemId: B }), /System not found/)

// An lxc container's net comes from data.container.network; a sample without it stays null.
assert.deepEqual(
  barSeries("lxc-container", [
    { data: { container: { cpu: 5, network: { rxRate: 100, txRate: 20 } } } },
    { data: { container: { cpu: 5 } } },
  ] as any).map((x) => x.net),
  [120, null],
)

console.log("history.check: ok")
