#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rev-mem-' + Date.now().toString(36));

/**
 * Memory revisions (vant#627).
 *
 * THE CLAIM: two writers that read the same revision cannot both land. The
 * first write applies, the second is REFUSED with a typed E_MEMORY_CONFLICT
 * that carries both versions, and the surviving row on disk is the first
 * writer's, byte for byte. A row written before the counter existed is read
 * and upgraded on the next write, not refused forever.
 *
 * DISCRIMINATING: without lib/memory-rev.js wired into state()/forget() the
 * CAS pins answer "the second write landed" and the conflict pin gets no
 * refusal at all.
 */

const brainWrite = require('../lib/brain');
const memoryRev = require('../lib/memory-rev');

const results = { passed: 0, failed: 0 };
const _asyncTests = [];

function assert(cond, msg) {
    if (!cond) throw new Error(msg || 'assertion failed');
    return true;
}

async function asyncTest(name, fn) {
    _asyncTests.push({ name, fn });
}

function pin(name, cond, detail) {
    if (cond) {
        results.passed++;
        console.log(`  ✓ ${name}`);
    } else {
        results.failed++;
        console.log(`  ✗ ${name}${detail ? ': ' + detail : ''}`);
    }
}

const stamp = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

async function rawRow(key) {
    const row = await brainWrite.load('state/' + key + '.json', { fresh: true });
    if (!row) return null;
    const raw = typeof row === 'object' && typeof row.content === 'string' ? row.content : row;
    return typeof raw === 'string' ? raw : JSON.stringify(raw);
}

// ==================== the module's own floor ====================

pin('P1 a legacy row (no rev) reads as its note revision, or 0',
    memoryRev.readRev({ revision: 4 }) === 4 && memoryRev.readRev({ value: 1 }) === 0 && memoryRev.readRev(null) === 0,
    'legacy floor is not the note revision');

pin('P2 an explicit rev wins over the note revision (one counter after the upgrade)',
    memoryRev.readRev({ rev: 7, revision: 7 }) === 7 && memoryRev.nextRev({ rev: 7, revision: 7 }) === 8);

pin('P3 isLegacy names the pre-counter row and nothing else',
    memoryRev.isLegacy({ revision: 2 }) === true && memoryRev.isLegacy({ rev: 0 }) === false && memoryRev.isLegacy(null) === false);

// ==================== the real race ====================

asyncTest('P4 two writers at rev 1: the first lands, the second is REFUSED with both versions', async () => {
    const m = require('../lib/memory');
    const s = stamp();
    const key = 'rev-race:' + s;
    await m.state(key, { body: 'initial', writers: ['seed'] }, { ttl: 600000, fresh: true });
    const seedEnv = await m.recall(key, { fresh: true, envelope: true });
    assert(seedEnv.rev === 1, 'first write must land on rev 1, got ' + seedEnv.rev);

    // Both writers hold rev 1 - the read each of them did.
    const read = seedEnv.rev;

    // Writer A lands.
    await m.state(key, { body: 'alpha', writers: ['alpha'] }, { ttl: 600000, fresh: true, expectRev: read });

    // Writer B lost the race: refused, not silently applied.
    let caught = null;
    try {
        await m.state(key, { body: 'beta', writers: ['beta'] }, { ttl: 600000, fresh: true, expectRev: read });
    } catch (e) { caught = e; }
    assert(caught, 'the second writer was silently applied (no refusal)');
    assert(caught.code === 'E_MEMORY_CONFLICT', 'expected E_MEMORY_CONFLICT, got ' + caught.code);

    const d = caught.details || {};
    assert(d.expectedRev === read, 'refusal lost the expected revision: ' + JSON.stringify(d.expectedRev));
    assert(d.actualRev === 2, 'refusal lost the stored revision: ' + JSON.stringify(d.actualRev));
    assert(d.current && d.current.value && d.current.value.body === 'alpha',
        'refusal does not carry the STORED version: ' + JSON.stringify(d.current));
    assert(d.attempted && d.attempted.value && d.attempted.value.body === 'beta',
        'refusal does not carry the REFUSED version: ' + JSON.stringify(d.attempted));
    return true;
});

