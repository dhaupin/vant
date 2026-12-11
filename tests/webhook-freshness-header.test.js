#!/usr/bin/env node
/**
 * Webhook freshness-header pins (pass: the ts-less replay gap).
 *
 * The round-4c walk documented the residual: HMAC over bytes with no
 * timestamp has no freshness horizon, so a CAPTURED signed request is only
 * refused while its signature sits in the dedupe pool. Routes whose source
 * stamps in a header (Slack-style `X-Slack-Request-Timestamp`) can now declare
 * that header, and the intake then requires + enforces it. A route with
 * neither a payload `ts` nor a declared header keeps the dedupe-only posture.
 */

const path = require('path');
const httpAddr = require('./_http');
const os = require('os');
const crypto = require('crypto');

// Hermetic dedupe ledger: never touch the workspace brain.
process.env.VANT_WEBHOOK_REPLAY_LEDGER = path.join(os.tmpdir(), `vant-wh-fresh-${process.pid}.json`);
process.env.VANT_WEBHOOK_WATERMARK_LEDGER = path.join(os.tmpdir(), `vant-wh-fresh-wm-${process.pid}.json`);

const ROOT = path.resolve(__dirname, '..');
const webhooks = require(path.join(ROOT, 'lib', 'webhooks'));
const errors = require(path.join(ROOT, 'lib', 'error'));

const results = { passed: 0, failed: 0, skipped: 0 };
const _pending = [];

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

function testAsync(name, fn) {
    let p;
    try { p = fn(); } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
        return;
    }
    _pending.push({ name, p: Promise.resolve(p) });
}

const ok = (cond, error) => (cond ? true : { success: false, error });
let seq = 0;
const routeName = (tag) => `${tag}-${process.pid}-${++seq}`;

// ---- pure: the freshness check itself -------------------------------------

test('fresh seconds header is accepted', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const r = webhooks._replayCheck(routeName('fresh-s'), {}, 'sig-1', {
        timestampHeaderName: 'X-Slack-Request-Timestamp',
        timestampHeaderValue: String(nowSec)
    });
    return ok(r.ok === true, `expected ok, got ${JSON.stringify(r)}`);
});

test('stale seconds header is refused (401)', () => {
    const oldSec = Math.floor((Date.now() - 10 * 60 * 1000) / 1000);
    const r = webhooks._replayCheck(routeName('stale-s'), {}, 'sig-2', {
        timestampHeaderName: 'X-Slack-Request-Timestamp',
        timestampHeaderValue: String(oldSec)
    });
    return ok(r.ok === false && r.code === 401 && /outside replay window/.test(r.error),
        `expected 401 stale, got ${JSON.stringify(r)}`);
});

test('a future-dated seconds header is refused too (banked envelope)', () => {
    const futureSec = Math.floor((Date.now() + 10 * 60 * 1000) / 1000);
    const r = webhooks._replayCheck(routeName('future-s'), {}, 'sig-3', {
        timestampHeaderName: 'X-Slack-Request-Timestamp',
        timestampHeaderValue: String(futureSec)
    });
    return ok(r.ok === false && r.code === 401, `expected 401, got ${JSON.stringify(r)}`);
});

test('a declared header that is MISSING refuses (fail closed)', () => {
    const r = webhooks._replayCheck(routeName('missing-h'), {}, 'sig-4', {
        timestampHeaderName: 'X-Slack-Request-Timestamp'
    });
    return ok(r.ok === false && r.code === 401 && /Missing freshness header/.test(r.error),
        `expected 401 missing, got ${JSON.stringify(r)}`);
});

test('a malformed header refuses instead of parsing loosely', () => {
    for (const bad of ['abc', '12e', '-5', '0']) {
        const r = webhooks._replayCheck(routeName('bad-h'), {}, 'sig-5-' + bad, {
            timestampHeaderName: 'X-Timestamp',
            timestampHeaderValue: bad
        });
        if (!(r.ok === false && r.code === 401)) return { success: false, error: `accepted ${bad}: ${JSON.stringify(r)}` };
    }
    return true;
});

