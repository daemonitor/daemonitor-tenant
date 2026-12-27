/**
 * Verdicts for DigitalOcean droplets, managed databases and apps, read from its
 * API by the Cloudflare reporter (digitalocean.js there). Pure, so
 * test/digitalocean.check.ts runs them without a server.
 */
import type { Verdict } from "./laravel"

const verdict = (label: string, errs: string[], warns: string[]): Verdict => {
    const all = [...errs, ...warns]
    if (!all.length) return { status: "online" }
    return { status: errs.length ? "error" : "warning", reason: `${label}: ${all.join(", ")}`.slice(0, 300) }
}

/** States a cluster passes through on its own and still answers in, or soon will. */
const DB_CHANGING = new Set(["creating", "resizing", "migrating", "forking"])

export function digitalOceanStatus(body: any): Verdict {
    const errs: string[] = []
    const warns: string[] = []
    const over = (what: string, pct: unknown, warn: unknown, crit: unknown) => {
        if (typeof pct !== "number") return
        if (pct >= (Number(crit) || Infinity)) errs.push(`${what} ${pct}% full`)
        else if (pct >= (Number(warn) || Infinity)) warns.push(`${what} ${pct}% full`)
    }

    switch (body?.kind) {
        case "droplet":
            if (body.status === "off" || body.status === "archive") errs.push("powered off")
            over("disk", body.diskPct, body.diskWarnPct, body.diskCritPct)
            // Linux fills memory on purpose, so only nearly none left is worth a word.
            over("memory", body.memPct, body.memWarnPct, null)
            break
        case "database":
            if (DB_CHANGING.has(body.status)) warns.push(String(body.status))
            else if (body.status !== "online") errs.push(`status ${body.status || "unknown"}`)
            over("disk", body.diskPct, body.diskWarnPct, body.diskCritPct)
            break
        case "app":
            if (!body.live) errs.push("no live deployment")
            // The previous release keeps serving after a failed deploy.
            if (body.lastDeploy?.phase === "ERROR") warns.push("latest deploy failed")
            if (Number(body.restarts) > 0) warns.push(`restarted ${body.restarts} times in 15 minutes`)
            break
        default: {
            if (body?.error || body?.reachable === false) errs.push(String(body?.error || "unreachable"))
            const errors: string[] = Array.isArray(body?.errors) ? body.errors : []
            if (errors.length) warns.push(errors[0])
        }
    }
    return verdict(String(body?.name || "DigitalOcean"), errs, warns)
}
