#!/usr/bin/env node
/**
 * Audit round 30 pins - onboard's stack rows are per brain, and a brain is
 * described by its OWN meta/succession, not by the OS template's.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round30-onboard.test.js
 *
 *   R30-1  two brains in a stack with different file counts get DIFFERENT rows
 *          (pre-fix `brain.pushBrain(name)` is a no-op for a stacked brain, so
 *          every row carried the current brain's counts).
 *   R30-2  `hasOnboard` is false for a brain with no files (pre-fix it was
 *          `!!summary`, a constant true).
 *   R30-3  a private meta.json overrides the public template's version, and an
 *          absent one still falls back to the template - both halves.
 *   R30-4  CONTROL: a one-brain stack keeps the old shape and the template
 *          succession still applies when the brain has no own copy.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round30-onboard');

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
const R = process.env.R30_ROOT;
const out = {};

function mkBrain(name, files) {
    const dir = path.join(process.cwd(), 'models', 'private', name);
    fs.mkdirSync(dir, { recursive: true });
    for (const f of files) {
        fs.writeFileSync(path.join(dir, f), '# ' + name + ' ' + f + '\\n\\nbody for ' + f + '\\n');
    }
    return dir;
}

mkBrain('alpha', ['identity.md', 'goals.md', 'lessons.md']);
mkBrain('empty', []);

// The OS template brain: meta/succession live here, plus a boot dir that must
// never be counted as brain content.
const pub = path.join(process.cwd(), 'models', 'public', 'vant');
fs.mkdirSync(path.join(pub, 'boot'), { recursive: true });
fs.writeFileSync(path.join(pub, 'identity.md'), '# template identity\\n');
fs.writeFileSync(path.join(pub, 'boot', 'ignored.md'), '# boot content\\n');
fs.writeFileSync(path.join(pub, 'meta.json'), JSON.stringify({ version: '0.0.0-public', description: 'template' }));
fs.writeFileSync(path.join(pub, '_succession.json'), JSON.stringify({ origin: 'public-template' }));

// alpha carries its OWN meta; empty does not (template fallback expected).
fs.writeFileSync(path.join(process.cwd(), 'models', 'private', 'alpha', 'meta.json'),
    JSON.stringify({ version: '9.9.9-private', description: 'alpha own' }));

fs.writeFileSync(path.join(process.cwd(), 'models', 'state.json'),
    JSON.stringify({ stack: ['empty', 'alpha'], currentBrain: 'alpha' }));

const brain = require(R + '/lib/brain');
const onboard = require(R + '/lib/onboard');

function grab(fn) { try { return fn(); } catch (e) { return { error: e && (e.code || e.message) }; } }
async function grabAsync(fn) {
    try { return await fn(); } catch (e) { return { error: e && (e.code || e.message) }; }
}

(async () => {
    out.stack = grab(() => brain.getStack());
    out.current = grab(() => brain.getCurrentBrain());

    // R30-1 / R30-2: two brains, current = alpha (the one WITH files).
    out.multi = await grabAsync(() => onboard.getStackOnboardStatus());

    // R30-3 both halves: alpha's own meta wins, empty's absent one falls back.
    brain.currentBrain('alpha');
    out.metaOwn = await grabAsync(() => onboard.getOnboardSummary());
    brain.currentBrain('empty');
    out.metaFallback = await grabAsync(() => onboard.getOnboardSummary());
    out.succFallback = out.metaFallback && out.metaFallback.succession;

    // R30-4: one-brain stack keeps the router's merged answer and old shape.
    brain.currentBrain('alpha');
    brain.loadStack(['alpha']);
    out.single = await grabAsync(() => onboard.getStackOnboardStatus());

    console.log('R30JSON ' + JSON.stringify(out));
})().catch((e) => {
    console.log('R30JSON ' + JSON.stringify({ fatal: String(e && (e.stack || e.message)) }));
});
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
            R30_ROOT: ROOT,
            VANT_BRAIN: '',
            VANT_PUBLIC_PIN: '',
            VANT_BRAIN_QUIET: '1',
            VANT_GATE_QUIET: '1',
            VANT_NODE_PARITY: 'off'
        })
    });
    assert(res.status === 0,
        'child exited rc=' + res.status + (res.signal ? ' signal=' + res.signal : '') +
        '\n--- stdout\n' + (res.stdout || '') + '\n--- stderr\n' + (res.stderr || ''));
    const lines = String(res.stdout || '').split('\n').filter(l => l.startsWith('R30JSON '));
    assert(lines.length === 1, 'child produced no verdict line:\n' + (res.stdout || '') + '\n' + (res.stderr || ''));
    const out = JSON.parse(lines[0].slice('R30JSON '.length));
    assert(!out.fatal, 'child failed: ' + out.fatal);
    return out;
}

const out = runChild();

check('R30-1 two stacked brains with different content get different rows', () => {
    assert(out.multi && !out.multi.error, 'stack status failed: ' + JSON.stringify(out.multi));
    const a = out.multi.byBrain.alpha;
    const e = out.multi.byBrain.empty;
    assert(a && !a.error, 'alpha has no row: ' + JSON.stringify(out.multi.byBrain));
    assert(e && !e.error, 'empty has no row: ' + JSON.stringify(out.multi.byBrain));
    assert(typeof a.files === 'number' && typeof e.files === 'number',
        'rows do not carry a numeric file count: ' + JSON.stringify({ a, e }));
    assert(a.files > 0, 'alpha reported 0 files: ' + JSON.stringify(a));
    assert(a.files !== e.files,
        'both brains reported the same count (' + a.files + ') - the rows were attributed to the current brain');
});

check('R30-2 hasOnboard is false for a brain with no files', () => {
    const e = out.multi.byBrain.empty;
    assert(e && e.files === 0, 'the empty brain reported files: ' + JSON.stringify(e));
    assert(e.hasOnboard === false,
        'hasOnboard is still a constant truthy: ' + JSON.stringify(e));
    const a = out.multi.byBrain.alpha;
    assert(a.hasOnboard === true, 'the populated brain is not marked onboarded: ' + JSON.stringify(a));
});

check('R30-3 the brain\'s own meta wins; an absent one falls back to the template', () => {
    assert(out.metaOwn && !out.metaOwn.error, 'own-meta summary failed: ' + JSON.stringify(out.metaOwn));
    assert(out.metaOwn.version === '9.9.9-private',
        'the private brain was described as version ' + out.metaOwn.version + ' (the template\'s)');
    assert(out.metaOwn.description === 'alpha own',
        'the private brain took the template description: ' + JSON.stringify(out.metaOwn.description));
    assert(out.metaFallback && !out.metaFallback.error,
        'fallback summary failed: ' + JSON.stringify(out.metaFallback));
    assert(out.metaFallback.version === '0.0.0-public',
        'an absent own meta did not fall back to the template: ' + out.metaFallback.version);
});

check('R30-4 CONTROL: one-brain stack keeps its shape and the template succession', () => {
    assert(out.single && !out.single.error, 'single-brain run failed: ' + JSON.stringify(out.single));
    const row = out.single.byBrain.alpha;
    assert(row && !row.error, 'single-brain row missing: ' + JSON.stringify(out.single.byBrain));
    const keys = Object.keys(row).sort().join(',');
    assert(keys === 'files,hasOnboard', 'single-brain row changed shape: ' + keys);
    assert(row.hasOnboard === true && row.files > 0,
        'single-brain row is not honest about its content: ' + JSON.stringify(row));
    assert(out.succFallback && out.succFallback.origin === 'public-template',
        'the template succession was not used when the brain has no own copy: ' + JSON.stringify(out.succFallback));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
