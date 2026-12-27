#!/usr/bin/env node
/**
 * Audit (lib network/security surface) — verified correctness pins.
 *
 * Every pin here FAILS against the pre-fix code and PASSES after the fix.
 * Each block names the lib file and the defect it pins.
 *
 * Run: node tests/audit-lib-net.test.js
 */

'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };
const _asyncTests = [];

function _verdict(r) {
    if (r === true || (r && r.success)) return { ok: true };
    return { ok: false, why: (r && r.error) || (r && r.why) || 'assertion failed' };
}
function asyncTest(name, fn) { _asyncTests.push({ name, fn }); }
async function _runAsync() {
    for (const { name, fn } of _asyncTests) {
        let v;
        try { v = _verdict(await fn()); } catch (e) { v = { ok: false, why: e.message }; }
        if (v.ok) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${v.why}`); }
    }
}

console.log('\n🔒 AUDIT: LIB NETWORK / SECURITY SURFACE\n');

// ==== lib/server.js =====================================================

/** A fake request (EventEmitter with url/method) + a recording res. */
function fakePair(o) {
    const EventEmitter = require('events');
    const req = new EventEmitter();
    req.url = o.url;
    req.method = o.method || 'GET';
    req.headers = o.headers || {};
    req.socket = { remoteAddress: '127.0.0.1' };
    req.setTimeout = function () { /* the pins never run the clock */ };
    const res = {
        headers: {}, status: null, body: '',
        setHeader(k, v) { this.headers[k] = v; },
        writeHead(s, h) { this.status = s; Object.assign(this.headers, h || {}); },
        end(d) { this.body = String(d); }
    };
    return { req, res };
}
async function drive(server, pair, body) {
    const p = server._handleRequest(pair.req, pair.res);
    if (body !== undefined) pair.req.emit('data', Buffer.from(body));
    pair.req.emit('end');
    await p;
    // the 'end' handler is async — wait for it to write the answer
    for (let i = 0; i < 200 && pair.res.status === null; i++) await new Promise((r) => setTimeout(r, 10));
    return pair.res;
}

asyncTest('server: POST /call on a Server with registered routes never dies on an unbound `sandbox` (was 500 ReferenceError)', async () => {
    const { Server } = require(path.join(ROOT, 'lib', 'server'));
    const s = new Server({ port: 0, requestTimeout: 60000 });
    s.route('/ping', (req, res) => res.json({ pong: true }), 'get');
    // an unknown tool keeps the pin hermetic: the fallback dispatcher
    // answers a typed error instead of running anything
    const r = await drive(s, fakePair({ url: '/call', method: 'POST' }), '{"tool":"__no_such_tool__","args":{}}');
    if (/sandbox is not defined|is not a function/.test(r.body)) return { error: 'dispatcher crashed: ' + r.status + ' ' + r.body.slice(0, 160) };
    // (round 12) An unknown tool is a typed 404 NOT_FOUND now; the fallback
    // dispatcher used to answer it with a 200 `{error:'Unknown tool'}`. Either
    // shape is an ANSWER — the defect this pins is a 500 (or no response at
    // all) out of a reference error.
    const answered = r.status === 200 || (r.status === 404 && /NOT_FOUND/.test(r.body));
    if (!answered) return { error: 'expected an answer (200, or 404 NOT_FOUND), got ' + r.status + ' ' + r.body.slice(0, 160) };
    // and the registered route still answers
    const g = await drive(s, fakePair({ url: '/ping', method: 'GET' }));
    return { success: g.status === 200 && g.body === '{"pong":true}', error: 'route answer ' + g.status + ' ' + g.body };
});

asyncTest('server: POST /call honors an exhausted escrow budget (canSpend\'s {allowed:false} object was truthy -> never refused)', async () => {
    const { Server } = require(path.join(ROOT, 'lib', 'server'));
    const { Escrow } = require(path.join(ROOT, 'lib', 'escrow'));
    const s = new Server({ port: 0, requestTimeout: 60000 });
    s._escrow = new Escrow({ defaultBudget: 0, persistBudgets: false }); // the operator's freeze posture
    const r = await drive(s, fakePair({ url: '/call', method: 'POST' }), '{"tool":"__no_such_tool__","args":{}}');
    if (r.status !== 429) return { error: 'expected 429 on a zero budget, got ' + r.status + ' ' + r.body.slice(0, 120) };
    // a funded budget still admits the write
    const ok = new Server({ port: 0, requestTimeout: 60000 });
    ok._escrow = new Escrow({ defaultBudget: 1000, persistBudgets: false });
    // (round 12) "admitted" now means the request reached dispatch: an unknown
    // tool is a 404 NOT_FOUND there, where it used to be a 200 from the
    // fallback dispatcher. What this half grades is the budget, not the tool.
    const r2 = await drive(ok, fakePair({ url: '/call', method: 'POST' }), '{"tool":"__no_such_tool__","args":{}}');
    const admitted = r2.status === 200 || (r2.status === 404 && /NOT_FOUND/.test(r2.body));
    return { success: admitted, error: 'funded budget answered ' + r2.status };
});

asyncTest('server: listen() on a busy port rejects and tells the Server\'s error subscribers (was an uncaught EADDRINUSE)', async () => {
    const http = require('http');
    const { Server } = require(path.join(ROOT, 'lib', 'server'));
    const blocker = http.createServer(() => {});
    await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
    const busy = blocker.address().port;
    const uncaught = [];
    const onUncaught = (e) => { uncaught.push(e && e.code); };
    process.on('uncaughtException', onUncaught);
    try {
        const s = new Server({ port: busy, host: '127.0.0.1' });
        const heard = [];
        s.on('error', (e) => heard.push(e && e.code));
        let timer;
        const outcome = await Promise.race([
            s.listen().then(() => 'listened', (e) => 'rejected ' + (e && e.code)),
            new Promise((r) => { timer = setTimeout(() => r('never settled'), 3000); })
        ]);
        clearTimeout(timer);
        return {
            success: outcome === 'rejected EADDRINUSE' && heard[0] === 'EADDRINUSE' && uncaught.length === 0 && s.getStatus().running === false,
            error: JSON.stringify({ outcome, heard, uncaught, running: s.getStatus().running })
        };
    } finally {
        process.removeListener('uncaughtException', onUncaught);
        await new Promise((r) => blocker.close(r));
    }
});

asyncTest('server: an explicit port 0 binds an ephemeral port (was silently the configured 3456)', async () => {
    const { Server } = require(path.join(ROOT, 'lib', 'server'));
    const s = new Server({ port: 0, host: '127.0.0.1' });
    let heardPort = null;
    s.on('listening', (addr) => { heardPort = addr.port; });
    try {
        await s.listen();
        const bound = s.address().port;
        return { success: bound !== 0 && bound !== 3456 && heardPort === bound, error: 'bound ' + bound + ', listening event port ' + heardPort };
    } finally {
        await s.stop();
    }
});

asyncTest('server: routed handlers receive req.query (GET /market/listings filters were always dropped)', async () => {
    const { Server } = require(path.join(ROOT, 'lib', 'server'));
    const s = new Server({ port: 0, requestTimeout: 60000 });
    s.route('/echo', (req, res) => res.json({ query: req.query === undefined ? 'UNDEFINED' : req.query }), 'get');
    const r = await drive(s, fakePair({ url: '/echo?type=skill&query=rust', method: 'GET' }));
    const r2 = await drive(s, fakePair({ url: '/echo', method: 'GET' }));
    return {
        success: r.body === '{"query":{"type":"skill","query":"rust"}}' && r2.body === '{"query":{}}',
        error: r.body + ' / ' + r2.body
    };
});

asyncTest('server: Server.Static constructs and contains paths (was ReferenceError: path is not defined)', async () => {
    const fs = require('fs');
    const os = require('os');
    const { Server } = require(path.join(ROOT, 'lib', 'server'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-static-'));
    try {
        fs.writeFileSync(path.join(root, 'index.html'), '<p>hi</p>');
        const st = new Server.Static({ root });
        const hit = await st.serve({}, 'index.html');
        const escape = await st.serve({}, '../../etc/passwd');
        if (!hit || String(hit.body) !== '<p>hi</p>' || hit.type !== 'text/html') return { error: 'in-root file not served: ' + JSON.stringify(hit) };
        return { success: escape === null, error: 'traversal escaped the root' };
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

asyncTest('server/mcp: a request body split mid-character decodes intact at both doors (was U+FFFD in the tool input)', async () => {
    const http = require('http');
    const body = Buffer.from(JSON.stringify({ tool: 'probe_世界', args: {} }), 'utf8');
    const cut = body.indexOf(Buffer.from('世', 'utf8')) + 1; // inside the 3-byte char
    // (vant#686) the door body is a catalogue sentence now, so it must NOT
    // echo the input. The decode is proved where it went: the server-side
    // detail, keyed by the same correlation id. A door that truncated the
    // body would lose the character there instead.
    const bus = require(path.join(ROOT, 'lib', 'event'));
    const seenErrors = [];
    const onErr = (e) => { if (e) seenErrors.push(e); };
    bus.on('server:error', onErr);
    const restore = () => {
        if (typeof bus.removeListener === 'function') bus.removeListener('server:error', onErr);
    };
    try {
        // REST door (lib/server.js), driven in-process with two raw chunks
        const { Server } = require(path.join(ROOT, 'lib', 'server'));
        const s = new Server({ port: 0, requestTimeout: 60000 });
        const pair = fakePair({ url: '/call', method: 'POST' });
        const p = s._handleRequest(pair.req, pair.res);
        pair.req.emit('data', body.subarray(0, cut));
        pair.req.emit('data', body.subarray(cut));
        pair.req.emit('end');
        await p;
        for (let i = 0; i < 200 && pair.res.status === null; i++) await new Promise((r) => setTimeout(r, 10));
        if (pair.res.body.includes('�')) return { error: 'REST door emitted U+FFFD: ' + pair.res.body.slice(0, 160) };
        let restBody = null;
        try { restBody = JSON.parse(pair.res.body); } catch (e) { /* checked below */ }
        if (!restBody || !restBody.correlationId) return { error: 'REST door body has no correlation id: ' + pair.res.body.slice(0, 160) };
        const restRaw = seenErrors.filter((e) => e.correlationId === restBody.correlationId)
            .map((e) => String(e.error || '')).join('\n');
        if (!restRaw.includes('probe_世界')) {
            return { error: 'REST server-side detail lost the split body: body=' + pair.res.body.slice(0, 160)
                + ' details=' + JSON.stringify(seenErrors.map((e) => e.error)).slice(0, 200) };
        }
        // MCP door (lib/mcp.js), over a real socket with the body in two writes
        const mcp = require(path.join(ROOT, 'lib', 'mcp'));
        const { port, server } = await mcp.start({ port: 0, bind: '127.0.0.1' });
        try {
            const answer = await new Promise((resolve, reject) => {
                const req = http.request({ host: '127.0.0.1', port, path: '/mcp/exec', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } }, (res) => {
                    let d = ''; res.setEncoding('utf8'); res.on('data', (c) => { d += c; }); res.on('end', () => resolve(d));
                });
                req.on('error', reject);
                req.write(body.subarray(0, cut));
                setTimeout(() => req.end(body.subarray(cut)), 30);
            });
            // an unknown tool is a normal result here, and it echoes the name:
            // that is the MCP leg's proof that the split body decoded.
            if (!answer.includes('probe_世界') || answer.includes('�')) {
                return { error: 'MCP door saw: ' + answer.slice(0, 160) };
            }
            return { success: true };
        } finally {
            await new Promise((r) => server.close(r));
        }
    } finally {
        restore();
    }
});

// ==== lib/network.js ====================================================

/**
 * Run `fn(base)` against a throwaway loopback HTTP server. The SSRF wall
 * admits 127.0.0.1 only through the operator allowlist, which is restored
 * afterwards; `system: true` on the fetches skips the sandbox net gate.
 */
async function withLoopbackServer(handler, fn) {
    const http = require('http');
    const network = require(path.join(ROOT, 'lib', 'network'));
    const srv = http.createServer(handler);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const prev = network.getAllowedDomains();
    network.setAllowedDomains(['127.0.0.1', 'localhost']);
    try {
        return await fn('http://127.0.0.1:' + srv.address().port, network, srv);
    } finally {
        network.setAllowedDomains(prev);
        await new Promise((r) => srv.close(r));
    }
}

asyncTest('network: fetch decodes a multi-byte UTF-8 char split across chunks (was U+FFFD garbage)', async () => {
    const text = 'héllo 世界';
    return withLoopbackServer((req, res) => {
        const buf = Buffer.from(text, 'utf8');
        const cut = buf.indexOf(Buffer.from('世', 'utf8')) + 1; // mid-character
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.write(buf.subarray(0, cut));
        setTimeout(() => res.end(buf.subarray(cut)), 30);
    }, async (base, network) => {
        const got = await network.fetch(base + '/split', { system: true, cache: false, circuit: false });
        return { success: got === text, error: 'got ' + JSON.stringify(got) };
    });
});

asyncTest('network: a relative redirect Location resolves against the request URL (was "domain not allowed - /next")', async () => {
    return withLoopbackServer((req, res) => {
        if (req.url === '/start') { res.writeHead(302, { Location: '/next' }); res.end('moved'); return; }
        if (req.url === '/next') { res.writeHead(200); res.end('arrived'); return; }
        res.writeHead(404); res.end();
    }, async (base, network) => {
        const got = await network.fetch(base + '/start', { system: true, cache: false, circuit: false });
        return { success: got === 'arrived', error: 'got ' + JSON.stringify(got) };
    });
});

asyncTest('network: a redirect loop fails after a bounded number of hops (was unbounded recursion, never settled)', async () => {
    let hops = 0;
    return withLoopbackServer((req, res) => {
        hops++;
        res.writeHead(302, { Location: 'http://127.0.0.1:' + req.socket.localPort + req.url });
        res.end();
    }, async (base, network) => {
        let timer;
        const outcome = await Promise.race([
            network.fetch(base + '/loop', { system: true, cache: false, circuit: false })
                .then(() => 'resolved', (e) => 'rejected: ' + e.message),
            new Promise((r) => { timer = setTimeout(() => r('still following after 5s'), 5000); })
        ]);
        clearTimeout(timer);
        return { success: /too many redirects/.test(outcome) && hops <= 11, error: outcome + ' (hops ' + hops + ')' };
    });
});

asyncTest('network: a caller-supplied options._redirects cannot lift the redirect bound (vant_network_fetch passes options through)', async () => {
    let hops = 0;
    return withLoopbackServer((req, res) => {
        hops++;
        res.writeHead(302, { Location: 'http://127.0.0.1:' + req.socket.localPort + req.url });
        res.end();
    }, async (base, network) => {
        let timer;
        const outcome = await Promise.race([
            network.fetch(base + '/loop', { system: true, cache: false, circuit: false, _redirects: -100 })
                .then(() => 'resolved', (e) => 'rejected: ' + e.message),
            new Promise((r) => { timer = setTimeout(() => r('still following after 5s'), 5000); })
        ]);
        clearTimeout(timer);
        return { success: /too many redirects/.test(outcome) && hops <= 11, error: outcome + ' (hops ' + hops + ')' };
    });
});

asyncTest('network: a cross-origin redirect drops Authorization/Cookie (was forwarded to the redirect target)', async () => {
    const http = require('http');
    let seen = null;
    const other = http.createServer((req, res) => { seen = { auth: req.headers.authorization, cookie: req.headers.cookie, keep: req.headers['x-keep'] }; res.end('other'); });
    await new Promise((r) => other.listen(0, '127.0.0.1', r));
    let sameOrigin = null;
    try {
        return await withLoopbackServer((req, res) => {
            if (req.url === '/cross') { res.writeHead(302, { Location: 'http://localhost:' + other.address().port + '/x' }); res.end(); return; }
            if (req.url === '/same') { res.writeHead(302, { Location: '/landed' }); res.end(); return; }
            if (req.url === '/landed') { sameOrigin = req.headers.authorization; res.end('landed'); return; }
            res.writeHead(404); res.end();
        }, async (base, network) => {
            const headers = { Authorization: 'Bearer SECRET', Cookie: 'sid=1', 'X-Keep': 'yes' };
            const body = await network.fetch(base + '/cross', { system: true, cache: false, circuit: false, headers });
            await network.fetch(base + '/same', { system: true, cache: false, circuit: false, headers });
            if (body !== 'other' || !seen) return { error: 'redirect not followed: ' + JSON.stringify(body) };
            if (seen.auth || seen.cookie) return { error: 'credentials leaked cross-origin: ' + JSON.stringify(seen) };
            if (seen.keep !== 'yes') return { error: 'non-credential header dropped: ' + JSON.stringify(seen) };
            return { success: sameOrigin === 'Bearer SECRET', error: 'same-origin hop lost Authorization: ' + sameOrigin };
        });
    } finally {
        await new Promise((r) => other.close(r));
    }
});

asyncTest('network: the SSRF wall vets the address the socket dials (a name DNS-resolved public but getaddrinfo-local reached loopback)', async () => {
    const http = require('http');
    const dns = require('dns');
    const network = require(path.join(ROOT, 'lib', 'network'));
    let hit = false;
    const srv = http.createServer((req, res) => { hit = true; res.end('INTERNAL'); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    // The DNS servers say "public" (or know nothing, as for /etc/hosts
    // names); getaddrinfo - what the socket uses - says 127.0.0.1.
    const r4 = dns.resolve4, r6 = dns.resolve6;
    dns.resolve4 = (h, cb) => cb(null, ['93.184.216.34']);
    dns.resolve6 = (h, cb) => cb(Object.assign(new Error('ENODATA'), { code: 'ENODATA' }));
    const prev = network.getAllowedDomains();
    network.setAllowedDomains([]);
    try {
        const outcome = await network.fetch('http://localhost:' + srv.address().port + '/', { system: true, cache: false, circuit: false })
            .then((b) => 'resolved: ' + b, (e) => 'rejected: ' + e.message);
        // 'localhost' resolves to 127.0.0.1 on some hosts and ::1 on others
        // (GitHub runners pick ::1): the invariant is "refused as internal",
        // not which loopback literal getaddrinfo answered with.
        return { success: !hit && /internal IP \[?(?:127\.0\.0\.1|::1)\]?/.test(outcome), error: outcome };
    } finally {
        dns.resolve4 = r4; dns.resolve6 = r6;
        network.setAllowedDomains(prev);
        await new Promise((r) => srv.close(r));
    }
});

asyncTest('network: measureLatency measures the network on every sample, not the response cache (was ~0ms)', async () => {
    // Fresh process: the probe has to grant canNetwork on the default
    // sandbox (measureLatency is a user-space fetch), and that grant must
    // not leak into this suite's other pins.
    const cp = require('child_process');
    const body = `
        const http = require('http');
        const network = require(${JSON.stringify(path.join(ROOT, 'lib', 'network'))});
        require(${JSON.stringify(path.join(ROOT, 'lib', 'sandbox'))}).setCapabilities({ canNetwork: true });
        let hits = 0;
        const srv = http.createServer((req, res) => { hits++; setTimeout(() => res.end('ok'), 120); });
        srv.listen(0, '127.0.0.1', async () => {
            network.setAllowedDomains(['127.0.0.1']);
            const ms = await network.measureLatency('http://127.0.0.1:' + srv.address().port + '/', 3);
            console.log(JSON.stringify({ ms, hits }));
            srv.close(); process.exit(0);
        });`;
    const r = cp.spawnSync(process.execPath, ['-e', body], { cwd: ROOT, encoding: 'utf8', timeout: 30000, env: { ...process.env, VANT_GATE_QUIET: '1' } });
    const lines = String(r.stdout || '').trim().split('\n');
    let out;
    try { out = JSON.parse(lines[lines.length - 1]); } catch (e) { return { error: 'child: ' + (r.stdout || '') + (r.stderr || '').slice(0, 300) }; }
    return { success: out.hits === 3 && out.ms >= 100 && out.ms < 10000, error: JSON.stringify(out) };
});

// ==== lib/remote.js =====================================================

/** Run `body` in a fresh node process; returns {ms, stdout, stderr, status}. */
function _timedChild(body) {
    const cp = require('child_process');
    const t0 = Date.now();
    const r = cp.spawnSync(process.execPath, ['-e', body], { cwd: ROOT, encoding: 'utf8', timeout: 30000, env: { ...process.env, VANT_GATE_QUIET: '1' } });
    return { ms: Date.now() - t0, stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), status: r.status };
}

asyncTest('remote: GitProvider._requestJson clears its race timer (process lingered the full timeout after every request)', async () => {
    const body = `
        const http = require('http');
        const network = require(${JSON.stringify(path.join(ROOT, 'lib', 'network'))});
        const { GitProvider } = require(${JSON.stringify(path.join(ROOT, 'lib', 'remote'))});
        const srv = http.createServer((req, res) => { res.setHeader('Connection', 'close'); res.end('{"ok":true}'); });
        srv.listen(0, '127.0.0.1', async () => {
            network.setAllowedDomains(['127.0.0.1']);
            const out = await new GitProvider({})._requestJson('http://127.0.0.1:' + srv.address().port + '/', { timeoutMs: 9000 });
            console.log('RESULT ' + JSON.stringify(out));
            srv.close();
        });`;
    const r = _timedChild(body);
    if (!/RESULT \{"ok":true\}/.test(r.stdout)) return { error: 'request failed: ' + r.stdout.slice(-200) + r.stderr.slice(0, 200) };
    return { success: r.ms < 6000, error: 'process exited only after ' + r.ms + 'ms (the 9000ms race timer held the loop)' };
});

asyncTest('network/qos: withTimeout clears its deadline timer once the race settles (process lingered the full ms)', async () => {
    for (const mod of ['network', 'qos']) {
        const body = `
            const m = require(${JSON.stringify(path.join(ROOT, 'lib', mod))});
            m.withTimeout(Promise.resolve('fast'), 9000).then((v) => console.log('RESULT ' + v));`;
        const r = _timedChild(body);
        if (!/RESULT fast/.test(r.stdout)) return { error: mod + ': ' + r.stdout.slice(-200) + r.stderr.slice(0, 200) };
        if (r.ms >= 6000) return { error: mod + '.withTimeout: process exited only after ' + r.ms + 'ms' };
    }
    // the deadline still fires for a promise that never settles
    const network = require(path.join(ROOT, 'lib', 'network'));
    const qos = require(path.join(ROOT, 'lib', 'qos'));
    const late = await Promise.all([network, qos].map((m) => m.withTimeout(new Promise(() => {}), 20).then(() => 'resolved', (e) => e.message)));
    return { success: /Timeout/.test(late[0]) && /Timeout/.test(late[1]), error: JSON.stringify(late) };
});

// ==== lib/webhooks.js + lib/encrypt.js ==================================

asyncTest('webhooks/encrypt: a re-spelled signature cannot replay a captured envelope (case flip / trailing nibble)', async () => {
    const crypto = require('crypto');
    const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));
    const secret = 'replay-secret-0123456789';
    const body = JSON.stringify({ event: 'probe.ping', ts: Date.now() });
    const sig = crypto.createHmac('sha256', secret).update(body).digest('hex');
    // the verifier accepts exactly one spelling width: a trailing odd nibble
    // decoded to the same bytes and verified
    if (!Encrypt.hmacVerify(body, secret, sig)) return { error: 'valid signature refused' };
    if (Encrypt.hmacVerify(body, secret, sig + '0')) return { error: 'sig + "0" verified (odd-nibble truncation)' };
    // the dedupe key is the canonical signature, not the raw header spelling
    const prevLedger = process.env.VANT_WEBHOOK_REPLAY_LEDGER;
    process.env.VANT_WEBHOOK_REPLAY_LEDGER = path.join(require('os').tmpdir(), 'vant-libnet-replay-' + process.pid + '.json');
    try {
        const webhooks = require(path.join(ROOT, 'lib', 'webhooks'));
        const route = 'libnet-replay-' + process.pid;
        const parsed = JSON.parse(body);
        const first = webhooks._replayCheck(route, parsed, sig);
        const upper = webhooks._replayCheck(route, parsed, sig.toUpperCase());
        if (!first.ok) return { error: 'first delivery refused: ' + JSON.stringify(first) };
        return { success: upper.ok === false && upper.code === 409, error: 'upper-cased replay accepted: ' + JSON.stringify(upper) };
    } finally {
        if (prevLedger === undefined) delete process.env.VANT_WEBHOOK_REPLAY_LEDGER; else process.env.VANT_WEBHOOK_REPLAY_LEDGER = prevLedger;
        try { require('fs').rmSync(path.join(require('os').tmpdir(), 'vant-libnet-replay-' + process.pid + '.json'), { force: true }); } catch (_e) { /* best effort */ }
    }
});

asyncTest('webhooks: a route whose name starts with "info" receives its signed POSTs (was swallowed by the info endpoint, 404)', async () => {
    const fs = require('fs');
    const os = require('os');
    const brainName = 'libnet-wh-' + process.pid;
    const ledger = path.join(os.tmpdir(), 'vant-libnet-whinfo-' + process.pid + '.json');
    const body = `
        const crypto = require('crypto');
        const webhooks = require(${JSON.stringify(path.join(ROOT, 'lib', 'webhooks'))});
        const secret = 'info-secret-0123456789';
        webhooks.register({ name: 'informer', source: 'informer', eventKeyExpr: 'event', secret });
        webhooks.register({ name: 'plain', source: 'plain', eventKeyExpr: 'event', secret });
        const server = webhooks.startServer(0);
        server.on('listening', async () => {
            const port = server.address().port;
            const out = {};
            for (const route of ['informer', 'plain']) {
                const b = JSON.stringify({ event: 'probe.ping', ts: Date.now(), route });
                const sig = crypto.createHmac('sha256', secret).update(b).digest('hex');
                const r = await fetch('http://127.0.0.1:' + port + '/' + route, { method: 'POST', headers: { 'X-Signature-256': sig }, body: b });
                out[route] = r.status;
            }
            out.info = (await fetch('http://127.0.0.1:' + port + '/info/plain')).status;
            console.log('RESULT ' + JSON.stringify(out));
            server.close(); process.exit(0);
        });`;
    const cp = require('child_process');
    const r = cp.spawnSync(process.execPath, ['-e', body], {
        cwd: ROOT, encoding: 'utf8', timeout: 30000,
        env: { ...process.env, VANT_GATE_QUIET: '1', VANT_BRAIN: brainName, VANT_WEBHOOK_REPLAY_LEDGER: ledger }
    });
    try { fs.rmSync(path.join(ROOT, 'models', 'private', brainName), { recursive: true, force: true }); } catch (_e) { /* best effort */ }
    try { fs.rmSync(ledger, { force: true }); } catch (_e) { /* best effort */ }
    const m = /RESULT (\{.*\})/.exec(String(r.stdout || ''));
    if (!m) return { error: 'child: ' + String(r.stdout || '').slice(-200) + String(r.stderr || '').slice(0, 200) };
    const out = JSON.parse(m[1]);
    return { success: out.informer === 200 && out.plain === 200 && out.info === 200, error: JSON.stringify(out) };
});

// ==== lib/mcp.js (the HTTP door) ========================================

/** Open `n` SSE taps on the MCP door; resolves with each answer's status. */
async function _openTaps(port, n, conns) {
    const http = require('http');
    const statuses = [];
    for (let i = 0; i < n; i++) {
        await new Promise((resolve) => {
            const r = http.get({ host: '127.0.0.1', port, path: '/mcp/events?beat=15000', agent: false }, (res) => {
                statuses.push(res.statusCode);
                res.on('error', () => {});
                res.once('data', () => resolve());
                if (res.statusCode !== 200) res.resume();
            });
            r.on('error', (e) => { statuses.push('error ' + e.code); resolve(); });
            conns.push(r);
        });
    }
    return statuses;
}

asyncTest('mcp: the 33rd event tap answers 429 cleanly (was ERR_HTTP_HEADERS_SENT unhandled rejection after a 200)', async () => {
    const mcp = require(path.join(ROOT, 'lib', 'mcp'));
    const rejections = [];
    const onRej = (e) => { rejections.push((e && (e.code || e.message)) || String(e)); };
    process.on('unhandledRejection', onRej);
    const { port, server } = await mcp.start({ port: 0, bind: '127.0.0.1' });
    const conns = [];
    try {
        const statuses = await _openTaps(port, 34, conns);
        await new Promise((r) => setTimeout(r, 100));
        const tail = statuses.slice(32);
        if (rejections.length) return { error: 'unhandled rejection(s): ' + rejections.join(',') };
        return { success: statuses.slice(0, 32).every((s) => s === 200) && tail.every((s) => s === 429), error: 'statuses ' + statuses.join(',') };
    } finally {
        process.removeListener('unhandledRejection', onRej);
        conns.forEach((c) => c.destroy());
        await new Promise((r) => setTimeout(r, 100));
        await new Promise((r) => server.close(r));
    }
});

asyncTest('mcp: a tap that hits its cool-off is closed and releases its slot + bus listener (was leaked forever)', async () => {
    const http = require('http');
    const mcp = require(path.join(ROOT, 'lib', 'mcp'));
    const ev = require(path.join(ROOT, 'lib', 'event'));
    const taps = () => (ev.defaultEvent._handlers.get('*') || []).length;
    const { port, server } = await mcp.start({ port: 0, bind: '127.0.0.1' });
    const base = taps();
    let ended = false;
    const conn = http.get({ host: '127.0.0.1', port, path: '/mcp/events?beat=500', agent: false }, (res) => {
        res.on('data', () => {});
        res.on('end', () => { ended = true; });
        res.on('error', () => {});
    });
    conn.on('error', () => {});
    try {
        await new Promise((r) => setTimeout(r, 200));
        if (taps() - base !== 1) return { error: 'tap never subscribed' };
        // the per-connection cool-off: 5000 dashboard-family events
        for (let i = 0; i < 5005; i++) ev.emit('era:libnet-probe', { id: 'x' + i });
        for (let i = 0; i < 40 && !ended; i++) await new Promise((r) => setTimeout(r, 50));
        conn.destroy();
        await new Promise((r) => setTimeout(r, 200));
        return { success: ended && taps() - base === 0, error: 'stream ended: ' + ended + ', leaked bus listeners: ' + (taps() - base) };
    } finally {
        conn.destroy();
        await new Promise((r) => server.close(r));
    }
});

asyncTest('mcp: VANT_MCP_REQUIRE_KEY=1 (the documented spelling) arms the /mcp/exec key gate (was silently open)', async () => {
    const prev = { req: process.env.VANT_MCP_REQUIRE_KEY, key: process.env.VANT_AUTH_KEY };
    process.env.VANT_MCP_REQUIRE_KEY = '1';
    process.env.VANT_AUTH_KEY = 'libnet-door-key-0123456789';
    const mcp = require(path.join(ROOT, 'lib', 'mcp'));
    const { port, server } = await mcp.start({ port: 0, bind: '127.0.0.1' });
    const post = async (headers) => {
        const r = await fetch('http://127.0.0.1:' + port + '/mcp/exec', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify({ tool: '__libnet_no_such_tool__', args: {} }) // hermetic: the gate decides, nothing runs
        });
        return r.status;
    };
    try {
        const anon = await post({});
        const keyed = await post({ 'x-api-key': 'libnet-door-key-0123456789' });
        return { success: anon === 401 && keyed === 200, error: 'anonymous ' + anon + ', keyed ' + keyed };
    } finally {
        if (prev.req === undefined) delete process.env.VANT_MCP_REQUIRE_KEY; else process.env.VANT_MCP_REQUIRE_KEY = prev.req;
        if (prev.key === undefined) delete process.env.VANT_AUTH_KEY; else process.env.VANT_AUTH_KEY = prev.key;
        await new Promise((r) => server.close(r));
    }
});

// ==== lib/vaf.js ========================================================

asyncTest('vaf: checkRateLimit admits exactly MAX_REQUESTS_PER_MINUTE (was limit + 1) and counts this request in remaining', async () => {
    const vaf = require(path.join(ROOT, 'lib', 'vaf'));
    const limit = vaf.getStatus().config.maxRequestsPerMinute;
    const ip = '198.51.100.' + (process.pid % 250); // TEST-NET-2, unique per run
    let admitted = 0;
    let first = null;
    for (let i = 0; i < limit + 10; i++) {
        const r = vaf.checkRateLimit(ip, 'libnet');
        if (i === 0) first = r;
        if (r.allowed) admitted++;
    }
    return { success: admitted === limit && first.remaining === limit - 1, error: 'limit ' + limit + ', admitted ' + admitted + ', first remaining ' + first.remaining };
});

// ==== lib/habitat.js ====================================================

asyncTest('habitat: context() stops resolving a signed token once it expires (the cache outlived exp)', async () => {
    const prev = process.env.VANT_TOKEN_SECRET;
    const secret = 'libnet-habitat-secret-0123456789abcdef';
    process.env.VANT_TOKEN_SECRET = secret;
    try {
        const Habitat = require(path.join(ROOT, 'lib', 'habitat'));
        const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));
        const h = new Habitat({ persistence: false });
        const token = Encrypt.signToken({ userId: 'libnet-alice', roles: ['admin'] }, secret, 1000);
        const fresh = await h.context(token);
        if (fresh.userId !== 'libnet-alice') return { error: 'fresh token did not resolve: ' + JSON.stringify(fresh) };
        await new Promise((r) => setTimeout(r, 1200));
        const stale = await h.context(token);
        return { success: stale.userId === 'anonymous' && stale.roles.length === 0, error: 'expired token still resolves: ' + JSON.stringify(stale) };
    } finally {
        if (prev === undefined) delete process.env.VANT_TOKEN_SECRET; else process.env.VANT_TOKEN_SECRET = prev;
    }
});

asyncTest('habitat: RLS policy lookup ignores inherited names (anonymous could WRITE "constructor"/"toString"/...)', async () => {
    const Habitat = require(path.join(ROOT, 'lib', 'habitat'));
    const h = new Habitat({ persistence: false });
    const anon = { userId: 'libnet-anon', workspace: 'default', roles: [] };
    if (h.canSync(anon, 'notes', 'write') !== false) return { error: 'baseline: default policy should refuse anonymous writes' };
    const leaked = ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']
        .filter((r) => h.canSync(anon, r, 'write') !== false || h.containerAdmits(anon, r) !== true);
    if (leaked.length) return { error: 'inherited names bypass the default policy: ' + leaked.join(',') };
    const viaCan = await h.can(anon, 'toString', 'write');
    return { success: viaCan === false, error: 'async can() still allows toString write' };
});

// ==== lib/sandbox.js ====================================================

/** Run `body` in a fresh process on a throwaway brain (escrow spends persist
 *  there), then remove that brain; returns the last `RESULT <json>` line. */
let _scratchSeq = 0;
function _scratchChild(body) {
    const cp = require('child_process');
    const fs = require('fs');
    const brainName = 'libnet-sb-' + process.pid + '-' + (++_scratchSeq);
    const r = cp.spawnSync(process.execPath, ['-e', body], {
        cwd: ROOT, encoding: 'utf8', timeout: 30000,
        env: { ...process.env, VANT_GATE_QUIET: '1', VANT_BRAIN: brainName }
    });
    try { fs.rmSync(path.join(ROOT, 'models', 'private', brainName), { recursive: true, force: true }); } catch (_e) { /* best effort */ }
    const m = /RESULT (\{.*\})/.exec(String(r.stdout || ''));
    if (!m) throw new Error('child: ' + String(r.stdout || '').slice(-200) + String(r.stderr || '').slice(0, 300));
    return JSON.parse(m[1]);
}

asyncTest('sandbox: execute() enforces the read quota (the async limiter verdict was read as a truthy Promise)', async () => {
    const out = _scratchChild(`
        const { Sandbox } = require(${JSON.stringify(path.join(ROOT, 'lib', 'sandbox'))});
        (async () => {
            const sb = new Sandbox({ agentId: 'libnet-quota', capabilities: { canRead: true }, readQuota: 2 });
            let ok = 0; const refused = [];
            for (let i = 0; i < 5; i++) {
                try { await sb.execute(async () => 1, { type: 'read' }); ok++; } catch (e) { refused.push(e.message); }
            }
            console.log('RESULT ' + JSON.stringify({ ok, refused }));
        })();`);
    return { success: out.ok === 2 && out.refused.length === 3 && out.refused.every((m) => /quota_limit/.test(m)), error: JSON.stringify(out) };
});

asyncTest('sandbox: execute() enforces maxConcurrent (the slot was released before the op ran) and keeps op errors intact', async () => {
    const out = _scratchChild(`
        const { Sandbox } = require(${JSON.stringify(path.join(ROOT, 'lib', 'sandbox'))});
        (async () => {
            const sb = new Sandbox({ agentId: 'libnet-conc', capabilities: { canRead: true }, readQuota: 100, maxConcurrent: 1 });
            let inside = null;
            const slow = () => new Promise((r) => setTimeout(() => { inside = sb._activeOps; r('done'); }, 120));
            const settled = await Promise.allSettled([1, 2, 3].map(() => sb.execute(slow, { type: 'read' })));
            const admitted = settled.filter((s) => s.status === 'fulfilled').length;
            const refused = settled.filter((s) => s.status === 'rejected').map((s) => s.reason.message);
            let opError = null;
            try { await sb.execute(async () => { throw new Error('libnet-boom'); }, { type: 'read' }); } catch (e) { opError = e.message; }
            console.log('RESULT ' + JSON.stringify({ admitted, refused, inside, after: sb._activeOps, opError }));
        })();`);
    return {
        success: out.admitted === 1 && out.refused.length === 2 && out.refused.every((m) => /concurrency_limit/.test(m))
            && out.inside === 1 && out.after === 0 && out.opError === 'libnet-boom',
        error: JSON.stringify(out)
    };
});

// ==== lib/connectors/s3.js ==============================================

/** Run `fn(seen)` with global fetch replaced by a path-style S3 stand-in:
 *  the bucket root answers `listXml`, any other path is an object 404. */
async function withS3Fetch(listXml, fn) {
    const prev = globalThis.fetch;
    const seen = [];
    globalThis.fetch = async (url, init) => {
        seen.push((init && init.method) + ' ' + url);
        const u = new URL(url);
        if (u.pathname === '/vant' || u.pathname === '/vant/') return new Response(listXml, { status: 200 });
        return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    };
    try { return await fn(seen); } finally { globalThis.fetch = prev; }
}

asyncTest('s3: list() lists the bucket root (was GET <bucket>/x - a GetObject on key "x", always [])', async () => {
    const s3 = require(path.join(ROOT, 'lib', 'connectors', 's3'));
    const xml = '<ListBucketResult><Contents><Key>brains/a.md</Key><Size>3</Size><ETag>"e"</ETag></Contents></ListBucketResult>';
    return withS3Fetch(xml, async (seen) => {
        const c = s3.createClient({ provider: 'minio', endpoint: 'http://127.0.0.1:9000', bucket: 'vant', accessKeyId: 'AK', secretAccessKey: 'SK' });
        const items = await c.list();
        const url = new URL(seen[0].split(' ')[1]);
        if (url.pathname !== '/vant/') return { error: 'list addressed ' + url.pathname + ' (not the bucket root)' };
        return { success: items.length === 1 && items[0].key === 'brains/a.md', error: 'listing ' + JSON.stringify(items) };
    });
});

asyncTest('s3: _parseListXml keeps the FIRST object of a real ListObjectsV2 body (the top-level <Prefix> swallowed it)', async () => {
    const s3 = require(path.join(ROOT, 'lib', 'connectors', 's3'));
    // AWS element order: Name, Prefix, KeyCount, ..., Contents (ETag before Size)
    const xml = '<?xml version="1.0" encoding="UTF-8"?>' +
        '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
        '<Name>vant</Name><Prefix>brains/</Prefix><KeyCount>2</KeyCount><MaxKeys>1000</MaxKeys>' +
        '<Delimiter>/</Delimiter><IsTruncated>false</IsTruncated>' +
        '<Contents><Key>brains/identity.md</Key><LastModified>2026-01-01T00:00:00.000Z</LastModified>' +
        '<ETag>&quot;e1&quot;</ETag><Size>12</Size><StorageClass>STANDARD</StorageClass></Contents>' +
        '<Contents><Key>brains/notes.md</Key><LastModified>2026-01-01T00:00:00.000Z</LastModified>' +
        '<ETag>&quot;e2&quot;</ETag><Size>7</Size><StorageClass>STANDARD</StorageClass></Contents>' +
        '<CommonPrefixes><Prefix>brains/sub/</Prefix></CommonPrefixes>' +
        '</ListBucketResult>';
    const items = s3._parseListXml(xml, 'brains/');
    const keys = items.map((i) => i.key);
    const first = items.find((i) => i.key === 'brains/identity.md');
    const sub = items.find((i) => i.key === 'brains/sub/');
    return {
        success: keys.length === 3 && first && first.size === 12 && sub && sub.size === undefined && !keys.includes('brains/'),
        error: JSON.stringify(items)
    };
});

// ==== lib/connectors/{github,gitea,gitlab}.js ===========================

asyncTest('connectors: an SCP-style SSH origin (git@host:owner/repo.git) detects owner/repo (owner was "host:owner")', async () => {
    const cp = require('child_process');
    const saved = { GITHUB_REPO: process.env.GITHUB_REPO, GITEA_REPO: process.env.GITEA_REPO, GITLAB_REPO: process.env.GITLAB_REPO };
    delete process.env.GITHUB_REPO; delete process.env.GITEA_REPO; delete process.env.GITLAB_REPO;
    const orig = cp.execSync;
    const detect = (remote, build) => {
        cp.execSync = (cmd, opts) => (/remote get-url origin/.test(String(cmd)) ? remote + '\n' : orig(cmd, opts));
        try { return build(); } finally { cp.execSync = orig; }
    };
    try {
        const { GitHubProvider } = require(path.join(ROOT, 'lib', 'connectors', 'github'));
        const { GiteaProvider } = require(path.join(ROOT, 'lib', 'connectors', 'gitea'));
        const { GitLabProvider } = require(path.join(ROOT, 'lib', 'connectors', 'gitlab'));
        const gh = detect('git@github.com:acme/widgets.git', () => new GitHubProvider({}));
        const gt = detect('git@gitea.example.com:acme/widgets.git', () => new GiteaProvider({}));
        const gl = detect('git@gitlab.com:acme/widgets.git', () => new GitLabProvider({}));
        const got = { github: [gh.owner, gh.repoName], gitea: gt.repo, gitlab: gl.repo };
        return {
            success: gh.owner === 'acme' && gh.repoName === 'widgets' && gt.repo === 'acme/widgets' && gl.repo === 'acme/widgets',
            error: JSON.stringify(got)
        };
    } finally {
        cp.execSync = orig;
        for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
});

asyncTest('connectors: subprocess output keeps multi-byte UTF-8 intact across pipe chunks (was U+FFFD at 64 KiB boundaries)', async () => {
    const fs = require('fs');
    const os = require('os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-libnet-conn-'));
    try {
        // BaseConnector.execute (python/ruby/php/go/julia/rust eval path) —
        // driven through a node-backed subclass so the pin needs no extra runtime
        const { BaseConnector } = require(path.join(ROOT, 'lib', 'connectors', 'base'));
        class NodeArgv extends BaseConnector { getCmd() { return process.execPath; } getArgs(code) { return ['-e', code]; } }
        const viaBase = await new NodeArgv().execute("process.stdout.write('\\u4e16'.repeat(100000))", { timeout: 20000 });
        // NodeConnector.run (script-file path; same pattern in every connector's run())
        const script = path.join(dir, 'emit.js');
        fs.writeFileSync(script, "process.stdout.write('\\u4e16'.repeat(100000))");
        const viaRun = await require(path.join(ROOT, 'lib', 'connectors', 'node')).run(script);
        const bad = (s) => (String(s).match(/�/g) || []).length;
        return {
            success: viaBase.stdout.length === 100000 && bad(viaBase.stdout) === 0 && viaRun.stdout.length === 100000 && bad(viaRun.stdout) === 0,
            error: JSON.stringify({ base: [viaBase.stdout.length, bad(viaBase.stdout)], run: [viaRun.stdout.length, bad(viaRun.stdout)] })
        };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// ==== lib/security/gates.js =============================================

asyncTest('security/gates: an ALLOWED decision raises trust (it applied the negative penalty, same as a block)', async () => {
    const fs = require('fs');
    const os = require('os');
    const cp = require('child_process');
    // Hermetic root: gates persist .agent_tmp/ in cwd, trust persists under
    // the repo-root anchor - both land in a throwaway dir.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-libnet-gates-'));
    try {
        const body = `
            const { SecurityGates } = require(${JSON.stringify(path.join(ROOT, 'lib', 'security', 'gates'))});
            const trust = require(${JSON.stringify(path.join(ROOT, 'lib', 'trust'))});
            const g = new SecurityGates();
            const before = trust.getScore('libnet-ok');
            g.decide('libnet-ok', 'connect', true, 'vetted');
            g.decide('libnet-bad', 'connect', false, 'refused');
            console.log('RESULT ' + JSON.stringify({ before, allowed: trust.getScore('libnet-ok'), blocked: trust.getScore('libnet-bad') }));`;
        const r = cp.spawnSync(process.execPath, ['-e', body], {
            cwd: root, encoding: 'utf8', timeout: 30000,
            env: { ...process.env, VANT_GATE_QUIET: '1', VANT_REPO_ROOT: root, VANT_BRAIN: 'libnet-gates' }
        });
        const m = /RESULT (\{.*\})/.exec(String(r.stdout || ''));
        if (!m) return { error: 'child: ' + String(r.stdout || '').slice(-200) + String(r.stderr || '').slice(0, 300) };
        const out = JSON.parse(m[1]);
        return { success: out.allowed > out.before && out.blocked < out.before, error: JSON.stringify(out) };
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

// ==== lib/trust.js ======================================================

asyncTest('trust: setRequired(action, 0) really opens the action (the falsy 0 fell back to the 0.3 default)', async () => {
    const fs = require('fs');
    const os = require('os');
    const cp = require('child_process');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-libnet-trust-'));
    try {
        const body = `
            const trust = require(${JSON.stringify(path.join(ROOT, 'lib', 'trust'))});
            trust.record('libnet-low', 'probe', { positive: false, value: 0.4 }); // 0.5 -> 0.1
            trust.setRequired('libnet-open-action', 0);
            console.log('RESULT ' + JSON.stringify({
                score: trust.getScore('libnet-low'),
                open: trust.can('libnet-low', 'libnet-open-action'),
                unset: trust.can('libnet-low', 'libnet-unset-action')
            }));`;
        const r = cp.spawnSync(process.execPath, ['-e', body], {
            cwd: root, encoding: 'utf8', timeout: 30000,
            env: { ...process.env, VANT_GATE_QUIET: '1', VANT_REPO_ROOT: root, VANT_BRAIN: 'libnet-trust' }
        });
        const m = /RESULT (\{.*\})/.exec(String(r.stdout || ''));
        if (!m) return { error: 'child: ' + String(r.stdout || '').slice(-200) + String(r.stderr || '').slice(0, 300) };
        const out = JSON.parse(m[1]);
        // a 0 threshold admits the low-score agent; an unset action keeps the 0.3 default
        return { success: out.score < 0.3 && out.open === true && out.unset === false, error: JSON.stringify(out) };
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

// ==== lib/escrow.js =====================================================

/** Run `body` in a child with an isolated repo root; it prints `RESULT {json}`. */
function escrowChild(body) {
    const fs = require('fs');
    const os = require('os');
    const cp = require('child_process');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-libnet-escrow-'));
    try {
        const r = cp.spawnSync(process.execPath, ['-e', body], {
            cwd: root, encoding: 'utf8', timeout: 30000,
            env: { ...process.env, VANT_GATE_QUIET: '1', VANT_REPO_ROOT: root, VANT_BRAIN: 'libnet-escrow' }
        });
        const m = /RESULT (\{.*\})/.exec(String(r.stdout || ''));
        if (!m) return { error: 'child: ' + String(r.stdout || '').slice(-200) + String(r.stderr || '').slice(0, 300) };
        return { out: JSON.parse(m[1]) };
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}
const ESCROW_LIB = JSON.stringify(path.join(ROOT, 'lib', 'escrow'));

asyncTest('escrow: execute() refuses with a coded VantError (the unbound `errors` threw ReferenceError)', async () => {
    const c = escrowChild(`
        const escrow = require(${ESCROW_LIB});
        (async () => {
            new escrow.Escrow().setBudget('libnet-broke', 0);
            let err = null;
            try { await escrow.execute({ agentId: 'libnet-broke', cost: 5 }); } catch (e) { err = e; }
            let err2 = null;
            try { await new escrow.Escrow().execute({ agentId: 'libnet-broke', cost: 5 }); } catch (e) { err2 = e; }
            console.log('RESULT ' + JSON.stringify({
                a: err && err.constructor.name, ac: err && err.code,
                b: err2 && err2.constructor.name, bc: err2 && err2.code }));
        })();`);
    if (c.error) return c;
    const o = c.out;
    return { success: o.a === 'VantError' && o.b === 'VantError' && !!o.ac && o.ac === o.bc, error: JSON.stringify(o) };
});

asyncTest('escrow: a context naming a service is gated by the circuit (CircuitBreaker was never imported)', async () => {
    const c = escrowChild(`
        const escrow = require(${ESCROW_LIB});
        (async () => {
            const out = {};
            try { const r = await escrow.beforeExecute({ agentId: 'libnet-svc', operation: 'read', service: 'libnet-db' });
                  out.allowed = r.allowed; out.open = r.results.circuit && r.results.circuit.open; } catch (e) { out.err = e.message; }
            try { out.isOpen = escrow.isOpen('libnet-db'); } catch (e) { out.err2 = e.message; }
            console.log('RESULT ' + JSON.stringify(out));
        })();`);
    if (c.error) return c;
    const o = c.out;
    return { success: o.allowed === true && o.open === false && o.isOpen === false && !o.err && !o.err2, error: JSON.stringify(o) };
});

// ==== lib/vaf.js (Sanitize) =============================================

asyncTest('vaf: sanitizeString strips control characters (unbound `vaf` threw; the class held only range bounds)', async () => {
    const vaf = require(path.join(ROOT, 'lib', 'vaf'));
    let out;
    try { out = vaf.sanitizeString(' a\u0007b\u0000c\u001bd\u0001e\tf\ng\u007f '); } catch (e) { return { error: e.message }; }
    let pat;
    try { pat = vaf.Sanitize.CONTROL_PATTERN; } catch (e) { return { error: 'CONTROL_PATTERN: ' + e.message }; }
    return { success: out === 'abcde\tf\ng' && pat instanceof RegExp, error: JSON.stringify(out) };
});

// ==== lib/sandbox.js (isolate) ==========================================

asyncTest('sandbox: isolate() returns a locked-down child sandbox (unbound `sandbox` threw ReferenceError)', async () => {
    const sb = require(path.join(ROOT, 'lib', 'sandbox'));
    let child;
    try { child = sb.isolate({}); } catch (e) { return { error: e.message }; }
    const caps = child && child.capabilities || {};
    return {
        success: !!child && child.agentId.startsWith(sb.defaultSandbox.agentId + '-') &&
            caps.canRead === true && caps.canWrite === false && caps.canNetwork === false && caps.canSpawn === false,
        error: JSON.stringify({ id: child && child.agentId, caps })
    };
});

// ==== lib/encrypt.js (signed tokens) ===================================

asyncTest('encrypt: a non-numeric expiresIn still mints an expiring token (NaN clamp -> exp:null -> valid forever)', async () => {
    const Encrypt = require(path.join(ROOT, 'lib', 'encrypt')).default;
    const key = 'libnet-token-secret';
    const out = {};
    for (const spec of ['1h', null, 'soon']) {
        const d = Encrypt.verifyToken(Encrypt.signToken({ userId: 'u' }, key, spec), key);
        out[String(spec)] = d && d.exp;
    }
    const okExp = (v) => typeof v === 'number' && v > Date.now() && v <= Date.now() + 7 * 24 * 3600 * 1000;
    // a token carrying no expiry at all (hand-built with the right HMAC) is refused
    const crypto = require('crypto');
    const enc = Buffer.from(JSON.stringify({ userId: 'u', iat: Date.now() })).toString('base64');
    const forged = enc + '.' + crypto.createHmac('sha256', key).update(enc).digest('base64');
    const noExp = Encrypt.verifyToken(forged, key);
    return { success: Object.values(out).every(okExp) && noExp === null, error: JSON.stringify({ out, noExp }) };
});

// ==== lib/secret.js =====================================================

asyncTest('secret: get() honors a sandbox that denies canRead (the gate tested the function, never called it)', async () => {
    const cp = require('child_process');
    const body = `
        const sb = require(${JSON.stringify(path.join(ROOT, 'lib', 'sandbox'))});
        const secret = require(${JSON.stringify(path.join(ROOT, 'lib', 'secret'))});
        (async () => {
            const out = {};
            try { out.open = await secret.get('libnetprobe'); } catch (e) { out.openErr = e.message; }
            // (round 62) The gate enforces an EXPLICITLY configured sandbox;
            // mutating the capability field directly left _explicitlyConfigured
            // false, so the check read the untouched-stub posture and allowed.
            // setCapabilities() is the documented way to configure a denial.
            sb.defaultSandbox.setCapabilities({ canRead: false });
            out.canRead = sb.canRead();
            try { out.closed = await secret.get('libnetprobe'); } catch (e) { out.closedErr = e.message; }
            console.log('RESULT ' + JSON.stringify(out));
        })();`;
    // Hermetic cwd: persistent-grants reads models/private/<brain>/grants.jsonl
    // relative to cwd, and `vant org grant --persist` leaves one behind in a
    // working tree - which made can() allow the read the pin expects to refuse.
    const os = require('os');
    const fs = require('fs');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-libnet-'));
    const r = cp.spawnSync(process.execPath, ['-e', body], {
        encoding: 'utf8', timeout: 30000, cwd: tmp,
        env: { ...process.env, VANT_GATE_QUIET: '1', VANT_LIBNETPROBE_PASSWORD: 'libnet-pw' }
    });
    fs.rmSync(tmp, { recursive: true, force: true });
    const m = /RESULT (\{.*\})/.exec(String(r.stdout || ''));
    if (!m) return { error: 'child: ' + String(r.stdout || '').slice(-200) + String(r.stderr || '').slice(0, 300) };
    const o = JSON.parse(m[1]);
    return { success: o.open === 'libnet-pw' && o.canRead === false && o.closed === undefined && /read permission/.test(o.closedErr || ''), error: JSON.stringify(o) };
});

// ==== main ==============================================================

(async () => {
    await _runAsync();
    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    process.exit(results.failed ? 1 : 0);
})();
