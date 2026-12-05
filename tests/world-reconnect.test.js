#!/usr/bin/env node
/**
 * World reconnect pins — a dropped door is a reconnect, not an ended session.
 *
 * vant#499: synmergia's door keeps no per-connection state, so the brain may
 * resume after a socket drop. The rule is exactly one split:
 *
 *   READS  (observe, events)          -> 2 retries (3 attempts), short backoff
 *   WRITES (act, wait_for, see, coord) -> exactly one attempt, ever
 *
 * because a write that timed out may already have happened, and a replay would
 * spend twice. On top of that, `run()` survives N consecutive TRANSPORT
 * failures with backoff, recording each attempt as a turn, so a door that comes
 * back is the same session (cursor kept) rather than a new one.
 *
 * Every pin runs against a REAL loopback door that destroys the socket on
 * demand, so the verdict measures the true wire through `lib/network.fetch`:
 *
 *   R1  read retry     — a dropped /observe is retried once and succeeds
 *                        (2 attempts); /events is retried too.
 *   R2  write = once   — a dropped /act is ONE POST and an honest
 *                        `{ ok:false, reason:'unreachable: ...' }`; /see too.
 *   R3  reconnect      — two consecutive drops then a live door: `run()`
 *                        survives, records both drops, resumes at the cursor
 *                        and acts once (no replay of the act).
 *   R4  split scope    — the same two drops are absorbed BY THE READ RETRY, so
 *                        no session-level drop surfaces (the rules are layered,
 *                        not duplicated).
 *   R5  honest exit    — a door that never comes back exhausts the budget once,
 *                        reports connected:false, and counts no reconnect.
 *   R6  exit codes     — `bin/play` exits 0 for a recovered drop and 1 for a
 *                        door that never answered.
 *
 * DISCRIMINATING: R1/R4 fail against the pre-fix adapter (no retry), R2/R6
 * fail once a retry is applied to a write, and R3/R5 fail against the pre-fix
 * `run()` (which breaks on the first observe refusal).
 *
 * Run: node tests/world-reconnect.test.js
 */
'use strict';

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const world = require('../lib/world');
const syn = require('../lib/adapters/synmergia');
const { spawnCollect } = require('./_child');

const PLAY = path.join(__dirname, '..', 'bin', 'play.js');

let passed = 0, failed = 0;
const _tests = [];
function test(name, fn) { _tests.push([name, fn]); }

/**
 * A real door on loopback that DROPS the socket on demand.
 *
 *   opts.dropObserve  destroy the socket for the first N /observe requests
 *   opts.dropEvents   destroy the socket for the first N /events requests
 *   opts.dropActs     destroy the socket on every /act (a dead write path)
 *   opts.dropSee      destroy the socket on every /see
 *
 * The drop is a real `req.socket.destroy()` (ECONNRESET), not `req.destroy()`:
 * the latter only ends the readable side and leaves the client to time out,
 * which would grade the clock instead of the reconnect.
 *
 * `seen` counts what the door actually received, which is how "one attempt"
 * is graded: a retry shows up as a second hit.
 */
async function mintDoor(opts = {}) {
    const seen = { observes: 0, events: 0, acts: 0, sees: 0, actBodies: [] };
    let frame = 5;
    const srv = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            const pathname = req.url.split('?')[0];
            const send = (status, obj) => {
                res.setHeader('content-type', 'application/json');
                res.statusCode = status;
                res.end(JSON.stringify(obj));
            };
            if (pathname === '/observe' && req.method === 'GET') {
                seen.observes += 1;
                if (seen.observes <= (opts.dropObserve || 0)) { req.socket.destroy(); return; }
                return send(200, {
                    ok: true, frame, scene: 'globe_world', in_world: true,
                    actions: [{ id: 'world:wolf_7', kind: 'entity', action: 'Attack wolf', disabled: false }],
                });
            }
            if (pathname === '/events' && req.method === 'GET') {
                seen.events += 1;
                if (seen.events <= (opts.dropEvents || 0)) { req.socket.destroy(); return; }
                return send(200, { ok: true, frame, events: [] });
            }
            if (pathname === '/act' && req.method === 'POST') {
                seen.acts += 1;
                seen.actBodies.push(JSON.parse(body || '{}'));
                if (opts.dropActs) { req.socket.destroy(); return; }
                frame += 1;
                return send(200, { ok: true, frame, detail: 'did ' + seen.actBodies[seen.actBodies.length - 1].verb });
            }
            if (pathname === '/see' && req.method === 'GET') {
                seen.sees += 1;
                if (opts.dropSee) { req.socket.destroy(); return; }
                return send(200, { ok: true, mode: 'live' });
            }
            return send(404, { ok: false, reason: 'no route ' + pathname });
        });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    return {
        url: 'http://127.0.0.1:' + srv.address().port,
        seen,
        close: () => new Promise((r) => srv.close(r)),
    };
}

