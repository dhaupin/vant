/**
 * web/home/test/status-runtime.test.mjs
 * =====================================
 * Pins for the RUNTIME half of the status monitor (functions/_lib/status.js
 * and the admin door), driven against a small in-memory D1 double that
 * answers exactly the statements the monitor issues (an unknown statement
 * throws, so a new query can never be silently faked).
 *
 *   - getSummary's headline `overall` must be the worst KNOWN endpoint state
 *     (it used to hand overallStatus() bare strings, which it reads as
 *     `s.state` -> undefined -> 'unknown', so the board said "No probe data
 *     yet" over a live outage, forever)
 *   - admin endpoint.reset must put the owner-named defaults back (it used to
 *     delete every endpoint and then call seedDefaults, whose version gate
 *     had already been stamped, so the reset left an EMPTY board)
 */
import { describe, expect, it } from 'vitest'
import {
    getSummary, addEndpoint, maybeSweep, setAlert, positiveInt, ENDPOINT_CAP_DEFAULT,
} from '../functions/_lib/status.js'
import { MONITOR_DEFAULTS, utcDay } from '../functions/_lib/status-math.js'
import { onRequestPost as adminPost } from '../functions/api/status/admin.js'

function fakeD1(seed = {}) {
    const t = {
        endpoints: seed.endpoints || [],
        checks: seed.checks || [],
        daily: seed.daily || [],
        alerts: seed.alerts || [],
        meta: new Map(Object.entries(seed.meta || {})),
    }
    let nextId = t.endpoints.reduce((m, e) => Math.max(m, e.id), 0)
    const flat = (sql) => sql.replace(/\s+/g, ' ').trim()
    function exec(sql, args) {
        const q = flat(sql)
        if (q.startsWith('CREATE TABLE IF NOT EXISTS')) return { meta: { changes: 0 } }
        if (q === 'SELECT value FROM status_meta WHERE key = ?') {
            return t.meta.has(args[0]) ? { value: t.meta.get(args[0]) } : null
        }
        if (q.startsWith('INSERT INTO status_meta')) {
            t.meta.set(args[0], args[1])
            return { meta: { changes: 1 } }
        }
        if (q === 'SELECT name FROM status_endpoints') return { results: t.endpoints.map((e) => ({ name: e.name })) }
        if (q === 'SELECT COUNT(*) AS n FROM status_endpoints') return { n: t.endpoints.length }
        if (q === 'SELECT * FROM status_endpoints ORDER BY id') return { results: [...t.endpoints].sort((a, b) => a.id - b.id) }
        if (q.startsWith('INSERT OR IGNORE INTO status_endpoints')) {
            if (t.endpoints.some((e) => e.name === args[0])) return { meta: { changes: 0 } }
            t.endpoints.push({ id: ++nextId, name: args[0], url: args[1], kind: args[2], kind_options: args[3], created_at: args[4] })
            return { meta: { changes: 1 } }
        }
        if (q === 'DELETE FROM status_endpoints WHERE id = ?' || q === 'DELETE FROM status_endpoints WHERE name = ?') {
            const key = q.endsWith('id = ?') ? 'id' : 'name'
            const n = t.endpoints.length
            t.endpoints = t.endpoints.filter((e) => e[key] !== args[0])
            return { meta: { changes: n - t.endpoints.length } }
        }
        if (q === 'DELETE FROM status_endpoints') {
            const n = t.endpoints.length
            t.endpoints = []
            return { meta: { changes: n } }
        }
        if (q.startsWith('SELECT endpoint_id, day, up_count, check_count FROM status_daily WHERE day >= ?')) {
            return { results: t.daily.filter((r) => r.day >= args[0]) }
        }
        if (q.startsWith('SELECT endpoint_id, ts, ok, state, latency_ms, detail FROM status_checks ORDER BY id DESC')) {
            return { results: [...t.checks].sort((a, b) => b.id - a.id) }
        }
        if (q.startsWith('SELECT * FROM status_alerts WHERE active = 1')) {
            return { results: t.alerts.filter((a) => a.active === 1) }
        }
        if (q.startsWith('UPDATE status_alerts SET active = 0')) {
            const n = t.alerts.filter((a) => a.active === 1).length
            for (const a of t.alerts) if (a.active === 1) { a.active = 0; a.cleared_at = args[0] }
            return { meta: { changes: n } }
        }
        if (q.startsWith('INSERT INTO status_alerts')) {
            const id = Math.max(0, ...t.alerts.map((a) => a.id)) + 1
            t.alerts.push({ id, message: args[0], level: args[1], active: 1, created_at: args[2] })
            return { meta: { changes: 1 } }
        }
        if (q === 'DELETE FROM status_meta WHERE key = ? AND value = ?') {
            if (t.meta.get(args[0]) === args[1]) t.meta.delete(args[0])
            return { meta: { changes: 1 } }
        }
        throw new Error('fakeD1: unhandled statement: ' + q)
    }
    const db = {
        tables: t,
        prepare(sql) {
            let args = []
            const stmt = {
                bind(...a) { args = a; return stmt },
                first: async () => exec(sql, args),
                all: async () => exec(sql, args),
                run: async () => exec(sql, args),
            }
            return stmt
        },
        batch: async (stmts) => Promise.all(stmts.map((s) => s.run())),
    }
    return db
}

