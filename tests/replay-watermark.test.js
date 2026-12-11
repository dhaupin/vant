#!/usr/bin/env node
/**
 * Replay watermark pins (stability/mesh #536).
 *
 * The complaint: the webhook dedupe pool is a SET, so it forgets. The capacity
 * fallback evicts the oldest half under a flood, the durable ledger drops rows
 * past the retention TTL, and a captured envelope replayed after either event
 * was ACCEPTED — with eviction attacker-driven by generating traffic.
 *
 * The fix is a watermark: one number per route (the highest freshness stamp
 * accepted), persisted next to the ledger. An envelope OLDER than the mark is
 * refused even when its signature was never seen, and after a restart.
 *
 * Pins:
 *   W1  an OLDER stamp with a never-seen signature is refused (the eviction
 *       shape: the pool would have accepted it). DISCRIMINATING — pre-fix the
 *       only check was the 5-minute window, so it answered ok:true.
 *   W2  the mark survives a restart: a CHILD process with the same store
 *       refuses the older envelope. DISCRIMINATING for the same reason.
 *   W3  the store round-trips and answers an empty store for junk (a cold
 *       start must never refuse honest traffic).
 *   W4  equal stamps are ACCEPTED (control against an over-tight `<=` rule:
 *       two envelopes can share one millisecond).
 *   W5  a future-dated stamp does not poison the mark (control: the intake
 *       tolerates skew, so the mark is capped at now).
 *   W6  honest in-order traffic is accepted end to end (control).
 *   W7  the ts-less policy: refused by default, accepted when the route is
 *       named in VANT_WEBHOOK_TSLESS_ALLOW, accepted for `*`.
 *   W8  the store is written 0600 (it names routes and their traffic times).
 *   W9  the mark is keyed per route AND declaring sender: a fresher event from
 *       sender B does not refuse sender A's older event, while the same
 *       sender's older event is still refused. DISCRIMINATING against a
 *       route-only key (the relay pack found this: one route, two senders).
 *
 * Run: node tests/replay-watermark.test.js
 */

'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { runNode } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-wm-'));
const LEDGER = path.join(SCRATCH, 'replay.json');
const WATERMARK = path.join(SCRATCH, 'watermark.json');

// Hermetic stores: never touch the workspace brain. Both overrides are read by
// the intake, so the child in W2 sees the same files.
process.env.VANT_WEBHOOK_REPLAY_LEDGER = LEDGER;
process.env.VANT_WEBHOOK_WATERMARK_LEDGER = WATERMARK;
delete process.env.VANT_WEBHOOK_TSLESS_ALLOW;

const webhooks = require(path.join(ROOT, 'lib', 'webhooks'));
const watermark = require(path.join(ROOT, 'lib', 'replay-watermark'));

const results = { passed: 0, failed: 0 };
const _pending = [];
let seq = 0;
const routeName = (tag) => `${tag}-${process.pid}-${++seq}`;

function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); return; }
    results.failed++; console.log(`  ✗ ${name}: ${err || 'assertion failed'}`);
}
function test(name, fn) {
    try {
        const r = fn();
        if (r && typeof r.then === 'function') return testAsync(name, () => r);
        if (r === true || (r && r.success)) report(name, true);
        else report(name, false, (r && r.error) || 'assertion failed');
    } catch (e) { report(name, false, e.message); }
}
function testAsync(name, fn) {
    let p;
    try { p = Promise.resolve(fn()); } catch (e) { report(name, false, e.message); return; }
    _pending.push(p.then(
        (x) => report(name, x === true || (x && x.success), (x && x.error) || 'assertion failed'),
        (e) => report(name, false, e.message)
    ));
}
const ok = (cond, error) => (cond ? true : { success: false, error });

// ---- W1: the eviction shape ------------------------------------------------

test('W1 a never-seen signature with an OLDER stamp is refused by the watermark', () => {
    const route = routeName('evict');
    const now = Date.now();
    const first = webhooks._replayCheck(route, { ts: now - 1000 }, 'sig-fresh');
    if (!first.ok) return { success: false, error: 'fresh envelope refused: ' + JSON.stringify(first) };
    // This signature was never delivered, so the dedupe pool cannot know it.
    // Its stamp is older than the mark: exactly what a captured envelope has.
    const replayed = webhooks._replayCheck(route, { ts: now - 60000 }, 'sig-never-seen');
    return ok(replayed.ok === false && replayed.code === 409 && /watermark/.test(replayed.error),
        `expected 409 watermark refusal, got ${JSON.stringify(replayed)}`);
});

