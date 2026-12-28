#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
'use strict';

/**
 * Known-gaps memory CAS residual (T1187-VANT-SQ1MC).
 *
 * THE DEFECT: checked memory writes (`expectRev`) read the row, compared the
 * revision and wrote it back with no cross-process lock. Two peers on one host
 * could both read rev 1, both pass the check and both land; the last writer
 * silently erased the first. A failed learn() document write also left its
 * revision row advanced.
 *
 * THE LAW pinned here:
 *   - checked state(), forget(), learn() and resolveConflict() hold the house
 *     cross-process mutex (lib/lock.js, pathFor('memory-cas', ...)) around
 *     re-read -> assertExpect -> write;
 *   - racing child processes get exactly one winner and one E_MEMORY_CONFLICT,
 *     and the loser's value never reaches disk;
 *   - a failed learn() document write restores the prior revision row so the
 *     revision does not advance;
 *   - a stale lock is taken over and released; a refusal and validation failure
 *     release the lock too (no leaked .locks file);
 *   - no-expectRev writes stay last-wins (covered by tests/memory-rev.test.js
 *     P11 and tests/memory-conflict.test.js C3).
 *
 * DISCRIMINATING: the child-process races patch brain.write to pause after the
 * prior read. Without the lock both children read rev 1 and both succeed;
 * with it one waits, reads rev 2 and gets E_MEMORY_CONFLICT. The failed-write
 * pin fails on the pre-lock learn() because the reserved rev stayed at 1.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = require('./scratch-brain').scratchBrain('kg-mem-cas-' + Date.now().toString(36));

const brain = require(path.join(ROOT, 'lib', 'brain'));
const hash = require(path.join(ROOT, 'lib', 'hash'));
const lock = require(path.join(ROOT, 'lib', 'lock'));
const memoryMod = require(path.join(ROOT, 'lib', 'memory'));
const { spawnCollect } = require('./_child');

let passed = 0;
let failed = 0;
async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + ((e && e.message) || e));
    }
}

const stamp = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

function assertNoLocks(context) {
    const entries = lock.files().entries;
    assert.strictEqual(entries.length, 0,
        (context || 'operation') + ' left lock file(s): ' + entries.map((e) => e.name).join(', '));
}

async function diskState(key) {
    const row = await brain.load('state/' + key + '.json', { fresh: true });
    if (!row) return null;
    const raw = (row && typeof row === 'object' && typeof row.content === 'string') ? row.content : row;
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

async function diskDoc(key) {
    const parts = key.split('/');
    const category = parts[0] || 'learnings';
    const fileKey = parts.slice(1).join('/') || 'default.md';
    const row = await brain.load(category + '/' + fileKey.replace(/\.md$/, ''), { fresh: true });
    return row && typeof row.content === 'string' ? row.content : null;
}

function parseChild(stdout, stderr) {
    const m = /RESULT:(\{.*\})/.exec(stdout || '');
    if (!m) throw new Error('child printed no RESULT: ' + JSON.stringify(stdout) + ' | ' + JSON.stringify(stderr));
    return JSON.parse(m[1]);
}

/**
 * Spawn two real children with the same script. Each child sets VANT_MEM_CAS_VALUE
 * from its own env and pauses its first brain.write by 350ms AFTER the prior
 * read - so a tree without the lock lets both pass the check.
 */
async function raceChildren(script, values) {
    const runs = values.map((value, i) => spawnCollect(process.execPath, ['-e', script], {
        cwd: ROOT,
        env: Object.assign({}, process.env, { VANT_MEM_CAS_VALUE: value }),
        timeoutMs: 30000,
        label: 'memory-cas-race-' + i
    }));
    const outputs = await Promise.all(runs);
    return outputs.map((r) => parseChild(r.stdout, r.stderr));
}

function stateRaceScript(key, expectedRev) {
    return [
        '(async () => {',
        '  const ROOT = ' + JSON.stringify(ROOT) + ';',
        '  const brain = require(ROOT + "/lib/brain");',
        '  const origWrite = brain.write;',
        '  let delayed = false;',
        '  brain.write = async (...args) => {',
        '    if (!delayed) { delayed = true; await new Promise((r) => setTimeout(r, 350)); }',
        '    return origWrite.apply(brain, args);',
        '  };',
        '  const m = require(ROOT + "/lib/memory").memory;',
        '  const value = { body: process.env.VANT_MEM_CAS_VALUE };',
        '  try {',
        '    await m.state(' + JSON.stringify(key) + ', value, { ttl: 600000, expectRev: ' + expectedRev + ' });',
        '    console.log("RESULT:" + JSON.stringify({ ok: true, value: value.body }));',
        '  } catch (e) {',
        '    console.log("RESULT:" + JSON.stringify({ ok: false, code: e && e.code, value: value.body }));',
        '  }',
        '  process.exit(0);',
        '})().catch((e) => { console.error("CHILD-FAIL:" + ((e && e.stack) || e)); process.exit(1); });'
    ].join('\n');
}

