#!/usr/bin/env node
/**
 * `vant conform` evidence bundle (vant#566).
 *
 * Discriminating pins: C1 (a clause with no row in the window is UNEVIDENCED,
 * never a pass), C2 (one persisted traveler evidences the traveler and carrier
 * clauses and the build exits 0), C3 (a flipped byte inside the bundle fails
 * --verify), C5 (a signed manifest that was edited after signing fails).
 * Removing ONLY the evidence match (`evidenceFor` always returning no rows)
 * flips C2; removing ONLY the manifest digest comparison flips C3; removing
 * ONLY the HMAC comparison flips C5.
 *
 * Shape guards: C4 (a bundle that records a gap still verifies as an
 * artefact -- verification grades the bundle, not the gaps), C6 (usage
 * refusals exit 2 and a missing file exits 1), C7 (manifest and evidence
 * files agree with the clause matrix).
 *
 * Run: node tests/conform-bundle.test.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { spawnCollect } = require('./_child');
const SCRATCH = require('./scratch-brain').scratchBrain('conform-' + Date.now().toString(36));
require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canExec: true
});
const traveler = require(path.join(ROOT, 'lib', 'traveler'));
const conformance = require(path.join(ROOT, 'lib', 'conformance'));
const zip = require(path.join(ROOT, 'lib', 'zip-store'));

const BIN = path.join(ROOT, 'bin', 'vant.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-conform-'));

// lib/conformance.js is pure over an io adapter (the fs call sites live in
// bin/conform.js so the lib census does not grow); the test supplies its own.
const IO = {
    readFile: (file) => fs.readFileSync(file, 'utf8'),
    readdir: (dir) => fs.readdirSync(dir)
};

let passed = 0;
let failed = 0;

async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + e.message.split('\n')[0]);
    }
}

/** Run the dispatched CLI and return { code, stdout, stderr } without throwing. */
async function cli(args, env) {
    try {
        const out = await spawnCollect(process.execPath, [BIN, 'conform'].concat(args), {
            label: 'vant conform',
            timeoutMs: 30000,
            env: Object.assign({}, process.env, { VANT_GATE_QUIET: '1' }, env || {})
        });
        return { code: 0, stdout: out.stdout, stderr: out.stderr };
    } catch (e) {
        return { code: e.code, stdout: e.stdout || '', stderr: e.stderr || '' };
    }
}

function readZip(file) {
    return zip.readMap(fs.readFileSync(file));
}

