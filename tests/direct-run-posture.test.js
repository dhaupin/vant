#!/usr/bin/env node
'use strict';
/**
 * A direct `node tests/<suite>.test.js` must behave like the sweep (round 431).
 *
 * The sweep runner gives every child a throwaway brain AND the standalone gate
 * posture (`VANT_GATE_STRICT=0`). A bare run got neither, so a suite that writes
 * brain state either edited the operator's brain or stopped at
 *
 *     Write permission required for succession operations
 *
 * with no cause and no remedy - a refusal that named neither the knob nor the
 * command. Two halves fixed that: `gate.refusalDetail()` makes the refusal carry
 * the gate's own reason (which names `VANT_GATE_STRICT`), and the suites that
 * assumed the harness posture now pin their own world.
 *
 * Discrimination: P2 fails against a tree without `refusalDetail` (the message
 * is the bare sentence), P1/P3/P5 fail if the runner stops exporting the
 * posture or a fixed suite drops its declaration.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;
function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String(e.message).split('\n')[0]);
    }
}

/** Run a child with a clean posture and a scratch brain; return {status, out}. */
function child(script, env) {
    const brain = 'dp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
    // An env value of `undefined` means UNSET here: a defined empty string is a
    // malformed VANT_GATE_STRICT (the gate fails closed on it), not an absence.
    const childEnv = { ...process.env, VANT_BRAIN: brain, VANT_BRAIN_QUIET: '1', VANT_GATE_QUIET: '1', ...env };
    for (const key of Object.keys(childEnv)) if (childEnv[key] === undefined) delete childEnv[key];
    const r = spawnSync(process.execPath, ['-e', script], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30000,
        env: childEnv,
    });
    fs.rmSync(path.join(ROOT, 'models', 'private', brain), { recursive: true, force: true });
    fs.rmSync(path.join(ROOT, 'models', 'public', brain), { recursive: true, force: true });
    return r;
}

console.log('\n=== direct-run-posture ===');

pin('P1 the sweep runner hands children the standalone gate posture', () => {
    const src = fs.readFileSync(path.join(ROOT, 'tests', 'run-all.js'), 'utf8');
    assert.ok(/VANT_GATE_STRICT/.test(src),
        'run-all.js no longer sets VANT_GATE_STRICT for its children');
    assert.ok(/VANT_BRAIN/.test(src),
        'run-all.js no longer mints a scratch brain for its children');
});

pin('P2 a strict refusal carries the gate reason, naming the knob', () => {
    const r = child(`
        delete process.env.VANT_GATE_STRICT;
        try { require('./lib/succession').setTrustLevel('high'); console.log('ALLOWED'); }
        catch (e) { console.log('REFUSED:' + e.message); }
    `, { VANT_GATE_STRICT: undefined });
    assert.ok(/REFUSED:/.test(r.stdout), 'the strict posture did not refuse: ' + r.stdout + r.stderr);
    assert.ok(/VANT_GATE_STRICT=0/.test(r.stdout),
        'the refusal does not name the knob or the opt-out: ' + r.stdout);
    assert.ok(/Write permission required for succession operations/.test(r.stdout),
        'the refusal lost the module sentence callers already match: ' + r.stdout);
});

pin('P3 the legacy posture keeps the old, complete message', () => {
    const r = child(`
        process.env.VANT_GATE_STRICT = '0';
        try { require('./lib/succession').setTrustLevel('high'); console.log('ALLOWED'); }
        catch (e) { console.log('REFUSED:' + e.message); }
    `);
    assert.ok(/ALLOWED/.test(r.stdout),
        'VANT_GATE_STRICT=0 no longer allows the standalone posture: ' + r.stdout + r.stderr);
});

pin('P4 an explicitly configured denial adds no suffix', () => {
    const r = child(`
        delete process.env.VANT_GATE_STRICT;
        const sb = require('./lib/sandbox').defaultSandbox;
        sb.setCapabilities({ canRead: true, canWrite: false });
        try { require('./lib/succession').setTrustLevel('high'); console.log('ALLOWED'); }
        catch (e) { console.log('REFUSED:' + e.message); }
    `, { VANT_GATE_STRICT: undefined });
    assert.ok(/REFUSED:Write permission required for succession operations$/.test(r.stdout.trim()),
        'a configured denial changed the message: ' + r.stdout);
});

pin('P5 scratch-brain pins the posture without overriding an explicit value', () => {
    const implicit = child(`require('./tests/scratch-brain').scratchBrain('dp-sb-' + process.pid);
        console.log('POSTURE:' + process.env.VANT_GATE_STRICT);`, { VANT_GATE_STRICT: undefined });
    assert.ok(/POSTURE:0/.test(implicit.stdout),
        'scratch-brain no longer sets the standalone posture: ' + implicit.stdout + implicit.stderr);
    const explicit = child(`process.env.VANT_GATE_STRICT = '1';
        require('./tests/scratch-brain').scratchBrain('dp-sb2-' + process.pid);
        console.log('POSTURE:' + process.env.VANT_GATE_STRICT);`);
    assert.ok(/POSTURE:1/.test(explicit.stdout),
        'scratch-brain overrode an explicit strict posture: ' + explicit.stdout);
});

pin('P6 the suites fixed this round still declare their own world', () => {
    const pinned = ['backbone-wiring', 'event-observability', 'redos-guard',
        'search-hybrid-fusion', 'bulkhead-wiring'];
    for (const name of pinned) {
        const src = fs.readFileSync(path.join(ROOT, 'tests', name + '.test.js'), 'utf8');
        assert.ok(/require\('\.\/scratch-brain'\)/.test(src),
            name + ' no longer pins a scratch brain (a direct run edits the operator brain)');
    }
    const memory = fs.readFileSync(path.join(ROOT, 'tests', 'audit-round12-memory.test.js'), 'utf8');
    assert.ok(/VANT_GATE_STRICT/.test(memory),
        'audit-round12-memory no longer declares the posture it assumes');
});

console.log(`\n=== direct-run-posture: ${passed} passed, ${failed} failed ===`);
process.exit(failed === 0 ? 0 : 1);
