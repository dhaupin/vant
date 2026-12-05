#!/usr/bin/env node
/**
 * Audit round 27 pins - two aggregators that presented shared data as per-brain
 * measurement, and one health row drawn under an anonymous heading.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round27-statshonest.test.js
 *
 *   R27-1  a two-brain stack's cache rows carry `shared: true` and a note
 *          saying the cache is one process-wide instance (DISCRIMINATING -
 *          pre-fix every row was the same counters with no marker).
 *   R27-2  CONTROL: a single-brain stack answers exactly the old shape (same
 *          counters, no `shared`, no note).
 *   R27-3  the `state` health check resolves to a labelled section and is
 *          rendered under it (DISCRIMINATING - pre-fix it fell through to
 *          "Additional checks:").
 *   R27-4  no check id that collect() actually emits is missing from SECTIONS,
 *          and the fallback heading does not appear at all.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round27');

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
const R = process.env.R27_ROOT;
const out = {};

function mkBrain(name) {
    const dir = path.join(process.cwd(), 'models', 'private', name);
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'identity.md'), '# ' + name + '\\n\\nI am ' + name + '.\\n');
}
mkBrain('alpha'); mkBrain('beta');
fs.writeFileSync(path.join(process.cwd(), 'models', 'state.json'),
    JSON.stringify({ stack: ['beta', 'alpha'], currentBrain: 'beta' }));

const brain = require(R + '/lib/brain');
const { Cache } = require(R + '/lib/cache');

function grab(fn) { try { return fn(); } catch (e) { return { error: e && (e.code || e.message) }; } }

const c = new Cache();
grab(() => c.set('round27-key', 'round27-value'));
grab(() => c.get('round27-key'));

out.stack = grab(() => brain.getStack());
out.multi = grab(() => c.getStackCacheStats());

// CONTROL: the realistic single-brain state (currentBrain IS the stack brain).
out.single = grab(() => {
    brain.loadStack(['alpha']);
    brain.currentBrain('alpha');
    return c.getStackCacheStats();
});
grab(() => { brain.loadStack(['beta', 'alpha']); brain.currentBrain('beta'); });

const report = grab(() => require(R + '/lib/health-report').collect());
if (report && Array.isArray(report.checks)) {
    out.reportIds = report.checks.map((row) => row.id);
    out.reportStatus = report.status;
} else {
    out.reportError = report && report.error;
}

const human = require(R + '/lib/health-human');
out.sectionIds = human.SECTIONS.map((entry) => entry[0]);
const label = human.SECTIONS.find((entry) => entry[0] === 'state');
out.stateLabel = label ? label[1] : null;

if (report && Array.isArray(report.checks)) {
    const rendered = grab(() => human.render(report).text);
    out.renderedIsText = typeof rendered === 'string';
    out.stateRendered = typeof rendered === 'string' && !!out.stateLabel && rendered.includes(out.stateLabel);
    out.fallbackHeading = typeof rendered === 'string' && /Additional checks:/.test(rendered);
    // The state row must be drawn under its own heading, not as a one-liner
    // under the fallback: find the section text and check the label precedes it.
    if (out.renderedIsText && out.stateLabel) {
        const row = report.checks.find((r) => r.id === 'state');
        const at = rendered.indexOf(out.stateLabel);
        const detail = row ? rendered.indexOf(row.detail) : -1;
        out.stateOwnSection = at >= 0 && detail > at;
    }
} else {
    out.renderError = String(report && (report.error || report));
}

console.log('R27JSON ' + JSON.stringify(out));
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
            R27_ROOT: ROOT,
            VANT_BRAIN: '',
            VANT_BRAIN_QUIET: '1',
            VANT_GATE_QUIET: '1',
            VANT_NODE_PARITY: 'off'
        })
    });
    assert(res.status === 0,
        'child exited rc=' + res.status + (res.signal ? ' signal=' + res.signal : '') +
        '\n--- stdout\n' + (res.stdout || '') + '\n--- stderr\n' + (res.stderr || ''));
    const lines = String(res.stdout || '').split('\n').filter((l) => l.startsWith('R27JSON '));
    assert(lines.length === 1, 'child produced no verdict line:\n' + (res.stdout || '') + '\n' + (res.stderr || ''));
    return JSON.parse(lines[0].slice('R27JSON '.length));
}

console.log('\n\ud83e\uddfe AUDIT ROUND 27 - shared data labelled, every check sectioned\n');

const out = runChild();
const STAT_KEYS = ['defaultTTL', 'hitRate', 'hits', 'maxSize', 'misses', 'size'];

check('R27-1 a multi-brain cache stack marks every row shared and says why', () => {
    assert(Array.isArray(out.stack) && out.stack.length === 2, 'stack was ' + JSON.stringify(out.stack));
    assert(out.multi && !out.multi.error, 'aggregator failed: ' + JSON.stringify(out.multi));
    assert(typeof out.multi.note === 'string' && /process-wide/.test(out.multi.note),
        'no honesty note: ' + JSON.stringify(out.multi.note));
    for (const name of ['alpha', 'beta']) {
        const row = out.multi.byBrain[name];
        assert(row && !row.error, name + ' row missing: ' + JSON.stringify(row));
        assert(row.shared === true, name + ' row is not marked shared: ' + JSON.stringify(row));
        assert(typeof row.size === 'number' && typeof row.hitRate === 'number',
            name + ' row lost its counters: ' + JSON.stringify(row));
    }
});

check('R27-2 CONTROL: a single-brain stack keeps the old shape', () => {
    assert(out.single && !out.single.error, 'single aggregator failed: ' + JSON.stringify(out.single));
    assert(!('note' in out.single), 'single-brain answer grew a note: ' + JSON.stringify(out.single));
    assert(Array.isArray(out.single.brains) && out.single.brains.length === 1,
        'single-brain stack was ' + JSON.stringify(out.single.brains));
    const row = out.single.byBrain.alpha;
    assert(row && !row.error, 'single row missing: ' + JSON.stringify(row));
    assert(!('shared' in row), 'single row grew a shared marker: ' + JSON.stringify(row));
    const keys = Object.keys(row).sort();
    assert(JSON.stringify(keys) === JSON.stringify(STAT_KEYS),
        'single row keys changed: ' + JSON.stringify(keys));
});

check('R27-3 the state check has its own labelled section', () => {
    assert(typeof out.stateLabel === 'string' && out.stateLabel.length > 0,
        'SECTIONS has no entry for \'state\' (ids: ' + JSON.stringify(out.sectionIds) + ')');
    assert(out.renderedIsText === true, 'render did not produce text: ' + out.renderError);
    assert(out.stateRendered === true, 'the state section label never appeared in the render');
    assert(out.stateOwnSection === true,
        'the state row was not drawn under its label (label at ' + out.stateLabel + ')');
});

check('R27-4 every emitted check id is sectioned (no fallback heading)', () => {
    assert(Array.isArray(out.reportIds) && out.reportIds.length > 0,
        'collect() produced no checks: ' + out.reportError);
    const missing = out.reportIds.filter((id) => !out.sectionIds.includes(id));
    assert(missing.length === 0, 'check ids with no section: ' + JSON.stringify(missing));
    assert(out.fallbackHeading === false,
        'the render still printed "Additional checks:" with every id sectioned');
});

console.log('\n  passed: ' + passed + '  failed: ' + failed + '\n');
if (failed) {
    console.log(failures.map((f) => '  - ' + f).join('\n') + '\n');
    process.exit(1);
}
