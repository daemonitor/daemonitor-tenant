/**
 * A Supabase report leans on the one before it: CPU arrives as running totals,
 * and the security advisor and backups are only fetched once an hour.
 */
export function carrySupabase(body: any, prev: any): { stored: any; history: any } {
    const m = body?.metrics
    const was = prev?.metrics
    const total = m?.cpuTotalSec - was?.cpuTotalSec
    const idle = m?.cpuIdleSec - was?.cpuIdleSec
    // Not a number without two readings, and negative after a restart.
    // Supabase often serves the same reading twice: the last figure still stands.
    const cpuPct = total === 0 && idle === 0 ? was.cpuPct ?? null : total > 0 && idle >= 0 ? Math.max(0, Math.min(100, Math.round((1 - idle / total) * 100))) : null
    const metrics = m && cpuPct != null ? { ...m, cpuPct } : m
    const stored = { ...body, metrics, advisors: body?.advisors ?? prev?.advisors, backup: body?.backup ?? prev?.backup }
    // History is for the charts. The rest would be stored again with every report.
    const { advisors: _a, backup: _b, ...rest } = stored
    const { cpuTotalSec: _t, cpuIdleSec: _i, ...figures } = metrics || {}
    return { stored, history: metrics ? { ...rest, metrics: figures } : rest }
}
