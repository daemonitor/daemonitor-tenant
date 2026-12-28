// DigitalOcean verdicts: what is an outage, what is a warning, what is fine.
import assert from "node:assert/strict"
import { digitalOceanStatus as v } from "../server/fleet/digitalocean"
import { sqlClient } from "../server/fleet/db"
import { freshSql } from "./sqlite"
import { ingest } from "../server/fleet/ingest"
import { hashKey } from "../server/fleet/keys"

const droplet = { kind: "droplet", name: "web", status: "active", diskPct: 41, memPct: 60, diskWarnPct: 80, diskCritPct: 90, memWarnPct: 95 }
assert.equal(v(droplet).status, "online")
assert.deepEqual(v({ ...droplet, status: "off" }), { status: "error", reason: "web: powered off" })
assert.deepEqual(v({ ...droplet, diskPct: 84 }), { status: "warning", reason: "web: disk 84% full" })
assert.equal(v({ ...droplet, diskPct: 90 }).status, "error")
assert.equal(v({ ...droplet, memPct: 94 }).status, "online")
assert.equal(v({ ...droplet, memPct: 96 }).status, "warning")
assert.equal(v({ ...droplet, diskPct: null, memPct: null }).status, "online", "no monitoring agent is not a fault")

const cluster = { kind: "database", name: "pg", status: "online", diskPct: null }
assert.equal(v(cluster).status, "online")
assert.equal(v({ ...cluster, status: "migrating" }).status, "warning")
assert.equal(v({ ...cluster, status: undefined }).status, "error")

const app = { kind: "app", name: "api", live: true, lastDeploy: { phase: "ACTIVE" }, restarts: 0 }
assert.equal(v(app).status, "online")
assert.equal(v({ ...app, live: false }).status, "error")
assert.deepEqual(v({ ...app, lastDeploy: { phase: "ERROR" } }), { status: "warning", reason: "api: latest deploy failed" })
assert.equal(v({ ...app, lastDeploy: { phase: "BUILDING" } }).status, "online")
assert.equal(v({ ...app, restarts: 2 }).status, "warning")

assert.equal(v({ kind: "digitalocean", name: "DigitalOcean", reachable: true, errors: [] }).status, "online")
assert.equal(v({ kind: "digitalocean", name: "DigitalOcean", reachable: false, error: "HTTP 401" }).status, "error")
assert.equal(v({ kind: "digitalocean", name: "DigitalOcean", reachable: true, errors: ["HTTP 429"] }).status, "warning")
// Through ingest: each type reaches its verdict.
const db = sqlClient(freshSql())
const { data: sys } = await db.from("systems").insert({ user_id: "owner", name: "app", slug: "app", key_hash: await hashKey("k1") }).select("id").single()
const push = (type: string, id: string, body: any) => ingest(db, { push: async () => {} } as any, { headers: { "x-system-key": "k1", "x-unique-id": id, "x-type": type }, body, clientIp: null })
await push("digitalocean-app", "do-app-a", app)
const seen = async () => (await db.from("systems").select("last_seen, status").eq("id", sys.id).single()).data
const { last_seen, status } = await seen()
assert.ok(last_seen, "checkOffline() and the reaper both need it")
assert.equal(status, "online", "no longer pending")
await push("digitalocean-droplet", "do-droplet-1", { ...droplet, status: "off" })
await db.from("systems").update({ last_seen: null, status: "pending" }).eq("id", sys.id)
await push("supabase", "supabase-abc", { ref: "abc", reachable: true, services: [], errors: [] })
assert.ok((await seen()).last_seen)
await db.from("client_states").delete().eq("unique_id", "supabase-abc")
const { data: rows } = await db.from("client_states").select("unique_id, status, status_reason").order("unique_id")
assert.deepEqual(rows.map((r: any) => [r.unique_id, r.status, r.status_reason]), [["do-app-a", "online", null], ["do-droplet-1", "error", "web: powered off"]])

console.log("digitalocean check: ok")
