#!/usr/bin/env node
/**
 * Tool refusal matrix (follow-up 7 of the status-table work).
 *
 * `scripts/tool-refusal-matrix.js` reads the live MCP registry and publishes
 * which tools' handlers RETURN a refusal object (HTTP 200 + payload) and
 * which THROW (the door answers the mapped status). This test keeps the
 * committed `labs/tool-refusal-matrix.md` from drifting:
 *
 *   M1  the committed page equals the freshly rendered page (no drift)
 *   M2  spot checks: work_assign RETURNS, vant_config_set THROWS, brain_list
 *       UNKNOWN, vant_storage_rm BOTH
 *   M3  every registered tool appears exactly once and the totals add up
 *   M4  the digest in the page matches the rows
 *   M5  `--check` exits 0 on the current page
 *
 * Run: node tests/tool-refusal-matrix.test.js
 */

'use strict';

process.env.VANT_TOOL_TIER = 'all';
process.env.VANT_GATE_QUIET = '1';

const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const gen = require(path.join(ROOT, 'scripts', 'tool-refusal-matrix.js'));
const DOC = path.join(ROOT, 'labs', 'tool-refusal-matrix.md');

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

console.log('\n\ud83d\udccb TOOL REFUSAL MATRIX (follow-up 7)\n');

const built = gen.build();
const fresh = gen.render(built);
const committed = fs.readFileSync(DOC, 'utf8');

test('M1: the committed page equals the freshly rendered page', () => {
    assert.strictEqual(committed, fresh,
        'labs/tool-refusal-matrix.md is stale; run: node scripts/tool-refusal-matrix.js');
});

test('M2: spot checks hold', () => {
    const cls = (name) => {
        const row = built.rows.find((r) => r.name === name);
        return row && row.cls;
    };
    assert.strictEqual(cls('work_assign'), 'RETURNS', 'work_assign is ' + cls('work_assign'));
    assert.strictEqual(cls('vant_config_set'), 'THROWS', 'vant_config_set is ' + cls('vant_config_set'));
    assert.strictEqual(cls('brain_list'), 'UNKNOWN', 'brain_list is ' + cls('brain_list'));
    assert.strictEqual(cls('vant_storage_rm'), 'BOTH', 'vant_storage_rm is ' + cls('vant_storage_rm'));
});

test('M3: every registered tool appears once and the totals add up', () => {
    const mcp = require(path.join(ROOT, 'lib', 'mcp'));
    const names = [...mcp.methods.keys()].sort();
    assert.strictEqual(built.rows.length, names.length,
        'the matrix has ' + built.rows.length + ' rows for ' + names.length + ' registered tools');
    assert.deepStrictEqual(built.rows.map((r) => r.name), names, 'the matrix tool list differs from the registry');
    const counts = {};
    for (const r of built.rows) counts[r.cls] = (counts[r.cls] || 0) + 1;
    for (const cls of ['RETURNS', 'THROWS', 'BOTH', 'UNKNOWN']) {
        assert.ok(counts[cls] !== undefined, 'no tools in class ' + cls);
    }
});

test('M4: the digest in the page matches the rows', () => {
    assert.ok(/Digest \(sha256/.test(committed), 'the page has no digest line');
    assert.ok(committed.includes(built.digest), 'the digest line does not match the computed digest');
});

test('M5: `--check` exits 0 on the current page', () => {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'tool-refusal-matrix.js'), '--check'], {
        cwd: ROOT, encoding: 'utf8', env: { ...process.env, VANT_GATE_QUIET: '1' }, timeout: 60000,
    });
    assert.ok(/is current/.test(out), 'unexpected --check output: ' + out.slice(0, 200));
});

console.log(`\n=== tool refusal matrix: ${passed} passed, ${failed} failed ===\n`);
if (failed) {
    console.log('Failures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
