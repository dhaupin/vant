/**
 * status-shared-guard.test.mjs
 * ============================
 * Wave-v6 pins (T1163-VANT-P1S9H): when D1 is bound, the status doors keep
 * their request budgets and failed-admin lockout in `status_meta`, so a new
 * isolate inherits the same state. A missing or failing D1 binding falls back
 * to the per-isolate memory counters instead of opening the door or throwing.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import {
    STATUS_GUARD_LIMITS,
    takeAdminBudget,
    recordAdminFailure,
    adminLockout,
    clearAdminFailures,
    takeAdminBudgetShared,
    takeSummaryBudgetShared,
    adminLockoutShared,
    recordAdminFailureShared,
    clearAdminFailuresShared,
    _resetStatusGuards,
} from '../functions/_lib/status-guard.js'
import { onRequestPost as adminPost } from '../functions/api/status/admin.js'
import { onRequestGet as summaryGet } from '../functions/api/status/summary.js'

beforeEach(() => {
    _resetStatusGuards()
})

function makeSharedDb(options = {}) {
    const meta = new Map()
    const readDelayMs = Number(options.readDelayMs) || 0
    const normalize = (sql) => sql.replace(/\s+/g, ' ').trim()
    const pause = () => (readDelayMs > 0
        ? new Promise((resolve) => setTimeout(resolve, readDelayMs))
        : Promise.resolve())
    return {
        meta,
        prepare(sql) {
            const q = normalize(sql)
            const low = q.toLowerCase()
            let args = []
            const stmt = {
                bind(...a) { args = a; return stmt },
                async first() {
                    if (low.includes('select value from status_meta')) {
                        // Snapshot BEFORE the delay so concurrent callers can
                        // hold stale reads and race the conditional write.
                        const snapshot = meta.has(args[0]) ? { value: meta.get(args[0]) } : null
                        await pause()
                        return snapshot
                    }
                    return null
                },
                async all() {
                    return { results: [] }
                },
                async run() {
                    if (low.startsWith('create table')) return { meta: { changes: 0 } }
                    if (low.includes('delete from status_meta')) {
                        const key = args[0]
                        if (!meta.has(key)) return { meta: { changes: 0 } }
                        if (args.length > 1 && meta.get(key) !== args[1]) return { meta: { changes: 0 } }
                        meta.delete(key)
                        return { meta: { changes: 1 } }
                    }
                    if (low.includes('into status_meta')) {
                        const key = args[0]
                        const value = args[1]
                        if (low.includes('where status_meta.value =')) {
                            const expected = args[2]
                            if (!meta.has(key)) {
                                meta.set(key, value)
                                return { meta: { changes: 1 } }
                            }
                            if (expected !== null && expected !== undefined
                                && String(meta.get(key)) === String(expected)) {
                                meta.set(key, value)
                                return { meta: { changes: 1 } }
                            }
                            return { meta: { changes: 0 } }
                        }
                        meta.set(key, value)
                        return { meta: { changes: 1 } }
                    }
                    return { meta: { changes: 0 } }
                },
            }
            return stmt
        },
        async batch(statements) {
            return Promise.all(statements.map((s) => s.run()))
        },
    }
}

function failingDb() {
    return {
        prepare() {
            return {
                bind() { return this },
                async first() { throw new Error('D1 unavailable') },
                async all() { throw new Error('D1 unavailable') },
                async run() { throw new Error('D1 unavailable') },
            }
        },
    }
}

function losingCasDb(now) {
    const value = JSON.stringify({ count: 0, resetAt: now + 60_000 })
    return {
        prepare() {
            const stmt = {
                bind() { return stmt },
                async first() { return { value } },
                async all() { return { results: [] } },
                async run() { return { meta: { changes: 0 } } },
            }
            return stmt
        },
        async batch(statements) {
            return Promise.all(statements.map((s) => s.run()))
        },
    }
}

function req(ip, extra = {}) {
    return new Request('https://vant.example/api/status/admin', {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'CF-Connecting-IP': ip,
            ...extra,
        },
        body: JSON.stringify({ action: 'endpoint.reset' }),
    })
}

describe('shared D1 status guard', () => {
    it('keeps the synchronous per-isolate helpers intact', () => {
        const ip = '203.0.113.50'
        for (let i = 0; i < STATUS_GUARD_LIMITS.ADMIN_RATE_LIMIT; i++) {
            expect(takeAdminBudget(req(ip)).allowed).toBe(true)
        }
        expect(takeAdminBudget(req(ip)).allowed).toBe(false)
        for (let i = 0; i < STATUS_GUARD_LIMITS.ADMIN_MAX_FAILURES; i++) {
            const verdict = recordAdminFailure(req(ip))
            if (i < STATUS_GUARD_LIMITS.ADMIN_MAX_FAILURES - 1) expect(verdict.locked).toBe(false)
            else expect(verdict.locked).toBe(true)
        }
        expect(adminLockout(req(ip))).not.toBeNull()
        clearAdminFailures(req(ip))
        expect(adminLockout(req(ip))).toBeNull()
    })

    it('shares the admin request budget across isolates through D1', async () => {
        const db = makeSharedDb()
        const now = 1_800_000_000_000
        const ip = '203.0.113.60'
        for (let i = 0; i < STATUS_GUARD_LIMITS.ADMIN_RATE_LIMIT; i++) {
            expect((await takeAdminBudgetShared(db, req(ip), now)).allowed).toBe(true)
        }
        expect(db.meta.has('guard:budget:admin:' + ip)).toBe(true)
        _resetStatusGuards()
        const blocked = await takeAdminBudgetShared(db, req(ip), now + 500)
        expect(blocked.allowed).toBe(false)
        expect(blocked.retryAfterSeconds).toBeGreaterThan(0)
        expect((await takeAdminBudgetShared(db, req('203.0.113.61'), now + 500)).allowed).toBe(true)
    })

    it('shares the summary budget and admin lockout across isolates through D1', async () => {
        const db = makeSharedDb()
        const now = 1_800_000_000_000
        const ip = '203.0.113.70'
        for (let i = 0; i < STATUS_GUARD_LIMITS.SUMMARY_RATE_LIMIT; i++) {
            expect((await takeSummaryBudgetShared(db, req(ip), now)).allowed).toBe(true)
        }
        _resetStatusGuards()
        expect((await takeSummaryBudgetShared(db, req(ip), now + 500)).allowed).toBe(false)

        const lockIp = '203.0.113.71'
        for (let i = 0; i < STATUS_GUARD_LIMITS.ADMIN_MAX_FAILURES - 1; i++) {
            const verdict = await recordAdminFailureShared(db, req(lockIp), now)
            expect(verdict.locked).toBe(false)
        }
        _resetStatusGuards()
        const fifth = await recordAdminFailureShared(db, req(lockIp), now + 50)
        expect(fifth.locked).toBe(true)
        expect(fifth.retryAfterSeconds).toBeGreaterThan(0)
        _resetStatusGuards()
        const locked = await adminLockoutShared(db, req(lockIp), now + 100)
        expect(locked).not.toBeNull()
        expect(locked.locked).toBe(true)
        await clearAdminFailuresShared(db, req(lockIp))
        _resetStatusGuards()
        expect(await adminLockoutShared(db, req(lockIp), now + 150)).toBeNull()
    })

    it('counts concurrent shared budget updates without lost increments', async () => {
        const db = makeSharedDb({ readDelayMs: 1 })
        const now = 1_800_000_000_000
        const ip = '203.0.113.100'
        const total = STATUS_GUARD_LIMITS.ADMIN_RATE_LIMIT + 10
        const verdicts = await Promise.all(Array.from({ length: total },
            () => takeAdminBudgetShared(db, req(ip), now)))
        expect(verdicts.filter((v) => v.allowed).length).toBe(STATUS_GUARD_LIMITS.ADMIN_RATE_LIMIT)
        const stored = JSON.parse(db.meta.get('guard:budget:admin:' + ip))
        expect(stored.count).toBe(total)
        _resetStatusGuards()
        expect((await takeAdminBudgetShared(db, req(ip), now + 500)).allowed).toBe(false)
    })

    it('counts concurrent shared summary budget updates without lost increments', async () => {
        const db = makeSharedDb({ readDelayMs: 1 })
        const now = 1_800_000_000_000
        const ip = '203.0.113.101'
        const total = STATUS_GUARD_LIMITS.SUMMARY_RATE_LIMIT + 10
        const verdicts = await Promise.all(Array.from({ length: total },
            () => takeSummaryBudgetShared(db, req(ip), now)))
        expect(verdicts.filter((v) => v.allowed).length).toBe(STATUS_GUARD_LIMITS.SUMMARY_RATE_LIMIT)
        const stored = JSON.parse(db.meta.get('guard:budget:summary:' + ip))
        expect(stored.count).toBe(total)
        _resetStatusGuards()
        expect((await takeSummaryBudgetShared(db, req(ip), now + 500)).allowed).toBe(false)
    })

    it('preserves an active local lock when a failure arrives while locked', () => {
        const ip = '203.0.113.102'
        const now = 1_800_000_000_000
        for (let i = 0; i < STATUS_GUARD_LIMITS.ADMIN_MAX_FAILURES; i++) {
            recordAdminFailure(req(ip), now)
        }
        expect(adminLockout(req(ip), now + 100)).not.toBeNull()
        const again = recordAdminFailure(req(ip), now + 100)
        expect(again.locked).toBe(true)
        expect(again.count).toBe(STATUS_GUARD_LIMITS.ADMIN_MAX_FAILURES)
        expect(adminLockout(req(ip), now + 100)).not.toBeNull()
    })

    it('counts concurrent shared failures and preserves the active lock row', async () => {
        const db = makeSharedDb({ readDelayMs: 1 })
        const now = 1_800_000_000_000
        const ip = '203.0.113.103'
        const verdicts = await Promise.all(Array.from(
            { length: STATUS_GUARD_LIMITS.ADMIN_MAX_FAILURES },
            () => recordAdminFailureShared(db, req(ip), now)))
        expect(verdicts.some((v) => v.locked)).toBe(true)
        const key = 'guard:fail:' + ip
        const stored = JSON.parse(db.meta.get(key))
        expect(stored.count).toBe(STATUS_GUARD_LIMITS.ADMIN_MAX_FAILURES)
        expect(stored.lockedUntil).toBe(now + STATUS_GUARD_LIMITS.ADMIN_LOCK_MS)

        _resetStatusGuards()
        const before = db.meta.get(key)
        const extra = await recordAdminFailureShared(db, req(ip), now + 100)
        expect(extra.locked).toBe(true)
        expect(db.meta.get(key)).toBe(before)
        expect(JSON.parse(db.meta.get(key)).count).toBe(STATUS_GUARD_LIMITS.ADMIN_MAX_FAILURES)
        const locked = await adminLockoutShared(db, req(ip), now + 100)
        expect(locked).not.toBeNull()
        expect(locked.locked).toBe(true)
        await clearAdminFailuresShared(db, req(ip))
        _resetStatusGuards()
        expect(await adminLockoutShared(db, req(ip), now + 150)).toBeNull()
    })

    it('fails closed with STATUS_GUARD_UNAVAILABLE when a shared budget query fails', async () => {
        const db = failingDb()
        const now = 1_800_000_000_000
        const ip = '203.0.113.80'
        for (let i = 0; i < 3; i++) {
            const verdict = await takeAdminBudgetShared(db, req(ip), now)
            expect(verdict.allowed).toBe(false)
            expect(verdict.code).toBe('STATUS_GUARD_UNAVAILABLE')
            expect(verdict.degraded).toBe(true)
            expect(verdict.retryAfterSeconds).toBeGreaterThan(0)
        }
        const summary = await takeSummaryBudgetShared(db, req(ip), now)
        expect(summary.allowed).toBe(false)
        expect(summary.code).toBe('STATUS_GUARD_UNAVAILABLE')
        expect(summary.degraded).toBe(true)

        // No D1 binding keeps the documented per-isolate fallback.
        let last = null
        for (let i = 0; i < STATUS_GUARD_LIMITS.ADMIN_RATE_LIMIT; i++) {
            last = await takeAdminBudgetShared(null, req('203.0.113.83'), now)
        }
        expect(last.allowed).toBe(true)
        const localBlocked = await takeAdminBudgetShared(null, req('203.0.113.83'), now)
        expect(localBlocked.allowed).toBe(false)
        expect(localBlocked.code).toBeUndefined()
    })

    it('fails closed when a shared lockout query or clear fails', async () => {
        const db = failingDb()
        const now = 1_800_000_000_000
        const ip = '203.0.113.81'
        const recorded = await recordAdminFailureShared(db, req(ip), now)
        expect(recorded.locked).toBe(true)
        expect(recorded.code).toBe('STATUS_GUARD_UNAVAILABLE')
        expect(recorded.degraded).toBe(true)
        const locked = await adminLockoutShared(db, req(ip), now + 10)
        expect(locked).not.toBeNull()
        expect(locked.locked).toBe(true)
        expect(locked.code).toBe('STATUS_GUARD_UNAVAILABLE')
        const cleared = await clearAdminFailuresShared(db, req(ip))
        expect(cleared.ok).toBe(false)
        expect(cleared.code).toBe('STATUS_GUARD_UNAVAILABLE')

        // No D1 binding keeps the local five-failure lockout and clear.
        const localIp = '203.0.113.82'
        let last = null
        for (let i = 0; i < STATUS_GUARD_LIMITS.ADMIN_MAX_FAILURES; i++) {
            last = await recordAdminFailureShared(null, req(localIp), now)
        }
        expect(last.locked).toBe(true)
        expect(await adminLockoutShared(null, req(localIp), now + 10)).not.toBeNull()
        await clearAdminFailuresShared(null, req(localIp))
        expect(await adminLockoutShared(null, req(localIp), now + 20)).toBeNull()
    })

    it('fails closed when CAS retries are exhausted', async () => {
        const now = 1_800_000_000_000
        const db = losingCasDb(now)
        const ip = '203.0.113.84'
        const budget = await takeAdminBudgetShared(db, req(ip), now)
        expect(budget.allowed).toBe(false)
        expect(budget.code).toBe('STATUS_GUARD_UNAVAILABLE')
        expect(budget.degraded).toBe(true)
        const failure = await recordAdminFailureShared(db, req(ip), now)
        expect(failure.locked).toBe(true)
        expect(failure.code).toBe('STATUS_GUARD_UNAVAILABLE')
        expect(failure.degraded).toBe(true)
    })

    it('fails admin and summary routes closed with a safe 503 when D1 fails', async () => {
        const db = failingDb()
        const env = { DB: db, STATUS_ADMIN_KEY: 'k'.repeat(16) }
        const invalid = await adminPost({ env, request: req('203.0.113.85', { 'x-admin-key': 'wrong-key' }) })
        expect(invalid.status).toBe(503)
        expect(invalid.headers.get('retry-after')).toBeTruthy()
        expect(invalid.headers.get('cache-control')).toBe('no-store')
        const invalidBody = await invalid.json()
        expect(invalidBody.code).toBe('STATUS_GUARD_UNAVAILABLE')
        expect(JSON.stringify(invalidBody)).not.toMatch(/D1 unavailable/)

        const valid = await adminPost({ env, request: req('203.0.113.86', { 'x-admin-key': 'k'.repeat(16) }) })
        expect(valid.status).toBe(503)
        expect((await valid.json()).code).toBe('STATUS_GUARD_UNAVAILABLE')

        const summaryRequest = new Request('https://vant.example/api/status/summary', {
            method: 'GET',
            headers: { 'CF-Connecting-IP': '203.0.113.87' },
        })
        const summary = await summaryGet({ env, request: summaryRequest })
        expect(summary.status).toBe(503)
        expect(summary.headers.get('retry-after')).toBeTruthy()
        expect(summary.headers.get('cache-control')).toBe('no-store')
        const summaryBody = await summary.json()
        expect(summaryBody.code).toBe('STATUS_GUARD_UNAVAILABLE')
        expect(JSON.stringify(summaryBody)).not.toMatch(/D1 unavailable/)
    })

    it('wires the admin handler to the shared lockout across simulated isolates', async () => {
        const db = makeSharedDb()
        const env = { DB: db, STATUS_ADMIN_KEY: 'k'.repeat(16) }
        const ip = '203.0.113.90'
        for (let i = 0; i < STATUS_GUARD_LIMITS.ADMIN_MAX_FAILURES; i++) {
            _resetStatusGuards()
            const res = await adminPost({ env, request: req(ip, { 'x-admin-key': 'wrong-key' }) })
            if (i < STATUS_GUARD_LIMITS.ADMIN_MAX_FAILURES - 1) expect(res.status).toBe(403)
            else expect(res.status).toBe(429)
        }
        _resetStatusGuards()
        const locked = await adminPost({ env, request: req(ip, { 'x-admin-key': 'k'.repeat(16) }) })
        expect(locked.status).toBe(429)
    })

    it('wires the summary handler to the shared D1 budget', async () => {
        const db = makeSharedDb()
        const env = { DB: db }
        const ip = '203.0.113.91'
        const request = () => new Request('https://vant.example/api/status/summary', {
            method: 'GET',
            headers: { 'CF-Connecting-IP': ip },
        })
        for (let i = 0; i < STATUS_GUARD_LIMITS.SUMMARY_RATE_LIMIT; i++) {
            const res = await summaryGet({ env, request: request() })
            expect(res.status).not.toBe(429)
        }
        _resetStatusGuards()
        const blocked = await summaryGet({ env, request: request() })
        expect(blocked.status).toBe(429)
        expect(blocked.headers.get('retry-after')).toBeTruthy()
    })
})
