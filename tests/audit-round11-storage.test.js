#!/usr/bin/env node
/**
 * Audit Round 11 — the readJson/writeJson guard asymmetry (storage), plus the
 * prune scanning a layout it cannot see.
 *
 * Every finding pin here FAILS against the pre-fix code and PASSES after it
 * (verified by `git checkout -- lib/storage/file.js lib/prune.js`).
 *
 * S1/S2 (HIGH): `FileStorage.readJson` / `writeJson` ran neither the
 * capability gate (`_checkReadSafe`/`_checkWriteSafe`) nor the containment +
 * intermediate-symlink walk (`_checkSymlink`) that `read`, `write`, `delete`,
 * `has` and `list` all enforce. With `models/link -> /tmp/outside`, `read()`
 * refused SECURITY_SYMLINK_ATTACK while `readJson('link/secret.json')`
 * answered the JSON file from OUTSIDE the store, and `writeJson('link/pwn.json',
 * …)` landed a file outside the store root. The class contract is one chain
 * for every entry point (the snapshot code's own comment spells it out:
 * "every file copy goes through this.read()/this.write()/this.delete() —
 * capability + vaf + containment chain"); these two entries were the hole.
 *
 * S3 (medium): the same pair was the one place an explicitly configured
 * `canRead:false` never reached.
 *
 * S4: controls BOTH ways — the legit relative path still reads/writes, and the
 * sibling `read()` still refuses the symlinked path (no over-reach, no
 * weakening).
 *
 * S5 (low): `prune()` scanned the pre-multi-brain layout
 * (`models/v<ver>/<category>/`), which no longer exists — so it read ZERO
 * files and then unconditionally wrote `v0.5.0/_core.json` INTO THE ACTIVE
 * BRAIN, fabricating a brain artifact and a ledger row for a prune that never
 * happened. The LTC is now derived from the scan it claims to summarize.
 * (Prune's multi-brain coverage itself is a separate, non-destructive gap —
 * this pin only asserts the fabrication is gone.)
 *
 * Run: node tests/audit-round11-storage.test.js
 */

const path = require('path');
const cp = require('child_process');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };
const _asyncTests = [];

function _verdict(r) {
    if (r === true || (r && r.success)) return { ok: true };
    return { ok: false, why: (r && r.error) || (r && r.why) || 'assertion failed' };
}
function asyncTest(name, fn) { _asyncTests.push({ name, fn }); }
async function _runAsync() {
    for (const { name, fn } of _asyncTests) {
        let v;
        try { v = _verdict(await fn()); } catch (e) { v = { ok: false, why: e.message }; }
        if (v.ok) { results.passed++; console.log(`  \u2713 ${name}`); }
        else { results.failed++; console.log(`  \u2717 ${name}: ${v.why}`); }
    }
}

// One scenario per FRESH process: a scratch tree, a clean sandbox posture, and
// no VANT_BRAIN pollution of the repo tree.
function _child(body, env = {}) {
    const r = cp.spawnSync(process.execPath, ['-e', body], {
        cwd: ROOT,
        env: { ...process.env, VANT_GATE_QUIET: '1', VANT_BRAIN: '', ...env },
        encoding: 'utf8',
        timeout: 30000
    });
    if (r.status !== 0) throw new Error(`child exited ${r.status}: ${(r.stderr || '').slice(0, 400)}`);
    const lines = String(r.stdout).trim().split('\n');
    return JSON.parse(lines[lines.length - 1]);
}

const STORAGE = JSON.stringify(path.join(ROOT, 'lib', 'storage.js'));
const PRUNE = JSON.stringify(path.join(ROOT, 'lib', 'prune.js'));
const SB = JSON.stringify(path.join(ROOT, 'lib', 'sandbox.js'));

// Shared child preamble: a store rooted in a scratch dir, plus a symlinked
// directory inside it pointing at a sibling tree that holds a JSON secret.
const SETUP = `
    const fs = require('fs'), path = require('path'), os = require('os');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r11-store-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'r11-out-'));
    const base = path.join(root, 'models');
    fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.json'), JSON.stringify({ token: 'S3CRET-OUTSIDE' }));
    fs.symlinkSync(outside, path.join(base, 'link'));
    fs.writeFileSync(path.join(base, 'plain.json'), JSON.stringify({ inside: true }));
    const S = require(${STORAGE});
    const store = new S.FileStorage({ basePath: base });
`;

// ==== S1: readJson refuses the symlinked-dir escape ========================

