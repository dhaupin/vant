#!/usr/bin/env node
/**
 * scripts/scan-timeouts.js pins (vant#555).
 *
 * The scan exists because the P8 class is silent: an inner timeout that is not
 * strictly inside its envelope lets the envelope fire first, so the caller reads
 * a generic timeout for a subsystem that would have named its own reason. The
 * pins are:
 *
 *   T1  an inner timeout LONGER than its envelope is a violation
 *   T2  an inner timeout strictly inside its envelope is bounded
 *   T3  a TIE is a violation (the envelope fires with the inner timer)
 *   T4  a symbolic tie is a violation without reading the value
 *   T5  the envelope budget can be a module constant or a parameter default
 *   T6  the inner value can be a constant or arithmetic
 *   T7  an envelope whose budget cannot be read is a GAP, not a pass
 *   T8  a timer with no envelope is out of scope, not a finding
 *   T9  the timer that IS the envelope is never reported as an inner site
 *   T10 prose is not a site (`timeout:` in a comment)
 *   T11 scanText is pure
 *   T12 every allow-list row has a reason and a closed decision, and a stale
 *       row fails
 *   T13 the CLI fails a violating fixture and passes a bounded one, with --json
 *   T14 this tree: the measured numbers, and the one real gap by name
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCANNER = path.join(ROOT, 'scripts', 'scan-timeouts.js');
const {
    scan, scanText, staleAllowEntries, ALLOW, resolveMs, numberLiteral, splitArgs,
} = require(SCANNER);

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + String(e.message || e).split('\n')[0]); }
}

function tree(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-timeouts-'));
    for (const [rel, text] of Object.entries(files)) {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, text);
    }
    return dir;
}
const cli = (dir) => spawnSync(process.execPath, [SCANNER, '--json', '--target', dir], { encoding: 'utf8', timeout: 30000 });
const rm = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_e) { /* leave */ } };
const verdicts = (rows) => rows.map((r) => r.verdict);

console.log('\n=== timeout budget pins ===\n');

// ---------------------------------------------------------------- T1, T2, T3
function envelope(inner, outer) {
    return [
        "'use strict';",
        'async function call(work) {',
        '    return Promise.race([',
        '        work({ timeout: ' + inner + ' }),',
        '        new Promise((_, reject) => { setTimeout(() => reject(new Error("envelope")), ' + outer + '); })',
        '    ]);',
        '}',
        'module.exports = { call };',
    ].join('\n');
}

test('T1 an inner timeout LONGER than its envelope is a violation', () => {
    const rows = scanText(envelope('30000', '5000'));
    assert.deepStrictEqual(verdicts(rows), ['violation'], JSON.stringify(rows));
    assert.strictEqual(rows[0].ms, 30000);
    assert.strictEqual(rows[0].budget, 5000);
});

test('T2 an inner timeout strictly inside its envelope is bounded', () => {
    const rows = scanText(envelope('1000', '5000'));
    assert.deepStrictEqual(verdicts(rows), ['bounded'], JSON.stringify(rows));
});

test('T3 a TIE is a violation: the envelope fires with the inner timer, and the reason is lost', () => {
    const rows = scanText(envelope('5000', '5000'));
    assert.deepStrictEqual(verdicts(rows), ['violation'], JSON.stringify(rows));
});

// ---------------------------------------------------------------------- T4
test('T4 a symbolic tie is a violation without reading the value', () => {
    const rows = scanText([
        'async function call(work, timeoutMs) {',
        '    return Promise.race([',
        '        work({ timeout: timeoutMs }),',
        '        new Promise((_, reject) => { setTimeout(() => reject(new Error("x")), timeoutMs); })',
        '    ]);',
        '}',
    ].join('\n'));
    assert.deepStrictEqual(verdicts(rows), ['violation'], JSON.stringify(rows));
    assert.strictEqual(rows[0].ms, null, 'the value is unreadable, the tie is not');
});

