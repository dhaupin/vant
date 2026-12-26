#!/usr/bin/env node
/**
 * Guest + operator-seat ledger hardening (round 366 QA).
 *
 * Pins:
 *   C1  a corrupt guest ledger is refused typed by name, keeps its bytes, and
 *       leaves a `.corrupt-*` evidence copy; no empty roster overwrites it
 *   C2  a corrupt operator-seat ledger does the same
 *   C3  malformed guest rows (null row, non-array tools) refuse typed with
 *       evidence instead of crashing or widening a bad allowlist
 *   C4  malformed operator-seat rows (null row, bad id/name/hash/expiry)
 *       refuse typed with evidence instead of crashing or losing expiry
 *   U1  an unreadable guest ledger refuses typed (never an empty roster)
 *   U2  an unreadable operator-seat ledger refuses typed
 *   L1  a refused lock fails closed for issue; verify falls back to a fresh
 *       disk read and does not write
 *   R1  concurrent child processes issuing guests do not lose rows
 *   R2  a verify racing a revoke never resurrects the guest
 *   R3  concurrent child processes issuing operator seats do not lose rows
 *
 * Authority classification and handler guards live in
 * tests/mcp-guest-authority.test.js.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const scratch = require('./scratch-brain');
const stamp = process.pid + '-' + Date.now().toString(36);
const GBRAIN_CORRUPT = scratch.scratchBrain('gslh-gc-' + stamp);
const GBRAIN_RACE = scratch.scratchBrain('gslh-gr-' + stamp);
const SBRAIN_CORRUPT = scratch.scratchBrain('gslh-sc-' + stamp);
const SBRAIN_RACE = scratch.scratchBrain('gslh-sr-' + stamp);
const GBRAIN_UNREADABLE = scratch.scratchBrain('gslh-gu-' + stamp);
const SBRAIN_UNREADABLE = scratch.scratchBrain('gslh-su-' + stamp);
const GBRAIN_LOCK = scratch.scratchBrain('gslh-gl-' + stamp);
const SBRAIN_LOCK = scratch.scratchBrain('gslh-sl-' + stamp);
const GBRAIN_MALFORMED = scratch.scratchBrain('gslh-gm-' + stamp);
const SBRAIN_MALFORMED = scratch.scratchBrain('gslh-sm-' + stamp);

const GUESTS_PATH = path.join(ROOT, 'lib', 'guests.js');
const SEAT_PATH = path.join(ROOT, 'lib', 'operator-seat.js');
const LOCK_PATH = path.join(ROOT, 'lib', 'lock.js');
const guests = require(GUESTS_PATH);
const operatorSeat = require(SEAT_PATH);
const lock = require(LOCK_PATH);

let passed = 0;
let failed = 0;
async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  OK ' + name);
    } catch (e) {
        failed++;
        console.log('  FAIL ' + name + ' — ' + (e && e.message ? e.message : e));
    }
}

function spawnChild(code, env) {
    const child = spawn(process.execPath, ['-e', code], {
        cwd: ROOT,
        env: {
            ...process.env,
            VANT_ALLOW_SCRATCH_BRAIN: '1',
            VANT_GUESTS_MAX: '500',
            VANT_GATE_QUIET: '1',
            ...env
        },
        stdio: ['pipe', 'pipe', 'pipe']
    });
    let out = '';
    let err = '';
    let exitInfo = null;
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const done = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch (_e) { /* gone */ }
            reject(new Error('child timeout; out=' + out.slice(0, 120) + ' err=' + err.slice(0, 200)));
        }, 25000);
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('exit', (code, signal) => {
            clearTimeout(timer);
            exitInfo = { code, signal };
            if (code === 0) resolve({ out, err });
            else reject(new Error('child exit ' + code + '/' + signal + ': ' + err.slice(0, 300) + ' out=' + out.slice(0, 120)));
        });
    });
    // Avoid an unhandled rejection when a caller only awaits waitFor() on error.
    done.catch(() => {});
    const waitFor = (marker) => new Promise((resolve, reject) => {
        if (out.includes(marker)) return resolve();
        const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch (_e) { /* gone */ }
            reject(new Error('timeout waiting for ' + marker + '; out=' + JSON.stringify(out.slice(0, 120)) + ' err=' + err.slice(0, 200)));
        }, 12000);
        const onData = () => {
            if (out.includes(marker)) {
                clearTimeout(timer);
                child.stdout.off('data', onData);
                resolve();
            }
        };
        child.stdout.on('data', onData);
    });
    const kill = () => { try { child.kill('SIGKILL'); } catch (_e) { /* gone */ } };
    return { child, done, waitFor, kill, get exit() { return exitInfo; } };
}

