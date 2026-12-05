#!/usr/bin/env node
/**
 * Audit round 26 pins - per-brain attribution that actually switches brains.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round26-stackwalk.test.js
 *
 *   R26-1  consensus stack configs are per brain (pre-fix every row was the
 *          CURRENT brain's config: pushBrain is a no-op for a stacked brain and
 *          removeBrain() with no argument is one too).
 *   R26-2  a multi-brain cron stack is marked shared and says cron's table is
 *          process-global, instead of implying each brain owns it.
 *   R26-3  withActiveBrain restores the process context on a throw and on a
 *          rejected promise, and nests (DISCRIMINATING - it does not exist
 *          pre-fix).
 *   R26-4  an absent brain refuses by name; it is never attributed to another
 *          brain's data.
 *   R26-5  CONTROL: a single-brain stack answers exactly the old shape (no
 *          shared marker, no note, one config row).
 *   R26-6  no aggregator answer carries a non-finite number.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round26');

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

const CHILD = `
'use strict';
const fs = require('fs');
const path = require('path');
const R = process.env.R26_ROOT;
const out = {};

function mkBrain(name) {
    const dir = path.join(process.cwd(), 'models', 'private', name);
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'identity.md'), '# ' + name + '\\n\\nI am ' + name + '.\\n');
    return dir;
}

// Two brains, currentBrain = b: pre-fix every consensus row reads b's config.
mkBrain('alpha'); mkBrain('beta');
fs.writeFileSync(path.join(process.cwd(), 'models', 'state.json'),
    JSON.stringify({ stack: ['beta', 'alpha'], currentBrain: 'beta' }));

const brain = require(R + '/lib/brain');
const consensus = require(R + '/lib/consensus');
const cron = require(R + '/lib/cron');

function grab(fn) { try { return fn(); } catch (e) { return { error: e && (e.code || e.message) }; } }

out.stack = grab(() => brain.getStack());
out.current = grab(() => brain.getCurrentBrain());
out.path = grab(() => brain.getBrainPath());

// Seed two DIFFERENT per-brain consensus configs through the module's setter
// (which keys on getCurrentBrain()).
grab(() => { brain.currentBrain('alpha'); consensus.setBrainConsensusConfig({ voting: false }); });
grab(() => { brain.currentBrain('beta'); consensus.setBrainConsensusConfig({ voting: true, quorum: 9 }); });
grab(() => brain.currentBrain('beta'));

out.consensus = grab(() => consensus.getStackConsensusConfigs());
out.cron = grab(() => cron.getStackCronJobs());

// R26-3: context restore on throw / rejected promise / nesting.
out.afterThrow = grab(() => {
    try { brain.withActiveBrain('alpha', () => { throw new Error('boom'); }); } catch (e) { /* expected */ }
    return { current: brain.getCurrentBrain(), path: brain.getBrainPath() };
});
out.afterAsync = grab(() => {
    let code = null;
    try { brain.withActiveBrain('alpha', () => Promise.reject(new Error('async boom'))); } catch (e) { code = e && e.code; }
    return { code, current: brain.getCurrentBrain() };
});
out.nested = grab(() => ({
    inner: brain.withActiveBrain('alpha', () => brain.withActiveBrain('beta', () => brain.getCurrentBrain())),
    after: brain.getCurrentBrain()
}));
out.insidePath = grab(() => brain.withActiveBrain('alpha', () => brain.getBrainPath()));

// R26-4: an absent brain refuses by name.
out.missing = grab(() => brain.withActiveBrain('ghost-brain', () => 'ran'));
out.missingCron = grab(() => {
    brain.loadStack(['alpha', 'ghost-brain']);
    const r = cron.getStackCronJobs();
    brain.loadStack(['beta', 'alpha']);
    return r;
});

// R26-5: single-brain control (the old shape, byte for byte).
out.single = grab(() => {
    // The realistic single-brain state: currentBrain IS the stack's brain.
    // (Leaving currentBrain on another name would make this a second finding,
    // not a control - and a control has to hold on both trees.)
    brain.currentBrain('alpha');
    brain.loadStack(['alpha']);
    return { cron: cron.getStackCronJobs(), consensus: consensus.getStackConsensusConfigs() };
});

// R26-6: no non-finite number anywhere in an aggregator answer.
const bad = [];
(function walk(v, p) {
    if (typeof v === 'number' && !isFinite(v)) bad.push(p || '(root)');
    else if (v && typeof v === 'object') {
        for (const k of Object.keys(v)) walk(v[k], p ? p + '.' + k : k);
    }
})({ consensus: out.consensus, cron: out.cron, single: out.single, stack: out.stack }, '');
out.nonFinite = bad;

