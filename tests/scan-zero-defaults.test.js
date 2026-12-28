#!/usr/bin/env node
/**
 * scripts/scan-zero-defaults.js pins.
 *
 * The scan exists because `||` collapses a deliberate 0 into the default, and
 * the escrow instance answered `{ allowed: true, available: 1000 }` for an
 * identity created with `defaultBudget: 0`. So the pins are:
 *
 *   1. the issue's own case (`defaultBudget: 0`) is FLAGGED as a fallback
 *   2. both shapes are flagged: `|| 1000` and `|| defaultBudget`
 *   3. honest forms are not: `|| 0`, a string, a container, a logical OR
 *      between two conditions, and `settleListing` (no `ttl` inside it)
 *   4. the CLI fails a fixture and passes this tree
 *   5. every allow-list entry still matches a live hit (no stale blessing)
 *   6. the deferred debt is pinned, and escrow keeps its 0
 */
// (T1205-VANT-Z1KKV) This suite exercises legacy standalone library paths.
process.env.VANT_GATE_STRICT = process.env.VANT_GATE_STRICT ?? '0';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCANNER = path.join(ROOT, 'scripts', 'scan-zero-defaults.js');
const { scan, scanText } = require(SCANNER);

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + String(e.message || e).split('\n')[0]); }
}

function tree(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-zero-'));
    for (const [rel, text] of Object.entries(files)) {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, text);
    }
    return dir;
}
const cli = (dir) => spawnSync(process.execPath, [SCANNER, '--json', '--target', dir, '--dir', '.'], { encoding: 'utf8', timeout: 30000 });
const rm = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_e) { /* leave */ } };

console.log('\n=== zero-default scan pins ===\n');

// ---------- 1. the issue's case is a finding ----------
test('the escrow case (`defaultBudget: 0` swallowed by ||) is flagged', () => {
    const hits = scanText('const budget = options.defaultBudget || 1000;');
    assert.strictEqual(hits.length, 1, 'expected one hit, got ' + JSON.stringify(hits));
    assert.strictEqual(hits[0].key, 'defaultBudget');
    assert.strictEqual(hits[0].fallback, '1000');
});

test('`maxHolds: 0` is flagged too (the second case the issue names)', () => {
    const hits = scanText('maxHolds: options.maxHolds || 100,');
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].key, 'maxHolds');
});

// ---------- 2. both shapes ----------
test('shape 1: `|| <number>` is flagged', () => {
    assert.strictEqual(scanText('this.timeout = options.timeout || 30000;').length, 1);
});

test('shape 2: `|| <identifier>` is flagged when the fallback is a knob', () => {
    const hits = scanText('ttl: options.ttl || policy.maxTTL,');
    assert.strictEqual(hits.length, 1, 'expected one hit, got ' + JSON.stringify(hits));
    assert.strictEqual(hits[0].fallback, 'policy.maxTTL');
});

test('shape 2 needs a terminator: a default ends its expression', () => {
    // `a || b` inside a condition is a logical OR, not a default.
    assert.deepStrictEqual(scanText('const ok = x.max || y.max > 3;'), []);
    assert.strictEqual(scanText('const m = x.max || y.max;').length, 1);
});

// ---------- 3. honest forms pass ----------
test('`|| 0` is not flagged: zero is already the answer', () => {
    assert.deepStrictEqual(scanText('const count = (entry.count || 0) + 1;'), []);
});

test('a string, a container and a plain boolean are not flagged', () => {
    assert.deepStrictEqual(scanText("const ttl = options.ttl || 'inherit';"), []);
    assert.deepStrictEqual(scanText('const caps = options.caps || [];'), []);
    assert.deepStrictEqual(scanText('const enabled = options.max || {};'), []);
});

test('a logical OR between two conditions is not flagged', () => {
    assert.deepStrictEqual(scanText('if (!Number.isInteger(ttlMs) || ttlMs < 0) {'), []);
    assert.deepStrictEqual(scanText('if (typeof maxMessages !== \'number\' || maxMessages < 1) {'), []);
});

test('cue words are whole words: `settleListing` holds no `ttl`', () => {
    assert.deepStrictEqual(scanText('if (settleListing) settleListing.trades = Math.max(0, (settleListing.trades || 1) - 1);'), []);
});

test('a commented example is prose, not a finding', () => {
    assert.deepStrictEqual(scanText('// const budget = options.budget || 1000;'), []);
    assert.deepStrictEqual(scanText(' * const budget = options.budget || 1000;'), []);
});

test('a quoted config key names the knob', () => {
    const hits = scanText("MAX_BODY_CHARS: config.get('network.maxBodyChars') || 32 * 1024,");
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].key, 'maxBodyChars');
});

// ---------- 4. the CLI on a fixture and on this tree ----------
test('a fixture tree with a zero-swallowing knob exits 1', () => {
    const dir = tree({ 'fixture.js': 'const budget = opts.defaultBudget || 1000;\n' });
    const r = cli(dir);
    const report = JSON.parse(r.stdout);
    rm(dir);
    assert.strictEqual(r.status, 1, 'expected exit 1, got ' + r.status + ': ' + r.stdout);
    assert.strictEqual(report.findings.length, 1);
    assert.strictEqual(report.findings[0].file, 'fixture.js');
});

test('a fixture tree with an honest default exits 0', () => {
    const dir = tree({ 'fixture.js': 'const budget = opts.defaultBudget ?? 1000;\nconst n = (x.count || 0) + 1;\n' });
    const r = cli(dir);
    rm(dir);
    assert.strictEqual(r.status, 0, 'expected exit 0, got ' + r.status + ': ' + r.stdout);
});

