/**
 * History reads, ported from the frontend's routes: clientstate/history,
 * history-batch, cf-history, suspects, overview/history, activity/probes and
 * system/events. Same response shapes.
 *
 * The two Postgres series functions (history_batch_series and
 * history_value_series) took the latest sample in each of N equal buckets per
 * service and derived numbers from it in SQL. Here that's one indexed lookup
 * per bucket and the same derivations in JS, so a wide window still reads
 * N rows per service, not every report in it.
 */
import { clientStateToService } from "~/utils/fleetAdapter"
import { chartValue } from "~/utils/fleet"
import { memPct, osTimes, directCpu } from "~/server/utils/metrics"
import { SUSPECT_THREE_MONTHS_DAYS } from "~/utils/suspectNetworks"
import { seesService, type Scope } from "./access"
import { HttpError } from "./ctx"
import type { Db } from "./db"

const BAR_TYPES = ["os", "pm2", "docker", "lxc", "lxc-container"]
// Services with one number worth watching. cloudflare-domain is left out on
// purpose: its sparkline is the daily threat series the adapter builds.
const VALUE_TYPES = ["web", "website", "cloudflare-worker-script", "cloudflare-project", "device"]
const BATCH_RANGE_MIN: Record<string, number> = { "1h": 60, "24h": 1440, "7d": 10080, "30d": 43200 }
const BATCH_POINTS = 48

type Pair = { id: string; unique_id: string; system_id: string; type: string }
type Sample = { data: any; created_at: string }

/** The latest sample in each of `buckets` equal slices of [since, now), oldest first. */
export function sampled(sql: SqlStorage, pair: { unique_id: string; system_id: string }, sinceMs: number, buckets: number): Sample[] {
  const sec = Math.max(1, (Date.now() - sinceMs) / 1000 / Math.max(1, buckets))
  const out: Sample[] = []
  for (let b = 0; b < buckets; b++) {
    const from = new Date(sinceMs + b * sec * 1000).toISOString()
    const to = new Date(sinceMs + (b + 1) * sec * 1000).toISOString()
    const row = sql.exec<{ data: string; created_at: string }>(
      `select data, created_at from client_state_history
       where unique_id = ? and system_id = ? and created_at >= ? and created_at < ?
       order by created_at desc limit 1`,
      pair.unique_id, pair.system_id, from, to,
    ).toArray()[0]
    if (row) out.push({ data: JSON.parse(row.data), created_at: row.created_at })
  }
  return out
}

/** history_batch_series for one service: cpu (os as a delta between samples), mem, disk, net. */
export function barSeries(type: string, samples: Sample[]) {
  const out: { cpu: number | null; mem: number | null; disk: number | null; net: number | null }[] = []
  let prev: { idle: number; total: number } | null = null
  for (const s of samples) {
    const d = s.data || {}
    if (type === "os") {
      const t = osTimes(d)
      const cpu = prev && t.total > prev.total ? Math.max(0, Math.min(100, Math.round((1 - (t.idle - prev.idle) / (t.total - prev.total)) * 100))) : null
      prev = t
      const disks = Array.isArray(d.disks) ? d.disks : []
      out.push({
        cpu,
        mem: memPct(d),
        disk: disks.reduce((m: number, x: any) => Math.max(m, Math.max(0, Math.min(100, Math.round(Number(x?.pct) || 0)))), 0),
        // Only from samples that recorded network at all.
        net: d.network ? (Number(d.network.rxRate) || 0) + (Number(d.network.txRate) || 0) : null,
      })
    } else {
      const nw = type === "lxc-container" ? d.container?.network : null
      out.push({ cpu: directCpu(type, d), mem: null, disk: null, net: nw ? (Number(nw.rxRate) || 0) + (Number(nw.txRate) || 0) : null })
    }
  }
  return out
}

/** history_value_series for one sample: the one number a non-bar service charts. */
export function valueOf(type: string, d: any): number | null {
  if (type === "web" || type === "website") return Math.round(Number(d?.duration) || 0)
  if (type === "cloudflare-worker-script") return Number(d?.script?.requests) || 0
  if (type === "cloudflare-project") return Number(d?.project?.analytics?.requests) || 0
  if (type === "device") {
    const sw = d?.sources?.tplinkswitch || (d?.sources?.snmp?.kind === "switch" ? d.sources.snmp : null)
    if (!Array.isArray(sw?.interfaces)) return null
    return sw.interfaces.reduce((s: number, i: any) => s + (Number(i?.inBps) || 0) + (Number(i?.outBps) || 0), 0)
  }
  return null
}

