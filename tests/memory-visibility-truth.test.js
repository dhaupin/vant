'use strict';

/**
 * A memory write is durable at once and visible to EVERY reader on its next
 * read, whichever process made it.
 *
 * CONTRACT CHANGE (round 429, and why this suite reads the other way now). Lands
 * first as vant#902: a write was durable at once and visible to a running reader
 * only after that reader restarts, because two in-process caches (memory's row
 * memo and brain's 60-second read cache, dropped only by a LOCAL write) never
 * looked at the file. That was measured as a defect - two 0.8.6 processes on one
 * brain never agreed on a read, 0 of 50 interleaved rounds - and fixed: a cached
 * record now carries the file's change signature and re-checks it before serving
 * a hit. So V1-V3 pin the FRESH behaviour, and V4/V6 grade the sentences that
 * have to move with it. The V1 assertion message names this suite, because a
 * future lane that finds a peer's write invisible again must land here first and
 * re-true the pages in the same pass.
 *
 * WHICH PINS DISCRIMINATE: V1 and V2 fail against the pre-fix `lib/` (the reader
 * answers the row it cached); V3 (an explicit `{ fresh: true }` re-read) holds on
 * both trees and is the control that the row is on disk at all. V4/V6 fail
 * against the pre-fix PAGES, which stated the old law.
 *
 * Measured 2026-12-31 on `32a85931` (pre-fix): a CLI `memory state` write
 * answered the OLD value in a process that had already read the key, at 300 s;
 * `recall(key, { fresh: true })` answered the new one; the disk file held the
 * new one. Measured after the fix: the plain `recall(key)` answers the new one.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

require('./scratch-brain').scratchBrain('rb-memvis');
const { runBin } = require('./_child');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
const failures = [];
async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failures.push({ name, error: e });
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

// The suite process IS the long-lived reader: it requires lib/memory once, then
// reads the same key before and after a child process writes it.
process.env.VANT_GATE_STRICT = process.env.VANT_GATE_STRICT || '0';
const { state, recall } = require(path.join(ROOT, 'lib/memory'));

const cliWrite = (key, value) => runBin(path.join(ROOT, 'bin/vant.js'), ['memory', 'state', key, value], {
    timeout: 60000,
    env: { ...process.env, VANT_BRAIN_QUIET: '1' },
});

(async () => {
    const key = 'memvispin';
    const diskFile = path.join(ROOT, 'models', 'private', process.env.VANT_BRAIN || 'vant', 'state', key + '.json.md');

    await cliWrite(key, 'from-a-child');
    const first = await recall(key);

    await pin('V1 a running reader sees another process\'s write on its next read', async () => {
        assert.strictEqual(String(first), 'from-a-child', 'the first read did not see the child write');
        await cliWrite(key, 'from-a-second-child');
        const second = await recall(key);
        assert.strictEqual(String(second), 'from-a-second-child',
            'the running reader answered its cached copy after another process wrote the key: the read cache stopped validating against the file (re-measure with tests/memory-cross-process-freshness.test.js)');
    });

    await pin('V2 the write landed on disk AND the read came from it (not a lost write, not a stale cache)', async () => {
        const onDisk = JSON.parse(fs.readFileSync(diskFile, 'utf8'));
        assert.strictEqual(onDisk.value, 'from-a-second-child');
        // A third writer, read straight after: the row on disk and the answer
        // must agree, which is the whole contract in one assertion.
        await cliWrite(key, 'from-a-third-child');
        assert.strictEqual(String(await recall(key)), 'from-a-third-child');
    });

    await pin('V3 { fresh: true } still re-reads the row from disk (the explicit escape keeps working)', async () => {
        const fresh = await recall(key, { fresh: true });
        assert.strictEqual(String(fresh), 'from-a-third-child');
    });

    await pin('V4 docs/memory/memory-store.md states the law', async () => {
        const page = read('docs/memory/memory-store.md');
        assert.ok(/visible to every reader on its next read, whichever process made it/.test(page),
            'the page does not state the read-freshness law');
        assert.ok(/re-checks it before serving a hit/.test(page),
            'the page does not say how a read stays fresh');
        assert.ok(/last completed write wins/.test(page),
            'the page does not state the concurrent-writer rule');
        assert.ok(/still forces a state re-read/.test(page),
            'the page does not say the explicit re-read still works');
        assert.ok(!/visible to a running reader only after that reader restarts/.test(page),
            'the old restart-only law is back');
        assert.ok(!/Nothing invalidates that cache when another writer changes the file/.test(page),
            'the page says the cache survives another writer again');
        assert.ok(!/read later by\s+>?\s*anything with access/.test(page),
            'the "read later by anything with access" phrase is back');
    });

    await pin('V5 no page says a running install is watched live without the pod\'s-own-events scope', async () => {
        const hub = read('docs/index.md');
        assert.ok(!/watched live in the \[Brain dashboard\]/.test(hub), 'docs/index.md claims an unscoped live watch again');
        assert.ok(/live board streams the events the pod itself produces/.test(hub), 'docs/index.md lost the scope');
        const modules = read('docs/dashboard/modules.md');
        assert.ok(/never appears here/.test(modules), 'the live board page lost the other-process caveat');
    });

    await pin('V6 the dashboard copy is scoped to this pod (Lander, note files)', async () => {
        const lander = read('web/dashboard/src/frame/Lander.tsx');
        assert.ok(!/See agent work as it happens/.test(lander), 'the lander promises every process\'s work again');
        assert.ok(/Work another process does appears in the records/.test(lander), 'the lander lost the caveat');
        const notes = read('web/dashboard/src/modules/brains/note-actions.tsx');
        assert.ok(/as the pod reads them now/.test(notes), 'the note panel no longer says whose copy it shows');
        assert.ok(!/does not appear here until the pod restarts/.test(notes),
            'the note panel promises the old restart-only law again');
        const memory = read('web/dashboard/src/modules/brains/memory-actions.tsx');
        assert.ok(/visible on the next read/.test(memory), 'the memory panel does not state the read-freshness law');
        assert.ok(!/stays invisible until the pod restarts/.test(memory),
            'the memory panel promises the old restart-only law again');
    });

    console.log('');
    if (failures.length) {
        console.log('=== memory-visibility-truth: ' + passed + ' passed, ' + failures.length + ' failed ===');
        for (const f of failures) {
            console.log('\n--- ' + f.name + '\n' + (f.error && f.error.stack ? f.error.stack : f.error));
        }
        process.exitCode = 1;
    } else {
        console.log('=== memory-visibility-truth: ' + passed + ' passed, 0 failed ===');
    }
})();
