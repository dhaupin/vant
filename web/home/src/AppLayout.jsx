/**
 * src/AppLayout.jsx (vant-home)
 * =============================
 * Router-agnostic layout shell: NO BrowserRouter here, ever (see App.jsx).
 * Imported by App.jsx (client, BrowserRouter) and by prestruct's prerender
 * (StaticRouter via ssrLoadModule).
 *
 * SSR SAFETY: every window/document/localStorage touch is guarded; the
 * prerender runs in Node.
 *
 * The VantFX behaviors from the reliable-golden-backup lander are ported as
 * React effects here (same behavior, same class names): scroll reveal for
 * .fx-reveal, count-up for [data-count], and the --fx reduce-motion dial.
 * The theme toggle and copy buttons live in their own components.
 */

import React, { useEffect } from 'react'
import * as rrdNS from 'react-router-dom'
const rrd = rrdNS.default ?? rrdNS
const { Routes, Route, useLocation, Link } = rrd

import { mountIslands } from './islands.js'
import { islands }      from './AppIslands.jsx'
import Nav                 from './components/Nav.jsx'
import Maintenance         from './components/Maintenance.jsx'
import { WALK_LIVE, routeKey, hopChain, STATUS_LIVE } from './walk.mjs'
import Footer           from './components/Footer.jsx'
import Home             from './pages/Home.jsx'
import Terms            from './pages/Terms.jsx'
import Privacy          from './pages/Privacy.jsx'
import Status           from './pages/Status.jsx'
import StructAudit      from './pages/StructAudit.jsx'
import Contact          from './pages/Contact.jsx'
import Ailments         from './pages/Ailments.jsx'
import Install          from './pages/Install.jsx'
import Security        from './pages/Security.jsx'
import Showcase        from './pages/Showcase.jsx'
import Brain           from './pages/Brain.jsx'
import Changelog        from './pages/Changelog.jsx'

// Client-navigation meta sync. The prerender bakes correct tags per route at
// build time; this keeps title/og/canonical in step when the user navigates in
// the SPA (template hook usePageMeta contract, minimized for five routes).
const META = {
    '/':        { title: 'Vant - The memory-first agent OS', description: 'Vant is the memory-first agent OS: a brain of markdown memory files in your own repository, plus the transports, governance and runtime agents around it.' },
    '/install': { title: 'Install - Vant', description: 'Install Vant: clone and npm ci (the canon path), or docker pull dhaupin/vant for production. Node 20.19+, git, nothing else.' },
    '/security':{ title: 'Security - Vant', description: 'Report a vulnerability through a private GitHub advisory. The fail-closed chain: sandbox capabilities, input validation, rate budgets, escrow.' },
    '/showcase':{ title: 'Showcase - Vant', description: 'Real Vant installs: case studies and a portfolio of what agent fleets solve, with the submit door for yours.' },
    '/brain':   { title: 'Brain - Vant', description: 'The Brain is the dashboard side of Vant: a browser window into a running install. Sessions live, agent rosters, carrier packets, budgets, ledgers, decisions.' },
    '/terms':   { title: 'Terms of Use - Vant', description: 'Terms of use for the Vant project and this site: open source software provided without warranty; you are responsible for everything your AI does.' },
    '/privacy': { title: 'Privacy - Vant', description: 'Vant privacy: your brain is your repo. This site collects no personal data: no accounts, no tracking, no cookies; public status data is aggregate.' },
    '/status':  { title: 'Status - Vant', description: 'Vant surfaces status: every public asset swept from the edge with 35 days of uptime history, an ongoing-issue alert spot, and an honest fallback.' },
    '/contact': { title: 'Contact - Vant', description: 'Reach the Vant project: compose a GitHub issue from the browser, or use the docs and dashboard doors.' },
    '/ailments':{ title: 'Ailment checker - Vant', description: 'Paste vant CLI output, get the known-issue rows back: what it means, how bad it is, where it is tracked. Client-side matcher, nothing leaves the paste box.' },
    '/changelog': { title: 'Changelog - Vant', description: 'The Vant changelog, rendered straight from the canonical CHANGELOG.md at build time and byte-gated against it; version truth stays in one place.' },
    // (2026-12-14) /audit was MISSING here while ssr.config.js baked its title,
    // so hydration rewrote "Struct audit - Vant" to the 404 fallback on a
    // direct visit. Every prerendered route needs an entry; the pin in
    // test/page-meta.test.mjs fails on a new route that forgets one.
    '/audit':   { title: 'Struct audit - Vant', description: 'The five STRUCT families on one page: packstruct conformance, the crashtest packs floor, the eyestruct vision battery, the poststruct audit and the depstruct ledger.' },
}

