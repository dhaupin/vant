/**
 * Audit round 53 — the stone holds every byte (chunked records)
 *
 * A brain file bigger than one whole-record bound used to be OMITTED from the
 * stone: the measured cases were .audit.json (370 938 bytes),
 * state/governance-decisions.json (108 007) and state/msg-conversations.json
 * (122 835) — the files most worth backing up were never in the backup. The
 * gather seam now writes such a file as ORDERED CHUNKS (each under the record
 * bound, carrying the whole-file digest) and restore reassembles them.
 *
 * Pins:
 *   S1  a 250 KB file round-trips through toHorcrux + fromHorcrux + restore,
 *       byte for byte, and the stone holds it as >1 small chunk record
 *   S2  control: a stone that fits is still ONE plain record per file
 *   S3  a missing chunk is a named refusal — no truncated file is written
 *   S4  a tampered chunk fails the digest — no file is written
 *   S5  a refused chunked restore leaves the live file's bytes alone
 *
 * Run: node tests/audit-round53-stone.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r53-stone-'));
const BIG_BYTES = 250000;
const RECORD_BOUND = 48000; // GATHER_CHUNK_BYTES in lib/transform.js

let passed = 0;
const failures = [];

async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* absent */ } }

function freshTree(name, files = {}) {
    const dir = path.join(SCRATCH, name);
    rmrf(dir);
    fs.mkdirSync(path.join(dir, 'models', 'private', 'vant'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'models', 'state.json'),
        JSON.stringify({ stack: ['vant'], currentBrain: 'vant' }));
    for (const [rel, body] of Object.entries(files)) {
        const full = path.join(dir, 'models', 'private', 'vant', rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, body);
    }
    return dir;
}

function child(cwd, body) {
    const script = `
        const transform = require(${JSON.stringify(path.join(ROOT, 'lib', 'transform.js'))});
        (async () => {
            const out = await (async () => { ${body} })();
            console.log('R53:' + JSON.stringify(out === undefined ? null : out));
            process.exit(0);
        })().catch((e) => {
            console.log('R53-ERROR:' + JSON.stringify({ code: e && e.code, message: e && e.message }));
            process.exit(1);
        });
    `;
    const run = spawnSync(process.execPath, ['-e', script], {
        cwd,
        encoding: 'utf8',
        timeout: 120000,
        env: { ...process.env, VANT_BRAIN: '', VANT_GATE_QUIET: '1' }
    });
    const stdout = String(run.stdout || '');
    const line = stdout.split('\n').find((l) => l.startsWith('R53:'));
    const errLine = stdout.split('\n').find((l) => l.startsWith('R53-ERROR:'));
    assert(line, 'child produced no verdict (rc=' + run.status + '): ' +
        (errLine || String(run.stderr || '').split('\n').slice(-3).join(' | ')));
    return JSON.parse(line.slice('R53:'.length));
}

// Only brainStorage is gathered: the pin is about the stone's record bound,
// not about every other section a full horcrux carries.
const ONLY_BRAIN = `agents:false,teams:false,trust:false,islands:false,runtime:false,
    boot:false,config:false,corpus:false,neurons:false,metrics:false,handlers:false,
    configStorage:false,islandState:false,mode:false,memory:false,consensus:false,
    escrow:false,msg:false,agents2:false,teams2:false,cron:false,lineage:false,
    forum:false,governance:false,habitat:false,crewBus:false,rules:false,
    registry:false,trust2:false,market:false,brainStorage:true,brains:['vant']`;

// toHorcrux refuses an absolute output path outside the tree (VAF traversal),
// so the stone is minted beside the brain it backs up.
function mintStone(srcDir) {
    const result = child(srcDir, `
        const r = await transform.toHorcrux('stone.json', {
            password: 'round53-pw', ${ONLY_BRAIN}
        });
        return r;
    `);
    return { result, stonePath: path.join(srcDir, 'stone.json') };
}

function restoreStone(dstDir, stonePath) {
    return child(dstDir, `
        const data = await transform.fromHorcrux(${JSON.stringify(stonePath)}, { password: 'round53-pw' });
        return await transform.restore(data);
    `);
}

function wrapperOf(stonePath) {
    const verify = require('../lib/horcrux-verify');
    const read = verify.readStone(stonePath, { password: 'round53-pw' });
    assert(read.ok, 'stone did not decode: ' + (read.error || ''));
    return read.wrapper;
}

function payloadOf(stonePath) {
    const wrapper = wrapperOf(stonePath);
    return wrapper.payload || wrapper;
}

