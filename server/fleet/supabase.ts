/** Running totals since boot, and the per-second figure each becomes. */
const RATES = { netInTotal: "netIn", netOutTotal: "netOut", diskReadTotal: "diskRead", diskWriteTotal: "diskWrite", diskOpsTotal: "iops" } as const

/** Asked for less often than every report, so the last answer is kept in between. */
const SLOW = ["advisors", "backup", "traffic", "database"] as const

/**
 * A Supabase report leans on the one before it: CPU, network and disk activity
 * arrive as running totals, and the findings, backups, requests and table
 * sizes are only fetched every five minutes or every hour.
 */
export function carrySupabase(body: any, prev: any): { stored: any; history: any } {
    const m = body?.metrics
    const was = prev?.metrics
    const total = m?.cpuTotalSec - was?.cpuTotalSec
    const idle = m?.cpuIdleSec - was?.cpuIdleSec
    const worked: Record<string, number> = {}
    if (total === 0 && idle === 0) {
        // Supabase often serves the same reading twice: the last figures still stand.
        for (const k of ["cpuPct", ...Object.values(RATES)]) if (was[k] != null) worked[k] = was[k]
    } else if (total > 0 && idle >= 0) {
        // Not a number without two readings, and negative after a restart.
        worked.cpuPct = Math.max(0, Math.min(100, Math.round((1 - idle / total) * 100)))
        // Each CPU counts every second once, so they time the gap between two
        // readings. Report times don't: a reading can be older than its report.
        const seconds = total / m.cpus
        for (const [from, to] of Object.entries(RATES)) {
            const rate = (m[from] - was[from]) / seconds
            if (m[from] != null && was[from] != null && rate >= 0 && Number.isFinite(rate)) worked[to] = Math.round(rate * 10) / 10
        }
    }
    const metrics = m && { ...m, ...worked }
    const stored = { ...body, metrics: metrics ?? body?.metrics }
    const history = { ...body }
    for (const k of SLOW) {
        stored[k] = body?.[k] ?? prev?.[k]
        // History is for the charts. These would be stored again with every report.
        delete history[k]
    }
    if (metrics) {
        const figures = { ...metrics }
        for (const k of ["cpuTotalSec", "cpuIdleSec", "cpus", ...Object.keys(RATES)]) delete figures[k]
        history.metrics = figures
    }
    return { stored, history }
}
