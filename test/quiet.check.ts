// Unknown routes answer a bare 404; a route's own error passes through untouched.
import assert from "node:assert/strict"
import { quiet } from "../worker/quiet.mjs"

const h3 = (status: number, statusMessage: string) =>
  new Response(JSON.stringify({ error: true, url: "https://t.example/x", statusCode: status, statusMessage }), { status, headers: { "content-type": "application/json" } })

const unknown = await quiet(h3(404, "Cannot find any route matching /x."))
assert.equal(unknown.status, 404)
assert.equal(await unknown.text(), "Not found")

// MCP clients read the 405 from GET /api/mcp as "no event stream here".
const wrongMethod = await quiet(h3(405, "Method Not Allowed"))
assert.equal(wrongMethod.status, 405)

const own = await quiet(h3(404, "No such system"))
assert.equal(own.status, 404)
assert.match(await own.text(), /No such system/)

const ok = new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
assert.equal(await quiet(ok), ok)

console.log("quiet check: ok")
