// The ported Cloudflare push on real SQLite: per-resource rows and alerts,
// inventory reconciliation, carried-over worker metadata, and the zone's
// daily rows with probes kept apart from traffic.
import assert from "node:assert/strict"
import { sqlClient } from "../server/fleet/db"
import { freshSql } from "./sqlite"
import { cloudflarePush } from "../server/fleet/cloudflare"
import { ingest } from "../server/fleet/ingest"
import { hashKey } from "../server/fleet/keys"

const sql = freshSql()
const db = sqlClient(sql)
const ctx: { push: (a: any) => Promise<void> } = { push: async () => {} }

const KEY = "sk_test_cf"
const { data: sys } = await db.from("systems").insert({
  user_id: "owner", name: "HERETIC", slug: "heretic", key_hash: await hashKey(KEY),
}).select("id").single()

const push = (body: any, headers: Record<string, string> = { authorization: `Bearer ${KEY}` }) =>
  cloudflarePush(db, ctx, { headers, alias: null, body: { account: "acct1", alias: "cloudflare", timestamp: new Date().toISOString(), ...body }, clientIp: null })
const open = async () =>
  (await db.from("notifications").select("source, source_detail, type").is("resolved_at", null).order("source_detail")).data
const state = async (uid: string) =>
  (await db.from("client_states").select("status, status_reason, archived, data").eq("unique_id", uid).maybeSingle()).data

// auth and validation
await assert.rejects(push({}, {}), /Missing or invalid reporting key/)
await assert.rejects(cloudflarePush(db, ctx, { headers: { authorization: `Bearer ${KEY}` }, alias: null, body: { account: "a" }, clientIp: null }), /missing required fields/)
// the X-System-Key fallback works too
await push({}, { "x-system-key": KEY })

const today = new Date().toISOString().slice(0, 10)
const zone = (status: string, extra: any = {}) => ({
  id: "z1", name: "example.com", status,
  detailedAnalytics: { timeseries: [{ timestamp: `${today}T00:00:00Z`, requests: 100, bandwidth: 5, threats: 1, uniques: 9 }] },
  ...extra,
})
const workers = (byScript: any[], scripts: any[] = []) => ({ summary: {}, scripts, byScript })
const inventory = (scripts: string[]) => ({ workers: { complete: true, scripts } })

// push 1: a failed Pages build, a pending zone, a worker erroring now, and a
// worker in this shard carrying its deployments
await push({
  pages: { projects: [{ id: "p1", name: "site", latest_deployment: { status: "failure", stages: [{ name: "build", status: "failure" }] } }] },
  domains: [zone("pending", { probes: { total: 7, cms: 2, served: 1, paths: ["/wp-login.php"] } })],
  workers: workers(
    [{ script: "api", requests: 10, errors: 3, recentRequests: 5, recentErrors: 2 }, { script: "cron", requests: 1, errors: 0 }],
    [{ id: "cron", recent_deployments: [{ id: "d1" }], usage: { model: "standard" } }],
  ),
  inventory: inventory(["api", "cron", "idle"]),
})
assert.deepEqual((await open()).map((r: any) => `${r.source}|${r.source_detail}|${r.type}`), [
  "cloudflare-project|cf-pages:p1|warning",
  "cloudflare-domain|cf-zone:z1|warning",
  "cloudflare-worker-script|cf-worker-script-api|warning",
].sort((a, b) => a.split("|")[1].localeCompare(b.split("|")[1])))
assert.equal((await state("cf-worker-script-api")).status, "warning")
assert.equal((await state("cf-worker-script-idle")).data.script.requests, 0, "idle worker seeded from inventory")
assert.equal((await state("cf-domain-z1")).status, "warning")

// worker alerts are the worker's own: titled by it, stamped with its service
const { data: apiAlert } = await db.from("notifications").select("title, metadata").eq("source_detail", "cf-worker-script-api").single()
assert.equal(apiAlert.title, "HERETIC: api worker errors: 2 of 5 requests in the last 60m")
assert.equal(apiAlert.metadata.service, "cf-worker-script-api")

// the daily row keeps traffic and probes side by side
const { data: day } = await db.from("cf_zone_daily").select("requests, probes, probe_paths").eq("unique_id", "cf-domain-z1").single()
assert.equal(day.requests, 100)
assert.equal(day.probes, 7)
assert.deepEqual(day.probe_paths, ["/wp-login.php"])

