#!/usr/bin/env node
/**
 * (round 115, extended round 118) THE CLIENT MAPPING HELPER for a returned refusal.
 *
 * A returned refusal keeps HTTP 200 (decision, round 114), so a client that
 * reads only the status sees success. `lib/status-result.js` reads the result
 * object and answers the class the status table gives it:
 *   { refusal, code, status, message, detail, retryAfterSeconds }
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
 *   S13 (round 118) a msg-quota-style refusal -> ESCROW_LIMIT 429 + hint 1234
 *   S14 a market-list-style refusal -> RATE_LIMIT_EXCEEDED 429 + hint ceil(2.2)=3
 *   S15 a hint that is 0 / '5' / null -> null (only a finite number >= 1 counts)
 *   S16 a success with a hint          -> NOT a refusal, hint null
 *   S17 a degraded success with a hint -> NOT a refusal, hint null
 *   S18 { error, retryAfterSeconds } with no code and no data keys -> refusal
 *   S19 (round 122) { error, tool, available, isError:true } -> refusal (isError wins)
 *   S20 (round 122) the same shape without isError -> degraded success, not a refusal
 *       with code null, 500 fallback, hint 5 (retryAfterSeconds is a META key)
 *   S21 (round 123) an array of refused rows -> classifyRows gives each row its own
 *       status class, catalogue sentence and retry hint
 *   S22 mixed rows -> each row classified conservatively (success, refused,
 *       degraded error+data, null, code-only refusal, nested array row)
 *   S23 a non-array input -> one row with batch:false, same verdict as statusForResult
 *   S24 refused count and row indexes are exact for an array
 *   S12b (round 123) the browser mirror's refusalOf/classifyRows agree with Node
 *       on status, detail, hint, batch shape, refused count and row indexes
 *   S25 the mirror loader transpiles a synthetic .ts itself (the floor node
 *       20.19 has no type stripping, and the floor lane runs the full wall)
 *
 * Run: node tests/status-result.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const { statusForResult, classifyRows } = require(path.join(ROOT, 'lib', 'status-result.js'));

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

async function atest(name, fn) {
    try {
        await fn();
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
        { refusal: true, code: 'E_TASK_ABSENT', status: 400, message: 'The request is not valid.', detail: 'work_assign requires a non-empty task string', retryAfterSeconds: null }],
    ['S2', { error: 'Vote identity mismatch', code: 'E_IDENTITY_MISMATCH' },
        { refusal: true, code: 'E_IDENTITY_MISMATCH', status: 403, message: 'This operation is not permitted.', detail: 'Vote identity mismatch', retryAfterSeconds: null }],
    ['S3', { error: 'MCP_INPUT_INVALID', tool: 'work_assign', problems: ['missing required param: task'] },
        { refusal: true, code: 'MCP_INPUT_INVALID', status: 400, message: 'The request is not valid.', detail: null, retryAfterSeconds: null }],
    ['S4', { cast: false, reason: 'identity_mismatch', code: 'E_IDENTITY_MISMATCH' },
        { refusal: true, code: 'E_IDENTITY_MISMATCH', status: 403, message: 'This operation is not permitted.', detail: 'identity_mismatch', retryAfterSeconds: null }],
    ['S5', { error: 'Brain not found: nova' },
        { refusal: true, code: null, status: 500, message: 'Internal error', detail: 'Brain not found: nova', retryAfterSeconds: null }],
    ['S6', { ok: false, code: 'E_NOT_A_REAL_CODE' },
        { refusal: true, code: 'E_NOT_A_REAL_CODE', status: 500, message: 'Internal error', detail: null, retryAfterSeconds: null }],
    ['S7', { ok: false, code: 'E_GRANTS_DENIED', error: 'ledger unreadable' },
        { refusal: true, code: 'E_GRANTS_DENIED', status: 500, message: 'Internal error', detail: 'ledger unreadable', retryAfterSeconds: null }],
    ['S8', { ok: true, id: 'listing_1' },
        { refusal: false, code: null, status: 200, message: null, detail: null, retryAfterSeconds: null }],
    ['S9', { query: 'x', results: [], error: 'embed provider unavailable' },
        { refusal: false, code: null, status: 200, message: null, detail: null, retryAfterSeconds: null }],
    ['S10', [{ agent: 'a1', error: 'socket hang up' }, { ok: false, code: 'E_TASK_ABSENT' }],
        { refusal: false, code: null, status: 200, message: null, detail: null, retryAfterSeconds: null }],
    ['S11', { ok: true, error: 'a note that does not fail the call' },
        { refusal: false, code: null, status: 200, message: null, detail: null, retryAfterSeconds: null }],
    ['S12-control', { refused: true, code: 'E_RELAY_BAD_ORIGIN' },
        { refusal: true, code: 'E_RELAY_BAD_ORIGIN', status: 403, message: 'This operation is not permitted.', detail: null, retryAfterSeconds: null }],
    ['S12-control-2', { success: false, code: 'E_SAVE_REFUSED', error: 'Insights lock unavailable' },
        { refusal: true, code: 'E_SAVE_REFUSED', status: 409, message: 'The request conflicts with the current state.', detail: 'Insights lock unavailable', retryAfterSeconds: null }],
    ['S12-control-3', null, { refusal: false, code: null, status: 200, message: null, detail: null, retryAfterSeconds: null }],
    ['S12-control-4', 'plain string', { refusal: false, code: null, status: 200, message: null, detail: null, retryAfterSeconds: null }],
    ['S13', { error: 'Escrow quota exceeded for: conv_1', code: 'ESCROW_LIMIT', retryAfterSeconds: 1234 },
        { refusal: true, code: 'ESCROW_LIMIT', status: 429, message: 'Too many requests. Retry later.', detail: 'Escrow quota exceeded for: conv_1', retryAfterSeconds: 1234 }],
    ['S14', { error: 'Rate limit exceeded', code: 'RATE_LIMIT_EXCEEDED', retryAfterSeconds: 2.2 },
        { refusal: true, code: 'RATE_LIMIT_EXCEEDED', status: 429, message: 'Too many requests. Retry later.', detail: 'Rate limit exceeded', retryAfterSeconds: 3 }],
    ['S15a', { ok: false, code: 'ESCROW_LIMIT', retryAfterSeconds: 0 },
        { refusal: true, code: 'ESCROW_LIMIT', status: 429, message: 'Too many requests. Retry later.', detail: null, retryAfterSeconds: null }],
    ['S15b', { ok: false, code: 'ESCROW_LIMIT', retryAfterSeconds: '5' },
        { refusal: true, code: 'ESCROW_LIMIT', status: 429, message: 'Too many requests. Retry later.', detail: null, retryAfterSeconds: null }],
    ['S15c', { ok: false, code: 'ESCROW_LIMIT', retryAfterSeconds: null },
        { refusal: true, code: 'ESCROW_LIMIT', status: 429, message: 'Too many requests. Retry later.', detail: null, retryAfterSeconds: null }],
    ['S16', { ok: true, id: 'listing_1', retryAfterSeconds: 9 },
        { refusal: false, code: null, status: 200, message: null, detail: null, retryAfterSeconds: null }],
    ['S17', { query: 'x', results: [], error: 'embed failed', retryAfterSeconds: 3 },
        { refusal: false, code: null, status: 200, message: null, detail: null, retryAfterSeconds: null }],
    ['S18', { error: 'x', retryAfterSeconds: 5 },
        { refusal: true, code: null, status: 500, message: 'Internal error', detail: 'x', retryAfterSeconds: 5 }],
    ['S19', { error: 'not found', tool: 'nope', available: ['a'], isError: true },
        { refusal: true, code: null, status: 500, message: 'Internal error', detail: 'not found', retryAfterSeconds: null }],
    ['S20', { error: 'not found', tool: 'nope', available: ['a'] },
        { refusal: false, code: null, status: 200, message: null, detail: null, retryAfterSeconds: null }]
];

for (const [id, input, want] of SHAPES) {
    test(id + ': ' + JSON.stringify(input).slice(0, 60), () => {
        assert.deepStrictEqual(statusForResult(input), want);
    });
}

test('S21: an array of refused rows gives each row its own class and retry hint', () => {
    const out = classifyRows([
        { error: 'Rate limit exceeded', code: 'RATE_LIMIT_EXCEEDED', retryAfterSeconds: 5 },
        { error: 'Listing not found', code: 'NOT_FOUND' }
    ]);
    assert.strictEqual(out.batch, true, 'array input must be batch:true');
    assert.strictEqual(out.total, 2);
    assert.strictEqual(out.refused, 2);
    assert.deepStrictEqual(out.rows, [
        { index: 0, refusal: true, code: 'RATE_LIMIT_EXCEEDED', status: 429,
            message: 'Too many requests. Retry later.', detail: 'Rate limit exceeded', retryAfterSeconds: 5 },
        { index: 1, refusal: true, code: 'NOT_FOUND', status: 404,
            message: 'The requested record was not found.', detail: 'Listing not found', retryAfterSeconds: null }
    ]);
});

test('S22: mixed rows keep the conservative answer per row', () => {
    const out = classifyRows([
        { ok: true, id: 'l1' },
        { ok: false, code: 'ESCROW_LIMIT', retryAfterSeconds: 12 },
        { query: 'x', results: [], error: 'embed down' },
        null,
        { error: 'MCP_INPUT_INVALID', tool: 'x', problems: ['missing'] },
        [{ ok: false, code: 'NOT_FOUND' }]
    ]);
    assert.strictEqual(out.batch, true);
    assert.strictEqual(out.total, 6);
    assert.strictEqual(out.refused, 2, 'only the two refused rows count; got ' + out.refused);
    assert.deepStrictEqual(out.rows.map((r) => r.index), [0, 1, 2, 3, 4, 5]);
    assert.deepStrictEqual(out.rows[0], {
        index: 0, refusal: false, code: null, status: 200, message: null, detail: null, retryAfterSeconds: null
    });
    assert.deepStrictEqual(out.rows[1], {
        index: 1, refusal: true, code: 'ESCROW_LIMIT', status: 429,
        message: 'Too many requests. Retry later.', detail: null, retryAfterSeconds: 12
    });
    assert.strictEqual(out.rows[2].refusal, false, 'a degraded row with data beside error is not a refusal');
    assert.strictEqual(out.rows[2].status, 200);
    assert.strictEqual(out.rows[3].refusal, false, 'a null row is not a refusal');
    assert.deepStrictEqual(out.rows[4], {
        index: 4, refusal: true, code: 'MCP_INPUT_INVALID', status: 400,
        message: 'The request is not valid.', detail: null, retryAfterSeconds: null
    });
    assert.strictEqual(out.rows[5].refusal, false, 'a nested array row stays not-refusal');
    assert.strictEqual(out.rows[5].status, 200);
});

test('S23: a non-array input is one row with batch:false and matches statusForResult', () => {
    const input = { error: 'Vote identity mismatch', code: 'E_IDENTITY_MISMATCH' };
    const out = classifyRows(input);
    assert.strictEqual(out.batch, false);
    assert.strictEqual(out.total, 1);
    assert.strictEqual(out.refused, 1);
    assert.deepStrictEqual(out.rows[0], Object.assign({ index: 0 }, statusForResult(input)));
});

test('S24: refused count and row indexes are exact for an array', () => {
    const out = classifyRows([
        { ok: true },
        { ok: false, code: 'ESCROW_LIMIT' },
        null,
        { error: 'x', code: 'NOT_FOUND' }
    ]);
    assert.deepStrictEqual(out.rows.map((r) => r.index), [0, 1, 2, 3]);
    assert.strictEqual(out.refused, 2);
    assert.deepStrictEqual(out.rows.filter((r) => r.refusal).map((r) => r.index), [1, 3]);
});

/**
 * Load a TypeScript browser mirror on ANY supported node. Importing a `.ts`
 * file relies on type stripping, which node added in 22.18 - the floor lane
 * runs this suite on 20.19 and answered `Unknown file extension ".ts"`. The
 * tree carries `typescript` (a devDependency `npm ci` installs), so transpile
 * the mirror and its relative imports into a temp dir and import from there.
 * The pin keeps measuring the mirror on the floor instead of skipping there.
 */
