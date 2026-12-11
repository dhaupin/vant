#!/usr/bin/env node
/**
 * SSRF wall on every redirect hop (lib/network.js, vant#662)
 *
 * The issue asks for a PROOF, not a comment: every hop a 3xx names must be
 * re-checked against the domain allowlist and the DNS/IP wall, exactly like the
 * URL the caller named.
 *
 * Measured on the pre-fix tree: the wall DID re-run for an ordinary hop (the
 * redirect branch recurses through `fetch`), but the recursion spread
 * `skipDomainCheck` into the hop. That option is the caller's trust decision
 * about ONE url. A 302 from that url to a second loopback origin was fetched
 * with no domain check and no DNS guard, and its body came back to the caller.
 *
 *   H1  a hop does not inherit the caller's skipDomainCheck: the hop is refused
 *       by the domain allowlist (FINDING: resolved the far body pre-fix)
 *   H1b the same hop with no allowlist configured is refused by the DNS/IP
 *       wall, so the address check runs per hop too (FINDING)
 *   H2  a hop to a cloud metadata address is refused by the domain wall
 *       (CONTROL: holds on both trees)
 *   H3  an allowlisted -> allowlisted hop still resolves (CONTROL: the fix must
 *       not over-tighten a real redirect)
 *   H4  the caller's own skipDomainCheck still admits the url it named
 *       (CONTROL: the fix is scoped to the hop, not to the first request)
 *   H5  a redirect loop is still bounded by MAX_REDIRECTS (CONTROL)
 *
 * Run: node tests/ssrf-redirect-hops.test.js
 * (two real local HTTP servers on port 0 - never a pid-derived port. The test
 * never dials outside the loopback it owns.)
 */

const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const network = require(path.join(ROOT, 'lib', 'network'));