// ---------------------------------------------------------------------- T5
test('T5 the envelope budget resolves from a module constant', () => {
    const rows = scanText([
        'const WORK_BUDGET_MS = 4000;',
        'async function call(work) {',
        '    return Promise.race([',
        '        work({ timeout: 9000 }),',
        '        new Promise((_, reject) => { setTimeout(() => reject(new Error("x")), WORK_BUDGET_MS); })',
        '    ]);',
        '}',
    ].join('\n'));
    assert.deepStrictEqual(verdicts(rows), ['violation'], JSON.stringify(rows));
    assert.strictEqual(rows[0].budget, 4000);
});

test('T5b the envelope budget resolves from a parameter default that names a constant', () => {
    const rows = scanText([
        'const DEFAULT_TIMEOUT_MS = 30000;',
        'function withTimeout(promise, ms = DEFAULT_TIMEOUT_MS) {',
        '    return Promise.race([promise, new Promise((_, reject) => { setTimeout(() => reject(new Error("x")), ms); })]);',
        '}',
        'function call(work) {',
        '    return withTimeout(work({ timeout: 45000 }), 2000);',
        '}',
    ].join('\n'));
    const v = rows.filter((r) => r.verdict === 'violation');
    assert.strictEqual(v.length, 1, JSON.stringify(rows));
    assert.strictEqual(v[0].budget, 2000, 'the call site budget wins for the nested call');
});

// ---------------------------------------------------------------------- T6
test('T6 the inner value resolves from a constant, and arithmetic resolves to a number', () => {
    const rows = scanText([
        'const PROVIDER_TIMEOUT_MS = 12000;',
        'function call(work) {',
        '    return Promise.race([',
        '        work({ timeout: PROVIDER_TIMEOUT_MS }),',
        '        new Promise((_, reject) => { setTimeout(() => reject(new Error("x")), 5 * 1000); })',
        '    ]);',
        '}',
    ].join('\n'));
    assert.deepStrictEqual(verdicts(rows), ['violation'], JSON.stringify(rows));
    assert.strictEqual(rows[0].ms, 12000);
    assert.strictEqual(rows[0].budget, 5000);
    assert.strictEqual(numberLiteral('5 * 1000'), 5000);
    assert.strictEqual(resolveMs('3_000', new Map()), 3000);
    assert.strictEqual(resolveMs('opts.timeout', new Map()), null, 'a symbol is not a number');
    assert.strictEqual(numberLiteral('process.exit(1)'), null, 'nothing is executed');
    // The argument splitter is load-bearing: a comma inside a callback or a
    // string is not a separator, and reading it as one reported a string as a
    // delay during development.
    assert.deepStrictEqual(splitArgs("() => reject(new Error('x')), ms"), ["() => reject(new Error('x'))", 'ms']);
    assert.deepStrictEqual(splitArgs("a, (b, c), 'd,e'"), ['a', '(b, c)', "'d,e'"]);
});

// ---------------------------------------------------------------------- T7
test('T7 an envelope whose budget cannot be read is a GAP, not a pass', () => {
    const rows = scanText([
        'async function call(work, timeoutPromise) {',
        '    return Promise.race([',
        '        work({ timeout: 9000 }),',
        '        timeoutPromise',
        '    ]);',
        '}',
    ].join('\n'));
    assert.deepStrictEqual(verdicts(rows), ['gap'], JSON.stringify(rows));
    assert.ok(/cannot resolve/.test(rows[0].why), rows[0].why);
});

// ---------------------------------------------------------------------- T8
test('T8 a timer with no envelope is out of scope, not a finding', () => {
    const rows = scanText([
        'function later(fn) {',
        '    return setTimeout(fn, 30000);',
        '}',
        'const opts = { timeout: 9000 };',
    ].join('\n'));
    assert.deepStrictEqual(rows, [], JSON.stringify(rows));
});

// ---------------------------------------------------------------------- T9
test('T9 the timer that IS the envelope is the budget, never an inner site', () => {
    const rows = scanText(envelope('1000', '5000'));
    assert.strictEqual(rows.length, 1, 'only the inner option is a site: ' + JSON.stringify(rows));
    assert.strictEqual(rows[0].kind, 'option');
});