/** A port nothing is listening on (bind, read, close). */
async function deadDoorUrl() {
    const door = await mintDoor();
    const url = door.url;
    await door.close();
    return url;
}

function tmpLog(tag) {
    return path.join(os.tmpdir(), 'vant-world-reconnect-' + tag + '-' + process.pid + '-' + Date.now() + '.jsonl');
}

/** Run bin/play and report its exit code (0 on success, else the child's code). */
async function playExit(args) {
    try {
        const r = await spawnCollect(process.execPath, [PLAY, ...args], { timeoutMs: 25000, label: 'play' });
        return { code: 0, stdout: r.stdout, stderr: r.stderr };
    } catch (e) {
        return { code: e.code, stdout: e.stdout || '', stderr: e.stderr || '' };
    }
}

// ---- R1: reads are retried -------------------------------------------------
test('R1 read retry: a dropped /observe (and /events) is retried, never surfaced', async () => {
    const door = await mintDoor({ dropObserve: 1, dropEvents: 1 });
    try {
        const w = syn.connect({ door: door.url, retryBackoffMs: 10, timeoutMs: 2000 });
        const snap = await w.observe();
        assert.strictEqual(snap.ok, true, 'the second /observe must answer');
        assert.strictEqual(door.seen.observes, 2, 'exactly one retry, not a poll');
        assert.strictEqual(w.retries, 1, 'the client counts the retry it took');

        const evs = await w.events(0);
        assert.strictEqual(evs.ok, true, 'the second /events must answer');
        assert.strictEqual(door.seen.events, 2, '/events is a read and is retried too');
        assert.strictEqual(w.retries, 2);
    } finally { await door.close(); }
});

// ---- R2: writes never replay ----------------------------------------------
test('R2 write = one attempt: a dropped /act is a single POST and an honest refusal', async () => {
    const door = await mintDoor({ dropActs: true });
    try {
        const w = syn.connect({ door: door.url, retryBackoffMs: 10, timeoutMs: 2000 });
        const res = await w.act('world:wolf_7', 'activate');
        assert.strictEqual(res.ok, false, 'a dropped write is a refusal, never a throw');
        assert.match(String(res.reason), /unreachable/, 'the refusal names the transport');
        assert.strictEqual(door.seen.acts, 1, 'a write is NEVER replayed: exactly one POST /act');
        assert.strictEqual(w.retries || 0, 0, 'no read retry was spent on a write');
    } finally { await door.close(); }
});

test('R2b write = one attempt: /see is single-attempt even though it is a GET', async () => {
    const door = await mintDoor({ dropSee: true });
    try {
        const w = syn.connect({ door: door.url, retryBackoffMs: 10, timeoutMs: 2000 });
        const shot = await w.see();
        assert.strictEqual(shot.ok, false, 'a dropped capture is an honest refusal');
        assert.strictEqual(door.seen.sees, 1, 'the split keys on the ROUTE, not the method');
    } finally { await door.close(); }
});

// ---- R3: the session survives a drop --------------------------------------
test('R3 reconnect: run() survives two dropped doors, resumes at the cursor, acts once', async () => {
    const door = await mintDoor({ dropObserve: 2 });
    const log = tmpLog('r3');
    try {
        // readRetries:0 isolates the SESSION-level reconnect from the
        // transport-level read retry (R4 pins the other half).
        const { session } = world.open({ door: door.url, log, readRetries: 0, timeoutMs: 2000 });
        const res = await world.run(session, {
            steps: 1,
            reconnectTries: 2,
            reconnectBackoffMs: 10,
            move: { handle: 'world:wolf_7', verb: 'Attack' },
        });
        assert.strictEqual(res.connected, true, 'the world was reached');
        assert.strictEqual(res.reconnects, 1, 'one recovered streak is one reconnect');
        assert.strictEqual(res.status.drops, 2, 'both transport refusals are counted');
        assert.strictEqual(res.turns.length, 3, 'every attempt is recorded as a turn');
        assert.strictEqual(res.turns[0].transport, true, 'the first drop is labelled transport');
        assert.strictEqual(res.turns[1].transport, true);
        assert.strictEqual(res.turns[2].ok, true, 'the recovered turn did its work');
        assert.strictEqual(door.seen.acts, 1, 'the recovered act is sent exactly once');
        assert.strictEqual(door.seen.actBodies[0].id, 'world:wolf_7');
        assert.strictEqual(res.status.cursor, 5, 'the cursor is the world frame, kept across the drop');
    } finally { await door.close(); }
});

