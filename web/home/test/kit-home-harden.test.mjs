/**
 * kit-home-harden.test.mjs (T1097-VANT-CCHJ8)
 * ===========================================
 * Pins for the home-site Functions and status validation hardening:
 *
 *   1. Request bodies are read under a hard UTF-8 byte cap before JSON.parse:
 *      a declared Content-Length over the cap refuses without touching the
 *      stream, and a chunked/lying body is cancelled at the first chunk over
 *      the cap. Byte length is counted, not JS string length.
 *   2. POST /api/ailments/check refuses an oversized body with a typed 413
 *      instead of buffering it before the 64k paste cap can apply.
 *   3. POST /api/status/admin checks a supplied x-admin-key header BEFORE it
 *      reads or parses the body (a bad header key with malformed JSON answers
 *      403, not 400), refuses an oversized body 413, still accepts body.key
 *      when no header key is present, and still accepts a valid header key.
 *   4. validEndpointSpec refuses embedded URL credentials because the public
 *      status summary publishes every endpoint URL.
 */
import { describe, expect, it } from 'vitest'
import { readJsonCapped, readTextCapped } from '../functions/_lib/request-body.js'
import { onRequestPost as ailmentsPost } from '../functions/api/ailments/check.js'
import { onRequestPost as adminPost } from '../functions/api/status/admin.js'
import { validEndpointSpec } from '../functions/_lib/status-math.js'

const enc = new TextEncoder()

function streamOf(chunks, onCancel) {
    let i = 0
    return new ReadableStream({
        pull(controller) {
            if (i >= chunks.length) {
                controller.close()
                return
            }
            controller.enqueue(chunks[i++])
        },
        cancel() {
            if (onCancel) onCancel()
        },
    })
}

function reqWithStream(chunks, headers, onCancel) {
    return new Request('https://vant.example/api/test', {
        method: 'POST',
        headers,
        body: streamOf(chunks, onCancel),
        duplex: 'half',
    })
}

const ADMIN_KEY = 'k'.repeat(16)

function adminFakeD1() {
    const touched = []
    const flat = (sql) => sql.replace(/\s+/g, ' ').trim()
    const db = {
        async batch(stmts) {
            return Promise.all(stmts.map((s) => s.run()))
        },
        prepare(sql) {
            const q = flat(sql)
            const stmt = {
                bind() { return stmt },
                async first() {
                    touched.push(q)
                    if (q === 'SELECT value FROM status_meta WHERE key = ?') return { value: '2' }
                    if (q === 'SELECT * FROM status_alerts WHERE active = 1') return { results: [] }
                    if (q === 'SELECT COUNT(*) AS n FROM status_endpoints') return { n: 0 }
                    throw new Error('unexpected first: ' + q)
                },
                async all() {
                    touched.push(q)
                    if (q === 'SELECT name FROM status_endpoints') return { results: [] }
                    if (q === 'SELECT * FROM status_alerts WHERE active = 1') return { results: [] }
                    throw new Error('unexpected all: ' + q)
                },
                async run() {
                    touched.push(q)
                    if (q.startsWith('CREATE TABLE IF NOT EXISTS')) return { meta: { changes: 0 } }
                    if (q.startsWith('UPDATE status_alerts')) return { meta: { changes: 1 } }
                    if (q.startsWith('INSERT INTO status_meta')) return { meta: { changes: 1 } }
                    throw new Error('unexpected run: ' + q)
                },
            }
            return stmt
        },
    }
    return { db, touched }
}

function adminRequest(body, headers = {}) {
    return new Request('https://vant.example/api/status/admin', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
    })
}

describe('readTextCapped / readJsonCapped: byte-capped body reading', () => {
    it('counts UTF-8 bytes, not JavaScript string length', async () => {
        // '{"q":"éé"}' is 8 JS chars but 12 UTF-8 bytes. A char-count cap
        // of 11 would accept it; the byte cap refuses it.
        const under = await readJsonCapped(
            new Request('https://vant.example/', { method: 'POST', body: JSON.stringify({ q: 'éé' }) }),
            12,
        )
        expect(under).toEqual({ ok: true, value: { q: 'éé' } })

        const over = await readJsonCapped(
            new Request('https://vant.example/', { method: 'POST', body: JSON.stringify({ q: 'éé' }) }),
            11,
        )
        expect(over).toEqual({ ok: false, tooLarge: true, limit: 11 })
    })

    it('refuses a declared Content-Length over the cap without reading the stream', async () => {
        let streamRead = false
        const request = {
            headers: { get: (name) => (name.toLowerCase() === 'content-length' ? '999' : null) },
            get body() { streamRead = true; throw new Error('body stream must not be touched') },
            text: async () => { streamRead = true; return 'x'.repeat(999) },
        }
        await expect(readTextCapped(request, 16)).resolves.toEqual({ ok: false, tooLarge: true, limit: 16 })
        expect(streamRead).toBe(false)
    })

    it('cancels a chunked body at the first chunk over the cap (no Content-Length to trust)', async () => {
        let canceled = false
        const request = reqWithStream(
            [enc.encode('12345'), enc.encode('67890'), enc.encode('never-read')],
            {},
            () => { canceled = true },
        )
        const out = await readTextCapped(request, 8)
        expect(out).toEqual({ ok: false, tooLarge: true, limit: 8 })
        expect(canceled).toBe(true)
    })

    it('accepts a body at the cap and treats invalid JSON as a null value', async () => {
        const request = reqWithStream([enc.encode('{"q":"ok"}')], {})
        await expect(readJsonCapped(request, 11)).resolves.toEqual({ ok: true, value: { q: 'ok' } })

        const bad = new Request('https://vant.example/', { method: 'POST', body: 'not json' })
        await expect(readJsonCapped(bad, 64)).resolves.toEqual({ ok: true, value: null })
    })
})

