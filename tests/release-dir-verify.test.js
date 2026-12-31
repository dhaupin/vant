#!/usr/bin/env node
/**
 * release-dir-verify - the offline release-directory gate (vant#612)
 *
 * THE GAP, measured before this file: the release ladder in
 * `.github/workflows/release.yml` proves the tag and the registry, and
 * `scripts/verify-release.cjs` grades the SERVED tarball. Nothing graded the
 * FILES a release publishes as a set. A cut could ship with no SBOM, or with a
 * provenance statement whose subject named different bytes than the tarball,
 * and the only reader who would notice is the consumer verifying by hand.
 *
 * THE RULE: grade the directory an operator or a job hands over. Required:
 * the tarball, a CycloneDX SBOM, SHA256SUMS, an in-toto provenance statement
 * and the notes. Every sums row is recomputed, the tarball and the SBOM must
 * be listed, the filename and the SBOM must agree on the version, the
 * provenance subject must name the tarball AND carry its sha256, and the notes
 * must name the version. A signature is optional (release signing is
 * vant#539) but, when present, must be listed in SHA256SUMS.
 *
 * DISCRIMINATION. Before the script existed, every pin failed with "no such
 * file" - that is a missing capability, not a behavioural refusal. The pairs
 * that discriminate are inside the fixtures: R3/R4/R5/R9/R10/R11/R12 remove or
 * corrupt exactly ONE artefact from the same clean directory R1 passes, and
 * each fails on its own code only. R1 and R8 are the controls.
 *
 * Run: node tests/release-dir-verify.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const hashlib = require('../lib/hash');
const { spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'release-dir-verify.js');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 800) : '')); }
}

function write(dir, name, body) {
    fs.writeFileSync(path.join(dir, name), body);
}

/**
 * One release directory. `over` changes one thing per call, so every pin
 * below starts from the same clean shape.
 */
function fixture(over = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-'));
    const version = over.version || '0.8.6';
    const tarball = over.tarball || 'vant-os-' + version + '.tgz';
    const tarballBody = over.tarballBody || 'tarball-bytes-not-a-real-archive';
    const sbom = over.sbom || 'vant-os.cdx.json';
    const prov = over.prov || 'provenance.json';
    const digest = hashlib.sha256(tarballBody);

    write(dir, tarball, tarballBody);
    write(dir, sbom, JSON.stringify({
        bomFormat: 'CycloneDX',
        specVersion: '1.5',
        metadata: { component: { name: 'vant-os', version: over.sbomVersion || version } },
    }, null, 2));
    write(dir, 'notes.md', '# vant-os ' + (over.notesVersion || version) + '\n\n- one change\n');

    const subject = [{
        name: over.subjectName || tarball,
        digest: { sha256: over.subjectDigest || digest },
    }];
    if (prov.endsWith('.jsonl')) {
        write(dir, prov, JSON.stringify({ _type: 'https://in-toto.io/Statement/v1', subject, predicateType: 'https://slsa.dev/provenance/v1' }) + '\n');
    } else {
        write(dir, prov, JSON.stringify({ _type: 'https://in-toto.io/Statement/v1', subject, predicateType: 'https://slsa.dev/provenance/v1' }, null, 2));
    }

    if (over.remove) for (const name of [].concat(over.remove)) {
        try { fs.unlinkSync(path.join(dir, name)); } catch (e) { void e; }
    }
    if (over.extra) for (const [name, body] of Object.entries(over.extra)) write(dir, name, body);

    // SHA256SUMS last, over what is actually on disk (minus a file the caller
    // wants UNLISTED, and plus a row the caller wants to point at a ghost).
    const listed = [];
    for (const name of fs.readdirSync(dir).sort()) {
        if (name === 'SHA256SUMS' || name === over.unlisted) continue;
        listed.push(hashlib.sha256(fs.readFileSync(path.join(dir, name))) + '  ' + name);
    }
    for (const ghost of over.ghostRows || []) listed.push('0'.repeat(64) + '  ' + ghost);
    if (!over.noSums) write(dir, 'SHA256SUMS', listed.join('\n') + '\n');

    if (over.after) over.after(dir);
    return dir;
}

const dirs = [];
function made(over) {
    const d = fixture(over);
    dirs.push(d);
    return d;
}

async function run(args) {
    try {
        const r = await spawnCollect(process.execPath, [SCRIPT].concat(args), {
            cwd: ROOT, timeoutMs: 20000, label: 'release-dir-verify',
        });
        return { code: 0, out: r.stdout + r.stderr };
    } catch (e) {
        return { code: e.code === undefined ? -1 : e.code, out: String(e.stdout || '') + String(e.stderr || '') + String(e.message || '') };
    }
}

