#!/usr/bin/env node
/**
 * (vant#656, the write half) A tree written by a NEWER binary is READ-ONLY.
 *
 * The gap this suite closes. `lib/migrations.js` already refused to MIGRATE a
 * newer layout (`E_LAYOUT_DOWNGRADE`, `tests/brain-layout-downgrade.test.js`).
 * That covered the migration gate only. A rolled-back binary still rewrote
 * `models/state.json` - the stack, the current pointer and the neuron map - by
 * the older map, which is the silent lossy write this issue names. Measured on
 * the pre-fix tree: `brain.saveNeuronState({probe_write:1})` answered success
 * on a v4 marker tree and `state.json` gained the key.
 *
 * Pins:
 *   W1 `writeRefusal()` / `assertWritable()` name the downgrade (DISCRIMINATING:
 *      both exports do not exist pre-fix)
 *   W2 the real state writer REFUSES `saveNeuronState` on a v4 tree with
 *      `E_LAYOUT_DOWNGRADE`, and every file under models/ stays byte-identical
 *      (DISCRIMINATING: pre-fix the write lands)
 *   W3 `vant doctor --json` reports the on-disk and supported versions, marks
 *      the tree READ-ONLY and exits 1 (DISCRIMINATING: pre-fix it has no
 *      `layout` field at all)
 *   W4 CONTROL a v3 tree still writes and doctor still calls it writable
 *   W5 CONTROL a v4 tree is still READABLE: the existing neurons are returned
 *   W6 health reports the downgrade as a FAIL naming both versions
 *      (DISCRIMINATING: pre-fix the row is "ok: no pending migrations")
 *   W7 FileStorage refuses a brain write and a brain delete on a v4 tree, and
 *      models/ stays byte-identical (DISCRIMINATING: pre-fix both land). The
 *      store outside models/ is a control that holds on both trees.
 *   W8 CONTROL a v3 tree still takes a FileStorage write and delete
 *
 * Every verdict runs against a FIXTURE copy of the repo in its own child
 * process, so the fixture owns its marker and cwd, and the real tree is never
 * written. Children are bounded (120s).
 *
 * Run: node tests/layout-write-refusal.test.js
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-656-write');
const MARKER_REL = path.join('models', 'private', '.layout-version.json');

let passed = 0;
let failed = 0;
const FIXTURES = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* absent */ } }

process.on('exit', () => {
    for (const dir of FIXTURES) rmrf(dir);
    rmrf(SCRATCH);
});

function markerFor(version) {
    return JSON.stringify({ version, migratedAt: '2026-01-01T00:00:00.000Z', applied: [] }, null, 2) + '\n';
}

