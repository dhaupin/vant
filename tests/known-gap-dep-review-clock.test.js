#!/usr/bin/env node
/**
 * New-dependency review clock and provenance check (T1135-VANT-F82XX).
 *
 * The known-gaps row "Third-party code is trusted by version" named two
 * missing controls for a NEW dependency: provenance checks and a review clock.
 * This suite pins both for the post-baseline lane, while keeping the 17
 * grandfathered baseline rows exempt:
 *
 *   R1  pure: a valid review row passes (reviewBy inside 180 days)
 *   R2  pure: missing reviewedAt/reviewedBy/reviewBy are named
 *   R3  pure: malformed dates and a reviewBy before reviewedAt fail
 *   R4  pure: a review window over MAX_REVIEW_DAYS (180) fails
 *   R5  pure: a review past reviewBy fails against --now; a future reviewedAt fails
 *   P1  pure: gradeProvenance passes attestation + signature + license match
 *   P2  pure: missing attestation / signature / license mismatch / unknown version fail
 *   A1  CLI: --require-new --manifest passes a post-baseline row with a current review
 *   A2  CLI: overdue review fails with --now; missing metadata fails
 *   A3  CLI: live --require-new and the default census pass with 0 new deps
 *   V1  CLI: provenance check passes a fixture registry (attestation + signature + license)
 *   V2  CLI: provenance check fails missing attestation, missing signature, license mismatch
 *   V3  CLI: registry 404 is a tool fault (exit 2), never a clean bill
 *   V4  CLI: zero post-baseline deps exits 0 with NO registry call (dead registry URL)
 *   V5  CLI: --provenance-check refuses a mixed lane (usage, exit 2)
 *
 * Run: node tests/known-gap-dep-review-clock.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'scripts', 'audit-deps.js'), 'utf8');
const depstruct = require(path.join(ROOT, 'scripts', 'audit-deps.js'));

const results = { passed: 0, failed: 0 };
function pin(name, fn) {
    try {
        fn();
        results.passed += 1;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed += 1;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}
async function pinAsync(name, fn) {
    try {
        await fn();
        results.passed += 1;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed += 1;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

const DAY = 86400000;
const NOW = depstruct.parseDay('2026-12-27');
const validRow = {
    lane: 'code', license: 'MIT', why: 'fixture', size: '1 KB', alternatives: 'none',
    reviewedAt: '2026-12-01', reviewedBy: 'reviewer', reviewBy: '2027-03-01',
};

/** A throwaway tree around a copy of the real script with one fixture LEDGER row. */
function tempTree(rowLiteral) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-dep-clock-'));
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    const anchor = 'const LEDGER = {\n';
    assert.ok(SRC.includes(anchor), 'ledger anchor not found in scripts/audit-deps.js');
    const mutated = SRC.replace(anchor, anchor + '    ' + rowLiteral + ',\n');
    fs.writeFileSync(path.join(dir, 'scripts', 'audit-deps.js'), mutated);
    return dir;
}

function candidateManifest(dir) {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name: 'fixture', version: '1.0.0', dependencies: { 'fixture-new-dep': '^1.0.0' },
    }, null, 2) + '\n');
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
        lockfileVersion: 3,
        packages: {
            '': { name: 'fixture', version: '1.0.0' },
            'node_modules/fixture-new-dep': { version: '1.2.3' },
        },
    }, null, 2) + '\n');
}

function runTree(dir, args, env = {}) {
    const out = spawnSync(process.execPath, [path.join(dir, 'scripts', 'audit-deps.js'), ...args], {
        cwd: dir, encoding: 'utf8', timeout: 30000,
        env: { ...process.env, VANT_BRAIN: '', ...env },
    });
    return { status: out.status, text: String(out.stdout || '') + String(out.stderr || '') };
}

function runLive(args, env = {}) {
    const out = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'audit-deps.js'), ...args], {
        cwd: ROOT, encoding: 'utf8', timeout: 30000,
        env: { ...process.env, VANT_BRAIN: '', ...env },
    });
    const raw = String(out.stdout || '');
    let json = null;
    try { json = JSON.parse(raw.slice(raw.indexOf('{'))); } catch (e) { json = null; }
    return { status: out.status, text: String(out.stdout || '') + String(out.stderr || ''), json };
}

