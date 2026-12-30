#!/usr/bin/env node
/**
 * T1222-VANT-DJK0N pins: `vant memory clear` truth gap.
 *
 * THE DEFECT. `vant memory clear` printed only `Cleared` and did not await
 * `memory.clear()`. `memory.clear()` cleared the semantic rows and the
 * in-process cache, but persisted state rows and learned documents stayed
 * readable. Help, API and MCP descriptions said "Clear all", while
 * `clearType('state')` intentionally keeps the persisted state row (P12 of
 * tests/memory-provenance.test.js).
 *
 * THE FIX. Full `clear()` now clears the local memory stores it owns:
 * semantic experiences, persisted state rows, learned documents and the
 * semantic/state/learn caches. `clearType('state')` still drops the cache only
 * and keeps the row. `bin/memory.js` awaits clear(), reports real counts, and
 * exits 1 with an error instead of printing `Cleared` when a persist failed.
 *
 * PINS:
 *   C1  In-process clear() removes semantic rows, state rows and learned docs
 *       from the same instance and from a fresh instance; counts are real.
 *       Fails pre-fix (state/doc readable, documents count missing).
 *   C2  clearType('state') still clears the cache and keeps the persisted row.
 *   C3  CLI `vant memory clear` awaits clear() and reports counts; state and
 *       learned doc are gone from fresh reads. Fails pre-fix.
 *   C4  CLI refuses unknown arguments with exit 2 before clearing anything.
 *   C5  A failed persist is reported as exit 1 + stderr error, never `Cleared`.
 *   C6  CLI help names the real scope (state rows, learned documents, caches).
 *
 * Run: node tests/wave-v16-memory-clear.test.js
 */

'use strict';

const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const VANT_BIN = path.join(ROOT, 'bin', 'vant.js');
const MEMORY_BIN = path.join(ROOT, 'bin', 'memory.js');
const SCRATCH = 'v16-clear-' + process.pid;
const FAIL_BRAIN = SCRATCH + '-fail';
require('./scratch-brain').scratchBrain(SCRATCH);

const sandbox = require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox;
if (typeof sandbox.setCapabilities === 'function') {
    sandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true });
}

const { Memory } = require(path.join(ROOT, 'lib', 'memory'));
const brain = require(path.join(ROOT, 'lib', 'brain'));

const cleanup = [];
function tempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

const CLEAN_ENV = (() => {
    const env = Object.assign({}, process.env, {
        VANT_GATE_STRICT: '0',
        VANT_GATE_QUIET: '1',
        VANT_BRAIN_QUIET: '1'
    });
    for (const k of ['VANT_BRAIN', 'VANT_AGENT_ID', 'MODEL_PATH', 'VANT_BRAIN_PATH', 'VANT_STORAGE_PATH', 'VANT_ALLOW_SCRATCH_BRAIN']) {
        delete env[k];
    }
    return env;
})();

function run(bin, args, cwd, brainName) {
    const env = Object.assign({}, CLEAN_ENV, { VANT_BRAIN: brainName });
    return cp.spawnSync(process.execPath, [bin].concat(args), {
        cwd,
        env,
        encoding: 'utf8',
        timeout: 60000
    });
}

function cliBrain(dir, name) {
    fs.mkdirSync(path.join(dir, 'models', 'private', name), { recursive: true });
}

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

