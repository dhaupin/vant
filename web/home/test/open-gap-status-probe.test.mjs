/**
 * open-gap-status-probe.test.mjs
 * ==============================
 * Pins for the status probe body cap (T1111-VANT-TTZ0R): a configured
 * endpoint must not be able to make probeEndpoint buffer an arbitrary
 * response body in memory. Oversized bodies are cut off at the cap, the
 * reader is cancelled, and the probe records an honest down result.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    probeEndpoint,
    PROBE_MAX_BODY_BYTES,
} from '../functions/_lib/status.js'

const realFetch = globalThis.fetch

afterEach(() => {
    globalThis.fetch = realFetch
    vi.restoreAllMocks()
})

/**
 * A Response-like object backed by a counting stream. `pull` emits chunks
 * lazily; if the probe stops reading/cancels, the source stops emitting.
 */
function streamingResponse({ status = 200, chunks = [], headers = {} } = {}) {
    let index = 0
    let pulls = 0
    let cancelled = false
    let cancelledReason = null
    const body = new ReadableStream({
        pull(controller) {
            pulls++
            if (index >= chunks.length) {
                controller.close()
                return
            }
            const next = chunks[index++]
            controller.enqueue(typeof next === 'string' ? new TextEncoder().encode(next) : next)
        },
        cancel(reason) {
            cancelled = true
            cancelledReason = reason
        },
    })
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: new Headers(headers),
        body,
        get pulls() { return pulls },
        get cancelled() { return cancelled },
        get cancelledReason() { return cancelledReason },
    }
}

describe('status probe bounded body', () => {
    it('caps an oversized json-ok body, cancels the stream and records down', async () => {
        // 16 x 64 KiB = 1 MiB, twice the cap; the reader must stop early.
        const chunk = new Uint8Array(64 * 1024).fill(0x61)
        const res = streamingResponse({
            chunks: Array.from({ length: 16 }, () => chunk),
            headers: { 'content-type': 'application/json' },
        })
        globalThis.fetch = vi.fn(async () => res)

        const result = await probeEndpoint({ url: 'https://probe.example/data', kind: 'json-ok' })
        expect(result.ok).toBe(false)
        expect(result.state).toBe('down')
        expect(result.detail).toContain('exceeds ' + PROBE_MAX_BODY_BYTES)
        expect(res.cancelled).toBe(true)
        // Exactly enough pulls to cross the cap, not all sixteen chunks.
        expect(res.pulls).toBeLessThanOrEqual(10)
    })

    it('reads a small json-ok body normally and reports up', async () => {
        const res = streamingResponse({
            chunks: [JSON.stringify({ ok: true, note: 'small' })],
            headers: { 'content-type': 'application/json' },
        })
        globalThis.fetch = vi.fn(async () => res)

        const result = await probeEndpoint({ url: 'https://probe.example/data', kind: 'json-ok' })
        expect(result.ok).toBe(true)
        expect(result.state).toBe('up')
        expect(result.detail).toMatch(/\d+ms$/)
        expect(res.cancelled).toBe(false)
    })

    it('reads a small github-ci payload and picks the latest completed run', async () => {
        const res = streamingResponse({
            chunks: [JSON.stringify({
                workflow_runs: [{ status: 'completed', conclusion: 'success', updated_at: new Date().toISOString() }],
            })],
        })
        globalThis.fetch = vi.fn(async () => res)

        const result = await probeEndpoint(
            { url: 'https://api.github.com/ci', kind: 'github-ci' },
            { resolver: async () => ['93.184.216.34'] },
        )
        expect(result.ok).toBe(true)
        expect(result.state).toBe('up')
    })

    it('does not buffer an arbitrary http page body; cancels it and stays up', async () => {
        const chunks = Array.from({ length: 8 }, () => new Uint8Array(128 * 1024))
        const res = streamingResponse({ chunks })
        globalThis.fetch = vi.fn(async () => res)

        const result = await probeEndpoint({ url: 'https://probe.example/', kind: 'http' })
        expect(result.ok).toBe(true)
        expect(result.state).toBe('up')
        expect(res.pulls).toBeLessThan(chunks.length)
        expect(res.cancelled).toBe(true)
    })

    it('discards a non-2xx body without reading it and reports the status', async () => {
        const chunks = Array.from({ length: 8 }, () => new Uint8Array(128 * 1024))
        const res = streamingResponse({ status: 503, chunks })
        globalThis.fetch = vi.fn(async () => res)

        const result = await probeEndpoint({ url: 'https://probe.example/data', kind: 'json-ok' })
        expect(result.ok).toBe(false)
        expect(result.state).toBe('down')
        expect(result.detail).toBe('http 503')
        expect(res.pulls).toBeLessThan(chunks.length)
        expect(res.cancelled).toBe(true)
    })

    it('rejects a declared Content-Length over the cap before reading', async () => {
        const chunks = Array.from({ length: 8 }, () => new Uint8Array(1024))
        const res = streamingResponse({
            chunks,
            headers: { 'content-length': String(PROBE_MAX_BODY_BYTES + 1) },
        })
        globalThis.fetch = vi.fn(async () => res)

        const result = await probeEndpoint({ url: 'https://probe.example/data', kind: 'json-ok' })
        expect(result.ok).toBe(false)
        expect(result.state).toBe('down')
        expect(result.detail).toContain('exceeds ' + PROBE_MAX_BODY_BYTES)
        expect(res.pulls).toBeLessThan(chunks.length)
        expect(res.cancelled).toBe(true)
    })
})
