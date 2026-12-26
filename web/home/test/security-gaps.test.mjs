/**
 * web/home/test/security-gaps.test.mjs
 * ====================================
 * Pins for the home-site gap sweep:
 *   - /changelog markdown escaping: quote-aware esc() and an absolute http(s)
 *     allowlist stop attribute injection in the link href and label; relative
 *     links stay plain text.
 *   - /audit sourceHref: remote feed values become hrefs only for http(s);
 *     javascript:/data: render as plain text and non-strings render nothing.
 *   - status maybeSweep: concurrent cold requests race for one atomic D1
 *     claim, stale claims are taken over, last_sweep is re-checked after the
 *     claim, and the claim is released on success and failure.
 *   - probeEndpoint clears its timeout timer on success and failure.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { inlineMd, esc, safeHref } from '../src/pages/Changelog.jsx'
import { SourceHref, safeExternalUrl } from '../src/pages/StructAudit.jsx'
import { maybeSweep, runSweep } from '../functions/_lib/status.js'

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

describe('home /changelog markdown escaping', () => {
    it('escapes both quote characters in escaped HTML', () => {
        expect(esc('a "b" \'c\'')).toBe('a &quot;b&quot; &#39;c&#39;')
    })

    it('neutralizes quote injection in both the href and the label', () => {
        const hrefOut = inlineMd('[x](https://example.com/"onmouseover="window.x=1)')
        expect(hrefOut).not.toContain('"onmouseover')
        expect(hrefOut).not.toMatch(/\sonmouseover=/)
        expect(hrefOut).toContain('<a href="https://example.com/%22onmouseover=%22window.x=1"')

        const labelOut = inlineMd('[x" onmouseover="alert(1)](https://example.com/)')
        expect(labelOut).not.toContain('" onmouseover=')
        expect(labelOut).toContain('x&quot; onmouseover=&quot;alert(1)')
        expect(labelOut).toContain('<a href="https://example.com/"')
    })

    it('keeps ordinary links; only absolute http/https URLs become anchors', () => {
        expect(inlineMd('[x](https://example.com/a?b=1&c=2)'))
            .toContain('<a href="https://example.com/a?b=1&amp;c=2" rel="noopener noreferrer">x</a>')
        expect(inlineMd('[x](http://example.com/)')).toContain('<a href="http://example.com/"')
        expect(inlineMd('[x](HTTPS://Example.com/)')).toContain('<a href="https://example.com/"')
        for (const url of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', '//evil.example/x', '/relative', 'docs/page.md']) {
            const html = inlineMd(`[x](${url})`)
            expect(html, url).not.toContain('<a ')
            expect(html, url).not.toContain('href=')
        }
        expect(safeHref('https://example.com/')).toBe('https://example.com/')
        expect(safeHref('http://example.com/')).toBe('http://example.com/')
        expect(safeHref('  https://example.com/  ')).toBe('https://example.com/')
        expect(safeHref('javascript:alert(1)')).toBeNull()
        expect(safeHref('data:text/html,hi')).toBeNull()
        expect(safeHref('//evil.example/x')).toBeNull()
        expect(safeHref(null)).toBeNull()
    })

    it('rejects entity-encoded schemes and control characters in URLs', () => {
        for (const url of [
            'javascript&#58;alert(1)',
            'javascript&amp;#58;alert(1)',
            'JAVASCRIPT:alert(1)',
            'vbscript:msgbox(1)',
            'file:///etc/passwd',
            'blob:https://example.com/x',
        ]) {
            const html = inlineMd(`[x](${url})`)
            expect(html, url).not.toContain('<a ')
            expect(html, url).not.toContain('href=')
        }
        expect(inlineMd('[x](java\tscript:alert(1))')).not.toContain('<a ')
        expect(inlineMd('[x](java\nscript:alert(1))')).not.toContain('<a ')
        expect(safeHref('java\tscript:alert(1)')).toBeNull()
        expect(safeHref('\u0000javascript:alert(1)')).toBeNull()
        expect(safeHref('JAVASCRIPT:alert(1)')).toBeNull()
        expect(safeHref('vbscript:msgbox(1)')).toBeNull()
        expect(safeHref('blob:https://example.com/x')).toBeNull()
    })

    it('keeps entity spellings inside an http(s) URL from breaking the attribute', () => {
        const out = inlineMd('[x](https://example.com/&quot;onmouseover=&quot;alert%281%29)')
        expect(out).toContain('href="https://example.com/&amp;quot;onmouseover=&amp;quot;alert%281%29"')
        expect(out).not.toContain('" onmouseover=')
        const encoded = inlineMd('[x](https://example.com/%22onmouseover=%22alert%281%29)')
        expect(encoded).toContain('href="https://example.com/%22onmouseover=%22alert%281%29"')
        expect(encoded).not.toContain('" onmouseover=')
    })

    it('leaves real changelog relative links as plain text', () => {
        expect(inlineMd('Docs: [Bounds](/vant/operations/bounds)')).toBe('Docs: [Bounds](/vant/operations/bounds)')
    })

    it('keeps inline code and bold rendering intact', () => {
        expect(inlineMd('**bold** and `code`')).toBe('<strong>bold</strong> and <code>code</code>')
    })
})

describe('home /audit sourceHref safety', () => {
    it('accepts only absolute http/https URLs', () => {
        expect(safeExternalUrl('https://www.npmjs.com/package/x')).toBe('https://www.npmjs.com/package/x')
        expect(safeExternalUrl('http://example.com/')).toBe('http://example.com/')
        expect(safeExternalUrl('  https://example.com/  ')).toBe('https://example.com/')
        for (const bad of ['javascript:alert(1)', 'data:text/html,hi', 'ftp://example.com/', 'mailto:x@example.com', '//evil.example/x', '', null, {},
            'JAVASCRIPT:alert(1)', 'vbscript:msgbox(1)', 'blob:https://example.com/x', 'file:///etc/passwd',
            'java\tscript:alert(1)', '\u0000javascript:alert(1)']) {
            expect(safeExternalUrl(bad), String(bad)).toBeNull()
        }
    })

    it('renders non-http(s) and non-string sourceHref without a link or a crash', () => {
        for (const bad of ['javascript:alert(1)', 'data:text/html,hi', '//evil.example/x']) {
            const html = renderToStaticMarkup(React.createElement(SourceHref, { href: bad }))
            expect(html, bad).not.toContain('href=')
            expect(html, bad).toContain(bad)
        }
        expect(renderToStaticMarkup(React.createElement(SourceHref, { href: { evil: true } }))).toBe('')
        expect(renderToStaticMarkup(React.createElement(SourceHref, { href: null }))).toBe('')
        const html = renderToStaticMarkup(React.createElement(SourceHref, {
            href: 'https://www.npmjs.com/package/x',
        }))
        expect(html).toContain('href="https://www.npmjs.com/package/x"')
        expect(html).toContain('target="_blank"')
        expect(html).toContain('rel="noopener noreferrer"')
        const escaped = renderToStaticMarkup(React.createElement(SourceHref, {
            href: 'javascript:alert(1)<img src=x onerror=1>',
        }))
        expect(escaped).not.toContain('<img')
        expect(escaped).toContain('&lt;img')
    })
})

/**
 * Minimal D1 double for the sweep statements plus the atomic claim SQL.
 * `onClaim` runs after a winning claim insert; `failChecks` makes the
 * status_checks write throw so the release path can be tested.
 */
