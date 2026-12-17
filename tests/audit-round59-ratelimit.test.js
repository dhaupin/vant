/**
 * Round 59 - the rate limit that never limited anything.
 *
 * gate.checkRateLimit required qos.check(), a member lib/qos.js has never
 * exported (its lazy surface is QoS/RateLimiter/CircuitBreaker/Bulkhead/
 * Throttler/Debouncer plus the concurrency counters). Every call therefore took
 * the "no usable limiter" branch and answered { allowed: true }: trust:record
 * (20/min), market:list (10/min) and market:bid (5/min) were unlimited, and a
 * limiter that failed to load allowed too - fail-open by construction.
 *
 * Pins:
 *   R1  the cap is real: call limit+1 refuses, typed, with a retry hint
 *   R2  keys are independent buckets, not one shared quota
 *   R3  the window slides: after the window passes the same key allows again
 *   R4  an injected limiter without check() refuses typed AND the refusal sticks
 *   R5  an injected limiter that throws refuses typed, never allows
 *   R6  an injected limiter that answers no verdict refuses (silence is not consent)
 *   R7  an injected limiter that answers allowed=false is passed through
 *   R8  a blank key and a non-positive limit refuse typed
 *   R9  no raw throw new Error( in lib/ (primitives bootstrap lines excepted)
 *
 * Run: node tests/audit-round59-ratelimit.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
process.env.VANT_GATE_QUIET = '1';

const gate = require('../lib/gate');

let passed = 0;
let failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message));
        console.log('  \u2717 ' + name + ': ' + (e && e.message));
    }
}

function eq(actual, expected, what) {
    if (actual !== expected) {
        throw new Error((what || 'value') + ' = ' + JSON.stringify(actual) + ', expected ' + JSON.stringify(expected));
    }
}

// A tolerant reset on purpose: pre-fix this module has no window state to
// clear, and the pins must then fail on the REAL bug (a limit that never
// refuses), not on the missing seam.
function reset() {
    if (typeof gate._resetRateLimitWindows === 'function') gate._resetRateLimitWindows();
}

console.log('\n=== round 59 rate limit ===');

check('R1 a real cap: the (limit+1)th call refuses, typed, with a retry hint', () => {
    reset();
    for (let i = 1; i <= 3; i++) {
        const ok = gate.checkRateLimit('pin:r1:agent', 3);
        eq(ok.allowed, true, 'call ' + i + '.allowed');
        eq(ok.remaining, 3 - i, 'call ' + i + '.remaining');
    }
    const denied = gate.checkRateLimit('pin:r1:agent', 3);
    eq(denied.allowed, false, 'fourth.allowed');
    eq(denied.refused, true, 'fourth.refused');
    eq(denied.code, 'RATE_LIMIT_EXCEEDED', 'fourth.code');
    eq(denied.limit, 3, 'fourth.limit');
    eq(denied.retryAfterMs > 0, true, 'fourth.retryAfterMs > 0');
    // Still refused, and the count does not grow past the cap.
    const again = gate.checkRateLimit('pin:r1:agent', 3);
    eq(again.allowed, false, 'fifth.allowed');
});

check('R2 separate keys are separate buckets', () => {
    reset();
    for (let i = 0; i < 2; i++) gate.checkRateLimit('pin:r2:a', 2);
    eq(gate.checkRateLimit('pin:r2:a', 2).allowed, false, 'a exhausted');
    eq(gate.checkRateLimit('pin:r2:b', 2).allowed, true, 'b unaffected by a');
});

check('R3 the window slides: the same key allows again after it passes', () => {
    reset();
    const realNow = Date.now;
    let fake = 1000000;
    Date.now = () => fake;
    try {
        for (let i = 0; i < 2; i++) gate.checkRateLimit('pin:r3', 2);
        eq(gate.checkRateLimit('pin:r3', 2).allowed, false, 'inside window');
        fake += 60001; // past RATE_WINDOW_MS
        eq(gate.checkRateLimit('pin:r3', 2).allowed, true, 'after window');
    } finally {
        Date.now = realNow;
    }
});

check('R4 an injected limiter without check() refuses typed and the refusal sticks', () => {
    reset();
    const first = gate.checkRateLimit('pin:r4', 5, { qos: {} });
    eq(first.allowed, false, 'allowed');
    eq(first.code, 'GATE_RATE_LIMIT_UNAVAILABLE', 'code');
    eq(/no check\(\)/.test(first.error || ''), true, 'error names the missing member: ' + first.error);
    const memo = gate._rateLimitLoadError();
    eq(!!memo, true, 'memo set');
    eq(memo.code, 'GATE_RATE_LIMIT_UNAVAILABLE', 'memo.code');
    // The unusable limiter must not become usable by calling again without it.
    const later = gate.checkRateLimit('pin:r4:later', 5);
    eq(later.allowed, false, 'later.allowed');
    eq(later.code, 'GATE_RATE_LIMIT_UNAVAILABLE', 'later.code');
});

check('R5 an injected limiter that throws refuses typed', () => {
    reset();
    const verdict = gate.checkRateLimit('pin:r5', 5, {
        qos: { check() { throw new Error('qos exploded'); } }
    });
    eq(verdict.allowed, false, 'allowed');
    eq(typeof verdict.code, 'string', 'code');
    eq(/qos exploded/.test(verdict.error || ''), true, 'error carries the reason');
    eq(!!gate._rateLimitLoadError(), true, 'memo set after the throw');
});

check('R6 an injected limiter that answers no verdict refuses', () => {
    reset();
    const verdict = gate.checkRateLimit('pin:r6', 5, { qos: { check() { return undefined; } } });
    eq(verdict.allowed, false, 'allowed');
    eq(verdict.code, 'GATE_RATE_LIMIT_UNAVAILABLE', 'code');
});

check('R7 an injected limiter that denies is honoured verbatim', () => {
    reset();
    const verdict = gate.checkRateLimit('pin:r7', 5, {
        qos: { check() { return { allowed: false, code: 'CUSTOM_DENY', error: 'nope' }; } }
    });
    eq(verdict.allowed, false, 'allowed');
    eq(verdict.code, 'CUSTOM_DENY', 'code');
    const allowed = gate.checkRateLimit('pin:r7', 5, { qos: { check() { return { allowed: true }; } } });
    eq(allowed.allowed, true, 'allowed verdict passes through');
    eq(gate._rateLimitLoadError(), null, 'a working limiter clears the memo');
});

check('R8 a blank key or a non-positive limit refuses typed', () => {
    reset();
    const blank = gate.checkRateLimit('', 5);
    eq(blank.allowed, false, 'blank.allowed');
    eq(blank.code, 'GATE_RATE_LIMIT_INPUT_INVALID', 'blank.code');
    for (const bad of [0, -1, NaN, '5', undefined]) {
        const v = gate.checkRateLimit('pin:r8', bad);
        eq(v.allowed, false, 'limit ' + String(bad) + '.allowed');
        eq(v.code, 'GATE_RATE_LIMIT_INPUT_INVALID', 'limit ' + String(bad) + '.code');
    }
});

check('R9 no raw throw new Error( reintroduced in lib/', () => {
    let out = '';
    try {
        out = execFileSync('grep', ['-rn', 'throw new Error(', 'lib/', '--include=*.js'],
            { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    } catch (e) { out = e.stdout || ''; }
    // Vendored files are exempt on CLOSED terms (see VENDOR.json): a copied
    // upstream body stays as copied, and an UNDECLARED file under lib/vendor/
    // is still an offender.
    const VENDORED = new Set((() => {
        const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'lib/vendor/mycelium/VENDOR.json'), 'utf8'));
        return (manifest.files || []).map((row) =>
            path.relative(ROOT, path.resolve(ROOT, 'lib/vendor/mycelium', row.local)).split(path.sep).join('/'));
    })());
    const offenders = out.split('\n').filter(Boolean).filter(l => !VENDORED.has(l.split(':')[0])).filter(l => !(l.startsWith('lib/primitives.js') && (
        l.includes("throw new Error('atomicWriteFile: filePath required')")
        || l.includes('throw new Error(`atomicWriteFile: cannot resolve ')
        || l.includes("throw new Error('readFileSync: filePath required')")
    )));
    eq(offenders.length, 0, 'raw throws: ' + offenders.slice(0, 3).join(' | '));
});

console.log('\n=== round 59 rate limit: ' + passed + ' passed, ' + failed + ' failed ===');
if (failed) {
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
