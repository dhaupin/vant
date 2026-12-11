#!/usr/bin/env node
/**
 * scripts/audit-swallow.js pins (vant#550).
 *
 * Round 10 found ten modules shaped `try { if (!sandbox.canX()) throw ... }
 * catch (e) {}`: the refusal was raised inside the try and eaten, so a
 * configured deny blocked nothing. Round 10b found two more behind a
 * comment-only catch. The class reappeared twice after being called fixed, so
 * the pins are:
 *
 *   1. BOTH historical shapes fail: empty catch, comment-only catch
 *   2. a catch that does something but never names the error fails ('silent')
 *   3. a rethrow passes, a refusal return passes, carrying `e.message` passes
 *   4. a try that raises no verdict is not this scan's business
 *   5. a `throw` inside a message string and a `catch` inside a comment are
 *      not hits (the blanker, proved on a regex literal with braces)
 *   6. this tree has 0 findings, and the ledger is empty today
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCANNER = path.join(ROOT, 'scripts', 'audit-swallow.js');
const { scan, scanText, computeStale, ALLOW } = require(SCANNER);

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + String(e.message || e).split('\n')[0]); }
}

function tree(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-swallow-'));
    for (const [rel, text] of Object.entries(files)) {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, text);
    }
    return dir;
}
const cli = (dir) => spawnSync(process.execPath, [SCANNER, '--json', '--target', dir], { encoding: 'utf8', timeout: 30000 });
const rm = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_e) { /* leave */ } };

/** The round-10 shape, with the catch body swapped in. */
const shell = (catchBody) => [
    'function write(ctx) {',
    '    try {',
    '        if (!sandbox.canWrite(ctx)) throw new Error("denied");',
    '        return doWrite(ctx);',
    '    } catch (e) {',
    catchBody,
    '    }',
    '}',
    ''
].join('\n');

console.log('\naudit-swallow pins (vant#550)\n');

test('P1 the empty catch `catch (e) {}` is a finding, shape empty', () => {
    const { findings } = scan(tree({ 'lib/a.js': shell('') }));
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].shape, 'empty');
    assert.strictEqual(findings[0].line, 2);
});
test('P2 the comment-only catch is a finding, shape comment-only', () => {
    const { findings } = scan(tree({ 'lib/b.js': shell('        // it cannot happen') }));
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].shape, 'comment-only');
});
test('P3 a catch that acts but never names the error is a finding, shape silent', () => {
    const { findings } = scan(tree({ 'lib/c.js': shell("        console.log('write failed');") }));
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].shape, 'silent');
});
test('P4 a rethrow passes (the verdict reaches the caller)', () => {
    const { findings } = scan(tree({ 'lib/d.js': shell('        throw e;') }));
    assert.deepStrictEqual(findings, []);
});
test('P5 a refusal return passes ({ ok: false } restates the verdict)', () => {
    const { findings } = scan(tree({ 'lib/e.js': shell('        return { ok: false, code: e.code };') }));
    assert.deepStrictEqual(findings, []);
});
test('P6 carrying the caught error into the result passes (e.message)', () => {
    const { findings } = scan(tree({ 'lib/f.js': shell('        results.push({ error: e.message });') }));
    assert.deepStrictEqual(findings, []);
});
test('P7 a try that raises no verdict is not this scan\'s business', () => {
    const src = [
        'function f() {',
        '    try { JSON.parse("{bad"); } catch (e) { }',
        '}',
        ''
    ].join('\n');
    assert.deepStrictEqual(scanText(src), []);
});
test('P8 a `throw` inside a message string is not a verdict', () => {
    const src = [
        'function f() {',
        '    try { const s = "sandbox.canWrite will throw"; } catch (e) { }',
        '}',
        ''
    ].join('\n');
    assert.deepStrictEqual(scanText(src), []);
});
test('P9 the catch is found after a regex literal with braces and a template literal', () => {
    // A regex-based brace matcher reads `/[{}]/` as two opens and loses the
    // catch; the line pin makes that failure loud.
    const src = [
        'function f(s) {',
        '    const t = s.replace(/[{}]/g, "");',
        '    try {',
        '        if (!gate.check(s)) throw new Error("denied");',
        '        return `${t}`;',
        '    } catch (e) {',
        '    }',
        '}',
        ''
    ].join('\n');
    const hits = scanText(src);
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].catchLine, 6);
    assert.strictEqual(hits[0].shape, 'empty');
});
test('P10 staleRows is pure: a ledger row with no live swallow is stale', () => {
    const stale = computeStale([{ file: 'lib/ghost.js', line: 9, why: 'x' }], []);
    assert.strictEqual(stale.length, 1);
    assert.deepStrictEqual(computeStale([{ file: 'lib/ghost.js', line: 9, why: 'x' }], [{ file: 'lib/ghost.js', line: 9 }]), []);
});
test('P11 this tree has 0 findings, 0 stale, and the ledger is empty today', () => {
    const { findings, stale, verdictCatches } = scan(ROOT);
    assert.deepStrictEqual(findings, []);
    assert.deepStrictEqual(stale, []);
    assert.deepStrictEqual(ALLOW, [], 'every historical shape is fixed; a row here is a new decision, not a legacy exemption');
    assert.ok(verdictCatches >= 5, 'the scan found ' + verdictCatches + ' verdict-raising try blocks on this tree');
});
test('P12 the CLI exits 1 on a fixture', () => {
    const dir = tree({ 'lib/bad.js': shell('') });
    const out = cli(dir);
    try {
        assert.strictEqual(out.status, 1, 'stderr: ' + out.stderr);
        assert.strictEqual(JSON.parse(out.stdout).findings[0].file, 'lib/bad.js');
    } finally { rm(dir); }
});

console.log(`\n=== audit-swallow pins: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed ? 1 : 0);