(async () => {
    console.log('\nT1222-VANT-DJK0N memory clear truth\n');

    await pin('C1 clear() wipes semantic rows, state rows and learned docs durably', async () => {
        const m = new Memory();
        await m.remember('clear-sem-' + process.pid, { fact: 'semantic row' });
        await m.state('clear-st-' + process.pid, { fact: 'state row' });
        await m.learn('notes/clear-doc-' + process.pid, '# learned body');

        assert.strictEqual((await m.recall('clear-st-' + process.pid, { fresh: true })).fact, 'state row');
        assert.strictEqual(await m.query('notes/clear-doc-' + process.pid), '# learned body');

        // Runtime brain folders are not learned documents: clear must keep them.
        const rootBefore = brain.getBrainPath();
        fs.mkdirSync(path.join(rootBefore, 'stream'), { recursive: true });
        fs.mkdirSync(path.join(rootBefore, 'audit'), { recursive: true });
        fs.writeFileSync(path.join(rootBefore, 'stream', 'keep-event.md'), 'stream event');
        fs.writeFileSync(path.join(rootBefore, 'audit', 'logger.md'), 'audit row');

        const cleared = await m.clear();
        assert.strictEqual(cleared.cleared, true, 'clear did not report cleared: ' + JSON.stringify(cleared));
        assert.strictEqual(cleared.persisted, true, 'clear did not persist: ' + JSON.stringify(cleared));
        assert.ok(cleared.semantic >= 1, 'semantic count missing: ' + JSON.stringify(cleared));
        assert.strictEqual(cleared.state, 1, 'state count wrong: ' + JSON.stringify(cleared));
        assert.strictEqual(cleared.documents, 1, 'document count wrong: ' + JSON.stringify(cleared));

        assert.strictEqual(await m.recall('clear-st-' + process.pid), undefined, 'same-instance state still readable');
        assert.strictEqual(await m.query('notes/clear-doc-' + process.pid), null, 'same-instance doc still readable');

        const fresh = new Memory();
        await fresh._ready;
        assert.strictEqual(fresh.experiences.length, 0, 'fresh instance still saw semantic rows');
        assert.strictEqual(await fresh.recall('clear-st-' + process.pid, { fresh: true }), undefined, 'fresh instance state still readable');
        assert.strictEqual(await fresh.query('notes/clear-doc-' + process.pid), null, 'fresh instance doc still readable');

        const root = brain.getBrainPath();
        const stateDir = path.join(root, 'state');
        const stateFiles = fs.existsSync(stateDir)
            ? fs.readdirSync(stateDir).filter((f) => f.endsWith('.md'))
            : [];
        assert.strictEqual(stateFiles.length, 0, 'state rows still on disk: ' + JSON.stringify(stateFiles));
        const notesDir = path.join(root, 'notes');
        const noteFiles = fs.existsSync(notesDir)
            ? fs.readdirSync(notesDir).filter((f) => f.endsWith('.md'))
            : [];
        assert.strictEqual(noteFiles.length, 0, 'learned docs still on disk: ' + JSON.stringify(noteFiles));
        assert.strictEqual(fs.readFileSync(path.join(root, 'stream', 'keep-event.md'), 'utf8'), 'stream event',
            'clear wiped a stream runtime document');
        assert.strictEqual(fs.readFileSync(path.join(root, 'audit', 'logger.md'), 'utf8'), 'audit row',
            'clear wiped an audit runtime document');
    });

    await pin('C2 clearType(state) drops the cache only and keeps the persisted row', async () => {
        const m = new Memory();
        const key = 'clear-type-' + process.pid;
        await m.state(key, { kept: true });
        const res = await m.clearType('state');
        assert.strictEqual(res.cleared, 'state');
        assert.strictEqual(m._cache.size, 0, 'clearType(state) left its cache entries behind');
        const fresh = new Memory();
        const back = await fresh.recall(key, { fresh: true });
        assert.ok(back && back.kept === true, 'clearType(state) deleted the persisted state row: ' + JSON.stringify(back));
        await fresh.clear();
    });

    await pin('C3 CLI clear awaits the wipe and reports real counts', async () => {
        const dir = tempDir('vant-v16-clear-cli-');
        cliBrain(dir, 'vant');
        let r = run(VANT_BIN, ['memory', 'state', 'cli-st', 'cli-state-value'], dir, 'vant');
        assert.strictEqual(r.status, 0, 'state write failed: ' + (r.stderr || '').slice(0, 200));
        r = run(VANT_BIN, ['memory', 'learn', 'notes/cli-doc', 'cli learned body'], dir, 'vant');
        assert.strictEqual(r.status, 0, 'learn write failed: ' + (r.stderr || '').slice(0, 200));

        r = run(VANT_BIN, ['memory', 'clear'], dir, 'vant');
        assert.strictEqual(r.status, 0, 'clear exited ' + r.status + ': ' + (r.stderr || '').slice(0, 300));
        assert.ok(/Cleared:/.test(r.stdout || ''), 'clear message was not truthful: ' + JSON.stringify(r.stdout));
        assert.ok(/1 state row\(s\)/.test(r.stdout || ''), 'clear did not report the state count: ' + JSON.stringify(r.stdout));
        assert.ok(/1 learned document\(s\)/.test(r.stdout || ''), 'clear did not report the document count: ' + JSON.stringify(r.stdout));

        const recall = run(VANT_BIN, ['memory', 'recall', 'cli-st'], dir, 'vant');
        assert.strictEqual(recall.status, 0);
        assert.strictEqual(recall.stdout.trim(), '(not found)', 'CLI state row survived clear: ' + JSON.stringify(recall.stdout));
        const query = run(VANT_BIN, ['memory', 'query', 'notes/cli-doc'], dir, 'vant');
        assert.strictEqual(query.status, 0);
        assert.strictEqual(query.stdout.trim(), '(not found)', 'CLI learned doc survived clear: ' + JSON.stringify(query.stdout));

        const root = path.join(dir, 'models', 'private', 'vant');
        assert.strictEqual(fs.readdirSync(path.join(root, 'state')).filter((f) => f.endsWith('.md')).length, 0);
        assert.strictEqual(fs.readdirSync(path.join(root, 'notes')).filter((f) => f.endsWith('.md')).length, 0);
    });

    await pin('C4 CLI clear refuses unknown arguments with exit 2 before clearing', async () => {
        const dir = tempDir('vant-v16-clear-arg-');
        cliBrain(dir, 'vant');
        let r = run(VANT_BIN, ['memory', 'state', 'keep-st', 'keep-value'], dir, 'vant');
        assert.strictEqual(r.status, 0);
        r = run(VANT_BIN, ['memory', 'clear', '--bogus'], dir, 'vant');
        assert.strictEqual(r.status, 2, 'clear --bogus exited ' + r.status);
        assert.ok(/Unknown option: --bogus/.test(r.stderr || ''), 'refusal missing: ' + JSON.stringify(r.stderr));
        const recall = run(VANT_BIN, ['memory', 'recall', 'keep-st'], dir, 'vant');
        assert.strictEqual(recall.stdout.trim(), 'keep-value', 'refused clear still deleted the state row');
    });

    await pin('C5 failed persist exits 1 and never prints Cleared', async () => {
        // In-process verdict: block the memory directory with a plain file.
        await new Promise((resolve) => {
            require('./scratch-brain').scratchBrain(FAIL_BRAIN);
            resolve();
        });
        const failRoot = path.join(ROOT, 'models', 'private', FAIL_BRAIN);
        fs.mkdirSync(failRoot, { recursive: true });
        try { fs.rmSync(path.join(failRoot, 'memory'), { recursive: true, force: true }); } catch (_e) { /* fresh */ }
        fs.writeFileSync(path.join(failRoot, 'memory'), 'not a directory');
        const m = new Memory({ brain: FAIL_BRAIN });
        const verdict = await m.clear();
        assert.strictEqual(verdict.cleared, true);
        assert.strictEqual(verdict.persisted, false, 'blocked clear claimed persisted: ' + JSON.stringify(verdict));
        assert.ok(Array.isArray(verdict.errors) && verdict.errors.length > 0, 'failed clear carried no errors');

        // CLI verdict: the same blocker on a throwaway project brain.
        const dir = tempDir('vant-v16-clear-fail-');
        const root = path.join(dir, 'models', 'private', 'vant');
        fs.mkdirSync(path.join(root, 'state'), { recursive: true });
        fs.mkdirSync(path.join(root, 'notes'), { recursive: true });
        fs.writeFileSync(path.join(root, 'state', 'st.json.md'), JSON.stringify({ value: 'x', storedAt: Date.now() }));
        fs.writeFileSync(path.join(root, 'notes', 'doc.md'), 'doc body');
        fs.writeFileSync(path.join(root, 'memory'), 'not a directory');
        const r = run(VANT_BIN, ['memory', 'clear'], dir, 'vant');
        assert.strictEqual(r.status, 1, 'failed clear exited ' + r.status + ': ' + (r.stdout || '') + (r.stderr || ''));
        assert.ok(!/Cleared:/.test(r.stdout || ''), 'failed clear printed success: ' + JSON.stringify(r.stdout));
        assert.ok(/did not persist all stores/.test(r.stderr || ''), 'failed clear had no error on stderr: ' + JSON.stringify(r.stderr));
    });

    await pin('C6 CLI help names the real clear scope', async () => {
        const dir = tempDir('vant-v16-clear-help-');
        const r = run(MEMORY_BIN, ['--help'], dir, 'vant');
        assert.strictEqual(r.status, 0);
        assert.ok(/semantic rows, state rows, learned documents and caches/.test(r.stdout || ''),
            'help does not name the real scope: ' + JSON.stringify((r.stdout || '').slice(0, 400)));
    });

    for (const fn of cleanup) fn();
    console.log(`\n  Passed:  ${passed}`);
    console.log(`  Failed:  ${failed}`);
    if (failures.length) console.log('  ' + failures.join('\n  '));
    process.exit(failed > 0 ? 1 : 0);
})().catch((e) => {
    for (const fn of cleanup) fn();
    console.error('wave-v16 memory clear harness error:', e && e.stack ? e.stack : e);
    process.exit(1);
});
