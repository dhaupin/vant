/**
 * src/pages/StructAudit.jsx (vant-home)
 * =====================================
 * The combined STRUCT audit page (vant issue #264; the mock-skeleton era
 * closed once all five stamped feeds landed). Like /showcase, this page is static by
 * design: the cards prerender at build time from src/struct-feeds.mjs
 * (the pure-data law), so crawlers and no-JS visitors read the whole
 * board and no network call ships to the browser.
 *
 * The five STRUCT families, combined:
 *   packstruct  - pack conformance gate
 *   crashtest   - the packs floor (rows, contract, native suites)
 *   eyestruct   - the vision battery's findings (npm-live)
 *   poststruct  - the shipped audit's findings (npm-live 2026-11-02)
 *   depstruct   - the dependency ledger census (the never-add-deps
 *                 law, wave 19·31: the ledger in scripts/audit-deps.js
 *                 is the only door a dependency rides through)
 *
 * EPOCH LAW (honest by construction): with issue #264's steps b + c + d
 * landed, poststruct's npm package live (2026-11-02), and the depstruct
 * census row joined (wave 19-31), all five cards ride live stamped emits
 * (src/generated/struct-feed*.json) and no mock flag remains. The shape
 * stays fixed (kit head:
 * web/kit/components/struct-audit.tsx - the single shape source the
 * dashboard flavor already consumes vendored + hash-pinned).
 */

import React from 'react'
import { STRUCT_FEEDS, STRUCT_LABELS, verdictOf, evidenceSlice } from '../struct-feeds.mjs'

const VERDICT_CLASS = {
    PASS: 'verdict-pass',
    FINDINGS: 'verdict-findings',
    ABSENT: 'verdict-absent',
}

function VerdictChip({ verdict, mock }) {
    return (
        <span className="sa-chips">
            <span className={'sa-verdict ' + (VERDICT_CLASS[verdict] || 'verdict-absent')}>{verdict}</span>
            {mock ? <span className="sa-mock">MOCK SKELETON</span> : null}
        </span>
    )
}

/** Remote feed data becomes an href only when it parses as absolute http(s). */
export function safeExternalUrl(value) {
    const raw = typeof value === 'string' ? value.trim() : ''
    if (!raw) return null
    try {
        const parsed = new URL(raw)
        return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null
    } catch {
        return null
    }
}

/** A non-http(s) sourceHref renders as plain text, never an active link. */
export function SourceHref({ href }) {
    if (typeof href !== 'string' || !href) return null
    const safe = safeExternalUrl(href)
    return (
        <p className="struct-href">
            {safe ? <a href={safe} target="_blank" rel="noopener noreferrer">{href}</a> : <span>{href}</span>}
        </p>
    )
}

export default function StructAudit() {
    return (
        <section>
            <div className="container">
                <div className="sec-head"><span className="sec-idx">07</span><h1>Struct audit</h1></div>
                <p className="sub">
                    The five STRUCT families' findings, combined on one page:
                    the pack conformance gate, the crashtest packs floor, the
                    eyestruct vision battery, the poststruct shipped audit,
                    and the depstruct dependency ledger. All five cards ride
                    live stamped emits over the tools' own outputs (issue
                    #264 steps b - d landed, poststruct's npm landed
                    2026-11-02, and depstruct's census row landed wave 19·31):
                    nothing is fetched at page time, and nothing is graded
                    beyond what a stamp measured.
                </p>

                <div className="struct-grid">
                    {STRUCT_FEEDS.map((feed) => (
                        <div className="card struct-card" key={feed.source}>
                            <div className="struct-head">
                                <VerdictChip verdict={verdictOf(feed)} mock={feed.mock} />
                                <h3>{STRUCT_LABELS[feed.source]}</h3>
                            </div>

                            {feed.ok ? (
                                <>
                                    <p className="struct-meta">
                                        {[
                                            feed.version ? 'feed ' + feed.version : null,
                                            feed.generatedAt ? 'generated ' + feed.generatedAt : null,
                                            feed.counts ? 'counts: ' + Object.entries(feed.counts).map(([k, v]) => k + ' ' + v).join(', ') : null,
                                        ].filter(Boolean).join(' · ')}
                                    </p>
                                    <div className="struct-findings">
                                        {evidenceSlice(feed, 3).map((f) => (
                                            <p key={f.id} className={'struct-finding level-' + f.level}>
                                                <span className="struct-level">{f.level}</span>{' '}
                                                {f.page ? <span className="struct-page">[{f.page}]</span> : null}{' '}
                                                {f.message}
                                            </p>
                                        ))}
                                    </div>
                                </>
                            ) : (
                                <p className="struct-absent">{feed.error || 'absent (no reason stated)'}</p>
                            )}

                            {feed.sourceHref ? <SourceHref href={feed.sourceHref} /> : null}
                        </div>
                    ))}
                </div>

                <p className="contact-note" style={{ marginTop: 26 }}>
                    The guarantees hold past the skeleton epoch: every card's stamp
                    date and provenance render here in the card, and the poststruct
                    card's warn rows state themselves exactly as the audit graded
                    them (dash-class is demoted to warn by the repo config because
                    this site's copy writes dashes by design). Each card's page
                    (docs + packs README) states what its feed reads; nothing on
                    this page calls a network.
                </p>
            </div>
        </section>
    )
}