test('millisecond stamps are accepted and stale ms refused', () => {
    const fresh = webhooks._replayCheck(routeName('fresh-ms'), {}, 'sig-6', {
        timestampHeaderName: 'X-Timestamp',
        timestampHeaderValue: String(Date.now() - 1000)
    });
    if (!fresh.ok) return { success: false, error: `fresh ms refused: ${JSON.stringify(fresh)}` };
    const stale = webhooks._replayCheck(routeName('stale-ms'), {}, 'sig-7', {
        timestampHeaderName: 'X-Timestamp',
        timestampHeaderValue: String(Date.now() - 10 * 60 * 1000)
    });
    return ok(stale.ok === false && stale.code === 401, `stale ms accepted: ${JSON.stringify(stale)}`);
});

test('payload ts wins over the header (crew envelope keeps its own freshness)', () => {
    const r = webhooks._replayCheck(routeName('ts-wins'), { ts: Date.now() - 10 * 60 * 1000 }, 'sig-8', {
        timestampHeaderName: 'X-Timestamp',
        timestampHeaderValue: String(Date.now())
    });
    return ok(r.ok === false && /ts outside replay window/.test(r.error),
        `expected payload-ts refusal, got ${JSON.stringify(r)}`);
});

test('ts-less envelopes are REFUSED unless the route is allow-listed (#536)', () => {
    // Contract change: this used to be a control asserting that a ts-less
    // envelope was ACCEPTED (dedupe-only posture). That posture is the defect
    // #536 names: a signature over bytes with no timestamp has no ordering, so
    // its only defense is a set that forgets (capacity eviction, TTL). The
    // default is now REFUSE; VANT_WEBHOOK_TSLESS_ALLOW names the exceptions.
    const name = routeName('tsless');
    const before = process.env.VANT_WEBHOOK_TSLESS_ALLOW;
    try {
        delete process.env.VANT_WEBHOOK_TSLESS_ALLOW;
        const refused = webhooks._replayCheck(name, { hello: 'world' }, 'sig-9');
        if (!(refused.ok === false && refused.code === 401 && /VANT_WEBHOOK_TSLESS_ALLOW/.test(refused.error))) {
            return { success: false, error: 'default posture accepted a ts-less envelope: ' + JSON.stringify(refused) };
        }
        process.env.VANT_WEBHOOK_TSLESS_ALLOW = name;
        const first = webhooks._replayCheck(name, { hello: 'world' }, 'sig-9');
        if (!first.ok) return { success: false, error: `allow-listed route refused: ${JSON.stringify(first)}` };
        const again = webhooks._replayCheck(name, { hello: 'world' }, 'sig-9');
        return ok(again.ok === false && again.code === 409, `expected 409 replay, got ${JSON.stringify(again)}`);
    } finally {
        if (before === undefined) delete process.env.VANT_WEBHOOK_TSLESS_ALLOW;
        else process.env.VANT_WEBHOOK_TSLESS_ALLOW = before;
    }
});

test('register refuses a non-string timestampHeader (typed)', () => {
    try {
        webhooks.register({ name: routeName('bad-config'), source: 'probe', secret: 'x'.repeat(24), timestampHeader: 42 });
        return { success: false, error: 'registered with a numeric header name' };
    } catch (e) {
        return ok(e instanceof errors.VantError && e.code === errors.CODES.INPUT_VALIDATION_FAILED,
            `expected typed refusal, got ${e.constructor.name}/${e.code}`);
    }
});

// ---- live: the HTTP intake enforces it end to end -------------------------