console.log('R26JSON ' + JSON.stringify(out));
`;

function runChild() {
    fs.mkdirSync(SCRATCH, { recursive: true });
    const tree = path.join(SCRATCH, 'tree');
    fs.rmSync(tree, { recursive: true, force: true });
    fs.mkdirSync(tree, { recursive: true });
    const file = path.join(SCRATCH, 'child-' + Date.now().toString(36) + '.js');
    fs.writeFileSync(file, CHILD);
    const res = spawnSync(process.execPath, [file], {
        cwd: tree,
        encoding: 'utf8',
        timeout: 90_000,
        killSignal: 'SIGKILL',
        env: Object.assign({}, process.env, {
            R26_ROOT: ROOT,
            VANT_BRAIN: '',
            VANT_BRAIN_QUIET: '1',
            VANT_GATE_QUIET: '1',
            VANT_NODE_PARITY: 'off'
        })
    });
    assert(res.status === 0,
        'child exited rc=' + res.status + (res.signal ? ' signal=' + res.signal : '') +
        '\n--- stdout\n' + (res.stdout || '') + '\n--- stderr\n' + (res.stderr || ''));
    const lines = String(res.stdout || '').split('\n').filter(l => l.startsWith('R26JSON '));
    assert(lines.length === 1, 'child produced no verdict line:\n' + (res.stdout || '') + '\n' + (res.stderr || ''));
    return JSON.parse(lines[0].slice('R26JSON '.length));
}

const out = runChild();

check('R26-1 consensus stack configs are per brain', () => {
    assert(out.consensus && !out.consensus.error, 'aggregator failed: ' + JSON.stringify(out.consensus));
    const a = out.consensus.byBrain.alpha;
    const b = out.consensus.byBrain.beta;
    assert(a && !a.error && a.voting === false,
        'alpha reported ' + JSON.stringify(a) + ' - it got another brain\'s config');
    assert(b && b.quorum === 9, 'beta reported ' + JSON.stringify(b));
    assert(a.voting !== b.voting, 'both brains reported the same voting flag');
});

check('R26-2 a multi-brain cron stack is marked shared and explains why', () => {
    assert(out.cron && !out.cron.error, 'aggregator failed: ' + JSON.stringify(out.cron));
    assert(typeof out.cron.note === 'string' && /process-global/.test(out.cron.note),
        'no honesty note: ' + JSON.stringify(out.cron.note));
    for (const name of ['alpha', 'beta']) {
        const row = out.cron.byBrain[name];
        assert(row && Array.isArray(row.jobs), name + ' row has no jobs: ' + JSON.stringify(row));
        assert(row.shared === true, name + ' row is not marked shared: ' + JSON.stringify(row));
    }
});

check('R26-3 withActiveBrain restores the context (throw, rejection, nesting)', () => {
    assert(out.afterThrow && !out.afterThrow.error, 'throw restore failed: ' + JSON.stringify(out.afterThrow));
    assert(out.afterThrow.current === 'beta', 'after a throw the active brain is ' + out.afterThrow.current);
    assert(/beta$/.test(String(out.afterThrow.path)), 'after a throw the path is ' + out.afterThrow.path);
    assert(out.afterAsync && out.afterAsync.code === 'E_WITH_ACTIVE_ASYNC',
        'an async body was not refused by name: ' + JSON.stringify(out.afterAsync));
    assert(out.afterAsync.current === 'beta',
        'a refused async body left the context switched: ' + JSON.stringify(out.afterAsync));
    assert(out.nested && out.nested.inner === 'beta' && out.nested.after === 'beta',
        'nesting did not restore: ' + JSON.stringify(out.nested));
    assert(/alpha$/.test(String(out.insidePath)), 'the override did not take effect inside: ' + out.insidePath);
});

check('R26-4 an absent brain refuses by name', () => {
    assert(out.missing && /BRAIN_NOT_FOUND|not found/i.test(String(out.missing.error || '')),
        'an absent brain did not refuse: ' + JSON.stringify(out.missing));
    const row = out.missingCron && out.missingCron.byBrain && out.missingCron.byBrain['ghost-brain'];
    assert(row && row.error, 'a missing stack brain was attributed instead of flagged: ' + JSON.stringify(row));
    const alpha = out.missingCron.byBrain.alpha;
    assert(alpha && !alpha.error, 'the present brain lost its row: ' + JSON.stringify(alpha));
});

check('R26-5 a single-brain stack keeps the old shape (CONTROL)', () => {
    assert(out.single && !out.single.error, 'single-brain run failed: ' + JSON.stringify(out.single));
    const row = out.single.cron.byBrain.alpha;
    assert(row && Array.isArray(row.jobs) && row.shared === undefined,
        'single-brain cron row changed shape: ' + JSON.stringify(row));
    assert(out.single.cron.note === undefined, 'single-brain cron grew a note');
    assert(out.single.consensus.byBrain.alpha.voting === false,
        'single-brain consensus row changed: ' + JSON.stringify(out.single.consensus.byBrain));
});

check('R26-6 no aggregator answer carries a non-finite number', () => {
    assert(Array.isArray(out.nonFinite) && out.nonFinite.length === 0,
        'non-finite values at: ' + JSON.stringify(out.nonFinite));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