// push 2: everything healthy; cron is outside this shard so its deployments
// carry over; "idle" was deleted at Cloudflare and is retired
await push({
  pages: { projects: [{ id: "p1", name: "site", latest_deployment: { status: "success", stages: [] } }] },
  domains: [zone("active")],
  workers: workers([{ script: "api", requests: 20, errors: 3, recentRequests: 9, recentErrors: 0 }, { script: "cron", requests: 2, errors: 0 }]),
  inventory: inventory(["api", "cron"]),
})
assert.deepEqual(await open(), [], "everything resolved")
assert.equal((await state("cf-worker-script-api")).status, "online")
const cron = await state("cf-worker-script-cron")
assert.deepEqual(cron.data.script.recent_deployments, [{ id: "d1" }], "deployments carried over")
assert.deepEqual(cron.data.script.usage, { model: "standard" })
const idle = await state("cf-worker-script-idle")
assert.equal(idle.archived, true)
assert.equal(idle.status, "retired")

// push 3: "idle" is back at Cloudflare and comes back to life
await push({ workers: workers([]), inventory: inventory(["api", "cron", "idle"]) })
assert.equal((await state("cf-worker-script-idle")).archived, false)

// a deleted worker still in the 24h traffic stays retired, its alert closes, and
// a worker renamed to that name brings the row back
const erroringApi = workers([{ script: "api", requests: 20, errors: 3, recentRequests: 9, recentErrors: 1 }])
await push({ workers: erroringApi, inventory: inventory(["api", "cron", "idle"]) })
assert.equal((await open()).length, 1)
await push({ workers: erroringApi, inventory: inventory(["cron", "idle"]) })
assert.deepEqual([(await state("cf-worker-script-api")).archived, (await state("cf-worker-script-api")).status], [true, "retired"])
assert.deepEqual(await open(), [])
await push({ workers: workers([{ script: "api", requests: 20, errors: 0 }]), inventory: inventory(["api", "cron", "idle"]) })
assert.deepEqual([(await state("cf-worker-script-api")).archived, (await state("cf-worker-script-api")).status], [false, "online"])

// the second push's traffic for today replaced the first, without nulling probes
const { data: day2 } = await db.from("cf_zone_daily").select("requests, probes").eq("unique_id", "cf-domain-z1").single()
assert.equal(day2.probes, 7)

// history leaves out the raw analytics, the current record keeps them, and only
// daily rows whose numbers moved are written again
{
  const at = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10)
  const analytics = (requests: number) => ({
    summary: { totalRequests: requests }, zones: [{ raw: "x".repeat(5000) }],
    timeseries: [2, 1, 0].map((b) => ({ timestamp: at(b), requests: b ? 50 : requests, bandwidth: 1, threats: 0, uniques: 1, status: { '2xx': b ? 49 : requests, '5xx': 1 } })),
  })
  const send = (requests: number) => {
    const a = analytics(requests)
    return push({ zones: { z9: { analytics: a }, summary: { total: 1 } }, domains: [zone("active", { id: "z9", analytics: a, detailedAnalytics: a, probes: { total: 3 } })] })
  }
  const last = async (uid: string) => (await db.from("client_state_history").select("data").eq("unique_id", uid).order("created_at", { ascending: false }).limit(1)).data[0].data
  const days = async () => (await db.from("cf_zone_daily").select("day, requests, updated_at").eq("unique_id", "cf-domain-z9").order("day")).data
  await send(10)
  assert.equal((await state("cf-domain-z9")).data.domain.detailedAnalytics.timeseries.length, 3)
  const kept = (await last("cf-domain-z9")).domain
  assert.deepEqual([kept.analytics, kept.detailedAnalytics, kept.probes, kept.name], [{ summary: { totalRequests: 10 } }, undefined, { total: 3 }, "example.com"])
  // The pushes above can land in one millisecond, so rowid picks the last one.
  const account = sql.exec<{ data: string }>("select data from client_state_history where type = 'cloudflare-account' order by created_at desc, rowid desc limit 1").one()
  assert.deepEqual(JSON.parse(account.data).zones, { summary: { total: 1 } })

  sql.exec("update cf_zone_daily set updated_at = 'before' where unique_id = 'cf-domain-z9'")
  await send(20)
  const after = await days()
  assert.deepEqual(after.map((d: any) => d.requests), [50, 50, 20])
  assert.deepEqual(after.map((d: any) => d.updated_at === "before"), [true, true, false], "settled days are left alone")
  const { data: codes } = await db.from("cf_zone_daily").select("status").eq("unique_id", "cf-domain-z9").order("day")
  assert.deepEqual(codes.map((d: any) => d.status), [49, 49, 20].map((n) => ({ "2xx": n, "3xx": 0, "4xx": 0, "5xx": 1 })))
  // a missed or wrong day is repaired by the next push
  sql.exec("delete from cf_zone_daily where unique_id = 'cf-domain-z9' and day = ?", at(2))
  sql.exec("update cf_zone_daily set requests = 1 where unique_id = 'cf-domain-z9' and day = ?", at(1))
  await send(20)
  assert.deepEqual((await days()).map((d: any) => d.requests), [50, 50, 20])
}

