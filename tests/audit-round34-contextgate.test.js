#!/usr/bin/env node
/**
 * Audit round 34 pins - the context layer's read gate and its failures.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round34-contextgate.test.js
 *
 *   R34-1  a STOCK sandbox builds (at most one advisory) and an explicit
 *          canRead:false refuses TYPED (both directions, so the migration
 *          cannot be a silent delete)
 *   R34-2  the module ASKS THE SHARED GATE for its read verdict and no longer
 *          reads the static sandbox verdict itself (the class migrated in
 *          rounds 26-33; this was the last direct read)
 *   R34-3  an unreadable secondary brain is NAMED on the layer and in the
 *          assembled prompt instead of counting as empty (pre-fix: the blanket
 *          catch dropped it silently)
 *   R34-4  { stackOnly: true } excludes a brain that is on disk but not in the
 *          stack, while the default still includes it (pre-fix: no option)
 *   R34-5  CONTROL: an uncapped small context keeps its exact shape and no
 *          marker
 *
 * The child runs in a throwaway tree with its own models/, so the repo's
 * models/ is never touched. The control is built FIRST, while 'small' is the
 * only brain on disk (brainDirs() lists every brain on disk).
 */

'use strict';
// (T1205-VANT-Z1KKV) This suite pins the legacy untouched-stub advisory path.
process.env.VANT_GATE_STRICT = process.env.VANT_GATE_STRICT ?? '0';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round34-context');
const CHILD_TIMEOUT_MS = 120000;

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
const R = process.env.R34_ROOT;
const out = {};

const models = path.join(process.cwd(), 'models');
function mkBrain(name, files) {
    const dir = path.join(models, 'private', name);
    fs.mkdirSync(dir, { recursive: true });
    for (const [file, body] of Object.entries(files)) {
        fs.writeFileSync(path.join(dir, file), body);
    }
}
function setStack(stack, current) {
    fs.writeFileSync(path.join(models, 'state.json'), JSON.stringify({ stack, currentBrain: current }));
}

const brain = require(R + '/lib/brain');
const context = require(R + '/lib/context');
const sandbox = require(R + '/lib/sandbox');

let advisories = 0;
const realWarn = console.warn;
console.warn = (...args) => {
    if (String(args[0] || '').includes('allowing by default')) advisories++;
    return realWarn.apply(console, args);
};

async function build(name, stack, opts) {
    const st = stack || [name];
    setStack(st, name);
    try { brain.loadStack(st); } catch (e) { /* best effort */ }
    try { brain.currentBrain(name); } catch (e) { /* best effort */ }
    try {
        return await context.build(Object.assign({
            brain: name,
            includeTools: false,
            includeHistory: false,
            includeDynamic: false
        }, opts || {}));
    } catch (e) {
        return { error: (e && (e.code || e.message)) || String(e) };
    }
}
function rows(ctx) {
    return (ctx && ctx.layers && ctx.layers.static && ctx.layers.static.files) || [];
}