const median = (a: number[]) => { const b = [...a].sort((x, y) => x - y); return b.length ? b[b.length >> 1]! : 0 }
/** The usual time between reports, 0 with fewer than two. */
const usualGap = (times: number[]) => median(times.slice(1).map((t, i) => t - times[i]!))

/**
 * Readings on an even clock: `n` slots across [from, to], each the average of
 * its readings, so a chart that spaces its points evenly puts each at its real
 * time. Up to `bridge` slots nobody reported in are drawn through (reports
 * arrive a little early or late). A longer silence stays null, and so does a
 * report that came without this reading.
 */
export function clock(times: number[], from: number, to: number, n: number, bridge = 1) {
  const slots = times.map((t) => Math.max(0, Math.min(n - 1, Math.floor(((t - from) / (to - from)) * n))))
  const reported = new Set(slots)
  return (values: ArrayLike<number | null | undefined>, digits = 0): (number | null)[] => {
    const sum = Array<number>(n).fill(0), count = Array<number>(n).fill(0)
    slots.forEach((slot, i) => { const v = values[i]; if (v != null) { sum[slot]! += v; count[slot]!++ } })
    if (!count.some(Boolean)) return []
    const say = (v: number) => (digits < 0 ? v : Math.round(v * 10 ** digits) / 10 ** digits)
    const out = sum.map((v, i) => (count[i] ? say(v / count[i]!) : null))
    for (let i = 1; i < n; i++) {
      if (!count[i - 1] || reported.has(i)) continue
      let end = i
      while (end < n && !reported.has(end)) end++
      // The last report holds up to now while the next isn't due yet.
      const a = out[i - 1]!, b = end < n ? out[end] : a
      if (b != null && end - i <= bridge) for (let k = i; k < end; k++) out[k] = say(a + ((b - a) * (k - i + 1)) / (end - i + 1))
      i = end
    }
    return out
  }
}

/** Which kind of answer a web check got. `none` is no answer: a timeout, a refused connection. */
function statusClass(d: any): string {
  const code = Number(d?.status) || 0
  return code >= 200 && code < 600 ? `${Math.floor(code / 100)}xx` : "none"
}

/** How many reports of each kind fall in each slot. A slot without reports is null in all of them. */
export function countSlots(times: number[], kinds: string[], from: number, to: number, n: number): Record<string, (number | null)[]> {
  const slots = times.map((t) => Math.max(0, Math.min(n - 1, Math.floor(((t - from) / (to - from)) * n))))
  const out = Object.fromEntries([...new Set(kinds)].map((k) => [k, Array<number | null>(n).fill(null)]))
  slots.forEach((s) => { for (const a of Object.values(out)) a[s] ??= 0 })
  slots.forEach((s, i) => { out[kinds[i]!]![s]!++ })
  return out
}

async function visibleStates(db: Db, scope: Scope, types: string[]): Promise<Pair[]> {
  let q = db.from("client_states").select("id, unique_id, system_id, type").in("type", types).eq("archived", false)
  if (!scope.all) q = q.in("system_id", [...scope.systems])
  const { data } = await q
  return (data || []).filter((r: any) => seesService(scope, r))
}

/** One service the caller may see, or null: the same answer for "no such" and "not yours". */
async function visibleState(db: Db, scope: Scope, id: string) {
  const { data } = await db.from("client_states").select("id, unique_id, system_id, type").eq("id", id).maybeSingle()
  return data && seesService(scope, data) ? data : null
}

