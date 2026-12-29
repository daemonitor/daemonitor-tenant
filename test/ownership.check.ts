// Handing a tenant over: who may, what moves with it, what stays put.
import assert from "node:assert/strict"
import { freshSql } from "./sqlite"
import { sqlClient } from "../server/fleet/db"
import { ownerId, roleOf } from "../server/fleet/access"
import { transferOwnership } from "../server/fleet/ownership"

const sql = freshSql()
const db = sqlClient(sql)
const id = (sub: string, email = `${sub}@acme.test`) => ({ sub, email, emailVerified: true })
const old = id("u-old"), next = id("u-next"), mgr = id("u-mgr")
const go = (who: any, email: string, userId: string) => transferOwnership(db, sql, (fn) => fn(), who, { email, userId })

await db.from("members").insert({ user_id: old.sub, email: old.email, role: "owner" })
await db.from("members").insert({ user_id: mgr.sub, email: mgr.email, role: "manager" })
await db.from("members").insert({ email: next.email, role: "viewer" }) // invited, never opened it
await db.from("systems").insert({ user_id: old.sub, name: "web-01", slug: "web-01", key_hash: "k1" })
await db.from("groups").insert({ user_id: old.sub, name: "Sites" })
await db.from("notifications").insert({ user_id: old.sub, title: "t", message: "m" })
await db.from("api_keys").insert({ user_id: old.sub, name: "mine", key_hash: "a1" })

// refused, and nothing moves
await assert.rejects(go(mgr, next.email, next.sub), /Only the owner/)
await assert.rejects(go(id("u-stranger"), next.email, next.sub), /Only the owner/)
await assert.rejects(go(old, "nobody@acme.test", "u-nobody"), /Invite them/)
await assert.rejects(go(old, mgr.email, "u-impostor"), /different member/)
await assert.rejects(go(old, next.email, ""), /needs the new owner/)
assert.equal(await ownerId(db), old.sub)

assert.deepEqual(await go(old, next.email.toUpperCase(), next.sub), { success: true, changed: true })
assert.equal(await ownerId(db), next.sub)
assert.equal(await roleOf(db, next), "owner")
assert.equal(await roleOf(db, old), "manager", "the old owner keeps access")
assert.equal(await roleOf(db, mgr), "manager")
const { data: owners } = await db.from("members").select("id").eq("role", "owner")
assert.equal(owners.length, 1)

for (const t of ["systems", "groups", "notifications"]) {
  const { data } = await db.from(t).select("user_id")
  assert.deepEqual(data, [{ user_id: next.sub }], `${t} follow the owner`)
}
const { data: keys } = await db.from("api_keys").select("user_id")
assert.deepEqual(keys, [{ user_id: old.sub }], "personal rows stay")
const archivedUnder = () => sql.exec("select coalesce(org_id, user_id) as a from systems").toArray()[0].a
assert.equal(archivedUnder(), old.sub, "archived months stay under one account")

// a retry by the old owner, now a manager, is a success that changes nothing
assert.deepEqual(await go(old, next.email, next.sub), { success: true, changed: false })
await assert.rejects(go(old, mgr.email, mgr.sub), /Only the owner/)

// and on again: the archive stays pinned to the first
await go(next, mgr.email, mgr.sub)
assert.equal(await ownerId(db), mgr.sub)
assert.equal(archivedUnder(), old.sub)

console.log("ownership.check: ok")
