/**
 * functions/api/status/scheduled.js (vant-home)
 * =============================================
 * onScheduled - the sweep handler kept for a future Workers cron trigger.
 * Cloudflare Pages has no cron triggers (see web/home/functions/README.md),
 * so direct HTTP requests to this route answer 404. The handler runs the
 * SAME sweep (check per endpoint + daily rollup, force=true so it skips the
 * GET throttle) if this project is moved to Workers with a schedule.
 *
 * History does not depend on a cron trigger: every public GET of
 * /api/status/summary drives the throttled sweep, and days with no samples
 * render as "no data" rather than as downtime.
 */

import { ensureSchema, seedDefaults, runSweep } from '../../_lib/status.js'

export async function onScheduled(context) {
    const env = context.env
    if (!env || !env.DB) return // nothing to do without the binding
    try {
        await ensureSchema(env.DB)
        await seedDefaults(env.DB)
        await runSweep(env.DB, { force: true })
    } catch (e) {
        // Scheduled failures are silent on the wire; the monitor's own
        // freshness row (last_sweep age) is what surfaces them honestly.
        if (e && e.message) console.log('[status/scheduled]', e.message)
    }
}

export const onRequest = () => new Response(JSON.stringify({ error: 'scheduled only' }), {
    status: 404,
    headers: { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' },
})