/** clientstate/history-batch: short series for every service on the board. */
export async function historyBatch(db: Db, sql: SqlStorage, scope: Scope, range: string) {
  const windowMin = BATCH_RANGE_MIN[range] ?? 60
  const sinceMs = Date.now() - windowMin * 60_000
  const states = await visibleStates(db, scope, [...BAR_TYPES, ...VALUE_TYPES])
  const out: Record<string, { cpu?: (number | null)[]; mem?: (number | null)[]; disk?: (number | null)[]; net?: (number | null)[]; val?: (number | null)[] }> = {}
  const done = new Map<string, Sample[]>()
  const samplesOf = (p: Pair) => {
    const k = `${p.unique_id}|${p.system_id}`
    if (!done.has(k)) done.set(k, sampled(sql, p, sinceMs, BATCH_POINTS))
    return done.get(k)!
  }
  const slotMs = (windowMin * 60_000) / BATCH_POINTS
  for (const p of states) {
    const samples = samplesOf(p)
    const times = samples.map((x) => Date.parse(x.created_at))
    // A check every five minutes leaves most of an hour's slots empty: that's
    // its pace, not a gap. Past a day the history is hourly, finer than a slot.
    const bridge = windowMin > 1440 ? 1 : Math.max(1, Math.ceil(usualGap(times) / slotMs))
    const place = clock(times, sinceMs, sinceMs + windowMin * 60_000, BATCH_POINTS, bridge)
    if (BAR_TYPES.includes(p.type)) {
      const rows = barSeries(p.type, samples)
      const cpu = place(rows.map((x) => x.cpu))
      if (!cpu.length) continue
      out[p.id] = { cpu, mem: place(rows.map((x) => x.mem)), disk: place(rows.map((x) => x.disk)), net: place(rows.map((x) => x.net)) }
    } else {
      const val = place(samples.map((x) => valueOf(p.type, x.data)))
      if (val.length) out[p.id] = { val }
    }
  }
  return out
}

/**
 * overview/history: the fleet's average cpu and mem per bucket.
 *
 * The frontend route read every report in the window and averaged all of them.
 * A day of a whole fleet's full reports is hundreds of MB, past a DO's 128 MB,
 * so this averages each service's sampled value per bucket instead, the same
 * sampling as the board's sparklines.
 */
export async function overviewHistory(db: Db, sql: SqlStorage, scope: Scope, rangeKey: string) {
  const BUCKETS = 60
  const windowMin = BATCH_RANGE_MIN[rangeKey] ?? 1440
  const sinceMs = Date.now() - windowMin * 60_000
  const bucketMs = (windowMin * 60_000) / BUCKETS
  const states = await visibleStates(db, scope, BAR_TYPES)
  const cpuSum = Array(BUCKETS).fill(0), cpuCnt = Array(BUCKETS).fill(0)
  const memSum = Array(BUCKETS).fill(0), memCnt = Array(BUCKETS).fill(0)
  const seen = new Set<string>()
  for (const p of states) {
    const k = `${p.unique_id}|${p.system_id}`
    if (seen.has(k)) continue
    seen.add(k)
    const samples = sampled(sql, p, sinceMs, BUCKETS)
    barSeries(p.type, samples).forEach((r, i) => {
      const bi = Math.max(0, Math.min(BUCKETS - 1, Math.floor((Date.parse(samples[i].created_at) - sinceMs) / bucketMs)))
      if (r.cpu != null) { cpuSum[bi] += r.cpu; cpuCnt[bi]++ }
      if (r.mem != null) { memSum[bi] += r.mem; memCnt[bi]++ }
    })
  }
  // Carry the last value across empty buckets, so a sparse window reads as a line.
  const fill = (sum: number[], cnt: number[]) => {
    let last = 0
    return sum.map((s, i) => (cnt[i] ? (last = Math.round(s / cnt[i])) : last))
  }
  return { range: rangeKey, buckets: BUCKETS, cpu: fill(cpuSum, cpuCnt), mem: fill(memSum, memCnt) }
}

const DETAIL_RANGE_MIN: Record<string, number> = { "1h": 60, "6h": 360, "24h": 1440, "7d": 10080, "30d": 43200 }
const MAX_POINTS = 200
/** Whole reports one chart reads. */
const MAX_ROWS = 5000
const HOUR = 3_600_000, DAY = 24 * HOUR

export interface HistoryQuery { id: string; range?: string; from?: string; to?: string; limit?: number }

/**
 * clientstate/history: one service's detail series, each evenly spaced over the
 * window with null where nothing was reported.
 */
