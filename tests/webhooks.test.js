#!/usr/bin/env node
/**
 * Webhooks Module Tests
 *
 * (pass 33) Extended with the live-server wire probe: inbound HTTP webhook
 * events must EMIT into the event system ('webhook:<event>' channel) — the
 * module header always claimed "HTTP triggers emit globally" but only
 * registration emitted, so nothing could react to an HTTP trigger.
 * Also pins the brain-import fix ('brain is not defined' made the audit
 * write fail silently on every event).
 */

const path = require('path');
const httpAddr = require('./_http');
const crypto = require('crypto');
const ROOT = path.resolve(__dirname, '..');

// (stability/mesh #536) This suite posts signed bodies that carry no `ts`, so
// the fixture declares itself in the ts-less exception list — the default is
// REFUSE (pinned in tests/replay-watermark.test.js). The scratch stores keep
// the dedupe ledger and the monotonic watermark out of the repo brain.
process.env.VANT_WEBHOOK_TSLESS_ALLOW = process.env.VANT_WEBHOOK_TSLESS_ALLOW || '*';
process.env.VANT_WEBHOOK_REPLAY_LEDGER = process.env.VANT_WEBHOOK_REPLAY_LEDGER || path.join(require('os').tmpdir(), `vant-wh-basic-${process.pid}.json`);
process.env.VANT_WEBHOOK_WATERMARK_LEDGER = process.env.VANT_WEBHOOK_WATERMARK_LEDGER || path.join(require('os').tmpdir(), `vant-wh-basic-wm-${process.pid}.json`);

const results = { passed: 0, failed: 0, skipped: 0 };
const _pending = [];

