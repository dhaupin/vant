#!/usr/bin/env node
/**
 * Audit round 50 pins - the queue that could not be written once it got big.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round50-stream.test.js
 *
 * THE DEFECT (measured pre-fix): _persist() serialized the WHOLE queue into
 * ONE brain document. VAF refuses any single string over MAX_STRING_LENGTH
 * (100000), so at the 46th 2000-char task the enqueue threw
 * `VAF_TOO_LONG content too long: max 100000` and every later enqueue,
 * poll, complete and fail threw the same way: the stream could never
 * persist again, and nothing said so.
 *
 *   R50-S1  a queue that outgrows one document still persists (shards + a
 *           manifest last), and no shard is itself too big for VAF.
 *   R50-S2  a FRESH process loads every row of a sharded queue, in order.
 *   R50-S3  an item too big for a shard is NAMED (manifest.dropped and an
 *           `item_too_large` verdict), never silently dropped.
 *   R50-S4  a missing shard is reported (complete:false + missingParts),
 *           not papered over as a whole queue.
 *   R50-S5  deleteStream removes the manifest and every shard.
 *   R50-S6  a queue that fits still writes ONE plain array (no manifest), so
 *           existing stream files keep working; and init() never enumerates
 *           a shard as a stream of its own.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round50-stream');
const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'r50stream' + Date.now().toString(36)
);
const STREAM_DIR = path.join(ROOT, 'models', 'private', SCRATCH_BRAIN, 'stream');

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
function child(script) {
    fs.mkdirSync(SCRATCH, { recursive: true });
    const file = path.join(SCRATCH, 'c-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6) + '.js');
    fs.writeFileSync(file, script);
    const res = spawnSync(process.execPath, [file], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 120_000,
        killSignal: 'SIGKILL',
        env: Object.assign({}, process.env, {
            VANT_BRAIN: SCRATCH_BRAIN,
            VANT_ALLOW_SCRATCH_BRAIN: '1',
            VANT_BRAIN_QUIET: '1',
            VANT_GATE_QUIET: '1',
            VANT_REPO_ROOT: ROOT
        })
    });
    const out = String(res.stdout || '');
    const line = out.split('\n').filter(l => l.startsWith('R50JSON ')).pop();
    assert(res.status === 0, 'child rc=' + res.status + (res.signal ? ' signal=' + res.signal : '') +
        '\n' + out + '\n' + String(res.stderr || ''));
    assert(line, 'child printed no verdict:\n' + out + '\n' + String(res.stderr || ''));
    return JSON.parse(line.slice('R50JSON '.length));
}

const PRELUDE = `
const R = process.env.VANT_REPO_ROOT;
const stream = require(R + '/lib/stream');
const out = {};
`;
const END = `console.log('R50JSON ' + JSON.stringify(out));`;

/** Files on disk for one stream name, as { name: bytes }. */
function streamFiles(name) {
    if (!fs.existsSync(STREAM_DIR)) return {};
    const rows = {};
    for (const f of fs.readdirSync(STREAM_DIR)) {
        if (f === name + '.md' || f.startsWith(name + '.part-')) {
            rows[f] = fs.statSync(path.join(STREAM_DIR, f)).size;
        }
    }
    return rows;
}

function readDoc(name) {
    return JSON.parse(fs.readFileSync(path.join(STREAM_DIR, name + '.md'), 'utf8'));
}

function partFiles(name, manifest) {
    const rows = [];
    for (let i = 0; i < manifest.parts; i++) {
        rows.push(name + '.part-' + manifest.gen + '-' + i + '.md');
    }
    return rows;
}

