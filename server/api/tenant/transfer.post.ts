// Hand this tenant to another member: { email, userId }. Owner only. Called by
// daemonitor.com, which looks the user id up and then updates its directory.
import { fleet } from "../../utils/fleet"
import { requireIdentity } from "../../utils/session"

export default defineEventHandler(async (event) => {
  const who = await requireIdentity(event)
  const body = await readBody(event)
  const r = await fleet(event).transferOwnership(who, { email: String(body?.email || ""), userId: String(body?.userId || "") })
  if (!r.ok) throw createError({ statusCode: r.statusCode, message: r.message })
  return r.value
})
