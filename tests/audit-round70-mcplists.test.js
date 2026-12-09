#!/usr/bin/env node
/**
 * Round 70 - `traveler_list` read a damaged ledger as an empty roster.
 *
 * Round 68 made every reader in `lib/traveler.js` refuse a torn, truncated or
 * foreign ledger with `E_TRAVELER_LEDGER`. The MCP door kept its own read:
 *
 *   let ledger = { travelers: [] };
 *   try { ledger = JSON.parse(fs.readFileSync(T._ledgerPath(), 'utf8')); }
 *   catch (e) { /* an absent ledger is an honest empty roster *\/ }
 *
 * so a corrupt ledger, an unreadable path (EISDIR), a foreign store and a
 * non-array `travelers` field all answered `{ ids: [], count: 0 }` - the same
 * answer as a node that never landed a traveler. The door now follows the
 * ledger's own law: only ENOENT is an empty roster; damage refuses by name and
 * the bytes are never touched.
 *
 * Which pins are discriminating: R70-T1, R70-T2, R70-T3, R70-T4 and R70-T7
 * fail on the pre-fix door. R70-T5 (absent ledger) and R70-T6 (healthy ledger)
 * are controls and pass in both trees.
 *
 * Run: node tests/audit-round70-mcplists.test.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r70-'));
process.env.VANT_BRAIN = '';
process.env.VANT_GATE_QUIET = '1';
process.env.VANT_TMP_ROOT = path.join(tmp, 'tmp-space');
process.chdir(tmp);

const T = require(path.join(ROOT, 'lib', 'traveler'));
const mcp = require(path.join(ROOT, 'lib', 'mcp'));

const ledgerPath = T._ledgerPath();
const ledgerDir = path.dirname(ledgerPath);
const run = () => mcp.methods.get('traveler_list').handler({});
const reap = () => { try { fs.rmSync(ledgerPath, { recursive: true, force: true }); } catch (_e) { /* best effort */ } };
const write = (body) => {
    fs.mkdirSync(ledgerDir, { recursive: true });
    reap();
    fs.writeFileSync(ledgerPath, body);
};
const id = (c) => c.repeat(64);

let passed = 0;
let failed = 0;
const results = [];

(async () => {
    console.log('\n\ud83e\uddf3 THE DOOR READS THE TRAVELER LEDGER HONESTLY\n');

    // T1: torn JSON is damage, not an empty roster.
    write('{ "travelers": [ { "id": "abc" ');
    await checkAsync('R70-T1 a corrupt ledger refuses with E_TRAVELER_LEDGER', async () => {
        await assert.rejects(run, (e) => {
            assert.strictEqual(e && e.code, 'E_TRAVELER_LEDGER', 'code: ' + (e && e.code));
            return true;
        });
    });

    // T2: a foreign store must never be listed (or overwritten) as ours.
    write(JSON.stringify({ kind: 'some-other-store', rows: [] }));
    await checkAsync('R70-T2 a foreign ledger refuses instead of listing nothing', async () => {
        await assert.rejects(run, (e) => e && e.code === 'E_TRAVELER_LEDGER');
    });

    // T3: a non-array `travelers` field is damage (pre-fix: raw TypeError).
    write(JSON.stringify({ kind: 'vant-protocol-state', travelers: 'nope' }));
    await checkAsync('R70-T3 a non-array travelers field refuses typed', async () => {
        await assert.rejects(run, (e) => e && e.code === 'E_TRAVELER_LEDGER');
    });

    // T4: unreadable path (a directory where the file belongs) is damage.
    reap();
    fs.mkdirSync(ledgerPath, { recursive: true });
    await checkAsync('R70-T4 an unreadable ledger path refuses (EISDIR)', async () => {
        await assert.rejects(run, (e) => e && e.code === 'E_TRAVELER_LEDGER');
    });

    // T5 CONTROL: no ledger at all is the honest empty roster.
    reap();
    await checkAsync('R70-T5 CONTROL: an absent ledger lists an empty roster', async () => {
        const out = await run();
        assert.deepStrictEqual(out, { ids: [], count: 0 });
    });

    // T6 CONTROL: a healthy ledger lists newest first and honours the cap.
    write(JSON.stringify({
        kind: 'vant-protocol-state',
        travelers: [{ id: id('a'), seq: 1 }, { id: id('b'), seq: 2 }]
    }));
    await checkAsync('R70-T6 CONTROL: a healthy ledger lists ids newest first', async () => {
        const all = await run();
        assert.deepStrictEqual(all.ids, [id('b'), id('a')]);
        const one = await mcp.methods.get('traveler_list').handler({ limit: 1 });
        assert.deepStrictEqual(one.ids, [id('b')]);
        assert.strictEqual(one.count, 2);
    });

    // T7: a marker-less but well-formed ledger is an OLD ledger, not damage.
    write(JSON.stringify({ travelers: [{ id: id('c'), seq: 1 }] }));
    await checkAsync('R70-T7 CONTROL: a marker-less well-formed ledger still lists', async () => {
        const out = await run();
        assert.deepStrictEqual(out.ids, [id('c')]);
    });

    reap();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_e) { /* best effort */ }
    console.log(results.join('\n'));
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})();

async function checkAsync(name, fn) {
    try {
        await fn();
        passed++;
        results.push('  \u2713 ' + name);
    } catch (e) {
        failed++;
        results.push('  \u2717 ' + name + ': ' + (e && e.message ? e.message : String(e)));
    }
}
