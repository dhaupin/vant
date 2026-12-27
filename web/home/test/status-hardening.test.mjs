/**
 * status-hardening.test.mjs
 * =========================
 * Pins for the wave-v5 home status hardening (T1161-VANT-4Q21T):
 *   1. Admin and summary doors have a fixed-window per-IP request budget;
 *      wrong admin keys lock out with 429 + Retry-After while a valid key
 *      from another IP still works.
 *   2. Probe exceptions are mapped to fixed categories and raw error text
 *      (hostnames, runtime detail) never lands in the persisted detail.
 *   3. Endpoint validation refuses loopback, private, link-local and
 *      metadata targets; probes refuse a 3xx answer without following it and
 *      refuse a non-public target at probe time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    probeEndpoint,
} from '../functions/_lib/status.js'
import { validEndpointSpec } from '../functions/_lib/status-math.js'
import {
    takeAdminBudget,
    _resetStatusGuards,
    STATUS_GUARD_LIMITS,
} from '../functions/_lib/status-guard.js'
import { onRequestPost as adminPost } from '../functions/api/status/admin.js'
import { onRequestGet as summaryGet } from '../functions/api/status/summary.js'

const realFetch = globalThis.fetch

beforeEach(() => {
    _resetStatusGuards()
})

afterEach(() => {
    globalThis.fetch = realFetch
    vi.restoreAllMocks()
})

function stubDb() {
    const meta = new Map()
    const normalize = (sql) => sql.replace(/\s+/g, ' ').trim()
    return {
        prepare(sql) {
            const q = normalize(sql)
            let args = []
            const stmt = {
                bind(...a) { args = a; return stmt },
                async first() {
                    if (q === 'SELECT value FROM status_meta WHERE key = ?') {
                        return meta.has(args[0]) ? { value: meta.get(args[0]) } : null
                    }
                    return null
                },
                async all() {
                    return { results: [] }
                },
                async run() {
                    if (q.startsWith('INSERT INTO status_meta')) meta.set(args[0], args[1])
                    return { meta: { changes: 1 } }
                },
            }
            return stmt
        },
        async batch(statements) {
            return Promise.all(statements.map((s) => s.run()))
        },
    }
}

function adminRequest(headerKey, ip) {
    const headers = {
        'content-type': 'application/json',
        'CF-Connecting-IP': ip,
    }
    if (headerKey !== null) headers['x-admin-key'] = headerKey
    return new Request('https://vant.example/api/status/admin', {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'endpoint.reset' }),
    })
}

describe('status admin and summary request budgets', () => {
    it('limits admin requests per CF-Connecting-IP and answers 429 with Retry-After', async () => {
        const ip = '203.0.113.20'
        const make = () => new Request('https://vant.example/api/status/admin', {
            method: 'POST',
            headers: { 'CF-Connecting-IP': ip },
        })
        for (let i = 0; i < STATUS_GUARD_LIMITS.ADMIN_RATE_LIMIT; i++) {
            expect(takeAdminBudget(make()).allowed).toBe(true)
        }
        const blocked = takeAdminBudget(make())
        expect(blocked.allowed).toBe(false)
        expect(blocked.retryAfterSeconds).toBeGreaterThan(0)
        expect(takeAdminBudget(new Request('https://vant.example/', {
            headers: { 'CF-Connecting-IP': '203.0.113.21' },
        })).allowed).toBe(true)

        const res = await adminPost({ env: {}, request: make() })
        expect(res.status).toBe(429)
        expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0)
        expect(await res.json()).toMatchObject({ code: 'RATE_LIMITED' })
    })

    it('locks out repeated wrong admin keys with 429 + Retry-After, while another IP still authenticates', async () => {
        const env = { DB: stubDb(), STATUS_ADMIN_KEY: 'k'.repeat(16) }
        const ip = '203.0.113.10'
        for (let i = 0; i < STATUS_GUARD_LIMITS.ADMIN_MAX_FAILURES - 1; i++) {
            const res = await adminPost({ env, request: adminRequest('wrong-key', ip) })
            expect(res.status).toBe(403)
        }
        const fifth = await adminPost({ env, request: adminRequest('wrong-key', ip) })
        expect(fifth.status).toBe(429)
        expect(Number(fifth.headers.get('retry-after'))).toBeGreaterThan(0)
        expect(await fifth.json()).toMatchObject({ code: 'RATE_LIMITED' })

        const locked = await adminPost({ env, request: adminRequest('k'.repeat(16), ip) })
        expect(locked.status).toBe(429)

        const other = await adminPost({ env, request: adminRequest('k'.repeat(16), '203.0.113.11') })
        expect(other.status).toBe(200)
        expect(await other.json()).toMatchObject({ ok: true, reset: true })
    })

    it('bounds repeated public summary GETs per IP without throttling another IP', async () => {
        const ip = '203.0.113.30'
        const make = (address) => new Request('https://vant.example/api/status/summary', {
            method: 'GET',
            headers: { 'CF-Connecting-IP': address },
        })
        for (let i = 0; i < STATUS_GUARD_LIMITS.SUMMARY_RATE_LIMIT; i++) {
            const res = await summaryGet({ env: {}, request: make(ip) })
            expect(res.status).toBe(503)
        }
        const blocked = await summaryGet({ env: {}, request: make(ip) })
        expect(blocked.status).toBe(429)
        expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0)
        expect(await blocked.json()).toMatchObject({ code: 'RATE_LIMITED' })

        const other = await summaryGet({ env: {}, request: make('203.0.113.31') })
        expect(other.status).toBe(503)
    })
})

describe('probe exception detail is a fixed category', () => {
    it('maps ENOTFOUND to unreachable and strips raw hostnames and codes', async () => {
        const err = Object.assign(new Error('getaddrinfo ENOTFOUND internal.corp'), { code: 'ENOTFOUND' })
        globalThis.fetch = vi.fn(async () => { throw err })
        const result = await probeEndpoint({ url: 'https://probe.example/data', kind: 'json-ok' })
        expect(result.ok).toBe(false)
        expect(result.state).toBe('down')
        expect(result.detail).toBe('unreachable')
        expect(result.detail).not.toContain('internal.corp')
        expect(result.detail).not.toContain('ENOTFOUND')
    })

    it('maps abort/timeout to timeout and generic failures to network error with no raw text', async () => {
        const abortErr = new Error('This operation was aborted')
        abortErr.name = 'AbortError'
        globalThis.fetch = vi.fn(async () => { throw abortErr })
        const timed = await probeEndpoint({ url: 'https://probe.example/data', kind: 'http' })
        expect(timed.detail).toBe('timeout')

        globalThis.fetch = vi.fn(async () => { throw new Error('fetch failed for internal.corp') })
        const generic = await probeEndpoint({ url: 'https://probe.example/data', kind: 'http' })
        expect(generic.detail).toBe('network error')
        expect(generic.detail).not.toContain('internal.corp')
    })
})

describe('endpoint validation and probe redirect wall', () => {
    it('refuses loopback, private, link-local and metadata targets, and accepts public https hosts', () => {
        const blocked = [
            'https://127.0.0.1/health',
            'https://localhost/health',
            'https://10.0.0.1/health',
            'https://172.16.0.1/health',
            'https://192.168.1.1/health',
            'https://169.254.169.254/latest/meta-data/',
            'https://100.64.0.1/health',
            'https://[::1]/health',
            'https://[fe80::1]/health',
            'https://[fc00::1]/health',
            'https://metadata.google.internal/',
            'https://intranet/',
        ]
        for (const url of blocked) {
            const spec = validEndpointSpec({ name: 'Blocked', url, kind: 'http' })
            expect(spec.ok, url).toBe(false)
            if (!spec.ok) expect(spec.reason).toMatch(/public host/i)
        }
        for (const url of [
            'https://probe.example/health',
            'https://api.github.com/repos/dhaupin/vant/actions/runs?per_page=5',
            'https://[2606:4700:4700::1111]/',
        ]) {
            const spec = validEndpointSpec({ name: 'Allowed', url, kind: 'http' })
            expect(spec.ok, url).toBe(true)
        }
    })

    it('refuses a 3xx probe without following it', async () => {
        const fetchMock = vi.fn(async () => new Response(null, {
            status: 301,
            headers: { location: 'https://evil.example/' },
        }))
        globalThis.fetch = fetchMock
        const result = await probeEndpoint({ url: 'https://probe.example/', kind: 'http' })
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(fetchMock.mock.calls[0][1].redirect).toBe('manual')
        expect(result.ok).toBe(false)
        expect(result.state).toBe('down')
        expect(result.detail).toBe('http 301')
    })

    it('refuses a non-public stored endpoint at probe time without calling fetch', async () => {
        const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }))
        globalThis.fetch = fetchMock
        const result = await probeEndpoint({ url: 'https://127.0.0.1/health', kind: 'http' })
        expect(fetchMock).not.toHaveBeenCalled()
        expect(result.ok).toBe(false)
        expect(result.state).toBe('down')
        expect(result.detail).toMatch(/url refused/i)
    })
})