asyncTest('S1: readJson refuses a symlinked dir inside the store (read() already did)', async () => {
    const out = _child(`${SETUP}
        let threw = false, code = null, got = null;
        try { got = store.readJson('link/secret.json'); } catch (e) { threw = true; code = e.code || e.message; }
        console.log(JSON.stringify({ threw, code, got }));`);
    if (!out.threw) return { success: false, error: 'readJson READ OUTSIDE THE STORE through a symlinked dir: ' + JSON.stringify(out.got) };
    if (!/SECURITY|VAF_PATH_BLOCKED/.test(String(out.code))) return { success: false, error: 'wrong refusal code: ' + out.code };
    return true;
});

// ==== S2: writeJson refuses the same escape ===============================

asyncTest('S2: writeJson refuses a symlinked dir (no JSON write outside the store)', async () => {
    const out = _child(`${SETUP}
        let threw = false, code = null;
        try { store.writeJson('link/pwn.json', { pwned: true }); } catch (e) { threw = true; code = e.code || e.message; }
        const wrote = fs.existsSync(path.join(outside, 'pwn.json'));
        console.log(JSON.stringify({ threw, code, wrote }));`);
    if (out.wrote) return { success: false, error: 'writeJson WROTE OUTSIDE THE STORE through a symlinked dir' };
    if (!out.threw) return { success: false, error: 'writeJson did not refuse (silently skipped instead)' };
    return true;
});

// ==== S3: the capability gate reaches readJson ============================

asyncTest('S3: configured canRead:false REFUSES readJson', async () => {
    const out = _child(`
        const sb = require(${SB});
        sb.defaultSandbox.setCapabilities({ canRead: false });
        ${SETUP}
        let threw = false, code = null, got = null;
        try { got = store.readJson('plain.json'); } catch (e) { threw = true; code = e.code || e.message; }
        console.log(JSON.stringify({ threw, code, got }));`);
    if (!out.threw) return { success: false, error: 'readJson ignored a configured canRead:false: ' + JSON.stringify(out.got) };
    if (!/STORAGE_READ_DENIED|CAPABILITY_NOT_ALLOWED/.test(String(out.code))) return { success: false, error: 'wrong refusal code: ' + out.code };
    return true;
});

// ==== S4: controls — legit path works, sibling read() still refuses =======

asyncTest('S4: readJson/writeJson still work on a legit path, and read() still refuses the link', async () => {
    const out = _child(`${SETUP}
        const got = store.readJson('plain.json');
        store.writeJson('fresh.json', { v: 41 });
        const back = store.readJson('fresh.json');
        let readThrew = false, readCode = null;
        try { store.read('link/secret.json'); } catch (e) { readThrew = true; readCode = e.code || e.message; }
        console.log(JSON.stringify({ got, back, readThrew, readCode }));`);
    if (!out.got || out.got.inside !== true) return { success: false, error: 'legit readJson broke: ' + JSON.stringify(out.got) };
    if (!out.back || out.back.v !== 41) return { success: false, error: 'legit writeJson/readJson round-trip broke: ' + JSON.stringify(out.back) };
    if (!out.readThrew) return { success: false, error: 'read() stopped refusing a symlinked dir (weakening)' };
    return true;
});

// ==== S5: prune does not fabricate an LTC for a scan that read nothing ====

asyncTest('S5: prune writes no v0.5.0/_core.json into the brain when it scanned 0 files', async () => {
    const out = _child(`
        const fs = require('fs'), path = require('path'), os = require('os');
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r11-prune-'));
        process.chdir(root);
        const brainDir = path.join(root, 'models', 'private', 'vant');
        fs.mkdirSync(path.join(brainDir, 'learnings'), { recursive: true });
        const stale = path.join(brainDir, 'learnings', 'old.md');
        fs.writeFileSync(stale, 'stale lesson');
        const old = new Date(Date.now() - 400 * 864e5);
        fs.utimesSync(stale, old, old);
        const prune = require(${PRUNE});
        (async () => {
            const r = await prune.prune({ userCtx: { sub: 'r11' }, dryRun: false, staleDays: 30 });
            const ltc = fs.existsSync(path.join(brainDir, 'v0.5.0', '_core.json'));
            console.log(JSON.stringify({ scanned: r.filesScanned, ltc }));
        })();`);
    if (out.ltc) return { success: false, error: 'prune fabricated a v0.5.0/_core.json in the brain from a 0-file scan' };
    return true;
});

// ==== main ==============================================================

(async () => {
    await _runAsync();
    console.log(`\n  Round 11 (storage): ${results.passed} passed, ${results.failed} failed`);
    process.exit(results.failed ? 1 : 0);
})();