function fakeD1({ endpoints = [], meta = {}, onClaim = null, failChecks = false, failRelease = false } = {}) {
    const t = { endpoints, checks: [], daily: [], meta: new Map(Object.entries(meta)), failChecks }
    const flat = (sql) => sql.replace(/\s+/g, ' ').trim()
    function exec(sql, args) {
        const q = flat(sql)
        if (q === 'SELECT value FROM status_meta WHERE key = ?') {
            return t.meta.has(args[0]) ? { value: t.meta.get(args[0]) } : null
        }
        if (q.startsWith('INSERT INTO status_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE status_meta.value < ?')) {
            const [key, value, cutoff] = args
            if (t.meta.has(key) && String(t.meta.get(key)) >= String(cutoff)) {
                return { meta: { changes: 0 } }
            }
            t.meta.set(key, value)
            if (onClaim) onClaim(t)
            return { meta: { changes: 1 } }
        }
        if (q === 'INSERT INTO status_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value') {
            t.meta.set(args[0], String(args[1]))
            return { meta: { changes: 1 } }
        }
        if (q === 'DELETE FROM status_meta WHERE key = ? AND value = ?') {
            if (failRelease) throw new Error('d1 release failed')
            const had = t.meta.has(args[0]) && t.meta.get(args[0]) === args[1]
            if (had) t.meta.delete(args[0])
            return { meta: { changes: had ? 1 : 0 } }
        }
        if (q === 'SELECT * FROM status_endpoints ORDER BY id') return { results: endpoints }
        if (q.startsWith('INSERT INTO status_checks')) {
            if (t.failChecks) throw new Error('d1 write failed')
            t.checks.push(args)
            return { meta: { changes: 1 } }
        }
        if (q.startsWith('INSERT INTO status_daily')) {
            t.daily.push(args)
            return { meta: { changes: 1 } }
        }
        throw new Error('fakeD1: unhandled statement: ' + q)
    }
    return {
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
    }
}

const endpoint = {
    id: 1,
    name: 'home',
    url: 'https://home.example/',
    kind: 'http',
    kind_options: '{}',
    created_at: new Date().toISOString(),
}
const sweepEnv = { STATUS_SWEEP_SECONDS: '600' }
const okFetch = () => vi.fn(async () => new Response('ok', { status: 200 }))

