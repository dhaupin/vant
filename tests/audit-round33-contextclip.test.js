#!/usr/bin/env node
/**
 * Audit round 33 pins - the layer an agent reads to think must not lie about
 * its own length.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round33-contextclip.test.js
 *
 *   R33-1  an oversized static file (lessons.md, 59 017 B with a tail marker)
 *          is flagged `truncated` + `bytes` + `keptChars`, and the ASSEMBLED
 *          PROMPT says it was shortened (pre-fix: keys were exactly
 *          [name, content, type] and the tail vanished silently).
 *   R33-2  a secondary brain's file is flagged the same way at its own cap.
 *   R33-3  more secondary files than the bound report how many were omitted,
 *          on the layer and in the prompt (pre-fix: unbounded, silent).
 *   R33-4  CONTROL: a small, uncapped context is byte-identical in shape - the
 *          row keys are exactly [content, name, type], the layer keys exactly
 *          [files, type], and the prompt carries no TRUNCATED marker.
 *
 * The child runs in a throwaway tree with its own models/, so the repo's
 * models/ is never touched. It builds the CONTROL brain first, while it is the
 * only brain on disk: `brainDirs()` lists every brain under models/private, so
 * a sibling fixture would ride into the control as a secondary brain.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round33-context');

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

const BIG_CHARS = 59017;
const TAIL_MARKER = 'TAIL-MARKER-THE-NEWEST-LESSONS';
const SECONDARY_CHARS = 25000;
const SECONDARY_TAIL = 'SECONDARY-TAIL-MUST-BE-REPORTED';
const SECONDARY_FILES = 205;

const CHILD = `
'use strict';
const fs = require('fs');
const path = require('path');
const R = process.env.R33_ROOT;
const out = {};
const NL = String.fromCharCode(10);

const models = path.join(process.cwd(), 'models');
function mkBrain(name, files) {
    const dir = path.join(models, 'private', name);
    fs.mkdirSync(dir, { recursive: true });
    for (const [file, body] of Object.entries(files)) {
        fs.writeFileSync(path.join(dir, file), body);
    }
    return dir;
}
function setStack(stack, current) {
    fs.writeFileSync(path.join(models, 'state.json'),
        JSON.stringify({ stack, currentBrain: current }));
}

const brain = require(R + '/lib/brain');
const context = require(R + '/lib/context');

async function build(brainName, stack) {
    setStack(stack, brainName);
    try { brain.loadStack(stack); } catch (e) { /* best effort */ }
    try { brain.currentBrain(brainName); } catch (e) { /* best effort */ }
    try {
        return await context.build({
            brain: brainName,
            includeTools: false,
            includeHistory: false,
            includeDynamic: false
        });
    } catch (e) {
        return { error: (e && (e.code || e.message)) || String(e) };
    }
}

function rowOf(ctx, name) {
    const files = (ctx && ctx.layers && ctx.layers.static && ctx.layers.static.files) || [];
    return files.find((f) => f.name === name) || null;
}

