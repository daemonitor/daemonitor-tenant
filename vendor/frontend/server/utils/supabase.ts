/**
 * Verdict for one Supabase project report (plugins/.../SupabasePlugin.ts).
 * Pure, so test/supabase.check.ts can run it without a server.
 */
export interface SupabaseVerdict { status: "online" | "warning" | "error"; reason?: string }

/** Project states that are a step on the way to healthy, not a fault yet. */
const TRANSIENT = new Set(["COMING_UP", "RESTORING", "UPGRADING", "RESTARTING", "RESIZING", "PAUSING", "GOING_DOWN", "UNKNOWN"])

/** Supabase deprecated `healthy` in favour of `status`, which an older report may lack. */
export const serviceHealthy = (s: any): boolean => (s?.status && s.status !== "UNKNOWN" ? s.status === "ACTIVE_HEALTHY" : s?.healthy === true)

export function supabaseStatus(body: any): SupabaseVerdict {
    const label = String(body?.name || body?.ref || "Supabase")

    if (/^HTTP 401 from api\.supabase\.com/.test(String(body?.error))) {
        return { status: "error", reason: `${label}: Supabase refused the access token, it may have expired` }
    }
    if (body?.error || body?.reachable === false) {
        return { status: "error", reason: `${label}: ${String(body?.error || "unreachable").slice(0, 160)}` }
    }

    // A paused project reports INACTIVE. Everything behind it is down, and it
    // stays down until someone restores it by hand.
    const project = body?.projectStatus ? String(body.projectStatus) : null
    if (project && project !== "ACTIVE_HEALTHY") {
        if (project === "INACTIVE") return { status: "error", reason: `${label}: project is paused` }
        return {
            status: TRANSIENT.has(project) ? "warning" : "error",
            reason: `${label}: project ${project.toLowerCase().replace(/_/g, " ")}`,
        }
    }

    const services: any[] = Array.isArray(body?.services) ? body.services : []
    const down = services.filter((s) => !serviceHealthy(s))
    // The database being down takes every other service with it. Anything else
    // unhealthy leaves the project partly working.
    const dbDown = down.find((s) => s.name === "db" && s.status !== "COMING_UP")
    if (dbDown) return { status: "error", reason: `${label}: database unhealthy${dbDown.error ? `, ${dbDown.error}` : ""}`.slice(0, 200) }

    const m = body?.metrics || {}
    const disk = typeof m.diskPct === "number" ? m.diskPct : null
    if (disk != null && disk >= (Number(body.diskCritPct) || Infinity)) {
        return { status: "error", reason: `${label}: disk ${disk}% full` }
    }
    if (down.length) {
        return { status: "warning", reason: `${label}: ${down.map((s) => s.name).join(", ")} unhealthy`.slice(0, 200) }
    }
    if (disk != null && disk >= (Number(body.diskWarnPct) || Infinity)) {
        return { status: "warning", reason: `${label}: disk ${disk}% full` }
    }
    if (typeof m.connections === "number" && m.maxConnections) {
        const pct = Math.round((m.connections / m.maxConnections) * 100)
        if (pct >= (Number(body.connWarnPct) || Infinity)) {
            return { status: "warning", reason: `${label}: ${m.connections} of ${m.maxConnections} connections in use` }
        }
    }
    // A configured source failed while another answered: half a report.
    const errors: string[] = Array.isArray(body?.errors) ? body.errors : []
    if (errors.length) return { status: "warning", reason: `${label}: ${errors[0]}`.slice(0, 200) }

    return { status: "online" }
}

/** A daily backup this old has missed its day. */
const BACKUP_STALE_MS = 36 * 3_600_000

/** "2 tables", "9 functions", or the check's own subject for a setting. */
export function adviceCount(f: { count?: number; type?: string }): string {
    const n = Number(f?.count) || 1
    if (!f?.type || f.type === "auth" || f.type === "compliance" || f.type === "health") return n > 1 ? `${n} findings` : f?.type === "auth" ? "auth setting" : "setting"
    return `${n} ${f.type}${n > 1 ? "s" : ""}`
}

/** What a finding names, with how many more there are. */
export function adviceItems(f: { count?: number; items?: string[] }): string {
    const items = Array.isArray(f?.items) ? f.items : []
    const more = (Number(f?.count) || 0) - items.length
    return items.join(", ") + (items.length && more > 0 ? ` and ${more} more` : "")
}

/**
 * Whether the newest backup was too old when Supabase was last asked, not now:
 * the answer is an hour old, and older still while the project can't be read.
 * Never for a paused project, point-in-time recovery, or a plan without backups.
 */
export function backupStale(body: any): boolean {
    const b = body?.backup
    return !!b?.last && !b.pitr && (!body.projectStatus || body.projectStatus === "ACTIVE_HEALTHY") && b.at - b.last > BACKUP_STALE_MS
}

/**
 * Problems that stand beside the verdict above, each its own alert: security
 * advisor errors (its warnings are only listed), and an old backup. They are
 * warnings, and one of them must not hide a service going down.
 */
export function supabaseFindings(body: any): { key: string; reason: string }[] {
    const label = String(body?.name || body?.ref || "Supabase")
    const errors = (Array.isArray(body?.advisors?.findings) ? body.advisors.findings : []).filter((f: any) => f?.level === "ERROR")
    const out = errors.map((f: any) => {
        const items = adviceItems(f)
        return { key: `advisor:${f.name}`, reason: `${label}: ${f.title}, ${adviceCount(f)}${items ? ` (${items})` : ""}`.slice(0, 300) }
    })
    if (backupStale(body)) out.push({ key: "backup", reason: `${label}: last backup was ${Math.round((body.backup.at - body.backup.last) / 3_600_000)} hours ago` })
    return out
}

/**
 * What a statement is, in a few words. Supabase's own services write most of
 * them, and theirs open with a hundred characters that name nothing.
 */
export function queryLabel(query: string): string {
    const q = String(query || "").replace(/\s+/g, " ").trim()
    if (/\bwal->>/.test(q) || /realtime\.list_changes|pg_logical_slot/i.test(q)) return "Realtime: reading changes from the WAL"
    if (/^with pgrst_source\b/i.test(q)) {
        const [, verb, schema, table] = /\b(select|insert into|update|delete from)\b[^"]*"([^"]+)"\."([^"]+)"/i.exec(q.slice(20)) || []
        return table ? `Data API: ${verb.toLowerCase()} ${schema}.${table}` : "Data API request"
    }
    return q
}