const { data: s } = await db.from("systems").select("last_seen, os").eq("id", sys.id).single()
assert.ok(s.last_seen)
assert.equal(s.os.name, "Cloudflare")

// A rollup left open from before per-worker alerts closes on the next push.
await db.from("notifications").insert({ user_id: "owner", system_id: sys.id, title: "t", message: "m", type: "warning", source: "cloudflare", source_detail: "cf-acct1-cloudflare" })
// Two workers erroring: one alert each. One clearing doesn't touch the other,
// and a worker that drops out of the push (deleted, quiet) is closed too.
await push({ workers: workers([{ script: "api", requests: 5, errors: 1, recentRequests: 5, recentErrors: 1 }, { script: "cron", requests: 5, errors: 1, recentRequests: 5, recentErrors: 1 }]) })
assert.deepEqual((await open()).map((r: any) => r.source_detail), ["cf-worker-script-api", "cf-worker-script-cron"])
await push({ workers: workers([{ script: "api", requests: 5, errors: 2, recentRequests: 5, recentErrors: 2 }, { script: "cron", requests: 5, errors: 0, recentRequests: 5, recentErrors: 0 }]) })
assert.deepEqual((await open()).map((r: any) => r.source_detail), ["cf-worker-script-api"], "deduped on api, cron closed")
assert.equal((await db.from("notifications").select("id", { count: "exact" }).eq("source_detail", "cf-worker-script-api").is("resolved_at", null)).count, 1)
await push({ workers: workers([{ script: "cron", requests: 5, errors: 0, recentRequests: 5, recentErrors: 0 }]) })
assert.deepEqual(await open(), [], "api left the push and its alert closed")
// An empty byScript is a failed query, not all clear.
await push({ workers: workers([{ script: "api", requests: 5, errors: 1, recentRequests: 5, recentErrors: 1 }]) })
await push({ workers: workers([]) })
assert.deepEqual((await open()).map((r: any) => r.source_detail), ["cf-worker-script-api"])

// --- can visitors load the site ------------------------------------------------
await push({ workers: workers([{ script: "api", requests: 5, errors: 0 }]) })
assert.deepEqual(await open(), [])
const told: any[] = []
ctx.push = async (a: any) => { told.push(a) }
const site = (id: string, ...checks: any[]) => ({ id, name: `${id}.example`, status: "active", site: { checks } })
const at = (host: string, status: number) => ({ host, status })
const details = async () => (await open()).map((r: any) => `${r.source_detail}|${r.type}`)
const reason = async (id: string) => { const s = await state(`cf-domain-${id}`); return [s.status, s.status_reason] }

