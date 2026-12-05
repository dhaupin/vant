#!/usr/bin/env node
/**
 * Audit round 37 pins — rls.forWorkspace() scoping.
 *
 * The old helper was `try { setWorkspace(id); return fn(); } finally {
 * setWorkspace(original); }`. For an async fn the finally ran when the promise
 * was CREATED, so everything after the first await ran under the PREVIOUS
 * workspace: a scope helper that silently failed open toward the last tenant.
 *
 * The workspace is process-global session state, so the contract is now:
 *   R37-1  an async body observes the requested workspace AFTER an await
 *   R37-2  the previous workspace is restored on settlement AND on rejection
 *   R37-3  a sync body still works and still restores (CONTROL)
 *   R37-4  two overlapping async scopes do not interleave (queued, not raced)
 *   R37-5  an unknown workspace refuses typed BEFORE the body runs
 *   R37-6  a non-async fn that returns a thenable keeps the scope until that
 *          thenable settles, and says once that it is not serialized
 *
 * Run: node tests/audit-round37-rlsworkspace.test.js
 */

'use strict';

const path = require('path');

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'r37rls' + Date.now().toString(36)
);

const ROOT = path.resolve(__dirname, '..');

let passed = 0, failed = 0;
const failures = [];

function check(name, ok, detail) {
    if (ok) {
        passed++;
        console.log('  \u2713 ' + name);
    } else {
        failed++;
        failures.push(name + ': ' + detail);
        console.log('  \u2717 ' + name + ': ' + detail);
    }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    const habitat = require(path.join(ROOT, 'lib', 'habitat'));
    const rls = require(path.join(ROOT, 'lib', 'rls'));
    const evm = require(path.join(ROOT, 'lib', 'event'));

    const h = habitat.getShared();
    if (typeof habitat.getSharedReady === 'function') await habitat.getSharedReady();
    rls.init(h);
    h.createWorkspace('r37a', { skipPersist: true });
    h.createWorkspace('r37b', { skipPersist: true });

    const base = rls.getWorkspace();

    // ---- R37-1: async body observes the workspace after an await -----------
    try {
        const seen = [];
        await rls.forWorkspace('r37a', async () => {
            seen.push('before:' + rls.getWorkspace());
            await sleep(20);
            seen.push('after:' + rls.getWorkspace());
        });
        check('R37-1 an async body still sees r37a after its await',
            seen[0] === 'before:r37a' && seen[1] === 'after:r37a',
            'observed ' + JSON.stringify(seen));
    } catch (e) {
        check('R37-1 an async body still sees r37a after its await', false, e.message);
    }

    // ---- R37-2: restore on settlement and on rejection ---------------------
    try {
        await rls.forWorkspace('r37b', async () => { await sleep(5); });
        const afterOk = rls.getWorkspace();
        let threw = null;
        try {
            await rls.forWorkspace('r37a', async () => {
                await sleep(5);
                throw new Error('boom-37');
            });
        } catch (e) { threw = e; }
        const afterFail = rls.getWorkspace();
        check('R37-2 the previous workspace is restored on success and rejection',
            afterOk === base && afterFail === base && threw && /boom-37/.test(threw.message),
            'afterOk=' + afterOk + ' afterFail=' + afterFail +
            ' threw=' + (threw && threw.message) + ' base=' + base);
    } catch (e) {
        check('R37-2 the previous workspace is restored on success and rejection', false, e.message);
    }

    // ---- R37-3: sync body (CONTROL) ---------------------------------------
    try {
        let seen = null;
        const ret = rls.forWorkspace('r37a', () => { seen = rls.getWorkspace(); return 42; });
        check('R37-3 a sync body runs in scope, returns its value, and restores',
            seen === 'r37a' && ret === 42 && rls.getWorkspace() === base,
            'seen=' + seen + ' ret=' + ret + ' after=' + rls.getWorkspace());
    } catch (e) {
        check('R37-3 a sync body runs in scope, returns its value, and restores', false, e.message);
    }

    // ---- R37-4: overlapping async scopes are queued, not raced ------------
    try {
        const ev = [];
        const a = rls.forWorkspace('r37a', async () => {
            ev.push('A:in:' + rls.getWorkspace());
            await sleep(40);
            ev.push('A:out:' + rls.getWorkspace());
        });
        const b = rls.forWorkspace('r37b', async () => {
            ev.push('B:in:' + rls.getWorkspace());
            await sleep(5);
            ev.push('B:out:' + rls.getWorkspace());
        });
        await Promise.all([a, b]);
        const want = ['A:in:r37a', 'A:out:r37a', 'B:in:r37b', 'B:out:r37b'];
        check('R37-4 two overlapping async scopes do not interleave',
            JSON.stringify(ev) === JSON.stringify(want),
            'saw ' + JSON.stringify(ev) + ' want ' + JSON.stringify(want));
    } catch (e) {
        check('R37-4 two overlapping async scopes do not interleave', false, e.message);
    }

    // ---- R37-5: unknown workspace refuses typed before the body -----------
    try {
        let ran = false;
        let code = null;
        let msg = '';
        try {
            await rls.forWorkspace('r37-never-created', async () => { ran = true; });
        } catch (e) { code = e.code; msg = e.message; }
        check('R37-5 an unknown workspace refuses typed before the body runs',
            ran === false && code === 'RLS_WORKSPACE_UNKNOWN' && /Unknown workspace/.test(msg),
            'ran=' + ran + ' code=' + code + ' msg=' + msg);
    } catch (e) {
        check('R37-5 an unknown workspace refuses typed before the body runs', false, e.message);
    }

    // ---- R37-6: a thenable from a non-async fn is held + receipted --------
    try {
        const receipts = [];
        const capture = (d) => receipts.push(d);
        evm.on('rls:for-workspace:unserialized', capture);
        let late = null;
        try {
            await rls.forWorkspace('r37a', () => sleep(15).then(() => { late = rls.getWorkspace(); }));
        } finally {
            evm.off('rls:for-workspace:unserialized', capture);
        }
        check('R37-6 a thenable from a non-async fn keeps scope to settlement, with one receipt',
            late === 'r37a' && receipts.length === 1 && rls.getWorkspace() === base &&
            receipts[0] && /NOT serialized/.test(String(receipts[0].effect || '')),
            'late=' + late + ' receipts=' + receipts.length + ' after=' + rls.getWorkspace() +
            ' payload=' + JSON.stringify(receipts[0] || null));
    } catch (e) {
        check('R37-6 a thenable from a non-async fn keeps scope to settlement, with one receipt', false, e.message);
    }

    console.log('\n' + passed + ' passed, ' + failed + ' failed  (scratch brain: ' + SCRATCH_BRAIN + ')');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
