#!/usr/bin/env node
/**
 * (round 122) CLI REFUSAL CONTRACT: a refused tool call prints its mapped
 * status class and wait, and exits non-zero; a thrown refusal maps the same
 * way instead of crashing raw or leaving rc 0.
 *
 * PINS:
 *   X1  bin/trust.js returned refusals: a hinted 429 refusal prints
 *       `[RATE_LIMIT_EXCEEDED 429] (retry after 30s)`; a no-hint refusal
 *       prints `[VALIDATION_FAILED 400]` with no retry text; a thrown
 *       E_STATE_READ prints `[E_STATE_READ 500]` and exits 1; normal work
 *       still exits 0.
 *   X2  bin/market.js `trade <missing> <buyer>` exits 1, keeps the JSON on
 *       stdout, and names `[NOT_FOUND 404]` on stderr with no invented wait;
 *       `get <missing>` exits 1, keeps the JSON, and prints
 *       `Market refused: Listing not found [NOT_FOUND 404]`;
 *       `stats` control exits 0.
 *   X3  bin/api.js `call market_get` (schema refusal) exits 1 and prints
 *       `MCP_INPUT_INVALID 400` + the problem on stderr; an unknown tool
 *       (isError, no code) still exits 1; `routes` control exits 0.
 *   X4  formatRefusal() unit pins + statusForResult() shape unchanged.
 *   X5  bin/api.js `status` with no API key: the thrown AUTH_DENIED maps to
 *       `[AUTH_DENIED 401]` and exits 1 (used to dump the error and exit 0);
 *       with a key configured it works and exits 0.
 *
 * The trust refusals use a temp NODE_OPTIONS=--require preload that replaces
 * mcp.execute's answer; the CLI code under test is the real bin/trust.js.
 * Children run through tests/_child.spawnCollect with a deadline.
 *
 * Run: node tests/cli-refusal-status.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const nodeAssert = require('assert');

const { spawnCollect } = require('./_child');
const SCRATCH = require('./scratch-brain').scratchBrain('r122cli-' + process.pid.toString(36));

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin');

let passed = 0;
let failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

function childEnv(extra = {}) {
    const env = {
        ...process.env,
        VANT_BRAIN: SCRATCH,
        VANT_ALLOW_SCRATCH_BRAIN: '1',
        VANT_GATE_QUIET: '1',
        VANT_BRAIN_QUIET: '1',
        ...extra
    };
    // Inherited auth keys would hide the no-key AUTH_DENIED pin.
    if (!('VANT_API_KEY' in extra)) delete env.VANT_API_KEY;
    if (!('VANT_AUTH_KEY' in extra)) delete env.VANT_AUTH_KEY;
    if (!('VANT_MCP_API_KEY' in extra)) delete env.VANT_MCP_API_KEY;
    return env;
}

/** Run a bin, answering its verdict even on a non-zero exit. */
async function run(file, argv, opts = {}) {
    try {
        const r = await spawnCollect(process.execPath, [path.join(BIN, file), ...argv], {
            cwd: ROOT,
            env: childEnv(opts.env || {}),
            timeoutMs: opts.timeoutMs || 60000,
            label: file
        });
        return { code: 0, out: r.stdout, err: r.stderr };
    } catch (e) {
        if (e && e.timedOut) throw new Error(file + ' exceeded its deadline');
        return { code: e && e.code, out: (e && e.stdout) || '', err: (e && e.stderr) || '' };
    }
}

