#!/usr/bin/env node
/**
 * T1218-VANT-BFN1G pins: silent memory key collisions (red-team, high).
 *
 * THE DEFECT. The shared storage sanitizer mapped distinct keys that differ
 * only in stripped characters (and keys past the 50-char category / 100-char
 * fileKey caps) onto the same file, so a later write silently overwrote an
 * earlier row. Repro from the finding: `remember 'st:key' AAA`, then
 * `remember 'st*key' BBB`, then recall `'st:key'` returned BBB; `learn
 * 'red/key' A` and `learn 'red?key' B` both wrote `red/key.md`.
 *
 * THE FIX. `lib/storage/keymap.js`: plain names inside the caps map unchanged;
 * any lossy or over-cap input gets a readable sanitized prefix plus `~<hash
 * of the raw input>` before the trailing extension. `~` never appears in a
 * plain name, so the two spaces cannot overlap. Reads fall back to the old
 * sanitized path so stored rows written before the fix stay readable.
 *
 * PINS:
 *   K1  state `st:key` and `st*key` stay distinct across fresh reads. Fails
 *       pre-fix (recall `st:key` returns BBB).
 *   K2  100-char fileKey truncation no longer collides. Fails pre-fix.
 *   K3  learn `red/key` vs `red/key?` (category/fileKey stripping) stay
 *       distinct. Fails pre-fix (both resolve to red/key.md).
 *   K4  50-char category truncation stays distinct and readable. Fails
 *       pre-fix (write truncates the dir, read cannot find it).
 *   K5  CLI end to end: fresh `bin/memory.js` processes (the engine behind
 *       `vant remember` / `vant learn`) recall each key's own value. Fails
 *       pre-fix.
 *   K6  pre-fix rows remain readable through the legacy path, both in
 *       BrainStorage and through a fresh memory recall. Fails if the fix
 *       broke old data.
 *   K7  plain keys keep their exact old file path (no needless renames).
 *
 * Run: node tests/wave-v15-key-collision.test.js
 */

'use strict';

const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = 'v15-keys-' + process.pid;
require('./scratch-brain').scratchBrain(SCRATCH);

const sandbox = require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox;
if (typeof sandbox.setCapabilities === 'function') {
    sandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true });
}

const { BrainStorage } = require(path.join(ROOT, 'lib', 'storage', 'brain'));
const memory = require(path.join(ROOT, 'lib', 'memory'));
const brain = require(path.join(ROOT, 'lib', 'brain'));

const cleanup = [];
function tempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function runMemory(args, cwd) {
    return cp.spawnSync(process.execPath, [path.join(ROOT, 'bin', 'memory.js')].concat(args), {
        cwd,
        env: Object.assign({}, process.env, { VANT_BRAIN: 'vant', VANT_GATE_STRICT: '0', VANT_GATE_QUIET: '1' }),
        encoding: 'utf8',
        timeout: 30000
    });
}