export async function serviceHistory(db: Db, scope: Scope, q: HistoryQuery) {
  if (!q.id) throw new HttpError(400, "Missing service id")
  const cs = await visibleState(db, scope, q.id)
  if (!cs) return { cpu: [], mem: [] }
  const id = q.id
  const now = Date.now()
  const windowMin = DETAIL_RANGE_MIN[String(q.range || "24h")] ?? 1440
  const fromMs = Date.parse(String(q.from || ""))
  const toMs = Date.parse(String(q.to || ""))
  const explicit = Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs > fromMs
  const since = explicit ? new Date(fromMs).toISOString() : new Date(now - windowMin * 60_000).toISOString()
  const until = new Date(explicit ? toMs : now).toISOString()
  const legacyLimit = Number(q.limit) || 0
  const hist = (select: string) => db.from("client_state_history").select(select).eq("unique_id", cs.unique_id).eq("system_id", cs.system_id)

  // A Worker's day by the hour: the median of the reports in each hour, because
  // Cloudflare's analytics lag and one report can catch an hour half counted.
  if (cs.type === "cloudflare-worker-script") {
    const { data } = await hist("rq:data->script->recentRequests, re:data->script->recentErrors, created_at")
      .gte("created_at", new Date(now - 24 * HOUR).toISOString()).order("created_at", { ascending: true })
    const requests: number[] = [], errors: number[] = []
    for (let k = 23; k >= 0; k--) {
      const end = now - k * HOUR
      const inHour = (data || []).filter((r: any) => { const t = Date.parse(r.created_at); return t <= end && t > end - HOUR })
      requests.push(median(inHour.map((r: any) => Number(r.rq) || 0)))
      errors.push(median(inHour.map((r: any) => Number(r.re) || 0)))
    }
    return { cpu: [], mem: [], hours: { requests, errors } }
  }
  // A Pages project's deploys over 30 days: each report names its latest.
  if (cs.type === "cloudflare-project") {
    const { data } = await hist("dep:data->project->latest_deployment, created_at")
      .gte("created_at", new Date(Date.now() - 30 * 24 * 3_600_000).toISOString()).order("created_at", { ascending: false })
    const seen = new Map<string, { at: number; status: string; built: number | null }>()
    for (const r of (data || []) as any[]) {
      const d = r.dep
      if (!d?.id || seen.has(d.id)) continue
      const built = Date.parse(d.deployed_at) - Date.parse(d.created_on)
      seen.set(d.id, { at: Date.parse(d.deployed_at || d.created_on || r.created_at), status: String(d.status || ""), built: built > 0 ? built : null })
    }
    return { cpu: [], mem: [], deploys: [...seen.values()].filter((x) => Number.isFinite(x.at)).sort((a, b) => a.at - b.at) }
  }

  // A zone's history is only read for its suspect share and suspects.
  const zone = cs.type === "cloudflare-domain"
  const sn = "data->domain->trafficQuality->suspectNetworks"
  const cols = zone ? `share:${sn}->suspectShare, suspects:${sn}->suspects, created_at` : "data, created_at"
  let rows: any[]
  if (legacyLimit) {
    const { data } = await hist(cols).order("created_at", { ascending: false }).limit(Math.min(legacyLimit, 2000))
    rows = (data || []).slice().reverse()
  } else {
    const { data: stamps } = await hist("id, created_at").gte("created_at", since).lte("created_at", until).order("created_at", { ascending: true })
    if (stamps.length <= MAX_ROWS) {
      const { data } = await hist(cols).gte("created_at", since).lte("created_at", until).order("created_at", { ascending: true })
      rows = data || []
    } else {
      // An agent on a five second pace writes 17,000 whole reports a day: read
      // the last one in each of five slices per point.
      const first = Date.parse(since), slice = (Date.parse(until) - first) / (MAX_POINTS * 5)
      const ids = [...new Map(stamps.map((r: any) => [Math.floor((Date.parse(r.created_at) - first) / slice), r.id])).values()]
      rows = []
      // A Durable Object's query takes 100 parameters.
      for (let i = 0; i < ids.length; i += 90) rows.push(...((await hist(cols).in("id", ids.slice(i, i + 90)).order("created_at", { ascending: true })).data || []))
    }
  }
  if (zone) rows = rows.map((r: any) => ({ ...r, data: { domain: { trafficQuality: { suspectNetworks: r.share == null ? undefined : { suspectShare: r.share, suspects: r.suspects } } } } }))

  // Every series is indexed by report (`at`): a hole is a report without that reading.
  const cpu: number[] = [], mem: number[] = [], disk: number[] = [], net: number[] = [], netIn: number[] = [], netOut: number[] = []
  const ports: Record<string, number[]> = {}
  const boxes = new Map<string, { cpu: number[]; mem: number[]; net: number[] }>()
  const metricSeries: Record<string, number[]> = {}
  const tq: { total: number; by: Map<string, number> }[] = []
  const procs = new Map<string, { cpu: number[]; mem: number[] }>()
  let prev: { idle: number; total: number } | null = null
  for (const [at, r] of rows.entries()) {
    const d = r.data || {}
    if (cs.type === "cloudflare-domain") {
      const s = d?.domain?.trafficQuality?.suspectNetworks
      if (typeof s?.suspectShare === "number") {
        ;(metricSeries.SUSPECT ||= [])[at] = s.suspectShare
        const list: any[] = Array.isArray(s.suspects) ? s.suspects : []
        tq[at] = { total: s.suspectShare, by: new Map(list.map((x) => [String(x.asn), Number(x.share) || 0])) }
      }
    }
    if (!cs.type.startsWith("cloudflare")) {
      try {
        const service = clientStateToService({ id, type: cs.type, data: d } as any, { id: cs.system_id, name: "" } as any)
        const add = (label: string, v: number) => { (metricSeries[label] ||= [])[at] = v }
        for (const f of service.supabase?.figures || []) add(f.label, f.value)
        for (const m of service.metrics || []) {
          const v = chartValue(String(m.value))
          // A reading that stops being a number (PING DOWN) charts as 0, so the drop shows.
          if (v != null) add(m.label, v)
          else if (metricSeries[m.label]) metricSeries[m.label]![at] = 0
        }
      } catch {
        // An old sample the adapter can't read adds nothing.
      }
    }
    if (cs.type === "os") {
      const t = osTimes(d)
      if (prev && t.total > prev.total) cpu[at] = Math.max(0, Math.min(100, Math.round((1 - (t.idle - prev.idle) / (t.total - prev.total)) * 100)))
      prev = t
      mem[at] = memPct(d)
      const disks = Array.isArray(d?.disks) ? d.disks : []
      disk[at] = disks.reduce((m: number, x: any) => Math.max(m, Math.min(100, Math.round(Number(x?.pct) || 0))), 0)
      const rx = Number(d?.network?.rxRate) || 0
      const tx = Number(d?.network?.txRate) || 0
      netIn[at] = rx
      netOut[at] = tx
      net[at] = rx + tx
      for (const p of Array.isArray(d?.processes) ? d.processes : []) {
        const name = String(p?.name || "")
        if (!name) continue
        // Not in a report's list is 0, not a gap.
        let b = procs.get(name)
        if (!b) procs.set(name, (b = { cpu: Array(rows.length).fill(0), mem: Array(rows.length).fill(0) }))
        b.cpu[at] = Number(p.cpu) || 0
        b.mem[at] = Number(p.mem) || 0
      }
    } else if (cs.type === "device") {
      const sw = d?.sources?.tplinkswitch || (d?.sources?.snmp?.kind === "switch" ? d.sources.snmp : null)
      const ifs: any[] = Array.isArray(sw?.interfaces) ? sw.interfaces : []
      for (const i of ifs) {
        const name = String(i?.name || "")
        if (name) (ports[name] ||= [])[at] = (Number(i.inBps) || 0) + (Number(i.outBps) || 0)
      }
    } else {
      cpu[at] = directCpu(cs.type, d)
      if (cs.type === "lxc-container") {
        const rx = Number(d?.container?.network?.rxRate) || 0
        const tx = Number(d?.container?.network?.txRate) || 0
        netIn[at] = rx
        netOut[at] = tx
        net[at] = rx + tx
      }
      if (cs.type === "docker" || cs.type === "lxc") {
        for (const c of Array.isArray(d?.containers) ? d.containers : []) {
          const name = String(c?.service || c?.name || "")
          if (!name) continue
          let b = boxes.get(name)
          if (!b) boxes.set(name, (b = { cpu: Array(rows.length).fill(0), mem: Array(rows.length).fill(0), net: Array(rows.length).fill(0) }))
          b.cpu[at] = Number(c.cpu) || 0
          b.mem[at] = Number(c.mem) || 0
          b.net[at] = (Number(c.netIn ?? c.network?.rxRate) || 0) + (Number(c.netOut ?? c.network?.txRate) || 0)
        }
      }
    }
  }
  const times = rows.map((r: any) => Date.parse(r.created_at))
  // A web check's answers, counted by class: an average of 200 and 500 is neither.
  const answers = cs.type === "web" || cs.type === "website" ? rows.map((r) => statusClass(r.data)) : []
  // The last N reports are their own window.
  const from = legacyLimit ? times[0] ?? 0 : explicit ? fromMs : now - windowMin * 60_000
  const to = legacyLimit ? (times.at(-1) ?? 0) + 1 : explicit ? toMs : now
  // A slot no shorter than the reports are apart, or a sparse service's chart
  // would be mostly holes. Past a day the history is hourly (thinHistory).
  const apart = Math.max(usualGap(times), to - from > DAY ? HOUR : 0)
  const n = apart ? Math.max(2, Math.min(MAX_POINTS, Math.floor((to - from) / apart))) : MAX_POINTS
  const place = clock(times, from, to, n)
  const placeAll = (o: Iterable<[string, ArrayLike<number | null | undefined>]>, digits = 0) => Object.fromEntries([...o].map(([k, v]) => [k, place(v, digits)]))

  return {
    cpu: place(cpu),
    mem: place(mem),
    disk: place(disk),
    net: place(net),
    netIn: place(netIn),
    netOut: place(netOut),
    ...(Object.keys(ports).length
      ? { ports: placeAll(Object.entries(ports)), portTimes: Array.from({ length: n }, (_, i) => Math.round(from + ((i + 0.5) * (to - from)) / n)) }
      : {}),
    ...(answers.length ? { statuses: countSlots(times, answers, from, to, n) } : {}),
    ...(tq.length
      ? {
        suspects: {
          total: place(Array.from(tq, (x) => x?.total), -1),
          byAsn: placeAll([...new Set(tq.flatMap((x) => [...x.by.keys()]))].map((a) => [a, Array.from(tq, (x) => x && (x.by.get(a) ?? 0))]), -1),
        },
      }
      : {}),
    ...(Object.keys(metricSeries).length ? { metrics: placeAll(Object.entries(metricSeries), -1) } : {}),
    ...(procs.size ? { processes: Object.fromEntries([...procs].map(([k, b]) => [k, { cpu: place(b.cpu, 2), mem: place(b.mem) }])) } : {}),
    ...(boxes.size ? { containers: Object.fromEntries([...boxes].map(([k, b]) => [k, { cpu: place(b.cpu, 2), mem: place(b.mem), net: place(b.net) }])) } : {}),
  }
}