// --------------------------------------------------------------------- T10
test('T10 prose is not a site: a `timeout:` in a comment is text', () => {
    const rows = scanText([
        '// call({ timeout: 99999 }) inside Promise.race([x, setTimeout(y, 1000)])',
        'async function call(work) {',
        '    return Promise.race([work({ timeout: 500 }), new Promise((_, rej) => setTimeout(rej, 1000))]);',
        '}',
    ].join('\n'));
    assert.deepStrictEqual(verdicts(rows), ['bounded'], JSON.stringify(rows));
    assert.strictEqual(rows[0].line, 3);
});

// --------------------------------------------------------------------- T11
test('T11 scanText is pure: two runs on one source agree', () => {
    const src = envelope('30000', '5000');
    assert.deepStrictEqual(scanText(src), scanText(src));
});

// --------------------------------------------------------------------- T12
test('T12 every allow-list row has a reason and a closed decision', () => {
    for (const row of ALLOW) {
        assert.ok(row.file && row.call && row.why, 'incomplete row: ' + JSON.stringify(row));
        assert.ok(['ok', 'gap'].includes(row.decision), 'decision must be ok or gap: ' + row.decision);
        assert.ok(row.why.length > 30, 'the reason must say something: ' + row.why);
    }
});

test('T12b a stale allow-list row fails: it matches nothing in the scanned rows', () => {
    const rows = scanText(envelope('1000', '5000'));
    const stale = staleAllowEntries(rows);
    assert.strictEqual(stale.length, ALLOW.length, 'no fixture row can satisfy a lib/ decision');
    assert.ok(stale.every((s) => s.file.includes('/')), JSON.stringify(stale));
});

// --------------------------------------------------------------------- T13
test('T13 the CLI fails a violating fixture and passes a bounded one, with --json', () => {
    const bad = tree({
        'lib/connector.js': envelope('30000', '5000'),
        'lib/vendor/mycelium/VENDOR.json': JSON.stringify({ files: [] }),
    });
    const good = tree({
        'lib/connector.js': envelope('1000', '5000'),
        'lib/vendor/mycelium/VENDOR.json': JSON.stringify({ files: [] }),
    });
    try {
        const badRun = cli(bad);
        assert.strictEqual(badRun.status, 1, 'a violation must exit 1: ' + badRun.stdout);
        const payload = JSON.parse(badRun.stdout);
        assert.strictEqual(payload.schema, 'vant.timeout-budget/1');
        assert.strictEqual(payload.violations.length, 1);
        assert.strictEqual(payload.violations[0].file, 'lib/connector.js');
        assert.deepStrictEqual(Object.keys(payload).sort(),
            ['bounded', 'gaps', 'nested', 'schema', 'seen', 'stale', 'target', 'unresolved', 'violations']);

        const goodRun = cli(good);
        assert.strictEqual(goodRun.status, 0, 'a bounded site must exit 0: ' + goodRun.stdout);
        assert.strictEqual(JSON.parse(goodRun.stdout).bounded, 1);
    } finally {
        rm(bad);
        rm(good);
    }
});