function withServer(name, route, run) {
    const port = 4391 + (process.pid % 100) + (++seq % 50);
    let server;
    try { server = webhooks.startServer(port); } catch (e) { return Promise.resolve('server unavailable — environmental skip'); }
    return new Promise((resolve) => {
        let settled = false;
        const finish = (r) => { if (!settled) { settled = true; try { server.close(); } catch (e) { /* closed */ } resolve(r); } };
        server.on('error', () => finish('server port busy — environmental skip'));
        httpAddr.listening(server)
            .then((addr) => run(httpAddr.url(addr, `/${encodeURIComponent(route.name)}`), finish))
            .catch((e) => finish('server unavailable — environmental skip: ' + e.message));
    });
}

testAsync('live: stale header → 401, missing header → 401, fresh → 200', () => {
    const route = { name: routeName('live-hdr'), source: 'probe', eventKeyExpr: 'event', secret: 'live-secret-'.repeat(2), timestampHeader: 'X-Slack-Request-Timestamp' };
    webhooks.register(route);
    const body = JSON.stringify({ event: 'freshness.probe' });
    const sig = crypto.createHmac('sha256', route.secret).update(body).digest('hex');
    const headers = (ts) => ({ 'Content-Type': 'application/json', 'X-Signature-256': sig, ...(ts ? { 'X-Slack-Request-Timestamp': ts } : {}) });
    return withServer('live-hdr', route, async (url, finish) => {
        try {
            const stale = await fetch(url, { method: 'POST', headers: headers(String(Math.floor((Date.now() - 10 * 60 * 1000) / 1000))), body });
            if (stale.status !== 401) { finish({ success: false, error: 'stale header accepted: ' + stale.status }); return; }
            const missing = await fetch(url, { method: 'POST', headers: headers(null), body });
            if (missing.status !== 401) { finish({ success: false, error: 'missing header accepted: ' + missing.status }); return; }
            const fresh = await fetch(url, { method: 'POST', headers: headers(String(Math.floor(Date.now() / 1000))), body });
            if (fresh.status !== 200) { finish({ success: false, error: 'fresh header refused: ' + fresh.status }); return; }
            finish(true);
        } catch (e) { finish({ success: false, error: e.message }); }
    });
});

testAsync('live: /info reports the freshness posture and never the secret', () => {
    const hdr = { name: routeName('info-hdr'), source: 'probe', eventKeyExpr: 'event', secret: 'info-secret-'.repeat(2), timestampHeader: 'X-Slack-Request-Timestamp' };
    const plain = { name: routeName('info-plain'), source: 'probe', eventKeyExpr: 'event', secret: 'plain-secret-'.repeat(2) };
    webhooks.register(hdr);
    webhooks.register(plain);
    return withServer('info', hdr, async (base, finish) => {
        try {
            const origin = base.replace(/\/[^/]+$/, '');
            const h = await (await fetch(`${origin}/info/${encodeURIComponent(hdr.name)}`)).json();
            const p = await (await fetch(`${origin}/info/${encodeURIComponent(plain.name)}`)).json();
            if (h.freshness !== 'header:X-Slack-Request-Timestamp') { finish({ success: false, error: 'header route posture: ' + h.freshness }); return; }
            if (p.freshness !== 'payload-ts-or-tsless-list') { finish({ success: false, error: 'plain route posture: ' + p.freshness }); return; }
            const serialized = JSON.stringify([h, p]);
            if (/secret/i.test(serialized) || serialized.includes(hdr.secret)) { finish({ success: false, error: 'secret leaked from /info' }); return; }
            finish(true);
        } catch (e) { finish({ success: false, error: e.message }); }
    });
});

Promise.all(_pending.map(({ name, p }) => p.then((r) => ({ name, r })))).then((settled) => {
    for (const { name, r } of settled) {
        if (typeof r === 'string') { results.skipped++; console.log(`  ⊘ ${name}: ${r}`); continue; }
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    }
    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Skipped: ${results.skipped}`);
    process.exit(results.failed > 0 ? 1 : 0);
});
