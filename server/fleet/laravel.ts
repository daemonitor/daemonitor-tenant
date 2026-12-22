/**
 * Verdicts for Laravel apps (pushed by the daemonitor/laravel composer
 * package) and Laravel Forge servers (plugins/.../ForgePlugin.ts). Pure, so
 * test/laravel.check.ts runs them without a server.
 */
export interface Verdict { status: "online" | "warning" | "error"; reason?: string }

const cut = (s: string) => s.slice(0, 300)

export function laravelStatus(body: any): Verdict {
    const label = String(body?.app || "Laravel app")
    if (body?.error) return { status: "error", reason: cut(`${label}: ${body.error}`) }

    const failures = body?.failures || {}
    // Nothing that needs the database works without it.
    if (failures.database) return { status: "error", reason: cut(`${label}: database ${failures.database}`) }
    // Horizon installed and no master supervisor: queued jobs are not running.
    if (body?.horizon === "inactive") return { status: "error", reason: `${label}: Horizon is not running` }

    const warns: string[] = []
    if (body?.maintenance) warns.push("in maintenance mode")
    if (failures.cache) warns.push(`cache ${failures.cache}`)
    if (body?.horizon === "paused") warns.push("Horizon is paused")
    const limit = Number(body?.queueWarn) || Infinity
    for (const q of Array.isArray(body?.queues) ? body.queues : []) {
        if (typeof q?.size === "number" && q.size >= limit) warns.push(`queue ${q.queue} has ${q.size} jobs waiting`)
    }
    if (Number(body?.failedLastHour) > 0) warns.push(`${body.failedLastHour} jobs failed in the last hour`)
    return warns.length ? { status: "warning", reason: cut(`${label}: ${warns.join(", ")}`) } : { status: "online" }
}

const DEPLOY_FAILED = new Set(["failed", "failed-build"])
/** Supervisor states where the process is not doing its job. */
const PROCESS_DOWN = new Set(["fatal", "backoff", "exited", "stopped"])

export function forgeStatus(body: any): Verdict {
    const label = String(body?.name || "Forge server")
    if (body?.error || body?.reachable === false) {
        return { status: "error", reason: cut(`${label}: ${body?.error || "unreachable"}`) }
    }
    if (body?.revoked) return { status: "error", reason: `${label}: Forge's access to the server is revoked` }

    const errs: string[] = []
    const warns: string[] = []
    const sites: any[] = Array.isArray(body?.sites) ? body.sites : []
    const processes: any[] = Array.isArray(body?.processes) ? body.processes : []

    const down = processes.filter((p) => PROCESS_DOWN.has(p?.status))
    if (down.length) errs.push(down.map((p) => `${p.command} ${p.status}`).join(", "))

    // A failed deploy usually leaves the previous release serving, so it's a
    // warning. The site being down is the web check's to say.
    const failed = sites.filter((s) => DEPLOY_FAILED.has(s?.lastDeploy?.status) || s?.status === "failed")
    if (failed.length) warns.push(`deploy failed on ${failed.map((s) => s.name).join(", ")}`)
    const missing = sites.flatMap((s) => (s?.heartbeats || []).filter((h: any) => h?.status === "missing").map((h: any) => `${s.name} ${h.name}`))
    if (missing.length) warns.push(`heartbeat missing: ${missing.join(", ")}`)
    const alerting = (Array.isArray(body?.monitors) ? body.monitors : []).filter((m: any) => m?.state === "ALERT")
    if (alerting.length) warns.push(`Forge monitor alert: ${alerting.map((m: any) => m.type).join(", ")}`)
    const maint = sites.filter((s) => s?.maintenance)
    if (maint.length) warns.push(`${maint.map((s) => s.name).join(", ")} in maintenance mode`)
    if (body?.isReady === false) warns.push("server is still provisioning")
    const errors: string[] = Array.isArray(body?.errors) ? body.errors : []
    if (errors.length) warns.push(errors[0])

    if (errs.length) return { status: "error", reason: cut(`${label}: ${[...errs, ...warns].join("; ")}`) }
    if (warns.length) return { status: "warning", reason: cut(`${label}: ${warns.join("; ")}`) }
    return { status: "online" }
}