async function raceChildren(specs) {
    const kids = specs.map((s) => spawnChild(s.code, s.env));
    try {
        await Promise.all(kids.map((k) => k.waitFor('READY')));
        for (const k of kids) k.child.stdin.write('GO\n');
        await Promise.all(kids.map((k) => k.done));
    } finally {
        for (const k of kids) k.kill();
    }
}

(async () => {
    console.log('\nGuest and operator-seat ledger hardening\n');

    await check('C1 corrupt guest ledger refuses typed and keeps evidence', () => {
        const before = guests.issue('before-corrupt', { brain: GBRAIN_CORRUPT, role: 'human' });
        const ledgerPath = guests._ledgerPath(GBRAIN_CORRUPT);
        const corrupt = Buffer.from('{ "guests": [ truncated');
        fs.writeFileSync(ledgerPath, corrupt);
        guests._resetForTest();
        const isCorrupt = (e) => e && e.code === 'E_GUESTS_LEDGER_CORRUPT' && String(e.message).includes(ledgerPath);
        assert.throws(() => guests.verify(before.token, { brain: GBRAIN_CORRUPT }), isCorrupt, 'verify did not refuse corrupt ledger');
        assert.throws(() => guests.issue('after-corrupt', { brain: GBRAIN_CORRUPT }), isCorrupt, 'issue did not refuse corrupt ledger');
        assert.throws(() => guests.list({ brain: GBRAIN_CORRUPT }), isCorrupt, 'list did not refuse corrupt ledger');
        const dir = path.dirname(ledgerPath);
        const evidence = fs.readdirSync(dir)
            .filter((n) => n.startsWith('.guests.json.corrupt-'))
            .map((n) => path.join(dir, n));
        assert.ok(evidence.length >= 1, 'no .corrupt-* evidence file was written');
        for (const ev of evidence) {
            assert.ok(fs.readFileSync(ev).equals(corrupt), 'evidence bytes differ: ' + ev);
        }
        assert.ok(fs.readFileSync(ledgerPath).equals(corrupt), 'corrupt ledger was overwritten');
        guests._resetForTest();
    });

    await check('C2 corrupt operator-seat ledger refuses typed and keeps evidence', () => {
        const issued = operatorSeat.issue('seat-before-corrupt', { brain: SBRAIN_CORRUPT, expires: '1h' });
        const ledgerPath = operatorSeat._ledgerPath(SBRAIN_CORRUPT);
        const corrupt = Buffer.from('{ "seats": [ torn');
        fs.writeFileSync(ledgerPath, corrupt);
        const isCorrupt = (e) => e && e.code === 'E_OPERATOR_SEATS_LEDGER_CORRUPT' && String(e.message).includes(ledgerPath);
        assert.throws(() => operatorSeat.verify(issued.token, { brain: SBRAIN_CORRUPT }), isCorrupt, 'verify did not refuse corrupt seat ledger');
        assert.throws(() => operatorSeat.issue('seat-after-corrupt', { brain: SBRAIN_CORRUPT }), isCorrupt, 'issue did not refuse corrupt seat ledger');
        assert.throws(() => operatorSeat.list({ brain: SBRAIN_CORRUPT }), isCorrupt, 'list did not refuse corrupt seat ledger');
        const dir = path.dirname(ledgerPath);
        const evidence = fs.readdirSync(dir)
            .filter((n) => n.startsWith('operator-seats.json.corrupt-'))
            .map((n) => path.join(dir, n));
        assert.ok(evidence.length >= 1, 'no seat .corrupt-* evidence file was written');
        assert.ok(evidence.some((ev) => fs.readFileSync(ev).equals(corrupt)), 'seat evidence bytes differ');
        assert.ok(fs.readFileSync(ledgerPath).equals(corrupt), 'corrupt seat ledger was overwritten');
    });

    await check('C3 malformed guest ledger rows refuse typed and keep evidence', () => {
        const ledgerPath = guests._ledgerPath(GBRAIN_MALFORMED);
        const cases = [
            ['null row', JSON.stringify({ guests: [null] })],
            ['non-array tools', JSON.stringify({ guests: [{ id: 'bad-row', tokenHash: 'x', tools: 'brain_read' }] })],
        ];
        const isCorrupt = (e) => e && e.code === 'E_GUESTS_LEDGER_CORRUPT' && String(e.message).includes(ledgerPath);
        for (const [label, raw] of cases) {
            fs.writeFileSync(ledgerPath, raw);
            guests._resetForTest();
            assert.throws(() => guests.list({ brain: GBRAIN_MALFORMED }), isCorrupt, label + ': list did not refuse malformed ledger');
            assert.throws(() => guests.verify('vguest_' + 'a'.repeat(18) + '_' + 'b'.repeat(64), { brain: GBRAIN_MALFORMED }), isCorrupt, label + ': verify did not refuse malformed ledger');
            assert.throws(() => guests.issue('after-' + label, { brain: GBRAIN_MALFORMED }), isCorrupt, label + ': issue did not refuse malformed ledger');
            assert.ok(fs.readFileSync(ledgerPath, 'utf8') === raw, label + ': malformed ledger was overwritten');
            const dir = path.dirname(ledgerPath);
            const evidence = fs.readdirSync(dir)
                .filter((n) => n.startsWith('.guests.json.corrupt-'))
                .map((n) => path.join(dir, n));
            assert.ok(evidence.some((ev) => fs.readFileSync(ev).equals(Buffer.from(raw))), label + ': no matching evidence copy');
        }
        guests._resetForTest();
    });

    await check('C4 malformed operator-seat ledger rows refuse typed and keep evidence', () => {
        const ledgerPath = operatorSeat._ledgerPath(SBRAIN_MALFORMED);
        const now = Date.now();
        const row = (over = {}) => ({
            id: 'a'.repeat(18),
            name: 'bad-seat',
            tokenHash: 'f'.repeat(64),
            createdAt: now,
            expiresAt: now + 3600000,
            revokedAt: null,
            ...over
        });
        const cases = [
            ['null row', JSON.stringify({ seats: [null] })],
            ['missing id', JSON.stringify({ seats: [row({ id: '' })] })],
            ['non-string name', JSON.stringify({ seats: [row({ name: null })] })],
            ['non-string tokenHash', JSON.stringify({ seats: [row({ tokenHash: {} })] })],
            ['non-numeric expiresAt', JSON.stringify({ seats: [row({ expiresAt: 'never' })] })],
            ['non-numeric revokedAt', JSON.stringify({ seats: [row({ revokedAt: 'yes' })] })]
        ];
        const token = 'vopcap_' + 'a'.repeat(18) + '_' + 'b'.repeat(64);
        const isCorrupt = (e) => e && e.code === 'E_OPERATOR_SEATS_LEDGER_CORRUPT' && String(e.message).includes(ledgerPath);
        for (const [label, raw] of cases) {
            fs.writeFileSync(ledgerPath, raw);
            assert.throws(() => operatorSeat.list({ brain: SBRAIN_MALFORMED }), isCorrupt, label + ': list did not refuse malformed ledger');
            assert.throws(() => operatorSeat.verify(token, { brain: SBRAIN_MALFORMED }), isCorrupt, label + ': verify did not refuse malformed ledger');
            assert.throws(() => operatorSeat.issue('after-' + label, { brain: SBRAIN_MALFORMED, expires: '1h' }), isCorrupt, label + ': issue did not refuse malformed ledger');
            assert.throws(() => operatorSeat.revoke('a'.repeat(18), { brain: SBRAIN_MALFORMED }), isCorrupt, label + ': revoke did not refuse malformed ledger');
            assert.strictEqual(fs.readFileSync(ledgerPath, 'utf8'), raw, label + ': malformed ledger was overwritten');
            const dir = path.dirname(ledgerPath);
            const evidence = fs.readdirSync(dir)
                .filter((n) => n.startsWith('operator-seats.json.corrupt-'))
                .map((n) => path.join(dir, n));
            assert.ok(evidence.some((ev) => fs.readFileSync(ev).equals(Buffer.from(raw))), label + ': no matching evidence copy');
        }
    });

    await check('U1 unreadable guest ledger refuses typed and keeps original bytes', () => {
        guests.issue('before-unreadable', { brain: GBRAIN_UNREADABLE, role: 'human' });
        const ledgerPath = guests._ledgerPath(GBRAIN_UNREADABLE);
        fs.rmSync(ledgerPath, { force: true });
        fs.mkdirSync(ledgerPath, { recursive: true }); // a directory makes readFileSync fail with EISDIR
        guests._resetForTest();
        const isUnreadable = (e) => e && e.code === 'E_GUESTS_LEDGER_UNREADABLE' && String(e.message).includes(ledgerPath);
        assert.throws(() => guests.list({ brain: GBRAIN_UNREADABLE }), isUnreadable, 'list did not refuse unreadable ledger');
        assert.throws(() => guests.verify('vguest_' + 'a'.repeat(18) + '_' + 'b'.repeat(64), { brain: GBRAIN_UNREADABLE }), isUnreadable, 'verify did not refuse unreadable ledger');
        assert.throws(() => guests.issue('after-unreadable', { brain: GBRAIN_UNREADABLE }), isUnreadable, 'issue did not refuse unreadable ledger');
        assert.ok(fs.statSync(ledgerPath).isDirectory(), 'unreadable ledger path was replaced');
        guests._resetForTest();
    });

    await check('U2 unreadable operator-seat ledger refuses typed and keeps original bytes', () => {
        const issued = operatorSeat.issue('seat-before-unreadable', { brain: SBRAIN_UNREADABLE, expires: '1h' });
        const ledgerPath = operatorSeat._ledgerPath(SBRAIN_UNREADABLE);
        fs.rmSync(ledgerPath, { force: true });
        fs.mkdirSync(ledgerPath, { recursive: true });
        const isUnreadable = (e) => e && e.code === 'E_OPERATOR_SEATS_LEDGER_UNREADABLE' && String(e.message).includes(ledgerPath);
        assert.throws(() => operatorSeat.list({ brain: SBRAIN_UNREADABLE }), isUnreadable, 'list did not refuse unreadable seat ledger');
        assert.throws(() => operatorSeat.verify(issued.token, { brain: SBRAIN_UNREADABLE }), isUnreadable, 'verify did not refuse unreadable seat ledger');
        assert.throws(() => operatorSeat.issue('seat-after-unreadable', { brain: SBRAIN_UNREADABLE, expires: '1h' }), isUnreadable, 'issue did not refuse unreadable seat ledger');
        assert.ok(fs.statSync(ledgerPath).isDirectory(), 'unreadable seat ledger path was replaced');
    });

    await check('L1 lock refusal fails closed on issue and verify falls back without writing', () => {
        const valid = guests.issue('lock-valid', { brain: GBRAIN_LOCK, role: 'human' });
        const guestLedger = guests._ledgerPath(GBRAIN_LOCK);
        const before = fs.readFileSync(guestLedger);
        const origWithLock = lock.withLockSync;
        try {
            lock.withLockSync = () => ({ ok: false, reason: 'held', aborted: true });
            assert.throws(() => guests.issue('lock-refused', { brain: GBRAIN_LOCK }),
                (e) => e && e.code === 'STORAGE_WRITE_DENIED' && /ledger lock held/.test(String(e.message)),
                'guest issue did not fail closed when the lock was refused');
            assert.ok(fs.readFileSync(guestLedger).equals(before), 'guest issue wrote the ledger while the lock was refused');
            assert.throws(() => operatorSeat.issue('seat-lock-refused', { brain: SBRAIN_LOCK, expires: '1h' }),
                (e) => e && e.code === 'STORAGE_WRITE_DENIED' && /ledger lock held/.test(String(e.message)),
                'seat issue did not fail closed when the lock was refused');
            guests._resetForTest();
            const verified = guests.verify(valid.token, { brain: GBRAIN_LOCK });
            assert.ok(verified && verified.guest && verified.guest.id === valid.guest.id, 'verify did not fall back to a fresh read under lock refusal');
            assert.ok(fs.readFileSync(guestLedger).equals(before), 'verify wrote the ledger while the lock was refused');
        } finally {
            lock.withLockSync = origWithLock;
            guests._resetForTest();
        }
    });

    await check('R1 concurrent guest issue across processes keeps every row', async () => {
        const prefix = 'race-g';
        const children = [];
        for (let c = 0; c < 6; c++) {
            const code = `
                const guests = require(${JSON.stringify(GUESTS_PATH)});
                const brain = ${JSON.stringify(GBRAIN_RACE)};
                const prefix = ${JSON.stringify(prefix + '-' + c)};
                process.stdout.write('READY\\n');
                process.stdin.once('data', () => {
                    for (let i = 0; i < 5; i++) {
                        const out = guests.issue(prefix + '-' + i, { brain, role: 'human' });
                        if (!out || !out.token) process.exit(3);
                    }
                    process.exit(0);
                });
            `;
            children.push({ code, env: { VANT_BRAIN: GBRAIN_RACE } });
        }
        await raceChildren(children);
        guests._resetForTest();
        const rows = guests.list({ brain: GBRAIN_RACE }).filter((g) => g.name.startsWith(prefix + '-'));
        assert.strictEqual(rows.length, 30, 'lost guest rows: kept ' + rows.length + '/30');
        assert.strictEqual(new Set(rows.map((g) => g.name)).size, 30, 'duplicate guest rows');
    });

    await check('R2 a verify racing a revoke cannot resurrect the guest', async () => {
        const issued = guests.issue('revoke-race', { brain: GBRAIN_RACE, role: 'human' });
        const code = `
            const guests = require(${JSON.stringify(GUESTS_PATH)});
            const brain = ${JSON.stringify(GBRAIN_RACE)};
            const token = ${JSON.stringify(issued.token)};
            process.stdout.write('READY\\n');
            process.stdin.once('data', () => {
                for (let i = 0; i < 300; i++) {
                    guests.verify(token, { brain });
                    if (i === 0) process.stdout.write('START\\n');
                }
                process.exit(0);
            });
        `;
        const kid = spawnChild(code, { VANT_BRAIN: GBRAIN_RACE });
        try {
            await kid.waitFor('READY');
            kid.child.stdin.write('GO\n');
            await kid.waitFor('START');
            assert.strictEqual(guests.revoke(issued.guest.id, { brain: GBRAIN_RACE }), true, 'revoke refused');
            await kid.done;
        } finally {
            kid.kill();
        }
        guests._resetForTest();
        assert.strictEqual(guests.verify(issued.token, { brain: GBRAIN_RACE }), null, 'revoked token verifies after race');
        const row = guests.list({ brain: GBRAIN_RACE }).find((g) => g.id === issued.guest.id);
        assert.ok(row && typeof row.revokedAt === 'number', 'revocation was lost from the ledger');
    });

    await check('R3 concurrent operator-seat issue across processes keeps every seat', async () => {
        const children = [];
        for (let c = 0; c < 4; c++) {
            const code = `
                const seats = require(${JSON.stringify(SEAT_PATH)});
                const brain = ${JSON.stringify(SBRAIN_RACE)};
                const prefix = ${JSON.stringify('race-s-' + c)};
                process.stdout.write('READY\\n');
                process.stdin.once('data', () => {
                    for (let i = 0; i < 3; i++) {
                        const out = seats.issue(prefix + '-' + i, { brain, expires: '1h' });
                        if (!out || !out.token) process.exit(3);
                    }
                    process.exit(0);
                });
            `;
            children.push({ code, env: { VANT_BRAIN: SBRAIN_RACE } });
        }
        await raceChildren(children);
        const rows = operatorSeat.list({ brain: SBRAIN_RACE }).filter((s) => s.name.startsWith('race-s-'));
        assert.strictEqual(rows.length, 12, 'lost seat rows: kept ' + rows.length + '/12');
        assert.strictEqual(new Set(rows.map((s) => s.name)).size, 12, 'duplicate seat rows');
    });

    console.log('\n=== guest-seat-ledger-hardening: ' + passed + ' passed, ' + failed + ' failed ===\n');
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