const CF_RANGE_DAYS: Record<string, number> = { "30d": 30, "90d": 90, "180d": 180, "1y": 365, "all": 3650 }

/** clientstate/cf-history: a zone's accumulated daily traffic, and its last 30 days by hostname. */
export async function cfHistory(db: Db, scope: Scope, id: string, range: string) {
  if (!id) throw new HttpError(400, "Missing service id")
  const cs = await visibleState(db, scope, id)
  if (!cs) return { series: [] }
  const since = new Date(Date.now() - (CF_RANGE_DAYS[range] ?? 90) * 86_400_000).toISOString().slice(0, 10)
  const { data } = await db.from("cf_zone_daily").select("day, requests, bandwidth, threats, uniques, status")
    .eq("unique_id", cs.unique_id).eq("system_id", cs.system_id).gte("day", since).order("day", { ascending: true }).limit(4000)
  const { data: byHost } = await db.from("cf_zone_hosts").select("data").eq("unique_id", cs.unique_id).eq("system_id", cs.system_id).maybeSingle()
  return {
    ...(byHost ? { hosts: byHost.data } : {}),
    series: (data || []).map((r: any) => ({
      timestamp: r.day,
      requests: Number(r.requests) || 0,
      bandwidth: Number(r.bandwidth) || 0,
      threats: Number(r.threats) || 0,
      uniques: Number(r.uniques) || 0,
      ...(r.status ? { status: r.status } : {}),
    })),
  }
}