// ---------- 5. this tree ----------
test('this tree passes with zero unreviewed findings and no stale allow entry', () => {
    const { findings } = scan(ROOT, ['lib', 'bin']);
    assert.deepStrictEqual(findings.map((f) => f.file + ':' + f.line), [], 'unreviewed zero defaults');
    const r = spawnSync(process.execPath, [SCANNER, '--json'], { encoding: 'utf8', timeout: 60000 });
    assert.strictEqual(r.status, 0, 'CLI exit ' + r.status);
    const report = JSON.parse(r.stdout);
    assert.deepStrictEqual(report.stale, [], 'stale allow entries');
});

// ---------- 6. the debt is pinned, and escrow keeps its 0 ----------
test('the deferred list is empty (no zero-swallowing debt remains)', () => {
    const { allowed } = scan(ROOT, ['lib', 'bin']);
    const deferred = allowed.filter((r) => r.decision === 'deferred');
    // 37 -> 36 (vant#588): lib/connectors/node.js stopped reading `timeout ||`
    // - the ceilings are parsed by _positiveInt, so the deferred entry retired.
    // 36 -> 26 (T1022): ten rows were adjudicated rather than deferred -
    // every one of them a cap, a lifetime, a depth, a session ttl or an id
    // budget whose zero is the STRICTEST setting, so `||` flipped it back to
    // the permissive default. They are `??` now and their rows are retired.
    // 26 -> 0 (known-gaps wave): the remaining deadline/threshold/ttl rows use
    // `??` too, so a caller's deliberate 0 survives instead of restoring a
    // permissive fallback. Any new zero-swallow is an unreviewed finding.
    assert.strictEqual(deferred.length, 0,
        'deferred offenders changed: ' + deferred.length + ' (a new offender must be fixed, not deferred)');
});

test('escrow keeps `defaultBudget: 0` (the fail-open the issue names)', () => {
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'escrow.js'), 'utf8');
    assert.ok(!/defaultBudget\s*\|\|/.test(src), 'escrow still uses `||` on defaultBudget');
    assert.ok(/_numOr\(options\.defaultBudget/.test(src), 'escrow should keep 0 through _numOr');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-zero-esc-'));
    const cwd = process.cwd();
    const brain = process.env.VANT_BRAIN;
    let escrow;
    try {
        fs.mkdirSync(path.join(dir, 'models', 'private', 'zerodefault', 'orgchart'), { recursive: true });
        process.chdir(dir);
        process.env.VANT_BRAIN = 'zerodefault';
        const { Escrow } = require(path.join(ROOT, 'lib', 'escrow.js'));
        escrow = new Escrow({ defaultBudget: 0, maxHolds: 0 });
        assert.strictEqual(escrow.options.defaultBudget, 0, 'defaultBudget 0 became ' + escrow.options.defaultBudget);
        assert.strictEqual(escrow.options.maxHolds, 0, 'maxHolds 0 became ' + escrow.options.maxHolds);
        const verdict = escrow.canSpend('agent-unfunded', 1);
        assert.strictEqual(verdict.allowed, false, 'an unfunded identity was allowed to spend: ' + JSON.stringify(verdict));
        assert.strictEqual(verdict.available, 0, 'available was ' + verdict.available + ', so the 0 did not survive');
        assert.strictEqual(verdict.reason, 'budget_exceeded', 'refusal reason: ' + verdict.reason);
    } finally {
        try { process.chdir(cwd); } catch (_e) { /* nothing */ }
        if (brain === undefined) delete process.env.VANT_BRAIN; else process.env.VANT_BRAIN = brain;
        rm(dir);
    }
});

// (T1026) THE RATE FAMILY AND THE CALL FORM. The scanner's cue vocabulary
// lacked `window`/`rate`, and a numeric HELPER CALL after `||` was invisible
// (the regex only knew literals, booleans and identifiers). Both are why
// `maxPerMinute || envInt(process.env.VANT_QOS_MAX_PER_MINUTE, 60)` - a freeze
// that became 60 - passed this scan for months.
test('the rate family is a cue word (window, rate, depth, age)', () => {
    const hits = scanText('this.windowMs = options.windowMs || 60000;\n');
    assert.strictEqual(hits.length, 1, 'a window fallback was not flagged: ' + JSON.stringify(hits));
    assert.strictEqual(hits[0].key, 'windowMs');
    assert.strictEqual(scanText('this.maxRate = options.maxRate || 10;\n')[0].key, 'maxRate');
    assert.strictEqual(scanText('const d = opts.maxDepth || 10;\n')[0].key, 'maxDepth');
    assert.strictEqual(scanText('const a = opts.maxAge || 60;\n')[0].key, 'maxAge');
});

test('a numeric helper call after || is a default, and is flagged', () => {
    const src = 'maxPerMinute: (options && options.maxPerMinute) || envInt(process.env.VANT_QOS_MAX_PER_MINUTE, 60),\n';
    const hits = scanText(src);
    assert.strictEqual(hits.length, 1, 'the envInt fallback was not flagged: ' + JSON.stringify(hits));
    assert.strictEqual(hits[0].key, 'maxPerMinute');
    assert.strictEqual(scanText('const t = opts.ttl || parseInt(process.env.X, 10);\n').length, 1);
    assert.strictEqual(scanText('const n = opts.limit || numOr(x, 5);\n').length, 1);
});

test('a call that is NOT a numeric helper stays out of scope', () => {
    assert.strictEqual(scanText('const t = opts.ttl || makeThing();\n').length, 0,
        'an arbitrary call is not a numeric default');
    assert.strictEqual(scanText('const t = opts.ttl || loadConfig().ttl;\n').length, 0);
});

console.log('\n=== zero-default scan pins: ' + passed + ' passed, ' + failed + ' failed ===');
process.exit(failed === 0 && passed > 0 ? 0 : 1);
