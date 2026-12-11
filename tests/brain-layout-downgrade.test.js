#!/usr/bin/env node
/**
 * Brain layout downgrade protection (lib/migrations.js, vant#656)
 *
 * The gap: the layout marker records which layout wrote the tree, and an
 * OLDER binary read a NEWER marker as ordinary work. `status()` counted the
 * newer version as "pending migrations" (or, when the marker was missing, as a
 * fresh install) and `migrate()` ran this binary's steps over a tree it does
 * not know - the steps judge the tree by an older map, so fields the newer
 * binary added are invisible to them.
 *
 * The law under test: the window is one-way. `onDisk > LAYOUT_VERSION` is a
 * REFUSAL (`E_LAYOUT_DOWNGRADE`), not pending work, and the refusal touches
 * nothing.
 *
 * Pins:
 *   D1 a newer layout (v4) is REFUSED by migrate({ dryRun: true }), typed
 *   D2 a newer layout is REFUSED by migrate() too, and the tree is untouched
 *      (marker bytes, state.json bytes and the full models/ file list)
 *   D3 status() reports the downgrade as itself: no pending step map, a
 *      blocked row naming both versions, markerVersion = the on-disk one
 *   D4 CONTROL the current layout (v3) is still up to date and dry-runs clean
 *   D5 CONTROL a fresh tree (no marker) still reports pending work, not a
 *      downgrade
 *   D6 CONTROL an older layout (v2) is still an upgrade (no refusal)
 *
 * DISCRIMINATION: D1, D2 and D3 fail when the `if (newer0)` refusal in
 * migrate() and the `if (newer)` branch in status() are disabled (verified by
 * disabling only those two guards and re-running this suite). D4, D5 and D6
 * are controls: they hold on both trees, and they exist so a fail-closed
 * hoist that refuses every tree cannot pass this suite.
 *
 * Every verdict runs against a FIXTURE copy of the repo in its own child
 * process (the round-58 pattern): lib/migrations.js derives REPO_ROOT from its
 * own location, so the fixture owns its marker and the real tree is never
 * written. Children are bounded (120s).
 *
 * Run: node tests/brain-layout-downgrade.test.js
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-656-downgrade');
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
        console.log('  \u2717 ' + name + ': ' + ((e && e.message) || e).split('\n')[0]);
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* absent */ } }

process.on('exit', () => {
    for (const dir of FIXTURES) rmrf(dir);
    rmrf(SCRATCH);
});

/** A minimal-but-real repo copy that owns its marker. */
function makeTree(name, marker) {
    const dir = path.join(SCRATCH, name);
    rmrf(dir);
    fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'lib'), path.join(dir, 'lib'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
    fs.mkdirSync(path.join(dir, 'models', 'private', 'vant'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'models', 'state.json'),
        JSON.stringify({ stack: ['vant'], currentBrain: 'vant' }));
    fs.writeFileSync(path.join(dir, 'models', 'private', 'vant', 'identity.md'), '# identity\n\nname: fixture\n');
    if (marker !== undefined) {
        fs.writeFileSync(path.join(dir, MARKER_REL), marker);
    }
    FIXTURES.push(dir);
    return dir;
}

function markerFor(version) {
    return JSON.stringify({ version, migratedAt: '2026-01-01T00:00:00.000Z', applied: [] }, null, 2) + '\n';
}

function childEnv() {
    const env = { ...process.env };
    delete env.VANT_BRAIN;
    env.NODE_PATH = [path.join(ROOT, 'node_modules'), env.NODE_PATH].filter(Boolean).join(path.delimiter);
    return env;
}

/** Run a probe against the FIXTURE's own lib/migrations.js. */
function probe(dir, body) {
    const lib = path.join(dir, 'lib', 'migrations.js');
    const script = `
        const m = require(${JSON.stringify(lib)});
        (async () => {
            const out = await (async () => { ${body} })();
            console.log('R656:' + JSON.stringify(out));
        })().catch((e) => {
            console.log('R656ERR:' + JSON.stringify({
                code: e && e.code,
                details: e && e.details,
                message: (e && e.message) || String(e)
            }));
        });
    `;
    const run = spawnSync(process.execPath, ['-e', script], {
        cwd: dir, encoding: 'utf8', timeout: 120000, env: childEnv()
    });
    const stdout = String(run.stdout || '');
    const errLine = stdout.split('\n').find((l) => l.startsWith('R656ERR:'));
    const okLine = stdout.split('\n').find((l) => l.startsWith('R656:'));
    if (!okLine && !errLine) {
        throw new Error('probe produced no verdict (rc=' + run.status + '): ' +
            (String(run.stderr || '') + ' ' + stdout).split('\n').filter(Boolean).slice(-4).join(' | '));
    }
    return {
        ok: okLine ? JSON.parse(okLine.slice('R656:'.length)) : null,
        err: errLine ? JSON.parse(errLine.slice('R656ERR:'.length)) : null
    };
}

/** Every file under models/ with its digest: the tree as the operator has it. */
function snapshot(dir) {
    const out = {};
    const walk = (rel) => {
        const abs = path.join(dir, rel);
        const entries = fs.readdirSync(abs, { withFileTypes: true });
        for (const entry of entries) {
            const childRel = path.join(rel, entry.name);
            if (entry.isDirectory()) { walk(childRel); continue; }
            const bytes = fs.readFileSync(path.join(dir, childRel));
            out[childRel] = crypto.createHash('sha256').update(bytes).digest('hex');
        }
    };
    walk(path.join('models'));
    return out;
}

