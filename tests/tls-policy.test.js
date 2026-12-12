#!/usr/bin/env node
/**
 * TLS policy pins (vant#663).
 *
 * The issue asked for three things: verification must never be disabled, a
 * custom-CA path for enterprise deployments, and a documented proxy story.
 *
 * MEASURED ON THE PRE-FIX TREE (`10b3824e`), before a line was changed:
 *
 *   grep -rn 'rejectUnauthorized|NODE_TLS_REJECT_UNAUTHORIZED|strictSSL' lib bin
 *   -> ZERO hits. The "some code paths may set rejectUnauthorized: false under
 *      an env flag" half of the issue was false: nothing in this tree could
 *      turn verification off, and nothing read a CA bundle either.
 *
 *   A self-signed peer was refused by Node (correctly), but the refusal reached
 *   the caller as the RAW Node error `DEPTH_ZERO_SELF_SIGNED_CERT` with no code
 *   this tree owns - indistinguishable from a reset socket to a caller that
 *   branches on `code`, and impossible to gate on. VANT_CA_BUNDLE was ignored
 *   completely, so an operator whose peer is signed by a private CA had exactly
 *   one visible way to "make it work": the env var this issue says must never
 *   be needed.
 *
 * The work is therefore the three things that were missing - the CA path, the
 * typed refusal, and a structural gate - not a removal of a switch that never
 * existed.
 *
 * PINS
 *   T1 GATE      no verification-off switch anywhere in lib/ or bin/ (passes on
 *                both trees: it is the gate for the NEXT one, and the allow-list
 *                is empty - say so rather than claiming a flip).
 *   T2 SHAPE     the T1 scanner catches a planted `rejectUnauthorized: false`,
 *                so T1 cannot pass because the scan is blind.
 *   T3 FINDING   a self-signed peer refuses with typed NETWORK_TLS_REFUSED
 *                reason 'verify'. PRE-FIX: the raw DEPTH_ZERO_SELF_SIGNED_CERT.
 *   T4 FINDING   VANT_CA_BUNDLE makes that same peer succeed. PRE-FIX: ignored.
 *   T5 FINDING   an unusable bundle refuses typed reason 'ca-bundle' BEFORE the
 *                socket: the peer sees 0 connections. PRE-FIX: no read at all.
 *   T6 FINDING   a bundle holding a private key (not a certificate) refuses
 *                typed and names the file, never the file's contents.
 *   T7 CONTROL   plain http on an allowlisted peer still works while a bundle is
 *                set: the CA path must not reach the http agent.
 *   T8 SHAPE     `tlsPolicy()` reports verify:true and the anchor count.
 *
 * Run: node tests/tls-policy.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const http = require('http');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0, skipped: 0 };

function check(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then((verdict) => {
            if (verdict === 'skip') {
                results.skipped++;
                console.log('  ○ SKIP: ' + name);
            } else {
                results.passed++;
                console.log('  ✓ ' + name);
            }
        })
        .catch((e) => {
            results.failed++;
            console.log('  ✗ ' + name + ': ' + (e && e.message ? e.message : e));
        });
}

function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

// A promise that cannot hang the suite: every live pin goes through this.
function withDeadline(p, ms, what) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(what + ' did not settle within ' + ms + 'ms')), ms);
        if (typeof t.unref === 'function') t.unref();
        p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
    });
}

// ==================== T1/T2: the structural gate ====================

/**
 * The patterns a verification-off change has to spell. Every one of them is a
 * way to widen trust, so the gate names the SHAPE, not one spelling.
 */
