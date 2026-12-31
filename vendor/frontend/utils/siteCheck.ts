// Whether a site loads, from the two things that ask: Cloudflare's reporter requests a
// zone's bare domain and www, and a web check requests one address from your own machine.
// The tenant decides what counts as down in both cases; it is never re-judged here.
import type { Level } from '~/types/fleet'

export type SiteCheck = {
  checks: { host: string; status?: number; error?: string; at?: string }[]
  /** 'www' is a dead www beside a working bare domain. */
  down: 'site' | 'www' | null
}
/** What a web check reported, as the adapter passes it on. */
export type WebReport = { url: string; status: number; error?: string; content?: boolean; originOnly?: boolean; originDown?: boolean; stale?: boolean }

/** What broke, which picks the icon. `good` is nothing. */
export type SiteIcon = 'good' | 'bad' | 'lock' | 'certificate' | 'clock' | 'plug' | 'route' | 'unknown' | 'content'
/** One address that was requested, and what came back. */
export type SiteHost = { host: string; level: Level; by: 'Web check' | 'Cloudflare'; text: string }
/** One site, however many checks watch it. */
export type Site = {
  name: string
  /** The domain without www, when this check is of its home page. Checks sharing a key are of the same site. */
  key?: string
  level: Level
  /** 'www' is a dead www beside a working bare domain; 'silent' is a web check that stopped reporting. */
  state: 'ok' | 'down' | 'www' | 'silent' | 'warn'
  icon: SiteIcon
  /** The fault in a word or a code, for the row. */
  said?: string
  /** The state in words, for the popover. */
  words: string
  code?: number
  hosts: SiteHost[]
}

const BY_CODE: Record<number, SiteIcon> = { 521: 'plug', 522: 'clock', 523: 'route', 525: 'lock', 526: 'certificate', 530: 'unknown' }
const bare = (host: string) => host.replace(/^www\./, '')
const RANK: Record<Level, number> = { crit: 3, warn: 2, ok: 1, standby: 0 }

/** Cloudflare's codes for "I couldn't reach the origin". Same list as the tenant's. */
export const UNREACHABLE: Record<number, string> = {
  520: "the origin sent a reply Cloudflare couldn't read",
  521: 'the origin refused the connection',
  522: 'the connection to the origin timed out',
  523: 'Cloudflare has no route to the origin',
  525: 'SSL handshake with the origin failed',
  526: "the origin's SSL certificate isn't valid",
  530: "Cloudflare couldn't find the origin",
}

/** One zone's site, or null when nothing was checked or no check finished. */
export function zoneSite(zone: string, site?: SiteCheck): Site | null {
  if (!site?.checks.length || (!site.down && !site.checks.some((c) => c.status))) return null
  const { checks, down } = site
  const main = checks.find((c) => c.host === zone) || checks[0]!
  const level: Level = down === 'site' ? 'crit' : down === 'www' ? 'warn' : 'ok'
  const failed = (c: SiteCheck['checks'][number]) => !!UNREACHABLE[c.status!]
  const blamed = down === 'site' ? main : down === 'www' ? checks.find((c) => c !== main && failed(c)) : undefined
  // Missing when the last check didn't finish and the tenant kept its verdict.
  const code = blamed && failed(blamed) ? blamed.status : undefined
  return {
    name: zone, key: bare(zone), level, code,
    state: down === 'site' ? 'down' : down || 'ok',
    icon: down ? BY_CODE[code!] || 'bad' : 'good',
    said: down ? `${down === 'www' ? 'www ' : ''}${code ?? 'down'}` : undefined,
    words: down === 'site' ? 'Down' : down ? 'Down on www only' : 'Answering',
    hosts: checks.map((c): SiteHost => ({
      host: c.host,
      by: 'Cloudflare',
      level: failed(c) ? (level === 'ok' ? 'warn' : level) : c.status ? 'ok' : 'standby',
      text: (failed(c) ? `${c.status}, ${UNREACHABLE[c.status!]}` : c.status ? `answered ${c.status}` : `the last check didn't finish: ${c.error || 'no reason given'}`)
        + (c.at ? ` (redirected to ${c.at})` : ''),
    })),
  }
}