/** A minimal-but-real repo copy that owns its marker and its cwd. */
function makeTree(name, version) {
    const dir = path.join(SCRATCH, name);
    rmrf(dir);
    fs.mkdirSync(dir, { recursive: true });
    fs.cpSync(path.join(ROOT, 'lib'), path.join(dir, 'lib'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'bin'), path.join(dir, 'bin'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'docs'), path.join(dir, 'docs'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
    fs.mkdirSync(path.join(dir, 'models', 'private', 'vant'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'models', 'state.json'),
        JSON.stringify({ stack: ['vant'], currentBrain: 'vant', neurons: { seed: 1 } }, null, 2));
    fs.writeFileSync(path.join(dir, 'models', 'private', 'vant', 'identity.md'), '# identity\n\nname: fixture\n');
    if (version !== undefined) fs.writeFileSync(path.join(dir, MARKER_REL), markerFor(version));
    FIXTURES.push(dir);
    return dir;
}

function childEnv() {
    const env = { ...process.env };
    delete env.VANT_BRAIN;
    env.NODE_PATH = [path.join(ROOT, 'node_modules'), env.NODE_PATH].filter(Boolean).join(path.delimiter);
    return env;
}

function node(dir, args, extraEnv) {
    return spawnSync(process.execPath, args, {
        cwd: dir, encoding: 'utf8', timeout: 120000,
        env: Object.assign(childEnv(), extraEnv || {})
    });
}

/** Digest every file under the fixture's models/ tree. */
function snapshot(dir) {
    const out = {};
    const walk = (rel) => {
        for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
            const childRel = path.join(rel, entry.name);
            if (entry.isDirectory()) { walk(childRel); continue; }
            out[childRel] = crypto.createHash('sha256')
                .update(fs.readFileSync(path.join(dir, childRel))).digest('hex');
        }
    };
    walk('models');
    return out;
}

/** Drive one write attempt and one read attempt inside the fixture's own lib. */
function probeState(dir) {
    const script = `
        const b = require(${JSON.stringify(path.join(dir, 'lib', 'brain.js'))});
        (async () => {
            let write, read;
            try { await b.saveNeuronState({ probe_write: 1 }); write = { ok: true }; }
            catch (e) { write = { ok: false, code: e && e.code, message: (e && e.message) || String(e) }; }
            try { read = { ok: true, neurons: await b.getNeuronState() }; }
            catch (e) { read = { ok: false, code: e && e.code, message: (e && e.message) || String(e) }; }
            console.log('R656W:' + JSON.stringify({ write, read }));
        })().catch((e) => {
            console.log('R656WERR:' + JSON.stringify({ code: e && e.code, message: (e && e.message) || String(e) }));
        });
    `;
    const run = node(dir, ['-e', script]);
    const stdout = String(run.stdout || '');
    const line = stdout.split('\n').find((l) => l.startsWith('R656W:'));
    const errLine = stdout.split('\n').find((l) => l.startsWith('R656WERR:'));
    if (!line) {
        throw new Error('the state probe produced no verdict (rc=' + run.status + '): ' +
            (String(run.stderr || '') + ' ' + stdout).split('\n').filter(Boolean).slice(-4).join(' | '));
    }
    if (errLine) throw new Error('the state probe threw: ' + errLine.slice('R656WERR:'.length));
    return JSON.parse(line.slice('R656W:'.length));
}

function probeMigrations(dir) {
    const script = `
        const m = require(${JSON.stringify(path.join(dir, 'lib', 'migrations.js'))});
        const out = { verdict: m.writeRefusal(), assert: null };
        try { m.assertWritable('pin'); } catch (e) {
            out.assert = { code: e && e.code, details: e && e.details, message: (e && e.message) || String(e) };
        }
        console.log('R656M:' + JSON.stringify(out));
    `;
    const run = node(dir, ['-e', script]);
    const stdout = String(run.stdout || '');
    const line = stdout.split('\n').find((l) => l.startsWith('R656M:'));
    if (!line) {
        throw new Error('the migrations probe produced no verdict (rc=' + run.status + '): ' +
            (String(run.stderr || '') + ' ' + stdout).split('\n').filter(Boolean).slice(-4).join(' | '));
    }
    return JSON.parse(line.slice('R656M:'.length));
}

/** The deep health report of a fixture tree, as data. */
function probeHealth(dir) {
    const script = `
        const h = require(${JSON.stringify(path.join(dir, 'lib', 'health-report.js'))});
        const report = h.collect({ brainPath: ${JSON.stringify(path.join(dir, 'models', 'private', 'vant'))} });
        const row = (report.checks || []).find((c) => c.id === 'migration') || null;
        console.log('R656H:' + JSON.stringify({ row, exitCode: report.exitCode }));
    `;
    const run = node(dir, ['-e', script]);
    const stdout = String(run.stdout || '');
    const line = stdout.split('\n').find((l) => l.startsWith('R656H:'));
    if (!line) {
        throw new Error('the health probe produced no verdict (rc=' + run.status + '): ' +
            (String(run.stderr || '') + ' ' + stdout).split('\n').filter(Boolean).slice(-4).join(' | '));
    }
    return JSON.parse(line.slice('R656H:'.length));
}

/** Drive FileStorage's write and delete in the fixture's own lib. */
function probeFiles(dir) {
    const script = `
        const { FileStorage } = require(${JSON.stringify(path.join(dir, 'lib', 'storage'))});
        const brain = new FileStorage({ basePath: ${JSON.stringify(path.join(dir, 'models', 'private', 'vant'))} });
        const out = { write: null, del: null, outside: null };
        try { brain.write('notes.md', 'x'); out.write = { ok: true }; }
        catch (e) { out.write = { ok: false, code: e && e.code, message: (e && e.message) || String(e) }; }
        try { brain.delete('identity.md'); out.del = { ok: true }; }
        catch (e) { out.del = { ok: false, code: e && e.code, message: (e && e.message) || String(e) }; }
        try {
            const other = new FileStorage({ basePath: ${JSON.stringify(path.join(dir, 'tmp', 'space'))} });
            other.write('x.txt', 'outside');
            out.outside = { ok: true, content: other.read('x.txt') };
        } catch (e) { out.outside = { ok: false, code: e && e.code, message: (e && e.message) || String(e) }; }
        console.log('R656F:' + JSON.stringify(out));
    `;
    const run = node(dir, ['-e', script]);
    const stdout = String(run.stdout || '');
    const line = stdout.split('\n').find((l) => l.startsWith('R656F:'));
    if (!line) {
        throw new Error('the storage probe produced no verdict (rc=' + run.status + '): ' +
            (String(run.stderr || '') + ' ' + stdout).split('\n').filter(Boolean).slice(-4).join(' | '));
    }
    return JSON.parse(line.slice('R656F:'.length));
}

function doctorJson(dir) {
    const run = node(dir, [path.join(dir, 'bin', 'doctor.js'), '--json']);
    let report = null;
    try { report = JSON.parse(String(run.stdout || '')); } catch (e) { report = null; }
    if (!report) {
        throw new Error('doctor produced no JSON (rc=' + run.status + '): ' +
            (String(run.stdout || '') + ' ' + String(run.stderr || '')).split('\n').filter(Boolean).slice(-4).join(' | '));
    }
    return { report, status: run.status };
}

console.log('\n🔒 LAYOUT WRITE REFUSAL (lib/migrations.js + lib/brain.js, vant#656)\n');

// ------------------------------------------------------------------- W1 ---
check('W1 writeRefusal/assertWritable name the downgrade on a v4 tree', () => {
    const dir = makeTree('w1-v4', 4);
    const out = probeMigrations(dir);
    assert(out.verdict, 'writeRefusal() answered null on a v4 marker');
    assert(out.verdict.onDisk === 4, 'onDisk is ' + out.verdict.onDisk + ' instead of 4');
    assert(out.verdict.supported === 3, 'supported is ' + out.verdict.supported + ' instead of 3');
    assert(out.verdict.code === 'E_LAYOUT_DOWNGRADE', 'the verdict is not typed: ' + out.verdict.code);
    assert(out.assert, 'assertWritable() did not throw on a v4 tree');
    assert(out.assert.code === 'E_LAYOUT_DOWNGRADE', 'assertWritable threw ' + out.assert.code);
    assert(out.assert.details && out.assert.details.where === 'pin',
        'the refusal does not carry the writer name: ' + JSON.stringify(out.assert.details));
});

// ------------------------------------------------------------------- W2 ---
check('W2 the real state writer REFUSES on a v4 tree, and models/ is untouched', () => {
    const dir = makeTree('w2-v4', 4);
    const before = snapshot(dir);
    const out = probeState(dir);
    const after = snapshot(dir);
    assert(out.write && out.write.ok === false,
        'saveNeuronState answered success on a newer layout: ' + JSON.stringify(out.write));
    assert(out.write.code === 'E_LAYOUT_DOWNGRADE',
        'the refused write is not typed: ' + out.write.code + ' / ' + out.write.message);
    assert(/v4/.test(out.write.message) && /v3/.test(out.write.message),
        'the refusal does not name both versions: ' + out.write.message);
    assert(JSON.stringify(Object.keys(before).sort()) === JSON.stringify(Object.keys(after).sort()),
        'the refusal changed the models/ file list: ' + JSON.stringify({
            added: Object.keys(after).filter((k) => !(k in before)),
            removed: Object.keys(before).filter((k) => !(k in after))
        }));
    for (const rel of Object.keys(before)) {
        assert(before[rel] === after[rel], 'the refusal rewrote ' + rel);
    }
});

// ------------------------------------------------------------------- W3 ---
check('W3 vant doctor reports both versions, marks the tree READ-ONLY and exits 1', () => {
    const dir = makeTree('w3-v4', 4);
    const { report, status } = doctorJson(dir);
    assert(report.layout, 'doctor --json carries no layout field');
    assert(report.layout.onDisk === 4, 'doctor reports on-disk v' + report.layout.onDisk + ' instead of v4');
    assert(report.layout.supported === 3, 'doctor reports supported v' + report.layout.supported + ' instead of v3');
    assert(report.layout.readOnly === true, 'doctor does not mark a v4 tree read-only: ' + JSON.stringify(report.layout));
    assert(status === 1, 'doctor exited ' + status + ' on a read-only tree (expected 1)');
});

// ------------------------------------------------------------------- W4 ---
check('W4 CONTROL a v3 tree still writes, and doctor still calls it writable', () => {
    const dir = makeTree('w4-v3', 3);
    const before = snapshot(dir);
    const out = probeState(dir);
    assert(out.write && out.write.ok === true,
        'a v3 tree refused a write: ' + JSON.stringify(out.write));
    const after = snapshot(dir);
    assert(before[path.join('models', 'state.json')] !== after[path.join('models', 'state.json')],
        'the v3 write reported success but state.json is unchanged');
    const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'models', 'state.json'), 'utf8'));
    assert(persisted.neurons && persisted.neurons.probe_write === 1,
        'the v3 write did not persist the neuron: ' + JSON.stringify(persisted.neurons));

    // Note: this control asserts only what holds on BOTH trees. The `layout`
    // field itself is new, so "doctor calls a v3 tree writable" is a
    // new-field assertion and lives in W3's shape, not here.
    const { status } = doctorJson(dir);
    assert(status !== 1, 'doctor failed (exit 1) on a writable v3 tree');
});