// --------------------------------------------------------------------- T14
test('T14 this tree: the measured counts, and the one real gap by name', () => {
    const { rows, seen } = scan(ROOT);
    const byVerdict = (v) => rows.filter((r) => r.verdict === v && !(v === 'violation' && r.decision));
    // 101, up from 100 (vant#640). The new site is lib/orphan-reaper.js's
    // `timeout:` REPORT FIELD (the value it prints for an orphaned hold), not an
    // options object and not a call. It sits under no envelope, so the scan
    // judges nothing new; the ratchet still moves because the census counted it.
    //
    // 103, up from 101 (round 86, two sites, both stored fields rather than a
    // second envelope): lib/escrow.js's hold row now writes `timeout:` (the
    // absolute cross-process expiry #639 added beside the monotonic pair), and
    // lib/cron.js's child spawn carries `timeout: timeoutMs` (#638's bounded
    // run). Neither nests under an envelope, so rows stays at the one named gap
    // and no verdict moved.
    // 105, up from 103. Two sites, both a real bound rather than a second
    // envelope: lib/config.js's keychain `execFileSync` timeout (1500ms,
    // vant#599) and lib/webhooks.js's ROTATION_WINDOW_MS (24h, the window a
    // rotated webhook secret stays verifiable). Neither nests under an
    // envelope, so the one named gap is unchanged.
    // 109, up from 105 (round 100): the security lanes added four numeric
    // bounds in lib/ (mesh status, traveler reconcile, connectors worker and
    // the record-algorithm path). None nests under an envelope, so the scan
    // still finds one nested site and the one named gap is unchanged.
    // 110, up from 109 (T1010, vant#789): `_fetchText`'s deferral sleep
    // (`setTimeout(resolve, waitMs)`), bounded by DEFERRAL_CEILING_MS and never
    // longer than the server-named wait. It does not nest under an envelope, so
    // the one named gap is unchanged.
    // 111, up from 110 (T1014, vant#792 req 3): `GIT_TIMEOUT` (4000ms) bounds
    // every `git` call the drift gate makes, so a hung git cannot stall a
    // restore. It does not nest under an envelope, so the one named gap is
    // unchanged.
    // 113, up from 111 (T1018, vant#792 req 1): the restore drill spawns two
    // children - the restore itself and the `brain delete` reap - and each
    // carries `timeout: DRILL_CHILD_TIMEOUT_MS` (180000ms, declared once), so a
    // hung child cannot hold the drill open. Neither nests under an envelope,
    // so the one named gap is unchanged.
    // 115, up from 113 (vant#814): the remote brain read now passes
    // `timeout: REMOTE_FETCH_TIMEOUT_MS` to network.fetchJson, and the OpenAI
    // embedder's per-call `AbortSignal.timeout(this.timeoutMs)` - two sites
    // that used to carry no deadline at all.
    // 116 (T1023): the git CLI fallback in lib/branch.js carries
    // `timeout: 15000`, the last gap the deadline scan reported.
    // 117 (T1043): `_fetchRemote` now chooses between two options objects (the
    // literal-loopback door opts out of the DOMAIN check only), so the same
    // deadline is written twice. Both nest under the same envelope-free call,
    // so the one named gap is unchanged.
    // 118 (T1147): `shell.spawn` arms a kill timer
    // `setTimeout(..., Math.max(0, Number(timeoutMs)))` after validating the
    // child timeout. It does not nest under an envelope, so the one named gap
    // is unchanged.
    // 119 (T1198): `lib/brain-history.js` passes `timeout: GIT_TIMEOUT_MS` to
    // its bounded git subprocess, so a hung git cannot stall the signed-history
    // gate. It does not nest under an envelope, so the one named gap is unchanged.
    // 120 (T1250-VANT-0Z51Z): lib/lock.js's new async exclusive-wait poll uses
    // `setTimeout(attempt, Math.min(ASYNC_POLL_MS, Math.max(1, deadline - now)))`,
    // a bounded retry timer with no outer envelope. The one named gap is unchanged.
    // 121 (T1253-VANT-A37G3): lib/memory.js queues successful memory audit rows
    // and arms one `setTimeout(flushMemoryAudit, MEMORY_AUDIT_FLUSH_MS)` (5000ms)
    // timer, unref'd, with no outer envelope. The one named gap is unchanged.
    assert.strictEqual(seen, 121, 'numeric timeout sites in lib/ (a new one changes this number)');
    assert.strictEqual(rows.length, 1, 'sites nested under an envelope (was 1: lib/remote.js:183)');
    assert.strictEqual(byVerdict('bounded').length, 0, JSON.stringify(byVerdict('bounded')));
    assert.strictEqual(byVerdict('violation').length, 0, 'every violation must carry a decision row');
    assert.strictEqual(byVerdict('unresolved').length, 0);

    const gaps = rows.filter((r) => r.decision === 'gap' || r.verdict === 'gap');
    assert.strictEqual(gaps.length, 1, JSON.stringify(gaps));
    assert.strictEqual(gaps[0].file, 'lib/remote.js');
    assert.strictEqual(gaps[0].verdict, 'violation', 'a symbolic tie: inner `timeoutMs` == envelope `timeoutMs`');
    assert.ok(/timeoutMs/.test(gaps[0].why || gaps[0].reason || ''), 'the gap names the symbol');
    assert.deepStrictEqual(staleAllowEntries(rows), [], 'every allow-list row still matches a live site');
});

console.log('\n=== timeout budget pins: ' + passed + ' passed, ' + failed + ' failed ===\n');
process.exit(failed ? 1 : 0);