const FORBIDDEN = [
    { id: 'rejectUnauthorized: false', re: /rejectUnauthorized\s*:\s*(?:false|0|!1)\b/ },
    { id: 'NODE_TLS_REJECT_UNAUTHORIZED', re: /NODE_TLS_REJECT_UNAUTHORIZED/ },
    { id: 'strictSSL', re: /\bstrictSSL\b/ },
    { id: 'a checkServerIdentity override', re: /checkServerIdentity\s*:\s*[A-Za-z_$]/ },
    { id: 'a pinned secureProtocol', re: /secureProtocol\s*:/ },
    { id: 'a weak ciphers list', re: /ciphers\s*:\s*['"][^'"]*(?:NULL|RC4|3DES|\bDES\b|EXPORT)/i },
    { id: 'a tls.connect with no verification', re: /tls\.connect\([\s\S]{0,200}?rejectUnauthorized/ }
];

// The allow-list is EMPTY on purpose. A legitimate need for any of these must
// come here with its reason and the test that justifies it, so the next reader
// sees the exception instead of a silent one.
const ALLOW = new Set();

function walk(dir, out = []) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(p, out);
        else if (ent.name.endsWith('.js')) out.push(p);
    }
    return out;
}

/**
 * The gate grades CODE, not prose.
 *
 * The first draft scanned raw text and failed on this very module's comments,
 * which name the shapes they forbid - a gate that cannot document itself is a
 * gate the next author works around. Comments are stripped with a tiny scanner
 * that tracks quotes and escapes (so `https://` inside a string does not open a
 * comment, and a regex literal's `\/` does not end one). T2 proves the stripper
 * does not blind the scan: planted CODE is still caught, a comment-only mention
 * is not.
 */
function stripComments(src) {
    let out = '';
    let quote = null;
    for (let i = 0; i < src.length; i++) {
        const c = src[i];
        const next = src[i + 1];
        if (quote) {
            if (c === '\\') { out += src.slice(i, i + 2); i++; continue; }
            if (c === quote) quote = null;
            out += c;
            continue;
        }
        if (c === '/' && next === '/') {
            while (i < src.length && src[i] !== '\n') i++;
            out += '\n';
            continue;
        }
        if (c === '/' && next === '*') {
            i += 2;
            while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
            i++;
            continue;
        }
        if (c === '"' || c === "'" || c === '`') { quote = c; out += c; continue; }
        out += c;
    }
    return out;
}

function scanText(text) {
    const code = stripComments(text);
    const hits = [];
    for (const rule of FORBIDDEN) {
        if (rule.re.test(code)) hits.push(rule.id);
    }
    return hits;
}

function scanTree(files) {
    const hits = [];
    for (const file of files) {
        const rel = path.relative(ROOT, file);
        if (ALLOW.has(rel)) continue;
        for (const id of scanText(fs.readFileSync(file, 'utf8'))) hits.push(rel + ': ' + id);
    }
    return hits;
}

// ==================== live peers ====================

let ORIGIN = null; // { dir, key, cert, caPath, keyPath }

function hasOpenssl() {
    try {
        execFileSync('openssl', ['version'], { timeout: 10000, stdio: 'ignore' });
        return true;
    } catch (e) {
        return false;
    }
}

/** A self-signed cert for 127.0.0.1, with the SAN the IP needs. */
function mintCert(dir) {
    const keyPath = path.join(dir, 'key.pem');
    const certPath = path.join(dir, 'cert.pem');
    execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
        '-subj', '/CN=127.0.0.1',
        '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
        '-keyout', keyPath, '-out', certPath
    ], { timeout: 60000, stdio: ['ignore', 'ignore', 'pipe'] });
    return {
        keyPath,
        certPath,
        key: fs.readFileSync(keyPath),
        cert: fs.readFileSync(certPath)
    };
}

/** An https peer that counts TCP connections, so a pre-dial refusal is provable. */
function startTlsPeer(body) {
    const state = { connections: 0, requests: 0 };
    return new Promise((resolve) => {
        const srv = https.createServer({ key: ORIGIN.key, cert: ORIGIN.cert }, (req, res) => {
            state.requests++;
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end(body);
        });
        srv.on('connection', () => { state.connections++; });
        srv.listen(0, '127.0.0.1', () => {
            const port = srv.address().port;
            resolve({ srv, state, url: 'https://127.0.0.1:' + port + '/probe' });
        });
    });
}

function startPlainPeer(body) {
    const state = { requests: 0 };
    return new Promise((resolve) => {
        const srv = http.createServer((req, res) => {
            state.requests++;
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end(body);
        });
        srv.listen(0, '127.0.0.1', () => {
            resolve({ srv, state, url: 'http://127.0.0.1:' + srv.address().port + '/probe' });
        });
    });
}

function close(srv) {
    return new Promise((resolve) => { try { srv.close(() => resolve()); } catch (e) { resolve(); } });
}

