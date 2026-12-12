#!/usr/bin/env node
/**
 * WebSocket/SSE upgrades are authenticated at the edge (vant#665).
 *
 * THE MEASUREMENT, on `10b3824e`. `lib/server.js` registered exactly one
 * handler (`http.createServer(this._handleRequest.bind(this))`) and no
 * `'upgrade'` listener, so Node fell back to the request handler: an upgrade
 * request was answered as an ORDINARY request - 401 for a missing key, 404 for
 * the path, never a `101`. The chain ran by accident of that fallback, and only
 * because the door has no streaming route at all. One
 * `server.on('upgrade', ...)` moves the request off `_handleRequest` and off
 * the VAF check, the rate limit, the credential gate, the CORS verdict and the
 * escrow spend - with no policy to inherit. That is the gap this suite closes:
 * the door now has an upgrade path of its own, and its answer is typed.
 *
 * WHAT THIS SUITE GRADES. The door now answers an upgrade with the ROUTE's own
 * credential rule (`server.authRequired` + `Auth.validateApiKey` over
 * `x-api-key`) on the raw socket, before any `101`:
 *
 *   U1  no credential -> 401 `E_UPGRADE_UNAUTHORIZED`, no `101`
 *        (DISCRIMINATING: pre-fix the request fell through the request handler
 *        and answered a 401 with NO code - the refusal was not typed)
 *   U2  a guest/bearer token -> 403 `E_UPGRADE_FORBIDDEN` (wrong kind for this
 *        door; the MCP door accepts it, the route does not)
 *        (DISCRIMINATING: pre-fix the bearer value is read as an api-key miss
 *        and answered 401)
 *   U3  a wrong `x-api-key` -> 401 `E_UPGRADE_UNAUTHORIZED` (DISCRIMINATING:
 *        pre-fix the 401 carries no code)
 *   U4  an AUTHORISED upgrade -> 501 `E_UPGRADE_NO_SURFACE` and no `101`:
 *        this door ships no streaming surface, and the refusal points at the
 *        one that does (`GET /mcp/events` on the MCP door)
 *        (DISCRIMINATING: pre-fix the path is a 404 from the router)
 *   U5  CONTROL: an ordinary authorised GET /health still answers 200
 *   U6  the message cap destroys a live guarded connection
 *   U7  the byte cap destroys a live guarded connection
 *   U8  the idle timeout destroys a live guarded connection
 *   U9  the duration cap destroys a live guarded connection
 *   U10 the structural gate: any file under lib/ or bin/ that registers an
 *        upgrade handler or writes `101` must consult `lib/upgrade-policy`
 *   U11 a cap set that is not a positive number refuses instead of silently
 *        falling back to a default (SHAPE GUARD: the module is new)
 *
 * U6-U9 drive the caps on a REAL socket through `upgradePolicy.guardStream()`,
 * which is the mechanism any future streaming route must use. The shipped door
 * refuses every upgrade today (U4), so the caps are proven on the guard rather
 * than claimed for a surface that does not exist.
 *
 * Run: node tests/upgrade-auth.test.js
 */

'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const http = require('http');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');

// The route's credential is `x-api-key`, resolved through config.resolveAuthKey:
// VANT_AUTH_KEY > VANT_API_KEY > deprecated aliases. Pin the canonical name so
// the run is not also grading a deprecation warning.
const API_KEY = 'upgrade-pin-key-42';
delete process.env.VANT_API_KEY;
delete process.env.VANT_MCP_API_KEY;
process.env.VANT_AUTH_KEY = API_KEY;
delete process.env.VANT_MCP_REQUIRE_KEY;

// Lazy and tolerant: a missing module must fail the pins that grade it, not
// crash the file and take the controls down with it. The door pins (U1-U5) do
// not need the policy, so they still report a real pre-fix result.
let upgradePolicy = null;
try { upgradePolicy = require(path.join(ROOT, 'lib', 'upgrade-policy')); } catch (e) { upgradePolicy = null; }
const { Server } = require(path.join(ROOT, 'lib', 'server'));

const results = { passed: 0, failed: 0 };