describe('POST /api/ailments/check body cap', () => {
    it('still answers a normal JSON paste', async () => {
        const res = await ailmentsPost({
            request: new Request('https://vant.example/api/ailments/check', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ q: '[brain] state.json schema fault - state.json is not valid JSON (refused: never reaches the runtime pointer)' }),
            }),
        })
        expect(res.status).toBe(200)
        const out = await res.json()
        expect(out.ok).toBe(true)
        expect(out.matched).toBeGreaterThan(0)
    })

    it('refuses a body over the streamed 512 KiB cap with a typed 413', async () => {
        const res = await ailmentsPost({
            request: new Request('https://vant.example/api/ailments/check', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ q: 'x'.repeat(600 * 1024) }),
            }),
        })
        expect(res.status).toBe(413)
        const out = await res.json()
        expect(out.ok).toBe(false)
        expect(out.error).toMatch(/larger than/)
        expect(out.fix).toBeTruthy()
    })

    it('keeps the 64k paste truncation contract for a large body under the transport cap', async () => {
        const res = await ailmentsPost({
            request: new Request('https://vant.example/api/ailments/check', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ q: 'x'.repeat(70000) }),
            }),
        })
        expect(res.status).toBe(200)
        const out = await res.json()
        expect(out.truncated).toBe(true)
    })

    it('still refuses non-JSON content types with 400 before reading the body', async () => {
        const res = await ailmentsPost({
            request: new Request('https://vant.example/api/ailments/check', {
                method: 'POST',
                headers: { 'content-type': 'text/plain' },
                body: '{}',
            }),
        })
        expect(res.status).toBe(400)
        const out = await res.json()
        expect(out.ok).toBe(false)
        expect(out.fix).toBeTruthy()
    })
})

describe('POST /api/status/admin auth-before-parse and body cap', () => {
    it('answers 403 for a bad header key without parsing a malformed body (was 400)', async () => {
        const { db, touched } = adminFakeD1()
        const res = await adminPost({
            env: { DB: db, STATUS_ADMIN_KEY: ADMIN_KEY },
            request: adminRequest('not-json-at-all', { 'x-admin-key': 'wrong-key' }),
        })
        expect(res.status).toBe(403)
        // Shared D1 lockout may touch only status_meta guard rows; no request
        // action, schema or endpoint table is read before the auth rejection.
        expect(touched.filter((sql) => !/status_meta/.test(sql))).toEqual([])
    })

    it('refuses a valid-header oversized body with 413 before touching D1', async () => {
        const { db, touched } = adminFakeD1()
        const res = await adminPost({
            env: { DB: db, STATUS_ADMIN_KEY: ADMIN_KEY },
            request: adminRequest({ action: 'alert.clear', pad: 'x'.repeat(20000) }, { 'x-admin-key': ADMIN_KEY }),
        })
        expect(res.status).toBe(413)
        expect(touched).toEqual([])
    })

    it('accepts a valid header key and a normal action without a body.key', async () => {
        const { db } = adminFakeD1()
        const res = await adminPost({
            env: { DB: db, STATUS_ADMIN_KEY: ADMIN_KEY },
            request: adminRequest({ action: 'alert.clear' }, { 'x-admin-key': ADMIN_KEY }),
        })
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ ok: true, cleared: true })
    })

    it('still accepts body.key auth when no header key is supplied, and refuses a wrong body key', async () => {
        const { db, touched } = adminFakeD1()
        const bad = await adminPost({
            env: { DB: db, STATUS_ADMIN_KEY: ADMIN_KEY },
            request: adminRequest({ key: 'wrong-key', action: 'alert.clear' }),
        })
        expect(bad.status).toBe(403)
        // Only status_meta guard rows may be touched by the shared lockout.
        expect(touched.filter((sql) => !/status_meta/.test(sql))).toEqual([])

        const ok = await adminPost({
            env: { DB: db, STATUS_ADMIN_KEY: ADMIN_KEY },
            request: adminRequest({ key: ADMIN_KEY, action: 'alert.clear' }),
        })
        expect(ok.status).toBe(200)
        expect(await ok.json()).toEqual({ ok: true, cleared: true })
    })
})

describe('validEndpointSpec: no credentials in published endpoint URLs', () => {
    it('accepts a normal https URL and a URL with @ in its query', () => {
        expect(validEndpointSpec({ name: 'Health', url: 'https://status.example/health' }).ok).toBe(true)
        expect(validEndpointSpec({ name: 'Health', url: 'https://status.example/health?owner=ops@example.com' }).ok).toBe(true)
    })

    it('refuses embedded credentials instead of publishing them in the public summary', () => {
        for (const url of [
            'https://user:secret@status.example/health',
            'https://user@status.example/health',
        ]) {
            const out = validEndpointSpec({ name: 'Health', url })
            expect(out.ok, url).toBe(false)
            expect(out.reason).toMatch(/credentials/i)
        }
    })

    it('still refuses non-https and non-URL strings', () => {
        for (const url of ['http://status.example/', 'https://', 'https://status example/', 'javascript:alert(1)']) {
            expect(validEndpointSpec({ name: 'Health', url }).ok, url).toBe(false)
        }
    })
})
