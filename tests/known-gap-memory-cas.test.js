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
 *
 * (T1192-VANT-0Q2WS) CRASH RECOVERY pins M7-M12: a checked learn() write
 * persists a write-ahead intent before reserving the revision. A child that
 * exits after the reservation but before the document write leaves the
 * revision one ahead of the document; memory.recover() (and the next checked
 * write for the key) rolls it back. A child that exits after the document
 * write but before clearing the intent recovers forward. Corrupt intents are
 * reported without stopping other rows; a live lock is skipped; CLI exit
 * codes and unchecked-write silence are pinned.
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

// (T1192-VANT-0Q2WS) Intent helpers for the crash-recovery pins.
function learnPathParts(key) {
    const parts = key.split('/');
    return { category: parts[0] || 'learnings', fileKey: parts.slice(1).join('/') || 'default.md' };
}
function revStoreKeyFor(key) {
    const { category, fileKey } = learnPathParts(key);
    return 'learn-rev.' + hash.sha256(category + '/' + fileKey).slice(0, 32);
}
function intentStoreKeyFor(key) {
    const { category, fileKey } = learnPathParts(key);
    return 'learn-intent.' + hash.sha256(category + '/' + fileKey).slice(0, 32);
}
async function diskIntent(key) {
    const row = await brain.load('state/' + intentStoreKeyFor(key) + '.json', { fresh: true });
    if (!row) return null;
    const raw = (row && typeof row === 'object' && typeof row.content === 'string') ? row.content : row;
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
}
/**
 * Spawn a child that dies inside a checked learn() write: mode 'before-doc'
 * exits after the revision reservation but before brain.write lands the
 * document; mode 'after-doc' writes the document then exits before the intent
 * is cleared.
 */
function crashLearnScript(key, content, expectedRev, mode) {
    const { category, fileKey } = learnPathParts(key);
    const lines = [
        '(async () => {',
        '  const ROOT = ' + JSON.stringify(ROOT) + ';',
        '  const brain = require(ROOT + "/lib/brain");',
        '  const origWrite = brain.write;',
        '  brain.write = async (category, fileKey, ...rest) => {',
        '    const isDoc = category === ' + JSON.stringify(category) + ' && fileKey === ' + JSON.stringify(fileKey) + ';'
    ];
    if (mode === 'before-doc') {
        lines.push('    if (isDoc) process.exit(99);');
        lines.push('    return origWrite(category, fileKey, ...rest);');
    } else {
        lines.push('    const out = await origWrite(category, fileKey, ...rest);');
        lines.push('    if (isDoc) process.exit(98);');
        lines.push('    return out;');
    }
    lines.push(
        '  };',
        '  const m = require(ROOT + "/lib/memory").memory;',
        '  await m.learn(' + JSON.stringify(key) + ', ' + JSON.stringify(content) + ', { ttl: 600000, expectRev: ' + expectedRev + ' });',
        '  process.exit(0);',
        '})().catch((e) => { console.error("CHILD-FAIL:" + ((e && e.stack) || e)); process.exit(1); });'
    );
    return lines.join('\n');
}

