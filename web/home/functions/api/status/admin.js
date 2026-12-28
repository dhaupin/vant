/**
 * functions/api/status/admin.js (vant-home)
 * =========================================
 * POST /api/status/admin - the operator door (curl-able, and the tiny
 * operator panel on /status speaks the same shape):
 *
 *   key: <STATUS_ADMIN_KEY>            (header x-admin-key or body.key)
 *   action: alert.set    { message, level: info|warn|critical }
 *           alert.clear
 *           endpoint.add { name, url, kind: http|json-ok|github-ci, options? }
 *           endpoint.remove { target: id | exact name }
 *           endpoint.reset             (defaults back, twelve owner-named)
 *           check.run                  (force a sweep, no throttle)
 *
 * STATUS_ADMIN_KEY lives in the PAGES PROJECT SETTINGS (env vars); a
 * missing/var-too-short key answers 503 with the fix, not a failure mode
 * that pretends the door was opened. The key comparison is constant-time.
 */

import {
    json, ensureSchema, seedDefaults,
    addEndpoint, removeEndpoint, getEndpoints,
    setAlert, clearAlert, runSweep,
    positiveInt, ENDPOINT_CAP_DEFAULT,
} from '../../_lib/status.js'
import { adminKeyMatch, validEndpointSpec } from '../../_lib/status-math.js'
import { takeAdminBudget, takeAdminBudgetShared, adminLockoutShared, recordAdminFailureShared, clearAdminFailuresShared } from '../../_lib/status-guard.js'
import { readJsonCapped } from '../../_lib/request-body.js'

// Admin actions carry one key, one alert, or one endpoint spec; 16 KiB is
// generous for those and caps unauthenticated body parsing before auth.
const MAX_ADMIN_BODY_BYTES = 16 * 1024

function guardUnavailable(retryAfterSeconds) {
    return json(
        503,
        { error: 'status guard temporarily unavailable; retry later', code: 'STATUS_GUARD_UNAVAILABLE' },
        { 'Retry-After': String(retryAfterSeconds || 60) },
    )
}

function isGuardUnavailable(verdict) {
    return !!(verdict && verdict.code === 'STATUS_GUARD_UNAVAILABLE')
}

async function refuseInvalidKey(db, request) {
    const already = await adminLockoutShared(db, request)
    if (isGuardUnavailable(already)) return guardUnavailable(already.retryAfterSeconds)
    if (already) {
        return json(429, { error: 'too many failed admin attempts; retry later', code: 'RATE_LIMITED' }, { 'Retry-After': String(already.retryAfterSeconds) })
    }
    const fail = await recordAdminFailureShared(db, request)
    if (isGuardUnavailable(fail)) return guardUnavailable(fail.retryAfterSeconds)
    if (fail.locked) {
        return json(429, { error: 'too many failed admin attempts; retry later', code: 'RATE_LIMITED' }, { 'Retry-After': String(fail.retryAfterSeconds) })
    }
    return json(403, { error: 'invalid admin key' })
}

