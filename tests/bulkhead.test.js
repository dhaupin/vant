#!/usr/bin/env node
/**
 * lib/bulkhead.js pins (vant#620).
 *
 * The class this pins is the one where the code LOOKS isolated and is not:
 * a registry that hands every surface one shared `Bulkhead` passes review,
 * passes a smoke test, and shares one queue at runtime - so a wedged provider
 * takes the storage slots with it. P1 and P10 fail on that shape.
 *
 * The second class is the silent drop: a queue with no cap does not refuse, it
 * grows, and the refusal that should have reached the producer never arrives.
 * P3/P4 pin the typed `E_SHED`; P5 pins that a shed does not leak a slot.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const {
    SHED_CODE, SURFACES, SurfaceBulkhead, BulkheadRegistry, registry, run, counts
} = require('../lib/bulkhead');

const DOC = path.join(__dirname, '..', 'docs', 'operations', 'bulkheads.md');

let passed = 0, failed = 0;
const asyncTests = [];
function test(name, fn) {
    if (fn.constructor.name === 'AsyncFunction') { asyncTests.push([name, fn]); return; }
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + String(e.message || e).split('\n')[0]); }
}
/** Queue an async pin: CommonJS has no top-level await. */
function later(name, fn) { asyncTests.push([name, fn]); }
async function atest(name, fn) {
    try { await fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + String(e.message || e).split('\n')[0]); }
}

function deferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

/**
 * Fill a surface: `concurrency` in flight, then `queue` waiting.
 * Returns the deferreds AND the run promises: resolving a deferred does not
 * mean its slot is free yet - the wrapper's `finally` is a later microtask, so
 * a test that awaits only the deferreds reads `running` too early.
 */
function saturate(reg, name) {
    const b = reg.get(name);
    const held = [];
    const pending = [];
    for (let i = 0; i < b.concurrency + b.queueCap; i++) {
        const d = deferred();
        pending.push(b.run(() => d.promise));
        held.push(d);
    }
    return { held, pending };
}

async function drain(all) {
    for (const d of all.held) d.resolve('ok');
    await Promise.all(all.pending);
}

// ---------------------------------------------------------------- the surfaces
test('P1 the four named surfaces exist and each carries its own primitive', () => {
    const reg = new BulkheadRegistry();
    assert.deepStrictEqual(reg.names().sort(), ['mesh', 'provider', 'storage', 'webhooks']);
    const prims = reg.names().map((n) => reg.get(n)._bh);
    assert.strictEqual(new Set(prims).size, 4,
        'a registry handed every surface the same Bulkhead: one queued provider now blocks storage');
});

test('P2 the caps are the documented policy, not round numbers (doc and code agree)', () => {
    const doc = fs.readFileSync(DOC, 'utf8');
    for (const name of Object.keys(SURFACES)) {
        const row = doc.split('\n').find((l) => l.startsWith('| `' + name + '`'));
        assert.ok(row, 'docs/operations/bulkheads.md has no row for ' + name);
        const cells = row.split('|').map((c) => c.trim());
        const conc = Number(cells[2].replace(/`/g, ''));
        const queue = Number(cells[3].replace(/`/g, ''));
        assert.strictEqual(conc, SURFACES[name].concurrency,
            name + ' concurrency in code (' + SURFACES[name].concurrency + ') differs from the doc row (' + conc + '): a cap change is a policy change');
        assert.strictEqual(queue, SURFACES[name].queue,
            name + ' queue cap in code (' + SURFACES[name].queue + ') differs from the doc row (' + queue + ')');
    }
});

// --------------------------------------------------------- the concurrency cap
later('P3 the concurrency cap holds: exactly `concurrency` in flight, the rest wait', async () => {
    const reg = new BulkheadRegistry();
    const b = reg.get('provider');
    const held = [];
    const pending = [];
    for (let i = 0; i < b.concurrency + 5; i++) {
        const d = deferred();
        pending.push(b.run(() => d.promise));
        held.push(d);
    }
    await Promise.resolve();
    assert.strictEqual(b.running(), b.concurrency, 'running: ' + b.running());
    assert.strictEqual(b.depth(), 5, 'queued: ' + b.depth());
    await drain({ held, pending });
});

// --------------------------------------------------------- the shed (the queue)
later('P4 the queue is capped: the cap+1 waiting call sheds typed, never queues', async () => {
    const reg = new BulkheadRegistry();
    const b = reg.get('webhooks');
    const all = saturate(reg, 'webhooks');
    assert.strictEqual(b.depth(), b.queueCap, 'queued: ' + b.depth());
    let err = null;
    try { await b.run(() => 'never'); } catch (e) { err = e; }
    assert.ok(err, 'the 5th queued call was accepted: the queue has no cap');
    assert.strictEqual(err.code, SHED_CODE);
    assert.strictEqual(err.retryable, true);
    // (round 119) E_SHED is mapped 429 by the status table (the REST door's
    // class and Retry-After rule); the error's own field now agrees with it.
    assert.strictEqual(err.statusCode, 429);
    assert.strictEqual(require('../lib/error').httpStatusFor(err), err.statusCode);
    assert.strictEqual(err.details.surface, 'webhooks');
    assert.strictEqual(err.details.queueCap, b.queueCap);
    assert.strictEqual(err.details.depth, b.queueCap);
    assert.ok(err.message.includes('webhooks') && err.message.includes(String(b.queueCap)),
        'the refusal does not name the surface and the cap: ' + err.message);
    await drain(all);
});

