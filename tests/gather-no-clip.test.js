'use strict';

/**
 * A gathered body is never clipped (T1285-VANT-BGBPV).
 *
 * MEASURED before this round, on `origin/axolotl` (b4497d69): the gather already
 * chunks a file over MAX_GATHER_FILE_BYTES (100000), so nothing it builds today
 * is cut - but the bound's comment claimed "never clipped" while the two
 * SHIPPED boot stones prove the era that clipped, and one of those shapes is
 * invisible to restore:
 *
 *   axolotl-p_axolotl2026.svg      vant/.audit.json            len 100000, size 1473948
 *   axolotl-p_axolotl-os-2026.svg  buffy/learnings.md          len 100000, size 100000
 *   axolotl-p_axolotl-os-2026.svg  pairing-ride-pilot/.audit.json len 100000, size 100000
 *   axolotl-p_axolotl-os-2026.svg  vant/.guests.json           len 100000, size 100000
 *
 * The first is refused by the length check (round 21). The other three declare
 * the CUT length, so a restore wrote them over a live file - a truncated ledger
 * that makes every later audit write refuse. T1285-VANT-GST1 patched the
 * `.guests.json` case by name; this suite pins the general rule (a JSON body of
 * exactly the bound that does not parse is a capture artifact, never content)
 * and the ceiling that replaces the clip's silent loss with a named refusal.
 *
 * Discrimination, MEASURED against a worktree of the pre-fix tip (b4497d69):
 * 5 passed / 2 failed there. N4 (the ceiling) and N5 (the generalized clip
 * guard - `.audit.json` at the bound was written over the live ledger) fail
 * pre-fix. N1/N2/N3 grade the chunk path, which ALREADY carried every byte, so
 * they hold both ways: they are the control that stops this round's change from
 * breaking the path it relies on, not a reproduction of a clip. N4b and N6 are
 * controls too (a caller may only lower the ceiling; a markdown body at the
 * bound is content). Saying which is which is the point - an absence is not a
 * flip.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const scratchBrain = require('./scratch-brain').scratchBrain;

const BRAIN = scratchBrain('gather-no-clip-' + process.pid.toString(36));
const BRAIN_DIR = path.join(ROOT, 'models', 'private', BRAIN);

const transform = require(path.join(ROOT, 'lib', 'transform'));

const pending = [];
function pin(name, fn) { pending.push({ name, fn }); }

function writeBrainFile(rel, body) {
    const full = path.join(BRAIN_DIR, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
    return full;
}

/**
 * A VALID JSON ledger of exactly `bytes` bytes: one audit row whose `n` field is
 * padded, so the document ends on its closing bracket at the exact length.
 */
function ledgerOf(bytes) {
    const head = '[{"seq":1,"at":"2026-12-31T00:00:00.000Z","action":"act","agent":"pin","data":{"n":"';
    const tail = '"}}]';
    const pad = bytes - head.length - tail.length;
    assert(pad >= 0, 'fixture needs at least ' + (head.length + tail.length) + ' bytes');
    const body = head + 'x'.repeat(pad) + tail;
    assert.strictEqual(body.length, bytes);
    JSON.parse(body);
    return body;
}

function recordsFor(bs, rel) {
    return (bs.brains[BRAIN].files || []).filter((f) => f.path === rel);
}

pin('N1 a body over the bound gathers as chunks that carry every byte', async () => {
    const body = ledgerOf(100001);
    writeBrainFile('.audit.json', body);
    const bs = await transform.gatherBrainStorage({ brains: [BRAIN] });
    const recs = recordsFor(bs, '.audit.json');
    assert(recs.length > 1, 'a 100001-byte file must be held as ordered chunks, got ' + recs.length + ' record(s)');
    assert(recs.every((r) => r.chunk), 'every record of a chunked file carries chunk metadata');
    assert.strictEqual(recs.reduce((a, r) => a + r.content.length, 0), body.length,
        'the chunk bodies must sum to the file size');
    assert.strictEqual(recs[0].chunk.fileSize, body.length, 'the group declares the whole-file size');
    assert(recs.every((r) => r.content.length <= 48000), 'no record is larger than GATHER_CHUNK_BYTES');
    const listed = (bs.chunked || []).find((c) => c.path === '.audit.json');
    assert(listed && listed.size === body.length, 'the chunked census names the file and its size');
});

pin('N2 the chunked file restores byte-identical, and size equals content length', async () => {
    const body = ledgerOf(100001);
    writeBrainFile('.audit.json', body);
    const bs = await transform.gatherBrainStorage({ brains: [BRAIN] });
    fs.unlinkSync(path.join(BRAIN_DIR, '.audit.json'));
    const res = await transform.restore({ brainStorage: bs });
    const landed = fs.readFileSync(path.join(BRAIN_DIR, '.audit.json'), 'utf8');
    assert.strictEqual(landed.length, body.length, 'the restored body is the whole file (' + landed.length + ' of ' + body.length + ')');
    assert.strictEqual(landed, body, 'the restored bytes are the gathered bytes');
    assert.strictEqual(res.brainFiles.landed >= 1, true, 'the file landed');
    const rec = recordsFor(bs, '.audit.json')[0];
    assert.strictEqual(rec.size, rec.content.length, 'a record declares the length of the body it carries');
});