// Exported for the parity pin: the client map and the prerendered routes are
// two copies of the same truth, and a missing key is a 404 title at runtime.
export const PAGE_META = META;

function SyncPageMeta({ pathname }) {
    useEffect(() => {
        if (typeof document === 'undefined') return
        const m = META[pathname] || { title: 'Page not found - Vant', description: 'Page not found on vant.creadev.org.' }
        document.title = m.title
        const set = (sel, attr, v) => {
            const el = document.head.querySelector(sel)
            if (el) el.setAttribute(attr, v)
        }
        set('meta[name="description"]', 'content', m.description)
        set('meta[property="og:title"]', 'content', m.title)
        set('meta[property="og:description"]', 'content', m.description)
        const base = document.querySelector('meta[name="prestruct-site-url"]')?.content || window.location.origin
        // canonical/OG ride the NORMALIZED route key (pass 350): the sitemap
        // lists slashless paths, so the canonical should match, not /brain/
        const key = routeKey(pathname)
        set('link[rel="canonical"]', 'href', base + key)
        set('meta[property="og:url"]', 'content', base + key)
    }, [pathname])
    return null
}

// Route keys normalize in walk.mjs (shared with the vitest pins), so the
// widget/meta/behavior lookups never miss on the two visit shapes.

function ScrollToTop() {
    const { pathname } = useLocation()
    useEffect(() => {
        if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'instant' })
        // Re-scan for islands on every route change (WeakSet prevents double-mount).
        const t = setTimeout(() => mountIslands(islands), 0)
        return () => clearTimeout(t)
    }, [pathname])
    SyncPageMeta({ pathname: routeKey(pathname) })
    return null
}

// The old lander's reveal + counter engines, merged into one observer pass.
// THE RE-RUN LAW (pass 348): the effect re-runs PER ROUTE. Before this fix it
// ran only when AppLayout itself re-rendered, and AppLayout never does on a
// client-side navigation (only Routes swap), so a freshly navigated page's
// fx-reveal elements were watched by NO observer and shipped invisible: the
// "page loads white" reports. Now AppLayout re-renders with the route and
// the new page's elements get their observer pass like first paint did.
// The .fx-in/.fx-counted guards make re-runs idempotent for already-visible
// content; threshold drops 0.12 to 0.05 so a tall cards row cannot out-wait
// the observer either.
function useVantFxEffects(pathname) {
    useEffect(() => {
        if (typeof window === 'undefined') return
        const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
        if (reduced) document.documentElement.style.setProperty('--fx', '0.35')

        const els = Array.from(document.querySelectorAll('.fx-reveal:not(.fx-in)'))
        const counters = Array.from(document.querySelectorAll('[data-count]:not(.fx-counted)'))
            .filter(el => { el.classList.add('fx-counted'); return true })

        if (reduced || !('IntersectionObserver' in window)) {
            els.forEach(el => el.classList.add('fx-in'))
            counters.forEach(el => { el.textContent = el.getAttribute('data-count') })
            return
        }
        // markup ships the real values (prerendered HTML is the truth for
        // no-JS readers); zero them pre-paint so the count-up still plays
        counters.forEach(el => { el.textContent = '0' })
        const io = new IntersectionObserver((entries) => {
            entries.forEach(en => {
                if (!en.isIntersecting) return
                const el = en.target
                if (el.hasAttribute('data-count')) {
                    io.unobserve(el)
                    const target = parseInt(el.getAttribute('data-count'), 10)
                    let t0 = null
                    const dur = 1100
                    const tick = (t) => {
                        if (!t0) t0 = t
                        const p = Math.min((t - t0) / dur, 1)
                        const eased = 1 - Math.pow(1 - p, 3)
                        el.textContent = Math.round(target * eased)
                        if (p < 1) requestAnimationFrame(tick)
                    }
                    requestAnimationFrame(tick)
                } else {
                    el.classList.add('fx-in')
                    io.unobserve(el)
                }
            })
        }, {
            threshold: 0.05,
            rootMargin: '0px 0px -40px 0px',
        })
        els.forEach(el => io.observe(el))
        counters.forEach(el => io.observe(el))
        return () => io.disconnect()
    }, [pathname])
}

