#!/usr/bin/env node
/**
 * Roster save coalescing tests (passes 293 + 294)
 *
 * The roster is a whole-snapshot write: after the cross-process merge the only
 * correct thing to write is _agents itself, read under the lock. So a burst of
 * mutations used to queue one lock acquisition and one full write PER mutation,
 * and every write but the last was obsolete before it started - pure waste, and
 * each one a chance to lose the race it never needed to run.
 *
 * pipestruct's rule for this is `abort` on a coalescible plan: the superseded
 * write becomes a CANCELLATION, and the caller makes the stop real. There are
 * two windows a save can be superseded in, and both are pinned here:
 *
 *   pass 293  QUEUE ENTRY - before the lock. The stop is a lock never acquired.
 *   pass 294  LOCK WAIT   - while waiting for a contended lock. The stop is a
 *                           body that returns without writing. The body is
 *                           synchronous, so this is the LAST instant a save can
 *                           be cancelled: once _mergeRosterNewcomers runs, no
 *                           other JS can run before the write.
 *
 * Contract pinned:
 *   1. A save superseded at queue entry never takes the lock.
 *   2. A save superseded while waiting for a contended lock takes it and skips
 *      the WRITE - one write per burst either way.
 *   3. A contended save with no newer save still writes (the skip is not spurious).
 *   4. A skip never clears _dirty: the mutation has not landed yet, and pass 116
 *      paid for that flag already.
 *   5. A cancelled save reports the NEWEST save's verdict - a refusal there is
 *      the cancelled caller's refusal too (terminate/prune surface it).
 *   6. Serial saves are untouched: every one of them writes.
 *   7. The last state wins on disk, and flushAgents() drains clean.
 *
 * Run: node tests/agents-save-coalesce.test.js
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };
let _chain = Promise.resolve();

function test(name, fn) {
    _chain = _chain.then(() => Promise.resolve().then(fn).then(ok => {
        if (ok === true || (ok && ok.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${(ok && ok.error) || 'failed'}`);
        }
    }).catch(e => {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }));
}

console.log('\n🧷 ROSTER SAVE COALESCING TESTS (passes 293 + 294)\n');

const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
sandbox.setScopes(['read', 'write', 'spawn']);
sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canSpawn: true });

const lock = require(path.join(ROOT, 'lib', 'lock'));   // the ONE acquire/release implementation internal.js uses
const Storage = require(path.join(ROOT, 'lib', 'storage', 'file'));
const internal = require(path.join(ROOT, 'lib', 'agents', 'internal'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The lock and the roster write are the two units of work this pass removes, so
// the suite counts both. `holdBefore` models a lock held by another process.
const realWithLock = lock.withLock;
let acquisitions = 0;
let holdBefore = 0;
lock.withLock = async function counted(file, fn, options) {
    acquisitions++;
    if (holdBefore > 0) await sleep(holdBefore);
    return realWithLock.call(this, file, fn, options);
};

// FileStorage.write is synchronous (internal.js calls it without await), so this
// wrapper is too - a write is either counted whole or not at all.
const rosterFile = internal._getAgentStoreFile();
const realWrite = Storage.FileStorage.prototype.write;
let writes = 0;
Storage.FileStorage.prototype.write = function countedWrite(file, data) {
    if (String(file).endsWith(rosterFile)) writes++;
    return realWrite.call(this, file, data);
};

// The suite writes to the real roster, so it puts it back.
const original = new Map(internal._loadAgents());
function restoreRoster() {
    internal._agents.clear();
    for (const [id, agent] of original) internal._agents.set(id, agent);
    return internal._saveAgents();
}

let seq = 0;
function put(label) {
    const id = `coalesce-${process.pid}-${++seq}`;
    internal._agents.set(id, { id, name: label, role: 'editor', state: 'idle', created: Date.now() });
    return id;
}

const onDisk = () => new Map(JSON.parse(internal._getAgentStore().read(rosterFile)));

test('a burst of saves acquires the lock once, writes once, cancels the rest', async () => {
    acquisitions = 0; writes = 0;
    put('burst');
    const outcomes = await Promise.all([
        internal._saveAgents(), internal._saveAgents(), internal._saveAgents(),
        internal._saveAgents(), internal._saveAgents(), internal._saveAgents()
    ]);
    const cancelled = outcomes.filter(o => o && o.cancelled);
    if (acquisitions !== 1) return { error: `expected 1 lock acquisition, saw ${acquisitions}` };
    if (writes !== 1) return { error: `expected 1 roster write, saw ${writes}` };
    if (cancelled.length !== 5) return { error: `expected 5 cancellations, saw ${cancelled.length}` };
    if (!cancelled.every(o => o.superseded === true)) return { error: 'a cancellation did not say superseded' };
    if (!outcomes.some(o => o && o.ok && !o.cancelled)) return { error: 'no save reported the write' };
    return true;
});

test('the last state wins on disk after a burst', async () => {
    const id = put('last-writer');
    await Promise.all([internal._saveAgents(), internal._saveAgents(), internal._saveAgents()]);
    if (!onDisk().has(id)) return { error: 'the last mutation is not on disk' };
    return true;
});

test('a save that waited for a contended lock still writes when nothing superseded it', async () => {
    acquisitions = 0; writes = 0;
    holdBefore = 60;
    const id = put('contended-alone');
    const out = await internal._saveAgents();
    holdBefore = 0;
    if (out.cancelled) return { error: 'a contended save with no newer save was cancelled' };
    if (writes !== 1) return { error: `expected 1 roster write, saw ${writes}` };
    if (!onDisk().has(id)) return { error: 'the contended mutation did not reach disk' };
    return true;
});

test('a save superseded while waiting for the lock skips the write', async () => {
    acquisitions = 0; writes = 0;
    holdBefore = 60;                        // the lock is held elsewhere; A waits
    const first = internal._saveAgents();
    await sleep(10);                        // A is inside the wait now
    const id = put('superseded-in-wait');
    const second = internal._saveAgents();  // B supersedes A before A's body runs
    holdBefore = 0;
    const [a, b] = await Promise.all([first, second]);
    if (writes !== 1) return { error: `expected 1 roster write for the burst, saw ${writes}` };
    if (!a.cancelled) return { error: 'the superseded save reported a write it never made' };
    if (b.cancelled) return { error: 'the newest save was cancelled' };
    if (!onDisk().has(id)) return { error: 'the newer mutation did not reach disk' };
    return true;
});

test('a skip never clears _dirty: the mutation is still queued for a retry', async () => {
    // A is superseded in the wait, then the save that owns the mutation is
    // REFUSED. Nothing landed, so _dirty must still be set - flushAgents()
    // saves only when it is, and pass 116 is the receipt for clearing it early.
    acquisitions = 0; writes = 0;
    holdBefore = 60;
    const first = internal._saveAgents();
    await sleep(10);
    put('skip-then-refused');
    const refusing = async () => ({ ok: false, reason: 'held by another process', aborted: true });
    const restoreLock = lock.withLock;
    lock.withLock = refusing;               // stays installed until B's body runs
    const second = internal._saveAgents();
    holdBefore = 0;
    const [a, b] = await Promise.all([first, second]);
    lock.withLock = restoreLock;
    if (writes !== 0) return { error: `nothing should have written, saw ${writes}` };
    if (a.ok !== false || b.ok !== false) return { error: 'a refused save did not report the refusal' };
    if (!a.cancelled) return { error: 'the superseded save was not reported as cancelled' };
    await internal.flushAgents();          // only saves when _dirty survived
    if (writes !== 1) return { error: 'the skip cleared _dirty and killed the retry path' };
    return true;
});

test('serial saves are untouched: every one of them writes', async () => {
    acquisitions = 0; writes = 0;
    for (let i = 0; i < 3; i++) {
        put('serial-' + i);
        const out = await internal._saveAgents();
        if (out.cancelled) return { error: 'a serial save was cancelled' };
    }
    if (acquisitions !== 3) return { error: `expected 3 lock acquisitions, saw ${acquisitions}` };
    if (writes !== 3) return { error: `expected 3 roster writes, saw ${writes}` };
    return true;
});

test('a cancelled save reports the newest save refusal, not a success', async () => {
    // The lock says the roster is held elsewhere. The burst's newest save
    // refuses; the cancelled ones must not read as success - terminate/prune
    // surface E_SAVE_REFUSED from exactly this value.
    const failing = async () => ({ ok: false, reason: 'held by another process', aborted: true });
    const restoreLock = lock.withLock;
    lock.withLock = failing;
    try {
        const outcomes = await Promise.all([
            internal._saveAgents(), internal._saveAgents(), internal._saveAgents()
        ]);
        const refused = outcomes.filter(o => o && o.ok === false);
        if (refused.length !== 3) return { error: `expected 3 refusals, saw ${refused.length}` };
        if (!outcomes.every(o => o.reason === 'held by another process')) return { error: 'the refusal reason was lost' };
        return true;
    } finally {
        lock.withLock = restoreLock;
    }
});

test('flushAgents drains a burst and leaves nothing dirty', async () => {
    writes = 0;
    put('flush');
    internal._saveAgents().catch(() => {});
    internal._saveAgents().catch(() => {});
    await internal.flushAgents();
    const out = await internal._saveAgents();   // nothing queued behind it: it must write
    if (out.cancelled) return { error: 'a save after the drain was cancelled' };
    if (writes < 2) return { error: `the drain wrote ${writes} time(s)` };
    if (!onDisk().has([...internal._agents.keys()].pop())) return { error: 'the drained state is not on disk' };
    return true;
});

_chain.then(async () => {
    lock.withLock = realWithLock;
    Storage.FileStorage.prototype.write = realWrite;
    await restoreRoster();
    console.log(`\n${results.failed === 0 ? '✅' : '❌'} ${results.passed} passed, ${results.failed} failed\n`);
    process.exit(results.failed === 0 ? 0 : 1);
});
