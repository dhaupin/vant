#!/usr/bin/env node
/**
 * scripts/dispatch-scan.js pins (vant#549).
 *
 * The scan exists because round 3 found the MCP door calling `tool.handler()`
 * directly after a rewrite orphaned the security chain: every registered tool
 * bypassed the fail-closed gate and every test still passed. So the pins are:
 *
 *   1. a direct `.handler(` call outside pipeline.run is a FINDING
 *   2. the same call inside `pipeline.run(...)` is the chain's own slot
 *   3. a mention in a comment or a string is not a call
 *   4. a bare local `handler(` is not matched (a caller passing one IN)
 *   5. a ledger row whose measured count moved is stale and fails
 *   6. this tree has 0 findings, and the reviewed rows are the dispatchers
 *      that own their handlers (the scheduler, the router)
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCANNER = path.join(ROOT, 'scripts', 'dispatch-scan.js');
const { scan, scanText, computeStale, ALLOW, IN_CHAIN } = require(SCANNER);

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + String(e.message || e).split('\n')[0]); }
}

function tree(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-scan-'));
    for (const [rel, text] of Object.entries(files)) {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, text);
    }
    return dir;
}
const cli = (dir) => spawnSync(process.execPath, [SCANNER, '--json', '--target', dir], { encoding: 'utf8', timeout: 30000 });
const rm = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_e) { /* leave */ } };

console.log('\ndispatch-scan pins (vant#549)\n');

test('P1 a direct tool.handler(params) outside pipeline.run is a finding', () => {
    const { findings } = scan(tree({ 'lib/door.js': 'async function go(tool, params) {\n    return await tool.handler(params);\n}\n' }));
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].file, 'lib/door.js');
    assert.strictEqual(findings[0].line, 2);
    assert.strictEqual(findings[0].expr, 'tool');
});
test('P2 the same call INSIDE pipeline.run is the chain\'s own slot (no finding)', () => {
    const src = [
        'async function go(tool, params) {',
        '    return await pipeline.run(',
        '        { operation: "x" },',
        '        async () => await tool.handler(params),',
        '        { mode: pipeline.PUBLIC }',
        '    );',
        '}',
        ''
    ].join('\n');
    const { findings } = scan(tree({ 'lib/door.js': src }));
    assert.deepStrictEqual(findings, []);
});
test('P3 a mention in a comment is not a call (two real comments exist for this bug)', () => {
    const src = '// previously called tool.handler(args) DIRECTLY, re-opening the bug\nmodule.exports = {};\n';
    assert.deepStrictEqual(scanText(src), []);
});
test('P4 a mention inside a string is not a call', () => {
    const src = 'const msg = "tool.handler(args)";\nmodule.exports = { msg };\n';
    assert.deepStrictEqual(scanText(src), []);
});
test('P5 a bare local handler(...) is NOT matched (a caller passing one in)', () => {
    const src = 'function run(handler) {\n    return handler("x");\n}\nmodule.exports = { run };\n';
    assert.deepStrictEqual(scanText(src), []);
});
test('P6 a call after a regex literal with braces keeps the right classification', () => {
    // The regex `/{/` used to unbalance a regex-based brace matcher, which then
    // read the pipeline range as never closed and flagged the slot.
    const src = [
        'function split(s) { return s.replace(/[{]/g, ""); }',
        'async function go(tool) {',
        '    return await pipeline.run({ operation: "x" }, async () => await tool.handler({}));',
        '}',
        ''
    ].join('\n');
    const hits = scanText(src);
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].inPipeline, true);
});
test('P7 a ledger row whose measured count moved is stale', () => {
    const stale = computeStale([{ file: 'lib/cron.js', calls: 3, why: 'x' }], new Map([['lib/cron.js', 2]]));
    assert.deepStrictEqual(stale, [{ file: 'lib/cron.js', pinned: 3, measured: 2 }]);
    assert.deepStrictEqual(computeStale([{ file: 'lib/cron.js', calls: 3, why: 'x' }], new Map([['lib/cron.js', 3]])), []);
});
test('P8 this tree has 0 findings and 0 stale rows', () => {
    const { findings, stale } = scan(ROOT);
    assert.deepStrictEqual(findings, []);
    assert.deepStrictEqual(stale, []);
});
test('P9 the reviewed dispatchers are the scheduler and the router, by name', () => {
    assert.deepStrictEqual(ALLOW.map((a) => a.file).sort(), ['lib/cron.js', 'lib/server.js']);
    const cron = ALLOW.find((a) => a.file === 'lib/cron.js');
    assert.strictEqual(cron.calls, 3, 'the scheduler fires three registered handlers today');
    assert.ok(/REGISTERED/i.test(cron.why), 'the reason names the dispatch path, not the file');
});
test('P10 the MCP call is pinned as IN the chain, so it cannot drift out silently', () => {
    const { chain } = scan(ROOT);
    assert.deepStrictEqual(IN_CHAIN.map((r) => r.file), ['lib/mcp.js']);
    assert.strictEqual(chain.length, 1);
    assert.strictEqual(chain[0].calls, 1);
});
test('P11 the CLI exits 1 on a fixture', () => {
    const dir = tree({ 'lib/bad.js': 'const x = tool.handler(1);\n' });
    const out = cli(dir);
    try {
        assert.strictEqual(out.status, 1, 'stderr: ' + out.stderr);
        assert.strictEqual(JSON.parse(out.stdout).findings[0].file, 'lib/bad.js');
    } finally { rm(dir); }
});

console.log(`\n=== dispatch-scan pins: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed ? 1 : 0);