// one failed check turns the row red and pages nobody; the second in a row pages
await push({ domains: [site("a", at("a.example", 525), at("www.a.example", 525))] })
assert.deepEqual(await reason("a"), ["error", "525, SSL handshake with the origin failed"])
assert.deepEqual(await details(), [], "first failure is held")
await push({ domains: [site("a", at("a.example", 200))] })
assert.deepEqual([(await state("cf-domain-a")).status, told.length], ["online", 0], "a blip pages nobody")
for (let i = 0; i < 3; i++) await push({ domains: [site("a", at("a.example", 525))] })
assert.deepEqual(await details(), ["cf-site:a|error"])
assert.deepEqual(told.map((t) => [t.event, t.title]), [["raised", "HERETIC: a.example is down"]], "one alert, once")
// a check that didn't finish neither clears it nor raises one on a healthy site
await push({ domains: [site("a", { host: "a.example", error: "timed out" }), site("ok", { host: "ok.example", error: "timed out" })] })
assert.deepEqual([(await state("cf-domain-a")).status, (await state("cf-domain-ok")).status], ["error", "online"])
assert.deepEqual(await details(), ["cf-site:a|error"])
// a push without the check (an older reporter) doesn't clear it either
await push({ domains: [{ id: "a", name: "a.example", status: "active" }] })
assert.deepEqual(await details(), ["cf-site:a|error"])
await push({ domains: [site("a", at("a.example", 200))] })
assert.deepEqual([await details(), told.length, told[1].event], [[], 2, "resolved"])

// ordinary answers aren't "down": an app error, a slow page, a firewall block, no website
for (let i = 0; i < 2; i++) await push({ domains: [site("e", at("e.example", 500)), site("s", at("s.example", 524)), site("f", at("f.example", 403)), site("n")] })
assert.deepEqual(await details(), [])
for (const id of ["e", "s", "f", "n"]) assert.equal((await state(`cf-domain-${id}`)).status, "online", id)

// www alone is a warning; www as the zone's only name is the site
for (let i = 0; i < 2; i++) await push({ domains: [site("w", at("w.example", 200), at("www.w.example", 522)), site("o", at("www.o.example", 530))] })
assert.deepEqual(await details(), ["cf-site:o|error", "cf-www:w|warning"])
assert.match((await reason("w"))[1], /^www\.w\.example: 522,/)
// the bare domain failing too moves it from the warning to the crit
await push({ domains: [site("w", at("w.example", 522), at("www.w.example", 522)), site("o", at("www.o.example", 200))] })
assert.deepEqual(await details(), ["cf-site:w|error"])
await push({ domains: [site("w", at("w.example", 200))] })

// a server failing takes its sites down together: a row each, one push, one Slack
// message, and a webhook event each; one recovering leaves the message alone
const sent: { to: string; body: any }[] = []
const realFetch = globalThis.fetch
globalThis.fetch = (async (url: any, init: any) => {
  sent.push({ to: String(url), body: JSON.parse(init.body) })
  return Response.json({ ok: true, channel: "C1", ts: "1.1" })
}) as any
await db.from("notification_channels").insert([
  { user_id: "owner", kind: "slack", enabled: true, min_level: "error", config: { bot_token: "xoxb-test", channel_id: "C1", team_id: "T1" } },
  { user_id: "owner", kind: "webhook", enabled: true, min_level: "error", config: { url: "https://hooks.example.com/x", secret: "whsec_test" } },
])
const slack = () => sent.filter((s) => s.to.includes("slack.com"))
const hooks = () => sent.filter((s) => s.to.includes("hooks.example.com")).map((s) => s.body.event)
told.length = 0
const three = (status: number) => ["x1", "x2", "x3"].map((id) => site(id, at(`${id}.example`, status)))
await push({ domains: three(522) })
await push({ domains: three(522) })
assert.deepEqual(await details(), ["cf-site:x1|error", "cf-site:x2|error", "cf-site:x3|error"])
assert.equal(told.length, 1)
assert.equal(told[0].title, "HERETIC: 3 sites down")
assert.equal(told[0].body, "x1.example, x2.example, x3.example: 522, the connection to the origin timed out")
assert.equal(slack().length, 1, "one Slack message")
assert.deepEqual(hooks(), Array(3).fill("alert.raised"))
await push({ domains: [site("x1", at("x1.example", 200))] })
assert.equal(slack().length, 1, "the shared message isn't rewritten")
assert.equal(told[1].title, "Recovered: HERETIC: x1.example is down")
await push({ domains: three(200) })
assert.deepEqual([told.length, told[2].title], [3, "HERETIC: 2 alerts recovered"])
assert.equal(hooks().filter((e) => e === "alert.resolved").length, 3)

// a zone excluded or deleted at Cloudflare takes its open alert with it
const zones = (...ids: string[]) => ({ zones: { complete: true, ids } })
for (let i = 0; i < 2; i++) await push({ domains: [site("gone", at("gone.example", 521))], inventory: zones("gone") })
assert.deepEqual(await details(), ["cf-site:gone|error"])
await push({ inventory: zones("a") })
assert.deepEqual(await details(), [])

