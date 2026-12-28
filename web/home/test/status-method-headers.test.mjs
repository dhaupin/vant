/**
 * status-method-headers.test.mjs (T1149-VANT-1TGH8)
 * ================================================
 * Pins for the home status/API edge fixes:
 *   1. Outbound status probes send a fixed User-Agent. Cloudflare Workers
 *      fetch sends none, and GitHub's REST API answers 403 without one.
 *   2. The three home API routes export an onRequest dispatcher, so a wrong
 *      HTTP method answers a typed JSON 405 with an Allow header instead of
 *      falling through to the static asset (HTML).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { probeEndpoint, PROBE_USER_AGENT } from '../functions/_lib/status.js'
import { onRequest as adminOnRequest } from '../functions/api/status/admin.js'
import { onRequest as summaryOnRequest } from '../functions/api/status/summary.js'
import { onRequest as ailmentsOnRequest } from '../functions/api/ailments/check.js'

const realFetch = globalThis.fetch
afterEach(() => {
    globalThis.fetch = realFetch
    vi.restoreAllMocks()
})

describe('status probe User-Agent', () => {
    it('sends a fixed User-Agent on a github-ci probe and keeps the GitHub accept header', async () => {
        let seen = null
        globalThis.fetch = vi.fn(async (_url, init) => {
            seen = init
            return new Response(JSON.stringify({
                workflow_runs: [{ status: 'completed', conclusion: 'success', updated_at: new Date().toISOString() }],
            }), { status: 200, headers: { 'content-type': 'application/json' } })
        })
        const result = await probeEndpoint(
            { url: 'https://api.github.com/repos/dhaupin/vant/actions/runs', kind: 'github-ci' },
            { resolver: async () => ['93.184.216.34'] },
        )
        expect(result.ok).toBe(true)
        expect(seen && seen.headers && seen.headers['User-Agent']).toBe(PROBE_USER_AGENT)
        expect(seen.headers.accept).toBe('application/vnd.github+json')
    })

    it('sends the same User-Agent on a plain http probe', async () => {
        let seen = null
        globalThis.fetch = vi.fn(async (_url, init) => {
            seen = init
            return new Response('ok', { status: 200 })
        })
        const result = await probeEndpoint({ url: 'https://example.test/health', kind: 'http' })
        expect(result.ok).toBe(true)
        expect(seen && seen.headers && seen.headers['User-Agent']).toBe(PROBE_USER_AGENT)
    })
})

describe('home API onRequest dispatchers', () => {
    it('admin route answers a typed 405 JSON with Allow: POST for GET, and still reaches POST', async () => {
        const wrong = await adminOnRequest({
            request: new Request('https://vant.example/api/status/admin', { method: 'GET' }),
        })
        expect(wrong.status).toBe(405)
        expect(wrong.headers.get('allow')).toBe('POST')
        expect(wrong.headers.get('content-type')).toContain('application/json')
        expect(await wrong.json()).toEqual({ error: 'E_METHOD_NOT_ALLOWED', allow: 'POST' })

        const post = await adminOnRequest({
            env: {},
            request: new Request('https://vant.example/api/status/admin', { method: 'POST', body: '{}' }),
        })
        expect(post.status).toBe(503)
    })

    it('summary route answers a typed 405 JSON with Allow: GET for POST, and still reaches GET', async () => {
        const wrong = await summaryOnRequest({
            request: new Request('https://vant.example/api/status/summary', { method: 'POST' }),
        })
        expect(wrong.status).toBe(405)
        expect(wrong.headers.get('allow')).toBe('GET')
        expect(wrong.headers.get('content-type')).toContain('application/json')
        expect(await wrong.json()).toEqual({ error: 'E_METHOD_NOT_ALLOWED', allow: 'GET' })

        const get = await summaryOnRequest({
            env: {},
            request: new Request('https://vant.example/api/status/summary', { method: 'GET' }),
        })
        expect(get.status).toBe(503)
    })

    it('ailments route answers a typed 405 JSON with Allow: GET, POST for PUT and reaches allowed verbs', async () => {
        const wrong = await ailmentsOnRequest({
            request: new Request('https://vant.example/api/ailments/check', { method: 'PUT' }),
        })
        expect(wrong.status).toBe(405)
        expect(wrong.headers.get('allow')).toBe('GET, POST')
        expect(wrong.headers.get('content-type')).toContain('application/json')
        const body = await wrong.json()
        expect(body.error).toBe('E_METHOD_NOT_ALLOWED')
        expect(body.allow).toBe('GET, POST')

        const get = await ailmentsOnRequest({
            request: new Request('https://vant.example/api/ailments/check?q=hello', { method: 'GET' }),
        })
        expect(get.status).toBe(200)
        expect(get.headers.get('content-type')).toContain('application/json')
    })
})