const SUSPECT_RANGE_DAYS: Record<string, number> = { "7d": 7, "30d": 30, "3m": SUSPECT_THREE_MONTHS_DAYS }

/** clientstate/suspects: a zone's suspect-network reports, whole, for the detail view. */
export async function suspects(db: Db, scope: Scope, id: string, range: string) {
  if (!id) throw new HttpError(400, "Missing service id")
  const cs = await visibleState(db, scope, id)
  if (!cs) throw new HttpError(404, "Service not found")
  const { data: sys } = await db.from("systems").select("user_id, org_id").eq("id", cs.system_id).maybeSingle()
  const sn = "data->domain->trafficQuality->suspectNetworks"
  const since = new Date(Date.now() - (SUSPECT_RANGE_DAYS[range] ?? 30) * 86_400_000).toISOString()
  const { data } = await db.from("client_state_history")
    .select(`share:${sn}->suspectShare, suspects:${sn}->suspects, created_at`)
    .eq("unique_id", cs.unique_id).eq("system_id", cs.system_id).gte("created_at", since).order("created_at", { ascending: true })
  const samples = (data || [])
    .filter((r: any) => typeof r.share === "number")
    .map((r: any) => ({ at: Date.parse(r.created_at), share: r.share, suspects: Array.isArray(r.suspects) ? r.suspects : [] }))
  // `account` names whose archived months to read: the key the export used.
  return { samples, systemId: cs.system_id, uniqueId: cs.unique_id, account: sys ? (sys.org_id ?? sys.user_id) : null }
}