// ------------------------------------------------------------------- W5 ---
check('W5 CONTROL a v4 tree is still READABLE', () => {
    const dir = makeTree('w5-v4', 4);
    const out = probeState(dir);
    assert(out.read && out.read.ok === true, 'a read was refused on a v4 tree: ' + JSON.stringify(out.read));
    assert(out.read.neurons && out.read.neurons.seed === 1,
        'the existing neurons are not readable: ' + JSON.stringify(out.read.neurons));
});

// ------------------------------------------------------------------- W6 ---
// (vant#656, named gap 1) The health report called a read-only tree healthy.
check('W6 health reports a downgraded tree as a FAIL that names both versions', () => {
    const dir = makeTree('w6-v4', 4);
    const out = probeHealth(dir);
    assert(out.row, 'the health report has no migration row');
    assert(out.row.status === 'fail',
        'the migration row is "' + out.row.status + '" on a v4 tree: ' + out.row.detail);
    assert(/v4/.test(out.row.detail) && /v3/.test(out.row.detail),
        'the row does not name both versions: ' + out.row.detail);
    assert(out.row.data && out.row.data.downgrade === true,
        'the row carries no downgrade flag: ' + JSON.stringify(out.row.data));
    assert(out.exitCode !== 0, 'the report exited 0 on a read-only tree');
});