(async () => {
    const sb = sandbox.defaultSandbox;

    // ---- CONTROL FIRST: 'small' is the only brain on disk. ---------------
    mkBrain('small', { 'identity.md': 'small identity', 'lessons.md': 'small lessons' });
    const control = await build('small');
    out.control = {
        layerKeys: Object.keys(control.layers.static).sort(),
        rowKeys: rows(control).map((r) => Object.keys(r).sort().join(',')),
        marker: /TRUNCATED|INCOMPLETE/.test(String(control.assembled))
    };
    out.stockAdvisories = advisories;

    // ---- R34-1a: explicit deny is typed --------------------------------
    mkBrain('alpha', { 'identity.md': 'alpha identity' });
    sb.setCapabilities({ canRead: false });
    const denied = await build('alpha', ['alpha']);
    out.denied = denied.error || 'ALLOWED';
    sb.setCapabilities({ canRead: true });

    // ---- R34-3: an unreadable secondary brain is named -----------------
    mkBrain('gamma', { 'gamma-notes.md': 'gamma body' });
    mkBrain('delta', { 'identity.md': 'delta identity' });
    const Storage = require(R + '/lib/storage');
    const proto = Storage.FileStorage.prototype;
    const origRead = proto.read;
    proto.read = function (rel) {
        const s = String(rel);
        if (s.indexOf('gamma' + path.sep) !== -1 || s.indexOf('gamma/') !== -1) {
            const e = new Error('pin: gamma is unreadable');
            e.code = 'STORAGE_READ_DENIED';
            throw e;
        }
        return origRead.apply(this, arguments);
    };
    const partial = await build('delta', ['delta']);
    proto.read = origRead;
    out.partial = partial.error ? { error: partial.error } : {
        unreadable: partial.layers.static.unreadable || null,
        unreadableBrains: partial.layers.static.unreadableBrains || 0,
        assembled: String(partial.assembled).includes('unreadable'),
        deltaRow: rows(partial).some((r) => r.name === 'identity.md')
    };

    // ---- R34-4: stackOnly ---------------------------------------------
    mkBrain('beta', { 'beta-only.md': 'beta secret body' });
    const wide = await build('alpha', ['alpha']);
    const narrow = await build('alpha', ['alpha'], { stackOnly: true });
    out.scope = {
        wideHasBeta: rows(wide).some((r) => r.name === 'beta/beta-only.md'),
        narrowHasBeta: rows(narrow).some((r) => r.name === 'beta/beta-only.md'),
        narrowScope: (narrow.layers && narrow.layers.static && narrow.layers.static.secondaryScope) || null,
        narrowHasOwn: rows(narrow).some((r) => r.name === 'identity.md'),
        narrowError: narrow.error || null
    };

    console.warn = realWarn;
    console.log(JSON.stringify(out));
})();
`;

fs.rmSync(SCRATCH, { recursive: true, force: true });
fs.mkdirSync(path.join(SCRATCH, 'models'), { recursive: true });

const run = spawnSync(process.execPath, ['-e', CHILD], {
    cwd: SCRATCH,
    encoding: 'utf8',
    timeout: CHILD_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    env: Object.assign({}, process.env, { VANT_BRAIN: '', R34_ROOT: ROOT })
});

const line = String(run.stdout || '').trim().split('\n').filter(Boolean).pop() || '';
let out = null;
try { out = JSON.parse(line); } catch (e) { out = null; }

check('R34-1a stock sandbox builds with at most one advisory (setup)', () => {
    assert(run.signal === null, 'child killed by ' + run.signal);
    assert(run.status === 0, 'child exited ' + run.status + ': ' +
        String(run.stderr || '').split('\n').slice(0, 4).join(' | '));
    assert(!!out, 'child printed no verdict: ' + String(run.stdout).slice(0, 400));
    assert(Array.isArray(out.control.rowKeys) && out.control.rowKeys.length > 0,
        'the control build returned no files: ' + JSON.stringify(out.control));
    assert(out.stockAdvisories <= 1,
        'stock install printed ' + out.stockAdvisories + ' advisories, expected at most 1');
});

check('R34-1b an explicit canRead:false refuses typed', () => {
    assert(out.denied === 'CAPABILITY_NOT_ALLOWED',
        'denied build answered ' + JSON.stringify(out.denied));
});

check('R34-2 the module asks the shared gate, not the static verdict', () => {
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'context.js'), 'utf8');
    // Strip comments before scanning: a comment is not an enforcement site
    // (the round-10b law), and this one documents the retired read by name.
    const code = src.split('\n')
        .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
        .join('\n');
    assert(/require\(['"]\.\/gate['"]\)/.test(code),
        'lib/context.js does not require the gate: the read verdict has its own policy owner again');
    assert(/checkCapability\(\s*['"]canRead['"]/.test(code),
        'lib/context.js does not call gate.checkCapability(\'canRead\', ...)');
    assert(!/(?:sandbox|sb)\.canRead\(\)/.test(code),
        'lib/context.js still reads the STATIC sandbox.canRead() verdict');
});

check('R34-3 an unreadable secondary brain is named, not silently empty', () => {
    assert(out.partial && !out.partial.error, 'partial build failed: ' + JSON.stringify(out.partial));
    assert(out.partial.unreadableBrains === 1,
        'expected exactly one unreadable brain, got ' + JSON.stringify(out.partial.unreadable));
    const row = (out.partial.unreadable || [])[0] || {};
    assert(row.brain === 'gamma', 'the failure does not name gamma: ' + JSON.stringify(row));
    assert(row.code === 'STORAGE_READ_DENIED',
        'the failure does not carry the refusal code: ' + JSON.stringify(row));
    assert(out.partial.assembled === true,
        'the assembled prompt does not say a brain was unreadable');
    assert(out.partial.deltaRow === true,
        'the readable brain lost its own static row');
});

check('R34-4 stackOnly excludes an on-disk brain the default still includes', () => {
    assert(out.scope.narrowError === null, 'stackOnly build failed: ' + out.scope.narrowError);
    assert(out.scope.wideHasBeta === true,
        'the DEFAULT build no longer includes the on-disk brain (behaviour changed): ' +
        JSON.stringify(out.scope));
    assert(out.scope.narrowHasBeta === false,
        'stackOnly still injected a brain that is not in the stack: ' + JSON.stringify(out.scope));
    assert(out.scope.narrowScope === 'stack-only',
        'the layer does not report its secondary scope: ' + JSON.stringify(out.scope.narrowScope));
    assert(out.scope.narrowHasOwn === true,
        'stackOnly dropped the requested brain\'s own files');
});

check('R34-5 CONTROL: an uncapped small context keeps its exact shape', () => {
    assert(JSON.stringify(out.control.layerKeys) === JSON.stringify(['files', 'type']),
        'the layer shape changed: ' + JSON.stringify(out.control.layerKeys));
    assert(out.control.rowKeys.every((k) => k === 'content,name,type'),
        'a row shape changed: ' + JSON.stringify(out.control.rowKeys));
    assert(out.control.marker === false,
        'an uncapped context carries a truncation/incomplete marker');
});

fs.rmSync(SCRATCH, { recursive: true, force: true });

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
