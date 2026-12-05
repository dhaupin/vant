#!/usr/bin/env node
/**
 * Audit round 36 pins - the context layer's secondary-brain SCOPE is explicit.
 *
 * brainDirs() lists every brain on disk, not the stack, so a non-stacked brain
 * can ride into another brain's context. Round 34 made isolation opt-in
 * ({stackOnly:true}) and left the broad default pinned by R34-4. Round 36 does
 * not silently change that default; it makes it impossible to hit QUIETLY:
 *
 *   R36-1  the default layer REPORTS its scope and NAMES the brains it
 *          included from outside the stack, and the assembled prompt says so
 *          (pre-fix: no fields, no marker - a silent cross-brain read)
 *   R36-2  {stackOnly:true} excludes the on-disk stranger and reports
 *          'stack-only' (the isolation path still works)
 *   R36-3  buildStack() is isolated BY DEFAULT: a stack context contains the
 *          stack, not every brain on disk (pre-fix: it passed no scope, so
 *          each member's layers carried the stranger)
 *   R36-4  CONTROL: the requested brain's own files are present, an uncapped
 *          in-stack context keeps its exact row shape and no markers
 *
 * The child runs in a throwaway tree with its own models/, so the repo's
 * models/ is never touched.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round36-dirsscope');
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
const R = process.env.R36_ROOT;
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

function rows(ctx) {
    return (ctx && ctx.layers && ctx.layers.static && ctx.layers.static.files) || [];
}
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

(async () => {
    mkBrain('good', { 'identity.md': 'good identity', 'lessons.md': 'good lessons' });
    // NOT a STATIC_FILES name: a stack sibling's identity is never a secondary
    // row by design, so the fixture uses an ordinary file.
    mkBrain('second', { 'second-notes.md': 'second notes body' });
    // On disk, deliberately NOT in the stack.
    mkBrain('sneaky', { 'sneaky-notes.md': 'sneaky secret body' });

    const wide = await build('good', ['good', 'second']);
    const wideLayer = (wide.layers && wide.layers.static) || {};
    out.wide = {
        error: wide.error || null,
        scope: wideLayer.secondaryScope || null,
        outOfStack: wideLayer.secondaryOutOfStack || null,
        outCount: wideLayer.secondaryOutOfStackCount || 0,
        hasSneaky: rows(wide).some((r) => r.name === 'sneaky/sneaky-notes.md'),
        hasSecond: rows(wide).some((r) => r.name === 'second/second-notes.md'),
        hasOwn: rows(wide).some((r) => r.name === 'identity.md'),
        marker: /CONTEXT SCOPE/.test(String(wide.assembled)),
        rowKeys: rows(wide).map((r) => Object.keys(r).sort().join(',')),
        truncMarker: /TRUNCATED|INCOMPLETE/.test(String(wide.assembled))
    };

    const narrow = await build('good', ['good', 'second'], { stackOnly: true });
    const narrowLayer = (narrow.layers && narrow.layers.static) || {};
    out.narrow = {
        error: narrow.error || null,
        scope: narrowLayer.secondaryScope || null,
        hasSneaky: rows(narrow).some((r) => r.name === 'sneaky/sneaky-notes.md'),
        hasSecond: rows(narrow).some((r) => r.name === 'second/second-notes.md'),
        hasOwn: rows(narrow).some((r) => r.name === 'identity.md'),
        marker: /CONTEXT SCOPE/.test(String(narrow.assembled)),
        outCount: narrowLayer.secondaryOutOfStackCount || 0
    };

    // buildStack(): the stack path must not fold in the stranger by default.
    let stackCtx = null;
    try {
        setStack(['good', 'second'], 'good');
        try { brain.loadStack(['good', 'second']); } catch (e) { /* best effort */ }
        stackCtx = await context.buildStack({
            includeTools: false, includeHistory: false, includeDynamic: false
        });
    } catch (e) {
        stackCtx = { error: (e && (e.code || e.message)) || String(e) };
    }
    const goodLayers = (stackCtx && stackCtx.brainLayers && stackCtx.brainLayers.good)
        ? stackCtx.brainLayers.good.layers.static : null;
    out.stack = {
        error: stackCtx && stackCtx.error ? stackCtx.error : null,
        brains: (stackCtx && stackCtx.brains) || null,
        goodHasSneaky: !!goodLayers && (goodLayers.files || []).some((r) => r.name === 'sneaky/sneaky-notes.md'),
        goodHasSecond: !!goodLayers && (goodLayers.files || []).some((r) => r.name === 'second/second-notes.md'),
        goodScope: goodLayers ? (goodLayers.secondaryScope || null) : null
    };

    // CONTROL: only the stack members exist, and nothing is capped.
    fs.rmSync(path.join(models, 'private', 'sneaky'), { recursive: true, force: true });
    const control = await build('good', ['good', 'second']);
    const controlLayer = (control.layers && control.layers.static) || {};
    out.control = {
        rowKeys: rows(control).map((r) => Object.keys(r).sort().join(',')),
        hasOwn: rows(control).some((r) => r.name === 'identity.md'),
        hasSecond: rows(control).some((r) => r.name === 'second/second-notes.md'),
        marker: /CONTEXT SCOPE/.test(String(control.assembled)),
        truncMarker: /TRUNCATED|INCOMPLETE/.test(String(control.assembled)),
        scope: controlLayer.secondaryScope || null,
        outCount: controlLayer.secondaryOutOfStackCount || 0
    };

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
    env: Object.assign({}, process.env, { VANT_BRAIN: '', R36_ROOT: ROOT })
});

