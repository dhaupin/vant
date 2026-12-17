#!/usr/bin/env node
/**
 * Horcrux shard integrity (vant#592).
 *
 * THE GAP: a stone split into shards across locations was counted, never
 * verified. A shard that rotted on disk looked present and contributed
 * garbage at restore time. These pins attach the contract:
 *   - a corrupted shard is NAMED and EXCLUDED (never counted toward quorum);
 *   - reconstruction below threshold REFUSES with a typed error;
 *   - corrupt shards do not block a quorum (the drill), but `strict` refuses;
 *   - a payload that does not match its hash is refused as plausible garbage;
 *   - duplicate indices and mixed sets are refused, not invented over.
 *
 * Pre-fix the module exports no shard functions, so every pin here fails.
 *
 * Run: node tests/horcrux-integrity.test.js
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const ROOT = path.resolve(__dirname, '..');

const shards = require(path.join(ROOT, 'lib', 'horcrux-census.js'));

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
    if (ok) {
        passed++;
        console.log('  \u2713 ' + name);
    } else {
        failed++;
        console.log('  \u2717 ' + name + ': ' + (detail || 'assertion failed'));
    }
}
function throwsCode(fn, code) {
    try {
        fn();
        return { ok: false, reason: 'did not throw' };
    } catch (e) {
        return { ok: e && e.code === code, reason: e && e.message, code: e && e.code };
    }
}
function corrupt(file) {
    const shard = JSON.parse(fs.readFileSync(file, 'utf8'));
    const bytes = Buffer.from(shard.data, 'base64');
    bytes[0] ^= 0xff;
    shard.data = bytes.toString('base64');   // hash left stale on purpose
    fs.writeFileSync(file, JSON.stringify(shard));
}
function shardFile(dir, index) {
    return path.join(dir, 'shard-' + String(index).padStart(2, '0') + '.shard.json');
}

console.log('\n\ud83e\uddf1 HORCRUX SHARD INTEGRITY PINS\n');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-horcrux-shards-'));
const PAYLOAD = 'brain-state:' + 'axolotl-'.repeat(8);

try {
    // -----------------------------------------------------------------------
    // Group 1: a healthy set verifies and rebuilds
    // -----------------------------------------------------------------------
    const written = shards.writeShardSet(dir, PAYLOAD, { total: 5, threshold: 3, setId: 'drill-set' });
    check('a 5-of-3 set writes one file per shard', written.files.length === 5, JSON.stringify(written));

    const clean = shards.censusShards(dir);
    check('a clean set reports every shard valid', clean.valid === 5 && clean.corrupt.length === 0, JSON.stringify(clean.corrupt));
    check('a clean set is reconstructable', clean.reconstructable === true && clean.complete === true, JSON.stringify(clean.sets));
    const rebuilt = shards.reconstructShards(dir);
    check('a clean set rebuilds byte-for-byte', rebuilt.verified === true && rebuilt.payload === PAYLOAD, JSON.stringify(rebuilt.used));

    // -----------------------------------------------------------------------
    // Group 2: a corrupted shard is named and excluded
    // -----------------------------------------------------------------------
    corrupt(shardFile(dir, 2));
    const after = shards.censusShards(dir);
    check('the corrupt shard is NAMED', after.corrupt.length === 1 && /shard-02\.shard\.json$/.test(after.corrupt[0].file),
        JSON.stringify(after.corrupt));
    check('the corrupt shard is EXCLUDED from the valid count', after.valid === 4
        && !after.validShards.some((v) => v.index === 2), JSON.stringify(after.validShards.map((v) => v.index)));
    check('a quorum survives one corrupt shard (reconstructable)', after.reconstructable === true,
        JSON.stringify(after.sets));

    // -----------------------------------------------------------------------
    // Group 3: reconstruction from the rest, and strict refusal
    // -----------------------------------------------------------------------
    const drill = shards.reconstructShards(dir);
    check('reconstruction succeeds from the remaining shards', drill.verified === true
        && drill.payload === PAYLOAD && drill.used.length === 3 && !drill.used.includes(2),
        JSON.stringify(drill.used));
    check('the excluded shard is named in the reconstruction result', drill.excluded.length === 1
        && /shard-02/.test(drill.excluded[0].file), JSON.stringify(drill.excluded));

    const strict = throwsCode(() => shards.reconstructShards(dir, { strict: true }), 'E_HORCRUX_SHARD_CORRUPT');
    check('strict reconstruction REFUSES a corrupt shard (typed)', strict.ok, JSON.stringify(strict));
    check('the strict refusal names the corrupted file', /shard-02\.shard\.json/.test(strict.reason || ''),
        strict.reason);

    // -----------------------------------------------------------------------
    // Group 4: below threshold refuses
    // -----------------------------------------------------------------------
    corrupt(shardFile(dir, 3));
    corrupt(shardFile(dir, 4));
    const short = shards.censusShards(dir);
    check('3 corrupt shards leave 2 valid of 3 required', short.valid === 2 && short.corrupt.length === 3,
        JSON.stringify({ valid: short.valid, corrupt: short.corrupt.length }));
    check('the set reports NOT reconstructable', short.reconstructable === false, JSON.stringify(short.sets));
    const quorum = throwsCode(() => shards.reconstructShards(dir), 'E_HORCRUX_SHARD_QUORUM');
    check('reconstruction below threshold REFUSES (typed)', quorum.ok, JSON.stringify(quorum));

    // -----------------------------------------------------------------------
    // Group 5: plausible garbage is refused
    // -----------------------------------------------------------------------
    const set = shards.splitShards('the real payload', { total: 3, threshold: 2, setId: 'hash-set' });
    const wrong = require('crypto').createHash('sha256').update('a different payload').digest('hex');
    for (const s of set) {
        s.payloadHash = wrong;
        const core = {
            schema: s.schema, setId: s.setId, index: s.index, total: s.total,
            threshold: s.threshold, payloadHash: s.payloadHash, data: s.data
        };
        s.hash = require('crypto').createHash('sha256').update(JSON.stringify(core)).digest('hex');
    }
    const garbage = throwsCode(() => shards.reconstructShards(set), 'E_HORCRUX_SHARD_PAYLOAD');
    check('a payload that does not match its hash is REFUSED (typed)', garbage.ok, JSON.stringify(garbage));

    // -----------------------------------------------------------------------
    // Group 6: duplicate index and an empty directory refuse
    // -----------------------------------------------------------------------
    const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-horcrux-shards-dup-'));
    try {
        fs.writeFileSync(path.join(dir3, 'shard-01.shard.json'), JSON.stringify(
            shards.splitShards(PAYLOAD, { total: 3, threshold: 2, setId: 'dup-set' })[0]
        ));
        fs.copyFileSync(path.join(dir3, 'shard-01.shard.json'), path.join(dir3, 'shard-01-copy.shard.json'));
        const dup = shards.censusShards(dir3);
        check('a duplicate shard index is NAMED as corrupt', dup.corrupt.some((c) => /duplicate shard index/.test(c.reason)),
            JSON.stringify(dup.corrupt));
        const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-horcrux-shards-empty-'));
        check('an empty shard directory is not reconstructable', shards.censusShards(empty).reconstructable === false);
        const none = throwsCode(() => shards.reconstructShards(empty), 'E_HORCRUX_SHARD_NO_VALID');
        check('reconstruction from no shards REFUSES (typed)', none.ok, JSON.stringify(none));
        fs.rmSync(empty, { recursive: true, force: true });
    } finally {
        fs.rmSync(dir3, { recursive: true, force: true });
    }
} finally {
    fs.rmSync(dir, { recursive: true, force: true });
    try { fs.rmSync(path.join(os.tmpdir(), 'vant-horcrux-shards-payload-'), { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

console.log('');
console.log('  ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
