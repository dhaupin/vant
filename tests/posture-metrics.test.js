#!/usr/bin/env node
/**
 * lib/posture-metrics.js pins (vant#610).
 *
 * The issue: refusals, grants and denials are recorded but counted nowhere, so
 * "how many capability refusals this week, by code" needs a hand-written
 * script. The durable source is the hash-chained audit ledger - nothing else.
 *
 * The pins, in order:
 *
 *   M1  a window parses from 7d/24h/30m/90s/ISO, and a bad one is REFUSED
 *       with E_METRICS_WINDOW (not silently treated as "all")
 *   M2  the window filter is exact: a row one second before `since` is out
 *   M3  byCode / byModule / byActor carry EXACT counts on a fixture
 *   M4  a refusal with no machine code is a row named UNCODED, not a hole:
 *       the code buckets always add up to `refusals`
 *   M5  the module falls back to the action family, never to a blank
 *   M6  ZERO refusals over a window that has rows is `suspicious`, not
 *       success; a window with NO rows is `blind`
 *   M7  malformed and undated rows are counted, and they never crash a report
 *   M8  label sets are BOUNDED: 45 codes -> 40 + `other`, 25 actors -> 20 +
 *       `other`, so a Prometheus scrape cannot mint unbounded series
 *   M9  a label value that is not safe becomes `invalid` (no quote, no newline
 *       ever reaches the exposition)
 *   M10 renderPrometheus carries the same numbers, escapes a quote, and marks
 *       a suspicious window
 *   M11 the report is frozen and its JSON shape is the documented one
 *   M12 against THIS checkout's ledger: the report runs and the counts agree
 *       with a direct scan of the entries (skipped, stated, on a clean clone)
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const pm = require(path.join(ROOT, 'lib', 'posture-metrics.js'));

let passed = 0, failed = 0;
function pin(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]); }
}
function codeOf(fn) {
    try { fn(); return null; } catch (e) { return e && e.code; }
}

const NOW = '2026-12-11T12:00:00.000Z';
let _seq = 0;
function row(at, action, data = {}, hash) {
    _seq += 1;
    return { timestamp: at, action, data, seq: _seq, prev: null, hash: hash === undefined ? 'aaaaaaaaaaaaaaaa' : hash };
}

// ---- the fixture (M2-M6) -------------------------------------------------
// Inside a 24h window ending at NOW: five rows, four of them refusals.
const FIXTURE = [
    row('2026-12-11T11:00:00.000Z', 'vaf:blocked', { code: 'GATE_RATE_LIMIT', module: 'lib/vaf', actor: 'agent:7' }),
    row('2026-12-11T10:00:00.000Z', 'vaf:blocked', { code: 'GATE_RATE_LIMIT', actor: 'agent:7' }),
    row('2026-12-11T09:00:00.000Z', 'grant:revoke', { module: 'lib/grant', actor: 'operator' }),
    row('2026-12-11T08:00:00.000Z', 'state:persist', { moduleName: 'pin-wal' }),
    row('2026-12-11T07:00:00.000Z', 'escrow:budget:malformed', { code: 'E_ESCROW_BUDGET', actor: 'system' }),
    // two days old: OUTSIDE the 24h window
    row('2026-12-09T11:00:00.000Z', 'vaf:blocked', { code: 'GATE_RATE_LIMIT', actor: 'agent:7' })
];

const WIN24 = () => pm.parseWindow('24h', NOW);
const report24 = () => pm.aggregate(FIXTURE, { window: WIN24() });

// ---- M1 ------------------------------------------------------------------
pin('M1 a window parses from 7d / 24h / 30m / 90s / an ISO instant', () => {
    assert.strictEqual(pm.parseWindow('7d', NOW).seconds, 7 * 86400);
    assert.strictEqual(pm.parseWindow('24h', NOW).seconds, 86400);
    assert.strictEqual(pm.parseWindow('30m', NOW).seconds, 1800);
    assert.strictEqual(pm.parseWindow('90s', NOW).seconds, 90);
    assert.strictEqual(pm.parseWindow('2026-12-11T06:00:00.000Z', NOW).seconds, 6 * 3600);
    assert.strictEqual(pm.parseWindow('24h', NOW).since, '2026-12-10T12:00:00.000Z');
});

pin('M1b a bad window is REFUSED with E_METRICS_WINDOW, not widened to "all"', () => {
    assert.strictEqual(codeOf(() => pm.parseWindow('seven', NOW)), 'E_METRICS_WINDOW');
    assert.strictEqual(codeOf(() => pm.parseWindow('', NOW)), 'E_METRICS_WINDOW');
    assert.strictEqual(codeOf(() => pm.parseWindow('0d', NOW)), 'E_METRICS_WINDOW');
    assert.strictEqual(codeOf(() => pm.parseWindow('-7d', NOW)), 'E_METRICS_WINDOW');
});

pin('M1c an ISO instant at or after the report instant is refused, like 0d', () => {
    // The duration form already refused a zero-length window; the instant form
    // accepted one, so a future date produced an empty report whose verdict
    // read "a control that stopped running" instead of a refusal.
    assert.strictEqual(codeOf(() => pm.parseWindow('9999-01-01T00:00:00Z', NOW)), 'E_METRICS_WINDOW');
    assert.strictEqual(codeOf(() => pm.parseWindow('2026-12-11T12:00:00.000Z', NOW)), 'E_METRICS_WINDOW', 'the instant equal to until');
    // controls: a past instant still parses, one second before until included
    assert.strictEqual(pm.parseWindow('2026-12-11T11:59:59.000Z', NOW).seconds, 1);
});

// ---- M2 ------------------------------------------------------------------
pin('M2 the window filter is exact: the row before `since` is excluded', () => {
    const r = report24();
    assert.strictEqual(r.rows, 5);
    assert.strictEqual(r.refusals, 4);
    const wide = pm.aggregate(FIXTURE, { window: pm.parseWindow('7d', NOW) });
    assert.strictEqual(wide.rows, 6);
    assert.strictEqual(wide.refusals, 5);
});

pin('M2b `until` is inclusive and a future row is not counted in this window', () => {
    const rows = [row(NOW, 'vaf:blocked', { code: 'GATE_RATE_LIMIT' }), row('2026-12-11T12:00:01.000Z', 'vaf:blocked', { code: 'GATE_RATE_LIMIT' })];
    assert.strictEqual(pm.aggregate(rows, { window: WIN24() }).rows, 1);
});

// ---- M3 ------------------------------------------------------------------
pin('M3 byCode / byModule / byActor carry EXACT counts', () => {
    const r = report24();
    assert.deepStrictEqual({ ...r.byCode }, { GATE_RATE_LIMIT: 2, E_ESCROW_BUDGET: 1, UNCODED: 1 });
    assert.deepStrictEqual({ ...r.byModule }, { 'lib/vaf': 1, 'lib/grant': 1, escrow: 1, vaf: 1 });
    assert.deepStrictEqual({ ...r.byActor }, { 'agent:7': 2, operator: 1, system: 1 });
});

// ---- M4 ------------------------------------------------------------------
pin('M4 an uncoded refusal is a row named UNCODED; the buckets add up to `refusals`', () => {
    const r = report24();
    const sum = Object.values(r.byCode).reduce((a, b) => a + b, 0);
    assert.strictEqual(sum, r.refusals, 'code buckets must sum to the refusal count');
    assert.strictEqual(r.byCode.UNCODED, 1);
    assert.strictEqual(Object.values(r.byModule).reduce((a, b) => a + b, 0), r.refusals);
    assert.strictEqual(Object.values(r.byActor).reduce((a, b) => a + b, 0), r.refusals);
});

pin('M4b a coded refusal AND a vocabulary action are both refusals; a plain persist is not', () => {
    const c = pm.classify(row(NOW, 'vaf:blocked', { code: 'GATE_RATE_LIMIT' }));
    assert.strictEqual(c.refusal, true); assert.strictEqual(c.code, 'GATE_RATE_LIMIT');
    const v = pm.classify(row(NOW, 'grant:ledger-corrupt', {}));
    assert.strictEqual(v.refusal, true); assert.strictEqual(v.code, 'UNCODED');
    const p = pm.classify(row(NOW, 'state:persist', { moduleName: 'pin-wal' }));
    assert.strictEqual(p.refusal, false); assert.strictEqual(p.code, null);
    // a lower-case or malformed `code` is not a code: it is UNCODED, not guessed
    const bad = pm.classify(row(NOW, 'vaf:blocked', { code: 'rate limit!' }));
    assert.strictEqual(bad.code, 'UNCODED');
});

// ---- M5 ------------------------------------------------------------------
pin('M5 the module falls back to the action family, never to a blank', () => {
    const r = report24();
    assert.strictEqual(pm.classify(row(NOW, 'vaf:blocked', {})).module, 'vaf');
    assert.strictEqual(pm.classify(row(NOW, 'vaf:blocked', { moduleName: 'lib/x' })).module, 'lib/x');
    assert.ok(!Object.keys(r.byModule).includes(''), 'no blank module label');
});

// ---- M6 ------------------------------------------------------------------
pin('M6 ZERO refusals over a window WITH rows is `suspicious`, never success', () => {
    const quiet = pm.aggregate(FIXTURE.filter(r => r.action === 'state:persist'), { window: WIN24() });
    assert.strictEqual(quiet.rows, 1);
    assert.strictEqual(quiet.refusals, 0);
    assert.strictEqual(quiet.verdict, 'suspicious');
    assert.strictEqual(quiet.suspicious, true);
});

pin('M6b a window with NO rows is `blind`, not `suspicious` and not `live`', () => {
    const empty = pm.aggregate([], { window: WIN24() });
    assert.strictEqual(empty.verdict, 'blind');
    assert.strictEqual(empty.suspicious, true);
    assert.strictEqual(empty.chain.ratio, 0);
});

pin('M6c a live window is `live` and not suspicious', () => {
    const r = report24();
    assert.strictEqual(r.verdict, 'live');
    assert.strictEqual(r.suspicious, false);
});

// ---- M7 ------------------------------------------------------------------
pin('M7 malformed and undated rows are counted, and never crash a report', () => {
    const junk = [null, 'not-a-row', 5, { action: 5, timestamp: NOW }, { timestamp: NOW }, { action: 'vaf:blocked', data: {} }];
    const r = pm.aggregate(junk, { window: WIN24() });
    assert.strictEqual(r.malformed, 5, 'null, a string, a number, {action:5} and {timestamp only} are all malformed');
    assert.strictEqual(r.undated, 1, 'the one readable row has no timestamp');
    assert.strictEqual(r.rows, 0, 'a malformed row is never counted as a readable row in the window');
    const withUndated = pm.aggregate([row(NOW, 'vaf:blocked', { code: 'GATE_RATE_LIMIT' }), { action: 'vaf:blocked', data: {} }], { window: WIN24() });
    assert.strictEqual(withUndated.undated, 1);
    assert.strictEqual(withUndated.rows, 1);
});

pin('M7b a non-array is REFUSED, not read as zero refusals', () => {
    assert.strictEqual(codeOf(() => pm.aggregate('nope', { window: WIN24() })), 'E_METRICS_FIELD');
});

// ---- M8 ------------------------------------------------------------------
pin('M8 45 distinct codes stop at 40 labels plus `other` (5 folded)', () => {
    const rows = [];
    for (let i = 0; i < 45; i++) rows.push(row(NOW, 'vaf:blocked', { code: 'CODE_' + String.fromCharCode(65 + (i % 26)) + '_' + i }));
    const r = pm.aggregate(rows, { window: WIN24() });
    assert.strictEqual(Object.keys(r.byCode).length, pm.MAX_CODE_LABELS + 1);
    assert.strictEqual(r.byCode.other, 5);
    assert.strictEqual(Object.values(r.byCode).reduce((a, b) => a + b, 0), 45);
});

pin('M8b 25 distinct actors stop at 20 labels plus `other` (5 folded)', () => {
    const rows = [];
    for (let i = 0; i < 25; i++) rows.push(row(NOW, 'vaf:blocked', { code: 'GATE_RATE_LIMIT', actor: 'agent:' + i }));
    const r = pm.aggregate(rows, { window: WIN24() });
    assert.strictEqual(Object.keys(r.byActor).length, pm.MAX_ACTOR_LABELS + 1);
    assert.strictEqual(r.byActor.other, 5);
});

// ---- M9 ------------------------------------------------------------------
pin('M9 an unsafe label value becomes `invalid` and never reaches the exposition', () => {
    const r = pm.aggregate([
        row(NOW, 'vaf:blocked', { code: 'GATE_RATE_LIMIT', actor: 'a"b\nc' }),
        row(NOW, 'vaf:blocked', { code: 'GATE_RATE_LIMIT', actor: 'x'.repeat(200) })
    ], { window: WIN24() });
    assert.deepStrictEqual({ ...r.byActor }, { invalid: 2 });
    const text = pm.renderPrometheus(r);
    assert.ok(!text.includes('a\\"b'), 'the raw quote never appears as a label value');
    assert.ok(text.includes('actor="invalid"'));
});

// ---- M10 -----------------------------------------------------------------
pin('M10 renderPrometheus carries the same numbers and escapes what it must', () => {
    const text = pm.renderPrometheus(report24());
    assert.ok(text.includes('vant_security_refusal_code_total{code="GATE_RATE_LIMIT"} 2'));
    assert.ok(text.includes('vant_security_refusal_code_total{code="UNCODED"} 1'));
    assert.ok(text.includes('vant_security_refusals_total 4'));
    assert.ok(text.includes('vant_security_rows_total 5'));
    assert.ok(text.includes('vant_security_window_seconds 86400'));
    assert.ok(text.includes('vant_security_posture_suspicious 0'));
    assert.ok(text.includes('# TYPE vant_security_refusals_total gauge'));
    assert.ok(text.includes('verdict=live'));
    // a suspicious window flips the gauge
    const quiet = pm.aggregate(FIXTURE.filter(r => r.action === 'state:persist'), { window: WIN24() });
    assert.ok(pm.renderPrometheus(quiet).includes('vant_security_posture_suspicious 1'));
    assert.ok(pm.renderPrometheus(quiet).includes('verdict=suspicious'));
});

pin('M10b an empty bucket prints `0` instead of an empty label set', () => {
    const empty = pm.aggregate([], { window: WIN24() });
    const text = pm.renderPrometheus(empty);
    assert.ok(text.includes('vant_security_refusal_code_total 0'));
    assert.ok(!text.includes('vant_security_refusal_code_total{'));
});

pin('M10c renderPrometheus refuses anything that is not a report', () => {
    assert.strictEqual(codeOf(() => pm.renderPrometheus(null)), 'E_METRICS_FIELD');
    assert.strictEqual(codeOf(() => pm.renderPrometheus({ rows: 3 })), 'E_METRICS_FIELD');
});

// ---- M11 -----------------------------------------------------------------
pin('M11 the report is frozen and its JSON shape is the documented one', () => {
    const r = report24();
    assert.ok(Object.isFrozen(r) && Object.isFrozen(r.window) && Object.isFrozen(r.byCode) && Object.isFrozen(r.chain));
    assert.deepStrictEqual(Object.keys(r).sort(), [
        'byActor', 'byCode', 'byModule', 'caps', 'chain', 'malformed', 'refusals',
        'rows', 'schema', 'suspicious', 'undated', 'verdict', 'window'
    ]);
    assert.strictEqual(r.schema, pm.SCHEMA_VERSION);
    assert.deepStrictEqual(Object.keys(r.chain).sort(), ['chained', 'hashed', 'ratio', 'rows']);
    assert.strictEqual(JSON.parse(JSON.stringify(r)).refusals, 4);
});

// ---- M12 (this checkout's real ledger) ------------------------------------
pin('M12 against this checkout\'s ledger the counts agree with a direct scan', () => {
    const auditFile = path.join(ROOT, 'models', 'private', 'vant', '.audit.json');
    if (!fs.existsSync(auditFile)) {
        console.log('      (skipped: no ledger at ' + path.relative(ROOT, auditFile) + ' - a clean clone has no runtime state)');
        return;
    }
    let ledger;
    try { ledger = JSON.parse(fs.readFileSync(auditFile, 'utf8')); }
    catch { console.log('      (skipped: the ledger does not parse in this checkout)'); return; }
    const entries = (ledger && ledger.entries) || [];
    const window = pm.parseWindow('7d');
    const r = pm.aggregate(entries, { window });
    const direct = entries.filter(e => {
        const at = Date.parse(e && e.timestamp);
        if (Number.isNaN(at)) return false;
        const inside = at >= Date.parse(window.since) && at <= Date.parse(window.until);
        return inside && pm.classify(e).refusal;
    }).length;
    assert.strictEqual(r.refusals, direct, 'aggregate() and a direct scan must agree');
    // The bucket sum, not `byCode.UNCODED`: a checkout whose ledger holds more
    // than 40 distinct codes folds the tail into `other` (that is the cap doing
    // its job), so a named bucket can legitimately be absent. This assert held
    // on a dev tree with 2 codes and failed on CI's busier ledger.
    const bucketSum = Object.values(r.byCode).reduce((a, b) => a + b, 0);
    assert.strictEqual(bucketSum, r.refusals,
        'the code buckets must sum to the refusal count, folded or not');
    assert.strictEqual(r.refusals >= (r.byCode.UNCODED || 0), true, 'no negative bucket');
    console.log('      ledger rows=' + entries.length + ' window rows=' + r.rows +
        ' refusals=' + r.refusals + ' verdict=' + r.verdict +
        ' codes=' + JSON.stringify(r.byCode));
});

console.log('\n=== posture-metrics pins: ' + passed + ' passed, ' + failed + ' failed ===');
process.exitCode = failed ? 1 : 0;