async function main() {
    console.log('\n\ud83d\udce6 RELEASE VERIFY (#612)\n');

    // ------------------------------------------------------------- R1 clean ---
    {
        const r = await run([made({})]);
        ok('R1 a complete release directory verifies (exit 0)', r.code === 0 && /verified, 0 findings/.test(r.out), r.out);
    }

    // --------------------------------------------------- R2 one byte changes ---
    {
        const d = made({ after: (dir) => {
            const p = path.join(dir, 'vant-os-0.8.6.tgz');
            const body = fs.readFileSync(p);
            body[0] = body[0] ^ 0xff;
            fs.writeFileSync(p, body);
        } });
        const r = await run([d]);
        ok('R2 a tampered tarball fails on its digest AND on the attestation binding',
            r.code === 1 && /F_SUMS_MISMATCH/.test(r.out) && /F_SUBJECT_DIGEST/.test(r.out), r.out);
    }

    // -------------------------------------------------- R3 the SBOM is gone ---
    {
        const r = await run([made({ remove: 'vant-os.cdx.json' })]);
        ok('R3 a release with no SBOM fails by name', r.code === 1 && /F_SBOM_MISSING/.test(r.out), r.out);
    }

    // ---------------------------------------------- R4 the provenance is gone ---
    {
        const r = await run([made({ remove: 'provenance.json' })]);
        ok('R4 a release with no provenance fails by name (the acceptance pin)',
            r.code === 1 && /F_PROVENANCE_MISSING/.test(r.out), r.out);
    }

    // ------------------------------------------- R5 the SBOM disagrees on version ---
    {
        const r = await run([made({ sbomVersion: '0.8.5' })]);
        ok('R5 an SBOM that says another version fails and names both',
            r.code === 1 && /F_VERSION_MISMATCH/.test(r.out) && /0\.8\.5/.test(r.out) && /0\.8\.6/.test(r.out), r.out);
    }

    // ---------------------------------------------------------- R6 empty dir ---
    {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-empty-'));
        dirs.push(d);
        const r = await run([d]);
        ok('R6 an empty directory is exit 2, never a pass', r.code === 2 && /E_NOTHING/.test(r.out), r.out);
    }

    // ------------------------------------------------------- R7 missing dir ---
    {
        const r = await run([path.join(os.tmpdir(), 'rv-does-not-exist-' + Date.now())]);
        ok('R7 a missing directory is exit 2 and names the path', r.code === 2 && /E_DIR/.test(r.out), r.out);
    }

    // ------------------------------------------------------------ R8 --json ---
    {
        const r = await run([made({}), '--json']);
        let j = null;
        try { j = JSON.parse(r.out); } catch (e) { void e; }
        ok('R8 --json answers {ok, findings, facts} and the same exit',
            r.code === 0 && j && j.ok === true && Array.isArray(j.findings) && j.findings.length === 0
            && j.facts && j.facts.provenance === 'present' && j.facts.signature === 'absent', r.out);
    }

    // ------------------------------------------------- R9 a signature file ---
    {
        const d = made({ extra: { 'vant-os-0.8.6.tgz.sig': 'not-a-real-signature' }, unlisted: 'vant-os-0.8.6.tgz.sig' });
        const r = await run([d]);
        ok('R9a a signature that SHA256SUMS does not list fails',
            r.code === 1 && /F_SIGNATURE_UNLISTED/.test(r.out), r.out);

        const listed = await run([made({ extra: { 'vant-os-0.8.6.tgz.sig': 'not-a-real-signature' } }), '--json']);
        let j = null;
        try { j = JSON.parse(listed.out); } catch (e) { void e; }
        ok('R9b a listed signature passes and the result says it is present, not verified',
            listed.code === 0 && j && j.facts.signature === 'present', listed.out);
    }

    // -------------------------------------- R10 sums names a file that is not there ---
    {
        const r = await run([made({ ghostRows: ['vant-os-0.8.6.tar.gz'] })]);
        ok('R10 a sums row for a missing file fails and names it',
            r.code === 1 && /F_SUMS_MISSING_FILE/.test(r.out) && /vant-os-0\.8\.6\.tar\.gz/.test(r.out), r.out);
    }

    // ------------------------------------------- R11 notes do not name the version ---
    {
        const r = await run([made({ notesVersion: '0.8.5' })]);
        ok('R11 notes that never name the version fail',
            r.code === 1 && /F_NOTES_VERSION/.test(r.out), r.out);
    }

    // ------------------------------------- R12 the subject names another artefact ---
    {
        const r = await run([made({ subjectName: 'some-other-package.tgz' })]);
        ok('R12 an attestation about another artefact fails by name',
            r.code === 1 && /F_SUBJECT_NAME/.test(r.out), r.out);
    }

    // -------------------------------------------- R13 --version pinned by the caller ---
    {
        const r = await run([made({}), '--version', '0.8.5']);
        ok('R13 --version disagrees with the directory and fails',
            r.code === 1 && /F_VERSION_MISMATCH/.test(r.out) && /0\.8\.5/.test(r.out), r.out);
    }

    // --------------------------------------------- R14 the JSONL statement form ---
    {
        const r = await run([made({ prov: 'vant-os.intoto.jsonl' })]);
        ok('R14 a JSONL in-toto bundle is read the same way', r.code === 0, r.out);
    }

    // ------------------------------------------------ R15 the tarball is unlisted ---
    {
        const r = await run([made({ unlisted: 'vant-os-0.8.6.tgz' })]);
        ok('R15 a sums file that does not list the tarball fails',
            r.code === 1 && /F_TARBALL_NOT_LISTED/.test(r.out), r.out);
    }

    // ---------------------------------------- R16 release asset names accepted ---
    {
        const r = await run([made({
            sbom: 'vant-os-0.8.6.sbom.json',
            prov: 'vant-os-0.8.6.provenance.json',
            extra: { 'vant-os-0.8.6.tgz.sigstore.json': '{}' }
        }), '--json']);
        let j = null;
        try { j = JSON.parse(r.out); } catch (e) { void e; }
        ok('R16 real release asset names are recognized as SBOM, provenance and signature',
            r.code === 0 && j && j.facts && j.facts.provenance === 'present' && j.facts.signature === 'present', r.out);
    }

    // ------------------------------------------ R17 bad CLI arguments are usage ---
    {
        const noVal = await run([made({}), '--version']);
        ok('R17a --version without a value exits 2',
            noVal.code === 2 && /--version needs a value/.test(noVal.out), noVal.out);
        const extra = await run([made({}), 'extra']);
        ok('R17b a second directory argument exits 2',
            extra.code === 2 && /unexpected argument/.test(extra.out), extra.out);
    }

    for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { void e; } }

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);
    process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => {
    console.error('release-dir-verify pins crashed: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