// ---- R4: the transport retry absorbs the same drop ------------------------
test('R4 split scope: the read retry absorbs the drop, so no session drop surfaces', async () => {
    const door = await mintDoor({ dropObserve: 2 });
    const log = tmpLog('r4');
    try {
        const { session } = world.open({ door: door.url, log, retryBackoffMs: 10, timeoutMs: 2000 });
        const res = await world.run(session, {
            steps: 1,
            reconnectTries: 0, // no session-level help: the READ rule must carry it
            move: { handle: 'world:wolf_7', verb: 'Attack' },
        });
        assert.strictEqual(res.ok, true, 'the turn completed');
        assert.strictEqual(res.status.drops, 0, 'the drop never escalated to the session');
        assert.strictEqual(res.reconnects, 0, 'and no reconnect had to be counted');
        assert.strictEqual(door.seen.observes, 3, 'two drops + the answering third attempt');
    } finally { await door.close(); }
});

// ---- R5: a door that never comes back is honest ---------------------------
test('R5 honest exit: a door that never returns exhausts the budget and counts no reconnect', async () => {
    const url = await deadDoorUrl();
    const log = tmpLog('r5');
    try {
        const { session } = world.open({ door: url, log, readRetries: 0, timeoutMs: 2000 });
        const res = await world.run(session, {
            steps: 2,
            reconnectTries: 2,
            reconnectBackoffMs: 10,
            move: { handle: 'world:wolf_7', verb: 'Attack' },
        });
        assert.strictEqual(res.connected, false, 'the door was never reached');
        assert.strictEqual(res.reconnects, 0, 'a reconnect is only counted when it recovers');
        assert.strictEqual(res.turns.length, 3, 'the first attempt plus exactly two reconnects');
        assert.strictEqual(res.status.drops, 3, 'every transport refusal is a recorded drop');
        assert.ok(res.turns.every((t) => t.kind === 'observe' && t.ok === false), 'no act is fabricated');
        assert.strictEqual(res.status.acts, 0);
    } finally { fs.rmSync(log, { force: true }); }
});

// ---- R6: exit-code honesty (the operator's signal) -----------------------
test('R6 exit codes: play exits 0 for a recovered drop, 1 for a door that never answered', async () => {
    const dead = await deadDoorUrl();
    const deadRun = await playExit(['--door', dead, '--steps', '1', '--json', '--log', tmpLog('r6-dead')]);
    assert.strictEqual(deadRun.code, 1, 'a door that never answered still exits 1 (get: ' + deadRun.code + ')');

    // Three drops are more than one observe's retry budget (1 + 2), so this
    // exercises a real session-level reconnect inside bin/play itself.
    const door = await mintDoor({ dropObserve: 3 });
    try {
        const out = await playExit([
            '--door', door.url, '--steps', '1', '--want', 'look around', '--verb', 'Attack',
            '--json', '--log', tmpLog('r6-live'),
        ]);
        assert.strictEqual(out.code, 0, 'a recovered drop is not a failed session (get: ' + out.code + ')\n' + out.stderr);
        const res = JSON.parse(out.stdout);
        assert.strictEqual(res.connected, true, 'the recovered session says it reached the world');
        assert.strictEqual(res.reconnects, 1, 'and that it reconnected once');
        assert.strictEqual(res.status.acts, 1, 'the act landed after the reconnect');
        assert.strictEqual(door.seen.acts, 1, 'exactly one act: nothing was replayed');
    } finally { await door.close(); }
});

(async () => {
    for (const [name, fn] of _tests) {
        try {
            await fn();
            console.log('  \u2713 ' + name);
            passed += 1;
        } catch (e) {
            console.log('  \u2717 ' + name);
            console.log('      ' + (e && e.message ? e.message : String(e)));
            failed += 1;
        }
    }
    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exit(failed === 0 ? 0 : 1);
})();
