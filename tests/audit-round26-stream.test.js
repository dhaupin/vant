#!/usr/bin/env node
/**
 * Audit round 26 pins - the queue that was never written where it was read.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round26-stream.test.js
 *
 *   R26-S1  deleteStream() threw a raw TypeError AFTER deleting the in-memory
 *           stream, so the CLI exited 1 on its success path and the persisted
 *           row survived.
 *   R26-S2  the writer stored `stream/<name>.md` while the loader read
 *           `stream_<name>`: a fresh process loaded NOTHING, so every queued
 *           item vanished on restart.
 *   R26-S3  the gate read the STATIC sandbox verdict, so a stock install
 *           refused every stream write with a bare sandbox_denied.
 *   R26-S4  the whole-array rewrite had no lock: two processes x 10 enqueues
 *           left 10 rows, both exiting 0.
 *   R26-S5  listStack() put the options object in the streamName slot and
 *           walked a brain stack that never switched, so it answered [].
 *   R26-S6  the work index was never pruned and _remove read _queues with a
 *           work id (so an item was never spliced).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round26-stream');
const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'r26stream' + Date.now().toString(36)
);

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

function assert(cond, msg) { if (!cond) throw new Error(msg); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* absent */ } }

/** Run a bounded child against the repo's libs, cwd=ROOT, scratch brain. */
function child(script, extraEnv) {
    fs.mkdirSync(SCRATCH, { recursive: true });
    const file = path.join(SCRATCH, 'c-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6) + '.js');
    fs.writeFileSync(file, script);
    const res = spawnSync(process.execPath, [file], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 90_000,
        killSignal: 'SIGKILL',
        env: Object.assign({}, process.env, {
            VANT_BRAIN: SCRATCH_BRAIN,
            VANT_ALLOW_SCRATCH_BRAIN: '1',
            VANT_BRAIN_QUIET: '1',
            VANT_GATE_QUIET: '1',
            VANT_REPO_ROOT: ROOT
        }, extraEnv || {})
    });
    const out = String(res.stdout || '');
    const line = out.split('\n').filter(l => l.startsWith('R26JSON ')).pop();
    assert(res.status === 0, 'child rc=' + res.status + (res.signal ? ' signal=' + res.signal : '') +
        '\n' + out + '\n' + String(res.stderr || ''));
    assert(line, 'child printed no verdict:\n' + out + '\n' + String(res.stderr || ''));
    return JSON.parse(line.slice('R26JSON '.length));
}

const PRELUDE = `
const R = process.env.VANT_REPO_ROOT;
const stream = require(R + '/lib/stream');
const brain = require(R + '/lib/brain');
const out = {};
`;