test('W1b the same refusal applies to a header-stamped route', () => {
    const route = routeName('evict-hdr');
    const now = Date.now();
    const opts = (ts) => ({ timestampHeaderName: 'X-Slack-Request-Timestamp', timestampHeaderValue: String(Math.floor(ts / 1000)) });
    const first = webhooks._replayCheck(route, { event: 'probe' }, 'sig-h1', opts(now - 1000));
    if (!first.ok) return { success: false, error: 'fresh header refused: ' + JSON.stringify(first) };
    const replayed = webhooks._replayCheck(route, { event: 'probe' }, 'sig-h2', opts(now - 60000));
    return ok(replayed.ok === false && replayed.code === 409, `expected 409, got ${JSON.stringify(replayed)}`);
});

// ---- W2: survives a restart ------------------------------------------------

testAsync('W2 the mark survives a process restart (child refuses the older envelope)', async () => {
    const route = routeName('restart');
    const now = Date.now();
    const first = webhooks._replayCheck(route, { ts: now - 1000 }, 'sig-r1');
    if (!first.ok) return { success: false, error: 'fresh envelope refused: ' + JSON.stringify(first) };
    if (!fs.existsSync(WATERMARK)) return { success: false, error: 'no watermark store was written' };
    // A CHILD process has an empty in-memory mark and its own empty dedupe
    // pool: the only way it can refuse this envelope is the persisted store.
    const code = `
const webhooks = require(${JSON.stringify(path.join(ROOT, 'lib', 'webhooks'))});
const r = webhooks._replayCheck(${JSON.stringify(route)}, { ts: ${now - 60000} }, 'sig-child');
process.stdout.write(JSON.stringify(r));
`;
    const stdout = await runNode(code, {
        timeoutMs: 30000,
        env: {
            ...process.env,
            VANT_WEBHOOK_REPLAY_LEDGER: LEDGER,
            VANT_WEBHOOK_WATERMARK_LEDGER: WATERMARK,
            VANT_BRAIN: 'wm-restart-child'
        }
    });
    let verdict;
    try { verdict = JSON.parse(String(stdout).trim()); } catch (e) {
        return { success: false, error: 'child answered unparseable: ' + String(stdout).slice(0, 200) };
    }
    return ok(verdict.ok === false && verdict.code === 409 && /watermark/.test(verdict.error),
        `child (restart) accepted the older envelope: ${JSON.stringify(verdict)}`);
});

// ---- W3: store shape -------------------------------------------------------

test('W3 the store round-trips, and junk answers an empty store', () => {
    const file = path.join(SCRATCH, 'roundtrip.json');
    const store = watermark.emptyStore();
    watermark.advance(store, 'a', 1000, 2000);
    if (!watermark.persist(file, store)) return { success: false, error: 'persist refused a scratch path' };
    const back = watermark.load(file);
    if (watermark.mark(back, 'a') !== 1000) return { success: false, error: 'mark lost: ' + watermark.mark(back, 'a') };
    const junk = [
        'not json at all',
        '{"routes":"nope"}',
        '{"routes":{"a":"NaN","b":-5,"c":7}}'
    ];
    for (let i = 0; i < junk.length; i++) {
        const p = path.join(SCRATCH, `junk-${i}.json`);
        fs.writeFileSync(p, junk[i]);
        const loaded = watermark.load(p);
        if (watermark.mark(loaded, 'c') !== (i === 2 ? 7 : 0)) {
            return { success: false, error: `junk row ${i} mishandled: ${JSON.stringify(loaded)}` };
        }
    }
    return ok(watermark.mark(watermark.load(path.join(SCRATCH, 'absent.json')), 'a') === 0,
        'a missing store must answer an empty store');
});

// ---- W4/W5/W6: controls ----------------------------------------------------

test('W4 (control) two envelopes on the SAME millisecond stamp are accepted', () => {
    const route = routeName('same-ms');
    const now = Date.now();
    const a = webhooks._replayCheck(route, { ts: now }, 'sig-s1');
    const b = webhooks._replayCheck(route, { ts: now }, 'sig-s2');
    return ok(a.ok === true && b.ok === true,
        `an over-tight at-or-below rule would refuse the burst: ${JSON.stringify([a, b])}`);
});

test('W5 (control) a future-dated stamp does not poison the mark', () => {
    const route = routeName('skew');
    const now = Date.now();
    const future = webhooks._replayCheck(route, { ts: now + 4 * 60 * 1000 }, 'sig-future');
    if (!future.ok) return { success: false, error: 'in-window future stamp refused: ' + JSON.stringify(future) };
    const honest = webhooks._replayCheck(route, { ts: now + 500 }, 'sig-honest');
    return ok(honest.ok === true, `the future stamp refused an honest envelope: ${JSON.stringify(honest)}`);
});

