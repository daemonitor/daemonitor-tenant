/**
 * Handing a tenant to another of its members. The old owner stays on as a
 * manager, so a transfer never locks anyone out by itself.
 */
import { atLeast, roleOf } from "./access"
import type { Db } from "./db"
import { HttpError } from "./ctx"
import type { Identity } from "./jwt"

/**
 * Rows stamped with the tenant owner rather than with whoever made them. Alerts
 * go to systems.user_id, so left behind these would keep reaching the old owner.
 * Personal rows (views, api_keys, notification_channels) stay with their person.
 */
const OWNER_STAMPED = ["systems", "groups", "clusters", "web_monitors", "incidents", "notifications", "events"]

/**
 * Make a member the owner. `userId` comes with the call because an invited
 * member has no id here until they first open the tenant. Asking again for
 * someone who already owns it succeeds, so daemonitor.com can retry after its
 * own half failed.
 */
export async function transferOwnership(db: Db, sql: SqlStorage, atomically: (fn: () => void) => void, who: Identity, to: { email: string; userId: string }) {
  const role = await roleOf(db, who)
  if (!atLeast(role, "manager")) throw new HttpError(403, "Only the owner can transfer this tenant")
  const email = String(to.email || "").trim().toLowerCase()
  const userId = String(to.userId || "")
  if (!email || !userId) throw new HttpError(400, "A transfer needs the new owner's email and user id")

  const { data: byId } = await db.from("members").select("id, user_id, role").eq("user_id", userId).maybeSingle()
  const { data: byEmail } = byId ? { data: null } : await db.from("members").select("id, user_id, role").eq("email", email).maybeSingle()
  const target = byId || byEmail
  if (target?.role === "owner" && target.user_id === userId) return { success: true, changed: false }
  if (role !== "owner") throw new HttpError(403, "Only the owner can transfer this tenant")
  if (!target) throw new HttpError(404, "Invite them to this tenant first")
  if (target.user_id && target.user_id !== userId) throw new HttpError(409, "That email belongs to a different member here")

  atomically(() => {
    // The archive files each month under coalesce(org_id, user_id). Pinning the
    // old id keeps a system's past and future months in one place.
    sql.exec("update systems set org_id = user_id where org_id is null and user_id = ?", who.sub)
    for (const t of OWNER_STAMPED) sql.exec(`update ${t} set user_id = ? where user_id = ?`, userId, who.sub)
    sql.exec("update members set role = 'manager' where role = 'owner'")
    sql.exec("update members set role = 'owner', user_id = ? where id = ?", userId, target.id)
  })
  return { success: true, changed: true }
}