const MARKER = 'far-side-body-that-must-not-arrive';

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}: ${err === undefined ? 'assertion failed' : err}`); }
}

async function rejects(fn) {
    try { return { resolved: await fn() }; }
    catch (e) { return { error: e }; }
}

// system:true keeps the per-call canNetwork gate out of the subject (the wall,
// not the sandbox posture, is what this suite grades).
const BASE = { system: true, cache: false, circuit: false, timeout: 5000 };

function listen(server) {
    return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

(async () => {
    console.log('\n🛡️  SSRF WALL ON EVERY REDIRECT HOP (lib/network.js)\n');

    // The far-side server listens on `::` with dual-stack, so a `localhost`
    // hop reaches it whether the resolver answers ::1 or 127.0.0.1.
    const far = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(MARKER);
    });
    await new Promise((resolve) => far.listen({ port: 0, host: '::' }, resolve));
    const farPort = far.address().port;

    // The near peer: the url the caller names and trusts.
    const near = http.createServer((req, res) => {
        const url = req.url.split('?')[0];
        if (url === '/direct') {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('named-url-body');
            return;
        }
        if (url === '/to-localhost') {
            res.writeHead(302, { Location: 'http://localhost:' + farPort + '/marker' });
            res.end();
            return;
        }
        if (url === '/to-metadata') {
            res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
            res.end();
            return;
        }
        if (url === '/to-same-host') {
            res.writeHead(302, { Location: 'http://127.0.0.1:' + farPort + '/marker' });
            res.end();
            return;
        }
        if (url === '/self') {
            res.writeHead(302, { Location: '/self' });
            res.end();
            return;
        }
        res.writeHead(404);
        res.end();
    });
    await listen(near);
    const nearPort = near.address().port;
    const base = 'http://127.0.0.1:' + nearPort;

    const saved = network.getAllowedDomains();

    try {
        // -------------------------------------------------------------- H1 ---
        // FINDING: the caller trusts ONE url (skipDomainCheck). Its 302 names a
        // different loopback origin. Pre-fix the option travelled into the hop
        // and the far body came back.
        network.setAllowedDomains(['127.0.0.1']);
        const h1 = await rejects(() => network.fetch(base + '/to-localhost', { ...BASE, skipDomainCheck: true }));
        const e1 = h1.error || {};
        report('H1 a hop does not inherit the caller\'s skipDomainCheck (domain wall re-runs)',
            !h1.resolved && e1.code === 'NETWORK_BLOCKED' && e1.reason === 'domain',
            h1.resolved !== undefined
                ? 'RESOLVED ' + JSON.stringify(String(h1.resolved).slice(0, 40))
                : JSON.stringify({ code: e1.code, reason: e1.reason, msg: String(e1.message).slice(0, 90) }));

        // ------------------------------------------------------------- H1b ---
        // FINDING: with no allowlist configured, the hop still has to pass the
        // DNS/IP wall. Pre-fix skipDomainCheck skipped that too.
        network.setAllowedDomains([]);
        const h1b = await rejects(() => network.fetch(base + '/to-localhost', { ...BASE, skipDomainCheck: true }));
        const e1b = h1b.error || {};
        report('H1b a hop re-runs the DNS/IP wall (localhost resolving to loopback is refused)',
            !h1b.resolved && e1b.code === 'NETWORK_BLOCKED'
                && (e1b.reason === 'dns-rebinding' || e1b.reason === 'domain'),
            h1b.resolved !== undefined
                ? 'RESOLVED ' + JSON.stringify(String(h1b.resolved).slice(0, 40))
                : JSON.stringify({ code: e1b.code, reason: e1b.reason, msg: String(e1b.message).slice(0, 90) }));

        // -------------------------------------------------------------- H2 ---
        // CONTROL: a hop to the cloud metadata address. The wall already ran
        // here before the fix; the pin keeps it from regressing.
        network.setAllowedDomains(['127.0.0.1']);
        const h2 = await rejects(() => network.fetch(base + '/to-metadata', BASE));
        const e2 = h2.error || {};
        report('H2 a hop to 169.254.169.254 is refused by the domain wall',
            !h2.resolved && e2.code === 'NETWORK_BLOCKED' && e2.reason === 'domain',
            h2.resolved !== undefined
                ? 'RESOLVED ' + JSON.stringify(String(h2.resolved).slice(0, 40))
                : JSON.stringify({ code: e2.code, reason: e2.reason }));

        // -------------------------------------------------------------- H3 ---
        // CONTROL: an allowlisted origin redirecting to an allowlisted origin is
        // a real flow and still resolves. The fix must not break it.
        const h3 = await rejects(() => network.fetch(base + '/to-same-host', BASE));
        report('H3 an allowlisted -> allowlisted hop still resolves',
            !h3.error && h3.resolved === MARKER,
            h3.error ? JSON.stringify({ code: h3.error.code, reason: h3.error.reason }) : 'body ' + String(h3.resolved).slice(0, 40));

        // -------------------------------------------------------------- H4 ---
        // CONTROL: the caller's own skipDomainCheck still admits the named url.
        network.setAllowedDomains([]);
        const h4 = await rejects(() => network.fetch(base + '/direct', { ...BASE, skipDomainCheck: true }));
        report('H4 the caller\'s skipDomainCheck still admits the url it named',
            !h4.error && h4.resolved === 'named-url-body',
            h4.error ? JSON.stringify({ code: h4.error.code, reason: h4.error.reason }) : 'body ' + String(h4.resolved).slice(0, 40));

        // -------------------------------------------------------------- H5 ---
        // CONTROL: the hop bound is unchanged.
        network.setAllowedDomains(['127.0.0.1']);
        const h5 = await rejects(() => network.fetch(base + '/self', BASE));
        const e5 = h5.error || {};
        report('H5 a redirect loop is still bounded (NETWORK_TOO_MANY_REDIRECTS)',
            !h5.resolved && e5.code === 'NETWORK_TOO_MANY_REDIRECTS'
                && e5.details && Number(e5.details.hops) > 10,
            h5.resolved !== undefined ? 'RESOLVED' : JSON.stringify({ code: e5.code, hops: e5.details && e5.details.hops }));
    } finally {
        network.setAllowedDomains(saved);
        await new Promise((r) => near.close(r));
        await new Promise((r) => far.close(r));
    }

    console.log(`\n  passed: ${results.passed}  failed: ${results.failed}\n`);
    process.exit(results.failed === 0 ? 0 : 1);
})().catch((e) => {
    console.error('SUITE CRASH:', e && e.stack || e);
    process.exit(1);
});
