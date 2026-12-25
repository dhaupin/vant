#!/usr/bin/env node
/**
 * Artifact digest manifests (vant#676, lane ci-cd)
 *
 * THE GAP, measured on this tree: no job in `.github/workflows/release.yml`
 * or `docker.yml` hands bytes to another job through `actions/upload-artifact`
 * (the only upload in the repo is eyes-spot's screenshot capture). The handoff
 * that DOES exist is the release tarball: the `release` job packs it from the
 * registry and uploads it to the GitHub release, and the `verify` job reads the
 * asset back. Release assets are mutable (`gh release upload --clobber`), so
 * "the asset named vant-os-X.tgz" was never pinned to the bytes the producing
 * job packed. `verify-release.cjs --asset` compares the asset's sha512 to the
 * REGISTRY's integrity - one reference, and only after the fact.
 *
 * THE FIX: `scripts/artifact-digest.js` emits a sha256sum-format manifest in
 * the producing job and verifies it in the consuming job before the trust
 * ladder runs. The manifest rides beside the tarball as its own asset, so a
 * replacement of the tarball alone is caught by the pair.
 *
 * DISCRIMINATION, stated honestly. A1 is the control on an untouched handoff.
 * A2-A4 mutate the directory (a flipped byte, a deleted file, an added file)
 * and the verifier must fail and name the file; A4b is the control that says
 * the added-file rule only applies under --strict. A7-A11 grade the refusals
 * that make a manifest safe to consume at all (empty set, duplicate path, a
 * path that escapes the directory, a malformed line, an --only that names
 * nothing). A13 pins the workflow wiring, because a helper nobody calls is
 * exactly the claim this issue was filed against.
 *
 * Run: node tests/artifact-digest.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'artifact-digest.js');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'release.yml');

const TMP = path.join(os.tmpdir(), 'vant-artifact-digest-' + process.pid + '-' + Date.now());
const ART = path.join(TMP, 'artifacts');
const MAN = path.join(TMP, 'manifest');

let pass = 0;
let fail = 0;

function ok(name, cond, extra) {
    if (cond) { pass += 1; console.log('  \u2713 ' + name); }
    else { fail += 1; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 500) : '')); }
}

function write(rel, body) {
    const file = path.join(ART, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    return file;
}

async function run(argv) {
    try {
        const r = await spawnCollect(process.execPath, [SCRIPT].concat(argv), {
            timeoutMs: 20000,
            label: 'artifact-digest'
        });
        return { code: 0, stdout: r.stdout, stderr: r.stderr };
    } catch (e) {
        return { code: e.code, stdout: e.stdout || '', stderr: e.stderr || '' };
    }
}

async function main() {
    fs.mkdirSync(ART, { recursive: true });
    fs.mkdirSync(MAN, { recursive: true });
    console.log('\n\ud83d\udce6 ARTIFACT DIGESTS (#676)\n');

    write('vant-os-0.8.6.tgz', Buffer.from('tarball bytes\n'));
    write('nested/notes.txt', Buffer.from('a nested file\n'));
    const withSpace = write('name with space.txt', Buffer.from('spaces are legal\n'));
    ok('A0 the fixture has a file with a space', fs.existsSync(withSpace));

    const manifestPath = path.join(MAN, 'artifacts.sha256');
    const first = await run(['manifest', ART, '--out', manifestPath]);
    ok('A1a manifest writes the file', first.code === 0 && fs.existsSync(manifestPath), first.stderr);
    const text = fs.readFileSync(manifestPath, 'utf8');
    ok('A1b the manifest is sorted sha256sum format',
        text.split('\n').filter(Boolean).every((l) => /^[0-9a-f]{64} {2}.+$/.test(l)) &&
        text.split('\n').filter(Boolean).length === 3, text);

    const control = await run(['verify', ART, manifestPath, '--strict']);
    ok('A1 the control: an untouched handoff verifies', control.code === 0, control.stderr);
    ok('A1c the pass line names the file count', /PASS 3 file/.test(control.stdout), control.stdout);

    const again = await run(['manifest', ART]);
    ok('A5 the manifest is stable across two runs (same bytes)', again.stdout === text);

    // ---- mutations -------------------------------------------------------
    const flipping = path.join(ART, 'vant-os-0.8.6.tgz');
    const original = fs.readFileSync(flipping);
    fs.writeFileSync(flipping, Buffer.from('tarball bytez\n'));
    const flipped = await run(['verify', ART, manifestPath]);
    ok('A2 one flipped byte fails and names the file',
        flipped.code === 1 && /vant-os-0\.8\.6\.tgz changed/.test(flipped.stderr), flipped.stderr + flipped.stdout);
    fs.writeFileSync(flipping, original);

    fs.renameSync(path.join(ART, 'nested/notes.txt'), path.join(TMP, 'notes.parked'));
    const missing = await run(['verify', ART, manifestPath]);
    ok('A3 a deleted file fails and names it',
        missing.code === 1 && /nested\/notes\.txt is missing/.test(missing.stderr), missing.stderr);
    fs.renameSync(path.join(TMP, 'notes.parked'), path.join(ART, 'nested/notes.txt'));

    write('extra.bin', Buffer.from('added after the manifest\n'));
    const added = await run(['verify', ART, manifestPath, '--strict']);
    ok('A4 an added file fails under --strict (the mutable-store shape)',
        added.code === 1 && /extra\.bin is in the handoff directory but not in the manifest/.test(added.stderr), added.stderr);
    const lenient = await run(['verify', ART, manifestPath]);
    ok('A4b control: without --strict an unlisted file is not judged', lenient.code === 0, lenient.stderr);

    // The manifest file itself may live inside the directory it describes.
    const insideDir = path.join(ART, 'inside.sha256');
    const insideManifest = await run(['manifest', ART, '--out', insideDir]);
    const insideVerify = await run(['verify', ART, insideDir, '--strict']);
    ok('A6 the manifest sitting inside its own directory is not counted as an extra file',
        insideManifest.code === 0 && insideVerify.code === 0, insideVerify.stderr);
    fs.rmSync(insideDir, { force: true });

    // ---- refusals that make a manifest safe to consume -------------------
    const emptyDir = path.join(TMP, 'empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    const empty = await run(['manifest', emptyDir]);
    ok('A7 an empty directory refuses to produce a manifest (exit 2)', empty.code === 2, empty.stderr);

    const dup = path.join(MAN, 'dup.sha256');
    const line = text.split('\n').find(Boolean);
    fs.writeFileSync(dup, line + '\n' + line + '\n');
    const duplicated = await run(['verify', ART, dup]);
    ok('A8 the same path listed twice is refused',
        duplicated.code === 1 && /listed more than once/.test(duplicated.stderr), duplicated.stderr);

    const escape = path.join(MAN, 'escape.sha256');
    fs.writeFileSync(escape, 'a'.repeat(64) + '  ../../etc/passwd\n');
    const escaped = await run(['verify', ART, escape]);
    ok('A9 a path that escapes the directory is refused, not read',
        escaped.code === 1 && /escapes the handoff directory/.test(escaped.stderr), escaped.stderr);

    const absolute = path.join(MAN, 'absolute.sha256');
    fs.writeFileSync(absolute, 'b'.repeat(64) + '  /etc/passwd\n');
    const abs = await run(['verify', ART, absolute]);
    ok('A9b an absolute path is refused',
        abs.code === 1 && /absolute path/.test(abs.stderr), abs.stderr);

    const malformed = path.join(MAN, 'malformed.sha256');
    fs.writeFileSync(malformed, 'not a digest line\n');
    const bad = await run(['verify', ART, malformed]);
    ok('A10 a line that is not sha256sum format is a named finding',
        bad.code === 1 && /not a sha256sum line/.test(bad.stderr), bad.stderr);

    const onlyMissing = await run(['manifest', ART, '--only', 'nope.bin']);
    ok('A11 --only naming a file that is not there refuses (exit 2)', onlyMissing.code === 2, onlyMissing.stderr);

    const onlyOk = await run(['manifest', ART, '--only', 'vant-os-0.8.6.tgz']);
    ok('A11b --only narrows the manifest to the named file', onlyOk.stdout.trim().split('\n').length === 1, onlyOk.stdout);

    const asJson = await run(['verify', ART, manifestPath, '--json']);
    let parsed = null;
    try { parsed = JSON.parse(asJson.stdout); } catch (e) { parsed = null; }
    ok('A12 --json answers one machine shape', asJson.code === 0 && parsed && parsed.ok === true && parsed.files === 3,
        asJson.stdout);

    // ---- the wiring: a helper nobody calls pins nothing ------------------
    const wf = fs.readFileSync(WORKFLOW, 'utf8');
    const emitIdx = wf.indexOf('artifact-digest.js manifest');
    const verifyIdx = wf.indexOf('artifact-digest.js verify "$ASSET"');
    ok('A13a the release job emits the manifest beside the tarball',
        emitIdx !== -1 && /vant-os-\$BLOCK_VERSION\.tgz\.sha256|\.tgz\.sha256/.test(wf), 'no manifest step in release.yml');
    ok('A13b the verify job checks the asset against it with --strict',
        verifyIdx !== -1 && /--strict/.test(wf.slice(verifyIdx, verifyIdx + 600)), 'no strict verify step in release.yml');
    ok('A13c the manifest is uploaded as a release asset (both files in one upload)',
        /gh release upload[\s\S]{0,200}\.sha256/.test(wf), 'the manifest is never published, so the verifier cannot find it');
    const attachSeg = wf.slice(wf.indexOf('attach the served tarball'), verifyIdx === -1 ? wf.length : verifyIdx);
    ok('A13d the manifest is emitted BEFORE the upload',
        /artifact-digest\.js manifest[\s\S]{0,900}gh release upload/.test(attachSeg), 'the upload does not follow the digest');

    // (vant#676, the upload-artifact half) The provenance files ride
    // actions/upload-artifact, a store neither job owns. A manifest inside
    // that same store pins nothing - a writer who replaces a file can replace
    // the manifest too - so the manifest's digest must leave the job as an
    // output and be compared on the consuming side.
    ok('A14a the publish job exposes the provenance manifest digest as an output',
        /provenanceDigest:\s*\$\{\{\s*steps\.provenance-manifest\.outputs\.sha256\s*\}\}/.test(wf),
        'no provenanceDigest output in release.yml');
    ok('A14b the release job compares the downloaded manifest with that output',
        /needs\.publish\.outputs\.provenanceDigest/.test(wf) && /sha256sum "\$MAN"/.test(wf),
        'the downloaded artifact is never compared to the publish job digest');
    ok('A14c the provenance manifest is emitted before the artifact upload',
        /artifact-digest\.js manifest "\$RUNNER_TEMP\/provenance"[\s\S]{0,900}upload-artifact/.test(wf),
        'the upload does not follow the provenance digest');

    fs.rmSync(TMP, { recursive: true, force: true });

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);
    process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => {
    fs.rmSync(TMP, { recursive: true, force: true });
    console.error(e);
    process.exit(1);
});
