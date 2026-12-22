// Laravel and Forge verdicts: what is an outage, what is a warning, what is fine.
import assert from "node:assert/strict"
import { forgeStatus, laravelStatus } from "../server/fleet/laravel"
import { sqlClient } from "../server/fleet/db"
import { freshSql } from "./sqlite"
import { ingest } from "../server/fleet/ingest"
import { hashKey } from "../server/fleet/keys"

const app = { app: "shop", queues: [{ connection: "redis", queue: "default", size: 3 }], queueWarn: 100, failedLastHour: 0, horizon: "running", failures: {} }
assert.equal(laravelStatus(app).status, "online")
assert.equal(laravelStatus({ ...app, failures: { database: "SQLSTATE[HY000] [2002] refused" } }).status, "error")
assert.equal(laravelStatus({ ...app, horizon: "inactive" }).status, "error")
assert.equal(laravelStatus({ ...app, horizon: null }).status, "online", "no Horizon installed is not a fault")
assert.equal(laravelStatus({ ...app, horizon: "paused" }).status, "warning")
assert.match(laravelStatus({ ...app, queues: [{ queue: "default", size: 100 }] }).reason!, /default has 100 jobs waiting/)
assert.match(laravelStatus({ ...app, failedLastHour: 2 }).reason!, /2 jobs failed/)
assert.equal(laravelStatus({ ...app, maintenance: true }).status, "warning")
assert.equal(laravelStatus({ ...app, queueWarn: null, queues: [{ queue: "default", size: 99999 }] }).status, "online", "no threshold, no backlog warning")

const server = {
  name: "app-1", reachable: true, revoked: false, isReady: true,
  sites: [{ name: "example.test", status: "deployed", lastDeploy: { status: "finished" }, heartbeats: [{ name: "schedule", status: "beating" }] }],
  processes: [{ command: "php artisan horizon", status: "running" }],
  monitors: [{ type: "disk", state: "OK" }],
  errors: [],
}
assert.equal(forgeStatus(server).status, "online")
assert.equal(forgeStatus({ ...server, reachable: false, error: "HTTP 401 from Forge" }).status, "error")
assert.equal(forgeStatus({ ...server, revoked: true }).status, "error")
assert.equal(forgeStatus({ ...server, processes: [{ command: "php artisan horizon", status: "fatal" }] }).status, "error")
assert.equal(forgeStatus({ ...server, processes: [{ command: "php artisan horizon", status: "restarting" }] }).status, "online", "a restart in progress is not down")
const failedDeploy = forgeStatus({ ...server, sites: [{ ...server.sites[0], lastDeploy: { status: "failed-build" } }] })
assert.equal(failedDeploy.status, "warning")
assert.match(failedDeploy.reason!, /deploy failed on example.test/)
assert.equal(forgeStatus({ ...server, sites: [{ ...server.sites[0], heartbeats: [{ name: "schedule", status: "missing" }] }] }).status, "warning")
assert.equal(forgeStatus({ ...server, monitors: [{ type: "disk", state: "ALERT" }] }).status, "warning")
assert.equal(forgeStatus({ ...server, errors: ["HTTP 500 from Forge /monitors"] }).status, "warning")
// An error carries the warnings with it, so one alert says everything.
assert.match(forgeStatus({ ...server, processes: [{ command: "q", status: "exited" }], monitors: [{ type: "disk", state: "ALERT" }] }).reason!, /q exited; Forge monitor alert: disk/)

// Through ingest: the app's push stamps last_seen, which is what checkOffline()
// reads, so an app whose scheduler dies goes OFFLINE.
const db = sqlClient(freshSql())
const { data: sys } = await db.from("systems").insert({ user_id: "owner", name: "app", slug: "app", key_hash: await hashKey("k1") }).select("id").single()
const push = (body: any) => ingest(db, { push: async () => {} } as any, { headers: { "x-system-key": "k1", "x-unique-id": "laravel-shop", "x-type": "laravel" }, body, clientIp: null })
await push(app)
const { data: after } = await db.from("systems").select("last_seen, status").eq("id", sys.id).single()
assert.ok(after.last_seen, "a laravel push stamps last_seen")
assert.equal(after.status, "online", "the first push takes the system out of pending")
await push({ ...app, horizon: "inactive" })
const { data: row } = await db.from("client_states").select("status, status_reason").eq("unique_id", "laravel-shop").single()
assert.equal(row.status, "error")
assert.match(row.status_reason, /Horizon is not running/)

console.log("laravel check: ok")
