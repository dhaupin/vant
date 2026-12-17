#!/usr/bin/env node
/**
 * (round 121) forum.save() / forum.load() island persistence pin.
 *
 * Measured before the fix: lib/forum.js save() called
 * `await vant.islands.save('forum:' + name, state)` but `vant` was never
 * bound in that module, so every call threw `ReferenceError: vant is not
 * defined` and the catch answered `{ saved:false, code:'E_SAVE_REFUSED' }`.
 * The missing binding hid a second fault: 'forum:<name>' is not a valid
 * island key (createIsland refuses ':'), so defining `vant` alone would have
 * answered "Unknown island". save() now creates its lazy island slot in
 * lib/islands.js on first save and writes the state there; load() reads it
 * back without creating a slot.
 *
 * Pins:
 *   P1  save('pin-...') answers { saved:true, name:'forum:pin-...' }, never
 *       the old ReferenceError shape, and the state lands in the island store
 *   P2  a fresh Forum().load(name) restores the saved fields (round-trip)
 *   P3  the same islands API (islands.load) reads the persisted state
 *   P4  save() again overwrites the slot (latest state wins)
 *   P5  control: load() of a missing name answers { loaded:false } and does
 *       not create an island slot
 *
 * The suite runs in a throwaway cwd + VANT_BRAIN so the islands manifest
 * (models/private/islands.json, cwd-anchored) and the island storage never
 * touch the checkout's models/ tree.
 *
 * Run: node tests/forum-save-persist.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-forum-save-'));
fs.mkdirSync(path.join(SANDBOX, 'models', 'private'), { recursive: true });
process.chdir(SANDBOX);
const BRAIN = 'forum-save-' + process.pid.toString(36);
process.env.VANT_BRAIN = BRAIN;

process.on('exit', () => {
    try { process.chdir(ROOT); } catch (e) { /* best effort */ }
    try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch (e) { /* best effort */ }
});

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

const forumMod = require(path.join(ROOT, 'lib', 'forum'));
const islands = require(path.join(ROOT, 'lib', 'islands'));

const NAME = 'pin-' + Date.now().toString(36);
const ISLAND_KEY = 'forum-' + NAME;

let passed = 0, failed = 0;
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

function seed(f) {
    f.inSpace = true;
    f.forumId = 'F-' + NAME;
    f.currentAxis = 'context-x';
    f.spinAngle = 45;
    f.facet = 2;
    f.listeners.add('alice');
    f.quarantined.add('mallory');
    f.intersections.set('bob', { agent: 'bob', sharedSpace: true });
    f.publications.set('PUB-1', { id: 'PUB-1', title: 'pin post', author: 'alice' });
    return f;
}

(async () => {
    console.log('\nFORUM SAVE PERSISTENCE PINS (round 121)\n');

    await pin('P1 save() persists and answers the documented saved shape', async () => {
        const f = seed(new forumMod.Forum());
        const res = await f.save(NAME);
        assert.deepStrictEqual(res, { saved: true, name: 'forum:' + NAME });
        assert.ok(!String(res.error || '').includes('vant is not defined'), 'old ReferenceError leaked');
        assert.ok(islands.getIsland(ISLAND_KEY), 'lazy island slot was not created: ' + ISLAND_KEY);
    });

    await pin('P2 a fresh Forum().load() restores the saved fields', async () => {
        const g = new forumMod.Forum();
        const res = await g.load(NAME);
        assert.deepStrictEqual(res, { loaded: true, name: 'forum:' + NAME });
        assert.strictEqual(g.inSpace, true);
        assert.strictEqual(g.forumId, 'F-' + NAME);
        assert.strictEqual(g.currentAxis, 'context-x');
        assert.strictEqual(g.spinAngle, 45);
        assert.strictEqual(g.facet, 2);
        assert.ok(g.listeners.has('alice'), 'listeners did not round-trip');
        assert.ok(g.quarantined.has('mallory'), 'quarantined did not round-trip');
        assert.ok(g.intersections.has('bob'), 'intersections did not round-trip');
        const pub = g.publications.get('PUB-1');
        assert.ok(pub && pub.title === 'pin post', 'publications did not round-trip');
    });

    await pin('P3 the islands API reads the persisted state directly', async () => {
        const state = await islands.load(ISLAND_KEY);
        assert.ok(state && state.forumId === 'F-' + NAME, 'islands.load did not return the saved state: ' + JSON.stringify(state));
        assert.strictEqual(state.currentAxis, 'context-x');
    });

    await pin('P4 save() again overwrites the slot with the latest state', async () => {
        const f = new forumMod.Forum();
        assert.strictEqual((await f.load(NAME)).loaded, true);
        f.currentAxis = 'context-y';
        f.facet = 4;
        const res = await f.save(NAME);
        assert.strictEqual(res.saved, true);
        const g = new forumMod.Forum();
        assert.strictEqual((await g.load(NAME)).loaded, true);
        assert.strictEqual(g.currentAxis, 'context-y');
        assert.strictEqual(g.facet, 4);
        assert.strictEqual(g.forumId, 'F-' + NAME, 'a later save overwrote unrelated fields');
    });

    await pin('P5 control: load() of a missing name does not claim saved and creates no slot', async () => {
        const missing = 'missing-' + NAME;
        const g = new forumMod.Forum();
        const res = await g.load(missing);
        assert.deepStrictEqual(res, { loaded: false });
        assert.ok(!islands.getIsland('forum-' + missing), 'load() created an island slot');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('suite crashed:', e && (e.stack || e.message || e));
    process.exit(1);
});
