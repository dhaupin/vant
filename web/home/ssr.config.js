/**
 * ssr.config.js (vant-home)
 * =========================
 * The prestruct contract for vant.creadev.org. Unlike the template default,
 * this file is COMMITTED: the Cloudflare Pages build runs from the checkout,
 * so the route table has to exist in the repo (it is not environment-specific
 * here - every URL below is fixed).
 *
 * The routes replace the single hand-written index.html lander (retired
 * to git history in pass 350, was the design reference):
 *   /          the lander
 *   /install   install paths (npm as vant-os, Docker Hub image, source clone)
 *   /security  disclosure path + the fail-closed chain
 *   /showcase  the portfolio of real Vant installs (case-study cards)
 *   /terms     terms of use
 *   /privacy   privacy policy
 *   /status    public surfacing status (island-backed)* /contact contact (form composes a GitHub issue; nothing is POSTed)
* /ailments the install-ailment checker (vant#260): paste CLI output, get
*   the matched known-issue rows from a static registry (client-side)
* /changelog rendered at build time from CHANGELOG.md (parity-gated)
*/

import { readFileSync } from 'fs'

// Version truth rides ONE place: package.json (the changelog parity gate
// pins it against the [x.y.z] release heading). The SoftwareApplication
// JSON-LD reads it at build time so the graph can never drift from it.
const _pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))

