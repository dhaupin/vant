/**
 * status-probe-host.test.mjs
 * ==========================
 * Pins for DNS-aware status probe targets (T1172-VANT-CF8RE):
 *   - A hostname that resolves to loopback, private, link-local, metadata or
 *     an unspecified address is refused before the endpoint fetch.
 *   - Public answers still probe with manual redirects and the fixed UA.
 *   - DNS-over-HTTPS answers validate every A/AAAA record and CNAME targets;
 *     resolver errors, malformed answers and aborted lookups fail closed.
 *   - All DoH calls go to the fixed public resolver URL, never a target URL.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    probeEndpoint,
    resolveProbeHost,
    resolveProbeHostDoh,
    PROBE_DNS_RESOLVER,
    PROBE_USER_AGENT,
} from '../functions/_lib/status.js'
import { isBlockedProbeAddress } from '../functions/_lib/status-math.js'

const realFetch = globalThis.fetch

afterEach(() => {
    globalThis.fetch = realFetch
    vi.restoreAllMocks()
})

function dohJson(payload, status = 200) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/dns-json' },
    })
}

function answer(type, data) {
    return { name: 'ignored.example.', type, TTL: 60, data }
}

describe('resolved probe address validation', () => {
    it('classifies malformed, private, metadata and unspecified answers as blocked', () => {
        for (const addr of [
            '127.0.0.1',
            '10.0.0.1',
            '172.16.0.1',
            '192.168.1.1',
            '169.254.169.254',
            '100.64.0.1',
            '0.0.0.0',
            '::1',
            '::',
            'fe80::1',
            'fc00::1',
            '::ffff:127.0.0.1',
            '64:ff9b::7f00:1',
            'not-an-ip',
            '999.1.1.1',
        ]) {
            expect(isBlockedProbeAddress(addr), addr).toBe(true)
        }
        for (const addr of ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']) {
            expect(isBlockedProbeAddress(addr), addr).toBe(false)
        }
    })

    it('refuses DNS aliases to loopback, metadata and private addresses before endpoint fetch', async () => {
        const cases = [
            ['127.0.0.1.nip.io', ['127.0.0.1']],
            ['169.254.169.254.nip.io', ['169.254.169.254']],
            ['localtest.me', ['::1']],
            ['mixed.example', ['93.184.216.34', '10.1.2.3']],
            ['mapped.example', ['::ffff:127.0.0.1']],
        ]
        for (const [host, addresses] of cases) {
            const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }))
            globalThis.fetch = fetchMock
            const result = await probeEndpoint(
                { url: 'https://' + host + '/health', kind: 'http' },
                { resolver: async () => addresses },
            )
            expect(fetchMock, host).not.toHaveBeenCalled()
            expect(result.ok, host).toBe(false)
            expect(result.state, host).toBe('down')
            expect(result.detail, host).toBe('url refused (public https target required)')
        }
    })

    it('probes a publicly resolved hostname with manual redirects and the fixed UA', async () => {
        const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }))
        globalThis.fetch = fetchMock
        const result = await probeEndpoint(
            { url: 'https://public.example/health', kind: 'http' },
            { resolver: async (host) => {
                expect(host).toBe('public.example')
                return ['93.184.216.34']
            } },
        )
        expect(result.ok).toBe(true)
        expect(result.state).toBe('up')
        expect(fetchMock).toHaveBeenCalledTimes(1)
        const init = fetchMock.mock.calls[0][1]
        expect(init.redirect).toBe('manual')
        expect(init.headers['User-Agent']).toBe(PROBE_USER_AGENT)
    })

    it('fails closed when the resolver throws or the lookup is aborted', async () => {
        const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }))
        globalThis.fetch = fetchMock
        const failed = await probeEndpoint(
            { url: 'https://alias.example/health', kind: 'http' },
            { resolver: async () => { throw new Error('resolver down') } },
        )
        expect(fetchMock).not.toHaveBeenCalled()
        expect(failed.ok).toBe(false)
        expect(failed.state).toBe('down')
        expect(failed.detail).toBe('unreachable')

        const controller = new AbortController()
        controller.abort()
        const aborted = await resolveProbeHost('alias.example', {
            resolver: () => new Promise(() => {}),
            signal: controller.signal,
        })
        expect(aborted).toEqual({ ok: false, reason: 'lookup_failed' })
    })
})

describe('DNS-over-HTTPS resolution', () => {
    it('validates both public A and AAAA answers and uses only the fixed resolver URL', async () => {
        const calls = []
        const fetchImpl = vi.fn(async (url) => {
            const u = new URL(url)
            calls.push(u)
            const type = u.searchParams.get('type')
            if (u.searchParams.get('name') !== 'public.example') return dohJson({ Status: 3 })
            if (type === 'A') return dohJson({ Status: 0, Answer: [answer(1, '93.184.216.34')] })
            return dohJson({ Status: 0, Answer: [answer(28, '2606:2800:220:1:248:1893:25c8:1946')] })
        })
        const result = await resolveProbeHostDoh('public.example', { fetchImpl })
        expect(result.ok).toBe(true)
        expect(result.addresses).toEqual(['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'])
        expect(fetchImpl).toHaveBeenCalledTimes(2)
        for (const u of calls) {
            expect(u.origin + u.pathname).toBe(PROBE_DNS_RESOLVER)
            expect(u.searchParams.get('name')).toBe('public.example')
        }
    })

    it('blocks a private A answer, a private AAAA answer and a private CNAME target', async () => {
        const fetchImpl = vi.fn(async (url) => {
            const u = new URL(url)
            const host = u.searchParams.get('name')
            const type = u.searchParams.get('type')
            if (host === 'v4.example') return dohJson({ Status: 0, Answer: type === 'A' ? [answer(1, '127.0.0.1')] : [] })
            if (host === 'v6.example') return dohJson({ Status: 0, Answer: type === 'A' ? [answer(1, '93.184.216.34')] : [answer(28, '::1')] })
            if (host === 'alias.example') {
                return dohJson({ Status: 0, Answer: [answer(5, '127.0.0.1.nip.io.')] })
            }
            if (host === '127.0.0.1.nip.io') {
                return dohJson({ Status: 0, Answer: type === 'A' ? [answer(1, '127.0.0.1')] : [] })
            }
            return dohJson({ Status: 3 })
        })
        for (const host of ['v4.example', 'v6.example', 'alias.example']) {
            const out = await resolveProbeHostDoh(host, { fetchImpl })
            expect(out, host).toEqual({ ok: false, reason: 'blocked' })
        }
        const urls = fetchImpl.mock.calls.map(([url]) => new URL(url))
        for (const u of urls) expect(u.origin + u.pathname).toBe(PROBE_DNS_RESOLVER)
    })

    it('blocks a CNAME target that is an internal hostname without a second query', async () => {
        const fetchImpl = vi.fn(async () => dohJson({ Status: 0, Answer: [answer(5, 'localhost.')] }))
        const out = await resolveProbeHostDoh('alias.example', { fetchImpl })
        expect(out).toEqual({ ok: false, reason: 'blocked' })
        expect(fetchImpl).toHaveBeenCalledTimes(2)
    })

    it('fails closed on HTTP errors, malformed JSON, non-zero DNS status and aborted fetches', async () => {
        const badFetch = async (mode) => async (_url) => {
            if (mode === 'http') return new Response('nope', { status: 503 })
            if (mode === 'json') return new Response('{', { status: 200 })
            if (mode === 'status') return dohJson({ Status: 2 })
            if (mode === 'abort') {
                throw Object.assign(new Error('aborted'), { name: 'AbortError' })
            }
            return dohJson({ Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] })
        }
        for (const mode of ['http', 'json', 'status', 'abort']) {
            const out = await resolveProbeHostDoh('public.example', { fetchImpl: badFetch(mode) })
            expect(out, mode).toEqual({ ok: false, reason: 'lookup_failed' })
        }
    })
})
