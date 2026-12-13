#!/usr/bin/env node
/**
 * evidence-bundle pins (vant#568) — a manifest of evidence bytes, anchored in
 * the audit chain.
 *
 * Run from the repo root:
 *   node tests/evidence-bundle.test.js
 *
 * Measured before this landed: 0 of the artefacts this tree calls evidence
 * carried a record of their bytes, and no evidence artefact had a row in the
 * audit chain. `lib/audit.js` had one thing named evidence —
 * `_preserveCorruptLedger`, a best-effort copy of a corrupt ledger file — which
 * is a salvage, not a bundle and not a pin.
 *
 * E1  a build over two files writes two sorted sha256sum rows and a 64-hex
 *     digest, exit 0 (CONTROL)
 * E2  verify on the untouched bytes passes, exit 0 (CONTROL)
 * E3  one appended byte fails, and the finding names the file
 * E4  a deleted artefact fails, and the finding names it
 * E5  the same path named twice refuses (two hashes, one file)
 * E6  a header digest that disagrees with its own rows fails
 * E7  an edited manifest.sha256 fails (the two files must agree)
 * E8  an empty set refuses with exit 2 (a pin over nothing pins nothing)
 * E9  build --anchor writes an evidence:bundle row, and verify --anchor passes
 * E10 verify --anchor fails when the chain holds another digest for that name
 * E11 `../outside` and an absolute path are refused before any read
 * E12 a `..` row injected into the manifest by hand is refused (the manifest
 *     is untrusted input)
 * E13 the bundle directory ALONE verifies on a clean machine with an empty
 *     tree: the built-in copies are the evidence (#568 line 2)
 * E14 a bundle built before copies existed still verifies from its tree
 *     (backward compatibility)
 * E15 verify --strict on an integrity refusal opens a dated nonconformity row
 *     with the typed code (#569 line 1)
 * E16 an open nonconformity is snapshotted into the bundle and fails --strict
 *     (#569 line 3)
 *
 * E3-E7, E10-E12 are the discriminating half: each damages one input the tool
 * claims to check. E9 is the chain half. If E3-E12 pass on a tree where the
 * script does not exist, they are grading the harness, not the tool.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'evidence-bundle.js');
const nc = require(path.join(ROOT, 'scripts', 'nonconformity.js'));

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'r568evidence' + Date.now().toString(36)
);
process.env.VANT_BRAIN = SCRATCH_BRAIN;
process.env.VANT_GATE_QUIET = '1';

const { runBin } = require('./_child');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r568-evidence-'));
process.env.VANT_TMP_ROOT = path.join(TMP, 'tmp-space');

let passed = 0;
let failed = 0;
function check(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then(() => { passed += 1; console.log('  PASS ' + name); })
        .catch((e) => { failed += 1; console.log('  FAIL ' + name + ': ' + (e && e.message ? e.message : e)); });
}
function expect(cond, message) {
    if (!cond) throw new Error(message);
}

/** A throwaway tree with `files` written under it. */
function fixture(name, files) {
    const tree = path.join(TMP, name);
    fs.mkdirSync(tree, { recursive: true });
    for (const [rel, body] of Object.entries(files)) {
        const full = path.join(tree, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, body);
    }
    return tree;
}

function run(args, env) {
    // runBin resolves only on exit 0, so a resolved call IS a zero exit; a
    // rejection carries .code (or 1 when the child died without one).
    return runBin(SCRIPT, args, { env: { VANT_BRAIN: SCRATCH_BRAIN, ...env } })
        .then((stdout) => ({ code: 0, stdout: stdout || '', stderr: '', message: '' }))
        .catch((e) => ({
            code: e.code === undefined || e.code === null ? 1 : e.code,
            stdout: e.stdout || '',
            stderr: e.stderr || '',
            message: e.message
        }));
}

function json(result) {
    const line = String(result.stdout || '').trim().split('\n').pop();
    try {
        return JSON.parse(line);
    } catch (e) {
        throw new Error('expected a JSON line, got: ' + JSON.stringify(String(result.stdout).slice(0, 200)) + ' / ' + String(result.stderr).slice(0, 200));
    }
}

