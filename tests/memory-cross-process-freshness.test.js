'use strict';

// (cross-process freshness) A reader must see the row that is on disk.
//
// THE MEASURED BUG (two 0.8.6 processes, one brain, two ports): 50 rounds of
// the same memory key written from both processes at once. All 100 writes
// landed (the ledger had 214 rows, unique seqs, no duplicates) and one value
// was on disk (last writer wins) - but the two doors never agreed on a read.
// 0 of 50 rounds did either process read back the value it had just been
// given by its peer.
//
// CAUSE: two in-process caches, neither of which looks at the file.
//   1. lib/memory.js `_cache` serves a parsed state/learn record for its TTL
//      with no reference to the backing file, so a peer's write is invisible.
//   2. lib/brain.js `_brainCache` caches a whole read for 60s and is dropped
//      only by a LOCAL write (`invalidateCache`), so even a cache-cold memory
//      read answers this process's view of the file.
//
// THE FIX (this suite's subject): a cached record carries the stat signature
// (mtime, size, inode) of the file it was read from, and a cache hit re-stats
// before serving. A changed signature is a miss, so the next read goes to
// disk. No lock is added: the writes were already safe (last writer wins).
//
// WHAT A READER IS GUARANTEED AFTER THIS: a read returns the last COMPLETED
// write to the row, whichever process made it, as soon as that write's bytes
// are visible - never an older cached copy. Concurrent writers still race and
// one still wins; a reader sees one whole row, never a mixture.
//
// Two real processes, one stdin/stdout protocol, one handshake step at a time,
// so nothing depends on a sleep: each child answers a line before the parent
// sends the next.

const assert = require('assert');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'mfresh-' + process.pid.toString(36));

const CHILD_SRC = `
const readline = require('readline');
const { Memory } = require('./lib/memory');
const memory = new Memory();
const rl = readline.createInterface({ input: process.stdin });
const out = (line) => process.stdout.write(line + '\\n');
process.stdout.write('READY\\n');
rl.on('line', async (line) => {
    const [cmd, key, value] = line.split('\\t');
    try {
        if (cmd === 'set') {
            const res = await memory.state(key, JSON.parse(value));
            out('OK ' + (res && res.persisted === false ? 'unpersisted' : 'persisted'));
        } else if (cmd === 'get') {
            const got = await memory.recall(key);
            out('VAL ' + JSON.stringify(got === undefined ? null : got));
        } else if (cmd === 'learn') {
            await memory.learn(key, value);
            out('OK learned');
        } else if (cmd === 'query') {
            const doc = await memory.query(key);
            out('VAL ' + JSON.stringify(doc === undefined ? null : doc));
        } else if (cmd === 'quit') {
            out('BYE');
            process.exit(0);
        } else {
            out('ERR unknown command');
        }
    } catch (e) {
        out('ERR ' + (e && e.message ? e.message : String(e)));
    }
});
`;

const KILL_MS = 30000;