export async function onRequestPost(context) {
    const env = context.env
    const db = env && env.DB
    const localBudget = takeAdminBudget(context.request)
    if (!localBudget.allowed) {
        return json(429, { error: 'rate limit exceeded', code: 'RATE_LIMITED' }, { 'Retry-After': String(localBudget.retryAfterSeconds) })
    }
    if (!db) {
        return json(503, { error: 'Status history is not wired yet: bind the D1 database as `DB` in the Pages settings, then redeploy.' })
    }
    const adminKey = typeof env.STATUS_ADMIN_KEY === 'string' ? env.STATUS_ADMIN_KEY : ''
    if (adminKey.length < 8) {
        return json(503, { error: 'STATUS_ADMIN_KEY is not set (or shorter than 8 chars). Add it in the Pages settings env vars; it never lives in code.' })
    }
    // Check a supplied header key before reading or parsing the body: a
    // bad header key never gets to drive JSON parsing at all.
    const headerKey = context.request.headers.get('x-admin-key') || ''
    const headerOk = headerKey !== '' && adminKeyMatch(headerKey, adminKey)
    if (headerKey !== '' && !headerOk) {
        return refuseInvalidKey(db, context.request)
    }
    const read = await readJsonCapped(context.request, MAX_ADMIN_BODY_BYTES)
    if (!read.ok) {
        return json(413, { error: `request body is larger than ${MAX_ADMIN_BODY_BYTES} bytes` })
    }
    const body = read.value
    if (!body || typeof body !== 'object') {
        return json(400, { error: 'json body required' })
    }
    if (!headerOk) {
        const providedKey = typeof body.key === 'string' ? body.key : ''
        if (!adminKeyMatch(providedKey, adminKey)) {
            return refuseInvalidKey(db, context.request)
        }
    }
    // Shared budget/lockout touches D1 only after the request passes the
    // header-key, body-cap and JSON gates; the local budget above already
    // ran, so pass its verdict instead of charging the isolate twice.
    const locked = await adminLockoutShared(db, context.request)
    if (isGuardUnavailable(locked)) return guardUnavailable(locked.retryAfterSeconds)
    if (locked) {
        return json(429, { error: 'too many failed admin attempts; retry later', code: 'RATE_LIMITED' }, { 'Retry-After': String(locked.retryAfterSeconds) })
    }
    const budget = await takeAdminBudgetShared(db, context.request, Date.now(), { localVerdict: localBudget })
    if (isGuardUnavailable(budget)) return guardUnavailable(budget.retryAfterSeconds)
    if (!budget.allowed) {
        return json(429, { error: 'rate limit exceeded', code: 'RATE_LIMITED' }, { 'Retry-After': String(budget.retryAfterSeconds) })
    }
    const cleared = await clearAdminFailuresShared(db, context.request)
    if (isGuardUnavailable(cleared)) return guardUnavailable(cleared.retryAfterSeconds)
    try {
        await ensureSchema(db)
        await seedDefaults(db)
        switch (body.action) {
            case 'alert.set': {
                const out = await setAlert(db, body)
                return json(200, { ok: true, alert: out.alert })
            }
            case 'alert.clear': {
                const out = await clearAlert(db)
                return json(200, { ok: true, cleared: out.cleared })
            }
        case 'endpoint.add': {
            // Cost wall: endpoint cap (env STATUS_MAX_ENDPOINTS, plain Text,
            // default 24) - an unlimited table would turn one cold public
            // GET into a probe per row, forever.
            const max = positiveInt(env.STATUS_MAX_ENDPOINTS, ENDPOINT_CAP_DEFAULT)
            const spec = validEndpointSpec({ name: body.name, url: body.url, kind: body.kind, options: body.options })
            if (!spec.ok) return json(400, { error: spec.reason })
            const out = await addEndpoint(db, spec, max)
            if (out.capped) {
                return json(400, { error: `endpoint cap reached (${out.capped}): remove an endpoint first, or raise STATUS_MAX_ENDPOINTS in the Pages settings (plain Text)` })
            }
            return json(200, { ok: true, added: out.added, endpoints: await getEndpoints(db) })
        }
            case 'endpoint.remove': {
                const out = await removeEndpoint(db, body.target)
                return json(200, { ok: true, removed: out.removed, endpoints: await getEndpoints(db) })
            }
            case 'endpoint.reset': {
                await db.prepare('DELETE FROM status_endpoints').run()
                await seedDefaults(db, { force: true })
                return json(200, { ok: true, reset: true, endpoints: await getEndpoints(db) })
            }
            case 'check.run': {
                const out = await runSweep(db, { force: true })
                return json(200, { ok: true, results: out.results || [] })
            }
            default:
                return json(400, {
                    error: 'unknown action; one of alert.set | alert.clear | endpoint.add | endpoint.remove | endpoint.reset | check.run',
                })
        }
    } catch (e) {
        return json(400, { error: String((e && e.message) || 'admin action failed').slice(0, 200) })
    }
}

// Without a dispatcher, a non-POST request falls through to the static asset
// and answers HTML instead of a typed routing error.
export function onRequest(context) {
    if (context.request.method === 'POST') return onRequestPost(context)
    return json(405, { error: 'E_METHOD_NOT_ALLOWED', allow: 'POST' }, { Allow: 'POST' })
}
