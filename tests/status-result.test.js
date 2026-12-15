#!/usr/bin/env node
/**
 * (round 115) THE CLIENT MAPPING HELPER for a returned refusal.
 *
 * A returned refusal keeps HTTP 200 (decision, round 114), so a client that
 * reads only the status sees success. `lib/status-result.js` reads the result
 * object and answers the class the status table gives it:
 *   { refusal, code, status, message, detail }
 *
 * The browser has a mirror of the SHAPE rules in
 * `web/dashboard/src/lib/status-result.ts` (it cannot require lib/error.js).
 * S12 imports that file with Node's type stripping and checks both agree on
 * every shape, so the two cannot drift.
 *
 *   S1  { ok:false, code, error }      -> 4xx + catalogue sentence + detail
 *   S2  { error:<message>, code }      -> 4xx + sentence + detail
 *   S3  { error:'MCP_INPUT_INVALID' }  -> the schema-gate shape, error IS code
 *   S4  { cast:false, reason, code }   -> refusal with reason as detail
 *   S5  { error:<message> } no code    -> refusal, no class (500 fallback)
 *   S6  an unknown code                -> refusal, 500 fallback
 *   S7  a stated fault code            -> refusal, 500 generic
 *   S8  a plain success                -> not a refusal, 200
 *   S9  a degraded success             -> NOT a refusal (data beside error)
 *   S10 a batch answer (array)         -> NOT a refusal
 *   S11 explicit success with a note   -> NOT a refusal
 *   S12 the browser mirror agrees with the Node helper on every shape
 *
 * Run: node tests/status-result.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const { statusForResult } = require(path.join(ROOT, 'lib', 'status-result.js'));

let passed = 0, failed = 0;
const failures = [];
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

const SHAPES = [
    ['S1', { ok: false, workId: 'w1', code: 'E_TASK_ABSENT', error: 'work_assign requires a non-empty task string' },
        { refusal: true, code: 'E_TASK_ABSENT', status: 400, message: 'The request is not valid.', detail: 'work_assign requires a non-empty task string' }],
    ['S2', { error: 'Vote identity mismatch', code: 'E_IDENTITY_MISMATCH' },
        { refusal: true, code: 'E_IDENTITY_MISMATCH', status: 403, message: 'This operation is not permitted.', detail: 'Vote identity mismatch' }],
    ['S3', { error: 'MCP_INPUT_INVALID', tool: 'work_assign', problems: ['missing required param: task'] },
        { refusal: true, code: 'MCP_INPUT_INVALID', status: 400, message: 'The request is not valid.', detail: null }],
    ['S4', { cast: false, reason: 'identity_mismatch', code: 'E_IDENTITY_MISMATCH' },
        { refusal: true, code: 'E_IDENTITY_MISMATCH', status: 403, message: 'This operation is not permitted.', detail: 'identity_mismatch' }],
    ['S5', { error: 'Brain not found: nova' },
        { refusal: true, code: null, status: 500, message: 'Internal error', detail: 'Brain not found: nova' }],
    ['S6', { ok: false, code: 'E_NOT_A_REAL_CODE' },
        { refusal: true, code: 'E_NOT_A_REAL_CODE', status: 500, message: 'Internal error', detail: null }],
    ['S7', { ok: false, code: 'E_GRANTS_DENIED', error: 'ledger unreadable' },
        { refusal: true, code: 'E_GRANTS_DENIED', status: 500, message: 'Internal error', detail: 'ledger unreadable' }],
    ['S8', { ok: true, id: 'listing_1' },
        { refusal: false, code: null, status: 200, message: null, detail: null }],
    ['S9', { query: 'x', results: [], error: 'embed provider unavailable' },
        { refusal: false, code: null, status: 200, message: null, detail: null }],
    ['S10', [{ agent: 'a1', error: 'socket hang up' }, { ok: false, code: 'E_TASK_ABSENT' }],
        { refusal: false, code: null, status: 200, message: null, detail: null }],
    ['S11', { ok: true, error: 'a note that does not fail the call' },
        { refusal: false, code: null, status: 200, message: null, detail: null }],
    ['S12-control', { refused: true, code: 'E_RELAY_BAD_ORIGIN' },
        { refusal: true, code: 'E_RELAY_BAD_ORIGIN', status: 403, message: 'This operation is not permitted.', detail: null }],
    ['S12-control-2', { success: false, code: 'E_SAVE_REFUSED', error: 'Insights lock unavailable' },
        { refusal: true, code: 'E_SAVE_REFUSED', status: 409, message: 'The request conflicts with the current state.', detail: 'Insights lock unavailable' }],
    ['S12-control-3', null, { refusal: false, code: null, status: 200, message: null, detail: null }],
    ['S12-control-4', 'plain string', { refusal: false, code: null, status: 200, message: null, detail: null }]
];

for (const [id, input, want] of SHAPES) {
    test(id + ': ' + JSON.stringify(input).slice(0, 60), () => {
        assert.deepStrictEqual(statusForResult(input), want);
    });
}

(async () => {
    // S12: the browser mirror (TypeScript) agrees with the Node helper.
    const tsPath = path.join(ROOT, 'web', 'dashboard', 'src', 'lib', 'status-result.ts');
    let mirror = null;
    let loadErr = null;
    try {
        mirror = await import(pathToFileURL(tsPath).href);
    } catch (e) {
        loadErr = e;
    }
    test('S12: the browser mirror agrees with lib/status-result.js on every shape', () => {
        assert.ok(mirror && typeof mirror.refusalOf === 'function', 'cannot load the browser mirror: ' + (loadErr && loadErr.message));
        const bad = [];
        for (const [id, input] of SHAPES) {
            const js = statusForResult(input);
            const ts = mirror.refusalOf(input);
            if (js.refusal !== ts.refusal || js.code !== ts.code || js.detail !== ts.detail) {
                bad.push(id + ': js=' + JSON.stringify({ r: js.refusal, c: js.code, d: js.detail })
                    + ' ts=' + JSON.stringify(ts));
            }
        }
        assert.strictEqual(bad.length, 0, 'the browser mirror disagrees: ' + bad.join('; '));
    });

    console.log(`\n=== status-result helper: ${passed} passed, ${failed} failed ===\n`);
    if (failed) {
        console.log('Failures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
