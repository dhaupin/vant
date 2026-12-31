/**
 * test/nav-burger.test.mjs (T1259-VANT-EV2Q7)
 * =========================================
 * The owner asked for the burger menu to show at every width on
 * vant.creadev.org, desktop included. The header used to render the full
 * horizontal route links on wide screens and show the burger only below
 * 781px.
 *
 * Pins:
 *   N1  the header burger button is rendered with aria-expanded,
 *       aria-controls and an Open/Close label, and points at the drawer id
 *   N2  the top bar carries no route links at any width (only the GitHub
 *       icon, the theme switch and the burger)
 *   N3  the drawer carries the same route links and the close button
 *   N4  the closed drawer is inert and aria-hidden so its links stay out
 *       of the tab order
 *   N5  CSS keeps the burger visible at every width and does not hide the
 *       drawer with a min-width media query
 *   N6  Escape, focus-in, focus-return and link/scrim close handlers stay
 *       wired in Nav.jsx
 *
 * N1-N4 render Nav with React SSR, so they grade the markup shape, not a
 * browser layout. N5-N6 are source guards for the stylesheet and the
 * keyboard/focus handlers (no DOM in the node test environment).
 */

import { readFileSync } from 'node:fs'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it } from 'vitest'
import Nav from '../src/components/Nav.jsx'

const navSource = readFileSync(new URL('../src/components/Nav.jsx', import.meta.url), 'utf8')
const cssSource = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8')

function renderNav() {
    return renderToStaticMarkup(
        React.createElement(MemoryRouter, { initialEntries: ['/'] }, React.createElement(Nav)),
    )
}

describe('home site header burger menu', () => {
    const html = renderNav()
    const topStart = html.indexOf('<div class="top-links">')
    const topLinks = html.slice(topStart, html.indexOf('<div class="menu-scrim'))
    const drawerStart = html.indexOf('<aside')
    const drawer = html.slice(drawerStart, html.indexOf('</aside>') + '</aside>'.length)

    it('N1 renders the header burger button with menu ARIA state', () => {
        expect(topStart).toBeGreaterThan(-1)
        expect(topLinks).toContain('class="menu-btn"')
        expect(topLinks).toContain('aria-expanded="false"')
        expect(topLinks).toContain('aria-controls="siteMenu"')
        expect(topLinks).toContain('aria-label="Open menu"')
        expect(drawer).toContain('id="siteMenu"')
    })

    it('N2 keeps the route links out of the top bar at every width', () => {
        const anchors = topLinks.match(/<a\b/g) || []
        expect(anchors).toHaveLength(1)
        expect(topLinks).toContain('class="gh-btn"')
        for (const href of ['href="/install"', 'href="/brain"', 'href="/security"', 'href="/audit"']) {
            expect(topLinks).not.toContain(href)
        }
        expect(topLinks).toContain('class="theme-btn"')
    })

    it('N3 renders the same route links and close button in the drawer', () => {
        expect(drawer).toContain('aria-label="Site menu"')
        expect(drawer).toContain('class="menu-btn drawer-close"')
        expect(drawer).toContain('aria-label="Close menu"')
        for (const href of ['href="/install"', 'href="/brain"', 'href="/security"', 'href="/audit"', 'href="/ailments"', 'href="/contact"', 'href="/changelog"', 'href="/terms"', 'href="/privacy"']) {
            expect(drawer).toContain(href)
        }
    })

    it('N4 keeps the closed drawer inert and aria-hidden for keyboard users', () => {
        expect(drawer).toContain('aria-hidden="true"')
        expect(drawer).toMatch(/\binert=""/)
    })

    it('N5 shows the burger at every width and never hides the drawer by min-width', () => {
        const baseRule = cssSource.match(/\.menu-btn\s*\{([^}]*)\}/)
        expect(baseRule).toBeTruthy()
        expect(baseRule[1]).toMatch(/display:\s*inline-flex/)
        expect(baseRule[1]).not.toMatch(/display:\s*none/)
        expect(cssSource).not.toMatch(/\.menu-scrim,\s*\.menu-drawer\s*\{[^}]*display:\s*none/)
        expect(cssSource).not.toMatch(/\.top-links a\s*\{[^}]*display:\s*none/)
        expect(cssSource).toMatch(/nav\.top\s*\{[^}]*padding:\s*20px 0/)
    })

    it('N6 keeps Escape, focus-in, focus-return and close handlers wired', () => {
        expect(navSource).toMatch(/e\.key === 'Escape'/)
        expect(navSource).toMatch(/closeBtn\.focus\(\)/)
        expect(navSource).toMatch(/opener\.focus\(\)/)
        expect(navSource).toMatch(/className=\{'menu-scrim'[^>]*onClick=\{\(\) => setOpen\(false\)\}/)
        expect(navSource).toMatch(/onClick=\{\(\) => setOpen\(false\)\}>/)
        expect(navSource).toMatch(/inert=\{!open \? true : undefined\}/)
    })
})