async function main() {
    console.log('\n🔐  TLS POLICY (vant#663)\n');

    // The peer is loopback, which the SSRF wall blocks by design. An explicit
    // allowlist is the operator's own trust decision - the same one the mesh and
    // relay fixtures make.
    const network = require('../lib/network');
    network.setAllowedDomains(['127.0.0.1']);
    const fetch = network.fetch;
    // `system: true` is the transport's documented seam for a SYSTEM-initiated
    // request (the per-call capability gate is a separate concern with its own
    // pins: tests/audit-round29-netgate.test.js). These pins grade TLS, so they
    // must not be refused by `canNetwork` before the handshake.
    const FETCH = { circuit: false, timeout: 8000, system: true };

    // ---------- T1 / T2: structural ----------
    await check('T1 no verification-off switch in lib/ or bin/ (GATE - passes on both trees)', () => {
        const files = walk(path.join(ROOT, 'lib')).concat(walk(path.join(ROOT, 'bin')));
        const hits = scanTree(files);
        assert(files.length > 100, 'the scan found only ' + files.length + ' files - it did not walk the tree');
        assert(hits.length === 0, 'verification can be disabled:\n    ' + hits.join('\n    '));
        return true;
    });

    await check('T2 the T1 scanner catches planted CODE and not a comment (SHAPE - T1 is not blind)', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tls-scan-'));
        const planted = path.join(dir, 'planted.js');
        fs.writeFileSync(planted, "const opts = { rejectUnauthorized: false };\ntls.connect(opts);\n");
        const code = scanTree([planted]);
        // A comment that names the shape must NOT fail the gate, or the gate
        // forbids its own documentation.
        fs.writeFileSync(planted, "// never set rejectUnauthorized: false here\nconst url = 'https://example.test/x';\n");
        const prose = scanTree([planted]);
        fs.rmSync(dir, { recursive: true, force: true });
        assert(code.length === 1, 'the scanner missed a planted switch: ' + JSON.stringify(code));
        assert(prose.length === 0, 'the scanner flagged a comment: ' + JSON.stringify(prose));
        return true;
    });

    if (!hasOpenssl()) {
        console.log('  ! openssl is not installed: T3-T8 SKIPPED (the live pins need a self-signed peer)');
        results.skipped += 6;
        return;
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tls-pins-'));
    ORIGIN = mintCert(dir);
    const servers = [];
    try {
        // ---------- T3: refused by default ----------
        await check('T3 a self-signed peer refuses with typed NETWORK_TLS_REFUSED (FINDING)', async () => {
            const peer = await startTlsPeer('should-not-arrive');
            servers.push(peer.srv);
            delete process.env.VANT_CA_BUNDLE;
            let err = null;
            try {
                await withDeadline(fetch(peer.url, FETCH), 15000, 'the refusal');
            } catch (e) {
                err = e;
            }
            await close(peer.srv);
            servers.pop();
            assert(err, 'the fetch to a self-signed peer RESOLVED - verification is off');
            assert(err.code === 'NETWORK_TLS_REFUSED',
                'refusal is not typed: code=' + JSON.stringify(err.code) + ' message=' + err.message);
            assert(err.reason === 'verify', 'wrong reason: ' + JSON.stringify(err.reason));
            assert(/VANT_CA_BUNDLE/.test(err.message), 'the refusal does not name the remedy: ' + err.message);
            assert(peer.state.requests === 0, 'the peer answered a request it should never have seen');
            return true;
        });

        // ---------- T4: the CA bundle makes it work ----------
        await check('T4 VANT_CA_BUNDLE makes the same peer succeed (FINDING)', async () => {
            const peer = await startTlsPeer('verified-ok');
            servers.push(peer.srv);
            process.env.VANT_CA_BUNDLE = ORIGIN.certPath;
            let body = null;
            let err = null;
            try {
                body = await withDeadline(fetch(peer.url, FETCH), 15000, 'the fetch');
            } catch (e) {
                err = e;
            }
            await close(peer.srv);
            servers.pop();
            delete process.env.VANT_CA_BUNDLE;
            assert(!err, 'the CA bundle did not make the peer trusted: ' + (err && err.code) + ' ' + (err && err.message));
            assert(body === 'verified-ok', 'unexpected body: ' + JSON.stringify(body));
            assert(peer.state.requests === 1, 'the peer saw ' + peer.state.requests + ' requests');
            return true;
        });

        // ---------- T5: an unusable bundle refuses before the socket ----------
        await check('T5 a missing bundle refuses typed before the socket (FINDING)', async () => {
            const peer = await startTlsPeer('should-not-arrive');
            servers.push(peer.srv);
            process.env.VANT_CA_BUNDLE = path.join(dir, 'no-such-bundle.pem');
            let err = null;
            try {
                await withDeadline(fetch(peer.url, FETCH), 15000, 'the refusal');
            } catch (e) {
                err = e;
            }
            await close(peer.srv);
            servers.pop();
            delete process.env.VANT_CA_BUNDLE;
            assert(err, 'the fetch resolved with an unusable bundle');
            assert(err.code === 'NETWORK_TLS_REFUSED',
                'refusal is not typed: code=' + JSON.stringify(err.code));
            assert(err.reason === 'ca-bundle', 'wrong reason: ' + JSON.stringify(err.reason));
            assert(/file not found/.test(err.message), 'the refusal does not name the problem: ' + err.message);
            assert(peer.state.connections === 0,
                'the peer accepted ' + peer.state.connections + ' TCP connection(s) for a request this install could not verify');
            return true;
        });

        // ---------- T6: a key pasted into the bundle ----------
        await check('T6 a key file is refused, not used as anchors (FINDING)', async () => {
            const bundle = path.join(dir, 'wrong-bundle.pem');
            fs.writeFileSync(bundle, fs.readFileSync(ORIGIN.keyPath, 'utf8'));
            const peer = await startTlsPeer('should-not-arrive');
            servers.push(peer.srv);
            process.env.VANT_CA_BUNDLE = bundle;
            let err = null;
            try {
                await withDeadline(fetch(peer.url, FETCH), 15000, 'the refusal');
            } catch (e) {
                err = e;
            }
            await close(peer.srv);
            servers.pop();
            delete process.env.VANT_CA_BUNDLE;
            assert(err && err.code === 'NETWORK_TLS_REFUSED', 'not a typed refusal: ' + (err && err.code));
            assert(err.reason === 'ca-bundle', 'wrong reason: ' + JSON.stringify(err.reason));
            assert(/CERTIFICATE/.test(err.message), 'the refusal does not name what a bundle holds: ' + err.message);
            // The PEM HEADER name ("PRIVATE KEY") is the diagnosis and is not
            // secret; the BODY is. Naming the block type is the point - the
            // pin is that no key material is echoed.
            assert(/PRIVATE KEY/.test(err.message),
                'the refusal does not say which kind of block it found: ' + err.message);
            const keyBody = fs.readFileSync(ORIGIN.keyPath, 'utf8')
                .split('\n').find((l) => l.length > 40 && !l.startsWith('-----'));
            assert(keyBody && !err.message.includes(keyBody.trim().slice(0, 32)),
                'the refusal echoed key material: ' + err.message);
            return true;
        });

        // ---------- T7: control - the CA path does not reach http ----------
        await check('T7 plain http still works while a bundle is set (CONTROL)', async () => {
            const peer = await startPlainPeer('plain-ok');
            servers.push(peer.srv);
            process.env.VANT_CA_BUNDLE = ORIGIN.certPath;
            let body = null;
            let err = null;
            try {
                body = await withDeadline(fetch(peer.url, FETCH), 15000, 'the fetch');
            } catch (e) {
                err = e;
            }
            await close(peer.srv);
            servers.pop();
            delete process.env.VANT_CA_BUNDLE;
            assert(!err, 'a plain http fetch broke while a bundle was set: ' + (err && err.code) + ' ' + (err && err.message));
            assert(body === 'plain-ok', 'unexpected body: ' + JSON.stringify(body));
            return true;
        });

        // ---------- T8: the policy as data ----------
        await check('T8 tlsPolicy() reports verification on and the anchor count (SHAPE)', async () => {
            delete process.env.VANT_CA_BUNDLE;
            const bare = network.tlsPolicy();
            assert(bare.verify === true && bare.rejectUnauthorized === true,
                'verification is not reported on: ' + JSON.stringify(bare));
            assert(bare.caBundle === null, 'a bundle is reported with none set: ' + JSON.stringify(bare.caBundle));
            process.env.VANT_CA_BUNDLE = ORIGIN.certPath;
            const withCa = network.tlsPolicy();
            delete process.env.VANT_CA_BUNDLE;
            assert(withCa.caBundle === ORIGIN.certPath, 'the bundle is not reported: ' + JSON.stringify(withCa.caBundle));
            assert(withCa.anchors === 1, 'expected 1 anchor, got ' + withCa.anchors);
            assert(withCa.problem === null, 'a readable bundle reports a problem: ' + withCa.problem);
            return true;
        });
    } finally {
        for (const srv of servers) await close(srv);
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

main()
    .catch((e) => {
        results.failed++;
        console.log('  ✗ suite crashed: ' + (e && e.stack ? e.stack : e));
    })
    .then(() => {
        console.log('\n--- RESULTS ---');
        console.log(`  Passed:  ${results.passed}`);
        console.log(`  Failed:  ${results.failed}`);
        console.log(`  Skipped: ${results.skipped}`);
        console.log(`  Total:   ${results.passed + results.failed + results.skipped}\n`);
        process.exit(results.failed > 0 ? 1 : 0);
    });
