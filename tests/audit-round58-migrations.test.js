#!/usr/bin/env node
/**
 * Round 58 — the layout marker's verdict (corruption read as a fresh install).
 *
 * Defect (round-57 sweep #5): `_readMarker()` answered `null` for absent,
 * unparseable, empty AND unreadable markers alike. So `status()` reported
 * "version 0, pending migrations" on an already-migrated tree, and
 * `migrate()` re-ran every step over a marker it could not read and then
 * overwrote it — the only copy of whatever went wrong was destroyed.
 *
 * Pins:
 *   P1  a corrupt marker is reported as corrupt (not version 0 / pending v1..v3)
 *   P2  migrate() refuses by name and leaves the torn bytes untouched
 *   P3  force:true keeps the torn bytes as .corrupt-<ts> evidence, then migrates
 *   P4  an EMPTY marker is corrupt, not absent
 *   P5  an UNREADABLE marker is named and refused, not overwritten
 *   P6  a second run after a forced repair is a clean no-op
 *   C1  control: a fresh tree (no marker) still reports pending and migrates
 *   C2  control: a valid v3 marker is up to date, markerState 'ok'
 *
 * Every child runs a FIXTURE copy of the repo: lib/migrations.js derives its
 * REPO_ROOT from its own location, so the fixture owns its marker (the
 * round-120 journey-test pattern).
 *
 * Run: node tests/audit-round58-migrations.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round58-migrations');
const MARKER_REL = path.join('models', 'private', '.layout-version.json');

let passed = 0;
let failed = 0;
const failures = [];
const FIXTURES = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* absent */ } }

process.on('exit', () => {
    for (const dir of FIXTURES) rmrf(dir);
});

/** A minimal-but-real repo copy that owns its marker. */
function makeTree(name) {
    const dir = path.join(SCRATCH, name);
    rmrf(dir);
    fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'lib'), path.join(dir, 'lib'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
    fs.copyFileSync(path.join(ROOT, 'bin', 'migrate.js'), path.join(dir, 'bin', 'migrate.js'));
    fs.mkdirSync(path.join(dir, 'models', 'private', 'vant'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'models', 'state.json'),
        JSON.stringify({ stack: ['vant'], currentBrain: 'vant' }));
    fs.writeFileSync(path.join(dir, 'models', 'private', 'vant', 'identity.md'), '# identity\n\nname: r58\n');
    FIXTURES.push(dir);
    return dir;
}

