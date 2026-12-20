#!/usr/bin/env node
/**
 * vant#789 — a provider deferral is a wait, not a refusal.
 *
 * `lib/network.js` already classifies a GitHub secondary limit (403 +
 * Retry-After), a primary limit (403 + `x-ratelimit-remaining: 0`) and a
 * 429/503 as a DEFERRAL carrying `retryAfterSeconds`. Two things then threw
 * that away:
 *
 *   1. `GitProvider._requestJson` made exactly ONE attempt, so a retryable
 *      deferral was a hard failure at the moment the correct action is
 *      "wait, then repeat the same write".
 *   2. `classifyError` slept its local ladder (1s, 2s) and ignored the wait
 *      the server named, so even a caller using `_run` burned every attempt
 *      before the server would have accepted a retry.
 *
 * The pins also hold the other direction: a 5xx is NOT repeated inside the
 * door (the write may have landed), a permission 403 is NOT repeated, and a
 * wait longer than the ceiling surfaces with its number intact rather than
 * being slept through or retried early.
 */
'use strict';

const root = require('path').join(__dirname, '..');
const errors = require(root + '/lib/error');
const network = require(root + '/lib/network');
const rt = require(root + '/lib/remote-transport');
const { classifyError } = rt;
// A pre-fix tree has no serverWaitMs export; grading it as "always null" keeps
// the other pins runnable instead of crashing the suite at import time.
const serverWaitMs = typeof rt.serverWaitMs === 'function' ? rt.serverWaitMs : () => null;
const { GitHubProvider } = require(root + '/lib/connectors/github');

let pass = 0, fail = 0;
function pin(name, cond) {
    if (cond) { pass++; console.log('  ✓ ' + name); }
    else { fail++; console.log('  ✗ FAILED: ' + name); }
}

function deferral(seconds) {
    const err = new errors.VantError('HTTP 403', {
        code: 'NETWORK_HTTP_ERROR',
        retryable: true,
        details: { status: 403, deferral: 'retry-after' }
    });
    err.status = 403;
    err.retryAfterSeconds = seconds;
    return err;
}

function httpError(status, retryable) {
    const err = new errors.VantError(`HTTP ${status}`, { code: 'NETWORK_HTTP_ERROR', retryable });
    err.status = status;
    return err;
}

(async () => {
    console.log('\n=== provider deferral retry (vant#789) ===\n');

    // ---- 1. classifyError honours the server's clock -------------------
    const five = classifyError(deferral(5), 1);
    pin('a 5s server wait is slept, not the 1s local ladder', five.retryable === true && five.delayMs === 5000);
    pin('the deferral is reported to the caller', five.deferralMs === 5000);

    const hour = classifyError(deferral(3600), 1);
    pin('a wait past the ceiling is NOT retried early', hour.retryable === false && hour.delayMs === null);
    pin('a wait past the ceiling is reported with its number', hour.deferralMs === 3600000);

    const plain = classifyError(new errors.VantError('boom', { code: 'X', retryable: true }), 1);
    pin('no server hint keeps the exponential ladder (control)', plain.delayMs === 1000 && plain.deferralMs === undefined);
    pin('the ladder still multiplies (control)', classifyError(new errors.VantError('b', { code: 'X', retryable: true }), 2).delayMs === 2000);

    pin('serverWaitMs reads a whole-second wait', serverWaitMs({ retryAfterSeconds: 2 }) === 2000);
    pin('serverWaitMs ignores a missing/garbage wait', serverWaitMs({}) === null && serverWaitMs({ retryAfterSeconds: 'x' }) === null && serverWaitMs({ retryAfterSeconds: 0 }) === null);

    // ---- 2. the JSON door repeats a deferral once ----------------------
    const provider = new GitHubProvider({ type: 'github', owner: 'o', repo: 'r', token: 'x' });
    const realFetch = network.fetch;

    let calls = 0;
    network.fetch = async () => { calls++; if (calls === 1) throw deferral(1); return '{"ok":true}'; };
    const recovered = await provider._requestJson('https://api.github.com/repos/o/r', {}).catch(e => e);
    pin('a deferral is repeated and the retry succeeds', recovered && recovered.ok === true);
    pin('the repeat is exactly one extra attempt', calls === 2);

    // ---- 3. and only a deferral is repeated ---------------------------
    calls = 0;
    network.fetch = async () => { calls++; throw httpError(500, true); };
    const fiveHundred = await provider._requestJson('https://api.github.com/repos/o/r', {}).catch(e => e);
    pin('a 5xx is NOT repeated (the write may have landed)', calls === 1);
    pin('the 5xx still reaches the caller as retryable', fiveHundred.retryable === true && fiveHundred.status === 500);

    calls = 0;
    network.fetch = async () => { calls++; throw httpError(403, false); };
    const forbidden = await provider._requestJson('https://api.github.com/repos/o/r', {}).catch(e => e);
    pin('a permission 403 is NOT repeated', calls === 1);
    pin('the permission 403 stays permanent', forbidden.retryable === false);

    calls = 0;
    network.fetch = async () => { calls++; throw deferral(3600); };
    const longWait = await provider._requestJson('https://api.github.com/repos/o/r', {}).catch(e => e);
    pin('a wait past the ceiling is not slept through', calls === 1);
    pin('the surfaced error keeps its number and its reason',
        longWait.retryAfterSeconds === 3600 && longWait.details && longWait.details.deferral === 'retry-after');

    // ---- 4. the door's own deadline still works ----------------------
    network.fetch = () => new Promise(() => {});
    const slow = await provider._requestJson('https://api.github.com/repos/o/r', { timeoutMs: 60 }).catch(e => e);
    pin('a hung request still refuses NETWORK_TIMEOUT', slow.code === errors.CODES.NETWORK_TIMEOUT && slow.details.timeoutMs === 60);

    network.fetch = realFetch;

    console.log('\n=== provider-deferral-retry pins: ' + pass + ' passed, ' + fail + ' failed ===');
    process.exit(fail === 0 ? 0 : 1);
})().catch(e => {
    console.error('SUITE CRASH:', e && e.stack || e);
    process.exit(1);
});
