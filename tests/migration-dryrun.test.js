#!/usr/bin/env node
/**
 * (vant#655) A migration is a plan until `--apply`, and an apply is reversible.
 *
 * MEASURED BEFORE THIS ROUND (a legacy flat tree, `node bin/migrate.js` with no
 * flags): the CLI ran `migrations.migrate()` with NO argument, so every step
 * applied - 9 files moved into models/{public,private}/vant/, the stack was
 * synthesized and the v3 marker written. The same call is what `vant start`
 * spawns, so the one operation that moves everything the product preserves ran
 * on a bare command, took no snapshot, and offered no way back. `--apply` did
 * not exist (exit 2, unknown option).
 *
 * THE FIX under test:
 *   - `migrations.migrate()` without `apply: true` answers the plan and writes
 *     nothing; `bin/migrate.js` bare is a preview and names `--apply`.
 *   - an apply takes a VERIFIED snapshot under models/migration-backups/<id>/
 *     before the first write; a snapshot that cannot be taken (or verified)
 *     refuses the migration and the tree stays byte-identical.
 *   - `--rollback` verifies the snapshot, restores it byte for byte, removes
 *     what the migration created, hashes the result against the manifest and
 *     records the reversal in ROLLBACK.json.
 *
 * DISCRIMINATION, stated honestly: D1 and D9 are the behavioural cores and both
 * MUTATED on the pre-fix tree (D1 through the CLI, D9 through the library).
 * D2/D3/D4/D5/D6 grade surfaces that did not exist before this round - they can
 * only fail pre-fix with "unknown option" or a missing function, which is a
 * missing contract, not discrimination. D7/D8/D10 are controls: a refusal that
 * must survive the gate (corrupt marker), usage combinations, and the
 * no-snapshot case.
 *
 * The tree hash EXCLUDES the snapshot directory (evidence kept on purpose), the
 * audit ledger family (evidence, never rolled back) and the lock/WAL runtime
 * dirs. "Byte-identical" means the captured layout: every file's bytes and the
 * file SET under models/, storage/ and .agent_tmp/.
 *
 * Run: node tests/migration-dryrun.test.js
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const MARK = 'DRYRUNMK7';

let passed = 0;
let failed = 0;
function ok(name) { passed++; console.log('  ✓ ' + name); }
function fail(name, detail) { failed++; console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
function pin(name, fn) {
    let r;
    try { r = fn(); } catch (e) { return fail(name, e && e.message ? e.message : String(e)); }
    if (r === true) return ok(name);
    return fail(name, typeof r === 'string' ? r : 'assertion failed');
}

// ---------- fixture: a throwaway install (lib/ + the CLIs + a legacy tree) ----------

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-655-migbase-'));
fs.cpSync(path.join(ROOT, 'lib'), path.join(BASE, 'lib'), { recursive: true });
fs.mkdirSync(path.join(BASE, 'bin'), { recursive: true });
for (const b of ['migrate.js', 'start.js']) {
    fs.copyFileSync(path.join(ROOT, 'bin', b), path.join(BASE, 'bin', b));
}
fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(BASE, 'package.json'));

const FIXTURES = [];
function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-655-migrate-'));
    fs.cpSync(BASE, dir, { recursive: true });
    // old-main shape: flat public + private brain, state.json with no stack
    const w = (rel, body) => {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, body);
    };
    w('models/public/identity.md', `# identity\n\nNAME: legacy user\nMARK: ${MARK}\n`);
    w('models/public/lessons.md', `# lessons\n\nMARK: ${MARK}\n`);
    w('models/public/goals.md', '# goals\n');
    w('models/public/_succession.json', '{"trust":"high"}');
    w('models/public/boot/start.md', '# start');
    w('models/public/agents/claude.json', '{"name":"claude"}');
    w('models/private/identity.md', `# identity private\n\nMARK: ${MARK}\n`);
    w('models/private/journal.md', '# private journal\n');
    w('models/private/state/session.json', '{"k":1}');
    w('models/state.json', JSON.stringify({ neurons: { attention: { identity: 0.2 } } }));
    FIXTURES.push(dir);
    return dir;
}
process.on('exit', () => {
    for (const dir of [BASE, ...FIXTURES]) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
});

function childEnv() {
    const env = { ...process.env };
    delete env.VANT_BRAIN;
    delete env.DEBUG;
    env.NODE_PATH = [path.join(ROOT, 'node_modules'), env.NODE_PATH].filter(Boolean).join(path.delimiter);
    return env;
}

function run(dir, argv = [], bin = 'migrate.js') {
    const r = spawnSync(process.execPath, [path.join(dir, 'bin', bin), ...argv], {
        cwd: dir, encoding: 'utf8', timeout: 120000, env: childEnv()
    });
    return { status: r.status, out: (r.stdout || '') + (r.stderr || ''), stdout: r.stdout || '', stderr: r.stderr || '' };
}

// ---------- the layout hash a rollback must reproduce ----------

const SNAPSHOT_REL = path.join('models', '.snapshots', 'migrations');
function layoutHash(dir) {
    const rows = [];
    const walk = (rel) => {
        const abs = path.join(dir, rel);
        let st;
        try { st = fs.lstatSync(abs); } catch (e) { return; }
        if (st.isSymbolicLink()) return;
        const parts = rel.split(path.sep);
        if (rel === SNAPSHOT_REL || rel.startsWith(SNAPSHOT_REL + path.sep)) return;
        if (parts.includes('.locks') || parts.includes('.wal') || parts.includes('.snapshots')) return;
        const name = parts[parts.length - 1];
        if (name === '.audit.json' || name === '.audit-head.json' || name.startsWith('.audit.json.corrupt-')) return;
        if (st.isFile()) {
            rows.push(crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex')
                + ' ' + rel.split(path.sep).join('/'));
            return;
        }
        if (!st.isDirectory()) return;
        for (const n of fs.readdirSync(abs)) walk(path.join(rel, n));
    };
    for (const root of ['models', 'storage', '.agent_tmp']) walk(root);
    return rows.sort().join('\n');
}

function latestSnapshot(dir) {
    const root = path.join(dir, SNAPSHOT_REL);
    let names = [];
    try { names = fs.readdirSync(root).filter((n) => /^mig-/.test(n)).sort(); } catch (e) { return null; }
    return names.length ? names[names.length - 1] : null;
}

console.log('\n🔐 MIGRATION DRY-RUN, SNAPSHOT AND ROLLBACK PINS (vant#655)\n');

// ---------------------------------------------------------------- D1 ---
// The behavioural core: a bare `vant migrate` on a pending legacy tree moves
// NOTHING. Pre-fix it imported all 9 files, made the stack and wrote the marker.
pin('D1 a bare `vant migrate` on a pending tree changes no byte and names --apply', () => {
    const dir = fixture();
    const before = layoutHash(dir);
    const r = run(dir, []);
    const after = layoutHash(dir);
    if (r.status !== 0) return 'exit ' + r.status + ': ' + r.out.slice(0, 300);
    if (before !== after) return 'the tree mutated on a bare run (pre-fix behaviour)';
    if (!/\[DRY-RUN\]/.test(r.out)) return 'no preview banner: ' + r.out.slice(0, 200);
    if (!/--apply/.test(r.out)) return 'the preview never names --apply: ' + r.out.slice(0, 200);
    if (fs.existsSync(path.join(dir, 'models', 'private', '.layout-version.json'))) return 'the marker was written by a preview';
    if (fs.existsSync(path.join(dir, 'models', 'public', 'vant'))) return 'the brain was nested by a preview';
    return true;
});

// ---------------------------------------------------------------- D2 ---
// The write is real, so D1 is not vacuous: `--apply` imports the tree.
pin('D2 --apply performs the migration (the control that makes D1 meaningful)', () => {
    const dir = fixture();
    const r = run(dir, ['--apply']);
    if (r.status !== 0) return 'exit ' + r.status + ': ' + r.out.slice(0, 400);
    if (!/"imported":9/.test(r.out)) return 'the import did not move 9 files: ' + r.out.slice(0, 400);
    if (!fs.existsSync(path.join(dir, 'models', 'public', 'vant', 'identity.md'))) return 'no nested brain';
    if (!fs.existsSync(path.join(dir, 'models', 'private', '.layout-version.json'))) return 'no v3 marker';
    if (!/Snapshot: mig-/.test(r.out)) return 'the apply did not name its snapshot: ' + r.out.slice(0, 400);
    return true;
});

// ---------------------------------------------------------------- D3 ---
// A failed snapshot blocks the migration: the snapshot root is a FILE, so no
// copy can be written - and the tree must be untouched afterwards.
pin('D3 a snapshot that cannot be taken blocks the apply and moves nothing', () => {
    const dir = fixture();
    fs.mkdirSync(path.join(dir, 'models', '.snapshots'), { recursive: true });
    fs.writeFileSync(path.join(dir, SNAPSHOT_REL), 'not a directory');
    const before = layoutHash(dir);
    const r = run(dir, ['--apply']);
    const after = layoutHash(dir);
    if (r.status !== 1) return 'exit ' + r.status + ' (expected the refusal 1): ' + r.out.slice(0, 400);
    if (before !== after) return 'the tree moved despite the failed snapshot';
    if (!/snapshot/i.test(r.out)) return 'the refusal does not name the snapshot: ' + r.out.slice(0, 400);
    if (fs.existsSync(path.join(dir, 'models', 'private', '.layout-version.json'))) return 'the marker was written despite the refusal';
    return true;
});

// ---------------------------------------------------------------- D4 ---
// The snapshot is verified, not hoped for: every manifest row's copy hashes to
// its manifest sha256, and the row set is the captured tree at that moment.
pin('D4 the snapshot names every captured file and each copy matches its hash', () => {
    const dir = fixture();
    const before = layoutHash(dir).split('\n').filter(Boolean).length;
    const r = run(dir, ['--apply']);
    if (r.status !== 0) return 'exit ' + r.status + ': ' + r.out.slice(0, 300);
    const id = latestSnapshot(dir);
    if (!id) return 'no snapshot directory';
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, SNAPSHOT_REL, id, 'manifest.json'), 'utf8'));
    if (!Array.isArray(manifest.files) || manifest.files.length !== before) {
        return 'manifest files ' + (manifest.files ? manifest.files.length : 'none') + ' != captured ' + before;
    }
    for (const row of manifest.files) {
        const copy = path.join(dir, SNAPSHOT_REL, id, 'tree', row.rel);
        const sha = crypto.createHash('sha256').update(fs.readFileSync(copy)).digest('hex');
        if (sha !== row.sha256) return 'copy mismatch at ' + row.rel;
    }
    const list = run(dir, ['--snapshots']);
    if (list.status !== 0 || !list.out.includes(id)) return '--snapshots did not list ' + id;
    return true;
});

// ---------------------------------------------------------------- D5 ---
// The acceptance: rollback restores byte-identically.
pin('D5 --rollback restores the captured tree byte for byte and records the reversal', () => {
    const dir = fixture();
    const before = layoutHash(dir);
    const applied = run(dir, ['--apply']);
    if (applied.status !== 0) return 'apply failed: ' + applied.out.slice(0, 300);
    if (layoutHash(dir) === before) return 'the apply changed nothing, so rollback cannot be measured';
    const r = run(dir, ['--rollback']);
    if (r.status !== 0) return 'rollback exit ' + r.status + ': ' + r.out.slice(0, 400);
    const after = layoutHash(dir);
    if (after !== before) {
        const b = new Set(before.split('\n'));
        const a = new Set(after.split('\n'));
        const missing = [...b].filter((x) => !a.has(x)).slice(0, 4);
        const extra = [...a].filter((x) => !b.has(x)).slice(0, 4);
        return 'not byte-identical; missing=' + JSON.stringify(missing) + ' extra=' + JSON.stringify(extra);
    }
    if (!/verified byte for byte/.test(r.out)) return 'the rollback did not claim a verified restore: ' + r.out.slice(0, 300);
    const id = latestSnapshot(dir);
    const receipt = JSON.parse(fs.readFileSync(path.join(dir, SNAPSHOT_REL, id, 'ROLLBACK.json'), 'utf8'));
    if (receipt.verified !== true || receipt.id !== id) return 'the receipt does not verify the reversal';
    if (fs.existsSync(path.join(dir, 'models', 'public', 'vant'))) return 'the nested brain dir survived the rollback';
    const status = run(dir, ['--status']);
    if (!/legacy\.multibrain-import/.test(status.out)) return 'the tree does not read as pending again: ' + status.out.slice(0, 300);
    // The snapshot is evidence and must survive the rollback that used it.
    if (!fs.existsSync(path.join(dir, SNAPSHOT_REL, id, 'manifest.json'))) return 'the snapshot was deleted by its own rollback';
    return true;
});

// ---------------------------------------------------------------- D6 ---
// A snapshot whose bytes drifted must refuse, and refuse BEFORE the live tree.
pin('D6 a corrupted snapshot refuses the rollback and leaves the live tree alone', () => {
    const dir = fixture();
    if (run(dir, ['--apply']).status !== 0) return 'apply failed';
    const id = latestSnapshot(dir);
    const copy = path.join(dir, SNAPSHOT_REL, id, 'tree', 'models', 'public', 'identity.md');
    fs.writeFileSync(copy, 'tampered snapshot byte');
    const live = layoutHash(dir);
    const r = run(dir, ['--rollback']);
    if (r.status !== 1) return 'exit ' + r.status + ' (expected 1): ' + r.out.slice(0, 300);
    if (!/E_MIGRATION_SNAPSHOT_CORRUPT/.test(r.out)) return 'the refusal does not name the corrupt snapshot: ' + r.out.slice(0, 300);
    if (layoutHash(dir) !== live) return 'the live tree was touched by a refused rollback';
    return true;
});

// ---------------------------------------------------------------- D7 ---
// No snapshot is a named refusal, not a silent no-op.
pin('D7 --rollback with no snapshot refuses by name and changes nothing', () => {
    const dir = fixture();
    const before = layoutHash(dir);
    const r = run(dir, ['--rollback']);
    if (r.status !== 1) return 'exit ' + r.status + ' (expected 1)';
    if (!/E_MIGRATION_NO_SNAPSHOT/.test(r.out)) return 'no typed refusal: ' + r.out.slice(0, 300);
    if (layoutHash(dir) !== before) return 'the tree changed';
    return true;
});

// ---------------------------------------------------------------- D8 ---
// The flag surface stays closed and unambiguous.
pin('D8 write/read flag combinations are usage 2 and write nothing', () => {
    const dir = fixture();
    const before = layoutHash(dir);
    const cases = [
        ['--apply', '--dry-run'],
        ['--rollback', '--apply'],
        ['--force'],
        ['--status', '--apply'],
        ['--snapshots', '--rollback']
    ];
    for (const argv of cases) {
        const r = run(dir, argv);
        if (r.status !== 2) return argv.join(' ') + ' exited ' + r.status + ' (expected 2): ' + r.out.slice(0, 200);
    }
    if (layoutHash(dir) !== before) return 'a usage refusal wrote to the tree';
    return true;
});

// ---------------------------------------------------------------- D9 ---
// The library gate: migrate() without apply is a plan. Pre-fix it imported.
pin('D9 the library applies only with { apply: true } (migrate() is a plan)', () => {
    const dir = fixture();
    const probe = path.join(dir, 'probe.js');
    fs.writeFileSync(probe, [
        "const m = require('./lib/migrations');",
        "(async () => {",
        "  const a = await m.migrate();",
        "  const b = await m.migrate({ apply: true });",
        "  console.log('##' + JSON.stringify({ a: { dryRun: a.dryRun, preview: a.preview, applied: a.applied.length, snapshot: !!a.snapshot },",
        "    b: { dryRun: b.dryRun, preview: b.preview, applied: b.applied.length, snapshot: b.snapshot && b.snapshot.id } }));",
        "})().catch((e) => { console.log('##' + JSON.stringify({ err: e.message, code: e.code })); });"
    ].join('\n'));
    const r = spawnSync(process.execPath, [probe], { cwd: dir, encoding: 'utf8', timeout: 120000, env: childEnv() });
    const line = String(r.stdout || '').split('\n').filter((l) => l.startsWith('##')).pop();
    let j = null;
    try { j = JSON.parse(line.slice(2)); } catch (e) { return 'probe printed no verdict: ' + r.stdout + r.stderr; }
    if (!j.a || j.a.err) return 'the plan call threw: ' + JSON.stringify(j);
    if (j.a.dryRun !== true || j.a.preview !== true) return 'migrate() was not a preview: ' + JSON.stringify(j.a);
    if (j.a.snapshot) return 'a preview took a snapshot (a write)';
    if (!(j.a.applied >= 1)) return 'the preview planned nothing: ' + JSON.stringify(j.a);
    if (!j.b || j.b.dryRun !== false || !j.b.snapshot) return 'the apply did not return its snapshot: ' + JSON.stringify(j.b);
    return true;
});

// ---------------------------------------------------------------- D10 ---
// CONTROL: the apply gate did not weaken the corrupt-marker refusal, and
// --force still preserves the bytes - but only on top of a snapshot.
pin('D10 a corrupt marker still refuses an apply, and --force --apply keeps the evidence', () => {
    const dir = fixture();
    fs.writeFileSync(path.join(dir, 'models', 'private', '.layout-version.json'), '{ not json');
    const before = layoutHash(dir);
    const refused = run(dir, ['--apply']);
    if (refused.status !== 1) return 'the corrupt marker did not refuse: exit ' + refused.status;
    if (!/E_LAYOUT_MARKER_CORRUPT/.test(refused.out)) return 'no typed refusal: ' + refused.out.slice(0, 300);
    if (layoutHash(dir) !== before) return 'the refusal wrote to the tree';
    const forced = run(dir, ['--apply', '--force']);
    if (forced.status !== 0) return '--force --apply exited ' + forced.status + ': ' + forced.out.slice(0, 400);
    const evidence = fs.readdirSync(path.join(dir, 'models', 'private')).filter((n) => n.startsWith('.layout-version.json.corrupt-'));
    if (evidence.length !== 1) return 'no preserved marker evidence';
    const id = latestSnapshot(dir);
    if (!id) return 'a forced apply took no snapshot';
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, SNAPSHOT_REL, id, 'manifest.json'), 'utf8'));
    const hadCorrupt = manifest.files.some((f) => f.rel.endsWith('.layout-version.json'));
    if (!hadCorrupt) return 'the corrupt marker was not in the snapshot (it was overwritten first?)';
    return true;
});

console.log(`\n=== migration dry-run / snapshot / rollback: ${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
