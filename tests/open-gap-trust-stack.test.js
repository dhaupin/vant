#!/usr/bin/env node
/**
 * Open-gap regression: trust.getStackTrustStats reads each brain's own trust
 * ledger under withActiveBrain without hydrating either brain into the
 * process-global trust maps.
 *
 * Pre-fix, the walk reused the module's one-shot process ledger hydrate and
 * called getHistory()/getKarma() with no entity id, so every brain answered
 * from the first hydrated state (and always 0/0).
 *
 * Run from the repo root: node tests/open-gap-trust-stack.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;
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

function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

const CHILD = `'use strict';
const R = process.env.TS_ROOT;
const brain = require(R + '/lib/brain');
const trust = require(R + '/lib/trust');
const out = {};
out.initialCurrent = brain.currentBrain();
out.initialStack = brain.getStack();
out.liveBetaBefore = {
    state: trust._hydrateState(),
    karma: trust.getKarma('agent-beta'),
    history: trust.getHistory('agent-beta').length
};
out.stats = trust.getStackTrustStats();
out.afterCurrent = brain.currentBrain();
out.afterStack = brain.getStack();
out.liveBetaAfter = {
    state: trust._hydrateState(),
    karma: trust.getKarma('agent-beta'),
    history: trust.getHistory('agent-beta').length
};
out.liveAlphaKarma = trust.getKarma('agent-alpha');
out.single = null;
try {
    brain.loadStack(['beta']);
    brain.currentBrain('beta');
    out.single = trust.getStackTrustStats();
    out.singleAfterCurrent = brain.currentBrain();
    out.singleAfterStack = brain.getStack();
} catch (e) {
    out.singleError = { message: e.message, code: e.code };
}
console.log('TSJSON ' + JSON.stringify(out));
`;

function seedTree(tree) {
    const write = (rel, value) => {
        const file = path.join(tree, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
    };
    for (const name of ['alpha', 'beta', 'gamma']) {
        write('models/private/' + name + '/identity.md', '# ' + name + '\n');
    }
    write('models/state.json', {
        stack: ['beta', 'alpha', 'gamma', 'ghost-brain'],
        currentBrain: 'beta'
    });
    write('models/private/alpha/state/trust.json', {
        kind: 'vant-protocol-state',
        module: 'trust',
        scores: { 'agent-alpha': 0.8 },
        karma: { 'agent-alpha': 4 },
        roleTrust: {},
        histories: {
            'agent-alpha': [
                { type: 'help', delta: 0.1, note: '', timestamp: 1 },
                { type: 'help', delta: 0.1, note: '', timestamp: 2 }
            ]
        }
    });
    write('models/private/beta/state/trust.json', {
        kind: 'vant-protocol-state',
        module: 'trust',
        scores: { 'agent-beta': 0.7, 'agent-helper': 0.9 },
        karma: { 'agent-beta': 5, 'agent-helper': 2 },
        roleTrust: {},
        histories: {
            'agent-beta': [{ type: 'help', delta: 0.1, note: '', timestamp: 3 }],
            'agent-helper': [
                { type: 'help', delta: 0.1, note: '', timestamp: 4 },
                { type: 'help', delta: 0.1, note: '', timestamp: 5 }
            ]
        }
    });
    // A present brain whose trust ledger is torn: this must be an error row,
    // never an empty/default row that hides the damage.
    write('models/private/gamma/state/trust.json', '{"kind":"vant-protocol-state", broken');
}

function run() {
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-trust-stack-'));
    try {
        seedTree(tree);
        fs.writeFileSync(path.join(tree, 'child.js'), CHILD);
        const res = spawnSync(process.execPath, [path.join(tree, 'child.js')], {
            cwd: tree,
            encoding: 'utf8',
            timeout: 60_000,
            killSignal: 'SIGKILL',
            env: Object.assign({}, process.env, {
                TS_ROOT: ROOT,
                VANT_BRAIN: '',
                VANT_BRAIN_QUIET: '1',
                VANT_GATE_QUIET: '1',
                VANT_NODE_PARITY: 'off'
            })
        });
        assert(res.status === 0, 'child exited rc=' + res.status + (res.signal ? ' signal=' + res.signal : '')
            + '\n--- stdout\n' + (res.stdout || '') + '\n--- stderr\n' + (res.stderr || ''));
        const lines = String(res.stdout || '').split('\n').filter((l) => l.startsWith('TSJSON '));
        assert(lines.length === 1, 'child produced no verdict line:\n' + (res.stdout || '') + '\n' + (res.stderr || ''));
        return JSON.parse(lines[0].slice('TSJSON '.length));
    } finally {
        try { fs.rmSync(tree, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
}

console.log('\nOPEN GAP - TRUST STACK STATS\n');
const out = run();

check('each brain gets its own karma and history totals', () => {
    assert(out.stats && out.stats.source === 'stack', 'top-level shape changed: ' + JSON.stringify(out.stats));
    assert(Array.isArray(out.stats.brains) && out.stats.brains.join(',') === 'beta,alpha,gamma,ghost-brain',
        'stack names changed: ' + JSON.stringify(out.stats.brains));
    const a = out.stats.byBrain.alpha;
    const b = out.stats.byBrain.beta;
    assert(a && !a.error && a.karma === 4 && a.historyCount === 2,
        'alpha row wrong: ' + JSON.stringify(a));
    assert(b && !b.error && b.karma === 7 && b.historyCount === 3,
        'beta row wrong: ' + JSON.stringify(b));
    assert(a.karma !== b.karma && a.historyCount !== b.historyCount,
        'both brains collapsed to the same ledger: ' + JSON.stringify({ a, b }));
});

check('stack read does not hydrate into or leak from the process-global trust maps', () => {
    assert(out.liveBetaBefore && out.liveBetaBefore.state === 'loaded', 'beta did not hydrate at require: ' + JSON.stringify(out.liveBetaBefore));
    assert(out.liveBetaBefore.karma === 5 && out.liveBetaBefore.history === 1,
        'beta live seed wrong: ' + JSON.stringify(out.liveBetaBefore));
    assert(out.liveBetaAfter && out.liveBetaAfter.state === out.liveBetaBefore.state
        && out.liveBetaAfter.karma === 5 && out.liveBetaAfter.history === 1,
        'stack read changed the live trust state: ' + JSON.stringify({ before: out.liveBetaBefore, after: out.liveBetaAfter }));
    assert(out.liveAlphaKarma === 0, 'alpha karma leaked into the live maps: ' + out.liveAlphaKarma);
    assert(out.initialCurrent === 'beta' && out.afterCurrent === 'beta',
        'active brain was not restored: ' + JSON.stringify({ before: out.initialCurrent, after: out.afterCurrent }));
    assert(JSON.stringify(out.initialStack) === JSON.stringify(out.afterStack),
        'brain stack changed after stack read: ' + JSON.stringify(out.afterStack));
});

check('a corrupt ledger and a missing brain each yield an error row without hiding live rows', () => {
    const gamma = out.stats.byBrain.gamma;
    assert(gamma && typeof gamma.error === 'string' && /trust state corrupt/.test(gamma.error),
        'corrupt row missing error: ' + JSON.stringify(gamma));
    const ghost = out.stats.byBrain['ghost-brain'];
    assert(ghost && typeof ghost.error === 'string' && ghost.error.length > 0,
        'missing brain row missing error: ' + JSON.stringify(ghost));
    assert(out.stats.byBrain.alpha && !out.stats.byBrain.alpha.error
        && out.stats.byBrain.beta && !out.stats.byBrain.beta.error,
        'live rows were hidden: ' + JSON.stringify(out.stats.byBrain));
});

check('healthy single-brain stack keeps the old shape and context', () => {
    assert(!out.singleError, 'single-brain read failed: ' + JSON.stringify(out.singleError));
    assert(out.single && out.single.source === 'stack' && out.single.brains.join(',') === 'beta',
        'single-brain shape changed: ' + JSON.stringify(out.single));
    const row = out.single.byBrain.beta;
    assert(row && !row.error && row.karma === 7 && row.historyCount === 3,
        'single-brain row wrong: ' + JSON.stringify(row));
    assert(out.singleAfterCurrent === 'beta' && out.singleAfterStack.join(',') === 'beta',
        'single-brain read changed brain state: ' + JSON.stringify({ current: out.singleAfterCurrent, stack: out.singleAfterStack }));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
