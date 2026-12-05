#!/usr/bin/env node
/**
 * Audit round 35 pins - the federation noticeboard's durability contract.
 *
 *   R35-1  `_persistIfDirty()` threw away the persist VERDICT and cleared
 *          `dirty`, so a refused write was reported as success and never
 *          retried. A refusal now keeps the board dirty, `post()` reports
 *          `persisted:false`, and the next touch flushes BOTH notes.
 *   R35-2  the board was an UNLOCKED read-modify-write: two sessions posting
 *          concurrently left only one session's notes (measured A=0,B=10).
 *   R35-3  a corrupt board was answered as EMPTY and overwritten with no
 *          evidence. The torn bytes are kept as `.corrupt-*`, the parseable
 *          prefix is salvaged, and the repair is persisted.
 *   R35-4  the cap was enforced only by a LOCAL post, so adoption could push
 *          the board past MAX_NOTES (measured 270 with a 200 cap) and report
 *          nothing. Admission enforces it and the pull reports `evicted`.
 *   R35-5  an oversized title/body was clipped silently, and `list()` handed
 *          out the LIVE note objects (mutating one changed the board without
 *          marking it dirty). Both are honest now.
 *   R35-6  CONTROL: a normal post/list/prune cycle is unchanged.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round35-notices.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const { brainPath } = require('./brain-path');
require('./scratch-brain').scratchBrain('r35notice-' + Date.now().toString(36));

const stateStore = require('../lib/state-store');
let notices = require('../lib/notices');

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true
});

const boardFile = () => path.join(brainPath('state'), 'notices.json');
const readBoard = () => JSON.parse(fs.readFileSync(boardFile(), 'utf8'));

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    // Start from a clean board for this scratch brain.
    fs.rmSync(brainPath('state'), { recursive: true, force: true });
    delete require.cache[require.resolve('../lib/notices')];
    notices = require('../lib/notices');

    await check('R35-1 a refused persist keeps the board dirty and is reported', async () => {
        const real = stateStore.persist;
        let refusals = 0;
        stateStore.persist = () => { refusals++; return false; };
        let r;
        try {
            r = notices.post({ title: 'refused-write' });
        } finally {
            stateStore.persist = real;
        }
        assert.strictEqual(r.ok, true, 'the note was not accepted into memory');
        assert.ok(refusals > 0, 'the persist was never attempted');
        assert.strictEqual(r.persisted, false,
            'post() answered ' + JSON.stringify(r.persisted) + ' for a REFUSED persist (pre-fix: undefined)');

        // The dirty flag must survive: the next touch flushes BOTH notes.
        const again = notices.post({ title: 'retry-flush' });
        assert.strictEqual(again.persisted, true, 'the retry flush was refused: ' + JSON.stringify(again));
        const titles = readBoard().notes.map((n) => n.title);
        assert.ok(titles.includes('refused-write'),
            'the note from the refused write was LOST (dirty was cleared): ' + JSON.stringify(titles));
        assert.ok(titles.includes('retry-flush'), 'the retry note is missing: ' + JSON.stringify(titles));
    });

    await check('R35-2 two concurrent sessions keep EVERY note (locked merge)', async () => {
        const script = (tag) => `
            const notices = require(${JSON.stringify(path.join(ROOT, 'lib', 'notices'))});
            for (let i = 0; i < 10; i++) {
                notices.post({ title: ${JSON.stringify(tag)} + '-' + i });
            }
            console.log('done');
        `;
        const runs = ['child-a', 'child-b'].map((tag) => spawnSync(
            process.execPath,
            ['-e', script(tag)],
            { cwd: ROOT, env: process.env, encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' }
        ));
        for (const r of runs) {
            assert.strictEqual(r.signal, null, 'a child was killed by ' + r.signal + ': ' + String(r.stderr || '').slice(0, 200));
            assert.strictEqual(r.status, 0, 'a child exited ' + r.status + ': ' + String(r.stderr || '').slice(0, 300));
        }
        const titles = new Set(readBoard().notes.map((n) => n.title));
        const missing = [];
        for (const tag of ['child-a', 'child-b']) {
            for (let i = 0; i < 10; i++) if (!titles.has(tag + '-' + i)) missing.push(tag + '-' + i);
        }
        assert.deepStrictEqual(missing, [],
            'concurrent sessions lost notes (pre-fix one session is overwritten): ' + JSON.stringify(missing));
    });

    await check('R35-3 a corrupt board leaves evidence and salvages the prefix', async () => {
        notices.post({ title: 'salvage-one' });
        notices.post({ title: 'salvage-two' });
        const text = fs.readFileSync(boardFile(), 'utf8');
        const firstId = text.indexOf('"id"');
        const lastId = text.lastIndexOf('"id"');
        assert.ok(lastId > firstId, 'the board did not contain two note objects to tear');
        // Cut INSIDE the LAST object: every earlier note is still whole, which
        // is what the salvage is supposed to recover.
        fs.writeFileSync(boardFile(), text.slice(0, lastId + 10));

        delete require.cache[require.resolve('../lib/notices')];
        const fresh = require('../lib/notices');
        const rows = fresh.list({});

        const evidence = fs.readdirSync(brainPath('state')).filter((f) => f.startsWith('notices.json.corrupt-'));
        assert.ok(evidence.length >= 1,
            'a torn board left NO evidence copy (pre-fix: silently replaced)');
        assert.ok(rows.length >= 1,
            'the torn board answered 0 notes as if it were EMPTY (nothing salvaged)');
        assert.ok(rows.some((n) => n.title === 'salvage-one'),
            'the parseable prefix was not salvaged: ' + JSON.stringify(rows.map((n) => n.title)));
        // The repair is persisted: the file parses again.
        const repaired = JSON.parse(fs.readFileSync(boardFile(), 'utf8'));
        assert.ok(Array.isArray(repaired.notes) && repaired.notes.length >= 1,
            'the repaired board was not persisted');
    });

    await check('R35-4 adoption enforces the cap and reports evictions', async () => {
        const handlers = new Map();
        const bus = {
            status: () => ({ name: 'self' }),
            nodes: () => [{ name: 'peer' }],
            onDispatch: (type, fn) => { handlers.set(type, fn); },
            broadcast: () => Promise.resolve([]),
            send: (node, type, payload) => {
                if (type === 'notice.request') {
                    const notes = Array.from({ length: 250 }, (_, i) => ({
                        id: 'peer-' + i, from: 'peer', title: 'peer note ' + i, body: '',
                        ts: 100000 + i, ttlMs: 0, ref: null
                    }));
                    const ack = handlers.get('notice.board');
                    ack({ from: 'peer', payload: { reqId: payload.reqId, notes, from: 'peer' } });
                }
                return Promise.resolve({ ok: true });
            }
        };
        const res = await notices.pull(bus, 'peer', { timeoutMs: 2000 });
        assert.strictEqual(res.ok, true, 'the pull did not complete: ' + JSON.stringify(res));
        assert.strictEqual(notices.list({}).length, notices.MAX_NOTES,
            'adoption pushed the board past its cap: ' + notices.list({}).length + ' > ' + notices.MAX_NOTES);
        assert.ok(Number.isFinite(res.evicted) && res.evicted > 0,
            'the adoption did not report evictions: ' + JSON.stringify(res));
    });

    await check('R35-5 clipping is flagged and a listed note is a copy', async () => {
        const big = notices.post({ title: 'T'.repeat(200), body: 'B'.repeat(5000) });
        assert.strictEqual(big.note.title.length, 120, 'the title cap changed');
        assert.strictEqual(big.note.body.length, 2000, 'the body cap changed');
        assert.strictEqual(big.note.titleTruncated, true, 'a clipped title was not flagged');
        assert.strictEqual(big.note.bodyTruncated, true, 'a clipped body was not flagged');
        assert.strictEqual(big.note.bodyBytes, 5000, 'the original body size was not reported');

        const small = notices.post({ title: 'small note', body: 'ok' });
        assert.ok(!('titleTruncated' in small.note) && !('bodyTruncated' in small.note),
            'an unclipped note gained truncation fields: ' + JSON.stringify(small.note));

        const before = notices.list({}).find((n) => n.id === small.note.id);
        before.title = 'mutated-from-outside';
        const after = notices.list({}).find((n) => n.id === small.note.id);
        assert.strictEqual(after.title, 'small note',
            'list() handed out the LIVE note: a caller mutation changed the board');
    });

    await check('R35-6 CONTROL: a normal post/list/prune cycle is unchanged', async () => {
        const posted = notices.post({ title: 'control-note', body: 'body', now: Date.now() });
        assert.strictEqual(posted.ok, true);
        assert.strictEqual(posted.persisted, true);
        const listed = notices.list({});
        assert.ok(listed.some((n) => n.id === posted.note.id), 'the posted note is not listed');
        const pruned = notices.prune({ now: Date.now() });
        assert.ok(Array.isArray(pruned.pruned), 'prune did not answer an id list');
        assert.strictEqual(pruned.persisted, true);
        // A second prune is a no-op, not a refusal.
        const again = notices.prune({ now: Date.now() });
        assert.deepStrictEqual(again.pruned, [], 'a second prune pruned something');
        assert.strictEqual(again.persisted, true);
    });

    await sleep(10);
    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