async function main() {
    console.log('\n=== CLI refusal contract (round 122): pins ===\n');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r122-cli-'));
    const stubPath = path.join(tmpDir, 'mcp-stub.js');
    fs.writeFileSync(stubPath, [
        "const path = require('path');",
        "const mcp = require(path.join(process.cwd(), 'lib', 'mcp'));",
        "const mode = process.env.R122_MCP_STUB || 'hint';",
        "mcp.execute = async function () {",
        "    if (mode === 'throw') {",
        "        const e = new Error('trust ledger unreadable');",
        "        e.code = 'E_STATE_READ';",
        "        throw e;",
        "    }",
        "    if (mode === 'plain') return { error: 'Validation failed: bad input', code: 'VALIDATION_FAILED' };",
        "    return { error: 'Rate limit exceeded', code: 'RATE_LIMIT_EXCEEDED', retryAfterSeconds: 30 };",
        "};",
        ""
    ].join('\n'));

    try {
        // ------------------------------------------------------------ X4 unit
        await check('X4: formatRefusal shapes + statusForResult fields unchanged', async () => {
            const sr = require(path.join(ROOT, 'lib', 'status-result'));
            assert(typeof sr.formatRefusal === 'function', 'formatRefusal is not exported');
            nodeAssert.strictEqual(
                sr.formatRefusal({ refusal: true, code: 'RATE_LIMIT_EXCEEDED', status: 429, retryAfterSeconds: 30 }),
                '[RATE_LIMIT_EXCEEDED 429] (retry after 30s)');
            nodeAssert.strictEqual(
                sr.formatRefusal({ refusal: true, code: null, status: 500, retryAfterSeconds: null }),
                '[no code 500]');
            nodeAssert.strictEqual(
                sr.formatRefusal({ refusal: true, code: 'VALIDATION_FAILED', status: 400, retryAfterSeconds: 0 }),
                '[VALIDATION_FAILED 400]', 'zero must not produce a retry hint');
            nodeAssert.strictEqual(
                sr.formatRefusal({ refusal: true, code: 'ESCROW_DENIED', status: 429, retryAfterSeconds: null }),
                '[ESCROW_DENIED 429]', 'null must not produce a retry hint');
            nodeAssert.strictEqual(
                sr.formatRefusal({ refusal: true, code: 'ESCROW_DENIED', status: 429, retryAfterSeconds: '30' }),
                '[ESCROW_DENIED 429]', 'non-numeric hint must not produce a retry hint');
            nodeAssert.strictEqual(
                sr.formatRefusal({ refusal: true, code: 'RATE_LIMIT_EXCEEDED', status: 429, retryAfterSeconds: 2.2 }),
                '[RATE_LIMIT_EXCEEDED 429] (retry after 3s)');
            nodeAssert.strictEqual(sr.formatRefusal({ code: 'NOT_FOUND' }), '[NOT_FOUND 404]',
                'status omitted should read the table for the code');
            const v = sr.statusForResult({ error: 'Rate limit exceeded', code: 'RATE_LIMIT_EXCEEDED', retryAfterSeconds: 5 });
            nodeAssert.strictEqual(v.retryAfterSeconds, 5, 'retryAfterSeconds lost');
            assert(sr.formatRefusal(v).includes('(retry after 5s)'), 'verdict hint not formatted: ' + sr.formatRefusal(v));
            nodeAssert.strictEqual(
                Object.keys(sr.statusForResult({ error: 'Listing not found', code: 'NOT_FOUND' })).sort().join(','),
                'code,detail,message,refusal,retryAfterSeconds,status',
                'statusForResult result shape changed');
        });

        // ------------------------------------------------------------ X1 trust
        await check('X1a: trust returned 429 refusal prints code, status and retry hint, exits 1', async () => {
            const r = await run('trust.js', ['score', 'stub-entity'], {
                env: { R122_MCP_STUB: 'hint', NODE_OPTIONS: '--require=' + stubPath }
            });
            assert(r.code === 1, 'expected rc 1, got ' + r.code + ' err=' + r.err.slice(0, 200));
            assert(/trust_getScore: Rate limit exceeded \[RATE_LIMIT_EXCEEDED 429\] \(retry after 30s\)/.test(r.err),
                'stderr missing mapped refusal line: ' + r.err.slice(-300));
        });

        await check('X1b: trust returned refusal without a hint prints the class and no retry text', async () => {
            const r = await run('trust.js', ['score', 'stub-entity'], {
                env: { R122_MCP_STUB: 'plain', NODE_OPTIONS: '--require=' + stubPath }
            });
            assert(r.code === 1, 'expected rc 1, got ' + r.code);
            assert(/trust_getScore: Validation failed: bad input \[VALIDATION_FAILED 400\]/.test(r.err),
                'stderr missing mapped refusal line: ' + r.err.slice(-300));
            assert(!/retry after/i.test(r.err), 'invented a retry hint: ' + r.err.slice(-200));
        });

        await check('X1c: trust thrown refusal prints its mapped class and exits 1', async () => {
            const r = await run('trust.js', ['score', 'stub-entity'], {
                env: { R122_MCP_STUB: 'throw', NODE_OPTIONS: '--require=' + stubPath }
            });
            assert(r.code === 1, 'expected rc 1, got ' + r.code);
            assert(/trust: trust ledger unreadable \[E_STATE_READ 500\]/.test(r.err),
                'stderr missing mapped thrown line: ' + r.err.slice(-300));
        });

        await check('X1d: CONTROL: trust score of an entity still works and exits 0', async () => {
            const r = await run('trust.js', ['score', 'cli-r122']);
            assert(r.code === 0, 'expected rc 0, got ' + r.code + ' err=' + r.err.slice(-200));
            assert(/"score":\s*[0-9.]+/.test(r.out), 'no score in stdout: ' + r.out.slice(-160));
        });

        // ----------------------------------------------------------- X2 market
        await check('X2: market trade missing listing exits 1 with JSON on stdout and NOT_FOUND 404 on stderr', async () => {
            const r = await run('market.js', ['trade', 'nosuch-listing-r122', 'buyer-r122']);
            assert(r.code === 1, 'expected rc 1, got ' + r.code + ' err=' + r.err.slice(-200));
            assert(/"error": "Listing not found"/.test(r.out), 'JSON answer lost: ' + r.out.slice(-200));
            assert(/"code": "NOT_FOUND"/.test(r.out), 'JSON code lost: ' + r.out.slice(-200));
            assert(/Market refused: Listing not found \[NOT_FOUND 404\]/.test(r.err),
                'stderr missing mapped refusal line: ' + r.err.slice(-300));
            assert(!/retry after/i.test(r.err), 'invented a retry hint: ' + r.err.slice(-200));
        });

        await check('X2b: market get missing exits 1, keeps the JSON and prints NOT_FOUND 404', async () => {
            const r = await run('market.js', ['get', 'nosuch-listing-r122']);
            assert(r.code === 1, 'expected rc 1, got ' + r.code + ' err=' + r.err.slice(-200));
            assert(/"error": "Listing not found"/.test(r.out), 'JSON answer lost: ' + r.out.slice(-200));
            assert(/Market refused: Listing not found \[NOT_FOUND 404\]/.test(r.err),
                'stderr missing mapped refusal line: ' + r.err.slice(-300));
            assert(!/retry after/i.test(r.err), 'invented a retry hint: ' + r.err.slice(-200));
        });

        await check('X2c: CONTROL: market stats still exits 0', async () => {
            const r = await run('market.js', ['stats']);
            assert(r.code === 0, 'expected rc 0, got ' + r.code + ' err=' + r.err.slice(-200));
            assert(r.out.trim().length > 0, 'market stats printed nothing');
        });

        // -------------------------------------------------------------- X3 api
        await check('X3: api call of a refusing tool exits 1 and names the mapped code/status + problem', async () => {
            const r = await run('api.js', ['call', 'market_get']);
            assert(r.code === 1, 'expected rc 1, got ' + r.code + ' err=' + r.err.slice(-200));
            assert(/"error": "MCP_INPUT_INVALID"/.test(r.out), 'JSON answer lost: ' + r.out.slice(-200));
            assert(/vant api call market_get:/.test(r.err), 'no call refusal line: ' + r.err.slice(-300));
            assert(/\[MCP_INPUT_INVALID 400\]/.test(r.err), 'no mapped class: ' + r.err.slice(-300));
            assert(/missing required param: listingId/.test(r.err), 'problems dropped: ' + r.err.slice(-300));
        });

        await check('X3b: api call of an unknown tool (isError, no code) still exits 1', async () => {
            const r = await run('api.js', ['call', '__no_such_tool_r122__']);
            assert(r.code === 1, 'expected rc 1, got ' + r.code);
            assert(/"isError": true/.test(r.out), 'JSON answer lost: ' + r.out.slice(-200));
            assert(/vant api call __no_such_tool_r122__: .*not found/.test(r.err),
                'no refusal line: ' + r.err.slice(-300));
        });

        await check('X3c: CONTROL: api routes still exits 0', async () => {
            const r = await run('api.js', ['routes']);
            assert(r.code === 0, 'expected rc 0, got ' + r.code + ' err=' + r.err.slice(-200));
            assert(/REST routes:/.test(r.out), 'routes output missing: ' + r.out.slice(0, 200));
        });

        // ----------------------------------------------------------- X5 thrown
        await check('X5: api status with no API key maps the thrown AUTH_DENIED (401) and exits 1', async () => {
            const r = await run('api.js', ['status']);
            assert(r.code === 1, 'expected rc 1, got ' + r.code);
            assert(/vant api status: Unauthorized \[AUTH_DENIED 401\]/.test(r.err),
                'stderr missing mapped thrown line: ' + r.err.slice(-300));
            assert(!/API Status:/.test(r.out), 'claimed success on a refused status call');
        });

        await check('X5b: CONTROL: api status with a configured API key exits 0', async () => {
            const r = await run('api.js', ['status'], { env: { VANT_API_KEY: 'cli-r122-test-key' } });
            assert(r.code === 0, 'expected rc 0, got ' + r.code + ' err=' + r.err.slice(-200));
            assert(/API Status:/.test(r.out), 'status output missing: ' + r.out.slice(0, 200));
        });

        console.log('\n' + passed + ' passed, ' + failed + ' failed');
        if (failed) {
            console.log('\nFailures:');
            for (const f of failures) console.log('  - ' + f);
            process.exitCode = 1;
        }
    } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_e) { /* best-effort */ }
    }
}

main().catch((e) => {
    console.error('cli-refusal-exit crashed: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
