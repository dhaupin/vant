#!/usr/bin/env node
/**
 * Memory keys are OPAQUE (v0.8.6 issue #902 finding 2).
 *
 * THE DEFECT, measured on a packed 0.8.6 install:
 *
 *   $ vant memory state shift/status amber
 *   Stored: shift/status
 *   $ vant memory recall shift/status
 *   (not found)
 *   $ ls models/private/<brain>/state | grep shift
 *   shiftstatus.json~223f058a78231b4034b50ef5303407e3.md
 *
 * The WRITE was correct: brain.write(category, key) maps the key to exactly one
 * file name (lib/storage/keymap), so the bytes were on disk, sealed and
 * complete. The READ was wrong: recall composed 'state/' + key + '.json' and
 * brain.load() SPLITS a slash composite into path SEGMENTS, so the reader
 * looked in a `state/shift/` directory that was never created. One key, two
 * mappings: a key containing '/' could be written and never read back. The
 * same key also made recall blind to the row for every guard that reads it
 * first (revision CAS, the durable-standing refusal), and `vant learn a/b/c`
 * lost its document the same way (the fileKey half is one key, not a path).
 *
 * A second, worse shape shared the root cause: `vant memory state .. x` printed
 * "Stored: .." and exited 0 while the storage layer had REFUSED the write
 * ('a/../b' too) - a refusal reported as success. Nothing reached the disk.
 *
 * THE RULE. A key never becomes a path segment unchecked. Memory reads rows by
 * the (category, key) PAIR the write used (brain.readRow), so the key mapping is
 * applied exactly once on both sides, and a `..` segment is refused with an
 * error that says why instead of being rewritten or swallowed.
 *
 * DISCRIMINATION. Against the pre-fix tree (git stash lib/ bin/), P2/P3/P4/P5/
 * P6/P7/P8 fail and P1/P9/P10 hold both ways (the plain-key control, the
 * disk-name check and the CLI usage control). Say it in the pin, not in a claim.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { scratchBrain } = require('./scratch-brain');

const BRAIN = scratchBrain('mem-opaque');
const ROOT = path.resolve(__dirname, '..');
const LONG_KEY = 'k'.repeat(120);        // over the 100-char storage cap
const PRE_FIX_NAME = 'shiftstatus.json~223f058a78231b4034b50ef5303407e3.md';
// The exact file name the PRE-FIX writer produced for the key 'shift/status'
// (captured from a packed 0.8.6 tarball). Recovery proof for P8.

const pins = [];
const pin = (name, fn) => pins.push({ name, fn });

function brainPathOf() {
    // VANT_BRAIN pins the brain NAME; resolve it the way the libs do.
    const b = require('../lib/brain');
    return b.getBrainPath();
}

function stateDir() {
    return path.join(brainPathOf(), 'state');
}

function newMemory() {
    const { Memory } = require('../lib/memory');
    return new Memory({ brain: BRAIN });
}

function cli(args, env = {}) {
    return spawnSync(process.execPath, [path.join(ROOT, 'bin/memory.js'), ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 60000,
        env: { ...process.env, VANT_BRAIN: BRAIN, VANT_BRAIN_QUIET: '1', VANT_GATE_QUIET: '1', ...env }
    });
}

pin('P1 plain key round-trips (control: nothing about the fix may break the common case)', async () => {
    const mem = newMemory();
    const wrote = await mem.state('plainkey', 'green');
    assert.strictEqual(wrote.persisted, undefined, 'a plain key persists without a refusal');
    assert.strictEqual(await mem.recall('plainkey'), 'green');
    assert.ok(fs.readdirSync(stateDir()).includes('plainkey.json.md'), 'plain key keeps its historical file name');
});

pin('P2 a key containing "/" is written AND read back (the finding)', async () => {
    const mem = newMemory();
    const wrote = await mem.state('shift/status', 'amber');
    assert.strictEqual(wrote.persisted, undefined, 'the slash key persisted');
    const onDisk = fs.readdirSync(stateDir()).filter((f) => f.startsWith('shiftstatus'));
    assert.strictEqual(onDisk.length, 1, 'the key is stored as ONE file name: ' + JSON.stringify(onDisk));
    // A FRESH instance reads the disk: the same instance would answer from its
    // in-process cache and grade the cache, not the read path (pre-fix that is
    // exactly how the loss hid - a warm process "remembered" the row).
    assert.strictEqual(await newMemory().recall('shift/status'), 'amber', 'a cold read must find the row the write landed');
});

pin('P3 a slash key overwrite sees the prior row (the CAS/durable guards read it first)', async () => {
    const mem = newMemory();
    // Pins share one scratch brain, so this key is its own namespace.
    await mem.state('cas/row', 'amber');
    const first = await mem.stateRevision('cas/row');
    await mem.state('cas/row', 'red');
    assert.strictEqual(await mem.recall('cas/row'), 'red', 'the second write is last-wins on the SAME row');
    const second = await mem.stateRevision('cas/row');
    assert.strictEqual(second.rev, first.rev + 1, 'the revision moved, so the prior row was READ, not missed');
});

pin('P4 a durable slash row cannot be silently downgraded by a TTL write', async () => {
    const mem = newMemory();
    await mem.state('standing/row', { fact: 'member' }, { durable: true });
    let refused = null;
    try {
        await mem.state('standing/row', { fact: 'lapsed' });
    } catch (e) { refused = e; }
    assert.ok(refused, 'a default TTL write over standing must refuse (the guard reads the prior row first)');
    assert.strictEqual(refused.code, 'MEMORY_INPUT_INVALID');
    const row = await mem.recall('standing/row');
    assert.deepStrictEqual(row, { fact: 'member' }, 'standing survived the refused downgrade');
});

pin('P5 a key with TWO slashes round-trips through learn (fileKey stays ONE key)', async () => {
    const mem = newMemory();
    await mem.learn('a/b/c', 'deep document');
    assert.strictEqual(await newMemory().query('a/b/c'), 'deep document', 'learn a/b/c must read back what it wrote (cold read)');
    await mem.learn('proj/notes', 'one slash');
    assert.strictEqual(await newMemory().query('proj/notes'), 'one slash', 'the documented category/key form still works');
});

pin('P6 (control) a long key over the 100-char cap round-trips: hashed for storage, never truncated', async () => {
    const mem = newMemory();
    await mem.state(LONG_KEY, 'longval');
    assert.strictEqual(await newMemory().recall(LONG_KEY), 'longval');
    const names = fs.readdirSync(stateDir()).filter((f) => f.startsWith('kkk'));
    assert.strictEqual(names.length, 1);
    assert.ok(names[0].includes('~'), 'an over-cap key is stored under its readable prefix plus a hash: ' + names[0]);
});

pin('P7 a ".." segment is REFUSED with a reason (never rewritten, never silently collapsed)', async () => {
    const mem = newMemory();
    for (const bad of ['..', 'a/../b', '.']) {
        let err = null;
        try { await mem.state(bad, 'x'); } catch (e) { err = e; }
        assert.ok(err, 'key ' + JSON.stringify(bad) + ' must refuse');
        assert.strictEqual(err.code, 'VAF_PATH_BLOCKED', 'typed refusal for ' + JSON.stringify(bad));
        assert.match(err.message, /opaque/i, 'the refusal says WHY (keys are opaque storage names)');
    }
    let learnErr = null;
    try { await mem.learn('../evil', 'x'); } catch (e) { learnErr = e; }
    assert.ok(learnErr && learnErr.code === 'VAF_PATH_BLOCKED', 'a traversal learn key refuses too');
    const written = fs.readdirSync(stateDir()).filter((f) => f.startsWith('..') || f.includes('evil'));
    assert.deepStrictEqual(written, [], 'nothing landed on disk for a refused key');
});

pin('P8 a row written by the PRE-FIX writer is readable by its key (no migration needed)', async () => {
    const mem = newMemory();
    // The pre-fix writer mapped 'shift/status' to this exact name; only the read
    // was broken. Write the row the old build left behind (plaintext envelope)
    // and read it through today's API.
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.writeFileSync(path.join(stateDir(), PRE_FIX_NAME),
        JSON.stringify({ value: 'amber', expiresAt: null, storedAt: 1, rev: 1 }));
    assert.strictEqual(await mem.recall('shift/status'), 'amber',
        'a pre-fix row is recovered, not lost: the bytes were always on disk');
});

pin('P9 the CLI reports a refused write as a failure (exit 1, stderr), never "Stored:"', async () => {
    const refused = cli(['state', 'a/../b', 'x']);
    assert.notStrictEqual(refused.status, 0, 'a refused state write must exit non-zero, got ' + refused.status);
    assert.ok(!/Stored:/.test(refused.stdout || ''), 'stdout must not claim the row was stored: ' + JSON.stringify(refused.stdout));
    assert.match(refused.stderr || '', /NOT stored|path segment/i, 'stderr names the refusal');

    const ok = cli(['state', 'cli/slash', 'value']);
    assert.strictEqual(ok.status, 0, 'a legal write still succeeds: ' + (ok.stderr || ''));
    const read = cli(['recall', 'cli/slash']);
    assert.strictEqual((read.stdout || '').trim(), 'value', 'and the CLI reads it back in ANOTHER process');
});

pin('P10 usage control: a missing value is a usage error, not a write', async () => {
    const r = cli(['state', 'k']);
    assert.strictEqual(r.status, 2, 'usage error exit 2');
    assert.match(r.stderr || '', /Missing key or value/);
});

(async () => {
    let passed = 0;
    const failed = [];
    for (const p of pins) {
        try {
            await p.fn();
            console.log('  ✓ ' + p.name);
            passed++;
        } catch (e) {
            console.error('  ✗ ' + p.name + ': ' + (e && e.message));
            failed.push(p.name);
        }
    }
    console.log('\n=== memory key opacity: ' + passed + ' passed, ' + failed.length + ' failed ===');
    if (failed.length) process.exitCode = 1;
})();
