// Unknown paths get a bare 404, so the tenant doesn't describe itself to whoever
// probes it. Nitro's own answer is a JSON body naming the router ("Cannot find any
// route matching /x"). Errors a route raises on purpose (a missing system, a bad
// key) pass through, and so do 405s: MCP clients expect one from GET /api/mcp.

const ROUTER = /^Cannot find any route matching /

export async function quiet(response) {
  if (response.status !== 404) return response
  if (!(response.headers.get("content-type") || "").includes("json")) return response
  const text = await response.text()
  let message = ""
  try { message = JSON.parse(text).statusMessage || "" } catch {}
  if (ROUTER.test(message)) return new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } })
  return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers })
}