async function main() {
    console.log('evidence-bundle (vant#568)');

    const tree = fixture('tree', {
        'labs/b.md': 'second artefact\n',
        'labs/a.md': 'first artefact\n',
        'labs/nested/c.json': '{"c":3}\n'
    });
    const bundle = path.join(TMP, 'bundle');

    await check('E1 build writes sorted rows and a 64-hex digest', async () => {
        const r = await run(['build', bundle, '--name', 'pins', '--tree', tree, 'labs', '--json']);
        expect(r.code === 0, 'build exited ' + r.code + ': ' + r.stderr);
        const body = json(r);
        expect(body.files === 3, 'expected 3 files, got ' + body.files);
        expect(/^[0-9a-f]{64}$/.test(body.manifestSha256), 'digest is not 64 hex: ' + body.manifestSha256);
        const text = fs.readFileSync(path.join(bundle, 'manifest.sha256'), 'utf8').trim().split('\n');
        expect(text.length === 3, 'expected 3 manifest rows, got ' + text.length);
        const paths = text.map((l) => l.slice(66));
        expect(paths.join(',') === 'labs/a.md,labs/b.md,labs/nested/c.json', 'rows are not sorted: ' + paths.join(','));
        for (const line of text) expect(/^[0-9a-f]{64} {2}labs\//.test(line), 'row shape is not sha256sum: ' + line);
    });

    await check('E2 verify on the untouched bytes passes', async () => {
        const r = await run(['verify', bundle, '--json']);
        expect(r.code === 0, 'verify exited ' + r.code + ': ' + r.stderr);
        const body = json(r);
        expect(body.ok === true && body.findings.length === 0, 'findings: ' + JSON.stringify(body.findings));
        expect(body.files === 3, 'expected 3 files, got ' + body.files);
    });

    await check('E3 one appended byte in the bundled copy fails and names the file', async () => {
        const copy = path.join(bundle, 'artefacts', 'labs/a.md');
        fs.appendFileSync(copy, 'x');
        const r = await run(['verify', bundle, '--json']);
        expect(r.code === 1, 'expected exit 1, got ' + r.code);
        const body = json(r);
        expect(body.ok === false, 'ok stayed true');
        expect(body.findings.some((f) => f.includes('labs/a.md') && f.includes('changed')), 'no changed finding for labs/a.md: ' + JSON.stringify(body.findings));
        fs.writeFileSync(copy, 'first artefact\n');
    });

    await check('E4 a deleted bundled copy fails and names it', async () => {
        const copy = path.join(bundle, 'artefacts', 'labs/nested/c.json');
        const body0 = fs.readFileSync(copy);
        fs.unlinkSync(copy);
        const r = await run(['verify', bundle, '--json']);
        fs.writeFileSync(copy, body0);
        expect(r.code === 1, 'expected exit 1, got ' + r.code);
        const body = json(r);
        expect(body.findings.some((f) => f.includes('labs/nested/c.json') && f.includes('missing')), 'no missing finding: ' + JSON.stringify(body.findings));
    });

    await check('E5 the same path twice refuses', async () => {
        const r = await run(['build', path.join(TMP, 'dup'), '--name', 'pins', '--tree', tree, 'labs/a.md', 'labs/a.md']);
        expect(r.code === 1, 'expected exit 1, got ' + r.code);
        expect(/two hashes, one file/.test(r.stderr), 'refusal did not name the reason: ' + r.stderr);
    });

    await check('E6 a header digest that disagrees with its rows fails', async () => {
        const copy = path.join(TMP, 'bundle-e6');
        fs.cpSync(bundle, copy, { recursive: true });
        const metaPath = path.join(copy, 'manifest.json');
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        meta.manifestSha256 = 'f'.repeat(64);
        fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
        const r = await run(['verify', copy, '--json']);
        expect(r.code === 1, 'expected exit 1, got ' + r.code);
        const body = json(r);
        expect(body.findings.some((f) => f.includes('does not match its own rows')), 'no digest finding: ' + JSON.stringify(body.findings));
    });

    await check('E7 an edited manifest.sha256 fails', async () => {
        const copy = path.join(TMP, 'bundle-e7');
        fs.cpSync(bundle, copy, { recursive: true });
        const textPath = path.join(copy, 'manifest.sha256');
        fs.appendFileSync(textPath, 'f'.repeat(64) + '  labs/extra.md\n');
        const r = await run(['verify', copy, '--json']);
        expect(r.code === 1, 'expected exit 1, got ' + r.code);
        const body = json(r);
        expect(body.findings.some((f) => f.includes('manifest.sha256')), 'no manifest-text finding: ' + JSON.stringify(body.findings));
    });

    await check('E8 an empty set refuses with exit 2', async () => {
        const empty = fixture('empty', {});
        const r = await run(['build', path.join(TMP, 'bundle-e8'), '--name', 'pins', '--tree', empty]);
        expect(r.code === 2, 'expected exit 2, got ' + r.code + ': ' + r.stderr);
    });

    const anchoredBundle = path.join(TMP, 'bundle-anchored');
    await check('E9 build --anchor writes a chain row and verify --anchor passes', async () => {
        const b = await run(['build', anchoredBundle, '--name', 'anchored-pins', '--tree', tree, 'labs', '--anchor', '--json']);
        expect(b.code === 0, 'build --anchor exited ' + b.code + ': ' + b.stderr);
        const built = json(b);
        expect(built.anchored === true, 'build did not report the anchor');

        const v = await run(['verify', anchoredBundle, '--anchor', '--json']);
        expect(v.code === 0, 'verify --anchor exited ' + v.code + ': ' + v.stderr + ' ' + v.stdout);
        const body = json(v);
        expect(body.ok === true, 'findings: ' + JSON.stringify(body.findings));
        expect(body.anchored === built.manifestSha256, 'the chain digest does not match the build digest');
    });

    await check('E10 verify --anchor fails when the chain holds another digest', async () => {
        const moved = path.join(TMP, 'bundle-e10');
        fs.cpSync(anchoredBundle, moved, { recursive: true });
        // Same NAME, different bytes: rebuild unanchored after a change, then
        // ask the chain about it. The chain still holds the first digest.
        fs.appendFileSync(path.join(tree, 'labs/b.md'), 'drift\n');
        const b2 = await run(['build', moved, '--name', 'anchored-pins', '--tree', tree, 'labs']);
        fs.writeFileSync(path.join(tree, 'labs/b.md'), 'second artefact\n');
        expect(b2.code === 0, 'rebuild exited ' + b2.code + ': ' + b2.stderr);

        const v = await run(['verify', moved, '--anchor', '--json']);
        expect(v.code === 1, 'expected exit 1, got ' + v.code);
        const body = json(v);
        expect(body.findings.some((f) => f.includes('the chain anchors')), 'no chain-mismatch finding: ' + JSON.stringify(body.findings));
    });

    await check('E11 an escaping and an absolute path are refused', async () => {
        fs.writeFileSync(path.join(TMP, 'outside.txt'), 'not mine\n');
        const esc = await run(['build', path.join(TMP, 'bundle-e11'), '--name', 'pins', '--tree', tree, '../outside.txt']);
        expect(esc.code === 1, 'escape exited ' + esc.code + ': ' + esc.stderr);
        expect(/escapes the tree/.test(esc.stderr), 'escape refusal did not name the reason: ' + esc.stderr);

        const abs = await run(['build', path.join(TMP, 'bundle-e11b'), '--name', 'pins', '--tree', tree, path.join(tree, 'labs/a.md')]);
        expect(abs.code === 1, 'absolute exited ' + abs.code + ': ' + abs.stderr);
        expect(/is absolute/.test(abs.stderr), 'absolute refusal did not name the reason: ' + abs.stderr);
    });

    await check('E12 a .. row injected into the manifest is refused', async () => {
        const copy = path.join(TMP, 'bundle-e12');
        fs.cpSync(bundle, copy, { recursive: true });
        const metaPath = path.join(copy, 'manifest.json');
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        // Recompute the digest over a hostile row so only the row guard can catch it.
        const rows = meta.rows.concat([{ path: '../../../etc/passwd', bytes: 0, sha256: 'a'.repeat(64) }]);
        const crypto = require('crypto');
        const text = rows.map((r) => r.sha256 + '  ' + r.path).join('\n') + '\n';
        meta.rows = rows;
        meta.files = rows.length;
        meta.manifestSha256 = crypto.createHash('sha256').update(text).digest('hex');
        fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
        fs.writeFileSync(path.join(copy, 'manifest.sha256'), text);

        const r = await run(['verify', copy, '--json']);
        expect(r.code === 1, 'expected exit 1, got ' + r.code);
        const body = json(r);
        expect(body.findings.some((f) => f.includes('escapes the tree')), 'no escape finding: ' + JSON.stringify(body.findings));
    });

    await check('E13 the bundle directory alone verifies with an empty tree', async () => {
        const carried = path.join(TMP, 'bundle-carried');
        fs.cpSync(bundle, carried, { recursive: true });
        const empty = fixture('clean-machine', {});
        const r = await run(['verify', carried, '--tree', empty, '--json']);
        expect(r.code === 0, 'a copied bundle exited ' + r.code + ': ' + r.stderr + ' ' + r.stdout);
        const body = json(r);
        expect(body.ok === true && body.findings.length === 0, 'findings on a carried bundle: ' + JSON.stringify(body.findings));
        expect(body.files === 3, 'expected 3 files, got ' + body.files);
    });

    await check('E14 a bundle with no copies still verifies from its tree', async () => {
        const legacy = path.join(TMP, 'bundle-legacy');
        fs.cpSync(bundle, legacy, { recursive: true });
        fs.rmSync(path.join(legacy, 'artefacts'), { recursive: true, force: true });
        const r = await run(['verify', legacy, '--tree', tree, '--json']);
        expect(r.code === 0, 'a legacy bundle exited ' + r.code + ': ' + r.stderr);
        const body = json(r);
        expect(body.ok === true, 'findings: ' + JSON.stringify(body.findings));
    });

    await check('E15 a strict integrity refusal opens a dated typed nonconformity', async () => {
        const reg = path.join(TMP, 'nc-e15.json');
        const damaged = path.join(TMP, 'bundle-e15');
        fs.cpSync(bundle, damaged, { recursive: true });
        fs.appendFileSync(path.join(damaged, 'artefacts', 'labs/a.md'), 'x');
        const r = await run(['verify', damaged, '--strict', '--nc-store', reg, '--json']);
        expect(r.code === 1, 'expected exit 1, got ' + r.code);
        const rows = nc.loadStore({ store: reg }).records;
        expect(rows.length === 1, 'expected 1 nonconformity row, got ' + rows.length);
        expect(rows[0].code === 'E_EVIDENCE_BUNDLE_STRICT', 'typed code is ' + rows[0].code);
        expect(!Number.isNaN(Date.parse(rows[0].opened)), 'opened is not a timestamp: ' + rows[0].opened);
        expect(/labs\/a.md/.test(rows[0].summary), 'the row does not name the finding: ' + rows[0].summary);
    });

    await check('E16 an open nonconformity is snapshotted and fails --strict', async () => {
        const reg = path.join(TMP, 'nc-e16.json');
        const row = nc.open({ summary: 'a prior gate refused', owner: 'ops', source: 'tests', severity: 'minor' }, { store: reg });
        const carried = path.join(TMP, 'bundle-e16');
        const b = await run(['build', carried, '--name', 'nc-pins', '--tree', tree, 'labs', '--nc-store', reg, '--json']);
        expect(b.code === 0, 'build exited ' + b.code + ': ' + b.stderr);
        const snapshot = JSON.parse(fs.readFileSync(path.join(carried, 'nonconformities.json'), 'utf8'));
        expect(snapshot.open.length === 1 && snapshot.open[0].id === row.id, 'the snapshot does not carry the open row: ' + JSON.stringify(snapshot));
        const v = await run(['verify', carried, '--strict', '--nc-store', reg, '--json']);
        expect(v.code === 1, 'expected exit 1, got ' + v.code);
        const body = json(v);
        expect(body.findings.some((f) => f.includes(row.id)), 'the finding does not name ' + row.id + ': ' + JSON.stringify(body.findings));
        expect(body.nonconformities.open.length === 1, 'the report does not carry the open row');
        expect(nc.loadStore({ store: reg }).records.length === 1, 'an open-row failure must not open a duplicate row');
    });

    console.log('\n  Passed:  ' + passed);
    console.log('  Failed:  ' + failed);
    fs.rmSync(TMP, { recursive: true, force: true });
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
    console.log('  FAIL fatal: ' + (e && e.stack ? e.stack : e));
    fs.rmSync(TMP, { recursive: true, force: true });
    process.exit(1);
});
