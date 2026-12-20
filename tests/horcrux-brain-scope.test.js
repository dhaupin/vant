#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-horcrux-scope');

/**
 * A stone needs a named payload scope (vant#792, req 6 - the default footgun).
 *
 *   S1  one brain + no scope resolves to that brain (no refusal, no guess)
 *   S2  zero brains + no scope answers the active name, never "nothing"
 *   S3  two brains + no scope REFUSES, naming the brains and both ways out
 *   S4  `all` and `*` are the explicit full-install opt-in
 *   S5  a list is trimmed, and duplicates collapse
 *   S6  an empty list is still the #219 caller error
 *   S7  the LIVE tree refuses an unscoped stone and names the active brain
 *   S8  the CLI refuses before writing anything (no silent mega-stone)
 *   S9  `--brains <one>` mints a stone holding exactly that brain
 *   S10 `--brains` with no value is a usage error, not a sweep
 *
 * Run: node tests/horcrux-brain-scope.test.js
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then(() => { results.passed++; console.log('  \u2713 ' + name); })
        .catch((e) => { results.failed++; console.log('  \u2717 ' + name + ': ' + String(e.message || e).split('\n')[0]); });
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function eq(actual, expected, msg) {
    if (actual !== expected) throw new Error((msg || 'mismatch') + ': ' + JSON.stringify(actual) + ' !== ' + JSON.stringify(expected));
}

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

const transform = require(path.join(ROOT, 'lib', 'transform'));
const activeBrain = require('./active-brain').resolveActiveBrain(ROOT);
const STONE = path.join(ROOT, '.stone-scope-' + process.pid + '.svg');
const PASSWORD = 'scope-pw';

function refusal(fn) {
    try { fn(); } catch (e) { return e; }
    return null;
}

function runCli(args) {
    return spawnSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 240000,
        env: { ...process.env, VANT_BRAIN_PASSWORD: PASSWORD, VANT_GATE_QUIET: '1' }
    });
}

(async () => {
    console.log('=== horcrux payload scope pins (#792 req 6) ===\n');

    // --- the pure scope math -------------------------------------------------
    await test('S1 one brain + no scope resolves to that brain', () => {
        const s = transform._stoneScope(null, ['solo'], 'solo');
        eq(s.scope, 'active');
        eq(JSON.stringify(s.brains), JSON.stringify(['solo']));
    });

    await test('S2 zero brains + no scope answers the active name, never nothing', () => {
        const s = transform._stoneScope(null, [], 'vant');
        eq(s.scope, 'active');
        eq(JSON.stringify(s.brains), JSON.stringify(['vant']));
    });

    await test('S3 two brains + no scope REFUSES and names both ways out', () => {
        const e = refusal(() => transform._stoneScope(null, ['alpha', 'beta'], 'alpha'));
        assert(e, 'an unscoped stone over two brains must refuse');
        eq(e.code, 'VAF_REQUIRED_FIELD');
        assert(/alpha, beta/.test(e.message), 'the refusal names the brains: ' + e.message);
        assert(/--brains <names>/.test(e.message), 'it names the list form');
        assert(/--brains all/.test(e.message), 'it names the full-install form');
    });

    await test('S4 `all` and `*` are the explicit full-install opt-in', () => {
        for (const word of ['all', '*', 'ALL']) {
            const s = transform._stoneScope(word, ['alpha', 'beta'], 'alpha');
            eq(s.scope, 'all', word);
            eq(s.brains, null, word + ' passes no filter');
        }
    });

    await test('S5 a list is trimmed and deduplicated', () => {
        const s = transform._stoneScope(' alpha , beta ,alpha ', ['alpha', 'beta'], 'alpha');
        eq(s.scope, 'list');
        eq(JSON.stringify(s.brains), JSON.stringify(['alpha', 'beta']));
    });

    await test('S6 an empty list is still the #219 caller error', () => {
        const e = refusal(() => transform._stoneScope(' , ', ['alpha'], 'alpha'));
        assert(e, 'an empty scope must refuse');
        eq(e.code, 'VAF_REQUIRED_FIELD');
        assert(/zero brain names/.test(e.message), e.message);
    });

    // --- the live tree -------------------------------------------------------
    await test('S7 the LIVE tree refuses an unscoped stone and names the active brain', () => {
        const scope = transform.resolveStoneScope(activeBrain);
        eq(scope.scope, 'list');
        eq(JSON.stringify(scope.brains), JSON.stringify([activeBrain]));

        assert(scope.available.length > 1, 'this tree is multi-brain (the case under test)');
        const e = refusal(() => transform.resolveStoneScope(null));
        assert(e, 'the live tree must refuse an unscoped stone');
        eq(e.code, 'VAF_REQUIRED_FIELD');
        assert(e.message.includes(String(scope.available.length)), 'the refusal counts the brains');
        assert(e.message.includes(activeBrain), 'the refusal names the active brain as a valid choice');
    });

    // --- the CLI -------------------------------------------------------------
    await test('S8 the CLI refuses before writing anything', () => {
        try { fs.rmSync(STONE, { force: true }); } catch (_e) { /* absent */ }
        const r = runCli(['horcrux', 'create', STONE, PASSWORD]);
        assert(r.status !== 0, 'an unscoped create in a multi-brain tree must exit non-zero (got ' + r.status + ')');
        assert(/needs a scope/.test(r.stderr + r.stdout), 'the refusal is printed: ' + (r.stderr || r.stdout).slice(0, 400));
        assert(!fs.existsSync(STONE), 'no stone was written');
    });

    await test('S9 `--brains <one>` mints a stone holding exactly that brain', async () => {
        try { fs.rmSync(STONE, { force: true }); } catch (_e) { /* absent */ }
        const r = runCli(['horcrux', 'create', STONE, PASSWORD, '--brains', activeBrain]);
        eq(r.status, 0, 'create failed: ' + (r.stderr || r.stdout).slice(0, 600));
        assert(new RegExp('Payload scope: only ' + activeBrain).test(r.stdout), 'the scope is announced: ' + r.stdout.slice(0, 400));
        assert(fs.existsSync(STONE), 'the stone exists');

        const decoded = await transform.fromHorcrux(STONE, PASSWORD);
        const payload = decoded.payload || decoded;
        const names = Object.keys((payload.brainStorage || {}).brains || {});
        eq(JSON.stringify(names), JSON.stringify([activeBrain]), 'the stone holds exactly the scoped brain');
        fs.rmSync(STONE, { force: true });
    });

    await test('S10 `--brains` with no value is a usage error, not a sweep', () => {
        try { fs.rmSync(STONE, { force: true }); } catch (_e) { /* absent */ }
        const r = runCli(['horcrux', 'create', STONE, PASSWORD, '--brains']);
        assert(r.status !== 0, 'a valueless --brains must refuse');
        assert(/--brains needs a value/.test(r.stderr + r.stdout), 'the usage line is printed');
        assert(!fs.existsSync(STONE), 'no stone was written');
    });

    console.log('\n=== horcrux scope pins: ' + results.passed + ' passed, ' + results.failed + ' failed ===');
    process.exit(results.failed ? 1 : 0);
})();