asyncTest('P5 the surviving row on disk is the first writer\'s, byte for byte', async () => {
    const m = require('../lib/memory');
    const s = stamp();
    const key = 'rev-disk:' + s;
    await m.state(key, { body: 'seed' }, { ttl: 600000, fresh: true });
    await m.state(key, { body: 'winner' }, { ttl: 600000, fresh: true, expectRev: 1 });
    try {
        await m.state(key, { body: 'loser' }, { ttl: 600000, fresh: true, expectRev: 1 });
        throw new Error('the loser write was accepted');
    } catch (e) {
        if (!e.code) throw e;
        assert(e.code === 'E_MEMORY_CONFLICT', 'unexpected refusal code ' + e.code);
    }
    const disk = await rawRow(key);
    assert(typeof disk === 'string' && disk.length > 0, 'the row is not on disk at state/' + key + '.json');
    assert(disk.includes('"winner"'), 'the disk row does not carry the first writer\'s value: ' + disk);
    assert(!disk.includes('"loser"'), 'the refused write reached the disk: ' + disk);
    const stored = JSON.parse(disk);
    assert(stored.rev === 2, 'disk row rev is ' + stored.rev + ', expected 2');
    assert(stored.value && stored.value.body === 'winner', 'disk row body is ' + JSON.stringify(stored.value));
    return true;
});

asyncTest('P6 revision moves on every write, and the envelope read carries it', async () => {
    const m = require('../lib/memory');
    const s = stamp();
    const key = 'rev-count:' + s;
    const seen = [];
    for (let i = 1; i <= 3; i++) {
        await m.state(key, 'v' + i, { ttl: 600000, fresh: true });
        const env = await m.recall(key, { fresh: true, envelope: true });
        seen.push(env.rev);
    }
    assert(seen.join(',') === '1,2,3', 'rev is not monotonic: ' + seen.join(','));
    return true;
});

// ==================== the compatibility path ====================

asyncTest('P7 a pre-counter row (no rev) is READ and UPGRADED, not refused forever', async () => {
    const m = require('../lib/memory');
    const s = stamp();
    const key = 'rev-legacy:' + s;
    // A row exactly as the previous release wrote it: envelope, no rev.
    await brainWrite.write('state', key + '.json', JSON.stringify({
        value: { body: 'written before the counter' },
        expiresAt: Date.now() + 600000,
        storedAt: Date.now() - 1000
    }));
    const diskBefore = JSON.parse(await rawRow(key));
    assert(diskBefore.rev === undefined, 'the fixture row already carries a rev: ' + JSON.stringify(diskBefore));

    const read = await m.recall(key, { fresh: true, envelope: true });
    assert(read && read.body === 'written before the counter',
        'a legacy row did not read back: ' + JSON.stringify(read));
    assert(read.rev === 0 && read.legacyRevision === true,
        'a legacy row must read as rev 0 with the legacy marker: ' + JSON.stringify({ rev: read.rev, legacy: read.legacyRevision }));

    // expectRev: 0 is the honest claim for "I read a row with no counter".
    await m.state(key, { body: 'upgraded' }, { ttl: 600000, fresh: true, expectRev: 0 });
    const after = JSON.parse(await rawRow(key));
    assert(after.rev === 1, 'the upgrade did not land on rev 1: ' + JSON.stringify(after.rev));
    assert(after.value.body === 'upgraded', 'the upgrade lost the new value: ' + JSON.stringify(after.value));

    // And the next writer with the stale legacy expectation is refused.
    let caught = null;
    try {
        await m.state(key, { body: 'stale' }, { ttl: 600000, fresh: true, expectRev: 0 });
    } catch (e) { caught = e; }
    assert(caught && caught.code === 'E_MEMORY_CONFLICT', 'a stale legacy writer was accepted after the upgrade');
    return true;
});