console.log('\n🔒 BRAIN LAYOUT DOWNGRADE PROTECTION (lib/migrations.js, vant#656)\n');

// ------------------------------------------------------------------- D1 ---
check('D1 a newer layout (v4) is REFUSED by a dry run', () => {
    const dir = makeTree('d1', markerFor(4));
    const r = probe(dir, 'return await m.migrate({ dryRun: true });');
    assert(r.err, 'the dry run was allowed over a newer layout: ' + JSON.stringify(r.ok));
    assert(r.err.code === 'E_LAYOUT_DOWNGRADE',
        'refusal code is not E_LAYOUT_DOWNGRADE: ' + JSON.stringify(r.err.code));
    assert(r.err.details && r.err.details.onDisk === 4 && r.err.details.supported === 3,
        'the refusal must name both versions: ' + JSON.stringify(r.err.details));
    assert(/upgrade the binary/.test(r.err.details.remedy || ''),
        'the refusal must name the remedy: ' + JSON.stringify(r.err.details));
});

// ------------------------------------------------------------------- D2 ---
check('D2 a newer layout is REFUSED by a real run, and the tree is untouched', () => {
    const dir = makeTree('d2', markerFor(4));
    const before = snapshot(dir);
    const r = probe(dir, 'return await m.migrate();');
    assert(r.err, 'the real run was allowed over a newer layout: ' + JSON.stringify(r.ok));
    assert(r.err.code === 'E_LAYOUT_DOWNGRADE',
        'real run refusal code is not E_LAYOUT_DOWNGRADE: ' + JSON.stringify(r.err.code));
    const after = snapshot(dir);
    const beforeKeys = Object.keys(before).sort();
    const afterKeys = Object.keys(after).sort();
    assert(JSON.stringify(beforeKeys) === JSON.stringify(afterKeys),
        'the refusal changed the file list: ' + JSON.stringify({ added: afterKeys.filter((k) => !beforeKeys.includes(k)), removed: beforeKeys.filter((k) => !afterKeys.includes(k)) }));
    for (const rel of beforeKeys) {
        assert(before[rel] === after[rel], 'the refusal rewrote ' + rel);
    }
});

// ------------------------------------------------------------------- D3 ---
check('D3 status() reports the downgrade as itself, never as pending work', () => {
    const dir = makeTree('d3', markerFor(4));
    const r = probe(dir, 'return m.status();');
    assert(r.ok, 'status() threw: ' + JSON.stringify(r.err));
    const s = r.ok;
    assert(s.downgrade && s.downgrade.onDisk === 4,
        'status() must carry a downgrade verdict: ' + JSON.stringify(s.downgrade));
    assert(s.upToDate === false, 'a newer layout must not read as up to date');
    assert(s.pendingKnown === false,
        'the pending map is this binary\'s steps and must not claim knowledge of a newer layout');
    assert(s.markerVersion === 4, 'the reported marker version must be the on-disk one, got ' + JSON.stringify(s.markerVersion));
    assert(s.targetVersion === 3, 'the target stays this binary\'s layout, got ' + JSON.stringify(s.targetVersion));
    const row = (s.pending || [])[0] || {};
    assert(row.blocked === true && row.id === 'layout.downgrade',
        'the pending row must be the blocked downgrade row: ' + JSON.stringify(row));
    assert(/v4/.test(row.description) && /v3/.test(row.description),
        'the row must name both versions: ' + row.description);
    assert(/upgrade the binary/.test(row.description),
        'the row must name the remedy: ' + row.description);
});

// ------------------------------------------------------------------- D4 ---
check('D4 CONTROL the current layout is still up to date and dry-runs clean', () => {
    const dir = makeTree('d4', markerFor(3));
    const s = probe(dir, 'return m.status();').ok;
    assert(s && s.downgrade === undefined, 'a current layout must not report a downgrade');
    assert(s.upToDate === true && s.pendingKnown === true,
        'a current layout must stay up to date: ' + JSON.stringify(s));
    const r = probe(dir, 'return await m.migrate({ dryRun: true });');
    assert(!r.err, 'a current layout must dry-run cleanly: ' + JSON.stringify(r.err));
});

// ------------------------------------------------------------------- D5 ---
check('D5 CONTROL a fresh tree still reports pending work, not a downgrade', () => {
    const dir = makeTree('d5', undefined);
    const s = probe(dir, 'return m.status();').ok;
    assert(s && s.downgrade === undefined, 'a fresh tree is not a downgrade');
    assert(s.pendingKnown === true, 'a fresh tree must still report a known pending map');
    assert(s.markerVersion === null, 'a fresh tree has no marker version');
    const r = probe(dir, 'return await m.migrate({ dryRun: true });');
    assert(!r.err, 'a fresh tree must still produce a plan: ' + JSON.stringify(r.err));
});

// ------------------------------------------------------------------- D6 ---
check('D6 CONTROL an older layout is still an upgrade, not a refusal', () => {
    const dir = makeTree('d6', markerFor(2));
    const s = probe(dir, 'return m.status();').ok;
    assert(s && s.downgrade === undefined, 'an older layout must never be refused as a downgrade');
    assert(s.markerVersion === 2, 'the older marker version is reported as read, got ' + JSON.stringify(s.markerVersion));
    assert(s.targetVersion === 3, 'the target stays v3');
    const r = probe(dir, 'return await m.migrate({ dryRun: true });');
    assert(!r.err, 'the upgrade direction must keep working: ' + JSON.stringify(r.err));
});

console.log('\n=== layout downgrade: ' + passed + ' passed, ' + failed + ' failed ===\n');
process.exit(failed === 0 ? 0 : 1);
