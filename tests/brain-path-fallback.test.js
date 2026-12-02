#!/usr/bin/env node
/**
 * getBrainPath() traversal fallback.
 *
 * When vaf.checkPathTraversal() blocked the configured brain path (e.g.
 * storage.path = '../elsewhere/models'), getBrainPath() tried to reassign
 * its `const brainPath` and threw "TypeError: Assignment to constant
 * variable" instead of falling back to models/private/<brain>. brain.js
 * also calls getBrainPath() from a setImmediate at load, so the TypeError
 * crashed the whole process.
 *
 * Run: node tests/brain-path-fallback.test.js
 */
'use strict';

const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r && r.success) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

console.log('\nBRAIN PATH FALLBACK TESTS\n');

test('traversal-blocked storage.path falls back instead of throwing', () => {
    // Child process: the patched config and brain.js's load-time
    // setImmediate must not leak into (or crash) this runner.
    const script = `
        const path = require('path');
        const config = require(path.join(${JSON.stringify(ROOT)}, 'lib', 'config'));
        const orig = config.get;
        config.get = function (k, ...a) {
            return k === 'storage.path' ? '../elsewhere/models' : orig.call(this, k, ...a);
        };
        const brain = require(path.join(${JSON.stringify(ROOT)}, 'lib', 'brain'));
        let out;
        try { out = { ok: true, p: brain.getBrainPath() }; }
        catch (e) { out = { ok: false, err: e.constructor.name + ': ' + e.message }; }
        process.stdout.write('\\nRESULT ' + JSON.stringify(out) + '\\n');
    `;
    const env = Object.assign({}, process.env);
    delete env.VANT_BRAIN; // the env override short-circuits the path logic
    const r = spawnSync(process.execPath, ['-e', script], { cwd: ROOT, env, encoding: 'utf8', timeout: 60000 });
    const line = (r.stdout || '').split('\n').find(l => l.startsWith('RESULT '));
    if (!line) return { success: false, error: 'no result; status=' + r.status + ' ' + (r.stderr || '').slice(-300) };
    const out = JSON.parse(line.slice(7));
    const ok = out.ok && out.p.startsWith('models/private/') && !out.p.includes('..') && r.status === 0;
    return { success: ok, error: JSON.stringify(out) + ' status=' + r.status };
});

console.log(`\n  Passed: ${results.passed}  Failed: ${results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