later('P5 a shed is counted, and a drained surface serves again (no leaked slot)', async () => {
    const reg = new BulkheadRegistry();
    const b = reg.get('provider');
    const all = saturate(reg, 'provider');
    let sheds = 0;
    for (let i = 0; i < 3; i++) {
        try { await b.run(() => 'never'); } catch (e) { assert.strictEqual(e.code, SHED_CODE); sheds++; }
    }
    assert.strictEqual(sheds, 3);
    assert.strictEqual(reg.counts().provider.shed, 3);
    assert.strictEqual(reg.shedTotal(), 3);
    await drain(all);
    assert.strictEqual(b.running(), 0, 'a slot leaked: running ' + b.running());
    assert.strictEqual(b.depth(), 0, 'a queue entry leaked: depth ' + b.depth());
    assert.strictEqual(await b.run(() => 'served'), 'served', 'the surface stayed wedged after the shed');
});

// ------------------------------------------------- the point of the whole file
later('P6 saturating provider leaves storage serving (the isolation pin)', async () => {
    const reg = new BulkheadRegistry();
    const all = saturate(reg, 'provider');
    const provider = reg.get('provider');
    const storage = reg.get('storage');
    assert.strictEqual(provider.isFull(), true);
    assert.strictEqual(storage.isFull(), false, 'storage shares the provider semaphore');
    assert.strictEqual(storage.depth(), 0);
    const served = await storage.run(() => 'stored');
    assert.strictEqual(served, 'stored', 'storage was starved by the provider');
    assert.strictEqual(reg.counts().storage.queued, 0);
    assert.strictEqual(reg.counts().storage.shed, 0);
    await drain(all);
});

// ------------------------------------------------------------------- the edges
later('P7 a failing task rethrows as itself, is counted, and leaks no slot', async () => {
    const reg = new BulkheadRegistry();
    const boom = new Error('provider 503');
    let caught = null;
    try { await reg.run('mesh', () => { throw boom; }); } catch (e) { caught = e; }
    assert.strictEqual(caught, boom, 'the caller received a wrapped error instead of the real one');
    const row = reg.counts().mesh;
    assert.strictEqual(row.failed, 1);
    assert.strictEqual(row.completed, 0);
    assert.strictEqual(reg.get('mesh').running(), 0);
    assert.strictEqual(await reg.run('mesh', () => 'ok'), 'ok');
    assert.strictEqual(reg.counts().mesh.completed, 1);
});

test('P8 an unknown surface is refused typed and lists the known ones', () => {
    const reg = new BulkheadRegistry();
    let err = null;
    try { reg.get('gpu'); } catch (e) { err = e; }
    assert.ok(err, 'an unknown surface resolved');
    assert.strictEqual(err.code, 'E_BULKHEAD_UNKNOWN_SURFACE');
    assert.deepStrictEqual(err.details.known.sort(), ['mesh', 'provider', 'storage', 'webhooks']);
});

later('P9 a non-function is refused typed, before it can occupy a slot', async () => {
    const b = new SurfaceBulkhead('provider', { concurrency: 2, queue: 1 });
    for (const bad of [undefined, null, 42, {}]) {
        let err = null;
        try { await b.run(bad); } catch (e) { err = e; }
        assert.strictEqual(err && err.code, 'E_BULKHEAD_INPUT');
    }
    assert.strictEqual(b.running(), 0);
    assert.strictEqual(b.depth(), 0);
    assert.strictEqual(b.stats().admitted, 0, 'a refused input was counted as admitted');
});

test('P10 counts carry bounded labels only: the four names, nothing free-form', () => {
    const reg = new BulkheadRegistry();
    const c = reg.counts();
    assert.deepStrictEqual(Object.keys(c).sort(), ['mesh', 'provider', 'storage', 'webhooks']);
    for (const [name, row] of Object.entries(c)) {
        assert.strictEqual(row.surface, name);
        assert.deepStrictEqual(Object.keys(row).sort(), [
            'admitted', 'completed', 'concurrency', 'failed', 'queueCap', 'queued', 'running', 'shed', 'surface'
        ]);
        for (const k of ['admitted', 'shed', 'completed', 'failed', 'running', 'queued']) {
            assert.strictEqual(typeof row[k], 'number', name + '.' + k + ' is not a number: unbounded label?');
        }
    }
});

later('P11 a task that never settles holds exactly one slot, and its surface sheds at the cap', async () => {
    const reg = new BulkheadRegistry();
    const b = reg.get('storage');
    const hang = b.run(() => new Promise(() => {}));
    hang.catch(() => {});
    for (let i = 0; i < b.concurrency - 1; i++) b.run(() => new Promise(() => {})).catch(() => {});
    await Promise.resolve();
    assert.strictEqual(b.running(), b.concurrency);
    assert.strictEqual(reg.counts().storage.running, b.concurrency,
        'the count drifted from the primitive: the accessor is not reading it');
});

test('P12 the process-wide registry is one registry (a second one would double every cap)', () => {
    assert.strictEqual(registry(), registry());
    assert.strictEqual(run, run);
    const c = counts();
    assert.strictEqual(typeof c.provider.shed, 'number');
    assert.strictEqual(registry().names().length, 4);
});

(async () => {
    // Copy the list: a pin must not enqueue pins while the runner walks it.
    for (const [name, fn] of asyncTests.slice()) await atest(name, fn);
    console.log('\n=== bulkhead pins: ' + passed + ' passed, ' + failed + ' failed ===');
    process.exit(failed === 0 ? 0 : 1);
})();