(async () => {
    console.log('\n\ud83d\udccb vant conform evidence bundle\n');
    console.log('  scratch brain: ' + SCRATCH + '\n');

    let emptyBundle = path.join(TMP, 'empty.zip');
    let evidenceBundle = path.join(TMP, 'evidence.zip');
    let signedBundle = path.join(TMP, 'signed.zip');

    await pin('C1 a brain with no recorded rows reports every clause UNEVIDENCED and exits 1', async () => {
        const out = await cli(['--profile', 'iso9001', '--out', emptyBundle]);
        assert.strictEqual(out.code, 1, 'expected exit 1, got ' + out.code + ': ' + out.stderr.trim());
        assert.ok(/unevidenced/i.test(out.stderr), 'the missing evidence must be named: ' + out.stderr.trim());
        assert.ok(fs.existsSync(emptyBundle), 'the bundle is still written so the gap is inspectable');
        const manifest = JSON.parse(readZip(emptyBundle).get('manifest.json').toString('utf8'));
        assert.strictEqual(manifest.counts.evidenced, 0, 'no clause can be evidenced without a row');
        assert.strictEqual(manifest.counts.unevidenced, manifest.counts.clauses);
        assert.ok(manifest.clauses.every((c) => c.verdict === 'UNEVIDENCED'));
    });

    await pin('C2 a persisted traveler evidences the traveler and carrier clauses; the build exits 0', async () => {
        const t = traveler.mint({ from: 'origin_vant', slots: { lot: 'C-2' }, now: Date.now() });
        const saved = traveler.persist(t);
        assert.strictEqual(saved.ok, true, 'persist failed: ' + JSON.stringify(saved));
        const out = await cli(['--profile', 'iso9001', '--out', evidenceBundle]);
        assert.strictEqual(out.code, 0, 'expected exit 0, got ' + out.code + ': ' + out.stderr.trim());
        assert.ok(/CONFORM: PASS/.test(out.stdout), 'the summary must say PASS: ' + out.stdout.trim());
        const manifest = JSON.parse(readZip(evidenceBundle).get('manifest.json').toString('utf8'));
        assert.strictEqual(manifest.counts.unevidenced, 0, 'every mapped clause must have a record');
        assert.ok(manifest.counts.records >= manifest.counts.clauses, 'at least one row per clause');
        const step = JSON.parse(readZip(evidenceBundle).get('evidence/4-4-8-5-1.json').toString('utf8'));
        assert.strictEqual(step.verdict, 'EVIDENCED');
        assert.ok(step.evidence.some((row) => row.source === 'traveler-step' && /station 1/.test(row.text)),
            'the carrier clause is evidenced by the landed station, not a claim');
    });

    await pin('C3 a flipped byte in an evidence file fails --verify', async () => {
        const ok = await cli(['--verify', evidenceBundle]);
        assert.strictEqual(ok.code, 0, 'the untouched bundle must verify: ' + ok.stderr.trim());
        const entries = zip.read(entriesOf(evidenceBundle));
        const tampered = entries.map((entry) => {
            if (entry.name !== 'evidence/4-4-8-5-1.json') return entry;
            const row = JSON.parse(entry.data.toString('utf8'));
            row.evidence[0].text = row.evidence[0].text + ' (edited)';
            return { name: entry.name, data: JSON.stringify(row, null, 2) + '\n' };
        });
        const file = path.join(TMP, 'tampered.zip');
        fs.writeFileSync(file, zip.write(tampered));
        const out = await cli(['--verify', file]);
        assert.strictEqual(out.code, 1, 'a changed record must refuse');
        assert.ok(/fails its digest/.test(out.stderr), 'the refusal must name the digest: ' + out.stderr.trim());
        assert.ok(/evidence\/4-4-8-5-1\.json/.test(out.stderr), 'the refusal must name the file');
    });

    await pin('C4 a bundle that records a gap still verifies as an artefact', async () => {
        const out = await cli(['--verify', emptyBundle]);
        assert.strictEqual(out.code, 0, 'verification grades the bundle, not the gaps: ' + out.stderr.trim());
        assert.ok(/CONFORM VERIFY: PASS/.test(out.stdout));
    });

    await pin('C5 with a key, an edited manifest fails the HMAC; the untouched one passes', async () => {
        const secret = 'conform-test-secret-' + Date.now().toString(36);
        const built = await cli(['--profile', 'iso9001', '--out', signedBundle], { VANT_TOKEN_SECRET: secret });
        assert.strictEqual(built.code, 0, 'signed build failed: ' + built.stderr.trim());
        const ok = await cli(['--verify', signedBundle], { VANT_TOKEN_SECRET: secret });
        assert.strictEqual(ok.code, 0, 'signed bundle must verify: ' + ok.stderr.trim());
        const entries = zip.read(fs.readFileSync(signedBundle));
        const edited = entries.map((entry) => {
            if (entry.name !== 'manifest.json') return entry;
            const manifest = JSON.parse(entry.data.toString('utf8'));
            manifest.counts.records = manifest.counts.records + 1;
            return { name: entry.name, data: JSON.stringify(manifest, null, 2) + '\n' };
        });
        const file = path.join(TMP, 'signed-edited.zip');
        fs.writeFileSync(file, zip.write(edited));
        const out = await cli(['--verify', file], { VANT_TOKEN_SECRET: secret });
        assert.strictEqual(out.code, 1, 'an edited signed manifest must refuse');
        assert.ok(/E_CONFORMANCE_HMAC/.test(out.stderr), 'the HMAC refusal must be typed: ' + out.stderr.trim());
    });

    await pin('C6 usage refusals exit 2; a missing bundle exits 1', async () => {
        const cases = [
            ['--profile', 'nope'],
            ['--since', 'not-a-date'],
            ['--out'],
            ['--verify', '--json'],
            ['--verify', evidenceBundle, '--out', path.join(TMP, 'x.zip')],
            ['--frobnicate', '1']
        ];
        for (const args of cases) {
            const out = await cli(args);
            assert.strictEqual(out.code, 2, args.join(' ') + ' must be a usage refusal, got ' + out.code + ': ' + out.stderr.trim());
        }
        const bare = await cli([]);
        assert.strictEqual(bare.code, 2, 'a bare `vant conform` is a usage refusal');
        const missing = await cli(['--verify', path.join(TMP, 'absent.zip')]);
        assert.strictEqual(missing.code, 1, 'a missing bundle is an operational refusal');
    });

    await pin('C7 the manifest, the matrix and the evidence files agree with the clause map', async () => {
        const entries = readZip(evidenceBundle);
        const manifest = JSON.parse(entries.get('manifest.json').toString('utf8'));
        const matrix = JSON.parse(entries.get('matrix.json').toString('utf8'));
        const profile = conformance.matrix('iso9001', { io: IO });
        assert.strictEqual(manifest.clauses.length, profile.clauses.length);
        assert.deepStrictEqual(manifest.clauses.map((c) => c.clause).sort(), profile.clauses.map((c) => c.clause).sort());
        for (const clause of profile.clauses) {
            const file = 'evidence/' + conformance.slugOf(clause.clause) + '.json';
            assert.ok(entries.has(file), 'missing ' + file);
            const listed = manifest.entries.find((e) => e.name === file);
            assert.ok(listed, 'the manifest must list ' + file);
            assert.strictEqual(listed.bytes, entries.get(file).length);
        }
        assert.ok(matrix.gaps.length > 0, 'the map names its gaps and the bundle carries them');
        assert.ok(Array.isArray(manifest.limits) && manifest.limits.length >= 1, 'the bundle states its limit');
    });

    await pin('C8 a window after the evidence reports it unevidenced', async () => {
        const future = new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10);
        const file = path.join(TMP, 'future.zip');
        const out = await cli(['--profile', 'iso9001', '--since', future, '--out', file]);
        assert.strictEqual(out.code, 1, 'no row is in the future window');
        const manifest = JSON.parse(readZip(file).get('manifest.json').toString('utf8'));
        assert.strictEqual(manifest.counts.evidenced, 0);
    });

    console.log('\n=== conform bundle: ' + passed + ' passed, ' + failed + ' failed ===\n');
    process.exit(failed ? 1 : 0);
})();

/** Read bytes for re-zipping an existing archive. */
function entriesOf(file) {
    return fs.readFileSync(file);
}
