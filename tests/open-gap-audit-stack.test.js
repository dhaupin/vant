#!/usr/bin/env node
/**
 * Open-gap regression: audit stack helpers read each brain in its own active
 * context.
 *
 * Pre-fix, getStackLedger/queryStack/getStackActivityStats looped over the
 * stack with brain.pushBrain()/brain.removeBrain(). pushBrain() is a no-op for
 * a name already on the stack and removeBrain() with no argument is one too,
 * so every row duplicated the CURRENT brain's ledger/activity under every
 * brain label.
 *
 * This suite seeds two brains with distinct ledgers and distinct activity rows,
 * then checks each brain's rows appear once with the right label, the stack and
 * active brain stay unchanged, and a missing brain is reported as an error row
 * without hiding the live rows.
 *
 * Run from the repo root: node tests/open-gap-audit-stack.test.js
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

const CHILD = String.raw`
'use strict';
const brain = require(process.env.AG_ROOT + '/lib/brain');
const audit = require(process.env.AG_ROOT + '/lib/audit');
const out = {};

out.stackInitial = brain.getStack();
out.currentInitial = brain.currentBrain();

brain.withActiveBrain('alpha', function () {
    audit.logActivity('alice', 'alpha.signin', { n: 1 });
    audit.logActivity('bob', 'alpha.download', { n: 2 });
});
brain.withActiveBrain('beta', function () {
    audit.logActivity('alice', 'beta.signin', { n: 3 });
});

out.stackBefore = brain.getStack();
out.currentBefore = brain.currentBrain();
out.ledger = audit.getStackLedger();
out.query = audit.queryStack();
out.queryAlice = audit.queryStack({ user: 'alice' });
out.stats = audit.getStackActivityStats();
out.stackAfter = brain.getStack();
out.currentAfter = brain.currentBrain();

brain.loadStack(['beta', 'ghost-brain', 'alpha']);
out.ghostStack = brain.getStack();
out.ghostLedger = audit.getStackLedger();
out.ghostQuery = audit.queryStack();
out.ghostStats = audit.getStackActivityStats();
out.stackAfterGhost = brain.getStack();
out.currentAfterGhost = brain.currentBrain();

console.log('AGJSON ' + JSON.stringify(out));
`;

function seedTree(tree) {
    const w = (rel, value) => {
        const file = path.join(tree, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
    };
    for (const brain of ['alpha', 'beta']) {
        w('models/private/' + brain + '/identity.md', '# ' + brain + '\n');
    }
    w('models/state.json', { stack: ['beta', 'alpha'], currentBrain: 'beta' });
    w('models/private/alpha/.audit.json', {
        version: '1.0',
        entries: [{
            timestamp: '2026-01-01T00:00:00.000Z',
            action: 'alpha.only',
            data: { n: 1 },
            seq: 1,
            prev: null,
            hash: 'a'
        }]
    });
    w('models/private/beta/.audit.json', {
        version: '1.0',
        entries: [
            {
                timestamp: '2026-01-01T00:00:00.000Z',
                action: 'beta.only',
                data: { n: 2 },
                seq: 1,
                prev: null,
                hash: 'b'
            },
            {
                timestamp: '2026-01-01T00:00:01.000Z',
                action: 'beta.second',
                data: { n: 3 },
                seq: 2,
                prev: 'b',
                hash: 'c'
            }
        ]
    });
}

function run() {
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-audit-stack-'));
    try {
        seedTree(tree);
        fs.writeFileSync(path.join(tree, 'child.js'), CHILD);
        const res = spawnSync(process.execPath, [path.join(tree, 'child.js')], {
            cwd: tree,
            encoding: 'utf8',
            timeout: 60_000,
            killSignal: 'SIGKILL',
            env: Object.assign({}, process.env, {
                AG_ROOT: ROOT,
                VANT_BRAIN: '',
                VANT_BRAIN_QUIET: '1',
                VANT_GATE_QUIET: '1',
                VANT_NODE_PARITY: 'off'
            })
        });
        assert(res.status === 0, 'child exited rc=' + res.status + (res.signal ? ' signal=' + res.signal : '')
            + '\n--- stdout\n' + (res.stdout || '') + '\n--- stderr\n' + (res.stderr || ''));
        const lines = String(res.stdout || '').split('\n').filter((l) => l.startsWith('AGJSON '));
        assert(lines.length === 1, 'child produced no verdict line:\n' + (res.stdout || '') + '\n' + (res.stderr || ''));
        return JSON.parse(lines[0].slice('AGJSON '.length));
    } finally {
        try { fs.rmSync(tree, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
}

console.log('\nOPEN GAP - AUDIT STACK WALKS\n');
const out = run();

check('seed: initial stack and active brain are the fixture values', () => {
    assert(out.stackInitial && out.stackInitial.join(',') === 'beta,alpha', 'bad initial stack: ' + JSON.stringify(out.stackInitial));
    assert(out.currentInitial === 'beta', 'bad initial active brain: ' + JSON.stringify(out.currentInitial));
});

check('getStackLedger returns each brain ledger row once with its own brain label', () => {
    const rows = out.ledger && out.ledger.entries;
    assert(Array.isArray(rows), 'ledger did not return entries: ' + JSON.stringify(out.ledger));
    assert(rows.length === 3, 'expected 3 ledger rows, got ' + rows.length + ': ' + JSON.stringify(rows));
    const actions = rows.map((r) => r.action).sort();
    assert(JSON.stringify(actions) === JSON.stringify(['alpha.only', 'beta.only', 'beta.second']),
        'wrong ledger actions: ' + JSON.stringify(actions));
    for (const row of rows) {
        const expectedBrain = row.action.startsWith('alpha.') ? 'alpha' : 'beta';
        assert(row.brain === expectedBrain, 'row ' + row.action + ' labelled ' + row.brain + ', expected ' + expectedBrain);
    }
});

check('queryStack returns each brain activity row once with its own brain label', () => {
    const rows = out.query;
    assert(Array.isArray(rows), 'queryStack did not return an array');
    assert(rows.length === 3, 'expected 3 activity rows, got ' + rows.length + ': ' + JSON.stringify(rows));
    const actions = rows.map((r) => r.action).sort();
    assert(JSON.stringify(actions) === JSON.stringify(['alpha.download', 'alpha.signin', 'beta.signin']),
        'wrong activity actions: ' + JSON.stringify(actions));
    for (const row of rows) {
        const expectedBrain = row.action.startsWith('alpha.') ? 'alpha' : 'beta';
        assert(row.brain === expectedBrain, 'activity ' + row.action + ' labelled ' + row.brain + ', expected ' + expectedBrain);
    }
    const alice = out.queryAlice;
    assert(Array.isArray(alice) && alice.length === 2
        && alice.every((r) => r.user === 'alice')
        && alice.some((r) => r.brain === 'alpha' && r.action === 'alpha.signin')
        && alice.some((r) => r.brain === 'beta' && r.action === 'beta.signin'),
        'filtered queryStack misattributed alice rows: ' + JSON.stringify(alice));
});

check('getStackActivityStats is per brain and does not duplicate rows', () => {
    const s = out.stats;
    assert(s && s.source === 'stack', 'bad stats shape: ' + JSON.stringify(s));
    assert(s.byBrain.alpha && s.byBrain.alpha.total === 2 && s.byBrain.alpha.users === 2,
        'alpha stats wrong: ' + JSON.stringify(s.byBrain.alpha));
    assert(s.byBrain.beta && s.byBrain.beta.total === 1 && s.byBrain.beta.users === 1,
        'beta stats wrong: ' + JSON.stringify(s.byBrain.beta));
    assert(s.total === 3, 'total should sum per-brain rows once, got ' + s.total);
});

check('stack reads leave the stack and active brain unchanged', () => {
    assert(JSON.stringify(out.stackBefore) === JSON.stringify(out.stackInitial),
        'stack changed before reads: ' + JSON.stringify(out.stackBefore));
    assert(JSON.stringify(out.stackAfter) === JSON.stringify(out.stackInitial),
        'stack changed after reads: ' + JSON.stringify(out.stackAfter));
    assert(out.currentBefore === out.currentInitial && out.currentAfter === out.currentInitial,
        'active brain changed across reads: ' + JSON.stringify([out.currentInitial, out.currentBefore, out.currentAfter]));
});

check('a missing brain is an error row and does not hide live ledger/activity rows', () => {
    assert(JSON.stringify(out.ghostStack) === JSON.stringify(['beta', 'ghost-brain', 'alpha']),
        'fixture stack not applied: ' + JSON.stringify(out.ghostStack));
    assert(out.ghostStats && out.ghostStats.byBrain['ghost-brain']
        && typeof out.ghostStats.byBrain['ghost-brain'].error === 'string'
        && out.ghostStats.byBrain['ghost-brain'].error.length > 0,
        'missing brain did not produce an error row: ' + JSON.stringify(out.ghostStats));
    assert(out.ghostStats.byBrain.alpha && out.ghostStats.byBrain.alpha.total === 2
        && out.ghostStats.byBrain.beta && out.ghostStats.byBrain.beta.total === 1
        && out.ghostStats.total === 3,
        'live activity rows lost when a brain is missing: ' + JSON.stringify(out.ghostStats));
    const ledgerRows = out.ghostLedger && out.ghostLedger.entries;
    assert(Array.isArray(ledgerRows) && ledgerRows.length === 3
        && ledgerRows.some((r) => r.brain === 'alpha' && r.action === 'alpha.only')
        && ledgerRows.some((r) => r.brain === 'beta' && r.action === 'beta.only'),
        'live ledger rows lost when a brain is missing: ' + JSON.stringify(out.ghostLedger));
    const queryRows = out.ghostQuery;
    assert(Array.isArray(queryRows) && queryRows.length === 3
        && queryRows.some((r) => r.brain === 'alpha' && r.action === 'alpha.signin')
        && queryRows.some((r) => r.brain === 'beta' && r.action === 'beta.signin'),
        'live activity rows lost when a brain is missing: ' + JSON.stringify(out.ghostQuery));
    assert(JSON.stringify(out.stackAfterGhost) === JSON.stringify(['beta', 'ghost-brain', 'alpha']),
        'stack changed after ghost read: ' + JSON.stringify(out.stackAfterGhost));
    assert(out.currentAfterGhost === out.currentInitial,
        'active brain changed after ghost read: ' + JSON.stringify([out.currentInitial, out.currentAfterGhost]));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
