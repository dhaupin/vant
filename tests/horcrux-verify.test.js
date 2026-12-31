#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
const SCRATCH = require('./scratch-brain').scratchBrain('rb-horcrux-verify');

/**
 * A stone is real when it can be verified and restored (vant#792, req 1+2).
 *
 *   V1  create RECORDS the plaintext claim (contentDigest + brainCount)
 *   V2  `verify <stone>` grades the carrier AND the plaintext brain
 *   V3  the digest is order-stable and content-sensitive
 *   V4  a stone whose payload moved under its claim is a MISMATCH
 *   V5  a stone minted before the claim answers `unclaimed` (not a pass)
 *   V6  a hostile/absent carrier is `unreadable`, never a throw
 *   V7  the CLI exit codes: 0 verified, 1 mismatch/unreadable, 2 unclaimed
 *   V8  the RESTORE DRILL: create -> wipe -> restore -> identical bytes
 *
 * Run: node tests/horcrux-verify.test.js
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then(() => { results.passed++; console.log('  \u2713 ' + name); })
        .catch((e) => { results.failed++; console.log('  \u2717 ' + name + ': ' + String(e.message || e).split('\n')[0]); });
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function eq(actual, expected, msg) {
    if (actual !== expected) throw new Error((msg || 'mismatch') + ': ' + JSON.stringify(actual) + ' !== ' + JSON.stringify(expected));
}

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

const brain = require(path.join(ROOT, 'lib', 'brain'));
const transform = require(path.join(ROOT, 'lib', 'transform'));
const verify = require(path.join(ROOT, 'lib', 'horcrux-verify'));

const BRAIN_DIR = path.join(ROOT, brain.getBrainPath());
const STONE = path.join(ROOT, '.stone-' + process.pid + '.json');
const PASSWORD = 'verify-pw';
const FILES = {
    'identity.md': '# identity\nI am the scratch brain.\n',
    'lessons.md': '# lessons\n- a stone that was never restored is a hope\n',
    'notes/deep.md': 'nested content\n'
};

function seedBrain() {
    for (const [rel, body] of Object.entries(FILES)) {
        const abs = path.join(BRAIN_DIR, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, body);
    }
}

function wipeBrain() {
    for (const rel of Object.keys(FILES)) fs.rmSync(path.join(BRAIN_DIR, rel), { force: true });
}

function mint(target) {
    return transform.toHorcrux(target, { password: PASSWORD, brains: [SCRATCH] });
}

function readJson(file) {
    const read = verify.readStone(file, { password: PASSWORD });
    assert(read.ok, 'stone did not decode: ' + (read.error || ''));
    return read.wrapper;
}
function writeJson(file, data) {
    fs.writeFileSync(file, verify.sealJsonStone(data, PASSWORD));
}

function cliVerify(stonePath) {
    return spawnSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), 'horcrux', 'verify', stonePath], {
        cwd: ROOT,
        env: Object.assign({}, process.env, { VANT_BRAIN_PASSWORD: PASSWORD, VANT_GATE_QUIET: '1' }),
        encoding: 'utf8',
        timeout: 60000
    });
}

(async () => {
    seedBrain();
    fs.rmSync(STONE, { force: true });
    await mint(STONE);

    await test('V1 create records the plaintext claim (contentDigest + brainCount)', () => {
        const w = readJson(STONE);
        assert(/^[0-9a-f]{64}$/.test(w.contentDigest || ''), 'no contentDigest in the wrapper: ' + JSON.stringify(Object.keys(w)));
        eq(w.brainCount, 1, 'brainCount');
        eq(w.type, 'vant-horcrux', 'type');
        assert(w.payload && w.payload.brainStorage, 'payload.brainStorage missing');
    });

    await test('V2 verify grades carrier AND plaintext brain', () => {
        const v = verify.verifyStone(STONE, { password: PASSWORD });
        eq(v.status, 'verified', 'status');
        eq(v.brains, 1, 'brains');
        eq(v.files, Object.keys(FILES).length, 'files');
        eq(v.digest, v.claim, 'the recomputed digest must equal the claim');
        assert(/^[0-9a-f]{64}$/.test(v.carrier), 'carrier digest missing');
        // The carrier digest is the file's bytes, so it moves on any edit.
        const before = v.carrier;
        fs.appendFileSync(STONE, '\n');
        assert(verify.verifyStone(STONE, { password: PASSWORD }).carrier !== before,
            'the carrier digest did not follow the bytes on disk');
        const back = readJson(STONE); // trailing whitespace is harmless to JSON
        writeJson(STONE, back);
    });

    await test('V3 the digest is order-stable and content-sensitive', () => {
        const a = { brainStorage: { brains: { b: { files: [{ path: 'x.md', content: 'one' }, { path: 'y.md', content: 'two' }] } } } };
        const b = { brainStorage: { brains: { b: { files: [{ path: 'y.md', content: 'two' }, { path: 'x.md', content: 'one' }] } } } };
        const c = { brainStorage: { brains: { b: { files: [{ path: 'x.md', content: 'one' }, { path: 'y.md', content: 'TWO' }] } } } };
        eq(verify.contentDigest(a), verify.contentDigest(b), 'file order must not change the digest');
        assert(verify.contentDigest(a) !== verify.contentDigest(c), 'a changed byte must change the digest');
    });

    await test('V4 a payload that moved under its claim is a MISMATCH', () => {
        const tampered = path.join(ROOT, '.stone-' + process.pid + '-tampered.json');
        const w = readJson(STONE);
        const files = w.payload.brainStorage.brains[Object.keys(w.payload.brainStorage.brains)[0]].files;
        const victim = files.find((f) => f.path === 'identity.md');
        victim.content = '# identity\nI am SOMEONE ELSE.\n';
        writeJson(tampered, w); // claim untouched
        const v = verify.verifyStone(tampered, { password: PASSWORD });
        eq(v.status, 'mismatch', 'status');
        assert(/does not match the digest/.test(v.error || ''), 'the refusal must name the digest: ' + v.error);
        const r = cliVerify(tampered);
        eq(r.status, 1, 'CLI exit for a mismatch (stderr: ' + (r.stderr || '').slice(0, 200) + ')');
        fs.rmSync(tampered, { force: true });
    });

    await test('V5 a stone minted before the claim answers `unclaimed`, not a pass', () => {
        const legacy = path.join(ROOT, '.stone-' + process.pid + '-legacy.json');
        const w = readJson(STONE);
        delete w.contentDigest;
        delete w.brainCount;
        writeJson(legacy, w);
        const v = verify.verifyStone(legacy, { password: PASSWORD });
        eq(v.status, 'unclaimed', 'status');
        assert(/^[0-9a-f]{64}$/.test(v.digest), 'an unclaimed stone still reports the recomputed digest');
        eq(cliVerify(legacy).status, 2, 'CLI exit for an unclaimed stone');
        fs.rmSync(legacy, { force: true });
    });

    await test('V6 a hostile or absent carrier is `unreadable`, never a throw', () => {
        const junk = path.join(ROOT, '.stone-' + process.pid + '-junk.svg');
        fs.writeFileSync(junk, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
        for (const p of [junk, path.join(ROOT, '.stone-' + process.pid + '-absent.json'), null, 42]) {
            let v;
            try { v = verify.verifyStone(p, { password: PASSWORD }); }
            catch (e) { throw new Error('verifyStone threw on ' + JSON.stringify(p) + ': ' + e.message); }
            eq(v.status, 'unreadable', 'status for ' + JSON.stringify(p));
        }
        fs.rmSync(junk, { force: true });
        eq(cliVerify(path.join(ROOT, '.stone-' + process.pid + '-absent.json')).status, 1, 'CLI exit for an absent stone');
    });

    await test('V7 the CLI verifies a real stone (exit 0) and prints both digests', () => {
        const r = cliVerify(STONE);
        eq(r.status, 0, 'CLI exit (stdout: ' + (r.stdout || '').slice(0, 300) + ')');
        assert(/carrier:\s+sha256:[0-9a-f]{64}/.test(r.stdout), 'the carrier digest must be printed: ' + r.stdout);
        assert(/content:\s+sha256:[0-9a-f]{64}/.test(r.stdout), 'the content digest must be printed: ' + r.stdout);
        assert(/brains:\s+1/.test(r.stdout), 'the brain count must be printed: ' + r.stdout);
    });

    await test('V8 RESTORE DRILL: create -> wipe -> restore -> identical bytes', async () => {
        const w = readJson(STONE);
        wipeBrain();
        for (const rel of Object.keys(FILES)) {
            assert(!fs.existsSync(path.join(BRAIN_DIR, rel)), 'the drill must actually wipe ' + rel);
        }
        const res = await transform.restore(w);
        eq((res.errors || []).length, 0, 'restore errors: ' + JSON.stringify((res.errors || []).slice(0, 3)));
        for (const [rel, body] of Object.entries(FILES)) {
            const abs = path.join(BRAIN_DIR, rel);
            assert(fs.existsSync(abs), 'the restore did not put back ' + rel);
            eq(fs.readFileSync(abs, 'utf8'), body, 'restored content of ' + rel);
        }
    });

    fs.rmSync(STONE, { force: true });
    console.log('\n=== horcrux verify pins: ' + results.passed + ' passed, ' + results.failed + ' failed ===\n');
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    fs.rmSync(STONE, { force: true });
    console.error('SUITE ERROR: ' + (e && e.stack || e));
    process.exit(1);
});