asyncTest('P8 a legacy NOTE row (revision, no rev) upgrades forward from its revision', async () => {
    const m = require('../lib/memory');
    const s = stamp();
    const key = 'rev-legacy-note:' + s;
    await brainWrite.write('state', key + '.json', JSON.stringify({
        value: { body: 'note v3', writers: ['old-a'] },
        revision: 3,
        writers: ['old-a'],
        expiresAt: Date.now() + 600000,
        storedAt: Date.now() - 1000
    }));
    const env = await m.recall(key, { fresh: true, envelope: true });
    assert(env.rev === 3, 'a legacy note must read as its revision, got ' + env.rev);
    await m.state(key, { body: 'note v4', writers: ['new-b'] }, { ttl: 600000, fresh: true, expectRev: 3 });
    const after = JSON.parse(await rawRow(key));
    assert(after.rev === 4 && after.revision === 4,
        'the note upgrade must land rev and revision on 4: ' + JSON.stringify({ rev: after.rev, revision: after.revision }));
    return true;
});

// ==================== the delete path ====================

asyncTest('P9 a delete takes a revision: a stale writer cannot resurrect a tombstone', async () => {
    const m = require('../lib/memory');
    const s = stamp();
    const key = 'rev-delete:' + s;
    await m.state(key, { body: 'live' }, { ttl: 600000, fresh: true });
    const env = await m.recall(key, { fresh: true, envelope: true });
    assert(env.rev === 1, 'live row rev is ' + env.rev);

    await m.forget(key, { ttl: 600000, expectRev: 1, by: 'steward-1' });
    const tomb = await m.recall(key, { fresh: true, envelope: true });
    assert(tomb && tomb.deleted === true, 'the tombstone did not land: ' + JSON.stringify(tomb));
    assert(tomb.rev === 2, 'the tombstone rev is ' + tomb.rev + ', expected 2');

    let caught = null;
    try {
        await m.state(key, { body: 'resurrected' }, { ttl: 600000, fresh: true, expectRev: 1 });
    } catch (e) { caught = e; }
    assert(caught && caught.code === 'E_MEMORY_CONFLICT',
        'a writer holding the pre-delete revision resurrected the row: ' + (caught ? caught.code : 'no refusal'));
    assert(await m.recall(key, { fresh: true }) === undefined, 'the deleted row reads as live again');
    return true;
});

// ==================== misuse ====================

asyncTest('P10 expectRev must be a non-negative integer (typed, not coerced)', async () => {
    const m = require('../lib/memory');
    const s = stamp();
    const key = 'rev-bad:' + s;
    for (const bad of ['1', -1, 1.5, null]) {
        let caught = null;
        try {
            await m.state(key, 'x', { ttl: 600000, expectRev: bad });
        } catch (e) { caught = e; }
        assert(caught && caught.code === 'MEMORY_INPUT_INVALID',
            'expectRev ' + JSON.stringify(bad) + ' was accepted or misrefused: ' + (caught ? caught.code : 'no refusal'));
    }
    assert(await m.recall(key, { fresh: true }) === undefined, 'a refused write left a row behind');
    return true;
});

// ==================== controls ====================

asyncTest('P11 control: a write with NO expectRev keeps last-wins (every pre-627 caller)', async () => {
    const m = require('../lib/memory');
    const s = stamp();
    const key = 'rev-control:' + s;
    await m.state(key, 'first', { ttl: 600000, fresh: true });
    await m.state(key, 'second', { ttl: 600000, fresh: true });
    const env = await m.recall(key, { fresh: true, envelope: true });
    assert(env.body === 'second' && env.rev === 2,
        'the no-expectRev path changed shape: ' + JSON.stringify({ body: env.body, rev: env.rev }));
    return true;
});

(async () => {
    for (const { name, fn } of _asyncTests) {
        try {
            await fn();
            results.passed++;
            console.log(`  ✓ ${name}`);
        } catch (e) {
            results.failed++;
            console.log(`  ✗ ${name}: ${e.message}`);
        }
    }
    console.log(`\n=== memory revisions: ${results.passed} passed, ${results.failed} failed ===`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
