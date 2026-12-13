#!/usr/bin/env node
/**
 * The pinned mycelium reader and wire (vant#710).
 *
 * THE GAP, measured on the tree before this change:
 *
 *   - The reader was vendored at `fb451ee` with upstream/local hashes in
 *     `VENDOR.json`, but NOTHING checked those hashes. A hand edit or a
 *     half-finished re-vendor could change the reader silently.
 *   - A `MYCS4` file fell through the reader's generic "not a readable
 *     snapshot" and answered `STORAGE_FORMAT_INVALID` (a corruption claim for
 *     a version this binary was never vendored for).
 *   - The sidecar wire refused a wrong contract as `MYCELIUM_CONTRACT_MISMATCH`
 *     - typed, but not the name the issue promises.
 *   - `vant doctor` printed no mycelium line at all.
 *
 * THE FIX: `VENDOR.json` is now graded (commit is a full sha, every declared
 * file's `local_sha256` matches, the contract names MYCS3/MYCD3), and a
 * mismatch fails with the re-vendor remedy. `formatOf()` refuses MYCS4/MYCD4
 * with `E_MYCELIUM_FORMAT_UNSUPPORTED`; the connector refuses any contract
 * but 2 with `E_MYCELIUM_CONTRACT_UNSUPPORTED`; `vant doctor` prints the
 * pinned commit, the bytes version and the wire contract on one line.
 *
 * DISCRIMINATION: V1/V6 fail by absence (no hash/remedy pin existed). V2/V3
 * fail against the pre-fix connector (generic BAD_FILE instead of the format
 * code). V4 fails against the pre-fix connector (MISMATCH). V5 fails because
 * the doctor JSON had no `mycelium` key.
 *
 * NOT PINNED HERE: the upstream repo's bytes. The test proves the local copy
 * matches the RECORDED hash, not that the recorded upstream hash is still what
 * `fb451ee` contains - re-vendoring is the act that re-establishes that.
 *
 * Run: node tests/mycelium-pin.test.js
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const VENDOR_DIR = path.join(ROOT, 'lib', 'vendor', 'mycelium');
const manifest = JSON.parse(fs.readFileSync(path.join(VENDOR_DIR, 'VENDOR.json'), 'utf8'));
const { formatOf, GitVectorConnector, SUPPORTED_FORMATS } = require(path.join(ROOT, 'lib', 'connectors', 'git-vector'));
const { MyceliumConnector } = require(path.join(ROOT, 'lib', 'connectors', 'mycelium'));

let pass = 0;
let fail = 0;
function ok(name, fn) {
    try {
        fn();
        pass++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        fail++;
        console.log('  \u2717 ' + name + ' :: ' + String((e && e.message) || e).slice(0, 400));
    }
}

async function okA(name, fn) {
    try {
        await fn();
        pass++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        fail++;
        console.log('  \u2717 ' + name + ' :: ' + String((e && e.message) || e).slice(0, 400));
    }
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const REMEDY = 're-vendor from ' + (manifest.commit || '<sha>') + ' and re-run the format tests';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-mycelium-pin-'));
const file = (name, bytes) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, bytes);
    return p;
};

async function contractCode(contract) {
    const server = http.createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, service: 'mycelium', contract, store: 'open' }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const url = 'http://127.0.0.1:' + server.address().port;
        const connector = new MyceliumConnector({ url, embed: async () => [1, 0, 0] });
        return await connector.connect();
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

(async () => {
    console.log('\n\ud83c\udf44 MYCELIUM PIN (#710)\n');

    // ---------------------------------------------------------------- V1 ---
    // The manifest is the pin: a full commit, every declared local file byte
    // for byte, and the container versions the reader was vendored for.
    ok('V1a the recorded commit is a full sha, never a branch or a range', () => {
        assert.ok(/^[0-9a-f]{40}$/.test(String(manifest.commit)), 'commit is not a 40-hex sha: ' + JSON.stringify(manifest.commit));
        assert.ok(!('branch' in manifest) && !('tag' in manifest), 'the manifest must pin a commit, not a moving ref');
        assert.ok(/github\.com\/dhaupin\/mycelium$/.test(String(manifest.source)), 'unexpected source: ' + manifest.source);
    });
    ok('V1b every declared vendored file matches its recorded local_sha256 (remedy names the commit)', () => {
        for (const row of manifest.files || []) {
            const abs = path.resolve(VENDOR_DIR, row.local);
            assert.ok(fs.existsSync(abs), row.local + ' is declared but missing');
            const actual = sha256(fs.readFileSync(abs));
            assert.strictEqual(actual, row.local_sha256,
                row.local + ' does not match VENDOR.json. ' + REMEDY);
            assert.ok(/^[0-9a-f]{64}$/.test(String(row.upstream_sha256)), row.local + ' has no upstream hash recorded');
        }
    });
    ok('V1c the manifest names the bytes it reads (MYCS3 / MYCD3)', () => {
        assert.ok(/MYCS3/.test(manifest.contract.snapshot), 'snapshot contract: ' + manifest.contract.snapshot);
        assert.ok(/MYCD3/.test(manifest.contract.delta), 'delta contract: ' + manifest.contract.delta);
    });

    // ---------------------------------------------------------------- V2 ---
    // The format gate answers the version, and refuses a NEWER one by name.
    ok('V2a formatOf() answers the known container versions', () => {
        assert.strictEqual(formatOf(file('s1.mycs', 'MYCS1\n')), 'MYCS1');
        assert.strictEqual(formatOf(file('s2.mycs', 'MYCS2\n')), 'MYCS2');
        assert.strictEqual(formatOf(file('s3.mycs', 'MYCS3\n')), 'MYCS3');
        assert.strictEqual(formatOf(file('d3.mycd', 'MYCD3\n')), 'MYCD3');
        assert.deepStrictEqual(SUPPORTED_FORMATS.snapshot, ['MYCS1', 'MYCS2', 'MYCS3']);
    });
    ok('V2b a MYCS4 snapshot is refused with E_MYCELIUM_FORMAT_UNSUPPORTED (not corruption)', () => {
        assert.throws(() => formatOf(file('s4.mycs', 'MYCS4\nrest-of-file')), (e) => e.code === 'E_MYCELIUM_FORMAT_UNSUPPORTED');
    });
    ok('V2c a MYCD4 delta is refused with the same typed code', () => {
        assert.throws(() => formatOf(file('d4.mycd', 'MYCD4\nrest-of-file')), (e) => e.code === 'E_MYCELIUM_FORMAT_UNSUPPORTED');
    });
    ok('V2d a file that is not a mycelium container answers null (the reader owns that refusal)', () => {
        assert.strictEqual(formatOf(file('random.bin', 'not-a-container')), null);
    });

    // ---------------------------------------------------------------- V3 ---
    // The connector asks the format gate BEFORE the reader parses anything.
    await okA('V3a connect() on a MYCS4 file refuses with the format code', async () => {
        const p = file('snap4.mycs', 'MYCS4\nnot-a-real-snapshot');
        await assert.rejects(new GitVectorConnector({ path: p }).connect(), (e) => e.code === 'E_MYCELIUM_FORMAT_UNSUPPORTED');
    });
    await okA('V3b connect() on a MYCD4 sidecar refuses with the format code', async () => {
        const p = file('snap3.mycs', 'MYCS3\nnot-a-real-snapshot');
        fs.writeFileSync(p + '.delta', 'MYCD4\nnot-a-real-delta');
        await assert.rejects(new GitVectorConnector({ path: p }).connect(), (e) => e.code === 'E_MYCELIUM_FORMAT_UNSUPPORTED');
    });

    // ---------------------------------------------------------------- V4 ---
    // The wire is pinned: contract 2 connects, anything else is refused typed.
    await okA('V4a contract 2 connects (the control)', async () => {
        const health = await contractCode(2);
        assert.strictEqual(health.connected, true, JSON.stringify(health));
        assert.strictEqual(MyceliumConnector.SUPPORTED_CONTRACT, 2);
    });
    await okA('V4b contract 1 is refused with E_MYCELIUM_CONTRACT_UNSUPPORTED', async () => {
        const health = await contractCode(1);
        assert.strictEqual(health.connected, false);
        assert.strictEqual(health.code, 'E_MYCELIUM_CONTRACT_UNSUPPORTED');
    });
    await okA('V4c contract 3 (a newer wire) is refused with the same typed code', async () => {
        const health = await contractCode(3);
        assert.strictEqual(health.connected, false);
        assert.strictEqual(health.code, 'E_MYCELIUM_CONTRACT_UNSUPPORTED');
    });

    // ---------------------------------------------------------------- V5 ---
    // The operator surface: `vant doctor` prints the pinned commit and the
    // wire version side by side (JSON is the stable surface here).
    const doctor = await spawnCollect(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), 'doctor', '--json'], {
        cwd: ROOT,
        timeoutMs: 30000,
        label: 'vant doctor --json'
    }).catch((e) => ({ stdout: e.stdout || '', stderr: e.stderr || '', code: e.code }));
    ok('V5a doctor --json carries the pin: commit, bytes version and wire contract', () => {
        const body = JSON.parse(String(doctor.stdout || '{}'));
        assert.ok(body.mycelium, 'doctor JSON has no mycelium block (stdout: ' + String(doctor.stdout).slice(0, 200) + ')');
        assert.strictEqual(body.mycelium.commit, manifest.commit);
        assert.strictEqual(body.mycelium.contract, 2);
        assert.ok(/MYCS3/.test(body.mycelium.snapshot));
    });
    await okA('V5b doctor prints the same facts on the human surface', async () => {
        const out = await spawnCollect(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), 'doctor'], {
            cwd: ROOT, timeoutMs: 30000, label: 'vant doctor'
        }).catch((e) => ({ stdout: e.stdout || '' }));
        assert.ok(new RegExp('mycelium: pinned ' + String(manifest.commit).slice(0, 7)).test(out.stdout || ''),
            'human output has no pinned-commit line: ' + String(out.stdout).slice(0, 240));
        assert.ok(/wire: contract 2/.test(out.stdout || ''), 'human output does not name the wire contract');
    });

    // ---------------------------------------------------------------- V6 ---
    // The reader is vendored, not a dependency on a moving ref.
    ok('V6 package.json does not track a mycelium branch or main', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
        const deps = Object.assign({}, pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies);
        for (const [name, spec] of Object.entries(deps)) {
            if (!/mycelium/i.test(name)) continue;
            assert.ok(!/#(main|master)$/.test(String(spec)), name + ' tracks a branch: ' + spec);
        }
        assert.ok(fs.existsSync(path.join(VENDOR_DIR, 'mycelium-snapshot.js')), 'the vendored reader is missing');
    });

    fs.rmSync(dir, { recursive: true, force: true });
    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);
    process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
    fs.rmSync(dir, { recursive: true, force: true });
    console.log('  \u2717 suite crashed :: ' + (e && e.stack || e));
    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + (fail + 1));
    process.exit(1);
});
