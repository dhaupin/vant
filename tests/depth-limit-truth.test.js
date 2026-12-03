#!/usr/bin/env node
/**
 * Round 6 — the depth limits that never left the config table.
 *
 * `lib/config.js` declares a `recursion` section (maxDepth + nine per-operation
 * caps) plus `event.maxEmitDepth` and `agents.maxDelegateDepth`, and
 * `config.example.ini` documents them. `lib/recursion.js getMaxDepth()` answered
 * its hardcoded 10 whatever was declared — the function body was `return
 * defaultDepth;` behind a comment about the config-load cycle. So every one of
 * those knobs was a table entry nothing consulted: `VANT_RECURSION_MAX_DEPTH=2`
 * changed nothing, and `msg.maxPublishDepth` (ENV_REGISTRY + ini) was read by
 * no code at all.
 *
 * The cycle the old comment names is real (audit -> event -> guard.check ->
 * config.load -> _checkRead -> event), so the fix is an INJECTION: config.load()
 * pushes the declared limits into the guard via `setLimits`, and the guard never
 * requires config. `msg.publish` passes its own more-specific knob as the
 * override the guard already accepts.
 *
 * Run: node tests/depth-limit-truth.test.js
 */

const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  ✗ ${name}: ${e.message}`); }
}

// A fresh process, so config/env resolution is not polluted by this one.
function inChild(env, script) {
    return execFileSync(process.execPath, ['-e', script], {
        cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 30000
    }).trim().split('\n').pop();
}

console.log('\n🪜  DEPTH-LIMIT TRUTH\n');

const guard = require('../lib/recursion');

test('setLimits() makes a declared maxDepth real', () => {
    guard.reset();
    guard.setLimits({ maxDepth: 2 });
    const a = guard.check('opt:deep');
    const b = guard.check('opt:deep');
    const c = guard.check('opt:deep');
    guard.setLimits(null);
    guard.reset();
    if (a.allowed !== true || b.allowed !== true) return { success: false, error: 'blocked too early: ' + JSON.stringify([a, b]) };
    if (c.allowed !== false || c.max !== 2) return { success: false, error: 'the declared cap was ignored: ' + JSON.stringify(c) };
    return { success: true };
});

test('a per-operation row wins over maxDepth for its own family', () => {
    guard.reset();
    guard.setLimits({ maxDepth: 10, emit: 1 });
    const e1 = guard.check('emit:thing');
    const e2 = guard.check('emit:thing');
    const other = guard.check('publish:thing');
    guard.setLimits(null);
    guard.reset();
    if (e2.allowed !== false || e2.max !== 1) return { success: false, error: 'the emit row was ignored: ' + JSON.stringify(e2) };
    if (e1.allowed !== true || other.allowed !== true) return { success: false, error: 'over-reach into other families' };
    return { success: true };
});

test('a declared 0 is a freeze, not "unset"', () => {
    guard.reset();
    guard.setLimits({ maxDepth: 0 });
    const c = guard.check('opt:freeze');
    guard.setLimits(null);
    guard.reset();
    return c.allowed === false ? { success: true } : { success: false, error: 'zero was treated as unset: ' + JSON.stringify(c) };
});

test('an EMPTY limits object is not zero — the default stands', () => {
    guard.reset();
    guard.setLimits({});
    const c = guard.check('opt:empty');
    guard.setLimits(null);
    guard.reset();
    // Number(null) === 0 would block at depth 0; an unset row must not coerce.
    return c.allowed === true && c.max === 10 ? { success: true } : { success: false, error: JSON.stringify(c) };
});

test('VANT_RECURSION_MAX_DEPTH reaches the guard through config.load()', () => {
    const out = inChild({ VANT_RECURSION_MAX_DEPTH: '2' },
        "require('./lib/config').get('recursion');const g=require('./lib/recursion');console.log(g.getMaxDepth('some:op',10));");
    return out === '2' ? { success: true } : { success: false, error: 'guard answered ' + out };
});

test('VANT_EVENT_MAX_EMIT_DEPTH and VANT_AGENTS_MAX_DELEGATE_DEPTH reach their families', () => {
    const out = inChild({ VANT_EVENT_MAX_EMIT_DEPTH: '1', VANT_AGENTS_MAX_DELEGATE_DEPTH: '2' },
        "require('./lib/config').get('recursion');const g=require('./lib/recursion');console.log(g.getMaxDepth('emit:x',10)+'/'+g.getMaxDepth('delegate:y',10));");
    return out === '1/2' ? { success: true } : { success: false, error: 'guard answered ' + out };
});

test('msg.maxPublishDepth caps the publish guard (a self-republishing handler)', () => {
    const out = inChild({ VANT_MSG_MAX_PUBLISH_DEPTH: '1' },
        "const m=require('./lib/msg');const bus=new m.Msg();let nested=null;bus.subscribe('loop',()=>{if(nested===null)nested=bus.publish('loop','again');});bus.publish('loop','first');console.log(String(nested));");
    return out === 'false' ? { success: true } : { success: false, error: 'nested publish answered ' + out };
});

test('control: with the declared default the same self-republish is allowed', () => {
    const out = inChild({ VANT_MSG_MAX_PUBLISH_DEPTH: '' },
        "const m=require('./lib/msg');const bus=new m.Msg();let nested=null;bus.subscribe('loop2',()=>{if(nested===null)nested=bus.publish('loop2','again');});bus.publish('loop2','first');console.log(String(nested));");
    return out === 'true' ? { success: true } : { success: false, error: 'nested publish answered ' + out };
});

test('with nothing declared the guard still allows depth 3', () => {
    guard.reset();
    guard.setLimits(null);
    const a = guard.check('opt:plain');
    const b = guard.check('opt:plain');
    const c = guard.check('opt:plain');
    guard.reset();
    return a.allowed && b.allowed && c.allowed ? { success: true } : { success: false, error: 'the default cap moved' };
});

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