function sha256(text) {
    return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

async function main() {
    console.log('\n\u23f3 AUDIT ROUND 53 (STONE CHUNKS)\n');

    // Deterministic 250 KB body with JSON-ish punctuation, so escaping is real.
    const bigBody = JSON.stringify({
        note: 'round-53 chunk round trip',
        rows: Array.from({ length: 7000 }, (_, i) => ({ i, k: 'v' + i, s: 'line ' + i }))
    });
    assert(bigBody.length > BIG_BYTES, 'fixture too small: ' + bigBody.length);

    // ------------------------------------------------------------------ S1
    await test('S1 a >100 KB brain file round-trips through the stone', () => {
        const src = freshTree('src-big', { 'state/big.json': bigBody, 'notes.md': '# small\n' });
        const { result: minted, stonePath: stone } = mintStone(src);
        assert(minted && minted.embedded === false, 'toHorcrux did not write a json stone: ' + JSON.stringify(minted));

        const payload = payloadOf(stone);
        const store = payload.brainStorage;
        assert(store && store.complete === true, 'the stone did not report complete: ' + JSON.stringify(store && store.complete));
        assert(Array.isArray(store.chunked) && store.chunked.length === 1,
            'the oversized file was not recorded as chunked: ' + JSON.stringify(store.chunked));
        assert(store.chunked[0].sha256 === sha256(bigBody), 'the chunked digest is not the file digest');
        const files = store.brains.vant.files;
        const chunkRecords = files.filter((f) => f.chunk && f.chunk.of === 'state/big.json');
        assert(chunkRecords.length >= 4, 'expected several chunk records, got ' + chunkRecords.length);
        assert(chunkRecords.every((f) => f.content.length <= RECORD_BOUND),
            'a chunk record exceeds the record bound');
        assert(store.brains.vant.count === 2,
            'a chunked file must count as ONE file, got count=' + store.brains.vant.count);

        const dst = freshTree('dst-big');
        const result = restoreStone(dst, stone);
        const landed = fs.readFileSync(path.join(dst, 'models', 'private', 'vant', 'state', 'big.json'), 'utf8');
        assert(landed.length === bigBody.length, 'restored length ' + landed.length + ' != ' + bigBody.length);
        assert(sha256(landed) === sha256(bigBody), 'restored bytes differ from the original');
        assert(result.brainFiles && result.brainFiles.landed === 2,
            'both files should land: ' + JSON.stringify(result.brainFiles));
        assert(result.brainFiles.refused === 0, 'a file was refused: ' + JSON.stringify(result.refused));
    });

    // ------------------------------------------------------------------ S2
    await test('S2 control: a stone that fits is still one plain record per file', () => {
        const small = '# notes\n\n' + 'a'.repeat(500) + '\n';
        const src = freshTree('src-small', { 'notes.md': small });
        const { stonePath: stone } = mintStone(src);
        const store = payloadOf(stone).brainStorage;
        const files = store.brains.vant.files;
        assert(files.length === 1, 'expected one record, got ' + files.length);
        assert(!files[0].chunk, 'a small file must not be chunked');
        assert(files[0].content === small, 'the small file body changed');
        assert(store.complete === true && !store.chunked, 'a small stone reported as chunked/incomplete');
    });

    // ------------------------------------------------------------------ S3
    await test('S3 a missing chunk is a named refusal, not a truncated file', () => {
        const stone = path.join(SCRATCH, 'src-big', 'stone.json');
        const broken = wrapperOf(stone);
        const files = broken.payload.brainStorage.brains.vant.files;
        const idx = files.findIndex((f) => f.chunk && f.chunk.of === 'state/big.json' && f.chunk.index === 1);
        assert(idx !== -1, 'fixture is missing chunk 1');
        files.splice(idx, 1);
        const brokenPath = path.join(SCRATCH, 'broken-stone.json');
        fs.writeFileSync(brokenPath, require('../lib/horcrux-verify').sealJsonStone(broken, 'round53-pw'));

        const dst = freshTree('dst-broken');
        const result = restoreStone(dst, brokenPath);
        const target = path.join(dst, 'models', 'private', 'vant', 'state', 'big.json');
        assert(!fs.existsSync(target), 'a partial body was written for the broken chunk group');
        assert(result.brainFiles.refused === 1 && result.brainFiles.landed === 1,
            'the refusal was not counted: ' + JSON.stringify(result.brainFiles));
        const named = (result.errors || []).some((e) => /incomplete/.test(JSON.stringify(e)));
        assert(named, 'no error names the incomplete chunk group: ' + JSON.stringify(result.errors));
    });

    // ------------------------------------------------------------------ S4
    await test('S4 a tampered chunk fails the digest and writes nothing', () => {
        const stone = path.join(SCRATCH, 'src-big', 'stone.json');
        const tampered = wrapperOf(stone);
        const files = tampered.payload.brainStorage.brains.vant.files;
        const chunk = files.find((f) => f.chunk && f.chunk.of === 'state/big.json' && f.chunk.index === 2);
        assert(chunk, 'fixture is missing chunk 2');
        chunk.content = chunk.content.slice(0, -1) + (chunk.content.slice(-1) === 'x' ? 'y' : 'x');
        const tamperedPath = path.join(SCRATCH, 'tampered-stone.json');
        fs.writeFileSync(tamperedPath, require('../lib/horcrux-verify').sealJsonStone(tampered, 'round53-pw'));

        const dst = freshTree('dst-tampered');
        const result = restoreStone(dst, tamperedPath);
        const target = path.join(dst, 'models', 'private', 'vant', 'state', 'big.json');
        assert(!fs.existsSync(target), 'a tampered body was written');
        const named = (result.errors || []).some((e) => /digest/.test(JSON.stringify(e)));
        assert(named, 'no error names the digest mismatch: ' + JSON.stringify(result.errors));
    });

    // ------------------------------------------------------------------ S5
    await test('S5 a refused chunked restore leaves the live file alone', () => {
        const dst = freshTree('dst-live', { 'state/big.json': 'LIVE-BYTES-THAT-MUST-SURVIVE' });
        const tamperedPath = path.join(SCRATCH, 'tampered-stone.json');
        restoreStone(dst, tamperedPath);
        const live = fs.readFileSync(path.join(dst, 'models', 'private', 'vant', 'state', 'big.json'), 'utf8');
        assert(live === 'LIVE-BYTES-THAT-MUST-SURVIVE', 'the refused restore overwrote the live file with: ' + live.slice(0, 40));
    });

    console.log('\n=== round 53 stone chunks: ' + passed + ' passed, ' + failures.length + ' failed ===');
    if (failures.length) {
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
    rmrf(SCRATCH);
}

main().catch((e) => {
    console.log('SUITE ERROR: ' + (e && e.message));
    process.exit(1);
});
