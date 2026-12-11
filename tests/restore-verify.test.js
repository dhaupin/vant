#!/usr/bin/env node
/**
 * Restore verification pins (vant#589)
 *
 * The claim under test is NOT "the verifier returns true on a good file". It is
 * "a backup that exists but cannot restore is refused, and the refusal names
 * what is wrong". Every failure pin therefore starts from a REAL artifact the
 * real backup module produced, breaks exactly one thing, and demands the code
 * that names it.
 *
 *   P1  the verdict is a structure, not a boolean
 *   P2  an absent path is refused (E_ARTIFACT_ABSENT), not an exception
 *   P3  a zero-byte file is refused (E_ARTIFACT_UNDECODABLE)
 *   P4  a TRUNCATED artifact exists and is refused — existence is not a pass
 *   P5  a real json artifact verifies: files held, json parsed, all materialised
 *   P6  a real svg stone verifies with its password, and a wrong password is a
 *       refusal, never a pass
 *   P7  a dropped file record is a count mismatch (E_FILE_COUNT_MISMATCH)
 *   P8  a JSON file whose bytes were corrupted fails as a parse (E_RESTORED_JSON_UNPARSEABLE)
 *   P9  a chunked file whose digest was altered fails (E_CHUNK_DIGEST) — a
 *       length check would have passed it
 *   P10 an edited audit row breaks the chain and the row INDEX is named
 *   P11 a traversal path is refused (E_RESTORE_PATH_UNSAFE)
 *   P12 a bumped manifest count is refused (E_FILE_COUNT_MISMATCH)
 *   P13 verifying changes nothing: the artifact bytes and the tree are identical
 *   P14 no temp directory is left behind
 *   P15 the CLI exits 0 on restorable, 1 on refused, and --json parses
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/restore-verify.test.js
 */

'use strict';

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { verifyArtifact } = require(path.join(ROOT, 'lib', 'restore-verify'));

let passed = 0;
let failed = 0;

function pin(name, cond, detail) {
    if (cond) {
        passed++;
        console.log('  \u2713 ' + name);
    } else {
        failed++;
        console.log('  \u2717 ' + name + (detail ? ' — ' + detail : ''));
    }
}

function sha(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

const PASSWORD = 'restore-verify-pw';

/** An isolated repo: lib/ + bin/ + package.json, node_modules symlinked. */
function makeIsolatedRepo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-restore-verify-repo-'));
    for (const entry of ['lib', 'bin', 'package.json']) {
        fs.cpSync(path.join(ROOT, entry), path.join(dir, entry), { recursive: true, dereference: true });
    }
    const nm = path.join(ROOT, 'node_modules');
    if (fs.existsSync(nm)) {
        try { fs.symlinkSync(nm, path.join(dir, 'node_modules'), 'dir'); } catch (e) { /* exists */ }
    }
    return dir;
}

/** Seed a brain with the file families a stone must carry, then take both artifacts. */
const SEED = `
(async () => {
    const fs = require('fs');
    const path = require('path');
    const hash = require('./lib/hash');

    const brain = 'models/private/vant';
    fs.mkdirSync(path.join(brain, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(brain, '.state.json'), JSON.stringify({ brain: 'vant', mode: 'default', neurons: 7 }, null, 1));
    fs.writeFileSync(path.join(brain, 'lessons.md'), '# lessons\\n\\n- the stone holds what it says it holds\\n');
    fs.writeFileSync(path.join(brain, 'notes', 'one.json'), JSON.stringify({ note: 1, why: 'parse me' }));

    // A chained ledger, built the same way lib/audit.js builds one: a digest
    // over {timestamp, action, data, seq, prev, hash:''} and prev naming the
    // previous row's digest. Three rows, so a middle edit is visible.
    const rows = [];
    let prev = null;
    for (let i = 1; i <= 3; i++) {
        const row = { timestamp: '2026-12-11T00:00:0' + i + '.000Z', action: 'pin:row' + i, data: { i }, seq: i, prev };
        const canon = { timestamp: row.timestamp, action: row.action, data: row.data, seq: row.seq, prev: row.prev, hash: '' };
        row.hash = hash.sha256H().update(JSON.stringify(canon)).digest('hex').substring(0, 16);
        prev = row.hash;
        rows.push(row);
    }
    fs.writeFileSync(path.join(brain, '.audit.json'), JSON.stringify({ version: '0.8.6', entries: rows }, null, 1));

    // Above MAX_GATHER_FILE_BYTES (100000), so the stone holds it as ordered
    // chunks with one digest over the whole file.
    const big = { filler: 'chunk-me-'.repeat(15000) };
    fs.writeFileSync(path.join(brain, 'ledger-big.json'), JSON.stringify(big));

    fs.mkdirSync('models/backup', { recursive: true });
    const backup = require('./lib/backup');
    const json = await backup.create({ type: 'json', outputPath: 'models/backup/ok.svg' });
    const svg = await backup.create({ type: 'horcrux', outputPath: 'models/backup/ok.svg', password: ${JSON.stringify(PASSWORD)} });
    console.log(JSON.stringify({ json: json.path, svg: svg.path, rows: rows.length, bigBytes: fs.statSync(path.join(brain, 'ledger-big.json')).size }));
})().catch((e) => { console.error('SEED FAIL: ' + e.message); process.exit(1); });
`;

