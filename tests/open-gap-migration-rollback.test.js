#!/usr/bin/env node
/**
 * Migration rollback: a malformed manifest is CORRUPTION, not "no snapshot".
 *
 * Gap from the PR #831 review: `_readSnapshotManifest()` checked only that
 * `files` was an array and returned null for every invalid shape. `rollback()`
 * then treated a present-but-malformed manifest as a failed attempt and:
 *   - with no id, silently skipped it and rolled back to an OLDER snapshot;
 *   - with an explicit id, answered E_MIGRATION_NO_SNAPSHOT instead of
 *     E_MIGRATION_SNAPSHOT_CORRUPT;
 *   - with a malformed row (e.g. `files: [null]`), threw a raw TypeError.
 *
 * A directory with NO manifest is still an incomplete failed attempt and is
 * skipped by newest-first selection. A manifest that exists but is torn,
 * mismatched, has a bad row, a traversal path, or duplicates is fail-closed:
 * typed E_MIGRATION_SNAPSHOT_CORRUPT before any live byte is touched.
 *
 * Run: node tests/open-gap-migration-rollback.test.js
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SNAPSHOT_REL = path.join('models', '.snapshots', 'migrations');

let passed = 0;
let failed = 0;
function check(name, fn) {
    try {
        const r = fn();
        if (r === true) { passed++; console.log('  \u2713 ' + name); return; }
        failed++; console.log('  \u2717 ' + name + ' :: ' + (typeof r === 'string' ? r : 'assertion failed'));
    } catch (e) {
        failed++; console.log('  \u2717 ' + name + ' :: ' + (e && e.stack ? e.message : e));
    }
}

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-malmanifest-base-'));
fs.cpSync(path.join(ROOT, 'lib'), path.join(BASE, 'lib'), { recursive: true });
fs.mkdirSync(path.join(BASE, 'bin'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'bin', 'migrate.js'), path.join(BASE, 'bin', 'migrate.js'));
fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(BASE, 'package.json'));

const FIXTURES = [];
function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-malmanifest-'));
    fs.cpSync(BASE, dir, { recursive: true });
    const w = (rel, body) => {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, body);
    };
    w('models/public/identity.md', '# identity\n\nname: legacy\n');
    w('models/public/lessons.md', '# lessons\n');
    w('models/public/goals.md', '# goals\n');
    w('models/private/identity.md', '# private identity\n');
    w('models/private/journal.md', '# private journal\n');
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

function run(dir, argv = []) {
    const r = spawnSync(process.execPath, [path.join(dir, 'bin', 'migrate.js'), ...argv], {
        cwd: dir, encoding: 'utf8', timeout: 120000, env: childEnv()
    });
    return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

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
    let names = [];
    try { names = fs.readdirSync(path.join(dir, SNAPSHOT_REL)).filter((n) => /^mig-/.test(n)).sort(); } catch (e) { return null; }
    return names.length ? names[names.length - 1] : null;
}

function manifestPath(dir, id) {
    return path.join(dir, SNAPSHOT_REL, id, 'manifest.json');
}

function appliedFixture() {
    const dir = fixture();
    const before = layoutHash(dir);
    const r = run(dir, ['--apply']);
    if (r.status !== 0) throw new Error('fixture apply failed: ' + r.out.slice(0, 400));
    const id = latestSnapshot(dir);
    if (!id) throw new Error('fixture apply took no snapshot');
    const live = layoutHash(dir);
    if (live === before) throw new Error('fixture apply changed nothing');
    return { dir, id, before, live };
}

function expectCorruptUnchanged(dir, live, argv, id) {
    const r = run(dir, argv);
    if (r.status !== 1) return 'exit ' + r.status + ' (expected 1): ' + r.out.slice(0, 300);
    if (!/E_MIGRATION_SNAPSHOT_CORRUPT/.test(r.out)) return 'did not name corrupt snapshot: ' + r.out.slice(0, 300);
    if (/E_MIGRATION_NO_SNAPSHOT/.test(r.out)) return 'misclassified as no snapshot: ' + r.out.slice(0, 300);
    if (layoutHash(dir) !== live) return 'refused rollback touched the live tree';
    if (id && fs.existsSync(path.join(dir, SNAPSHOT_REL, id, 'ROLLBACK.json'))) return 'refusal wrote a ROLLBACK receipt';
    return true;
}

console.log('\n\ud83e\uddf1 MIGRATION ROLLBACK: MALFORMED MANIFEST PINS\n');

check('M1 explicit malformed-JSON manifest refuses typed corrupt and leaves the live tree untouched', () => {
    const { dir, id, live } = appliedFixture();
    fs.writeFileSync(manifestPath(dir, id), '{ torn json');
    return expectCorruptUnchanged(dir, live, ['--rollback', id], id);
});

check('M2 no-id rollback refuses a corrupt newest manifest instead of falling back to an older snapshot', () => {
    const { dir, live } = appliedFixture();
    const newer = 'mig-2999-12-31T23-59-59-999Z';
    fs.mkdirSync(path.join(dir, SNAPSHOT_REL, newer), { recursive: true });
    fs.writeFileSync(manifestPath(dir, newer), '{"version":"1.0","id":"' + newer + '","files":');
    return expectCorruptUnchanged(dir, live, ['--rollback'], newer);
});

check('M3 malformed manifest rows fail typed (not raw TypeError) before restoring anything', () => {
    const { dir, id, before, live } = appliedFixture();
    const original = fs.readFileSync(manifestPath(dir, id), 'utf8');
    const base = JSON.parse(original);
    const variants = [
        ['files: [null]', { ...base, files: [null] }],
        ['files: [42]', { ...base, files: [42] }],
        ['traversal path', { ...base, files: [{ rel: '../outside', sha256: '0'.repeat(64) }] }],
        ['missing sha256', { ...base, files: [{ rel: 'models/public/identity.md' }] }],
        ['short sha256', { ...base, files: [{ rel: 'models/public/identity.md', sha256: 'abc' }] }],
        ['non-array files', { ...base, files: {} }],
        ['missing files', { version: '1.0', id }],
        ['wrong id', { ...base, id: 'mig-1999-01-01T00-00-00-000Z' }],
        ['missing version', { id, files: base.files }],
        ['duplicate row', { ...base, files: [base.files[0], { ...base.files[0] }] }]
    ];
    for (const [label, manifest] of variants) {
        fs.writeFileSync(manifestPath(dir, id), JSON.stringify(manifest));
        const r = expectCorruptUnchanged(dir, live, ['--rollback', id], id);
        if (r !== true) return label + ': ' + r;
    }
    // Control: restoring the original valid manifest still rolls back byte-identically.
    fs.writeFileSync(manifestPath(dir, id), original);
    const ok = run(dir, ['--rollback', id]);
    if (ok.status !== 0) return 'valid manifest did not roll back: ' + ok.out.slice(0, 300);
    if (layoutHash(dir) !== before) return 'valid rollback did not restore the pre-apply tree';
    return true;
});

check('M4 valid rollback round-trip control', () => {
    const { dir, id, before } = appliedFixture();
    const r = run(dir, ['--rollback', id]);
    if (r.status !== 0) return 'exit ' + r.status + ': ' + r.out.slice(0, 300);
    if (layoutHash(dir) !== before) return 'live tree differs from pre-apply snapshot';
    if (!fs.existsSync(manifestPath(dir, id))) return 'snapshot manifest was deleted by rollback';
    return true;
});

check('M5 a manifest-less failed attempt is still skipped by newest-first rollback', () => {
    const { dir, before, live } = appliedFixture();
    const incomplete = 'mig-2999-12-31T23-59-59-998Z';
    fs.mkdirSync(path.join(dir, SNAPSHOT_REL, incomplete, 'tree'), { recursive: true });
    if (layoutHash(dir) !== live) return 'fixture live hash moved early';
    const r = run(dir, ['--rollback']);
    if (r.status !== 0) return 'incomplete attempt blocked valid rollback: ' + r.out.slice(0, 300);
    if (layoutHash(dir) !== before) return 'rollback did not restore the valid pre-apply tree';
    return true;
});

check('M6 explicit id with no manifest stays E_MIGRATION_NO_SNAPSHOT and touches nothing', () => {
    const { dir, live } = appliedFixture();
    const missing = 'mig-2999-12-31T23-59-59-997Z';
    fs.mkdirSync(path.join(dir, SNAPSHOT_REL, missing), { recursive: true });
    const r = run(dir, ['--rollback', missing]);
    if (r.status !== 1) return 'exit ' + r.status + ': ' + r.out.slice(0, 300);
    if (!/E_MIGRATION_NO_SNAPSHOT/.test(r.out)) return 'did not name missing snapshot: ' + r.out.slice(0, 300);
    if (layoutHash(dir) !== live) return 'refusal touched the live tree';
    return true;
});

console.log(`\n=== open-gap migration rollback: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