async function pin(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

/** Send a raw upgrade request and collect every byte until the peer closes. */
function rawUpgrade(port, extraHeaders) {
    return new Promise((resolve) => {
        const socket = net.connect(port, '127.0.0.1');
        let data = '';
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            try { socket.destroy(); } catch (e) { /* already gone */ }
            resolve(data);
        };
        socket.setTimeout(4000, finish);
        socket.on('connect', () => {
            socket.write('GET /mcp/events HTTP/1.1\r\n'
                + 'Host: 127.0.0.1:' + port + '\r\n'
                + 'Connection: Upgrade\r\n'
                + 'Upgrade: websocket\r\n'
                + 'Sec-WebSocket-Version: 13\r\n'
                + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n'
                + (extraHeaders || '')
                + '\r\n');
        });
        socket.on('data', (b) => { data += b.toString('latin1'); });
        socket.on('close', finish);
        socket.on('error', finish);
    });
}

function statusOf(raw) {
    const m = /^HTTP\/1\.1 (\d{3})/.exec(raw);
    return m ? Number(m[1]) : null;
}

function bodyOf(raw) {
    const at = raw.indexOf('\r\n\r\n');
    if (at === -1) return {};
    try { return JSON.parse(raw.slice(at + 4)); } catch (e) { return { unparsed: raw.slice(at + 4) }; }
}

function assertRefused(raw, status, code, label) {
    assert.notStrictEqual(statusOf(raw), 101, label + ': the door completed an upgrade (101) - ' + raw.slice(0, 80));
    assert.strictEqual(statusOf(raw), status, label + ': status is ' + statusOf(raw)
        + ' instead of ' + status + ' (' + JSON.stringify(raw.slice(0, 120)) + ')');
    const body = bodyOf(raw);
    assert.strictEqual(body.code, code, label + ': the refusal code is ' + body.code + ' instead of ' + code);
}