test('W6 (control) honest in-order traffic is accepted and marked', () => {
    const route = routeName('inorder');
    const now = Date.now();
    for (let i = 0; i < 5; i++) {
        const r = webhooks._replayCheck(route, { ts: now - (5 - i) * 1000 }, `sig-in-${i}`);
        if (!r.ok) return { success: false, error: `envelope ${i} refused: ${JSON.stringify(r)}` };
    }
    const stored = watermark.load(WATERMARK);
    return ok(watermark.mark(stored, route) === now - 1000,
        `mark not persisted at the last stamp: ${watermark.mark(stored, route)}`);
});

// ---- W7: the ts-less policy ------------------------------------------------

test('W7 a ts-less envelope is refused by default and accepted when allow-listed', () => {
    const route = routeName('tsless');
    const before = process.env.VANT_WEBHOOK_TSLESS_ALLOW;
    try {
        delete process.env.VANT_WEBHOOK_TSLESS_ALLOW;
        const refused = webhooks._replayCheck(route, { hello: 'world' }, 'sig-tsless-1');
        if (!(refused.ok === false && refused.code === 401 && /VANT_WEBHOOK_TSLESS_ALLOW/.test(refused.error))) {
            return { success: false, error: 'default posture accepted a ts-less envelope: ' + JSON.stringify(refused) };
        }
        // Naming the route is the documented exception.
        process.env.VANT_WEBHOOK_TSLESS_ALLOW = `other-route,${route}`;
        const allowed = webhooks._replayCheck(route, { hello: 'world' }, 'sig-tsless-1');
        if (!allowed.ok) return { success: false, error: 'allow-listed route refused: ' + JSON.stringify(allowed) };
        const replay = webhooks._replayCheck(route, { hello: 'world' }, 'sig-tsless-1');
        if (!(replay.ok === false && replay.code === 409)) {
            return { success: false, error: 'allow-listed replay not refused: ' + JSON.stringify(replay) };
        }
        // `*` is the operator's escape hatch for a whole deployment.
        process.env.VANT_WEBHOOK_TSLESS_ALLOW = '*';
        const wildcard = webhooks._replayCheck(routeName('tsless-any'), { hello: 'world' }, 'sig-tsless-2');
        return ok(wildcard.ok === true, `wildcard allow-list refused: ${JSON.stringify(wildcard)}`);
    } finally {
        if (before === undefined) delete process.env.VANT_WEBHOOK_TSLESS_ALLOW;
        else process.env.VANT_WEBHOOK_TSLESS_ALLOW = before;
    }
});

// ---- W8: the store is operator context -------------------------------------

test('W8 the watermark store is written 0600', () => {
    const route = routeName('mode');
    const r = webhooks._replayCheck(route, { ts: Date.now() }, 'sig-mode');
    if (!r.ok) return { success: false, error: 'fresh envelope refused: ' + JSON.stringify(r) };
    const mode = fs.statSync(WATERMARK).mode & 0o777;
    return ok(mode === 0o600, `expected 0600, got 0${mode.toString(8)}`);
});

// ---- W9: one route, two senders, one clock each ----------------------------

test('W9 the mark is per route AND sender (one origin clock, never shared)', () => {
    const route = routeName('peers');
    const now = Date.now();
    // Sender B's clock runs 1s ahead of A's and arrives first.
    const orgB = webhooks._replayCheck(route, { from: 'peer-b', ts: now + 1000 }, 'sig-peer-b-1');
    if (!orgB.ok) return { success: false, error: 'sender B first event refused: ' + JSON.stringify(orgB) };
    // A's FIRST event is older than B's. A route-only key refuses it (the
    // pre-fix shape this pin discriminates); a per-sender key accepts it.
    const orgA = webhooks._replayCheck(route, { from: 'peer-a', ts: now }, 'sig-peer-a-1');
    if (!orgA.ok) return { success: false, error: 'sender B refused sender A traffic: ' + JSON.stringify(orgA) };
    // The same sender going backwards is the captured-envelope shape.
    const aBack = webhooks._replayCheck(route, { from: 'peer-a', ts: now - 500 }, 'sig-peer-a-2');
    if (!(aBack.ok === false && aBack.code === 409)) {
        return { success: false, error: 'a sender rewound its own clock and passed: ' + JSON.stringify(aBack) };
    }
    return ok(true, 'per-sender marks hold');
});

Promise.all(_pending).then(() => {
    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch (e) { /* scratch */ }
    process.exit(results.failed > 0 ? 1 : 0);
});