(async () => {
    const stream = require('../lib/stream');

    await check('R50-S1 a queue past one VAF document persists as shards, each under the cap', async () => {
        rmrf(STREAM_DIR);
        const name = 'big' + Date.now().toString(36);
        const pad = 'x'.repeat(2000);
        let sawShardVerdict = null;
        let last = null;
        // 60 x ~2 KB: the whole-array JSON crosses 90 KB around item 45 and the
        // VAF cap (100 KB) before item 50 - exactly where the old writer threw.
        for (let i = 0; i < 60; i++) {
            let r;
            try {
                r = await stream.enqueue(name, { i, pad });
            } catch (e) {
                throw new Error('enqueue threw at item ' + i + ': ' + (e.code || e.name) + ' ' + e.message);
            }
            assert(r && r.id, 'enqueue refused at item ' + i + ': ' + JSON.stringify(r));
            assert(r.persisted === true, 'item ' + i + ' was not reported durable: ' + JSON.stringify(r));
            last = r;
            if (!sawShardVerdict) {
                const doc = readDoc(name);
                if (doc && doc.vantStream === 1) sawShardVerdict = doc;
            }
        }
        assert(last && last.persisted === true, 'the last enqueue did not persist');
        const doc = readDoc(name);
        assert(doc && doc.vantStream === 1, 'the queue never became a sharded manifest: ' + JSON.stringify(doc));
        assert(doc.parts >= 2, 'expected more than one shard, got ' + doc.parts);
        assert(doc.count === 60, 'manifest count is ' + doc.count + ', expected 60');
        const files = streamFiles(name);
        for (const rel of partFiles(name, doc)) {
            assert(files[rel] > 0, 'missing shard ' + rel + ' (files: ' + Object.keys(files).join(',') + ')');
            assert(files[rel] < 100000, 'shard ' + rel + ' is ' + files[rel] + ' bytes, over the VAF cap');
        }
        assert(files[name + '.md'] < 1000, 'the manifest itself is ' + files[name + '.md'] + ' bytes');
    });

    await check('R50-S2 a fresh process loads every row of a sharded queue, in order', async () => {
        // Reuse the sharded stream the previous check left on disk.
        const docs = fs.readdirSync(STREAM_DIR)
            .filter(f => f.startsWith('big') && f.endsWith('.md'))
            .filter(f => { try { return JSON.parse(fs.readFileSync(path.join(STREAM_DIR, f), 'utf8')).vantStream === 1; } catch (e) { return false; } });
        assert(docs.length >= 1, 'no sharded manifest on disk to load');
        const target = docs[0].replace(/\.md$/, '');
        const verdict = child(PRELUDE + `
(async () => {
  const loaded = await stream.load(${JSON.stringify(target)});
  out.loaded = loaded;
  out.items = stream.list(${JSON.stringify(target)}).map(w => w.task && w.task.i);
  out.streams = stream.list();
  ${END}
})().catch(e => { console.error('FATAL ' + (e && e.stack)); process.exit(1); });
`);
        assert(verdict.loaded && verdict.loaded.loaded === true,
            'a fresh process did not load the sharded queue: ' + JSON.stringify(verdict.loaded));
        assert(verdict.loaded.complete === true,
            'the loaded queue is not complete: ' + JSON.stringify(verdict.loaded));
        assert(verdict.loaded.items === 60, 'loaded ' + verdict.loaded.items + ' of 60 items');
        assert(JSON.stringify(verdict.items) === JSON.stringify(Array.from({ length: 60 }, (_, i) => i)),
            'the rows came back out of order or missing: ' + JSON.stringify(verdict.items));
        assert(!verdict.streams.some(s => String(s).includes('.part-')),
            'init-visible list enumerated a shard as a stream: ' + JSON.stringify(verdict.streams));
    });

    await check('R50-S3 an item too big for a shard is named, not silently dropped', async () => {
        rmrf(STREAM_DIR);
        const name = 'wie' + Date.now().toString(36);
        const r = await stream.enqueue(name, { huge: 'y'.repeat(95000) });
        assert(r && r.id, 'the 95 KB item never reached the queue: ' + JSON.stringify(r));
        assert(r.persisted === false, 'the 95 KB item reported durable: ' + JSON.stringify(r));
        assert(r.persistReason === 'item_too_large', 'wrong reason: ' + JSON.stringify(r));
        assert(r.persistCode === 'E_STREAM_ITEM_TOO_LARGE', 'wrong code: ' + JSON.stringify(r));
        const small = await stream.enqueue(name, { small: true });
        assert(small && small.persisted === true, 'the small row after it did not persist: ' + JSON.stringify(small));
        const doc = readDoc(name);
        assert(Array.isArray(doc.dropped) && doc.dropped.includes(r.id),
            'the manifest does not name the dropped row: ' + JSON.stringify(doc));
        const verdict = child(PRELUDE + `
(async () => {
  out.loaded = await stream.load(${JSON.stringify(name)});
  out.tasks = stream.list(${JSON.stringify(name)}).map(w => w.task);
  ${END}
})().catch(e => { console.error('FATAL ' + (e && e.stack)); process.exit(1); });
`);
        assert(verdict.loaded && verdict.loaded.loaded === true, 'the queue did not load: ' + JSON.stringify(verdict.loaded));
        assert(verdict.loaded.complete === false || (verdict.loaded.dropped || []).length === 1,
            'the dropped row is invisible on load: ' + JSON.stringify(verdict.loaded));
        assert(verdict.tasks.some(t => t && t.small === true),
            'the storable row was lost with the oversized one: ' + JSON.stringify(verdict.tasks));
        assert(!verdict.tasks.some(t => t && t.huge), 'a 95 KB row cannot have been stored');
    });

    await check('R50-S4 a missing shard is reported, not papered over', async () => {
        rmrf(STREAM_DIR);
        const name = 'torn' + Date.now().toString(36);
        const pad = 'z'.repeat(2000);
        for (let i = 0; i < 60; i++) await stream.enqueue(name, { i, pad });
        const doc = readDoc(name);
        assert(doc.vantStream === 1 && doc.parts >= 2, 'expected shards: ' + JSON.stringify(doc));
        const victim = partFiles(name, doc)[1];
        fs.rmSync(path.join(STREAM_DIR, victim));
        const verdict = child(PRELUDE + `
(async () => {
  out.loaded = await stream.load(${JSON.stringify(name)});
  ${END}
})().catch(e => { console.error('FATAL ' + (e && e.stack)); process.exit(1); });
`);
        assert(verdict.loaded && verdict.loaded.loaded === true, 'nothing loaded: ' + JSON.stringify(verdict.loaded));
        assert(verdict.loaded.complete === false, 'a queue missing a shard reported complete: ' + JSON.stringify(verdict.loaded));
        assert(JSON.stringify(verdict.loaded.missingParts) === '[1]',
            'the missing shard is not named: ' + JSON.stringify(verdict.loaded));
        assert(verdict.loaded.items > 0 && verdict.loaded.items < 60,
            'the surviving shards were not loaded: ' + JSON.stringify(verdict.loaded));
    });

    await check('R50-S5 deleteStream removes the manifest and every shard', async () => {
        const docs = fs.readdirSync(STREAM_DIR).filter(f => f.endsWith('.md') && !f.includes('.part-'));
        assert(docs.length === 1, 'expected one live manifest, found ' + JSON.stringify(docs));
        const name = docs[0].replace(/\.md$/, '');
        const doc = readDoc(name);
        // R50-S4 deliberately removed one shard, so the expectation is what is
        // actually on disk - a delete cannot remove a file that is already gone.
        const onDiskParts = partFiles(name, doc).filter(f => fs.existsSync(path.join(STREAM_DIR, f)));
        assert(onDiskParts.length >= 1, 'no shards were left to delete');
        const del = await stream.deleteStream(name);
        assert(del && del.deleted === true, 'delete refused: ' + JSON.stringify(del));
        assert(del.persistedRemoved === true, 'the manifest row was not removed: ' + JSON.stringify(del));
        assert(del.partsExpected === doc.parts, 'delete expected ' + del.partsExpected + ' shards, manifest said ' + doc.parts);
        assert(del.partsRemoved === onDiskParts.length,
            'delete removed ' + del.partsRemoved + ' of ' + onDiskParts.length + ' shards on disk');
        // A partial delete (a missing shard) is visible in the verdict, never
        // reported as a complete removal.
        assert(del.partsRemovedComplete === (del.partsRemoved === del.partsExpected),
            'partial deletes are mis-reported: ' + JSON.stringify(del));
        const left = Object.keys(streamFiles(name));
        assert(left.length === 0, 'shards survived the delete: ' + JSON.stringify(left));
    });

    await check('R50-S6 a queue that fits still writes one plain array; shards are never streams', async () => {
        rmrf(STREAM_DIR);
        const name = 'small' + Date.now().toString(36);
        const r = await stream.enqueue(name, { task: 'fits' });
        assert(r && r.persisted === true, 'small enqueue refused: ' + JSON.stringify(r));
        const doc = readDoc(name);
        assert(Array.isArray(doc), 'a small queue stopped being a plain array: ' + JSON.stringify(doc));
        assert(doc.length === 1 && doc[0].id === r.id, 'the plain array lost the row: ' + JSON.stringify(doc));
        const verdict = child(PRELUDE + `
(async () => {
  out.loaded = await stream.load(${JSON.stringify(name)});
  out.init = await stream.init();
  out.streams = stream.list();
  ${END}
})().catch(e => { console.error('FATAL ' + (e && e.stack)); process.exit(1); });
`);
        assert(verdict.loaded && verdict.loaded.loaded === true, 'a plain array no longer loads: ' + JSON.stringify(verdict.loaded));
        assert(!('complete' in verdict.loaded), 'a plain array grew a shard verdict: ' + JSON.stringify(verdict.loaded));
        assert(verdict.loaded.items === 1, 'a plain array loaded ' + verdict.loaded.items + ' rows');
        assert(verdict.init && verdict.init.loaded >= 1, 'init loaded nothing: ' + JSON.stringify(verdict.init));
        assert(!verdict.streams.some(s => String(s).includes('.part-')),
            'a shard was enumerated as a stream: ' + JSON.stringify(verdict.streams));
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