const line = String(run.stdout || '').trim().split('\n').filter(Boolean).pop() || '';
let out = null;
try { out = JSON.parse(line); } catch (e) { out = null; }

check('R36-0 the fixture builds', () => {
    assert(run.signal === null, 'child killed by ' + run.signal);
    assert(run.status === 0, 'child exited ' + run.status + ': ' +
        String(run.stderr || '').split('\n').slice(0, 4).join(' | '));
    assert(!!out, 'child printed no verdict: ' + String(run.stdout).slice(0, 400));
});

check('R36-1 the default broad scope is declared and named, never silent', () => {
    assert(!out.wide.error, 'default build failed: ' + out.wide.error);
    assert(out.wide.hasSneaky === true,
        'the documented broad default changed inclusion unexpectedly: ' + JSON.stringify(out.wide));
    assert(out.wide.scope === 'all-brains',
        'the layer does not report its secondary scope: ' + JSON.stringify(out.wide.scope));
    assert(out.wide.outCount >= 1 && Array.isArray(out.wide.outOfStack) && out.wide.outOfStack.includes('sneaky'),
        'the out-of-stack brain is not named: ' + JSON.stringify(out.wide));
    assert(out.wide.marker === true,
        'the assembled prompt does not say a brain outside the stack was included');
});

check('R36-2 stackOnly isolates and reports stack-only', () => {
    assert(!out.narrow.error, 'stackOnly build failed: ' + out.narrow.error);
    assert(out.narrow.hasSneaky === false,
        'stackOnly still injected a brain outside the stack: ' + JSON.stringify(out.narrow));
    assert(out.narrow.scope === 'stack-only',
        'the layer does not report stack-only: ' + JSON.stringify(out.narrow.scope));
    assert(out.narrow.hasOwn === true, 'stackOnly dropped the requested brain\'s own files');
    assert(out.narrow.hasSecond === true, 'stackOnly dropped a STACK brain');
    assert(out.narrow.marker === false && out.narrow.outCount === 0,
        'an isolated context still carries a scope warning: ' + JSON.stringify(out.narrow));
});

check('R36-3 buildStack is isolated by default', () => {
    assert(!out.stack.error, 'buildStack failed: ' + out.stack.error);
    assert(Array.isArray(out.stack.brains) && out.stack.brains.join(',') === 'good,second',
        'buildStack brains changed: ' + JSON.stringify(out.stack.brains));
    assert(out.stack.goodHasSneaky === false,
        'a STACK context folded in a brain outside the stack: ' + JSON.stringify(out.stack));
    assert(out.stack.goodHasSecond === true,
        'a stack member lost its own sibling layers: ' + JSON.stringify(out.stack));
});

check('R36-4 CONTROL: own files present, uncapped in-stack shape unchanged', () => {
    assert(out.control.hasOwn === true, 'the control lost the requested brain\'s identity');
    assert(out.control.hasSecond === true, 'the control lost the stack sibling');
    assert(out.control.rowKeys.length > 0 && out.control.rowKeys.every((k) => k === 'content,name,type'),
        'a row shape changed: ' + JSON.stringify(out.control.rowKeys));
    assert(out.control.marker === false && out.control.truncMarker === false,
        'an in-stack uncapped context carries a marker: ' + JSON.stringify(out.control));
    assert(out.control.scope === null && out.control.outCount === 0,
        'a clean in-stack context grew a scope field: ' + JSON.stringify(out.control));
});

fs.rmSync(SCRATCH, { recursive: true, force: true });

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
