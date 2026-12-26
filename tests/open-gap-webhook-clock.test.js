#!/usr/bin/env node
/**
 * Webhook freshness clock-guard pins.
 *
 * The replay window, replay sweep/ledger hydration, watermark advance, seal
 * age and rotation overlap all compare stamps against wall time. A wall-clock
 * jump must refuse those decisions typed with E_CLOCK_UNTRUSTED instead of
 * answering from a moved clock. Fake clocks need no sleeps; the guard resets
 * on a clock source swap so tests take a fresh baseline.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-wh-clock-'));
process.env.VANT_WEBHOOK_REPLAY_LEDGER = path.join(tmp, 'replay.json');
process.env.VANT_WEBHOOK_WATERMARK_LEDGER = path.join(tmp, 'watermark.json');
process.env.VANT_WEBHOOK_TSLESS_ALLOW = '';
delete process.env.VANT_WEBHOOK_TSLESS_ALLOW;

const clock = require(path.join(ROOT, 'lib', 'clock'));
const webhooks = require(path.join(ROOT, 'lib', 'webhooks'));
const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));

const HOUR = 60 * 60 * 1000;
let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  ✓ ' + name); }
    else { fail++; console.log('  ✗ ' + name + (extra ? ' :: ' + extra : '')); }
}
let seq = 0;
const routeName = (tag) => `ogwc-${tag}-${process.pid}-${++seq}`;
const isClockRefusal = (r) => r && r.ok === false && r.code === 401
    && r.clockCode === 'E_CLOCK_UNTRUSTED' && /wall clock moved/.test(String(r.error || ''));

async function withFake(fn) {
    const fake = clock.fake(Date.now());
    clock.setSource(fake);
    webhooks._resetWebhookClockGuard();
    try {
        return await fn(fake);
    } finally {
        clock.resetSource();
        webhooks._resetWebhookClockGuard();
    }
}

function postJson(port, name, body) {
    return new Promise((resolve) => {
        const req = http.request({
            host: '127.0.0.1', port, path: '/' + encodeURIComponent(name), method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
        }, (res) => {
            let out = '';
            res.on('data', (d) => { out += d; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(out); } catch (_e) { /* raw text */ }
                resolve({ status: res.statusCode, json, text: out });
            });
        });
        req.on('error', (e) => resolve({ status: 0, json: null, text: e.message }));
        req.end(body);
    });
}