/** activity/probes: daily probe counts for every zone the caller can see. Paths only on each zone's newest day. */
export async function probes(db: Db, scope: Scope) {
  const zones = await visibleStates(db, scope, ["cloudflare-domain"])
  if (!zones.length) return { rows: [] }
  const idFor = new Map(zones.map((z) => [`${z.system_id}|${z.unique_id}`, z.id]))
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10)
  const { data } = await db.from("cf_zone_daily")
    .select("system_id, unique_id, day, probes, probes_cms, probes_served, probe_paths")
    .in("system_id", [...new Set(zones.map((z) => z.system_id))]).gte("day", since).not("probes", "is", null)
    .order("day", { ascending: false }).order("unique_id", { ascending: true })
  const rows: any[] = []
  const seen = new Set<string>()
  for (const r of data || []) {
    const key = `${r.system_id}|${r.unique_id}`
    const id = idFor.get(key)
    if (!id) continue
    rows.push({ id, day: r.day, probes: Number(r.probes) || 0, cms: Number(r.probes_cms) || 0, served: Number(r.probes_served) || 0, paths: seen.has(key) ? undefined : r.probe_paths || [] })
    seen.add(key)
  }
  return { rows }
}

export interface EventsQuery { id?: string; systemId?: string; limit?: number; offset?: number; source?: string; detail?: string; service?: string }

/**
 * system/events: every alert a system raised, open or resolved. Events belong
 * to the system; group grantees don't get them, since a system-level alert can
 * name services they weren't given.
 */
export async function systemEvents(db: Db, scope: Scope, q: EventsQuery) {
  const uuid = /^[0-9a-f-]{36}$/i
  const eventId = String(q.id || "")
  let systemId = String(q.systemId || "")
  const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 200)
  const offset = Math.max(Number(q.offset) || 0, 0)
  if (uuid.test(eventId)) {
    const { data: row } = await db.from("notifications").select("system_id").eq("id", eventId).maybeSingle()
    systemId = row?.system_id || ""
    if (!systemId) throw new HttpError(404, "Event not found")
  }
  if (!uuid.test(systemId)) throw new HttpError(400, "Missing systemId")
  const { data: system } = await db.from("systems").select("id").eq("id", systemId).maybeSingle()
  // Same answer for "no such system" and "not yours".
  if (!system || !(scope.all || scope.alertSystems.has(systemId))) throw new HttpError(404, "System not found")
  let rows = db.from("notifications")
    .select("id, system_id, type, title, message, source, source_detail, metadata, created_at, resolved_at", { count: "exact" })
    .eq("system_id", systemId).order("created_at", { ascending: false }).range(offset, offset + limit - 1)
  if (uuid.test(eventId)) rows = rows.eq("id", eventId)
  if (q.source) rows = rows.eq("source", String(q.source))
  if (q.detail) rows = rows.eq("source_detail", String(q.detail))
  // One service's events, by the system page's rule: a finding names its
  // service in metadata.service, a status alert carries it as source_detail,
  // and cluster alerts (filed on a member host) stay.
  if (q.service) {
    const uid = String(q.service)
    // or() splits on commas and parens; a unique id holding one can't be expressed.
    if (/[,()]/.test(uid)) throw new HttpError(400, "Unsupported service id")
    rows = rows.or(`metadata->>service.eq.${uid},source_detail.eq.${uid},source.eq.cluster`)
  }
  const { data, count } = await rows
  return { success: true, events: data || [], total: count ?? 0 }
}