const now = new Date().toISOString()
const endpoint = (id, name) => ({ id, name, url: 'https://' + name + '.example/', kind: 'http', kind_options: '{}', created_at: now })
const check = (id, endpointId, state) => ({ id, endpoint_id: endpointId, ts: now, ok: state === 'up' ? 1 : 0, state, latency_ms: 40, detail: '' })

describe('getSummary: the overall headline', () => {
    it('reports the worst known endpoint state, never "unknown" over live data', async () => {
        const db = fakeD1({
            endpoints: [endpoint(1, 'home'), endpoint(2, 'relay'), endpoint(3, 'docs')],
            checks: [check(1, 1, 'up'), check(2, 2, 'down'), check(3, 3, 'degraded')],
            daily: [{ endpoint_id: 1, day: utcDay(), up_count: 1, check_count: 1 }],
            meta: { last_sweep: now },
        })
        const summary = await getSummary(db)
        expect(summary.endpoints.map((e) => e.state)).toEqual(['up', 'down', 'degraded'])
        expect(summary.overall).toBe('down')
    })

    it('all up reads "up"; endpoints never probed stay out of the headline', async () => {
        const db = fakeD1({
            endpoints: [endpoint(1, 'home'), endpoint(2, 'fresh')],
            checks: [check(1, 1, 'up')],
            meta: { last_sweep: now },
        })
        const summary = await getSummary(db)
        expect(summary.endpoints.map((e) => e.state)).toEqual(['up', 'unknown'])
        expect(summary.overall).toBe('up')
    })

    it('no checks at all is honestly "unknown"', async () => {
        const summary = await getSummary(fakeD1({ endpoints: [endpoint(1, 'home')] }))
        expect(summary.overall).toBe('unknown')
    })
})

describe('admin endpoint.reset: the defaults come back', () => {
    it('restores every owner-named default on an already-seeded board', async () => {
        const db = fakeD1()
        const call = (body) => adminPost({
            env: { DB: db, STATUS_ADMIN_KEY: 'k'.repeat(16) },
            request: new Request('https://vant.example/api/status/admin', {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-admin-key': 'k'.repeat(16) },
                body: JSON.stringify(body),
            }),
        })
        // first admin call seeds the defaults (and stamps the defaults version)
        const removed = await (await call({ action: 'endpoint.remove', target: MONITOR_DEFAULTS[0].name })).json()
        expect(removed.ok).toBe(true)
        expect(removed.endpoints).toHaveLength(MONITOR_DEFAULTS.length - 1)

        const res = await call({ action: 'endpoint.reset' })
        const out = await res.json()
        expect(res.status).toBe(200)
        expect(out.reset).toBe(true)
        expect(out.endpoints.map((e) => e.name).sort()).toEqual(MONITOR_DEFAULTS.map((e) => e.name).sort())
    })
})

