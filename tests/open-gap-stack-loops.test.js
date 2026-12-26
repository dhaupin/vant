#!/usr/bin/env node
/**
 * Dead stack-loop regression pins (open gap from PR #831).
 *
 * A stack walk that calls brain.pushBrain(name) is a NO-OP when `name` is
 * already on the stack, and a bare brain.removeBrain() pops nothing. Every
 * such loop therefore read/wrote the current brain for every row and could
 * leave a process-wide stack mutation behind. The walks now use
 * brain.withActiveBrain(name, fn) (or carry the brain explicitly when the
 * work is async), so each brain reads its own config, records, canvas,
 * ledger, and files without touching the stack.
 *
 * Hermetic: runs in a temp tree as its own child so the operator's models/
 * and state.json are never read or changed.
 *
 * Run: node tests/open-gap-stack-loops.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;
function ok(name, cond, detail) {
    if (cond) {
        passed++;
        console.log('  \u2713 ' + name);
    } else {
        failed++;
        console.log('  \u2717 ' + name + (detail ? ' :: ' + detail : ''));
    }
}

function makeTree() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-stack-loops-'));
    for (const brain of ['alpha', 'beta']) {
        const brainDir = path.join(dir, 'models', 'private', brain);
        fs.mkdirSync(path.join(brainDir, 'canvas'), { recursive: true });
        fs.writeFileSync(path.join(brainDir, 'identity.md'), '# ' + brain + '\n');
    }
    fs.writeFileSync(
        path.join(dir, 'models', 'state.json'),
        JSON.stringify({ stack: ['beta', 'alpha'], currentBrain: 'beta', currentBrainType: 'private' })
    );
    // Distinct per-brain prune ledgers: the stack walk must read both.
    fs.writeFileSync(
        path.join(dir, 'models', 'private', 'alpha', '.prune_ledger.json'),
        JSON.stringify({ operations: [{ id: 'alpha-op' }] })
    );
    fs.writeFileSync(
        path.join(dir, 'models', 'private', 'beta', '.prune_ledger.json'),
        JSON.stringify({ operations: [{ id: 'beta-op-1' }, { id: 'beta-op-2' }] })
    );
    // Distinct per-brain canvas files.
    fs.writeFileSync(path.join(dir, 'models', 'private', 'alpha', 'canvas', 'alpha-only.svg'), '<svg id="alpha"></svg>');
    fs.writeFileSync(path.join(dir, 'models', 'private', 'beta', 'canvas', 'beta-only.svg'), '<svg id="beta"></svg>');
    // Distinct storage files per brain, so a stack read must reach each root.
    fs.writeFileSync(path.join(dir, 'models', 'private', 'alpha', 'alpha-only.txt'), 'from alpha');
    fs.writeFileSync(path.join(dir, 'models', 'private', 'beta', 'beta-only.txt'), 'from beta');
    return dir;
}

const CHILD = `
'use strict';
const R = process.env.GAP_ROOT;
const brain = require(R + '/lib/brain');
const backup = require(R + '/lib/backup');
const boot = require(R + '/lib/boot');
const rules = require(R + '/lib/rules');
const sandbox = require(R + '/lib/sandbox');
const canvas = require(R + '/lib/canvas');
const prune = require(R + '/lib/prune');
const storage = require(R + '/lib/storage');
const pipeline = require(R + '/lib/pipeline');

(async () => {
    const out = {};
    out.initialStack = brain.getStack();
    out.initialCurrent = brain.getCurrentBrain();

    brain.withActiveBrain('alpha', () => {
        backup.setBrainBackupConfig({ enabled: true, interval: 111 });
        boot.setBrainBootConfig({ marker: 'alpha-boot' });
        rules.setBrainRulesConfig({ strict: true, marker: 'alpha-rules' });
        sandbox.setBrainSandboxConfig({ scopes: { alpha: true }, capabilities: { canRead: true, canWrite: false } });
    });
    brain.withActiveBrain('beta', () => {
        backup.setBrainBackupConfig({ enabled: false, interval: 222 });
        boot.setBrainBootConfig({ marker: 'beta-boot' });
        rules.setBrainRulesConfig({ strict: false, marker: 'beta-rules' });
        sandbox.setBrainSandboxConfig({ scopes: { beta: true }, capabilities: { canRead: true, canWrite: true } });
    });

    out.backup = backup.getStackBackupConfigs();
    out.boot = boot.getStackBootConfigs();
    out.rules = rules.getStackRulesConfigs();
    out.sandbox = sandbox.getStackSandboxConfigs();
    out.canvas = await canvas.listStack();
    out.canvasLoad = await canvas.loadStack('alpha-only');
    out.prune = prune.getStackPruneStats();
    out.storageRead = storage.readStack('alpha-only.txt');
    out.storageExists = storage.existsStack('alpha-only.txt');
    out.storageList = storage.listStack('*.txt');

    // Pipeline's async stack walk must not push/remove any stack entry.
    const realPush = brain.pushBrain;
    const realRemove = brain.removeBrain;
    brain.pushBrain = () => { throw new Error('pushBrain called by pipeline stack walk'); };
    brain.removeBrain = () => { throw new Error('removeBrain called by pipeline stack walk'); };
    try {
        out.pipeline = await pipeline.runStack({ operation: 'gap-stack-probe', input: 'probe' }, async () => 'ok');
    } finally {
        brain.pushBrain = realPush;
        brain.removeBrain = realRemove;
    }

    out.finalStack = brain.getStack();
    out.finalCurrent = brain.getCurrentBrain();
    process.stdout.write('__RESULT__' + JSON.stringify(out) + '\\n');
})().catch((e) => {
    process.stderr.write('CHILD FAIL ' + (e && e.stack || e) + '\\n');
    process.exit(1);
});
`;

function runChild(dir) {
    const env = Object.assign({}, process.env, {
        GAP_ROOT: ROOT,
        VANT_GATE_QUIET: '1',
        VANT_BRAIN_QUIET: '1'
    });
    delete env.VANT_BRAIN;
    delete env.VANT_BRAIN_STRICT;
    return spawnSync(process.execPath, ['-e', CHILD], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 30000,
        killSignal: 'SIGKILL',
        env
    });
}

const dir = makeTree();
let out = null;
try {
    const res = runChild(dir);
    const line = String(res.stdout || '').split('\n').find((l) => l.startsWith('__RESULT__'));
    if (res.status !== 0 || !line) {
        console.error('child failed rc=' + res.status + '\nstdout:\n' + (res.stdout || '') + '\nstderr:\n' + (res.stderr || ''));
        process.exit(1);
    }
    out = JSON.parse(line.slice('__RESULT__'.length));
} finally {
    fs.rmSync(dir, { recursive: true, force: true });
}

console.log('\n\ud83e\uddf1 STACK LOOP REGRESSION PINS (open gap)\n');

ok('stack and current brain are unchanged by every walk',
    JSON.stringify(out.finalStack) === JSON.stringify(['beta', 'alpha']) && out.finalCurrent === 'beta',
    JSON.stringify({ stack: out.finalStack, current: out.finalCurrent }));

ok('backup configs read each brain\'s own row (alpha 111, beta 222)',
    out.backup.byBrain.alpha && out.backup.byBrain.alpha.interval === 111
    && out.backup.byBrain.beta && out.backup.byBrain.beta.interval === 222,
    JSON.stringify(out.backup.byBrain));

ok('boot configs read each brain\'s own row',
    out.boot.byBrain.alpha && out.boot.byBrain.alpha.marker === 'alpha-boot'
    && out.boot.byBrain.beta && out.boot.byBrain.beta.marker === 'beta-boot',
    JSON.stringify(out.boot.byBrain));

ok('rules configs read each brain\'s own row',
    out.rules.byBrain.alpha && out.rules.byBrain.alpha.marker === 'alpha-rules'
    && out.rules.byBrain.alpha.strict === true
    && out.rules.byBrain.beta && out.rules.byBrain.beta.marker === 'beta-rules'
    && out.rules.byBrain.beta.strict === false,
    JSON.stringify(out.rules.byBrain));

ok('sandbox configs read each brain\'s own row',
    out.sandbox.byBrain.alpha && out.sandbox.byBrain.alpha.capabilities.canWrite === false
    && out.sandbox.byBrain.beta && out.sandbox.byBrain.beta.capabilities.canWrite === true,
    JSON.stringify(out.sandbox.byBrain));

ok('canvas listStack returns each brain\'s own artwork',
    Array.isArray(out.canvas)
    && out.canvas.some((c) => c.brain === 'alpha' && c.name === 'alpha-only')
    && out.canvas.some((c) => c.brain === 'beta' && c.name === 'beta-only'),
    JSON.stringify(out.canvas));

ok('canvas loadStack finds a file that exists only in the second brain',
    out.canvasLoad && out.canvasLoad.brain === 'alpha' && /alpha/.test(String(out.canvasLoad.content)),
    JSON.stringify(out.canvasLoad));

ok('prune stack stats read each brain\'s own ledger',
    out.prune.byBrain.alpha && Array.isArray(out.prune.byBrain.alpha.operations)
    && out.prune.byBrain.alpha.operations.length === 1
    && out.prune.byBrain.beta && out.prune.byBrain.beta.operations.length === 2,
    JSON.stringify(out.prune.byBrain));

ok('storage readStack/existsStack reach the second brain\'s own root',
    out.storageRead === 'from alpha'
    && out.storageExists && out.storageExists.exists === true && out.storageExists.brain === 'alpha',
    JSON.stringify({ read: out.storageRead, exists: out.storageExists }));

ok('storage listStack returns brain-tagged rows for each brain',
    Array.isArray(out.storageList)
    && out.storageList.some((r) => r.brain === 'alpha' && /alpha-only\.txt$/.test(String(r.path)))
    && out.storageList.some((r) => r.brain === 'beta' && /beta-only\.txt$/.test(String(r.path))),
    JSON.stringify(out.storageList));

ok('pipeline runStack does not call pushBrain/removeBrain and returns every brain row',
    Array.isArray(out.pipeline) && out.pipeline.length === 2
    && out.pipeline.every((r) => r.success === true && r.result === 'ok'),
    JSON.stringify(out.pipeline));

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + passed);
console.log('  Failed:  ' + failed);
process.exit(failed > 0 ? 1 : 0);