export default {
    platform: 'cloudflare',

    siteUrl: 'https://vant.creadev.org',
    siteName: 'Vant',
    author: 'dhaupin',
    tagline: 'The memory-first agent OS',
    ogImage: 'https://vant.creadev.org/vant-og.png',
    keywords: 'agent OS, AI agents, agent memory, MCP, markdown memory, open source',

    // Auto BreadcrumbList JSON-LD (vant#362): the engine's injectMeta owns the
    // route path, so it builds the per-route trail (site root -> segments ->
    // crumb; the lander ships none). Live on prestruct@1.6.0, which fixed the
    // trail's three defects (vant#139): it keeps the trailing slash the host
    // answers on, skips segments that are not routes, and labels the tail from
    // meta.crumbName (humanized segment fallback) instead of meta.title, which
    // carries the wordmark. Missing-only: a route with its own BreadcrumbList
    // is untouched.
    breadcrumb: true,

    appLayoutPath: '/src/AppLayout.jsx',

    // Same canon robots file as before (checked in at public/robots.txt and
    // copied through pre untouched), now declared here so the sitemap line
    // and the AEO posture come from one place.
    robots: 'User-agent: *\nAllow: /\n',

    routes: [
        {
            path: '/',
            priority: '1.0',
            changefreq: 'weekly',
            meta: {
                title: 'Vant - The memory-first agent OS',
                description:
                    'Vant is the memory-first agent OS: a brain of markdown memory files in your own repository, plus the transports, governance and runtime agents around it.',
            },
        },
        {
            path: '/install',
            priority: '0.9',
            changefreq: 'monthly',
            meta: {
                title: 'Install - Vant',
                description:
                    'Install Vant from npm as vant-os, pull the dhaupin/vant image from Docker Hub, or clone the repo. Node 20.19+, one command to start.',
            },
        },
        {
            path: '/security',
            priority: '0.7',
            changefreq: 'monthly',
            meta: {
                title: 'Security - Vant',
                description:
                    'Report a vulnerability through a private GitHub advisory. The fail-closed chain: sandbox capabilities, input validation, rate budgets, escrow.',
            },
        },
        {
            path: '/showcase',
            priority: '0.7',
            changefreq: 'monthly',
            meta: {
                title: 'Showcase - Vant',
                description:
                    'Real Vant installs: case studies and a portfolio of what agent fleets solve, with the submit door for yours.',
            },
        },
        {
            path: '/brain',
            priority: '0.7',
            changefreq: 'monthly',
            meta: {
                title: 'Brain - Vant',
                description:
                    'The Brain is the dashboard side of Vant: a browser window into a running install. Sessions live, agent rosters, carrier packets, budgets, ledgers, decisions.',
            },
        },
        {
            path: '/changelog',
            priority: '0.6',
            changefreq: 'weekly',
            meta: {
                title: 'Changelog - Vant',
                description:
                    'The Vant changelog, rendered straight from the canonical CHANGELOG.md at build time and byte-gated against it; version truth stays in one place.',
            },
        },
        {
            path: '/terms',
            priority: '0.5',
            changefreq: 'yearly',
            meta: {
                title: 'Terms of Use - Vant',
                crumbName: 'Terms of Use',
                description:
                    'Terms of use for the Vant project and this site: open source software provided without warranty; you are responsible for everything your AI does.',
            },
        },
        {
            path: '/privacy',
            priority: '0.5',
            changefreq: 'yearly',
            meta: {
                title: 'Privacy - Vant',
                description:
                    'Vant privacy: your brain is your repo. This site collects no personal data: no accounts, no tracking, no cookies; public status data is aggregate.',
            },
        },
        {
            path: '/status',
            priority: '0.6',
            changefreq: 'daily',
            meta: {
                title: 'Status - Vant',
                description:
                    'Vant status page: live edge checks, 35-day uptime history, and active alerts for the public Vant surfaces when the monitor is on.',
            },
        },
        {
            path: '/audit',
            priority: '0.5',
            changefreq: 'daily',
            meta: {
                title: 'Struct audit - Vant',
                crumbName: 'Struct audit',
                description:
                    'The five STRUCT families on one page: packstruct conformance, the crashtest packs floor, the eyestruct vision battery, the poststruct audit and the depstruct ledger.',
            },
        },
        {
            path: '/contact',
            priority: '0.6',
            changefreq: 'yearly',
            meta: {
                title: 'Contact - Vant',
                description:
                    'Reach the Vant project: compose a GitHub issue from the browser, or use the docs and dashboard doors.',
            },
        },
        {
            path: '/ailments',
            priority: '0.6',
            changefreq: 'monthly',
            meta: {
                title: 'Ailment checker - Vant',
                crumbName: 'Ailment checker',
                description:
                    'Paste vant CLI output, get the known-issue rows back: what it means, how bad it is, where it is tracked. Client-side matcher, nothing leaves the paste box.',
            },
        },
    ],

    // JSON-LD structured data (prestruct contract): FOUR graph nodes on
    // EVERY page, in this order: Organization (the owner relationship:
    // founder is a Person typed for creadev.org), the WebSite, the
    // SoftwareApplication (the AI/open-source software face: version truth
    // read from package.json at build time, MIT license, repo, install and
    // docs doors), then the maintainer Person appended last (jobTitle is
    // the truth the /contact page states, worksFor is the Creadev.org
    // affiliation the docs identity block also states - vant#261). Each
    // value below is repo-truth:
    // no npm-install fiction, no invented handles, no support-desk claims.
    // inject-brand wraps the array into one { @context, @graph } script in
    // the head of every route.
    buildJsonLd() {
        return [
            {
                '@type': 'Organization',
                name: this.siteName,
                url: this.siteUrl,
                sameAs: ['https://github.com/dhaupin/vant'],
                founder: [
                    {
                        '@type': 'Person',
                        name: 'Creadev.org',
                        url: 'https://creadev.org',
                    },
                ],
            },
            {
                '@type': 'WebSite',
                name: this.siteName,
                url: this.siteUrl,
            },
            {
                '@type': 'SoftwareApplication',
                name: this.siteName,
                url: this.siteUrl,
                softwareVersion: _pkg.version,
                applicationCategory: 'DeveloperApplication',
                operatingSystem: 'Node.js 20.19+ (Linux, macOS, Windows)',
                keywords: this.keywords,
                license: 'https://github.com/dhaupin/vant/blob/main/LICENSE',
                codeRepository: 'https://github.com/dhaupin/vant',
                downloadUrl: this.siteUrl + '/install',
                softwareHelp: 'https://docs.creadev.org/vant/',
                isAccessibleForFree: true,
                author: {
                    '@type': 'Person',
                    name: 'dhaupin',
                    url: 'https://github.com/dhaupin',
                },
                featureList: [
                    'Markdown brain files in your own repository (no database)',
                    'One-command MCP door for agents',
                    'REST server for services and CI',
                    'Multi-brain layouts and per-agent branches',
                    'Gated relay surfaces between installs',
                ],
            },
            {
                '@type': 'Person',
                name: 'dhaupin',
                url: 'https://github.com/dhaupin',
                jobTitle: 'Vant maintainer',
                worksFor: {
                    '@type': 'Organization',
                    name: 'Creadev.org',
                    url: 'https://creadev.org',
                },
            },
        ]
    },

    // 404.html is generated with the full pipeline + noindex.
    notFound: {
        heading: 'Page not found',
        body: 'That page does not exist on vant.creadev.org.',
        primaryCta: { label: 'Go home', href: '/' },
    },
}
