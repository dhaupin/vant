/**
 * test/page-meta.test.mjs (vant-home)
 * ==================================
 * The client-nav meta map must cover every route the prerender bakes.
 *
 * MEASURED DEFECT (2026-12-14, live https://vant.creadev.org/audit):
 *   the prerendered HTML carried `Struct audit - Vant`, then hydration
 *   rewrote `document.title` to `Page not found - Vant`, because
 *   AppLayout's META map had no `/audit` key and its fallback is the 404
 *   title. The same map's description still said "four STRUCT families ...
 *   All four cards" while the page renders FIVE (depstruct joined).
 *
 * Pins:
 *   1. every prerendered route has a client entry (fails pre-fix: /audit)
 *   2. every client title matches the title the prerender baked
 *   3. /audit is the struct audit page, never the 404 fallback
 *   4. the struct audit description names all five families
 */

import { describe, expect, it } from 'vitest'
import config from '../ssr.config.js'
import { PAGE_META } from '../src/AppLayout.jsx'

const routes = config.routes

describe('client-nav page meta', () => {
    it('every prerendered route has a client meta entry', () => {
        const missing = routes.map((r) => r.path).filter((p) => !PAGE_META[p])
        expect(missing).toEqual([])
    })

    it('every client title matches the title the prerender baked', () => {
        const drift = routes
            .filter((r) => PAGE_META[r.path] && PAGE_META[r.path].title !== r.meta.title)
            .map((r) => r.path)
        expect(drift).toEqual([])
    })

    it('/audit is the struct audit page, not the 404 fallback', () => {
        expect(PAGE_META['/audit']).toBeTruthy()
        expect(PAGE_META['/audit'].title).toBe('Struct audit - Vant')
    })

    it('the struct audit description names all five families', () => {
        const d = PAGE_META['/audit'] ? PAGE_META['/audit'].description : ''
        for (const family of ['packstruct', 'crashtest', 'eyestruct', 'poststruct', 'depstruct']) {
            expect(d.toLowerCase()).toContain(family)
        }
        expect(d).not.toMatch(/four STRUCT/i)
        expect(d).not.toMatch(/all four cards/i)
    })
})
