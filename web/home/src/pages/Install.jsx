/**
 * src/pages/Install.jsx (vant-home)
 * =================================
 * The install route: every command on this page is the canon from
 * docs/getting-started/install.md and the repo's own CI:
 *   - npm is THE install: the package is vant-os, and it puts the `vant`
 *     command on PATH. The bare `vant` npm package is an unrelated Vue UI
 *     library; the fiction gates refuse `npm install -g vant` without -os.
 *   - Docker: dhaupin/vant is built and pushed by .github/workflows/
 *     docker.yml on main pushes (latest) and v* release tags (X.Y.Z).
 *   - Source: clone + npm ci + npm link for development and pinned checkouts.
 * The page summarizes; the docs guide is the deep end and is linked.
 */

import React from 'react'
import Term from '../components/Term.jsx'

export default function Install() {
    return (
        <section>
            <div className="container">
                <div className="sec-head"><span className="sec-idx">01</span><h1>Install</h1></div>
                <p className="sub">Three install paths. The full guide with troubleshooting lives in the docs; the commands here follow the same paths.</p>

                <div className="dual-cta" style={{ maxWidth: 'none' }}>
                    <div className="cta-card">
                        <h2>npm: the five-minute path</h2>
                        <p>Install the package <code>vant-os</code>. It puts the <code>vant</code> command on your PATH. Node.js 20.19 or newer (below 27).</p>
                        <Term copyLabel="Copy npm install commands">
                            <span className="prompt">$ </span>npm install -g vant-os{'\n'}
                            <span className="prompt">$ </span><span className="cmd">vant</span> init{'\n'}
                            <span className="prompt">$ </span><span className="cmd">vant</span> start{'\n'}
                            <span className="prompt">$ </span><span className="cmd">vant</span> onboard
                        </Term>
                        <p className="contact-note" style={{ margin: '12px 0 0' }}>
                            To update later, run <code>npm install -g vant-os@latest</code>. For development, clone the repo, run <code>npm ci</code>, and run <code>npm link</code>.
                        </p>
                    </div>
                    <div className="cta-card">
                        <h2>Docker: production</h2>
                        <p>The image is built and pushed by the repo's own pipeline: <strong>dhaupin/vant</strong> on Docker Hub, with the <code>0.8.6</code> release tag and the <code>latest</code> pointer.</p>
                        <Term copyLabel="Copy docker quick start">
                            <span className="prompt">$ </span>docker pull dhaupin/vant:0.8.6{'\n'}
                            <span className="prompt">$ </span>docker run -d --name vant <span className="cmt">\</span>{'\n'}
                            {'  '}-p 127.0.0.1:3456:3456 <span className="cmt">\</span>{'\n'}
                            {'  '}-p 127.0.0.1:3457:3457 <span className="cmt">\</span>{'\n'}
                            {'  '}-e GITHUB_TOKEN=your_token <span className="cmt">\</span>{'\n'}
                            {'  '}-v vant-models:/app/models <span className="cmt">\</span>{'\n'}
                            {'  '}dhaupin/vant:0.8.6
                        </Term>
                        <p className="contact-note" style={{ margin: '12px 0 0' }}>
                            The image default command runs <code>node bin/vant.js all</code> (MCP on 3457 and REST on 3456). The ports above publish on host loopback only. The named volume <code>vant-models</code> keeps the brain and matches the non-root image user; a host bind mount works only when that user can write to the host directory. For sync, mount <code>config.ini</code> with <code>GITHUB_REPO=owner/repo</code> at <code>/app/config.ini</code>. Compose file in the docs.
                        </p>
                    </div>
                </div>

                <section style={{ paddingTop: 34 }}>
                    <div className="sec-head"><span className="sec-idx">02</span><h2>Requirements</h2></div>
                    <div className="grid-3">
                        <div className="card">
                            <h3>Node.js 20.19+</h3>
                            <p><code>node --version</code> should say v20.19.x or higher (below v27). Need it? Use nodejs.org, or nvm with <code>nvm install 22</code>.</p>
                            <a href="https://docs.creadev.org/vant/getting-started/install" className="learn-more">Full requirements →</a>
                        </div>
                        <div className="card">
                            <h3>Git host (optional, for sync)</h3>
                            <p>GitHub works with the <code>vant sync</code> CLI; the sync library also supports GitLab, Bitbucket, Gitea, and self-hosted providers. Without one, Vant runs fully on local files; sync just adds pull and PR review to the loop.</p>
                            <a href="https://docs.creadev.org/vant/operations/sync" className="learn-more">Sync setup →</a>
                        </div>
                        <div className="card">
                            <h3>The right npm package</h3>
                            <p>Vant is on npm as <code>vant-os</code>. The package named <code>vant</code> is an unrelated Vue UI library, so do not install that one. The Docker Hub image is <code>dhaupin/vant</code>.</p>
                            <a href="https://www.npmjs.com/package/vant-os" className="learn-more">npm package →</a>
                        </div>
                    </div>
                </section>

                <section style={{ paddingTop: 34 }}>
                    <div className="sec-head"><span className="sec-idx">03</span><h2>The five-minute setup</h2></div>
                    <p className="sub">Install from npm, pull the container, or clone for development. Then <code>vant init</code>, <code>vant start</code>, and <code>vant onboard</code> set up and open the brain. The docs below go deeper on every step.</p>
                    <div className="grid-3">
                        <div className="card">
                            <h3>The five-minute walkthrough</h3>
                            <p>The docs quick start is the timed version of this page: install, configure, and start in about five minutes.</p>
                            <a href="https://docs.creadev.org/vant/getting-started/quick-start" className="learn-more">Quick start guide →</a>
                        </div>
                        <div className="card">
                            <h3>The deeper install</h3>
                            <p>Requirements matrix, Docker compose, REST headless, relay surfaces, and troubleshooting for every session-shape the first five minutes can hand you.</p>
                            <a href="https://docs.creadev.org/vant/getting-started/install" className="learn-more">Full install guide →</a>
                        </div>
                        <div className="card">
                            <h3>For your agent</h3>
                            <p>The same walk written for the agent that will run it: read the brain on wake, write before close, one machine to a crew.</p>
                            <a href="https://docs.creadev.org/vant/getting-started/agent-onboarding" className="learn-more">Agent onboarding →</a>
                        </div>
                    </div>
                </section>
            </div>
        </section>
    )
}