function learnRaceScript(key, expectedRev) {
    return [
        '(async () => {',
        '  const ROOT = ' + JSON.stringify(ROOT) + ';',
        '  const brain = require(ROOT + "/lib/brain");',
        '  const origWrite = brain.write;',
        '  let delayed = false;',
        '  brain.write = async (...args) => {',
        '    if (!delayed) { delayed = true; await new Promise((r) => setTimeout(r, 350)); }',
        '    return origWrite.apply(brain, args);',
        '  };',
        '  const m = require(ROOT + "/lib/memory").memory;',
        '  const value = process.env.VANT_MEM_CAS_VALUE;',
        '  try {',
        '    await m.learn(' + JSON.stringify(key) + ', value, { ttl: 600000, expectRev: ' + expectedRev + ' });',
        '    console.log("RESULT:" + JSON.stringify({ ok: true, value }));',
        '  } catch (e) {',
        '    console.log("RESULT:" + JSON.stringify({ ok: false, code: e && e.code, value }));',
        '  }',
        '  process.exit(0);',
        '})().catch((e) => { console.error("CHILD-FAIL:" + ((e && e.stack) || e)); process.exit(1); });'
    ].join('\n');
}

(async () => {
    console.log('\nMEMORY CHECKED-WRITE LOCKS (T1187-VANT-SQ1MC)\n');

    await pin('M1 two processes racing checked state() get one winner and one E_MEMORY_CONFLICT', async () => {
        const m = new memoryMod.Memory();
        await m._ready;
        const key = 'kgcas-state:' + stamp();
        await m.state(key, { body: 'seed' }, { ttl: 600000, fresh: true });
        const results = await raceChildren(stateRaceScript(key, 1), ['alpha-' + stamp(), 'beta-' + stamp()]);
        const winners = results.filter((r) => r.ok);
        const losers = results.filter((r) => !r.ok);
        assert.strictEqual(winners.length, 1, 'expected exactly one winner, got ' + JSON.stringify(results));
        assert.strictEqual(losers.length, 1, 'expected exactly one loser, got ' + JSON.stringify(results));
        assert.strictEqual(losers[0].code, 'E_MEMORY_CONFLICT', 'loser refused with wrong code: ' + JSON.stringify(losers[0]));
        const row = await diskState(key);
        assert(row && row.rev === 2, 'final rev is ' + (row && row.rev) + ', expected 2');
        assert.strictEqual(row.value.body, winners[0].value, 'disk value is not the winner; winner=' + winners[0].value + ' disk=' + JSON.stringify(row.value));
        assert(!JSON.stringify(row).includes(losers[0].value), 'the loser value reached disk: ' + JSON.stringify(row));
        assertNoLocks('state race');
    });

    await pin('M2 two processes racing checked learn() get one winner and one E_MEMORY_CONFLICT', async () => {
        const m = new memoryMod.Memory();
        await m._ready;
        const key = 'kgcas-learn/doc-' + stamp();
        await m.learn(key, 'seed', { ttl: 600000, expectRev: 0 });
        const results = await raceChildren(learnRaceScript(key, 1), ['alpha-' + stamp(), 'beta-' + stamp()]);
        const winners = results.filter((r) => r.ok);
        const losers = results.filter((r) => !r.ok);
        assert.strictEqual(winners.length, 1, 'expected exactly one winner, got ' + JSON.stringify(results));
        assert.strictEqual(losers.length, 1, 'expected exactly one loser, got ' + JSON.stringify(results));
        assert.strictEqual(losers[0].code, 'E_MEMORY_CONFLICT', 'loser refused with wrong code: ' + JSON.stringify(losers[0]));
        assert.strictEqual(await diskDoc(key), winners[0].value, 'document is not the winner content');
        const rev = await m.learnRev(key);
        assert(rev.rev === 2, 'learn revision is ' + JSON.stringify(rev) + ', expected 2');
        assertNoLocks('learn race');
    });

    await pin('M3 a failed learn() document write does not advance the revision', async () => {
        const m = new memoryMod.Memory();
        await m._ready;
        const key = 'kgcas-fail/doc-' + stamp();
        const [category, fileKey] = key.split('/');
        const origWrite = brain.write;
        let failedOnce = false;
        brain.write = async (cat, file, ...rest) => {
            if (cat === category && file === fileKey && !failedOnce) {
                failedOnce = true;
                throw new Error('simulated disk full');
            }
            return origWrite.call(brain, cat, file, ...rest);
        };
        let caught = null;
        try {
            await m.learn(key, 'v1-' + stamp(), { ttl: 600000, expectRev: 0 });
        } catch (e) {
            caught = e;
        } finally {
            brain.write = origWrite;
        }
        assert(caught && /simulated disk full/.test(String(caught.message)), 'failed document write did not surface: ' + (caught && caught.message));
        const after = await m.learnRev(key);
        assert(after.rev === 0 && after.legacy === true,
            'failed write advanced the learn revision: ' + JSON.stringify(after));
        assert.strictEqual(await diskDoc(key), null, 'failed write left document content on disk');
        assertNoLocks('failed learn write');
        const retried = await m.learn(key, 'v1-ok', { ttl: 600000, expectRev: 0 });
        assert(retried && retried.rev === 1, 'retry after rollback did not land at rev 1: ' + JSON.stringify(retried));
        assert.strictEqual(await diskDoc(key), 'v1-ok');
    });

    await pin('M4 a stale checked-write lock is taken over, released, and the write lands', async () => {
        const m = new memoryMod.Memory();
        await m._ready;
        const key = 'kgcas-stale:' + stamp();
        await m.state(key, { body: 'seed' }, { ttl: 600000, fresh: true });
        const lockPath = lock.pathFor('memory-cas', hash.sha256(key).slice(0, 32), { brain: m._getBrainName() });
        fs.mkdirSync(path.dirname(lockPath), { recursive: true });
        fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, at: 0 }), { mode: 0o600 });
        const old = new Date(Date.now() - 60000);
        fs.utimesSync(lockPath, old, old);
        await m.state(key, { body: 'after-stale' }, { ttl: 600000, fresh: true, expectRev: 1 });
        const row = await diskState(key);
        assert(row && row.rev === 2 && row.value.body === 'after-stale', 'stale takeover write did not land: ' + JSON.stringify(row));
        assertNoLocks('stale takeover');
    });

    await pin('M5 a conflict refusal and a validation refusal both release the lock', async () => {
        const m = new memoryMod.Memory();
        await m._ready;
        const key = 'kgcas-release:' + stamp();
        await m.state(key, { body: 'seed' }, { ttl: 600000, fresh: true });
        let conflict = null;
        try { await m.state(key, { body: 'stale' }, { ttl: 600000, expectRev: 99 }); } catch (e) { conflict = e; }
        assert(conflict && conflict.code === 'E_MEMORY_CONFLICT', 'stale rev did not conflict: ' + (conflict && conflict.code));
        assertNoLocks('conflict refusal');
        let invalid = null;
        try { await m.state(key, { body: 'bad' }, { ttl: 600000, expectRev: 'not-a-number' }); } catch (e) { invalid = e; }
        assert(invalid && invalid.code === 'MEMORY_INPUT_INVALID', 'bad expectRev did not refuse typed: ' + (invalid && invalid.code));
        assertNoLocks('validation refusal');
    });

    await pin('M6 resolveConflict takes and releases the same checked-write lock', async () => {
        const m = new memoryMod.Memory();
        await m._ready;
        const key = 'kgcas-resolve:' + stamp();
        await m.state(key, { body: 'stored' }, { ttl: 600000, fresh: true });
        const resolved = await m.resolveConflict(key, { keep: 'current', resolvedBy: 'pin-operator' });
        assert(resolved && resolved.rev === 2, 'resolveConflict did not take rev 2: ' + JSON.stringify(resolved));
        assertNoLocks('resolveConflict');
    });

    console.log('\n=== memory checked-write locks: ' + passed + ' passed, ' + failed + ' failed ===');
    console.log('scratch brain: ' + SCRATCH);
    process.exit(failed > 0 ? 1 : 0);
})();