// The page walk (pass 342, hopChain engine added when the owner asked for
// the menu-derived walk): every page that is a stop on the owner-directed
// walk (walk.mjs's WALK: the menu order IS the walk) gets a prev/next widget
// between its content and the footer, so visitors can walk the site like a
// tour. Home is the origin (no widget); pages not on the walk (terms,
// privacy, changelog, 404) get none: the exclusions fall out of the list
// membership automatically. The hop logic is walk.mjs's hopChain: external
// stops render as their own buttons (the visitor may want them), then "or",
// then the real tour hop skipping them. Contact wraps back to Home: a loop.
// The index + hops ride WALK_LIVE (the tour filtered by the deploy gate): a
// not-yet-wired status stop is invisible to the walk the same way it is to
// the menu, so no hop ever points at a page that cannot answer.
const WALK_INDEX = new Map(WALK_LIVE.map((stop, i) => [stop.href, i]))

function PageWalk() {
    const { pathname } = useLocation()
    const i = WALK_INDEX.get(routeKey(pathname))
    if (typeof i !== 'number' || i === 0) return null

    const side = (dir) => {
        const { externals, internal } = hopChain(WALK_LIVE, i, dir)
        if (!internal) return null
        const cls = dir === 1 ? 'btn walk-next' : 'btn outline walk-prev'
        const text = dir === 1 ? 'Next' : '← Prev'
        const row = externals.map((s) =>
            <a key={s.href} className={cls + ' walk-ext'} href={s.href}
                rel={s.noopener ? 'noopener' : undefined}>{s.label}</a>
        )
        if (externals.length > 0) row.push(<span key="walk-or" className="walk-or">or</span>)
        row.push(
            <Link key={'hop'} className={cls} to={internal.href}>
                {text}: {internal.label}
            </Link>
        )
        return <div className={dir === 1 ? 'walk-group walk-group-next' : 'walk-group walk-group-prev'}>{row}</div>
    }

    const prevSide = side(-1)
    const nextSide = side(1)
    if (!prevSide && !nextSide) return null
    return (
        <nav className="container page-walk" aria-label="Site tour">
            {prevSide}
            {nextSide}
        </nav>
    )
}

export default function AppLayout() {
    // Reading the route here is LOAD-BEARING (pass 348): it makes AppLayout
    // re-render on every navigation, which is what gives the fx engine its
    // fresh observer pass over the new page (see the re-run law above).
    const { pathname } = useLocation()
    useVantFxEffects(pathname)
    return (
        <>
            <a className="skip-link" href="#main">Skip to content</a>
            <ScrollToTop />
            <div className="container"><Nav /></div>
            <main id="main">
                <Routes>
                    <Route path="/"        element={<Home />} />
                    <Route path="/install"  element={<Install />} />
                    <Route path="/security" element={<Security />} />
                    <Route path="/showcase" element={<Showcase />} />
                    <Route path="/brain"    element={<Brain />} />
                    <Route path="/terms"   element={<Terms />} />
                    <Route path="/privacy" element={<Privacy />} />
                    <Route path="/status"  element={STATUS_LIVE ? <Status /> : <Maintenance section="01" title="Status" />} />
                    <Route path="/audit"   element={<StructAudit />} />
                    <Route path="/contact" element={<Contact />} />
                    <Route path="/ailments" element={<Ailments />} />
                    <Route path="/changelog" element={<Changelog />} />
                    <Route path="*"        element={<NotFound />} />
                </Routes>
                <PageWalk />
            </main>
            <Footer />
        </>
    )
}

function NotFound() {
    return (
        <section>
            <div className="container">
                <div className="sec-head"><span className="sec-idx">404</span><h2>Page not found</h2></div>
                <p className="sub">That page does not exist on vant.creadev.org.</p>
                <a className="btn" href="/">Go home</a>
            </div>
        </section>
    )
}

// The maintenance stage for /status is components/Maintenance.jsx, the
// SHARED stage for every deploy-gated surface (gates.mjs): while
// VITE_STATUS_LIVE is unset, direct visitors read one plain line instead
// of an empty shell. Future gated surfaces reuse the same component.