async function runCrash(script, expectedExitCode) {
    try {
        await spawnCollect(process.execPath, ['-e', script], {
            cwd: ROOT, env: process.env, timeoutMs: 30000, label: 'memory-cas-crash'
        });
    } catch (e) {
        assert(!e.timedOut, 'crash child timed out');
        assert.strictEqual(e.code, expectedExitCode,
            'crash child exited ' + e.code + ' (signal ' + e.signal + '), expected ' + expectedExitCode + ': ' + e.stderr);
        return;
    }
    assert.fail('crash child exited 0 unexpectedly');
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

    await pin('M7 process death after reservation and before the document write rolls back via recover()', async () => {
        const m = new memoryMod.Memory();
        await m._ready;
        const key = 'kgcas-crash/doc-' + stamp();
        await m.learn(key, 'v1-seed', { ttl: 600000, expectRev: 0 });
        await runCrash(crashLearnScript(key, 'v2-crash', 1, 'before-doc'), 99);
        // Residue: the reservation landed (rev 2) while the document is still v1.
        const before = await m.learnRev(key);
        assert.strictEqual(before.rev, 2, 'expected reserved rev 2 after crash, got ' + JSON.stringify(before));
        assert.strictEqual(await diskDoc(key), 'v1-seed', 'document must still be the prior bytes after pre-doc crash');
        const intentBefore = await diskIntent(key);
        assert(intentBefore && intentBefore.schema === 'vant.memory-cas-intent/1' && intentBefore.newRev === 2,
            'write-ahead intent not persisted before the reservation: ' + JSON.stringify(intentBefore));
        const report = await m.recover();
        assert(report.scanned >= 1 && report.rolledBack >= 1 && report.errors.length === 0,
            'recover did not roll back the interrupted write: ' + JSON.stringify(report));
        const after = await m.learnRev(key);
        assert(after.rev === 1 && after.legacy !== true,
            'revision was not rolled back to 1: ' + JSON.stringify(after));
        assert.strictEqual(await diskDoc(key), 'v1-seed', 'rollback must not change the prior document');
        const intentAfter = await diskIntent(key);
        assert(intentAfter && intentAfter.cleared === true, 'intent was not cleared after recovery: ' + JSON.stringify(intentAfter));
        assertNoLocks('crash rollback');
        const retried = await m.learn(key, 'v2-ok', { ttl: 600000, expectRev: 1 });
        assert(retried && retried.rev === 2, 'retry after recovery did not land at rev 2: ' + JSON.stringify(retried));
        assert.strictEqual(await diskDoc(key), 'v2-ok');
        const clean = await m.recover();
        assert.strictEqual(clean.scanned, 0, 'cleared intent was scanned again: ' + JSON.stringify(clean));
    });

    await pin('M8 process death after the document write and before intent clear recovers forward', async () => {
        const m = new memoryMod.Memory();
        await m._ready;
        const key = 'kgcas-crash/doc-fwd-' + stamp();
        await m.learn(key, 'v1-seed', { ttl: 600000, expectRev: 0 });
        await runCrash(crashLearnScript(key, 'v2-crash-after', 1, 'after-doc'), 98);
        assert.strictEqual(await diskDoc(key), 'v2-crash-after', 'document bytes should have landed before the crash');
        const before = await m.learnRev(key);
        assert.strictEqual(before.rev, 2, 'expected reserved rev 2 after post-doc crash, got ' + JSON.stringify(before));
        const intentBefore = await diskIntent(key);
        assert(intentBefore && intentBefore.cleared !== true, 'intent should still be pending: ' + JSON.stringify(intentBefore));
        const report = await m.recover();
        assert(report.scanned >= 1 && report.completed >= 1 && report.rolledBack === 0 && report.errors.length === 0,
            'recover did not complete the forward write: ' + JSON.stringify(report));
        const after = await m.learnRev(key);
        assert.strictEqual(after.rev, 2, 'forward recovery must keep rev 2: ' + JSON.stringify(after));
        assert.strictEqual(await diskDoc(key), 'v2-crash-after');
        const intentAfter = await diskIntent(key);
        assert(intentAfter && intentAfter.cleared === true, 'intent was not cleared after forward recovery: ' + JSON.stringify(intentAfter));
        assertNoLocks('crash forward');
        const next = await m.learn(key, 'v3-ok', { ttl: 600000, expectRev: 2 });
        assert(next && next.rev === 3, 'next checked write after forward recovery failed: ' + JSON.stringify(next));
    });

    await pin('M9 the next checked learn() heals its own crash residue automatically', async () => {
        const m = new memoryMod.Memory();
        await m._ready;
        const key = 'kgcas-crash/doc-auto-' + stamp();
        await m.learn(key, 'v1-seed', { ttl: 600000, expectRev: 0 });
        await runCrash(crashLearnScript(key, 'v2-crash', 1, 'before-doc'), 99);
        assert.strictEqual((await m.learnRev(key)).rev, 2, 'residue not present before automatic heal');
        const wrote = await m.learn(key, 'v2-auto', { ttl: 600000, expectRev: 1 });
        assert(wrote && wrote.rev === 2, 'automatic heal + checked write did not land at rev 2: ' + JSON.stringify(wrote));
        assert.strictEqual(await diskDoc(key), 'v2-auto');
        const intent = await diskIntent(key);
        assert(intent && intent.cleared === true, 'intent not cleared after automatic heal: ' + JSON.stringify(intent));
        assertNoLocks('automatic heal');
    });

    await pin('M10 a corrupt intent is reported without stopping recovery of other rows', async () => {
        const m = new memoryMod.Memory();
        await m._ready;
        const goodKey = 'kgcas-crash/doc-good-' + stamp();
        await m.learn(goodKey, 'v1-seed', { ttl: 600000, expectRev: 0 });
        await runCrash(crashLearnScript(goodKey, 'v2-crash', 1, 'before-doc'), 99);
        const corruptKey = 'kgcas-crash/doc-corrupt-' + stamp();
        const corruptStore = intentStoreKeyFor(corruptKey);
        await brain.write('state', corruptStore + '.json', '{not valid json');
        const report = await m.recover();
        assert(report.errors.some((e) => e.intent === corruptStore), 'corrupt intent not reported: ' + JSON.stringify(report));
        assert(report.rolledBack >= 1, 'valid intent was not recovered beside the corrupt one: ' + JSON.stringify(report));
        const goodAfter = await m.learnRev(goodKey);
        assert.strictEqual(goodAfter.rev, 1, 'valid key was not rolled back: ' + JSON.stringify(goodAfter));
        // Clear the corrupt row so later pins see a clean brain (the scratch brain is removed on exit).
        await brain.write('state', corruptStore + '.json', JSON.stringify({ schema: 'vant.memory-cas-intent/1', cleared: true }));
    });

    await pin('M11 vant memory recover --json runs recovery and refuses unknown flags (exit 2)', async () => {
        const m = new memoryMod.Memory();
        await m._ready;
        const key = 'kgcas-crash/doc-cli-' + stamp();
        await m.learn(key, 'v1-seed', { ttl: 600000, expectRev: 0 });
        await runCrash(crashLearnScript(key, 'v2-crash', 1, 'before-doc'), 99);
        const out = await spawnCollect(process.execPath, [path.join(ROOT, 'bin', 'memory.js'), 'recover', '--json'], {
            cwd: ROOT, env: process.env, timeoutMs: 30000, label: 'memory-recover-cli'
        });
        const parsed = JSON.parse(String(out.stdout || '').trim().split('\n').pop());
        assert(parsed.rolledBack >= 1 && parsed.errors.length === 0,
            'CLI recover did not roll back the crash residue: ' + JSON.stringify(parsed));
        assert.strictEqual((await m.learnRev(key)).rev, 1, 'CLI recover did not restore rev 1');
        let usageErr = null;
        try {
            await spawnCollect(process.execPath, [path.join(ROOT, 'bin', 'memory.js'), 'recover', '--bogus'], {
                cwd: ROOT, env: process.env, timeoutMs: 30000, label: 'memory-recover-bad-flag'
            });
        } catch (e) { usageErr = e; }
        assert(usageErr && usageErr.code === 2, 'unknown recover flag did not exit 2: ' + (usageErr && usageErr.code));
    });

    await pin('M12 recover skips a key whose live checked-write lock is held; unchecked learn leaves no intent', async () => {
        const m = new memoryMod.Memory();
        await m._ready;
        const key = 'kgcas-crash/doc-locked-' + stamp();
        await m.learn(key, 'v1-seed', { ttl: 600000, expectRev: 0 });
        await runCrash(crashLearnScript(key, 'v2-crash', 1, 'before-doc'), 99);
        const lockPath = lock.pathFor('memory-cas', hash.sha256(revStoreKeyFor(key)).slice(0, 32), { brain: m._getBrainName() });
        let releaseHolder = null;
        const holder = lock.withLock(lockPath, () => new Promise((resolve) => { releaseHolder = resolve; }), {
            staleMs: 10000, graceMs: 2000, waitMs: 0, failMode: 'closed', body: { token: 'pin-holder' }
        });
        await new Promise((r) => setTimeout(r, 30));
        const skipped = await m.recover();
        assert(skipped.skipped >= 1 && skipped.rolledBack === 0 && skipped.errors.length === 0,
            'live lock was not skipped: ' + JSON.stringify(skipped));
        assert.strictEqual((await m.learnRev(key)).rev, 2, 'skipped recovery must not change the row');
        releaseHolder();
        await holder;
        const healed = await m.recover();
        assert(healed.rolledBack >= 1 && healed.errors.length === 0, 'recover after lock release failed: ' + JSON.stringify(healed));
        assert.strictEqual((await m.learnRev(key)).rev, 1);
        const uncheckedKey = 'kgcas-crash/doc-unchecked-' + stamp();
        await m.learn(uncheckedKey, 'no-cas');
        assert.strictEqual(await diskIntent(uncheckedKey), null, 'unchecked learn must not create an intent row');
        assertNoLocks('live lock skip and unchecked');
    });

    console.log('\n=== memory checked-write locks: ' + passed + ' passed, ' + failed + ' failed ===');
    console.log('scratch brain: ' + SCRATCH);
    process.exit(failed > 0 ? 1 : 0);
})();
