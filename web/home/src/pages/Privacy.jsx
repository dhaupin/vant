/**
 * src/pages/Privacy.jsx (vant-home)
 * =================================
 * The privacy posture, summarized from docs/security/privacy.md + LEGAL.md.
 * The short thesis: your brain is your repo; this site collects no visitor
 * data. It does run a small set of public Pages Functions for the status
 * monitor and the ailment checker API, so the copy names those exactly.
 */

import React from 'react'

export default function Privacy() {
    return (
        <section className="legal">
            <div className="container">
                <div className="sec-head"><span className="sec-idx">01</span><h1>Privacy</h1></div>
                <p className="sub">The canonical policy lives in the repository: <a href="https://github.com/dhaupin/vant/blob/main/docs/security/privacy.md">docs/security/privacy.md</a> and <a href="https://github.com/dhaupin/vant/blob/main/LEGAL.md">LEGAL.md</a>. This page is the human-readable summary.</p>

                <h2>Your brain is your repo</h2>
                <p>Vant never puts your memory in someone else's database. Memory is markdown files under models/ in a repository, private if you make the repo private. Only you and the agents you authorize can access it. There is no external service holding a copy.</p>

                <h2>What Vant sends over the network</h2>
                <ul>
                    <li>Your Git host (GitHub, GitLab, Bitbucket, Gitea, or self-hosted) when you sync</li>
                    <li>A GitHub token, only if you provide one (revocable at any time)</li>
                    <li>Hosted embeddings, only if you configure an embed provider with your own API key. The default hash provider needs nothing and sends nothing</li>
                </ul>

                <h2>What this website collects and stores</h2>
                <p>This site has no accounts, no cookies, no tracking, and no analytics. It is built from static pages plus a few Cloudflare Pages Functions:</p>
                <ul>
                    <li><strong>Status monitor:</strong> its edge function probes the public URLs listed on the Status page and stores endpoint names, URLs, check results, uptime rollups, and maintenance alerts in the site's D1 database. It stores no visitor or browser data.</li>
                    <li><strong>Ailment checker:</strong> the checker page matches pasted text in your browser. The separate edge API (<code>/api/ailments/check</code>) runs the same matcher in memory and stores nothing.</li>
                    <li><strong>Contact form and showcase link:</strong> they build a GitHub issue link in your browser. Nothing is posted to this site. GitHub's own privacy terms apply when you submit there.</li>
                </ul>

                <h2>Data control</h2>
                <ul>
                    <li>Stop using Vant and the memory survives as files, readable with cat</li>
                    <li>Private repo = private brain, full stop</li>
                    <li>Revoke the GitHub token to cut Vant's network access</li>
                </ul>

                <a className="backtop" href="https://github.com/dhaupin/vant/blob/main/docs/security/privacy.md">Full privacy policy →</a>
            </div>
        </section>
    )
}