(async () => {
    let passed = 0, failed = 0;
    const failures = [];
    async function pin(name, fn) {
        try {
            await fn();
            passed++;
            console.log('  \u2713 ' + name);
        } catch (e) {
            failed++;
            const detail = String((e && e.message) || e).split('\n')[0];
            failures.push(name + ': ' + detail);
            console.log('  \u2717 ' + name + ': ' + detail);
        }
    }

    console.log('\nT1218-VANT-BFN1G memory key collisions\n');

    await pin('K1 state keys st:key and st*key do not overwrite each other', async () => {
        await memory.state('st:key', 'AAA');
        await memory.state('st*key', 'BBB');
        const a = await memory.recall('st:key', { fresh: true });
        const b = await memory.recall('st*key', { fresh: true });
        assert.strictEqual(a, 'AAA', 'recall st:key returned ' + JSON.stringify(a));
        assert.strictEqual(b, 'BBB', 'recall st*key returned ' + JSON.stringify(b));
    });

    await pin('K2 keys past the 100-char fileKey cap do not collide', async () => {
        const k1 = 'trunc-' + 'k'.repeat(100) + 'A';
        const k2 = 'trunc-' + 'k'.repeat(100) + 'B';
        await memory.state(k1, 'FIRST');
        await memory.state(k2, 'SECOND');
        const a = await memory.recall(k1, { fresh: true });
        const b = await memory.recall(k2, { fresh: true });
        assert.strictEqual(a, 'FIRST', 'recall first over-cap key returned ' + JSON.stringify(a));
        assert.strictEqual(b, 'SECOND', 'recall second over-cap key returned ' + JSON.stringify(b));
    });

    await pin('K3 learn red/key and red/key? stay distinct', async () => {
        await memory.learn('red/key', 'A');
        await memory.learn('red/key?', 'B');
        const a = await memory.recall('red/key', { fresh: true });
        const b = await memory.recall('red/key?', { fresh: true });
        assert.strictEqual(a, 'A', 'recall red/key returned ' + JSON.stringify(a));
        assert.strictEqual(b, 'B', 'recall red/key? returned ' + JSON.stringify(b));
    });

    await pin('K4 categories past the 50-char cap stay distinct and readable', async () => {
        const c1 = 'cat-' + 'c'.repeat(50) + 'A';
        const c2 = 'cat-' + 'c'.repeat(50) + 'B';
        await memory.learn(c1 + '/shared', 'CAT-ONE');
        await memory.learn(c2 + '/shared', 'CAT-TWO');
        const a = await memory.recall(c1 + '/shared', { fresh: true });
        const b = await memory.recall(c2 + '/shared', { fresh: true });
        assert.strictEqual(a, 'CAT-ONE', 'recall first over-cap category returned ' + JSON.stringify(a));
        assert.strictEqual(b, 'CAT-TWO', 'recall second over-cap category returned ' + JSON.stringify(b));
    });

    await pin('K5 CLI fresh processes keep remember/learn keys distinct', async () => {
        const dir = tempDir('vant-v15-cli-');
        fs.mkdirSync(path.join(dir, 'models', 'private', 'vant'), { recursive: true });

        let r = runMemory(['state', 'st:key', 'AAA'], dir);
        assert.strictEqual(r.status, 0, 'state st:key exited ' + r.status + ': ' + (r.stderr || '').slice(0, 200));
        r = runMemory(['state', 'st*key', 'BBB'], dir);
        assert.strictEqual(r.status, 0, 'state st*key exited ' + r.status + ': ' + (r.stderr || '').slice(0, 200));

        let recallA = runMemory(['recall', 'st:key'], dir);
        let recallB = runMemory(['recall', 'st*key'], dir);
        assert.strictEqual(recallA.status, 0, 'recall st:key exited ' + recallA.status);
        assert.strictEqual(recallB.status, 0, 'recall st*key exited ' + recallB.status);
        assert.strictEqual(recallA.stdout.trim(), 'AAA', 'CLI recall st:key returned ' + JSON.stringify(recallA.stdout.trim()));
        assert.strictEqual(recallB.stdout.trim(), 'BBB', 'CLI recall st*key returned ' + JSON.stringify(recallB.stdout.trim()));

        r = runMemory(['learn', 'red/key', 'A'], dir);
        assert.strictEqual(r.status, 0, 'learn red/key exited ' + r.status + ': ' + (r.stderr || '').slice(0, 200));
        r = runMemory(['learn', 'red/key?', 'B'], dir);
        assert.strictEqual(r.status, 0, 'learn red/key? exited ' + r.status + ': ' + (r.stderr || '').slice(0, 200));

        const learnA = runMemory(['recall', 'red/key'], dir);
        const learnB = runMemory(['recall', 'red/key?'], dir);
        assert.strictEqual(learnA.status, 0, 'recall red/key exited ' + learnA.status);
        assert.strictEqual(learnB.status, 0, 'recall red/key? exited ' + learnB.status);
        assert.strictEqual(learnA.stdout.trim(), 'A', 'CLI recall red/key returned ' + JSON.stringify(learnA.stdout.trim()));
        assert.strictEqual(learnB.stdout.trim(), 'B', 'CLI recall red/key? returned ' + JSON.stringify(learnB.stdout.trim()));
    });

    await pin('K6 legacy sanitized rows stay readable (BrainStorage and memory recall)', async () => {
        const base = tempDir('vant-v15-legacy-');
        fs.mkdirSync(path.join(base, 'state'), { recursive: true });
        fs.writeFileSync(path.join(base, 'state', 'stkey.json.md'), 'OLD-ROW');
        const storage = new BrainStorage({ basePath: base });
        assert.strictEqual(storage.get('state', 'st:key.json.md'), 'OLD-ROW', 'BrainStorage did not read the legacy row');
        assert.strictEqual(storage.has('state', 'st:key.json.md'), true, 'BrainStorage.has missed the legacy row');

        // New writes land on the collision-free path and win over the legacy row.
        storage.write('state', 'st:key.json.md', 'NEW-ROW');
        assert.strictEqual(storage.get('state', 'st:key.json.md'), 'NEW-ROW', 'new write did not win after legacy fallback');

        // Learn-layout legacy row (legacy/key.md was the old landing for
        // legacy/key?). Use a key this suite never wrote collision-free, so
        // the legacy row is the only source.
        const brainDir = brain.getBrainPath();
        const legacyLearn = path.join(brainDir, 'legacy', 'key.md');
        fs.mkdirSync(path.dirname(legacyLearn), { recursive: true });
        fs.writeFileSync(legacyLearn, 'LEGACY-LEARN');
        const learned = await memory.recall('legacy/key?', { fresh: true });
        assert.strictEqual(learned, 'LEGACY-LEARN', 'memory recall did not read the legacy learn row: ' + JSON.stringify(learned));

        // State-layout legacy row written pre-fix for old:key.
        const legacyState = path.join(brainDir, 'state', 'oldkey.json.md');
        fs.mkdirSync(path.dirname(legacyState), { recursive: true });
        fs.writeFileSync(legacyState, JSON.stringify({
            value: 'LEGACY-STATE', expiresAt: Date.now() + 60000, storedAt: Date.now(), rev: 1
        }));
        const recalled = await memory.recall('old:key', { fresh: true });
        assert.strictEqual(recalled, 'LEGACY-STATE', 'memory recall did not read the legacy state row: ' + JSON.stringify(recalled));
    });

    await pin('K7 plain keys keep their exact old file path', async () => {
        const base = tempDir('vant-v15-plain-');
        const storage = new BrainStorage({ basePath: base });
        storage.write('red', 'key.md', 'PLAIN');
        assert.strictEqual(fs.existsSync(path.join(base, 'red', 'key.md')), true, 'plain key path changed');
        assert.strictEqual(storage.get('red', 'key.md'), 'PLAIN', 'plain key did not read back');
    });

    for (const fn of cleanup.reverse()) {
        try { fn(); } catch (e) { /* cleanup is best-effort */ }
    }
    console.log('\n=== wave v15 key collision: ' + passed + ' passed, ' + failed + ' failed ===');
    if (failures.length) for (const f of failures) console.log('  FAILED: ' + f);
    process.exit(failed ? 1 : 0);
})();
