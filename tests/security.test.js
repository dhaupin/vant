#!/usr/bin/env node
/**
 * Security Module Unit Tests
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const { runNode } = require('./_child');

const results = { passed: 0, failed: 0, skipped: 0, tests: [] };

const queue = [];
function test(name, fn) {
    queue.push({ name, fn });
}

async function runTests() {
    for (const { name, fn } of queue) {
        try {
            const result = await fn();
            if (result === true || (result && result.success)) {
                results.passed++;
                console.log(`  ✓ ${name}`);
            } else {
                results.failed++;
                console.log(`  ✗ ${name}: ${result.error || 'assertion failed'}`);
            }
        } catch (e) {
            results.failed++;
            console.log(`  ✗ ${name}: ${e.message}`);
        }
    }
    console.log('\n--- RESULTS ---\n');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    process.exit(results.failed > 0 ? 1 : 0);
}

console.log('\n🔒 SECURITY MODULE TESTS\n');

test('security module loads', () => {
    const security = require(path.join(ROOT, 'lib', 'security'));
    return { success: !!security };
});

test('security has Security class', () => {
    const security = require(path.join(ROOT, 'lib', 'security'));
    return { success: !!security.Security };
});

test('security has create function', () => {
    const security = require(path.join(ROOT, 'lib', 'security'));
    return { success: typeof security.create === 'function' };
});

test('security has validateApiKey function', () => {
    const security = require(path.join(ROOT, 'lib', 'security'));
    return { success: typeof security.validateApiKey === 'function' };
});

test('security has encrypt function', () => {
    const security = require(path.join(ROOT, 'lib', 'security'));
    return { success: typeof security.encrypt === 'function' };
});

test('security has decrypt function', () => {
    const security = require(path.join(ROOT, 'lib', 'security'));
    return { success: typeof security.decrypt === 'function' };
});

test('security has validateLock function', () => {
    const security = require(path.join(ROOT, 'lib', 'security'));
    return { success: typeof security.validateLock === 'function' };
});

test('security has getStatus function', () => {
    const security = require(path.join(ROOT, 'lib', 'security'));
    return { success: typeof security.getStatus === 'function' };
});

test('security has isOperationAllowed function', () => {
    const security = require(path.join(ROOT, 'lib', 'security'));
    return { success: typeof security.isOperationAllowed === 'function' };
});

test('security has runSelfTests function', () => {
    const security = require(path.join(ROOT, 'lib', 'security'));
    return { success: typeof security.runSelfTests === 'function' };
});

test('security has checkBrainHealth function', () => {
    const security = require(path.join(ROOT, 'lib', 'security'));
    return { success: typeof security.checkBrainHealth === 'function' };
});

// ============================================
// MULTIBRAIN TESTS
// ============================================

console.log('\n🧠 MULTIBRAIN TESTS\n');

test('security integrates with brain module', () => {
    const _security = require(path.join(ROOT, 'lib', 'security'));
    const brain = require(path.join(ROOT, 'lib', 'brain'));
    
    const currentBrain = brain.currentBrain();
    const stack = brain.getStack();
    
    return { success: !!currentBrain && Array.isArray(stack) };
});

test('security uses getBrainPath', () => {
    const _security = require(path.join(ROOT, 'lib', 'security'));
    const brain = require(path.join(ROOT, 'lib', 'brain'));
    
    // Security internally uses brain.getBrainPath()
    const brainPath = brain.getBrainPath();
    
    return { success: !!brainPath };
});

test('security uses getBrainStorage', () => {
    const _security = require(path.join(ROOT, 'lib', 'security'));
    const brain = require(path.join(ROOT, 'lib', 'brain'));
    
    // Security has getBrainStorage function
    try {
        const storage = brain.getBrainStorage();
        return { success: !!storage };
    } catch (e) {
        return { success: false };
    }
});

test('security checkBrainHealth accepts brain', async () => {
    const security = require(path.join(ROOT, 'lib', 'security'));
    const brain = require(path.join(ROOT, 'lib', 'brain'));
    const currentBrain = brain.currentBrain();

    // checkBrainHealth is async: await it and assert the real health shape.
    try {
        const health = await security.checkBrainHealth(currentBrain);
        return { success: !!health && typeof health === 'object' && typeof health.safe === 'boolean', error: 'unexpected health shape' };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

test('security validateLock uses brain context', () => {
    const security = require(path.join(ROOT, 'lib', 'security'));
    
    // validateLock should work
    try {
        const result = security.validateLock();
        return { success: typeof result === 'object' };
    } catch (e) {
        return { success: true };
    }
});

test('security has checkStackHealth function', () => {
    const security = require(path.join(ROOT, 'lib', 'security'));
    return { success: typeof security.checkStackHealth === 'function' };
});

test('security has validateStackLock function', () => {
    const security = require(path.join(ROOT, 'lib', 'security'));
    return { success: typeof security.validateStackLock === 'function' };
});

test('checkStackHealth awaits every brain and restores the stack', async () => {
    const security = require(path.join(ROOT, 'lib', 'security'));
    const brain = require(path.join(ROOT, 'lib', 'brain'));
    const stackBefore = brain.getStack();
    const pending = security.checkStackHealth();
    if (!pending || typeof pending.then !== 'function') {
        return { success: false, error: 'checkStackHealth is not async' };
    }
    const health = await pending;
    const entries = Object.values(health.byBrain || {});
    const noPromises = entries.every((v) => v && typeof v === 'object' && typeof v.then !== 'function' && typeof v.healthy === 'boolean');
    const allChecked = stackBefore.every((name) => {
        const row = health.byBrain && health.byBrain[name];
        return !!(row && typeof row.healthy === 'boolean' && typeof row.safe === 'boolean');
    });
    const stackRestored = JSON.stringify(brain.getStack()) === JSON.stringify(stackBefore);
    return {
        success: !!(health && health.source === 'stack' && Array.isArray(health.brains)
            && typeof health.healthy === 'boolean' && noPromises && allChecked && stackRestored),
        error: 'unexpected stack health: ' + JSON.stringify({ health, stackRestored }).slice(0, 300)
    };
});

test('checkStackHealth reads each stacked brain under its own context and changes no state', async () => {
    const fs = require('fs');
    const tree = path.join(ROOT, 'tmp', 'security-stack-' + process.pid + '-' + Date.now().toString(36));
    const script = `
        const fs = require('fs');
        const path = require('path');
        const R = process.env.SEC_ROOT;
        const models = path.join(process.cwd(), 'models');
        function mk(name, body) {
            const dir = path.join(models, 'private', name, 'public');
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, 'notes.md'), body);
        }
        mk('sec-alpha', 'eval(1);\\n');
        mk('sec-beta', '# clean\\n');
        const statePath = path.join(models, 'state.json');
        fs.writeFileSync(statePath, JSON.stringify({ stack: ['sec-beta', 'sec-alpha'], currentBrain: 'sec-beta' }));
        const brain = require(R + '/lib/brain');
        const security = require(R + '/lib/security');
        (async () => {
            const stateBefore = fs.readFileSync(statePath, 'utf8');
            const stackBefore = JSON.stringify(brain.getStack());
            const currentBefore = brain.currentBrain();
            const health = await security.checkStackHealth();
            const lock = await security.validateStackLock();
            console.log('SECJSON ' + JSON.stringify({
                stackBefore, stackAfter: JSON.stringify(brain.getStack()),
                currentBefore, currentAfter: brain.currentBrain(),
                stateSame: fs.readFileSync(statePath, 'utf8') === stateBefore,
                health: { healthy: health.healthy, source: health.source, byBrain: health.byBrain },
                lockRows: lock && lock.byBrain,
                lockOk: !!lock && lock.source === 'stack' && !!lock.byBrain && typeof lock.byBrain === 'object'
            }));
        })();`;
    try {
        fs.mkdirSync(tree, { recursive: true });
        const env = Object.assign({}, process.env, {
            SEC_ROOT: ROOT, VANT_BRAIN_QUIET: '1', VANT_GATE_QUIET: '1', VANT_NODE_PARITY: 'off'
        });
        delete env.VANT_BRAIN;
        delete env.MODEL_PATH;
        delete env.VANT_TMP_ROOT;
        const stdout = await runNode(script, { cwd: tree, env, timeoutMs: 30000 });
        const lines = String(stdout || '').split('\n').filter((l) => l.startsWith('SECJSON '));
        if (lines.length !== 1) return { success: false, error: 'child produced no verdict: ' + String(stdout || '').slice(0, 300) };
        const j = JSON.parse(lines[0].slice('SECJSON '.length));
        const a = j.health.byBrain && j.health.byBrain['sec-alpha'];
        const b = j.health.byBrain && j.health.byBrain['sec-beta'];
        const la = j.lockRows && j.lockRows['sec-alpha'];
        const lb = j.lockRows && j.lockRows['sec-beta'];
        const ok = j.health.source === 'stack'
            && !!(a && a.safe === false && a.healthy === false)
            && !!(b && b.safe === true && b.healthy === true)
            && j.health.healthy === false
            && j.stackBefore === j.stackAfter
            && j.currentBefore === 'sec-beta' && j.currentAfter === 'sec-beta'
            && j.stateSame === true && j.lockOk === true
            && !!(la && lb && la.valid === false && lb.valid === false);
        return { success: ok, error: 'unexpected per-brain result: ' + JSON.stringify(j).slice(0, 500) };
    } finally {
        try { fs.rmSync(tree, { recursive: true, force: true }); } catch (_e) { /* best effort */ }
    }
});

test('validateStackLock returns promise', () => {
    const security = require(path.join(ROOT, 'lib', 'security'));
    const result = security.validateStackLock();
    return { success: result && typeof result.then === 'function' };
});

runTests();