describe('env knobs: strict positive integers, never fail open', () => {
    it('positiveInt accepts only positive safe integers and falls back otherwise', () => {
        expect(positiveInt('42', 24)).toBe(42)
        expect(positiveInt(' 7 ', 24)).toBe(7)
        expect(positiveInt(30, 24)).toBe(30)
        expect(positiveInt('-5', 24)).toBe(24)
        expect(positiveInt('0', 24)).toBe(24)
        expect(positiveInt('Infinity', 24)).toBe(24)
        expect(positiveInt(Infinity, 24)).toBe(24)
        expect(positiveInt('12.5', 24)).toBe(24)
        expect(positiveInt('abc', 24)).toBe(24)
        expect(positiveInt(undefined, 24)).toBe(24)
        expect(positiveInt('99999999999999999999', 24)).toBe(24)
    })

    it('addEndpoint treats a negative/Infinity cap as the default cap, not unlimited', async () => {
        const endpoints = Array.from({ length: ENDPOINT_CAP_DEFAULT }, (_, i) => endpoint(i + 1, 'ep' + (i + 1)))
        for (const bad of [-5, Infinity, 'abc', 0]) {
            const db = fakeD1({ endpoints })
            const out = await addEndpoint(db, { name: 'extra', url: 'https://extra.example/', kind: 'http', options: {} }, bad)
            expect(out).toEqual({ added: false, capped: ENDPOINT_CAP_DEFAULT })
            expect(db.tables.endpoints).toHaveLength(ENDPOINT_CAP_DEFAULT)
        }
        const db = fakeD1({ endpoints })
        const ok = await addEndpoint(db, { name: 'extra', url: 'https://extra.example/', kind: 'http', options: {} }, '25')
        expect(ok).toEqual({ added: true })
    })

    it('admin endpoint.add falls back to the default cap for a negative env value', async () => {
        const endpoints = Array.from({ length: ENDPOINT_CAP_DEFAULT }, (_, i) => endpoint(i + 1, 'ep' + (i + 1)))
        const call = (max) => adminPost({
            env: {
                DB: fakeD1({ endpoints, meta: { defaults_version: '2' } }),
                STATUS_ADMIN_KEY: 'k'.repeat(16),
                STATUS_MAX_ENDPOINTS: max,
            },
            request: new Request('https://vant.example/api/status/admin', {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-admin-key': 'k'.repeat(16) },
                body: JSON.stringify({ action: 'endpoint.add', name: 'extra', url: 'https://extra.example/', kind: 'http' }),
            }),
        })
        const bad = await call('-5')
        expect(bad.status).toBe(400)
        expect((await bad.json()).error).toContain('endpoint cap reached (24)')
        const good = await call('25')
        expect(good.status).toBe(200)
        expect((await good.json()).added).toBe(true)
    })

    it('maybeSweep falls back for a negative/Infinity sweep window and honors a valid one', async () => {
        for (const bad of ['-5', 'Infinity', '0', 'abc']) {
            const db = fakeD1({ endpoints: [], meta: { last_sweep: now } })
            const out = await maybeSweep({ STATUS_SWEEP_SECONDS: bad }, db)
            expect(out.ran).toBe(false)
        }
        const stale = new Date(Date.now() - 120_000).toISOString()
        const db = fakeD1({ endpoints: [], meta: { last_sweep: stale } })
        const out = await maybeSweep({ STATUS_SWEEP_SECONDS: '60' }, db)
        expect(out.ran).toBe(true)
    })

    it('setAlert rejects inherited Object keys as alert levels', async () => {
        const db = fakeD1()
        const inherited = await setAlert(db, { message: 'inherited level', level: 'constructor' })
        expect(inherited.alert.level).toBe('warn')
        const ok = await setAlert(db, { message: 'real level', level: 'critical' })
        expect(ok.alert.level).toBe('critical')
    })
})