describe('status sweep concurrency and timers', () => {
    it('coalesces concurrent cold sweeps into one probe run', async () => {
        const db = fakeD1({ endpoints: [endpoint] })
        let releaseFetch
        const fetchGate = new Promise((resolve) => { releaseFetch = resolve })
        let markStarted
        const started = new Promise((resolve) => { markStarted = resolve })
        const fetchMock = vi.fn(async () => {
            markStarted()
            await fetchGate
            return new Response('ok', { status: 200 })
        })
        vi.stubGlobal('fetch', fetchMock)

        const first = maybeSweep(sweepEnv, db)
        await started
        const second = await maybeSweep(sweepEnv, db)
        expect(second).toEqual({ ran: false, coalesced: true })
        expect(fetchMock).toHaveBeenCalledTimes(1)

        releaseFetch()
        const firstOut = await first
        expect(firstOut.ran).toBe(true)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(db.tables.checks).toHaveLength(1)
        expect(db.tables.meta.has('last_sweep')).toBe(true)
        expect(db.tables.meta.has('sweep_claim')).toBe(false)

        const third = await maybeSweep(sweepEnv, db)
        expect(third.ran).toBe(false)
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('does not claim or probe while last_sweep is fresh', async () => {
        const db = fakeD1({ endpoints: [endpoint], meta: { last_sweep: new Date().toISOString() } })
        const fetchMock = okFetch()
        vi.stubGlobal('fetch', fetchMock)
        await expect(maybeSweep(sweepEnv, db)).resolves.toEqual({ ran: false })
        expect(fetchMock).not.toHaveBeenCalled()
        expect(db.tables.checks).toHaveLength(0)
        expect(db.tables.meta.has('sweep_claim')).toBe(false)
    })

    it('takes over a stale claim left by a dead isolate', async () => {
        const db = fakeD1({
            endpoints: [endpoint],
            meta: { sweep_claim: new Date(Date.now() - 5 * 60 * 1000).toISOString() },
        })
        const fetchMock = okFetch()
        vi.stubGlobal('fetch', fetchMock)
        const out = await maybeSweep(sweepEnv, db)
        expect(out.ran).toBe(true)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(db.tables.meta.has('sweep_claim')).toBe(false)
        expect(db.tables.meta.has('last_sweep')).toBe(true)
    })

    it('re-checks last_sweep after claiming so a just-finished sweep is not repeated', async () => {
        const db = fakeD1({
            endpoints: [endpoint],
            onClaim: (tables) => tables.meta.set('last_sweep', new Date().toISOString()),
        })
        const fetchMock = okFetch()
        vi.stubGlobal('fetch', fetchMock)
        const out = await maybeSweep(sweepEnv, db)
        expect(out.ran).toBe(false)
        expect(fetchMock).not.toHaveBeenCalled()
        expect(db.tables.meta.has('sweep_claim')).toBe(false)
    })

    it('releases the claim when the sweep throws', async () => {
        const db = fakeD1({ endpoints: [endpoint], failChecks: true })
        vi.stubGlobal('fetch', okFetch())
        await expect(maybeSweep(sweepEnv, db)).rejects.toThrow('d1 write failed')
        expect(db.tables.meta.has('sweep_claim')).toBe(false)
    })

    it('keeps a successful sweep when releasing the claim fails', async () => {
        const db = fakeD1({ endpoints: [endpoint], failRelease: true })
        vi.stubGlobal('fetch', okFetch())
        const out = await maybeSweep(sweepEnv, db)
        expect(out.ran).toBe(true)
        expect(db.tables.meta.has('last_sweep')).toBe(true)
        expect(db.tables.meta.has('sweep_claim')).toBe(true)
        await expect(maybeSweep(sweepEnv, db)).resolves.toEqual({ ran: false })
    })

    it('clears the probe timeout timer after a successful sweep', async () => {
        vi.useFakeTimers()
        const db = fakeD1({ endpoints: [endpoint] })
        vi.stubGlobal('fetch', vi.fn(async () => new Response('ok', { status: 200 })))
        const out = await runSweep(db, { force: true })
        expect(out.skipped).toBe(false)
        expect(db.tables.checks).toHaveLength(1)
        expect(vi.getTimerCount()).toBe(0)
    })

    it('clears the probe timeout timer when the probe fails', async () => {
        vi.useFakeTimers()
        const db = fakeD1({ endpoints: [endpoint] })
        vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down') }))
        const out = await runSweep(db, { force: true })
        expect(out.skipped).toBe(false)
        expect(out.results[0].state).toBe('down')
        expect(db.tables.checks).toHaveLength(1)
        expect(vi.getTimerCount()).toBe(0)
    })
})
