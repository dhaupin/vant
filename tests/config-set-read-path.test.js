#!/usr/bin/env node
/**
 * `vant config set` pins - the store the operator writes is the one the
 * runtime reads.
 *
 * setConfig persisted into the brain config file and printed
 * "✓ Set k v (persisted to …)", but get() only consulted that file when the
 * caller passed { brain }. Every runtime reader calls get(k), so a set was
 * invisible to all of them: the CLI wrote, nothing ever read. The value also
 * landed as a STRING ("1") whatever the registry declared.
 *
 * Run: node tests/config-set-read-path.test.js
 */

'use strict';

const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');

const _SB = require('./scratch-brain');
const _SCRATCH_BRAIN = _SB.scratchBrain('cfg-read-' + process.pid);

const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

function child(code, brain, extraEnv = {}) {
    return execFileSync(process.execPath, ['-e', code], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30000,
        env: { ...process.env, VANT_BRAIN: brain, VANT_GATE_QUIET: '1', VANT_BRAIN_QUIET: '1', ...extraEnv }
    }).trim().split('\n').pop();
}

const readGet = (key) => `const c=require('./lib/config');console.log(String(c.get(${JSON.stringify(key)})));`;
const readSet = (key, value) => `const c=require('./lib/config');c.setConfig(${JSON.stringify(key)}, ${JSON.stringify(value)});`;

function freshBrain(name) {
    _SB.scratchBrain(name);
    return name;
}

console.log('\n🔧 CONFIG SET -> GET PINS\n');

test('a value set in one process is visible to the next', () => {
    const b = freshBrain('cfg-read-a-' + process.pid);
    child(readSet('prune.staleDays', 7), b);
    const got = child(readGet('prune.staleDays'), b);
    return got === '7' ? { success: true } : { success: false, error: `fresh get returned ${got} (the persisted value never reached a reader)` };
});

test('an exported env var still wins over the persisted value', () => {
    const b = freshBrain('cfg-read-b-' + process.pid);
    child(readSet('prune.staleDays', 7), b);
    const got = child(readGet('prune.staleDays'), b, { VANT_PRUNE_STALE_DAYS: '42' });
    return got === '42' ? { success: true } : { success: false, error: `env lost to the persisted value (got ${got})` };
});

test('a runtime flag still wins over both', () => {
    const b = freshBrain('cfg-read-c-' + process.pid);
    child(readSet('prune.staleDays', 7), b);
    const got = child(
        "const c=require('./lib/config');c.set('prune.staleDays', 11);console.log(String(c.get('prune.staleDays')));",
        b
    );
    return got === '11' ? { success: true } : { success: false, error: `flag lost (got ${got})` };
});

test('the registry type is the write contract (numbers stay numbers)', () => {
    const b = freshBrain('cfg-read-d-' + process.pid);
    const typed = child(
        "const c=require('./lib/config');c.setConfig('prune.staleDays', '15');console.log(typeof c.get('prune.staleDays')+':'+c.get('prune.staleDays'));",
        b
    );
    if (typed !== 'number:15') return { success: false, error: `in-process value is ${typed}` };
    const fresh = child(
        "const c=require('./lib/config');console.log(typeof c.get('prune.staleDays')+':'+c.get('prune.staleDays'));",
        b
    );
    if (fresh !== 'number:15') return { success: false, error: `persisted value is ${fresh}` };
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'models', 'private', b, 'config.json'), 'utf8'));
    return typeof raw.prune.staleDays === 'number'
        ? { success: true }
        : { success: false, error: `config.json holds a ${typeof raw.prune.staleDays}` };
});

test('booleans are coerced too', () => {
    const b = freshBrain('cfg-read-e-' + process.pid);
    child(readSet('prune.autoClean', 'true'), b);
    const got = child(readGet('prune.autoClean'), b);
    return got === 'true' ? { success: true } : { success: false, error: `autoClean read as ${got}` };
});

test('the explicit { brain } read path is unchanged', () => {
    const b = freshBrain('cfg-read-f-' + process.pid);
    child(readSet('prune.staleDays', 9), b);
    const got = child(
        "const c=require('./lib/config');console.log(String(c.get('prune.staleDays', null, {brain: c.currentBrainName()})));",
        b
    );
    return got === '9' ? { success: true } : { success: false, error: `{brain} read returned ${got}` };
});

test('a value resolved from the persisted store still passes the read gate', () => {
    const b = freshBrain('cfg-read-g-' + process.pid);
    child(readSet('prune.staleDays', 7), b);
    const out = child(
        "const sandbox=require('./lib/sandbox');" +
        "sandbox.defaultSandbox.setCapabilities({canRead:false, canWrite:false});" +
        "const c=require('./lib/config');" +
        "try { console.log('VALUE:'+c.get('prune.staleDays')); } catch(e) { console.log('REFUSED:'+e.message); }",
        b
    );
    return /^REFUSED/.test(out)
        ? { success: true }
        : { success: false, error: 'a read-denied sandbox still handed out the persisted value: ' + out };
});

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