(async () => {
    // ---- 1. control: trusted clock keeps the existing window answer ----------
    await withFake(async (fake) => {
        const t0 = fake.wallNow;
        const route = routeName('control');
        const fresh = webhooks._replayCheck(route, { ts: t0 }, 'sig-control-fresh');
        const stale = webhooks._replayCheck(route, { ts: t0 - 10 * 60 * 1000 }, 'sig-control-stale');
        ok('1 control: trusted clock accepts a fresh stamp and refuses a stale one 401 as before',
            fresh.ok === true && stale.ok === false && stale.code === 401
            && /outside replay window/.test(stale.error) && !stale.clockCode,
            JSON.stringify({ fresh, stale }));
    });

    // ---- 2. forward wall jump cannot make a banked future stamp acceptable ---
    await withFake(async (fake) => {
        const t0 = fake.wallNow;
        const route = routeName('forward');
        const bankedTs = t0 + HOUR - 1000; // too far ahead before the jump
        const before = webhooks._replayCheck(route, { ts: bankedTs }, 'sig-forward-before');
        fake.jump(HOUR); // wall moves forward; monotonic does not
        const after = webhooks._replayCheck(route, { ts: bankedTs }, 'sig-forward-after');
        ok('2 a forward jump refuses the replay freshness decision typed instead of accepting a banked stamp',
            before.ok === false && before.code === 401 && !before.clockCode
            && isClockRefusal(after) && webhooks.clockRefusals() >= 1,
            JSON.stringify({ before, after, census: webhooks.clockRefusals() }));
    });

    // ---- 3. backward wall jump cannot revive a stale captured stamp ----------
    await withFake(async (fake) => {
        const t0 = fake.wallNow;
        const route = routeName('backward');
        const staleTs = t0 - HOUR + 1000; // stale at t0, would look +1s ahead after -1h
        const before = webhooks._replayCheck(route, { ts: staleTs }, 'sig-backward-before');
        fake.jump(-HOUR);
        const after = webhooks._replayCheck(route, { ts: staleTs }, 'sig-backward-after');
        ok('3 a backward jump refuses the replay freshness decision typed instead of reviving a stale stamp',
            before.ok === false && before.code === 401 && !before.clockCode && isClockRefusal(after),
            JSON.stringify({ before, after }));
    });

    // ---- 4. declared header freshness uses the same guard ---------------------
    await withFake(async (fake) => {
        const t0 = fake.wallNow;
        const route = routeName('header');
        const baseline = webhooks._replayCheck(route, {}, 'sig-header-base', {
            timestampHeaderName: 'X-Timestamp', timestampHeaderValue: String(t0)
        });
        fake.jump(HOUR);
        const after = webhooks._replayCheck(route, {}, 'sig-header-jump', {
            timestampHeaderName: 'X-Timestamp', timestampHeaderValue: String(fake.wallNow)
        });
        ok('4 a declared timestamp-header freshness check refuses typed after a clock jump',
            baseline.ok === true && isClockRefusal(after),
            JSON.stringify({ baseline, after }));
    });

    // ---- 5. sealed lane check uses the same guard -----------------------------
    await withFake(async (fake) => {
        const t0 = fake.wallNow;
        const route = routeName('seal-pure');
        const baseline = webhooks._replayCheck(route, {}, 'seal:sig-base', { stampMs: t0 });
        fake.jump(HOUR);
        const after = webhooks._replayCheck(route, {}, 'seal:sig-jump', { stampMs: fake.wallNow });
        ok('5 a sealed-lane replay/freshness check refuses typed after a clock jump',
            baseline.ok === true && isClockRefusal(after),
            JSON.stringify({ baseline, after }));
    });

    // ---- 6. HTTP sealed intake refuses a post-jump seal before age acceptance -
    await withFake(async (fake) => {
        const route = routeName('seal-http');
        const secret = 'clock-seal-secret-' + process.pid.toString(16) + '-0123456789';
        webhooks.register({ name: route, source: 'clock-probe', secret, sealMode: true, eventKeyExpr: 'event' });
        const server = webhooks.startServer(0);
        await new Promise((resolve, reject) => {
            server.once('listening', resolve);
            server.once('error', reject);
        });
        const port = server.address().port;
        const ct = '00'.repeat(16) + ':' + '11'.repeat(12) + ':' + '22'.repeat(16) + ':aabb';
        const realNow = Date.now();
        const firstBody = JSON.stringify({ ct, seal: { sig: Encrypt.hmacSign(ct, secret), ts: realNow } });
        const first = await postJson(port, route, firstBody);
        fake.jump(HOUR);
        // +2 min is inside the normal 5 min window for Date.now(); the fixed
        // guard refuses before the seal-age comparison on the moved clock.
        const secondBody = JSON.stringify({ ct, seal: { sig: Encrypt.hmacSign(ct, secret), ts: realNow + 2 * 60 * 1000 } });
        const second = await postJson(port, route, secondBody);
        await new Promise((resolve) => server.close(resolve));
        ok('6 HTTP sealed intake refuses typed 401 after a wall-clock jump',
            first.status === 200 && second.status === 401
            && second.json && second.json.code === 'E_CLOCK_UNTRUSTED',
            JSON.stringify({ first: first.status, second: second.status, body: second.json }));
    });

    // ---- 7. rotation overlap window refuses typed on a moved clock -----------
    await withFake(async (fake) => {
        const name = routeName('rotate');
        const route = webhooks.register({ name, source: 'clock-probe', secret: 'rotate-clock-secret-0123456789abcdef' });
        const okRotate = webhooks.rotate(route.id, { windowMs: 60_000 }); // baseline sample
        fake.jump(HOUR);
        let threw = null;
        try { webhooks.rotate(route.id, { windowMs: 60_000 }); } catch (e) { threw = e; }
        ok('7 rotate() refuses typed E_CLOCK_UNTRUSTED when the wall clock has moved',
            okRotate && okRotate.secret && threw && threw.code === 'E_CLOCK_UNTRUSTED',
            JSON.stringify({ threw: threw && { code: threw.code, message: threw.message } }));
    });

    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${pass}`);
    console.log(`  Failed:  ${fail}`);
    process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
    console.error(e && e.stack ? e.stack : e);
    process.exit(1);
});