function runAsync(dir, args, env = {}) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(dir, 'scripts', 'audit-deps.js'), ...args], {
            cwd: dir, env: { ...process.env, VANT_BRAIN: '', ...env },
        });
        let out = '';
        child.stdout.on('data', (c) => { out += c; });
        child.stderr.on('data', (c) => { out += c; });
        child.on('close', (status) => {
            let json = null;
            try { json = JSON.parse(out.slice(out.indexOf('{'))); } catch (e) { json = null; }
            resolve({ status, text: out, json });
        });
    });
}

function withRegistry(handler) {
    return new Promise((resolve) => {
        const server = http.createServer(handler);
        server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
    });
}

function packument(overrides = {}) {
    return {
        name: 'fixture-new-dep',
        license: 'MIT',
        versions: {
            '1.2.3': {
                license: 'MIT',
                dist: {
                    attestations: { 'https://registry.npmjs.org/-/npm/v1/attestations/fixture-new-dep@1.2.3': { predicateType: 'https://slsa.dev/provenance/v1' } },
                    signatures: [{ keyid: 'SHA256:fixture', sig: 'Zml4dHVyZQ==' }],
                },
            },
        },
        ...overrides,
    };
}

async function main() {
    console.log('\n=== new-dependency review clock and provenance (T1135) ===\n');

    // ---- pure review clock ----
    pin('R1 a valid review row passes', () => {
        const v = depstruct.checkDepReview('fixture-new-dep', validRow, { nowMs: NOW });
        assert.strictEqual(v.ok, true, v.problems.join(' '));
    });

    pin('R2 missing review fields are named', () => {
        const v = depstruct.checkDepReview('fixture-new-dep', { lane: 'code' }, { nowMs: NOW });
        assert.strictEqual(v.ok, false);
        const text = v.problems.join(' ');
        for (const field of depstruct.REVIEW_FIELDS) assert.match(text, new RegExp(field));
    });

    pin('R3 malformed dates and reviewBy before reviewedAt fail', () => {
        const badDate = depstruct.checkDepReview('fixture-new-dep', { ...validRow, reviewedAt: '2026-13-40' }, { nowMs: NOW });
        assert.strictEqual(badDate.ok, false);
        assert.match(badDate.problems.join(' '), /YYYY-MM-DD/);
        const backwards = depstruct.checkDepReview('fixture-new-dep', { ...validRow, reviewBy: '2026-11-30' }, { nowMs: NOW });
        assert.strictEqual(backwards.ok, false);
        assert.match(backwards.problems.join(' '), /must be after reviewedAt/);
        const sameDay = depstruct.checkDepReview('fixture-new-dep', { ...validRow, reviewBy: validRow.reviewedAt }, { nowMs: NOW });
        assert.strictEqual(sameDay.ok, false);
    });

    pin('R4 a review window over 180 days fails, exactly 180 passes', () => {
        const maxDay = new Date(depstruct.parseDay(validRow.reviewedAt) + 180 * DAY).toISOString().slice(0, 10);
        const ok = depstruct.checkDepReview('fixture-new-dep', { ...validRow, reviewBy: maxDay }, { nowMs: NOW });
        assert.strictEqual(ok.ok, true, ok.problems.join(' '));
        const overDay = new Date(depstruct.parseDay(validRow.reviewedAt) + 181 * DAY).toISOString().slice(0, 10);
        const over = depstruct.checkDepReview('fixture-new-dep', { ...validRow, reviewBy: overDay }, { nowMs: NOW });
        assert.strictEqual(over.ok, false);
        assert.match(over.problems.join(' '), /at most 180 days/);
    });

    pin('R5 the clock fails an overdue review and a future-dated review', () => {
        const overdue = depstruct.checkDepReview('fixture-new-dep', validRow, { nowMs: depstruct.parseDay('2027-03-02') });
        assert.strictEqual(overdue.ok, false);
        assert.match(overdue.problems.join(' '), /overdue by 1 day/);
        const lastDay = depstruct.checkDepReview('fixture-new-dep', validRow, { nowMs: depstruct.parseDay('2027-03-01') });
        assert.strictEqual(lastDay.ok, true, lastDay.problems.join(' '));
        const future = depstruct.checkDepReview('fixture-new-dep', validRow, { nowMs: depstruct.parseDay('2026-11-30') });
        assert.strictEqual(future.ok, false);
        assert.match(future.problems.join(' '), /in the future/);
    });

    // ---- pure provenance grading ----
    pin('P1 a packument with attestation, signature and matching license passes', () => {
        assert.deepStrictEqual(depstruct.gradeProvenance('fixture-new-dep', validRow, packument(), '1.2.3'), []);
    });

    pin('P2 missing attestation, signature, license mismatch and unknown version fail', () => {
        const noAtt = packument();
        delete noAtt.versions['1.2.3'].dist.attestations;
        assert.ok(depstruct.gradeProvenance('fixture-new-dep', validRow, noAtt, '1.2.3').some((p) => p.id === 'provenance:attestation'));
        const noSig = packument();
        delete noSig.versions['1.2.3'].dist.signatures;
        assert.ok(depstruct.gradeProvenance('fixture-new-dep', validRow, noSig, '1.2.3').some((p) => p.id === 'provenance:signature'));
        const wrongLic = packument({ license: 'Apache-2.0' });
        wrongLic.versions['1.2.3'].license = 'Apache-2.0';
        assert.ok(depstruct.gradeProvenance('fixture-new-dep', validRow, wrongLic, '1.2.3').some((p) => p.id === 'provenance:license'));
        assert.ok(depstruct.gradeProvenance('fixture-new-dep', validRow, packument(), '9.9.9').some((p) => p.id === 'provenance:version'));
        const noDeclared = { ...validRow, license: '' };
        const noAttNoDeclared = packument();
        delete noAttNoDeclared.versions['1.2.3'].dist.attestations;
        assert.strictEqual(depstruct.gradeProvenance('fixture-new-dep', noDeclared, noAttNoDeclared, '1.2.3').some((p) => p.id === 'provenance:license'), false);
    });

    // ---- admission CLI over a candidate manifest ----
    const rowLiteral = (row) => `'fixture-new-dep': ${JSON.stringify(row)}`;

    pin('A1 --require-new passes a post-baseline row with a current review', () => {
        const dir = tempTree(rowLiteral(validRow));
        candidateManifest(dir);
        const r = runTree(dir, ['--require-new', '--manifest', 'package.json', '--now', '2026-12-27']);
        assert.strictEqual(r.status, 0, r.text);
        assert.match(r.text, /DEP ADMISSION PASS/);
        assert.match(r.text, /\u2713 fixture-new-dep: \^1\.0\.0/);
    });

    pin('A2 overdue review and missing metadata fail --require-new with named rows', () => {
        const dir = tempTree(rowLiteral(validRow));
        candidateManifest(dir);
        const overdue = runTree(dir, ['--require-new', '--manifest', 'package.json', '--now', '2027-03-02']);
        assert.strictEqual(overdue.status, 1, overdue.text);
        assert.match(overdue.text, /admission:review/);
        assert.match(overdue.text, /overdue by 1 day/);

        const bare = { lane: 'code', license: 'MIT', why: 'fixture', size: '1 KB', alternatives: 'none' };
        const dir2 = tempTree(rowLiteral(bare));
        candidateManifest(dir2);
        const missing = runTree(dir2, ['--require-new', '--manifest', 'package.json', '--now', '2026-12-27']);
        assert.strictEqual(missing.status, 1, missing.text);
        for (const field of depstruct.REVIEW_FIELDS) assert.match(missing.text, new RegExp(field));
        const json = runTree(dir2, ['--require-new', '--manifest', 'package.json', '--json', '--now', '2026-12-27']);
        assert.strictEqual(json.status, 1);
        const parsed = JSON.parse(json.text.slice(json.text.indexOf('{')));
        assert.ok(parsed.findings.some((f) => f.id === 'admission:review'));
    });

    pin('A3 the live tree passes the census and --require-new with 0 new deps', () => {
        const census = runLive(['--json']);
        assert.strictEqual(census.status, 0, census.text);
        assert.strictEqual(census.json.counts.fail, 0);
        assert.strictEqual(census.json.counts.deps, 17);
        const admission = runLive(['--require-new', '--manifest', 'package.json']);
        assert.strictEqual(admission.status, 0, admission.text);
        assert.match(admission.text, /new deps: 0/);
        const badNow = runLive(['--now', 'not-a-date']);
        assert.strictEqual(badNow.status, 2);
        assert.match(badNow.text, /--now is not a readable/);
    });

    // ---- provenance-check CLI over a local registry fixture ----
    const provRow = { ...validRow, license: 'MIT' };

    await pinAsync('V1 provenance check passes a fixture registry', async () => {
        const dir = tempTree(rowLiteral(provRow));
        candidateManifest(dir);
        const { server, url } = await withRegistry((req, res) => {
            if (req.url === '/fixture-new-dep') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(packument()));
                return;
            }
            res.writeHead(404); res.end('{}');
        });
        try {
            const r = await runAsync(dir, ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: url });
            assert.strictEqual(r.status, 0, r.text);
            assert.strictEqual(r.json.version, 'depstruct-provenance/1');
            assert.strictEqual(r.json.counts.checked, 1);
            assert.strictEqual(r.json.counts.failed, 0);
            assert.deepStrictEqual(r.json.findings, []);
            const human = await runAsync(dir, ['--provenance-check'], { VANT_DEPSTRUCT_REGISTRY: url });
            assert.strictEqual(human.status, 0, human.text);
            assert.match(human.text, /DEP PROVENANCE PASS/);
            assert.match(human.text, /Presence check only/);
        } finally {
            server.close();
        }
    });

    await pinAsync('V2 provenance check fails missing attestation, signature and license mismatch', async () => {
        const dir = tempTree(rowLiteral(provRow));
        candidateManifest(dir);
        const noAtt = packument();
        delete noAtt.versions['1.2.3'].dist.attestations;
        const noSig = packument();
        delete noSig.versions['1.2.3'].dist.signatures;
        const wrongLic = packument({ license: 'Apache-2.0' });
        wrongLic.versions['1.2.3'].license = 'Apache-2.0';
        let mode = 'att';
        const { server, url } = await withRegistry((req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(mode === 'att' ? noAtt : mode === 'sig' ? noSig : wrongLic));
        });
        try {
            mode = 'att';
            const r1 = await runAsync(dir, ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: url });
            assert.strictEqual(r1.status, 1, r1.text);
            assert.ok(r1.json.findings.some((f) => f.id === 'provenance:attestation'));
            mode = 'sig';
            const r2 = await runAsync(dir, ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: url });
            assert.strictEqual(r2.status, 1, r2.text);
            assert.ok(r2.json.findings.some((f) => f.id === 'provenance:signature'));
            mode = 'lic';
            const r3 = await runAsync(dir, ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: url });
            assert.strictEqual(r3.status, 1, r3.text);
            assert.ok(r3.json.findings.some((f) => f.id === 'provenance:license'));
            const human = await runAsync(dir, ['--provenance-check'], { VANT_DEPSTRUCT_REGISTRY: url });
            assert.strictEqual(human.status, 1, human.text);
            assert.match(human.text, /DEP PROVENANCE FAILED/);
        } finally {
            server.close();
        }
    });

    await pinAsync('V3 a registry fault is exit 2, never a clean bill', async () => {
        const dir = tempTree(rowLiteral(provRow));
        candidateManifest(dir);
        const { server, url } = await withRegistry((req, res) => { res.writeHead(404); res.end('{}'); });
        try {
            const r = await runAsync(dir, ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: url });
            assert.strictEqual(r.status, 2, r.text);
            assert.ok(r.json.findings.some((f) => f.id === 'provenance:registry'));
            const human = await runAsync(dir, ['--provenance-check'], { VANT_DEPSTRUCT_REGISTRY: url });
            assert.strictEqual(human.status, 2, human.text);
            assert.match(human.text, /tool fault, not a clean bill/);
        } finally {
            server.close();
        }
        const dead = await runAsync(dir, ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: 'http://127.0.0.1:1' });
        assert.strictEqual(dead.status, 2, dead.text);
    });

    await pinAsync('V4 zero post-baseline deps exits 0 with no registry call', async () => {
        const r = await runAsync(ROOT, ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: 'http://127.0.0.1:1' });
        assert.strictEqual(r.status, 0, r.text);
        assert.strictEqual(r.json.counts.checked, 0);
        assert.deepStrictEqual(r.json.findings, []);
        const human = await runAsync(ROOT, ['--provenance-check'], { VANT_DEPSTRUCT_REGISTRY: 'http://127.0.0.1:1' });
        assert.strictEqual(human.status, 0, human.text);
        assert.match(human.text, /no registry call was needed/);
    });

    pin('V5 --provenance-check refuses a mixed lane', () => {
        const r = runLive(['--provenance-check', '--require-new']);
        assert.strictEqual(r.status, 2, r.text);
        assert.match(r.text, /is its own lane/);
    });

    console.log(`\n${results.passed} passed, ${results.failed} failed\n`);
    process.exitCode = results.failed ? 1 : 0;
}

main().catch((e) => { console.error(e && e.stack ? e.stack : e); process.exitCode = 1; });
