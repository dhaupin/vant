/**
 * test/page-headings.test.mjs (vant-home)
 * ======================================
 * The home audit (2026-12-14) measured two gaps on the live site:
 *
 *   1. 11 of 12 pages had NO <h1>. Only the lander had one. A page whose
 *      first heading is an <h2> gives a screen reader and a crawler no
 *      page title at all.
 *   2. Two meta descriptions were outside the 70-165 character band the
 *      audit uses: `/` at 249 and `/audit` at 234, so search results
 *      truncate them mid-sentence.
 *
 * Pins:
 *   H1  every prerendered route's page component renders exactly one <h1>
 *   D1  every route's description is 70-165 characters
 *   D2  the client meta map carries the SAME description as the prerender
 *       (a page that hydrates to a different description is two pages)
 *
 * H1 reads the component source, so it is a SHAPE GUARD: it proves the tag
 * exists once per page, not that the browser paints it. The live check is
 * the prerendered HTML after a build.
 */

import { readFileSync } from 'fs'
import { describe, expect, it } from 'vitest'
import config from '../ssr.config.js'
import { PAGE_META } from '../src/AppLayout.jsx'

const COMPONENT = {
    '/': 'Home',
    '/install': 'Install',
    '/security': 'Security',
    '/showcase': 'Showcase',
    '/brain': 'Brain',
    '/terms': 'Terms',
    '/privacy': 'Privacy',
    '/status': 'Status',
    '/contact': 'Contact',
    '/ailments': 'Ailments',
    '/changelog': 'Changelog',
    '/audit': 'StructAudit',
}

const MIN = 70
const MAX = 165

function source(page) {
    return readFileSync(new URL(`../src/pages/${page}.jsx`, import.meta.url), 'utf8')
}

describe('home page headings and descriptions', () => {
    it('every route has a page component in this map', () => {
        const paths = config.routes.map((r) => r.path)
        expect(new Set(paths).size).toBe(paths.length)
        for (const r of config.routes) {
            expect(r.path === '/' || /^\/[a-z0-9-]+$/.test(r.path)).toBe(true)
            expect(String(r.priority)).toMatch(/^(0\.\d|1\.0)$/)
            expect(['always', 'hourly', 'daily', 'weekly', 'monthly', 'yearly', 'never']).toContain(r.changefreq)
            expect(typeof r.meta?.title).toBe('string')
            expect(r.meta.title.length).toBeGreaterThan(0)
            if (r.meta.crumbName !== undefined) expect(r.meta.crumbName.length).toBeGreaterThan(0)
        }
        const missing = config.routes.map((r) => r.path).filter((p) => !COMPONENT[p])
        expect(missing).toEqual([])
    })

    it('H1: every page renders exactly one <h1>', () => {
        const counts = config.routes.map((r) => {
            const n = (source(COMPONENT[r.path]).match(/<h1[\s>]/g) || []).length
            return `${r.path} -> ${n}`
        })
        const wrong = counts.filter((c) => !c.endsWith('-> 1'))
        expect(wrong).toEqual([])
    })

    it('H2: the maintenance stage (a gated page) also carries one <h1>', () => {
        const src = readFileSync(new URL('../src/components/Maintenance.jsx', import.meta.url), 'utf8')
        expect((src.match(/<h1[\s>]/g) || []).length).toBe(1)
    })

    it('D1: every description is 70-165 characters', () => {
        const out = config.routes
            .map((r) => ({ path: r.path, len: (r.meta.description || '').length }))
            .filter((d) => d.len < MIN || d.len > MAX)
            .map((d) => `${d.path} (${d.len})`)
        expect(out).toEqual([])
    })

    it('D2: the client meta map carries the prerender description', () => {
        const drift = config.routes
            .filter((r) => !PAGE_META[r.path] || PAGE_META[r.path].description !== r.meta.description)
            .map((r) => r.path)
        expect(drift).toEqual([])
    })
})
