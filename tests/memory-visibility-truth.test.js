'use strict';

/**
 * A memory write is durable at once and visible to a RUNNING reader only after
 * that reader restarts (vant#902, comment 8252802959 section (a)).
 *
 * The docs claimed the opposite ("read later by anything with access", a live
 * board that shows work "as it happens"), so this suite pins BOTH halves: the
 * measured behaviour of the cache, and the sentences a reader meets first.
 *
 * Behaviour pins (V1-V3) grade the law itself, so a future change that starts
 * invalidating the cache from another writer's change fails here and forces the
 * docs to be trued in the same pass. Text pins (V4-V6) grade the wording: the
 * flagged phrases must stay gone, and the law must be stated where a new reader
 * meets it.
 *
 * WHICH PINS DISCRIMINATE: V4, V5 and V6 fail against the pre-fix tree (all eight
 * of their assertions flip on `git show HEAD:<page>`), because the pages said the
 * opposite. V1-V3 hold on both trees by design - this pass changed no code - and
 * they are the guard that keeps the wording honest if the cache ever does learn to
 * invalidate across processes.
 *
 * Measured 2026-12-31 on `32a85931`: a CLI `memory state` write answered the OLD
 * value in a process that had already read the key, at 300 s; `recall(key,
 * { fresh: true })` answered the new one; the disk file held the new one.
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

    await pin('V1 a running reader keeps its cached copy after another process writes the key', async () => {
        assert.strictEqual(String(first), 'from-a-child', 'the first read did not see the child write');
        await cliWrite(key, 'from-a-second-child');
        const second = await recall(key);
        assert.strictEqual(String(second), 'from-a-child',
            'the running reader saw another process\'s write: if the cache now invalidates cross-process, true docs/memory/memory-store.md and delete this pin');
    });

    await pin('V2 the write DID land on disk (the stale read is a cache, not a lost write)', async () => {
        const onDisk = JSON.parse(fs.readFileSync(diskFile, 'utf8'));
        assert.strictEqual(onDisk.value, 'from-a-second-child');
    });

    await pin('V3 { fresh: true } re-reads the row from disk in the same process', async () => {
        const fresh = await recall(key, { fresh: true });
        assert.strictEqual(String(fresh), 'from-a-second-child');
    });

    await pin('V4 docs/memory/memory-store.md states the law', async () => {
        const page = read('docs/memory/memory-store.md');
        assert.ok(/visible to a running reader only after that reader restarts/.test(page),
            'the page no longer states the visibility law');
        assert.ok(/Nothing invalidates that cache when another writer changes the file/.test(page),
            'the page no longer says the cache survives another writer');
        assert.ok(/has no `fresh` option/.test(page),
            'the page no longer names the learned-document asymmetry');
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
        assert.ok(/as this pod last read/.test(notes), 'the note panel no longer says whose copy it shows');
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