// Why a request got no reply at all. The checker sends only the error's text, and Node's
// is often just "fetch failed", which says nothing about the cause.
function noReply(error: string): [SiteIcon, string] {
  if (/abort|time[d ]*out/i.test(error)) return ['clock', 'timeout']
  if (/certificate|self.signed|CERT_/i.test(error)) return ['certificate', 'certificate']
  if (/ECONNREFUSED|refused/i.test(error)) return ['plug', 'refused']
  if (/ENOTFOUND|EAI_AGAIN/.test(error)) return ['unknown', 'no DNS']
  return ['bad', 'no reply']
}

/** One web check's site. `level` is the service's own, as the tenant judged it. */
export function webSite(name: string, level: Level, r?: WebReport): Site {
  let url: URL | undefined
  try { url = new URL(/^https?:/i.test(r?.url || '') ? r!.url : `https://${r?.url}`) } catch { /* no address reported */ }
  const site: Site = {
    name, level, state: 'ok', icon: 'good', words: 'Answering',
    // An origin-only check never visits the public address, so it isn't a check of that site.
    key: r?.url && url && url.pathname === '/' && !url.search && !url.port && !r.originOnly ? bare(url.hostname) : undefined,
    hosts: [],
  }
  const fault = (state: Site['state'], icon: SiteIcon, words: string, said?: string) => Object.assign(site, { state, icon, words, said })
  const answered = !!r && r.status >= 200 && r.status < 400
  if (r?.stale) fault('silent', 'unknown', 'The checker stopped reporting', 'no report')
  else if (level === 'crit') {
    if (r?.error) { const [icon, said] = noReply(r.error); fault('down', icon, 'Down', said) }
    else if (r?.content && answered) fault('down', 'content', 'Wrong content', 'wrong content')
    else fault('down', BY_CODE[r?.status || 0] || 'bad', 'Down', String(r?.status || 'down'))
  } else if (level === 'warn') {
    if (r?.originDown) fault('warn', 'plug', 'Answering, but its origin is failing', 'origin')
    else if (r && !answered && r.status) fault('warn', 'bad', `Answered ${r.status}`, String(r.status))
    else fault('warn', 'clock', 'Answering slowly')
  }
  if (site.state === 'down' && r?.status) site.code = r.status
  if (url && r?.url) site.hosts.push({
    host: site.key ? url.hostname : name, by: 'Web check', level,
    text: site.state === 'silent' ? 'stopped reporting'
      : r.error ? (site.said === 'timeout' ? 'timed out' : r.error) : `${r.status && !UNREACHABLE[r.status] ? 'answered ' : ''}${r.status || 'answered'}${r.status && UNREACHABLE[r.status] ? `, ${UNREACHABLE[r.status]}` : ''}${site.icon === 'content' ? ', wrong content' : ''}`,
  })
  return site
}

/** Two lists of sites as one. A web check and a zone's check of the same site become one site, at the worse of the two. */
export function mergeSites(a: Site[], b: Site[]): Site[] {
  const out = [...a]
  const asked = (s: Site, by: SiteHost['by']) => s.hosts.some((h) => h.by === by)
  for (const s of b) {
    // Two web checks of one address stay two: they can expect different things of it.
    const i = s.key ? out.findIndex((o) => o.key === s.key && !s.hosts.some((h) => asked(o, h.by))) : -1
    if (i < 0) { out.push(s); continue }
    const o = out[i]!
    // On a tie, the one that can say why.
    const lead = RANK[s.level] - RANK[o.level] || Number(!!s.code) - Number(!!o.code)
    out[i] = { ...(lead > 0 ? s : o), hosts: [...o.hosts, ...s.hosts] }
  }
  return out
}

/** What each address of a site answered, one entry an address, both checks under it. */
export function siteHosts(site: Site): { host: string; level: Level; text: string }[] {
  const both = new Set(site.hosts.map((h) => h.by)).size > 1
  const by = new Map<string, SiteHost[]>()
  for (const h of site.hosts) by.set(h.host, [...(by.get(h.host) || []), h])
  return [...by].map(([host, list]) => ({
    host,
    level: list.reduce((l, h) => (RANK[h.level] > RANK[l] ? h.level : l), 'standby' as Level),
    text: list.sort((a, b) => b.by.localeCompare(a.by)).map((h) => (both ? `${h.by}: ${h.text}` : h.text)).join('\n'),
  }))
}