// ------------------------------------------------------------------- W7 ---
// (vant#656, named gap 2) The file-level brain writers were not guarded.
check('W7 FileStorage refuses a brain write AND a brain delete on a v4 tree', () => {
    const dir = makeTree('w7-v4', 4);
    const before = snapshot(dir);
    const out = probeFiles(dir);
    assert(out.write && out.write.ok === false,
        'a FileStorage write landed on a newer layout: ' + JSON.stringify(out.write));
    assert(out.write.code === 'E_LAYOUT_DOWNGRADE',
        'the refused write is not typed: ' + out.write.code + ' / ' + out.write.message);
    assert(/v4/.test(out.write.message) && /v3/.test(out.write.message),
        'the refusal does not name both versions: ' + out.write.message);
    assert(out.del && out.del.ok === false,
        'a FileStorage delete landed on a newer layout: ' + JSON.stringify(out.del));
    assert(out.del.code === 'E_LAYOUT_DOWNGRADE',
        'the refused delete is not typed: ' + out.del.code + ' / ' + out.del.message);

    const after = snapshot(dir);
    assert(!fs.existsSync(path.join(dir, 'models', 'private', 'vant', 'notes.md')),
        'the refused write created notes.md');
    for (const rel of Object.keys(before)) {
        assert(before[rel] === after[rel], 'the refusal rewrote or removed ' + rel);
    }

    // The non-brain half is a CONTROL: it holds on both trees, so it grades
    // "the guard measured the right tree", not the guard's existence.
    assert(out.outside && out.outside.ok === true,
        'a store OUTSIDE models/ was refused: ' + JSON.stringify(out.outside));
    assert(out.outside.content === 'outside',
        'the outside write did not read back: ' + JSON.stringify(out.outside));
});

// ------------------------------------------------------------------- W8 ---
check('W8 CONTROL FileStorage still writes a brain file on a v3 tree', () => {
    const dir = makeTree('w8-v3', 3);
    const out = probeFiles(dir);
    assert(out.write && out.write.ok === true,
        'a v3 tree refused a FileStorage write: ' + JSON.stringify(out.write));
    assert(fs.existsSync(path.join(dir, 'models', 'private', 'vant', 'notes.md')),
        'the write reported success but notes.md is absent');
    assert(out.del && out.del.ok === true,
        'a v3 tree refused a FileStorage delete: ' + JSON.stringify(out.del));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