function markerPath(dir) { return path.join(dir, MARKER_REL); }
function writeMarker(dir, raw) {
    fs.mkdirSync(path.dirname(markerPath(dir)), { recursive: true });
    fs.writeFileSync(markerPath(dir), raw);
}
function evidenceFiles(dir) {
    const parent = path.dirname(markerPath(dir));
    let names = [];
    try { names = fs.readdirSync(parent); } catch (e) { return []; }
    return names.filter((n) => n.startsWith('.layout-version.json.corrupt-'));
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
            console.log('R58:' + JSON.stringify(out));
        })().catch((e) => {
            console.log('R58ERR:' + JSON.stringify({ code: e && e.code, message: (e && e.message) || String(e) }));
        });
    `;
    const run = spawnSync(process.execPath, ['-e', script], {
        cwd: dir, encoding: 'utf8', timeout: 120000, env: childEnv()
    });
    const stdout = String(run.stdout || '');
    const errLine = stdout.split('\n').find((l) => l.startsWith('R58ERR:'));
    const okLine = stdout.split('\n').find((l) => l.startsWith('R58:'));
    if (!okLine && !errLine) {
        throw new Error('probe produced no verdict (rc=' + run.status + '): ' +
            (String(run.stderr || '') + ' ' + stdout).split('\n').filter(Boolean).slice(-4).join(' | '));
    }
    return {
        ok: okLine ? JSON.parse(okLine.slice('R58:'.length)) : null,
        err: errLine ? JSON.parse(errLine.slice('R58ERR:'.length)) : null,
        status: run.status
    };
}

(async () => {
    console.log('\n\u{1F9ED} AUDIT ROUND 58 (LAYOUT MARKER VERDICT)\n');
    rmrf(SCRATCH);
    fs.mkdirSync(SCRATCH, { recursive: true });

    // ---------------------------------------------------------------- P1
    await check('P1 a corrupt marker is reported as corrupt, not v0 with pending steps', async () => {
        const dir = makeTree('corrupt-status');
        writeMarker(dir, '{"version": 2, "migratedAt": "2026');   // torn mid-string
        const r = probe(dir, 'return m.status();');
        assert(r.ok, 'status threw: ' + JSON.stringify(r.err));
        assert(r.ok.markerState === 'corrupt', 'markerState is not corrupt: ' + JSON.stringify(r.ok));
        assert(r.ok.markerCorrupt === true, 'markerCorrupt is not true: ' + JSON.stringify(r.ok.markerCorrupt));
        assert(r.ok.markerVersion === null, 'a corrupt marker still reported a version: ' + JSON.stringify(r.ok.markerVersion));
        assert(r.ok.pendingKnown === false, 'pending was reported as known for a corrupt marker');
        assert(r.ok.upToDate === false, 'a corrupt marker reported up to date');
        assert(Array.isArray(r.ok.pending) && r.ok.pending.length === 1 && r.ok.pending[0].id === 'layout.marker',
            'the pending list does not carry the one actionable marker item: ' + JSON.stringify(r.ok.pending));
        assert(r.ok.pending[0].blocked === true, 'the marker item is not marked blocked');
    });

    // ---------------------------------------------------------------- P2
    await check('P2 migrate() refuses by name and leaves the torn bytes untouched', async () => {
        const dir = makeTree('corrupt-refuse');
        const torn = '{"version": 2, "migratedAt": "2026';
        writeMarker(dir, torn);
        const r = probe(dir, 'return await m.migrate({ apply: true });');
        assert(r.err, 'migrate() did not refuse: ' + JSON.stringify(r.ok));
        assert(r.err.code === 'E_LAYOUT_MARKER_CORRUPT', 'refusal code is not named: ' + JSON.stringify(r.err));
        const after = fs.readFileSync(markerPath(dir), 'utf8');
        assert(after === torn, 'the torn marker bytes were rewritten by the refusal');
        assert(evidenceFiles(dir).length === 0, 'a refusal before force must not create evidence (it changed nothing)');
    });

    // ---------------------------------------------------------------- P3
    await check('P3 force keeps the torn bytes as evidence, then migrates', async () => {
        const dir = makeTree('corrupt-force');
        const torn = 'not json at all';
        writeMarker(dir, torn);
        const r = probe(dir, 'return await m.migrate({ apply: true, force: true });');
        assert(r.ok, 'forced migrate threw: ' + JSON.stringify(r.err));
        assert(r.ok.ok === true, 'forced migrate did not report ok: ' + JSON.stringify(r.ok));
        assert(typeof r.ok.markerEvidence === 'string' && /\.corrupt-/.test(r.ok.markerEvidence),
            'the verdict does not name the evidence copy: ' + JSON.stringify(r.ok.markerEvidence));
        const evidence = evidenceFiles(dir);
        assert(evidence.length === 1, 'expected exactly one evidence file, found ' + JSON.stringify(evidence));
        assert(fs.readFileSync(path.join(path.dirname(markerPath(dir)), evidence[0]), 'utf8') === torn,
            'the evidence copy does not hold the original torn bytes');
        const marker = JSON.parse(fs.readFileSync(markerPath(dir), 'utf8'));
        assert(marker.version === 3, 'the repaired marker is not at the layout target: ' + JSON.stringify(marker));
    });

    // ---------------------------------------------------------------- P4
    await check('P4 an EMPTY marker is corrupt, not an absent/fresh tree', async () => {
        const dir = makeTree('empty-marker');
        writeMarker(dir, '');
        const r = probe(dir, 'return m.status();');
        assert(r.ok && r.ok.markerState === 'corrupt', 'empty marker state: ' + JSON.stringify(r.ok && r.ok.markerState));
        assert(r.ok.markerReason === 'empty_marker', 'empty marker reason: ' + JSON.stringify(r.ok.markerReason));
        assert(r.ok.markerCorrupt === true, 'empty marker is not flagged corrupt');
    });

    // ---------------------------------------------------------------- P5
    await check('P5 an UNREADABLE marker is named and refused, never overwritten', async () => {
        const dir = makeTree('unreadable');
        writeMarker(dir, '{"version":3}');
        fs.chmodSync(markerPath(dir), 0o000);
        try {
            const st = probe(dir, 'return m.status();');
            assert(st.ok && st.ok.markerState === 'unreadable', 'unreadable marker state: ' + JSON.stringify(st.ok && st.ok.markerState));
            assert(st.ok.markerUnreadable === true, 'unreadable marker not flagged');
            assert(st.ok.markerCorrupt === false, 'an unreadable marker must not be called corrupt');
            const r = probe(dir, 'return await m.migrate({ apply: true });');
            assert(r.err && r.err.code === 'E_LAYOUT_MARKER_CORRUPT', 'unreadable marker was not refused: ' + JSON.stringify(r.err || r.ok));
        } finally {
            try { fs.chmodSync(markerPath(dir), 0o600); } catch (e) { /* gone */ }
        }
    });

    // ---------------------------------------------------------------- P6
    await check('P6 a second migrate after a forced repair is a clean no-op', async () => {
        const dir = makeTree('repair-idempotent');
        writeMarker(dir, '{"version":');
        const forced = probe(dir, 'return await m.migrate({ apply: true, force: true });');
        assert(forced.ok && forced.ok.ok === true, 'forced repair failed: ' + JSON.stringify(forced.err || forced.ok));
        const again = probe(dir, 'return await m.migrate({ apply: true });');
        assert(again.ok, 'second migrate threw: ' + JSON.stringify(again.err));
        assert(again.ok.ok === true, 'second migrate was not ok: ' + JSON.stringify(again.ok));
        assert(again.ok.applied.length === 0, 'second migrate re-applied steps: ' + JSON.stringify(again.ok.applied));
        assert(again.ok.markerEvidence === null, 'second migrate claimed new evidence: ' + JSON.stringify(again.ok.markerEvidence));
    });

    // ---------------------------------------------------------------- P7
    await check('P7 status carries the marker verdict on the benign states', async () => {
        const fresh = makeTree('fresh-shape');
        const st = probe(fresh, 'return m.status();');
        assert(st.ok && st.ok.markerState === 'absent', 'fresh tree state: ' + JSON.stringify(st.ok && st.ok.markerState));
        assert(st.ok.markerCorrupt === false, 'a fresh tree was called corrupt');
        assert(st.ok.pendingKnown === true, 'fresh tree pending was called unknown');
        const valid = makeTree('valid-shape');
        writeMarker(valid, JSON.stringify({ version: 3, migratedAt: new Date().toISOString(), applied: [] }));
        const sv = probe(valid, 'return m.status();');
        assert(sv.ok && sv.ok.markerState === 'ok', 'valid marker state: ' + JSON.stringify(sv.ok && sv.ok.markerState));
        assert(sv.ok.markerCorrupt === false, 'valid marker reported corrupt');
    });

    // ---------------------------------------------------------------- C1
    // Controls assert behaviour that was TRUE before this round too: a fresh
    // tree is pending and migrates, a valid marker is up to date. They must
    // hold both ways, so they do not touch the new verdict fields.
    await check('C1 control: a fresh tree still reports pending and migrates', async () => {
        const dir = makeTree('fresh');
        const st = probe(dir, 'return m.status();');
        assert(st.ok && st.ok.markerVersion === null, 'fresh tree markerVersion: ' + JSON.stringify(st.ok && st.ok.markerVersion));
        assert(st.ok.upToDate === false, 'fresh tree reported up to date');
        assert(st.ok.pending.some((p) => p.id === 'marker.write'), 'fresh tree does not show marker.write pending: ' + JSON.stringify(st.ok.pending));
        const r = probe(dir, 'return await m.migrate({ apply: true });');
        assert(r.ok && r.ok.ok === true, 'fresh migrate failed: ' + JSON.stringify(r.err || r.ok));
        const marker = JSON.parse(fs.readFileSync(markerPath(dir), 'utf8'));
        assert(marker.version === 3, 'fresh migrate left no v3 marker: ' + JSON.stringify(marker));
    });

    // ---------------------------------------------------------------- C2
    await check('C2 control: a valid v3 marker is up to date and a no-op', async () => {
        const dir = makeTree('valid-marker');
        writeMarker(dir, JSON.stringify({ version: 3, migratedAt: new Date().toISOString(), applied: [] }));
        const st = probe(dir, 'return m.status();');
        assert(st.ok && st.ok.markerVersion === 3, 'valid markerVersion: ' + JSON.stringify(st.ok && st.ok.markerVersion));
        assert(st.ok.upToDate === true, 'valid v3 marker is not up to date: ' + JSON.stringify(st.ok.pending));
        const r = probe(dir, 'return await m.migrate({ apply: true });');
        assert(r.ok && r.ok.ok === true, 'valid-tree migrate failed: ' + JSON.stringify(r.err || r.ok));
        assert(r.ok.applied.length === 0, 'a settled tree re-applied steps: ' + JSON.stringify(r.ok.applied));
    });

    console.log('\n=== round 58 migrations: ' + passed + ' passed, ' + failed + ' failed ===');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