(async () => {
    const stream = require('../lib/stream');

    function persistedRel(name) {
        // BrainStorage.has() refuses a nested rel (SECURITY_PATH_TRAVERSAL), so
        // check the file the writer actually creates.
        return fs.existsSync(path.join(ROOT, 'models', 'private', SCRATCH_BRAIN, 'stream', name + '.md'));
    }

    await check('R26-S2 an enqueue survives a fresh process', async () => {
        rmrf(path.join(ROOT, 'models', 'private', SCRATCH_BRAIN, 'stream'));
        const r = await stream.enqueue('c2', { task: 'durable' });
        assert(r && r.id, 'enqueue refused: ' + JSON.stringify(r));
        assert(persistedRel('c2'), 'nothing was persisted at stream/c2.md');
        const verdict = child(PRELUDE + `
(async () => {
  const loaded = await stream.load('c2');
  out.loaded = loaded;
  out.list = stream.list('c2').map(w => w.id);
  console.log('R26JSON ' + JSON.stringify(out));
})().catch(e => { console.error('FATAL ' + (e && e.stack)); process.exit(1); });
`);
        assert(verdict.loaded && verdict.loaded.loaded === true,
            'a fresh process did not load the stream: ' + JSON.stringify(verdict.loaded));
        assert(verdict.list.length === 1 && verdict.list[0] === r.id,
            'the queued item did not survive: ' + JSON.stringify(verdict.list));
    });

    await check('R26-S1 deleteStream resolves and removes the persisted row', async () => {
        const r = await stream.enqueue('c3', { task: 'to delete' });
        assert(r && r.id, 'enqueue refused: ' + JSON.stringify(r));
        const del = await stream.deleteStream('c3');
        assert(del && del.deleted === true, 'delete did not answer deleted: ' + JSON.stringify(del));
        assert(del.persistedRemoved === true, 'the persisted row was not removed: ' + JSON.stringify(del));
        assert(!persistedRel('c3'), 'stream/c3.md still exists after delete');
        assert(stream.list('c3').length === 0, 'the in-memory stream survived delete');
    });

    await check('R26-S3 a stock sandbox allows enqueue with an advisory; an explicit deny refuses', async () => {
        const verdict = child(PRELUDE + `
(async () => {
  const fresh = await stream.enqueue('c4', { task: 'stock' });
  out.fresh = fresh && fresh.error ? { error: fresh.error, capability: fresh.capability } : { ok: true, id: fresh.id };
  const sb = require(R + '/lib/sandbox');
  sb.defaultSandbox.setCapabilities({ canRead: true, canWrite: false });
  const denied = await stream.enqueue('c5', { task: 'denied' });
  out.denied = denied && denied.error ? { error: denied.error, capability: denied.capability } : { ok: true };
  console.log('R26JSON ' + JSON.stringify(out));
})().catch(e => { console.error('FATAL ' + (e && e.stack)); process.exit(1); });
`);
        assert(verdict.fresh.ok === true,
            'a stock install still refuses the write: ' + JSON.stringify(verdict.fresh));
        assert(verdict.denied.error === 'sandbox_denied' && verdict.denied.capability === 'canWrite',
            'an explicitly denied sandbox did not refuse typed: ' + JSON.stringify(verdict.denied));
    });

    await check('R26-S4 two processes enqueueing keep every item', async () => {
        rmrf(path.join(ROOT, 'models', 'private', SCRATCH_BRAIN, 'stream'));
        const worker = PRELUDE + `
(async () => {
  const tag = process.env.R26_TAG || 'x';
  for (let i = 0; i < 10; i++) {
    const r = await stream.enqueue('c6', { task: tag + '-' + i });
    if (!r || r.error) { console.log('R26JSON ' + JSON.stringify({ error: r })); process.exit(0); }
  }
  console.log('R26JSON ' + JSON.stringify({ ok: true, tag }));
})().catch(e => { console.error('FATAL ' + (e && e.stack)); process.exit(1); });
`;
        const a = child(worker, { R26_TAG: 'a' });
        const b = child(worker, { R26_TAG: 'b' });
        assert(a.ok && b.ok, 'a writer failed: ' + JSON.stringify([a, b]));
        const verdict = child(PRELUDE + `
(async () => {
  const loaded = await stream.load('c6');
  out.count = stream.list('c6').length;
  out.loaded = loaded;
  console.log('R26JSON ' + JSON.stringify(out));
})().catch(e => { console.error('FATAL ' + (e && e.stack)); process.exit(1); });
`);
        assert(verdict.count === 20,
            'lost updates: the queue holds ' + verdict.count + ' of 20 (two writers x 10)');
    });

    await check('R26-S5 listStack answers the process streams once, labelled', async () => {
        await stream.enqueue('c7', { task: 'stack' });
        const rows = stream.listStack();
        assert(Array.isArray(rows), 'listStack did not answer an array');
        const mine = rows.filter(r => r && r.stream === 'c7');
        assert(mine.length === 1, 'listStack returned ' + mine.length + ' entries for c7: ' + JSON.stringify(rows));
        assert(mine[0].total >= 1, 'the entry carries no info: ' + JSON.stringify(mine[0]));
        const stats = stream.getStackStats();
        assert(Number.isInteger(stats.totalStreams) && !Number.isNaN(stats.totalStreams),
            'totalStreams is not a number: ' + JSON.stringify(stats.totalStreams));
    });

    await check('R26-S6 completed work leaves the index (a second complete is not found)', async () => {
        const r = await stream.enqueue('c8', { task: 'finish' });
        const item = await stream.poll('c8');
        assert(item && item.id === r.id, 'poll did not hand out the item: ' + JSON.stringify(item));
        const done = await stream.complete(r.id, { ok: true });
        assert(done && done.status === 'completed', 'complete refused: ' + JSON.stringify(done));
        const again = await stream.complete(r.id, { ok: true });
        assert(again && /Work not found/.test(again.error || ''),
            'the completed item is still in the work index: ' + JSON.stringify(again));
        // The queue row keeps the history (status completed).
        assert(stream.list('c8', { status: 'completed' }).length === 1,
            'the completed row left the queue as well');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