function test(name, fn) {
    try {
        const result = fn();
        if (result === true || (result && result.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${(result && result.error) || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

function testAsync(name, fn) {
    try {
        const result = fn();
        if (result && typeof result.then === 'function') {
            // Track; bookkeeping settles before exit (sync exit raced them).
            _pending.push(result.then(
                (r) => ({ name, r }),
                (e) => ({ name, r: { success: false, error: e.message } })
            ));
        } else {
            test(name, () => result);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

console.log('\n🪝 WEBHOOKS MODULE TESTS\n');

const webhooks = require(path.join(ROOT, 'lib', 'webhooks'));

test('webhooks module loads', () => !!webhooks);
test('webhooks has register function', () => typeof webhooks.register === 'function');
test('webhooks has verifySignature function', () => typeof webhooks.verifySignature === 'function');
test('webhooks has addFilter function', () => typeof webhooks.addFilter === 'function');
test('webhooks has matchFilter function', () => typeof webhooks.matchFilter === 'function');
test('webhooks has startServer function', () => typeof webhooks.startServer === 'function');
test('webhooks has send function', () => typeof webhooks.send === 'function');
test('webhooks has sendWebhook function', () => typeof webhooks.sendWebhook === 'function');

test('webhook: brain import wired (audit write no longer references undefined brain)', () => {
    // Regression pin (pass 33): the server handler used brain.write without
    // importing brain — every event logged '[Webhook] Brain log error: brain
    // is not defined'. Module load now fails loudly if the import vanishes.
    const fs = require('fs');
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'webhooks.js'), 'utf8');
    const hasRequire = /const brain = require\('\.\/brain'\);/.test(src);
    const hasWrite = /brain\.write\(/.test(src);
    if (!hasWrite) return 'brain.write usage disappeared (pin stale?)';
    if (!hasRequire) return 'brain import missing — audit write would throw again';
    return true;
});

// The probe addresses the socket it opened. A name would reintroduce the
// ::1-first resolver failure that made this suite look flaky for two runs.
test('the probe URL is built from server.address(), never from a name', () => {
    const v4 = httpAddr.url({ address: '127.0.0.1', family: 4, port: 5000 }, '/p');
    if (v4 !== 'http://127.0.0.1:5000/p') return { success: false, error: 'ipv4: ' + v4 };
    const wild = httpAddr.url({ address: '0.0.0.0', family: 4, port: 5001 }, '/p');
    if (wild !== 'http://127.0.0.1:5001/p') return { success: false, error: 'wildcard: ' + wild };
    const v6 = httpAddr.url({ address: '::1', family: 6, port: 5002 }, '/p');
    if (v6 !== 'http://[::1]:5002/p') return { success: false, error: 'ipv6 literal: ' + v6 };
    if (/localhost/.test(v4 + wild + v6)) return { success: false, error: 'a name crept back in' };
    return true;
});

// Live-server wire probe: register → startServer → signed POST →
// event handler fires with source/event/body; response reports handlers.
testAsync('webhook: signed POST emits webhook:<event> into the event system', () => {
    // (wave-4 repair, CI) CI went red here once with a bare "fetch failed" on a
    // docs-only commit. The port used to be derived from the pid (3991 + pid %
    // 100 unlinked from any allocation), so a neighbour in the same container
    // can answer instead of us, or hold the port between our listen and our
    // request. The probe binds an EPHEMERAL port now (0, read back from the
    // listening address) and retries ONCE on a wire-level failure: a real
    // broken wire fails both attempts, a stolen port fails one.
    const event = require(path.join(ROOT, 'lib', 'event'));
    const handlerKey = 'webhook:probe.ping';
    const name = 'probe-' + process.pid;
    let received = null;
    const handler = (data) => { received = data; };

    webhooks.register({ name, source: 'probe-src', eventKeyExpr: 'event', secret: 'pw-test' });

    const attempt = () => new Promise((resolve) => {
        received = null;
        event.on(handlerKey, handler);
        const server = webhooks.startServer(0);
        let settled = false;
        const finish = (r) => {
            if (settled) return;
            settled = true;
            event.off(handlerKey, handler);
            try { server.close(); } catch (e) { /* already closed */ }
            resolve(r);
        };
        server.on('error', () => finish('server port busy — environmental skip'));

        httpAddr.listening(server).then((addr) => {
            const body = JSON.stringify({ event: 'probe.ping', hello: 'world' });
            const sig = crypto.createHmac('sha256', 'pw-test').update(body).digest('hex');
            fetch(httpAddr.url(addr, '/' + name), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Signature-256': sig },
                body
            }).then((r) => r.json()).then((resp) => {
                setTimeout(() => {
                    if (resp.error) { finish({ success: false, error: 'HTTP error: ' + resp.error }); return; }
                    if (!received) { finish({ success: false, error: 'event never emitted (wire broken)' }); return; }
                    finish({
                        success: received.source === 'probe-src' && received.event === 'probe.ping' &&
                                 received.body && received.body.hello === 'world' &&
                                 typeof resp.handlers === 'number' && resp.handlers >= 1,
                        error: `payload mismatch: ${JSON.stringify(received).slice(0, 120)}`
                    });
                }, 120);
            }).catch((e) => finish({ success: false, error: e.message }));
        }, (e) => finish('server unavailable — environmental skip: ' + e.message));
    });

    return attempt().then((first) => {
        const wireFailure = first && typeof first === 'object' && /fetch failed/i.test(String(first.error || ''));
        return wireFailure ? attempt() : first;
    });
});

testAsync('webhook: invalid signature is rejected (401 path)', () => {
    return new Promise((resolve) => {
        const port = 4191 + (process.pid % 100);
        webhooks.register({ name: 'probe-bad-' + process.pid, source: 'probe-bad-src', eventKeyExpr: 'event', secret: 'right-secret' });
        const server = webhooks.startServer(port);
        let settled = false;
        const finish = (r) => { if (!settled) { settled = true; server.close(); resolve(r); } };
        server.on('error', () => finish('server port busy — environmental skip'));

        httpAddr.listening(server).then((addr) => {
            const body = JSON.stringify({ event: 'probe.ping' });
            const badSig = crypto.createHmac('sha256', 'WRONG').update(body).digest('hex');
            fetch(httpAddr.url(addr, `/probe-bad-${process.pid}`), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Signature-256': badSig },
                body
            }).then((r) => { finish({ success: r.status === 401, error: 'expected 401, got ' + r.status }); })
              .catch((e) => finish({ success: false, error: e.message }));
        }, (e) => finish('server unavailable — environmental skip: ' + e.message));
    });
});

// Settle async probes BEFORE exiting (a plain process.exit here raced them).
Promise.all(_pending).then((settled) => {
    for (const { name, r } of settled) {
        if (typeof r === 'string') { results.skipped++; console.log(`  ⊘ ${name}: ${r}`); continue; }
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    }
    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    if (results.skipped) console.log(`  Skipped: ${results.skipped}`);
    process.exit(results.failed > 0 ? 1 : 0);
});