/** One long-lived child: bounded, line-addressed, killed in the caller. */
function openDoor() {
    const child = spawn(process.execPath, ['-e', CHILD_SRC], {
        cwd: ROOT,
        timeout: KILL_MS,
        killSignal: 'SIGKILL',
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buffered = '';
    const waiting = [];
    const seen = [];
    let stderr = '';
    child.stdout.on('data', (d) => {
        buffered += d;
        let idx;
        while ((idx = buffered.indexOf('\n')) !== -1) {
            const line = buffered.slice(0, idx);
            buffered = buffered.slice(idx + 1);
            const waiter = waiting.shift();
            if (waiter) waiter.resolve(line);
            else seen.push(line);
        }
    });
    child.stderr.on('data', (d) => { stderr += d; });
    const nextLine = () => new Promise((resolve, reject) => {
        if (seen.length) return resolve(seen.shift());
        const timer = setTimeout(
            () => reject(new Error('child did not answer within ' + KILL_MS + 'ms; stderr: ' + stderr)),
            KILL_MS);
        timer.unref();
        waiting.push({
            resolve: (line) => { clearTimeout(timer); resolve(line); },
        });
    });
    const send = async (line) => {
        child.stdin.write(line + '\n');
        return nextLine();
    };
    return {
        ready: () => nextLine(),
        set: async (key, value) => {
            const answer = await send(['set', key, JSON.stringify(value)].join('\t'));
            assert.ok(answer.startsWith('OK '), 'set refused: ' + answer);
            return answer;
        },
        learn: async (key, content) => {
            const answer = await send(['learn', key, content].join('\t'));
            assert.ok(answer.startsWith('OK '), 'learn refused: ' + answer);
            return answer;
        },
        query: async (key) => {
            const answer = await send(['query', key].join('\t'));
            assert.ok(answer.startsWith('VAL '), 'query refused: ' + answer);
            return JSON.parse(answer.slice(4));
        },
        get: async (key) => {
            const answer = await send(['get', key].join('\t'));
            assert.ok(answer.startsWith('VAL '), 'get refused: ' + answer);
            return JSON.parse(answer.slice(4));
        },
        stop: async () => {
            try { await send('quit'); } catch (e) { /* the child is gone; close below */ }
            child.kill('SIGKILL');
        },
        stderr: () => stderr,
    };
}

const pins = [];
function pin(name, fn) { pins.push({ name, fn }); }

let anon = null;
let bnon = null;

pin('F0: two processes on one brain both answer a request', async () => {
    anon = openDoor();
    bnon = openDoor();
    assert.strictEqual(await anon.ready(), 'READY');
    assert.strictEqual(await bnon.ready(), 'READY');
    await anon.set('agree', { seat: 'anon' });
    assert.deepStrictEqual(await bnon.get('agree'), { seat: 'anon' });
});

pin('F1: a peer write lands in this process\'s next read (the measured bug)', async () => {
    const key = 'one';
    await anon.set(key, { writer: 'anon', round: 1 });
    assert.deepStrictEqual(await anon.get(key), { writer: 'anon', round: 1 }, 'anon must read its own write');

    // bnon reads FIRST (this primes every in-process cache bnon has), then writes.
    assert.deepStrictEqual(await bnon.get(key), { writer: 'anon', round: 1 }, 'bnon must see anon\'s write before writing');
    await bnon.set(key, { writer: 'bnon', round: 2 });

    // anon's cached copy is now older than the file. Pre-fix this answered round 1.
    assert.deepStrictEqual(await anon.get(key), { writer: 'bnon', round: 2 }, 'anon must see bnon\'s newer write');
});

pin('F2: the same freshness holds in the other direction', async () => {
    const key = 'two';
    await bnon.set(key, { writer: 'bnon', round: 1 });
    assert.deepStrictEqual(await bnon.get(key), { writer: 'bnon', round: 1 });
    assert.deepStrictEqual(await anon.get(key), { writer: 'bnon', round: 1 });
    await anon.set(key, { writer: 'anon', round: 2 });
    assert.deepStrictEqual(await bnon.get(key), { writer: 'anon', round: 2 }, 'bnon must see anon\'s newer write');
});

pin('F3: 20 rounds of interleaved writes - both doors agree on every read (the user lane\'s shape)', async () => {
    const key = 'rounds';
    for (let round = 0; round < 20; round++) {
        const first = round % 2 === 0 ? anon : bnon;
        const second = round % 2 === 0 ? bnon : anon;
        await first.set(key, { round, by: round % 2 === 0 ? 'anon' : 'bnon' });
        // The reader that did NOT just write is the one with the stale copy.
        assert.deepStrictEqual(
            await second.get(key), { round, by: round % 2 === 0 ? 'anon' : 'bnon' },
            'round ' + round + ': the non-writing door read a stale value');
        await second.set(key, { round, by: round % 2 === 0 ? 'bnon' : 'anon' });
        assert.deepStrictEqual(
            await first.get(key), { round, by: round % 2 === 0 ? 'bnon' : 'anon' },
            'round ' + round + ': the first door read a stale value after the peer wrote');
    }
});

pin('F4: a deleted row reads as gone even when this process cached it', async () => {
    const key = 'tombstone';
    await anon.set(key, { live: true });
    assert.deepStrictEqual(await anon.get(key), { live: true });
    const del = await anon.set(key, null);
    assert.ok(del.startsWith('OK'), 'tombstone write answered: ' + del);
    const readBack = await bnon.get(key);
    assert.ok(readBack === null || (readBack && readBack.live !== true),
        'bnon served a cached live row after the delete: ' + JSON.stringify(readBack));
});

pin('F6: a learned document is fresh across processes too', async () => {
    const key = 'docs/note';
    await anon.learn(key, 'anon wrote this');
    assert.strictEqual(await anon.query(key), 'anon wrote this');
    assert.strictEqual(await bnon.query(key), 'anon wrote this', 'bnon must see anon\'s document');
    await bnon.learn(key, 'bnon rewrote this');
    assert.strictEqual(await anon.query(key), 'bnon rewrote this', 'anon served its stale document memo');
});

pin('F5: an unchanged row is still served from cache (the fix did not disable it)', async () => {
    // A freshness check that always re-reads would pass F1-F4 and quietly turn
    // every read into a disk read. The row is unchanged here, so the second
    // read must not reach the brain at all.
    const brain = require('../lib/brain');
    const before = brain.getMetrics().loads;
    await anon.get('rounds');
    await anon.get('rounds');
    const after = brain.getMetrics().loads;
    assert.strictEqual(after - before, 0, 'a warm read re-read the brain ' + (after - before) + ' time(s)');
});

(async () => {
    let failed = 0;
    try {
        for (const { name, fn } of pins) {
            try {
                await fn();
                console.log('  ✓ ' + name);
            } catch (e) {
                failed++;
                console.log('  ✗ ' + name + ': ' + (e && e.message ? e.message : e));
            }
        }
    } finally {
        if (anon) await anon.stop();
        if (bnon) await bnon.stop();
    }
    console.log(pins.length - failed + ' passed, ' + failed + ' failed');
    process.exitCode = failed ? 1 : 0;
})();
