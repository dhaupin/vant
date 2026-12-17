#!/usr/bin/env node
/**
 * (round 115) THE STATUS CENSUS GATE: no code in lib/ answers 500 by accident.
 *
 * Rounds 109-114 classified codes with hand-written pins that listed the
 * codes the audit had found. A new `code: 'E_NEW'` added anywhere in lib/
 * would have passed every one of them and shipped as a 500 "Internal error".
 * This gate runs `scripts/status-census.js` over every `lib/*.js` file and
 * refuses any code that maps to 500 unless it is on FAULT_ALLOWLIST with a
 * stated reason.
 *
 *   G1  every code found by the census that maps to 500 is on the fault
 *       allowlist with a non-empty reason (the census's own rules)
 *   G2  every allowlist entry is still found in the census AND still maps
 *       to 500 (no stale entry, no "fault" that quietly became a 4xx)
 *   G3  every code in lib/status-literals.js declares the status the table
 *       actually answers, and that status is below 500
 *   G4  CONTROL: a code in neither place still maps to 500, so the gate is
 *       not a blanket "map everything below 500"
 *   G5  the lib walk is recursive (lib/storage/file.js is in the census)
 *   G6  a per-file const code is in the census (lib/tool-payload.js)
 *   G7  (round 118b) the walk reads bin/ too: a CLI usage throw
 *       (E_ERASE_ARG in bin/erase.js) is in the census and maps 400; a code
 *       with no site still maps 500 (the bin walk is not a blanket)
 *
 * Run: node tests/status-census-gate.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r115-census-gate');

process.env.VANT_GATE_QUIET = '1';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const errors = require(path.join(ROOT, 'lib', 'error'));
const literals = require(path.join(ROOT, 'lib', 'status-literals'));
const { FAULT_ALLOWLIST, summarize } = require(path.join(ROOT, 'scripts', 'status-census'));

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

const out = summarize();

test('G1: no code in lib/ maps to 500 unless it is on the fault allowlist with a reason', () => {
    const missing = [];
    for (const e of out.unmapped) {
        if (!e.allowReason || typeof e.allowReason !== 'string' || e.allowReason.trim().length < 8) {
            missing.push(e.code + ' (' + e.sites.slice(0, 2).map((s) => s.file + ':' + s.line + ' [' + s.kind + ']').join(', ') + ')');
        }
    }
    assert.strictEqual(missing.length, 0,
        'unmapped codes with no fault reason (add a caller row in lib/status-literals.js, or a reason in scripts/status-census.js): ' + missing.join('; '));
});

test('G2: every allowlist entry is found in the census and still answers 500', () => {
    const bad = [];
    const byCode = new Map(out.byCode);
    for (const code of Object.keys(FAULT_ALLOWLIST)) {
        if (!byCode.has(code)) { bad.push(code + ' (not found in lib/ - remove the entry or restore the site)'); continue; }
        const status = errors.httpStatusFor(new errors.VantError('pin', { code }));
        if (status !== 500) bad.push(code + ' (maps to ' + status + ' now - remove it from the allowlist)');
        const reason = FAULT_ALLOWLIST[code];
        if (typeof reason !== 'string' || reason.trim().length < 8) bad.push(code + ' (no reason)');
    }
    assert.strictEqual(bad.length, 0, bad.join('; '));
});

test('G3: every status-literals row answers its declared status, below 500', () => {
    const bad = [];
    for (const [code, want] of Object.entries(literals)) {
        if (typeof want !== 'number' || want < 400 || want >= 500) { bad.push(code + ' declares ' + want + ' (must be 4xx)'); continue; }
        const got = errors.httpStatusFor(new errors.VantError('pin', { code }));
        if (got !== want) bad.push(code + ' -> ' + got + ' (declares ' + want + ')');
        const message = errors.doorMessageFor(code, got);
        if (typeof message !== 'string' || message === 'Internal error' || /[\\/]/.test(message)) {
            bad.push(code + ' has no caller sentence: ' + JSON.stringify(message));
        }
    }
    assert.strictEqual(bad.length, 0, bad.join('; '));
});

test('G4 CONTROL: a code in neither place still maps to 500', () => {
    assert.strictEqual(errors.httpStatusFor(new errors.VantError('pin', { code: 'E_NOT_A_CENSUS_CODE' })), 500,
        'an unknown code mapped below 500');
});

test('G5: the walk is recursive - a subdirectory site is in the census (G5)', () => {
    const entry = out.byCode.get('SECURITY_PATH_ESCAPE');
    assert.ok(entry && entry.length, 'SECURITY_PATH_ESCAPE is not in the census');
    assert.ok(entry.some((s) => s.file === 'storage/file.js' && s.kind === 'throw'),
        'the subdirectory site lib/storage/file.js is not in the census: ' + JSON.stringify(entry.map((s) => s.file)));
    assert.strictEqual(errors.httpStatusFor(new errors.VantError('pin', { code: 'SECURITY_PATH_ESCAPE' })), 400,
        'SECURITY_PATH_ESCAPE must map to 400');
});

test('G6: a per-file const code is in the census (lib/tool-payload.js `const TOO_LARGE = ...`)', () => {
    const entry = out.byCode.get('E_TOOL_PAYLOAD_TOO_LARGE');
    assert.ok(entry && entry.length, 'E_TOOL_PAYLOAD_TOO_LARGE is not in the census (const code missed)');
    assert.ok(entry.some((s) => s.file === 'tool-payload.js' && s.kind === 'throw'),
        'the tool-payload.js const-code site is not in the census: ' + JSON.stringify(entry.map((s) => s.file)));
    assert.strictEqual(errors.httpStatusFor(new errors.VantError('pin', { code: 'E_TOOL_PAYLOAD_TOO_LARGE' })), 413,
        'E_TOOL_PAYLOAD_TOO_LARGE must map to 413');
    const agents = out.byCode.get('E_GATE_DENIED');
    assert.ok(agents && agents.some((s) => s.file === 'agents/work.js'),
        'the agents/work.js subdirectory site E_GATE_DENIED is not in the census');
});

test('G7: the walk reads bin/ too - a CLI usage throw is in the census and maps 400', () => {
    const entry = out.byCode.get('E_ERASE_ARG');
    assert.ok(entry && entry.length, 'E_ERASE_ARG is not in the census (bin/ not read)');
    assert.ok(entry.some((s) => s.file === 'bin/erase.js' && s.kind === 'throw'),
        'the bin/erase.js site is not in the census: ' + JSON.stringify(entry.map((s) => s.file)));
    for (const code of ['E_ERASE_ARG', 'E_ERASE_FLAG', 'E_SUBJECT_ARG', 'E_SUBJECT_FLAG']) {
        const rows = out.byCode.get(code);
        assert.ok(rows && rows.every((s) => s.file.startsWith('bin/')),
            code + ' is missing or has a non-bin site: ' + JSON.stringify((rows || []).map((s) => s.file)));
        assert.strictEqual(errors.httpStatusFor(new errors.VantError('pin', { code })), 400,
            code + ' (a CLI usage error) must map to 400');
    }
    // CONTROL: an invented code with no site is still 500, and the bin walk
    // did not turn the census into a blanket mapping.
    assert.strictEqual(errors.httpStatusFor(new errors.VantError('pin', { code: 'E_CLI_NOT_A_CODE' })), 500,
        'an unknown code mapped below 500');
});

console.log('\n  census: ' + out.sites.length + ' sites, ' + out.byCode.size + ' codes; ' +
    out.mapped.length + ' mapped, ' + out.unmapped.length + ' at 500 (all allowlisted)\n');
console.log(`\n=== status census gate: ${passed} passed, ${failed} failed ===\n`);
if (failed) {
    console.log('Failures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