/** A test-owned server that uses the guard exactly as a future route must. */
async function guardedServer(caps) {
    assert.ok(upgradePolicy, 'lib/upgrade-policy.js does not exist, so no cap can be applied');
    const seen = [];
    const srv = http.createServer((req, res) => { res.writeHead(200); res.end('no'); });
    srv.on('upgrade', (req, socket) => {
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
        const ctl = upgradePolicy.guardStream(socket, caps, { onLimit: (reason, stats) => seen.push({ reason, stats }) });
        socket.on('data', (b) => ctl.note(b.length));
        socket.on('error', () => { /* the guard's own close is the interesting end */ });
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    return { srv, seen, port: srv.address().port };
}

/** Open a socket, upgrade it, then feed it. Resolves when the peer closes. */
function driveGuard(port, feed, opts = {}) {
    return new Promise((resolve) => {
        const socket = net.connect(port, '127.0.0.1');
        let upgraded = false;
        const timeline = { messages: 0, closedAt: null, startedAt: Date.now() };
        let done = false;
        const finish = (why) => {
            if (done) return;
            done = true;
            timeline.closedAt = Date.now();
            timeline.why = why;
            try { socket.destroy(); } catch (e) { /* already gone */ }
            resolve(timeline);
        };
        socket.setTimeout(opts.timeoutMs || 5000, () => finish('harness-timeout'));
        socket.on('connect', () => {
            socket.write('GET /stream HTTP/1.1\r\nHost: 127.0.0.1:' + port
                + '\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
        });
        socket.on('data', (b) => {
            if (upgraded) return;
            if (String(b.toString('latin1')).indexOf('101') !== -1) {
                upgraded = true;
                if (typeof feed === 'function') feed(socket, timeline);
            }
        });
        socket.on('close', () => finish('closed'));
        socket.on('error', () => finish('error'));
    });
}

(async () => {
    console.log('\n=== upgrade-auth (vant#665) ===\n');

    // ------------------------------------------------------------- the door ---
    const door = new Server({ port: 0, host: '127.0.0.1', authRequired: true, requestTimeout: 5000 });
    await door.listen(0, '127.0.0.1');
    const port = door.address().port;

    try {
        await pin('U1 an upgrade with no credential is refused 401 typed, no 101', async () => {
            const raw = await rawUpgrade(port, '');
            assertRefused(raw, 401, 'E_UPGRADE_UNAUTHORIZED', 'no credential');
            const body = bodyOf(raw);
            assert.strictEqual(body.reason, 'no_credential', 'the refusal reason is ' + body.reason);
        });

        await pin('U2 a guest/bearer token is refused 403 (wrong kind for this door)', async () => {
            const raw = await rawUpgrade(port, 'Authorization: Bearer vguest_pin\r\n');
            assertRefused(raw, 403, 'E_UPGRADE_FORBIDDEN', 'bearer token');
            assert.strictEqual(bodyOf(raw).reason, 'credential_kind', 'the refusal reason is ' + bodyOf(raw).reason);
        });

        await pin('U3 a wrong x-api-key is refused 401 typed', async () => {
            const raw = await rawUpgrade(port, 'x-api-key: not-the-key\r\n');
            assertRefused(raw, 401, 'E_UPGRADE_UNAUTHORIZED', 'wrong key');
            assert.strictEqual(bodyOf(raw).reason, 'invalid_credential', 'the refusal reason is ' + bodyOf(raw).reason);
        });

        await pin('U4 an AUTHORISED upgrade is refused 501: this door has no streaming surface', async () => {
            const raw = await rawUpgrade(port, 'x-api-key: ' + API_KEY + '\r\n');
            assertRefused(raw, 501, 'E_UPGRADE_NO_SURFACE', 'authorised upgrade');
            assert.match(raw, /\/mcp\/events/, 'the refusal does not point at the surface that does stream');
        });

        await pin('U5 CONTROL: an ordinary authorised GET /health still answers 200', async () => {
            const res = await new Promise((resolve, reject) => {
                const req = http.request({
                    host: '127.0.0.1', port: port, path: '/health', method: 'GET',
                    headers: { 'x-api-key': API_KEY }, timeout: 4000
                }, (r) => {
                    let body = '';
                    r.on('data', (c) => { body += c; });
                    r.on('end', () => resolve({ status: r.statusCode, body }));
                });
                req.on('timeout', () => req.destroy(new Error('request timeout')));
                req.on('error', reject);
                req.end();
            });
            assert.strictEqual(res.status, 200, 'GET /health answered ' + res.status + ': ' + res.body.slice(0, 160));
        });
    } finally {
        try { door.stop(); } catch (e) { /* best effort */ }
    }

    await pin('U6 the message cap destroys a live guarded connection', async () => {
        const { srv, seen, port: p } = await guardedServer({ maxMessages: 2 });
        try {
            const t = await driveGuard(p, (socket) => {
                let n = 0;
                const timer = setInterval(() => {
                    n += 1;
                    try { socket.write('m' + n); } catch (e) { clearInterval(timer); }
                    if (n >= 5) clearInterval(timer);
                }, 40);
            });
            assert.strictEqual(t.why, 'closed', 'the guarded socket did not close (' + t.why + ')');
            assert.strictEqual(seen.length, 1, 'the limit fired ' + seen.length + ' times');
            assert.strictEqual(seen[0].reason, 'messages', 'the limit that fired is ' + seen[0].reason);
        } finally {
            await new Promise((r) => srv.close(r));
        }
    });

    await pin('U7 the byte cap destroys a live guarded connection', async () => {
        const { srv, seen, port: p } = await guardedServer({ maxBytes: 16 });
        try {
            const t = await driveGuard(p, (socket) => {
                try { socket.write('x'.repeat(64)); } catch (e) { /* closed by the guard */ }
            });
            assert.strictEqual(t.why, 'closed', 'the guarded socket did not close (' + t.why + ')');
            assert.strictEqual(seen.length, 1, 'the limit fired ' + seen.length + ' times');
            assert.strictEqual(seen[0].reason, 'bytes', 'the limit that fired is ' + seen[0].reason);
        } finally {
            await new Promise((r) => srv.close(r));
        }
    });

    await pin('U8 the idle timeout destroys a live guarded connection', async () => {
        const { srv, seen, port: p } = await guardedServer({ idleMs: 150 });
        try {
            const t = await driveGuard(p, () => { /* connect, say nothing, wait */ });
            assert.strictEqual(t.why, 'closed', 'an idle guarded socket stayed open (' + t.why + ')');
            assert.strictEqual(seen.length, 1, 'the limit fired ' + seen.length + ' times');
            assert.strictEqual(seen[0].reason, 'idle', 'the limit that fired is ' + seen[0].reason);
        } finally {
            await new Promise((r) => srv.close(r));
        }
    });

    await pin('U9 the duration cap destroys a live guarded connection', async () => {
        const { srv, seen, port: p } = await guardedServer({ maxDurationMs: 200, idleMs: 5000 });
        try {
            const t = await driveGuard(p, (socket) => {
                const timer = setInterval(() => {
                    try { socket.write('b'); } catch (e) { clearInterval(timer); }
                }, 40);
            });
            assert.strictEqual(t.why, 'closed', 'the guarded socket outlived its duration cap (' + t.why + ')');
            assert.strictEqual(seen.length, 1, 'the limit fired ' + seen.length + ' times');
            assert.strictEqual(seen[0].reason, 'duration', 'the limit that fired is ' + seen[0].reason);
        } finally {
            await new Promise((r) => srv.close(r));
        }
    });

    // ------------------------------------------------------------- the gate ---
    function upgradeHandlersIn(src) {
        return /\.on\(\s*['"]upgrade['"]/.test(src)
            || /writeHead\(\s*101\b/.test(src)
            || /101 Switching Protocols/.test(src);
    }

    await pin('U10 the structural gate: every upgrade handler consults the policy', () => {
        // The scanner is graded itself first: a planted handler must be seen, a
        // comment naming the shape must not be enough to pass.
        assert.strictEqual(upgradeHandlersIn("server.on('upgrade', () => {})"), true, 'the scanner missed a planted handler');
        assert.strictEqual(upgradeHandlersIn('// never write 101 Switching Protocols here'), true,
            'the scanner does not see the raw 101 shape');

        const offenders = [];
        const subjects = [];
        // The policy module itself is not a handler: its header QUOTES the
        // shape it forbids, so a scan that counted it would be grading prose.
        const SELF = path.join(ROOT, 'lib', 'upgrade-policy.js');
        const walk = (dir) => {
            for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
                const abs = path.join(dir, e.name);
                if (e.isDirectory()) { walk(abs); continue; }
                if (!e.name.endsWith('.js') || abs === SELF) continue;
                const src = fs.readFileSync(abs, 'utf8');
                if (!upgradeHandlersIn(src)) continue;
                subjects.push(path.relative(ROOT, abs));
                if (!/upgrade-policy/.test(src)) offenders.push(path.relative(ROOT, abs));
            }
        };
        walk(path.join(ROOT, 'lib'));
        walk(path.join(ROOT, 'bin'));

        assert(subjects.length > 0, 'the gate found no upgrade handler at all - it is grading nothing');
        assert(subjects.includes(path.join('lib', 'server.js')),
            'lib/server.js is not seen as an upgrade handler: ' + subjects.join(', '));
        assert.deepStrictEqual(offenders, [],
            'upgrade handler(s) that never consult lib/upgrade-policy: ' + offenders.join(', '));
    });

    await pin('U11 an unusable cap refuses instead of falling back to a default', () => {
        assert.ok(upgradePolicy, 'lib/upgrade-policy.js does not exist, so there is no cap set to grade');
        for (const bad of [{ maxMessages: 0 }, { maxBytes: -1 }, { idleMs: 'soon' }, { maxDurationMs: NaN }]) {
            let threw = null;
            try { upgradePolicy.limits(bad); } catch (e) { threw = e; }
            assert.ok(threw, 'limits(' + JSON.stringify(bad) + ') accepted an unusable cap');
            assert.strictEqual(threw.code, 'VAF_INPUT_INVALID', 'the refusal is not typed: ' + threw.code);
        }
        const ok = upgradePolicy.limits({ maxMessages: 7 });
        assert.strictEqual(ok.maxMessages, 7, 'a usable override was not applied');
        assert.strictEqual(ok.maxBytes, upgradePolicy.DEFAULTS.maxBytes, 'an unspecified cap lost its default');
    });

    console.log('\n=== upgrade-auth: ' + results.passed + ' passed, ' + results.failed + ' failed ===\n');
    process.exit(results.failed > 0 ? 1 : 0);
})().catch((e) => {
    console.error('\nupgrade-auth crashed: ' + (e && e.stack || e));
    process.exit(1);
});