(async () => {
    // ---- CONTROL FIRST: 'small' is the only brain on disk right now. -------
    mkBrain('small', { 'identity.md': 'small identity', 'lessons.md': 'small lessons' });
    const c4 = await build('small', ['small']);
    const controlRows = (c4.layers && c4.layers.static && c4.layers.static.files) || [];
    out.control = c4.error ? { error: c4.error } : {
        layerKeys: Object.keys(c4.layers.static).sort(),
        rowKeys: controlRows.map((r) => Object.keys(r).sort().join(',')),
        assembledHasMarker: String(c4.assembled).includes('TRUNCATED')
    };

    // ---- R33-1: the requested brain's own oversized static file. ----------
    const big = 'A'.repeat(${BIG_CHARS}) + NL + ${JSON.stringify(TAIL_MARKER)};
    mkBrain('alpha', { 'identity.md': 'alpha identity', 'lessons.md': big });
    const c1 = await build('alpha', ['alpha']);
    out.static = c1.error ? { error: c1.error } : {
        row: rowOf(c1, 'lessons.md'),
        assembledHasMarker: String(c1.assembled).includes('TRUNCATED'),
        assembledHasTail: String(c1.assembled).includes(${JSON.stringify(TAIL_MARKER)}),
        assembledHasLayerNote: /CONTEXT TRUNCATED:[^>]*shortened/.test(String(c1.assembled))
    };

    // ---- R33-2: a secondary brain's file at its own cap. ------------------
    mkBrain('bulk', {
        'notes.md': 'B'.repeat(${SECONDARY_CHARS}) + NL + ${JSON.stringify(SECONDARY_TAIL)}
    });
    const c2 = await build('alpha', ['alpha', 'bulk']);
    out.secondary = c2.error ? { error: c2.error } : {
        row: rowOf(c2, 'bulk/notes.md'),
        assembledHasMarker: /TRUNCATED: kept [0-9]+ of [0-9]+ bytes/.test(String(c2.assembled)),
        assembledHasTail: String(c2.assembled).includes(${JSON.stringify(SECONDARY_TAIL)})
    };

    // ---- R33-3: more secondary files than the bound. ----------------------
    const many = {};
    for (let i = 0; i < ${SECONDARY_FILES}; i++) {
        many['f' + String(i).padStart(3, '0') + '.md'] = 'many ' + i;
    }
    mkBrain('many', many);
    // Every file a secondary-brain pass can see: all brains on disk except the
    // requested one, minus the static names. (brainDirs lists the DIRECTORY,
    // not the stack, so the other fixture brains ride here too.)
    const staticNames = ['identity.md', 'lessons.md', 'preferences.md', 'goals.md', 'errors.md', 'reflection.md'];
    let candidates = 0;
    for (const d of fs.readdirSync(path.join(models, 'private'), { withFileTypes: true })) {
        if (!d.isDirectory() || d.name === 'alpha') continue;
        for (const e of fs.readdirSync(path.join(models, 'private', d.name), { withFileTypes: true })) {
            if (e.isFile() && !staticNames.includes(e.name)) candidates++;
        }
    }
    const c3 = await build('alpha', ['alpha', 'many']);
    out.many = c3.error ? { error: c3.error } : {
        layer: {
            secondaryOmitted: c3.layers.static.secondaryOmitted,
            secondaryCap: c3.layers.static.secondaryCap
        },
        injected: (c3.layers.static.files || []).filter((f) => f.type === 'brain').length,
        candidates,
        assembledNamesOmitted: /CONTEXT TRUNCATED:[^>]*omitted/.test(String(c3.assembled))
    };

    console.log('R33JSON ' + JSON.stringify(out));
})().catch((e) => {
    console.log('R33JSON ' + JSON.stringify({ fatal: String(e && (e.stack || e.message)) }));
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
            R33_ROOT: ROOT,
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
    const lines = String(res.stdout || '').split('\n').filter((l) => l.startsWith('R33JSON '));
    assert(lines.length === 1,
        'child produced no verdict line:\n' + (res.stdout || '') + '\n' + (res.stderr || ''));
    const out = JSON.parse(lines[0].slice('R33JSON '.length));
    assert(!out.fatal, 'child failed: ' + out.fatal);
    return out;
}

const out = runChild();

check('R33-1 an oversized static file is flagged and the prompt says it was shortened', () => {
    assert(!out.static.error, 'build failed: ' + out.static.error);
    const row = out.static.row;
    assert(row, 'lessons.md is missing from the static layer');
    assert(row.truncated === true,
        'the over-cap lessons.md was not flagged: ' + JSON.stringify(Object.keys(row)));
    assert(row.bytes === BIG_CHARS + 1 + TAIL_MARKER.length,
        'the row reports ' + row.bytes + ' bytes, expected ' +
        (BIG_CHARS + 1 + TAIL_MARKER.length));
    assert(row.keptChars === 50000, 'the row kept ' + row.keptChars + ' chars, expected 50000');
    assert(!out.static.assembledHasTail,
        'the dropped tail is still in the prompt (is the fixture over the cap?)');
    assert(out.static.assembledHasMarker,
        'the assembled prompt carries no TRUNCATED marker for the shortened file');
    assert(out.static.assembledHasLayerNote,
        'the assembled prompt does not summarize the shortened static layer');
});

check('R33-2 a secondary brain file is flagged at its own cap', () => {
    assert(!out.secondary.error, 'build failed: ' + out.secondary.error);
    const row = out.secondary.row;
    assert(row, 'bulk/notes.md is missing from the static layer');
    assert(row.truncated === true,
        'the over-cap secondary file was not flagged: ' + JSON.stringify(Object.keys(row)));
    assert(row.keptChars === 20000,
        'the secondary row kept ' + row.keptChars + ' chars, expected 20000');
    assert(out.secondary.assembledHasMarker,
        'the assembled prompt carries no byte marker for the secondary file');
    assert(!out.secondary.assembledHasTail,
        'the secondary tail survived, so the fixture never hit the cap');
});

check('R33-3 too many secondary files are bounded and the omission is reported', () => {
    assert(!out.many.error, 'build failed: ' + out.many.error);
    assert(out.many.injected === 200,
        'the secondary layer injected ' + out.many.injected + ' file(s), expected the cap of 200');
    assert(out.many.layer.secondaryOmitted === out.many.candidates - out.many.injected,
        'the layer reports ' + JSON.stringify(out.many.layer) + ' but ' + out.many.candidates +
        ' candidate file(s) exist and ' + out.many.injected + ' were injected');
    assert(out.many.layer.secondaryOmitted >= 5,
        'the omission count is suspiciously small for a 205-file brain: ' +
        JSON.stringify(out.many.layer));
    assert(out.many.layer.secondaryCap === 200,
        'the layer does not name its cap: ' + JSON.stringify(out.many.layer));
    assert(out.many.assembledNamesOmitted,
        'the assembled prompt does not say any files were omitted');
});

check('R33-4 CONTROL: an uncapped context keeps its exact old shape', () => {
    assert(!out.control.error, 'build failed: ' + out.control.error);
    assert(out.control.layerKeys.join(',') === 'files,type',
        'the static layer gained keys on an uncapped build: ' + out.control.layerKeys.join(','));
    assert(out.control.rowKeys.every((k) => k === 'content,name,type'),
        'a file row gained keys on an uncapped build: ' + JSON.stringify(out.control.rowKeys));
    assert(out.control.assembledHasMarker === false,
        'an uncapped context carries a TRUNCATED marker');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
