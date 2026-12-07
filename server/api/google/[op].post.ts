// Search Console from the browser, as the signed-in person: inspect for any
// reader, publish (ask Google to crawl) for managers. MCP keeps its own path.
import { runOp } from "../../utils/op"
import { google } from "../../utils/google"

export default defineEventHandler(async (event) => {
  const op = getRouterParam(event, "op") || ""
  if (op !== "inspect" && op !== "publish") throw createError({ statusCode: 404, message: "Not found" })
  await runOp(event, "googleRead", {}, "session")
  const body = (await readBody(event)) || {}
  return google(event, op, body, () => runOp(event, "googleWrite", {}, "session"))
})
