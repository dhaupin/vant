#!/usr/bin/env node
/**
 * A BLOCK THE OPERATOR CANNOT SEE (round 349, T1071-VANT-GX4PR)
 *
 * Rounds 344/346/347 made the brute-force lockout real, named it on both doors
 * and gave it an escape hatch (`vant vaf unblock <ip>`). What was still missing
 * was the OPERATOR'S VIEW: `vaf.getStatus().state.blockedIPs` is a COUNT, and
 * `vant health` - the first stop - had no row at all, so a pod refusing its own
 * dashboard could only be diagnosed from the refusals themselves.
 *
 * Pins:
 *   L1 `vaf.blockedList()` answers the address, the wait and the reason, and an
 *      expired row is not listed (the lazy expiry `isBlocked` performs)
 *   L2 `vant health` carries a `vaf-blocks` row: warn naming the address, and
 *      `ok` with nothing blocked (the control)
 *   L3 the deep probe (`health.runChecks`, the `/health?deep=1` lane) names it too
 *   L4 `vant vaf blocked` prints the address in a REAL child process, and
 *      `vant vaf unblock` empties it
 *
 * Run: node tests/vaf-block-visibility.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
require(path.join(ROOT, 'tests', 'scratch-brain')).scratchBrain('rb-vafvis');

const vaf = require(path.join(ROOT, 'lib', 'vaf'));
const report = require(path.join(ROOT, 'lib', 'health-report'));
const health = require(path.join(ROOT, 'lib', 'health'));

let passed = 0, failed = 0;
async function test(name, fn) {
    try { await fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + e.message); }
}

const IP = '203.0.113.77';
function blockIt(ip = IP) { for (let i = 0; i < 7; i++) vaf.recordFailedAttempt(ip, 'pin: repeated wrong key'); }
function unblockIt(ip = IP) { try { vaf.clearBlocked(ip); } catch (e) { /* absent */ } }
function bin(args, env) {
    return execFileSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), ...args], {
        cwd: ROOT, encoding: 'utf8', timeout: 60000,
        env: Object.assign({}, process.env, { VANT_GATE_QUIET: '1' }, env || {})
    });
}

(async () => {
    // Isolate this suite from any block rows another suite in the shard left in
    // the shared .circuit-vaf.json; the visibility law grades only the rows this
    // suite creates.
    try { for (const row of vaf.blockedList()) vaf.clearBlocked(row.ip); } catch (e) { /* absent */ }
    unblockIt();

    await test('L1: blockedList names the address, the wait and the reason; an expired row is not listed', () => {
        blockIt();
        const list = vaf.blockedList();
        assert.strictEqual(list.length, 1, 'the block is not listed: ' + JSON.stringify(list));
        assert.strictEqual(list[0].ip, IP);
        assert.ok(Number.isFinite(list[0].until) && list[0].until > Date.now(), 'until: ' + JSON.stringify(list[0]));
        assert.ok(list[0].secondsLeft >= 1 && list[0].secondsLeft <= 300, 'secondsLeft: ' + list[0].secondsLeft);
        assert.ok(/pin: repeated wrong key/.test(list[0].reason), 'reason lost: ' + list[0].reason);
        assert.deepStrictEqual(vaf.blockedList(Date.now() + 400000), [],
            'an expired row is still listed (the wait is over, the address is not blocked)');
        unblockIt();
        assert.deepStrictEqual(vaf.blockedList(), [], 'a lifted block is still listed');
    });

    await test('L2: vant health carries a vaf-blocks row (warn naming the address; ok as the control)', () => {
        const clean = report.collect({});
        const cleanRow = clean.checks.find((c) => c.id === 'vaf-blocks');
        assert.ok(cleanRow, 'no vaf-blocks row in a clean report');
        assert.strictEqual(cleanRow.status, 'ok', 'clean report row: ' + JSON.stringify(cleanRow));

        blockIt();
        const blocked = report.collect({});
        const row = blocked.checks.find((c) => c.id === 'vaf-blocks');
        assert.ok(row, 'no vaf-blocks row while an address is blocked');
        assert.strictEqual(row.status, 'warn', 'a live block is not a warn: ' + JSON.stringify(row));
        assert.ok(row.detail.includes(IP), 'the row does not name the address: ' + row.detail);
        assert.ok(/vant vaf unblock/.test(row.detail), 'the row does not name the escape hatch: ' + row.detail);
        assert.deepStrictEqual(row.data.addresses, [IP], 'data.addresses: ' + JSON.stringify(row.data));
        assert.strictEqual(blocked.exitCode, 0, 'a warn must not fail the exit code (a deliberate lockout is not a broken install)');
        unblockIt();
    });

    await test('L3: the deep probe (/health?deep=1 lane) names it too', async () => {
        blockIt();
        const rows = await health.runChecks({});
        const row = rows.find((r) => r && r.name === 'vaf-blocks');
        assert.ok(row, 'the deep probe list has no vaf-blocks row: ' + JSON.stringify(rows.map((r) => r && r.name)));
        assert.strictEqual(row.status, 'warn', 'deep probe status: ' + JSON.stringify(row));
        assert.ok((row.message || '').includes(IP), 'deep probe does not name the address: ' + row.message);
        unblockIt();
    });

    await test('L4: vant vaf blocked prints the address in a child process, and unblock empties it', () => {
        blockIt();
        const shown = bin(['vaf', 'blocked']);
        assert.ok(shown.includes(IP), 'the CLI did not name the blocked address: ' + shown.slice(-300));
        assert.ok(/vant vaf unblock/.test(shown), 'the CLI does not name the escape hatch: ' + shown.slice(-300));
        const lifted = bin(['vaf', 'unblock', IP]);
        assert.ok(/Unblocked/.test(lifted), 'unblock output: ' + lifted.slice(-200));
        const after = bin(['vaf', 'blocked']);
        assert.ok(/No active blocks/.test(after), 'the block survived the lift: ' + after.slice(-200));
    });

    unblockIt();
    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) process.exitCode = 1;
})();