/** Load a json artifact, let `mutate(payload, data)` break it, write the copy. */
function mutatedCopy(repo, srcArtifact, outName, mutate) {
    const data = JSON.parse(fs.readFileSync(srcArtifact, 'utf8'));
    mutate(data, data.payload || data);
    const out = path.join(repo, 'models', 'backup', outName);
    fs.writeFileSync(out, JSON.stringify(data, null, 1));
    return out;
}

function recordsOf(payload) {
    const out = [];
    for (const [name, brain] of Object.entries(payload.brainStorage.brains)) {
        for (const rec of brain.files) out.push({ name, brain, rec });
    }
    return out;
}

(async () => {
    console.log('\n\ud83e\uddf1 RESTORE VERIFICATION PINS (vant#589)\n');

    const repo = makeIsolatedRepo();
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-restore-verify-copies-'));
    const tmpBefore = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('vant-restore-verify-') && !n.startsWith('vant-restore-verify-repo-') && !n.startsWith('vant-restore-verify-copies-'));

    try {
        const seed = JSON.parse(execFileSync(process.execPath, ['-e', SEED], {
            cwd: repo,
            encoding: 'utf8',
            timeout: 180000,
            env: { ...process.env, VANT_BRAIN: '', VANT_BRAIN_PASSWORD: '' }
        }).trim().split('\n').pop());

        const jsonArtifact = path.join(repo, seed.json);
        const svgArtifact = path.join(repo, seed.svg);
        pin('P0 the real module produced both artifacts (svg and json)',
            fs.existsSync(jsonArtifact) && fs.existsSync(svgArtifact) &&
            fs.statSync(jsonArtifact).size > 1000 && fs.statSync(svgArtifact).size > 1000,
            JSON.stringify({ json: fs.existsSync(jsonArtifact), svg: fs.existsSync(svgArtifact), seed }));

        // ---------------------------------------------------------------- P5
        const good = await verifyArtifact(jsonArtifact, {});
        pin('P1 the verdict is a structure with checked/failures, not a bare boolean',
            good && typeof good === 'object' && good.schema === 'vant.restore-verify/1' &&
            typeof good.ok === 'boolean' && Array.isArray(good.failures) &&
            good.checked && typeof good.checked.materialised === 'number',
            JSON.stringify(good && Object.keys(good)));

        pin('P5 a real json artifact verifies: files held, JSON parsed, every file materialised',
            good.ok === true && good.verdict === 'restorable' &&
            good.restored.files > 0 && good.checked.json > 0 &&
            good.checked.materialised === good.restored.files &&
            good.restored.bytes > 0,
            JSON.stringify({ ok: good.ok, files: good.restored.files, json: good.checked.json, mat: good.checked.materialised, failures: good.failures }));

        pin('P9b CONTROL: the chunked big file was actually chunked (or this pin proves nothing)',
            good.checked.chunks > 0 && good.restored.brains[0].files.some((f) => f.chunked === true),
            JSON.stringify(good.restored.brains[0].files.map((f) => f.path + (f.chunked ? '(chunked)' : ''))));

        pin('P10b CONTROL: the seeded audit ledger chains in the unmodified artifact',
            good.checked.chain && good.checked.chain.rows === 3 && good.checked.chain.digests === 3 &&
            good.checked.chain.broken === 0 && good.checked.chain.linked >= 2,
            JSON.stringify(good.checked.chain));

        // ---------------------------------------------------------------- P2
        const absent = await verifyArtifact(path.join(scratch, 'never.svg'), {});
        pin('P2 an absent path is refused with a named code, not an exception',
            absent.ok === false && absent.failures.some((f) => f.code === 'E_ARTIFACT_ABSENT'),
            JSON.stringify(absent.failures));

        // ---------------------------------------------------------------- P3
        const emptyPath = path.join(scratch, 'empty.svg');
        fs.writeFileSync(emptyPath, '');
        const empty = await verifyArtifact(emptyPath, {});
        pin('P3 a zero-byte file exists and is refused (E_ARTIFACT_UNDECODABLE)',
            empty.ok === false && empty.failures.some((f) => f.code === 'E_ARTIFACT_UNDECODABLE'),
            JSON.stringify(empty.failures));

        // ---------------------------------------------------------------- P4
        const truncatedPath = path.join(scratch, 'truncated.json');
        fs.writeFileSync(truncatedPath, fs.readFileSync(jsonArtifact).subarray(0, 200));
        const truncated = await verifyArtifact(truncatedPath, {});
        pin('P4 a TRUNCATED artifact exists on disk and is refused — existence is not a pass',
            fs.existsSync(truncatedPath) && truncated.ok === false &&
            truncated.failures.some((f) => f.code === 'E_ARTIFACT_UNDECODABLE'),
            JSON.stringify(truncated.failures));

        // ---------------------------------------------------------------- P6
        const svgOk = await verifyArtifact(svgArtifact, { password: PASSWORD });
        pin('P6 a real svg stone verifies with its password',
            svgOk.ok === true && svgOk.artifact.encrypted === true && svgOk.restored.files === good.restored.files,
            JSON.stringify({ ok: svgOk.ok, failures: svgOk.failures }));

        const svgWrong = await verifyArtifact(svgArtifact, { password: 'not-the-password' });
        pin('P6b a wrong password on the svg stone is a refusal, never a pass',
            svgWrong.ok === false && svgWrong.failures.some((f) => f.code === 'E_ARTIFACT_UNDECODABLE'),
            JSON.stringify(svgWrong.failures));

        // ---------------------------------------------------------------- P7
        const dropped = mutatedCopy(repo, jsonArtifact, 'dropped.json', (d, p) => {
            const brain = p.brainStorage.brains.vant;
            const idx = brain.files.findIndex((f) => !f.chunk && f.path === 'notes/one.json');
            if (idx === -1) throw new Error('seed drift: notes/one.json not found');
            brain.files.splice(idx, 1);
        });
        const droppedV = await verifyArtifact(dropped, {});
        pin('P7 a dropped file record is a count mismatch, not a silent pass',
            droppedV.ok === false && droppedV.failures.some((f) => f.code === 'E_FILE_COUNT_MISMATCH'),
            JSON.stringify(droppedV.failures));

        // ---------------------------------------------------------------- P8
        const corrupted = mutatedCopy(repo, jsonArtifact, 'corrupt-json.json', (d, p) => {
            const target = recordsOf(p).find((x) => x.rec.path === 'notes/one.json' && !x.rec.chunk);
            if (!target) throw new Error('seed drift: notes/one.json not found');
            target.rec.content = '{"note": 1,';
        });
        const corruptedV = await verifyArtifact(corrupted, {});
        pin('P8 a JSON file whose bytes were corrupted fails as a parse, and the file is named',
            corruptedV.ok === false &&
            corruptedV.failures.some((f) => f.code === 'E_RESTORED_JSON_UNPARSEABLE' && /notes\/one\.json/.test(f.where)),
            JSON.stringify(corruptedV.failures));

        // ---------------------------------------------------------------- P9
        const badDigest = mutatedCopy(repo, jsonArtifact, 'bad-digest.json', (d, p) => {
            const parts = recordsOf(p).filter((x) => x.rec.chunk);
            if (!parts.length) throw new Error('seed drift: no chunked records');
            for (const part of parts) part.rec.chunk.sha256 = 'deadbeefdeadbeef';
        });
        const badDigestV = await verifyArtifact(badDigest, {});
        pin('P9 an altered chunk digest fails (a length check would have passed it)',
            badDigestV.ok === false && badDigestV.failures.some((f) => f.code === 'E_CHUNK_DIGEST'),
            JSON.stringify(badDigestV.failures));

        // ---------------------------------------------------------------- P10
        const editedRow = mutatedCopy(repo, jsonArtifact, 'edited-row.json', (d, p) => {
            const target = recordsOf(p).find((x) => x.rec.path === '.audit.json');
            if (!target) throw new Error('seed drift: .audit.json not found');
            const ledger = JSON.parse(target.rec.content);
            ledger.entries[1].action = 'pin:rewritten';
            target.rec.content = JSON.stringify(ledger);
        });
        const editedRowV = await verifyArtifact(editedRow, {});
        pin('P10 an edited audit row breaks the chain and the row index is named',
            editedRowV.ok === false &&
            editedRowV.failures.some((f) => f.code === 'E_AUDIT_CHAIN_BROKEN' && /#1$/.test(f.where)),
            JSON.stringify(editedRowV.failures));

        // ---------------------------------------------------------------- P11
        const traversal = mutatedCopy(repo, jsonArtifact, 'traversal.json', (d, p) => {
            const target = recordsOf(p).find((x) => x.rec.path === 'lessons.md');
            if (!target) throw new Error('seed drift: lessons.md not found');
            target.rec.path = '../../escaped.md';
        });
        const traversalV = await verifyArtifact(traversal, {});
        pin('P11 a traversal path is refused before anything is written',
            traversalV.ok === false && traversalV.failures.some((f) => f.code === 'E_RESTORE_PATH_UNSAFE'),
            JSON.stringify(traversalV.failures));

        // ---------------------------------------------------------------- P12
        const bumped = mutatedCopy(repo, jsonArtifact, 'bumped.json', (d, p) => {
            p.brainStorage.brains.vant.count = p.brainStorage.brains.vant.count + 1;
        });
        const bumpedV = await verifyArtifact(bumped, {});
        pin('P12 a manifest count that disagrees with the held files is refused',
            bumpedV.ok === false && bumpedV.failures.some((f) => f.code === 'E_FILE_COUNT_MISMATCH'),
            JSON.stringify(bumpedV.failures));

        // ---------------------------------------------------------------- P13
        const treeBefore = execFileSync('find', [repo, '-type', 'f', '-newer', path.join(repo, 'package.json')], {
            encoding: 'utf8', timeout: 30000
        }).split('\n').filter(Boolean).sort();
        const artifactBefore = sha(jsonArtifact);
        const repoBefore = fs.readdirSync(repo).sort().join(',');
        await verifyArtifact(jsonArtifact, {});
        await verifyArtifact(svgArtifact, { password: PASSWORD });
        pin('P13 verifying the live tree changes nothing: artifact bytes and repo layout identical',
            sha(jsonArtifact) === artifactBefore && fs.readdirSync(repo).sort().join(',') === repoBefore &&
            execFileSync('find', [repo, '-type', 'f', '-newer', path.join(repo, 'package.json')], {
                encoding: 'utf8', timeout: 30000
            }).split('\n').filter(Boolean).sort().join('\n') === treeBefore.join('\n'),
            'artifact or tree changed during verification');

        // ---------------------------------------------------------------- P14
        const tmpAfter = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('vant-restore-verify-') && !n.startsWith('vant-restore-verify-repo-') && !n.startsWith('vant-restore-verify-copies-'));
        pin('P14 no temp materialisation directory is left behind',
            tmpAfter.length === tmpBefore.length,
            JSON.stringify({ before: tmpBefore, after: tmpAfter }));

        // ---------------------------------------------------------------- P15
        const script = path.join(ROOT, 'scripts', 'verify-backup.js');
        let goodCode = 0;
        let goodOut = '';
        try {
            goodOut = execFileSync(process.execPath, [script, jsonArtifact, '--json'], {
                cwd: repo, encoding: 'utf8', timeout: 120000, env: { ...process.env, VANT_BRAIN: '' }
            });
        } catch (e) {
            goodCode = e.status === undefined ? -1 : e.status;
            goodOut = String(e.stdout || '');
        }
        const brokenCode = (() => {
            try {
                execFileSync(process.execPath, [script, corrupted], {
                    cwd: repo, encoding: 'utf8', timeout: 120000, env: { ...process.env, VANT_BRAIN: '' }
                });
                return 0;
            } catch (e) {
                return e.status === undefined ? -1 : e.status;
            }
        })();
        let parsed = null;
        try { parsed = JSON.parse(goodOut); } catch (e) { parsed = null; }
        pin('P15 the CLI exits 0 on restorable, 1 on refused, and --json parses',
            goodCode === 0 && brokenCode === 1 && parsed && parsed.schema === 'vant.restore-verify/1' && parsed.ok === true,
            JSON.stringify({ goodCode, brokenCode, parsed: !!parsed }));
    } finally {
        try { fs.rmSync(repo, { recursive: true, force: true }); } catch (e) { /* tmp */ }
        try { fs.rmSync(scratch, { recursive: true, force: true }); } catch (e) { /* tmp */ }
    }

    console.log('\n=== restore verification: ' + passed + ' passed, ' + failed + ' failed ===\n');
    process.exitCode = failed ? 1 : 0;
})().catch((e) => {
    console.error('THREW: ' + (e && e.stack ? e.stack : e));
    process.exitCode = 1;
});