pin('N3 a body at exactly the bound is ONE whole record, size == content', async () => {
    const body = ledgerOf(100000);
    assert.strictEqual(body.length, 100000);
    writeBrainFile('.audit.json', body);
    const bs = await transform.gatherBrainStorage({ brains: [BRAIN] });
    const recs = recordsFor(bs, '.audit.json');
    assert.strictEqual(recs.length, 1, 'the bound itself is not chunked');
    assert.strictEqual(recs[0].chunk, undefined, 'no chunk metadata at the bound');
    assert.strictEqual(recs[0].content.length, 100000);
    assert.strictEqual(recs[0].size, recs[0].content.length, 'recorded size equals the content it carries');
    assert.strictEqual(recs[0].content, body, 'the whole body is present, not a prefix');
});

pin('N4 a body over the ceiling is REFUSED by name, never clipped', async () => {
    const body = ledgerOf(200001);
    writeBrainFile('.audit.json', body);
    let threw = null;
    try {
        await transform.gatherBrainStorage({ brains: [BRAIN], maxFileBytes: 200000 });
    } catch (e) { threw = e; }
    assert(threw, 'a file over the ceiling must refuse the gather');
    assert.strictEqual(threw.code, 'E_GATHER_FILE_TOO_LARGE', 'typed code, got ' + threw.code);
    assert.strictEqual(threw.retryable, false);
    assert(/\.audit\.json/.test(threw.message), 'the refusal names the file: ' + threw.message);
    assert(threw.message.indexOf('200001') !== -1, 'the refusal names the size');
    assert(threw.message.indexOf('200000') !== -1, 'the refusal names the limit');
    assert(threw.details && threw.details.size === 200001 && threw.details.limit === 200000,
        'the details carry the file, size and limit as data');
});

pin('N4b the ceiling is the absurd default and a caller can only lower it', async () => {
    const body = ledgerOf(200001);
    writeBrainFile('.audit.json', body);
    // The default ceiling is 64 MiB: a 200 KB ledger is comfortably under it.
    const bs = await transform.gatherBrainStorage({ brains: [BRAIN] });
    assert.strictEqual(recordsFor(bs, '.audit.json').length, 5, '200001 bytes gather as 5 chunk records by default');
    // A caller cannot RAISE the ceiling past the default (a pin asks for 1 GB).
    let threw = null;
    try {
        await transform.gatherBrainStorage({ brains: [BRAIN], maxFileBytes: 1024 * 1024 * 1024 });
    } catch (e) { threw = e; }
    assert.strictEqual(threw, null, 'a request to raise the ceiling is clamped, not refused');
});

pin('N5 a legacy clipped ledger record is REFUSED; a real one of the same size lands', async () => {
    // The shipped stone's shape: a JSON body cut at the bound, declaring the CUT
    // length, so the length check cannot see it.
    const cut = ledgerOf(120000).slice(0, 100000);
    assert.strictEqual(cut.length, 100000);
    assert.throws(() => JSON.parse(cut), 'the fixture is a real cut (invalid JSON)');
    const live = ledgerOf(4000);
    writeBrainFile('.audit.json', live);
    const payload = {
        brainStorage: { loaded: true, complete: true, brains: { [BRAIN]: { type: 'private', files: [
            { path: '.audit.json', content: cut, size: cut.length, type: 'json' }
        ] } } }
    };
    await transform.restore(payload);
    assert.strictEqual(fs.readFileSync(path.join(BRAIN_DIR, '.audit.json'), 'utf8'), live,
        'the live ledger keeps its bytes; a clipped capture is never written over it');

    // Control: a real JSON file of exactly the bound is content and must land.
    const real = ledgerOf(100000);
    JSON.parse(real);
    const payload2 = {
        brainStorage: { loaded: true, complete: true, brains: { [BRAIN]: { type: 'private', files: [
            { path: '.audit.json', content: real, size: real.length, type: 'json' }
        ] } } }
    };
    await transform.restore(payload2);
    assert.strictEqual(fs.readFileSync(path.join(BRAIN_DIR, '.audit.json'), 'utf8'), real,
        'a valid JSON body of exactly the bound is restored');
});

pin('N6 a non-JSON body at the bound still lands (the guard is deliberately narrow)', async () => {
    // `buffy/learnings.md` in the shipped stone is cut markdown: prose has no
    // parser to prove it, so the guard does not guess. It refuses only a JSON
    // body that cannot parse, which is the shape that corrupts a ledger.
    const md = '# lessons\n\n' + '- the stone holds what it says it holds\n'.repeat(2800);
    const body = md.slice(0, 100000);
    assert.strictEqual(body.length, 100000);
    const payload = {
        brainStorage: { loaded: true, complete: true, brains: { [BRAIN]: { type: 'private', files: [
            { path: 'learnings.md', content: body, size: body.length, type: 'md' }
        ] } } }
    };
    const res = await transform.restore(payload);
    const landed = fs.readFileSync(path.join(BRAIN_DIR, 'learnings.md'), 'utf8');
    assert.strictEqual(landed.length, 100000, 'a markdown body of exactly the bound is content and lands');
    assert.strictEqual(res.brainFiles.landed >= 1, true);
});

(async () => {
    let failed = 0;
    for (const p of pending) {
        try {
            await p.fn();
            console.log('  \u2713 ' + p.name);
        } catch (e) {
            failed++;
            console.log('  \u2717 ' + p.name + '\n      ' + (e && e.message));
        }
    }
    console.log('\n=== gather-no-clip pins: ' + (pending.length - failed) + ' passed, ' + failed + ' failed ===');
    if (failed) process.exitCode = 1;
})();