async function importTypeScript(entry) {
    let ts = null;
    try { ts = require('typescript'); } catch (e) { /* no devDeps: let the runtime try */ }
    if (!ts) return import(pathToFileURL(entry).href);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-mirror-'));
    const emit = (abs) => {
        const outName = path.basename(abs).replace(/\.ts$/, '.mjs');
        if (fs.existsSync(path.join(dir, outName))) return outName;
        const compiled = ts.transpileModule(fs.readFileSync(abs, 'utf8'), {
            fileName: abs,
            compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
        }).outputText;
        const rewritten = compiled.replace(
            /(from\s+['"])(\.{1,2}\/[^'"]+?)\.ts(['"])/g,
            (m, pre, spec, post) => {
                const sibling = path.resolve(path.dirname(abs), spec + '.ts');
                return pre + './' + emit(sibling) + post;
            });
        fs.writeFileSync(path.join(dir, outName), rewritten);
        return outName;
    };

    try {
        const outName = emit(entry);
        return await import(pathToFileURL(path.join(dir, outName)).href);
    } finally {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
}

(async () => {
    await atest('S25: the mirror loader transpiles a synthetic .ts (the floor node has no type stripping)', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-mirror-pin-'));
        const file = path.join(dir, 'shape.ts');
        fs.writeFileSync(file, 'export interface Row { ok: boolean }\nexport function verdict(r: Row): string { return r.ok ? "ok" : "no"; }\n');
        const mod = await importTypeScript(file);
        assert.strictEqual(mod.verdict({ ok: false }), 'no');
        fs.rmSync(dir, { recursive: true, force: true });
    });

    // S12: the browser mirror (TypeScript) agrees with the Node helper.
    const tsPath = path.join(ROOT, 'web', 'dashboard', 'src', 'lib', 'status-result.ts');
    let mirror = null;
    let loadErr = null;
    try {
        mirror = await importTypeScript(tsPath);
    } catch (e) {
        loadErr = e;
    }
    test('S12: the browser mirror agrees with lib/status-result.js on every shape', () => {
        assert.ok(mirror && typeof mirror.refusalOf === 'function', 'cannot load the browser mirror: ' + (loadErr && loadErr.message));
        const bad = [];
        for (const [id, input] of SHAPES) {
            const js = statusForResult(input);
            const ts = mirror.refusalOf(input);
            if (js.refusal !== ts.refusal || js.code !== ts.code || js.status !== ts.status
                || js.detail !== ts.detail || js.retryAfterSeconds !== ts.retryAfterSeconds) {
                bad.push(id + ': js=' + JSON.stringify({ r: js.refusal, c: js.code, s: js.status, d: js.detail, h: js.retryAfterSeconds })
                    + ' ts=' + JSON.stringify(ts));
            }
        }
        assert.strictEqual(bad.length, 0, 'the browser mirror disagrees: ' + bad.join('; '));
    });

    test('S12b: the browser classifyRows agrees with Node on arrays, mixed rows and single values', () => {
        assert.ok(mirror && typeof mirror.classifyRows === 'function', 'the browser mirror has no classifyRows');
        const mixed = [
            { ok: true, id: 'l1' },
            { error: 'Rate limit exceeded', code: 'RATE_LIMIT_EXCEEDED', retryAfterSeconds: 5 },
            { query: 'x', results: [], error: 'embed down' },
            null,
            { error: 'MCP_INPUT_INVALID', tool: 'x', problems: ['missing'] },
            [{ ok: false, code: 'NOT_FOUND' }]
        ];
        const cases = [
            SHAPES.find(([id]) => id === 'S10')[1],
            mixed,
            { error: 'Vote identity mismatch', code: 'E_IDENTITY_MISMATCH' },
            null
        ];
        const bad = [];
        for (const input of cases) {
            const js = classifyRows(input);
            const ts = mirror.classifyRows(input);
            if (js.batch !== ts.batch || js.total !== ts.total || js.refused !== ts.refused
                || js.rows.length !== ts.rows.length) {
                bad.push('summary js=' + JSON.stringify({ b: js.batch, t: js.total, r: js.refused })
                    + ' ts=' + JSON.stringify({ b: ts.batch, t: ts.total, r: ts.refused }));
                continue;
            }
            for (let i = 0; i < js.rows.length; i++) {
                const a = js.rows[i], b = ts.rows[i];
                if (a.index !== b.index || a.refusal !== b.refusal || a.code !== b.code
                    || a.status !== b.status || a.detail !== b.detail
                    || a.retryAfterSeconds !== b.retryAfterSeconds) {
                    bad.push('row ' + i + ' js=' + JSON.stringify(a) + ' ts=' + JSON.stringify(b));
                }
            }
        }
        assert.strictEqual(bad.length, 0, 'the browser classifyRows disagrees: ' + bad.join('; '));
    });

    console.log(`\n=== status-result helper: ${passed} passed, ${failed} failed ===\n`);
    if (failed) {
        console.log('Failures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
