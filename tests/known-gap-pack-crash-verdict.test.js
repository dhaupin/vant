#!/usr/bin/env node
/**
 * Pack crash-verdict pins (T1158-VANT-QBSCS).
 *
 * THE GAP: nine crashtest packs mapped a handler throw (r.threw) to
 * `{ verdict: 'REFUSED', skipped: true }` even though a handler crash is
 * DATA and must grade EXPLOITED, not disappear as an honest absence skip.
 *
 * Pins:
 *   P1  every harness-driven row across the nine packs grades a throw as
 *       EXPLOITED (never skipped) and names TypeError: boom
 *   P2  a route-absent harness still yields skipped REFUSED (skip control)
 *   P3  the affected row count stays large enough to prove real coverage
 *
 * Run: node tests/known-gap-pack-crash-verdict.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const PACKS = [
    'vant-brain', 'vant-census', 'vant-crew', 'vant-kit', 'vant-mcp',
    'vant-rest', 'vant-server-wall', 'vant-stones', 'vant-teams',
];
// The helper names that drive a run-root route. Direct in-process rows do not
// use these and are excluded so the test never touches real data.
const ROUTE_HELPER = /\b(?:tryRun|probe|rawFire|fire|readProbe)\(/;

async function main() {
    process.chdir(ROOT);
    let total = 0;
    const perPack = {};

    for (const packName of PACKS) {
        const packPath = path.join(ROOT, 'packs', 'public', packName, 'index.mjs');
        const pack = (await import(String(pathToFileURL(packPath)))).default;
        const rows = (pack.attacks || []).filter((a) =>
            a.name !== 'guard-throw-probe' && ROUTE_HELPER.test(String(a.run))
        );
        assert.ok(rows.length > 0, packName + ': no harness-driven rows found');

        for (const row of rows) {
            let calls = 0;
            const crashHarness = {
                async run() {
                    calls++;
                    return { threw: true, error: { name: 'TypeError', message: 'boom' } };
                },
            };
            const result = await row.run(crashHarness, {});
            assert.ok(calls > 0, packName + '/' + row.name + ': fake harness was not called');
            assert.strictEqual(result && result.verdict, 'EXPLOITED',
                packName + '/' + row.name + ': handler throw must be EXPLOITED, got '
                + JSON.stringify(result && { verdict: result.verdict, skipped: result.skipped }));
            assert.notStrictEqual(result.skipped, true,
                packName + '/' + row.name + ': handler throw was marked skipped');
            const detail = String(result.detail || '');
            assert.ok(detail.includes('TypeError') && detail.includes('boom'),
                packName + '/' + row.name + ': detail must name the error, got ' + detail.slice(0, 160));

            const absentHarness = {
                async run() {
                    throw new Error('harness: no route registered as "' + packName + '"');
                },
            };
            const skipped = await row.run(absentHarness, {});
            assert.strictEqual(skipped && skipped.verdict, 'REFUSED',
                packName + '/' + row.name + ': absent route should stay REFUSED');
            assert.strictEqual(skipped.skipped, true,
                packName + '/' + row.name + ': absent route should stay skipped');
            total++;
        }
        perPack[packName] = rows.length;
    }

    // P3: guard against a shrinking census accidentally summing to zero rows.
    assert.ok(total >= 60, 'expected at least 60 harness-driven rows, got ' + total);
    for (const packName of PACKS) {
        assert.ok(perPack[packName] >= 1, packName + ': no crash-verdict pins');
    }

    console.log('pack crash-verdict pins: PASS (' + total + ' harness rows across '
        + PACKS.length + ' packs; throw => EXPLOITED, absent => skipped REFUSED)');
}

main().catch((e) => {
    console.error('pack crash-verdict pins: FAIL ' + (e && e.message ? e.message : e));
    process.exit(1);
});
