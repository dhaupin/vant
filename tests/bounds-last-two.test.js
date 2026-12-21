#!/usr/bin/env node
/**
 * (vant#823) The last two unbounded containers: a journal that grew forever and
 * a nonce tracker that grew with the number of salts.
 *
 * `scripts/scan-bounds.js` carried them as KNOWN GAPS (reviewed, still
 * unbounded) after round 304 closed the other seven:
 *
 *   lib/encrypt.js  _nonceUsage - one counter per (key, pinned-salt) pair,
 *                   never evicted. A caller that pins a NEW salt per message
 *                   grew the map without ever approaching the per-key budget.
 *   lib/kernel.js   _journal   - append-only, `seq = length + 1`, one entry per
 *                   verb call for the process life.
 *
 * Both fixes REFUSE rather than FORGET, because the two obvious cheap fixes are
 * fail-open:
 *
 *   - evicting a nonce counter reads as 0 on the next message, which is exactly
 *     the nonce reuse the budget exists to prevent;
 *   - renumbering a compacted journal would give two different records the same
 *     `seq`, and `seq` is the kernel's record identity (`basis.at`).
 *
 * So the tracker refuses a NEW pair past its cap (ENCRYPT_NONCE_TRACKING_FULL,
 * 429, no Retry-After - a hard cap), and the journal becomes a WINDOW over a
 * continuous sequence (`_baseSeq` + `dropped`, `firstSeq`, `window`).
 *
 * DISCRIMINATION (measured in a throwaway clone): B1, B3, B4, B5 and B6 fail
 * against the pre-fix modules - the tracker accepts a third salt, the code is
 * not in the status table, the journal is unbounded, `census().dropped` is
 * undefined, and a basis dated before the window is accepted as dated-in. B2 is
 * the one control that holds both ways: an already-tracked salt kept working
 * before the fix too, and it must keep working after it.
 */
'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('bounds-kernel-' + process.pid);

const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));
const kernel = require(path.join(ROOT, 'lib', 'kernel'));
const errors = require(path.join(ROOT, 'lib', 'error'));

let passed = 0;
let failed = 0;
function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

function withEnv(key, value, fn) {
    const before = process.env[key];
    process.env[key] = value;
    try { return fn(); } finally {
        if (before === undefined) delete process.env[key];
        else process.env[key] = before;
    }
}

// ---- the nonce tracker -----------------------------------------------------
const S = (c) => c.repeat(32);

pin('B1 the nonce tracker refuses a NEW salt past its cap (it does not forget)', () => {
    withEnv('VANT_GCM_NONCE_TRACK_MAX', '2', () => {
        Encrypt.encrypt('x', 'k', { salt: S('a') });
        Encrypt.encrypt('x', 'k', { salt: S('b') });
        let refused = null;
        try { Encrypt.encrypt('x', 'k', { salt: S('c') }); } catch (e) { refused = e; }
        assert.ok(refused, 'a third distinct pinned-salt key was accepted past a cap of 2');
        assert.strictEqual(refused.code, 'ENCRYPT_NONCE_TRACKING_FULL');
        assert.strictEqual(refused.details.max, 2);
    });
});

pin('B2 an already-tracked salt keeps working past the cap (the cap is on NEW keys)', () => {
    withEnv('VANT_GCM_NONCE_TRACK_MAX', '2', () => {
        Encrypt.encrypt('x', 'k', { salt: S('a') });
        Encrypt.encrypt('x', 'k', { salt: S('a') });
        const usage = Encrypt.nonceUsage('k', S('a'));
        assert.ok(usage.used >= 2, 'the counter did not advance for an existing salt: ' + JSON.stringify(usage));
    });
});

pin('B3 control: the cap is 429 with NO Retry-After (waiting does not free a key)', () => {
    assert.strictEqual(errors.httpStatusFor(Object.assign(new Error('x'), { code: 'ENCRYPT_NONCE_TRACKING_FULL' })), 429);
    assert.strictEqual(errors.retryAfterFor({ code: 'ENCRYPT_NONCE_TRACKING_FULL' }, {}), null,
        'a hard cap must not send a Retry-After');
});

// ---- the kernel journal ----------------------------------------------------
pin('B4 the journal is a bounded window with a continuous sequence', () => {
    kernel._unwind();
    kernel.register({ name: 'bounds-probe', scope: 's', verbs: { census: () => [] } });
    const MAX = 10000;
    for (let i = 0; i < MAX + 50; i++) kernel.gate('census', 'bounds-probe', {});
    const c = kernel.census();
    assert.strictEqual(c.window, MAX, 'the live journal is not bounded: ' + c.window);
    assert.strictEqual(c.dropped, 51, 'the drop was not counted: ' + c.dropped);
    assert.strictEqual(c.entries, MAX + 51, 'entries no longer reports the count ever appended');
    assert.strictEqual(c.time.seq, MAX + 51, 'kernel time lost the true edge');
    const seqs = kernel.journal().map((e) => e.seq);
    assert.strictEqual(seqs[0], 52, 'the window does not start at the first surviving seq: ' + seqs[0]);
    assert.ok(seqs.every((s, i) => i === 0 || s === seqs[i - 1] + 1), 'the surviving seqs are not continuous');
    kernel._unwind();
});

pin('B5 a basis whose seq fell off the window is refused, not silently accepted', () => {
    kernel._unwind();
    kernel.register({ name: 'basis-probe', scope: 's', verbs: { census: () => [], attest: () => 'ok' } });
    for (let i = 0; i < 10000 + 20; i++) kernel.gate('census', 'basis-probe', {});
    let refused = null;
    try {
        kernel.gate('attest', 'basis-probe', { claim: 'c', basis: { at: 3 } });
    } catch (e) { refused = e; }
    assert.ok(refused, 'a basis dated before the window was accepted as dated-in');
    assert.strictEqual(refused.code, 'E_NO_DATE');
    // and a basis inside the window still attests
    const inside = kernel.gate('attest', 'basis-probe', { claim: 'c', basis: { at: kernel.time().seq } });
    assert.strictEqual(inside.ok, true, 'a basis inside the window was refused: ' + JSON.stringify(inside));
    assert.strictEqual(inside.result, 'ok');
    kernel._unwind();
});

pin('B6 control: a fresh kernel numbers from 1 and reports an empty window', () => {
    kernel._unwind();
    assert.deepStrictEqual(kernel.census().entries, 0);
    assert.strictEqual(kernel.census().dropped, 0);
    assert.strictEqual(kernel.census().firstSeq, null);
    assert.strictEqual(kernel.time().seq, 0);
    const reg = kernel.register({ name: 'fresh', scope: 's', verbs: { census: () => [] } });
    assert.strictEqual(reg.at, 1, 'the first register is not seq 1');
    kernel._unwind();
});

console.log('\n=== bounds: the last two containers: ' + passed + ' passed, ' + failed + ' failed ===');
process.exit(failed === 0 && passed > 0 ? 0 : 1);