// a web check and Cloudflare's check of one site: one alert between them
const AGENT = "sk_test_agent"
const { data: agent } = await db.from("systems").insert({ user_id: "owner", name: "checker", slug: "checker", key_hash: await hashKey(AGENT) }).select("id").single()
const web = (id: string, status: number, url = `https://www.${id}.example/`) => ingest(db, ctx, {
  headers: { "x-system-key": AGENT, "x-unique-id": `web-${id}`, "x-type": "web" }, clientIp: null,
  body: { name: id, url, status, ok: status === 200, ...(status ? {} : { error: "fetch failed" }) },
})
const clear = () => { told.length = 0; sent.length = 0 }
const titles = () => told.map((t) => t.title)
const cf = (id: string, status: number) => push({ domains: [site(id, at(`${id}.example`, status))] })

// the web check tells first; Cloudflare's is recorded and says nothing, on any channel
clear()
await web("p", 525); await cf("p", 525); await cf("p", 525)
assert.deepEqual(await details(), ["cf-site:p|error", "web:fail:p|error"], "both on record")
assert.deepEqual([titles(), slack().length, hooks()], [["checker: p check failed"], 1, ["alert.raised"]])
// and when both clear, one recovery
await cf("p", 200); await web("p", 200)
assert.deepEqual([await details(), titles().slice(1), hooks()], [[], ["Recovered: checker: p check failed"], ["alert.raised", "alert.resolved"]])

// the other way round
clear()
await cf("q", 522); await cf("q", 522); await web("q", 0); await web("q", 0)
assert.deepEqual([titles(), slack().length], [["HERETIC: q.example is down"], 1])
// the one people heard about clears while the other still fails: they hear that one, once
await cf("q", 200)
await web("q", 0); await web("q", 0)
assert.deepEqual(titles().slice(1), ["Recovered: HERETIC: q.example is down", "checker: q unreachable"])
await web("q", 200)
assert.equal(titles().at(-1), "Recovered: checker: q unreachable")

// a www warning doesn't hush an error, and another page or subdomain is its own alert
clear()
for (let i = 0; i < 2; i++) await push({ domains: [site("r", at("r.example", 200), at("www.r.example", 522))] })
await web("r", 522)
assert.deepEqual(titles(), ["HERETIC: r.example www address is down", "checker: r check failed"])
clear()
await cf("t", 522); await cf("t", 522)
await web("t", 522, "https://t.example/shop"); await web("t2", 522, "https://jobs.t.example/")
assert.equal(told.length, 3)

// someone who only gets the second system's alerts still gets theirs
clear()
await db.from("grants").insert({ grantee_id: "guest", grantee_email: "guest@example.com", resource_type: "system", resource_id: agent.id, role: "manager" })
await cf("v", 522); await cf("v", 522); await web("v", 522)
assert.deepEqual(titles(), ["HERETIC: v.example is down", "checker: v check failed"])
globalThis.fetch = realFetch

// Traffic by hostname: whole in its own table, slim on the record, absent from history.
{
  const row = { host: "a.example.com", total: 3, daily: [1, 2], bytes: [10, 20], status: { "5xx": [0, 2] } }
  const stored = async () => (await db.from("cf_zone_hosts").select("data").eq("unique_id", "cf-domain-z1").maybeSingle()).data
  await push({ domains: [zone("active", { hosts: { start: today, rows: [row] } })] })
  assert.deepEqual((await stored()).data.rows, [row])
  assert.deepEqual((await state("cf-domain-z1")).data.domain.hosts, { start: today, rows: [{ host: "a.example.com", total: 3, daily: [1, 2] }] })
  const { data: past } = await db.from("client_state_history").select("data").eq("unique_id", "cf-domain-z1")
  assert.ok(past.length && past.every((h: any) => h.data.domain.hosts === undefined))
  // A failed read, or an older reporter's bare counts, leaves the last good one.
  await push({ domains: [zone("active", { hosts: { error: "no" } })] })
  await push({ domains: [zone("active", { hosts: { rows: [{ host: "b.example.com", total: 1, daily: [1] }] } })] })
  assert.deepEqual((await stored()).data.rows, [row])
}

console.log("cloudflare.check: ok")
