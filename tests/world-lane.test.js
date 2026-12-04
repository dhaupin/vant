#!/usr/bin/env node
/**
 * World lane (L1) pins — vant's session over a gamestruct door.
 *
 * The composition (synmergia labs/prd-agent-lane.md): vant is the BRAIN,
 * gamestruct the BRIDGE, synmergia the WORLD. One turn is one act:
 * observe -> decide -> act -> drain the ring -> record.
 *
 * Every pin runs against a REAL loopback door, so the verdict measures the
 * true wire, not a mock:
 *
 *   W1  open        — a missing/invalid door is `{ ok:false, reason }`, never
 *                     a throw; a good door reports its session.
 *   W2  one act     — a turn performs exactly ONE act and records it.
 *   W3  the guard   — a gated verb (trade/drop/destroy/spend/purchase/sell)
 *                     is refused LOCALLY and never reaches the door's /act
 *                     (the world's gate is on the act path only after L2).
 *   W3b the guard on the leisure path — a want that resolves to a gated verb
 *                     is refused by the same guard, not just an explicit move.
 *   W4  the cursor  — the session cursor is the door's frame, and a drained
 *                     ring does not re-deliver the same events.
 *   W5  honest stop — a world with nothing to offer stops the loop; no act is
 *                     fabricated.
 *   W6  the budget  — `run({ steps })` performs at most N acts.
 *   W7  the log     — one JSONL line per turn, readable back.
 *   W8  MCP surface — the world_* tools are registered on the MCP door.
 *   W9  readiness   — a world that says `ready:false` is waited for
 *                     (`{world_ready:true}`) BEFORE any act is spent; a world
 *                     that never dresses is an honest refusal, not a blind act.
 *   W10 the resume  — the ring is replayed from the cursor: the events vant
 *                     names (`entity_entered_zone`, ...) arrive once, a resume
 *                     re-delivers nothing, and a reply without a frame never
 *                     rewinds the cursor.
 *
 * Run: node tests/world-lane.test.js
 */
'use strict';

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const world = require('../lib/world');

let passed = 0, failed = 0;
const _tests = [];
function test(name, fn) { _tests.push([name, fn]); }

/**
 * A real door on loopback. `opts.actions` seeds /observe; `opts.blind` drops
 * /see. Returns { url, seen, close } where `seen` counts every route hit.
 */
async function mintDoor(opts = {}) {
    const seen = {
        acts: [], waits: [], observes: 0, eventReads: 0, sees: 0, coords: [], order: [],
    };
    let frame = 10;
    const ring = [];
    let ready = opts.ready; // undefined = an older door that never says
    let waits = 0;
    const actions = opts.actions || [
        { id: 'world:wolf_7', kind: 'entity', action: 'Attack wolf', disabled: false },
        { id: 'ui:login:name', kind: 'lineedit', action: 'Name', disabled: false },
    ];
    for (const e of opts.seedEvents || []) {
        frame += 1;
        ring.push(Object.assign({ frame }, e));
    }
    const srv = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            res.setHeader('content-type', 'application/json');
            const pathname = req.url.split('?')[0];
            const since = Number(new URL(req.url, 'http://x').searchParams.get('since') || 0);
            const send = (status, obj) => { res.statusCode = status; res.end(JSON.stringify(obj)); };
            if (pathname === '/observe' && req.method === 'GET') {
                seen.observes += 1;
                const snap = { ok: true, frame, scene: 'globe_world', in_world: true, actions };
                if (ready !== undefined) snap.ready = ready;
                return send(200, snap);
            }
            if (pathname === '/act' && req.method === 'POST') {
                const act = JSON.parse(body || '{}');
                seen.order.push('act');
                seen.acts.push(act);
                frame += 1;
                ring.push({ frame, type: 'act', id: act.id, verb: act.verb });
                return send(200, { ok: true, frame, detail: 'did ' + act.verb });
            }
            if (pathname === '/events' && req.method === 'GET') {
                seen.eventReads += 1;
                const events = ring.filter((e) => e.frame > since);
                if (opts.badEventsFrame) return send(200, { ok: true, events });
                return send(200, { ok: true, frame, events });
            }
            if (pathname === '/wait_for' && req.method === 'POST') {
                const asked = JSON.parse(body || '{}');
                seen.order.push('wait');
                seen.waits.push(asked);
                waits += 1;
                if (opts.neverReady) return send(408, { ok: false, reason: 'timeout' });
                if (opts.readyAfterWaits && waits >= opts.readyAfterWaits) ready = true;
                return send(200, { ok: true, matched: true });
            }
            if (pathname === '/see' && req.method === 'GET') {
                if (opts.blind) return send(404, { ok: false, reason: 'blind door' });
                seen.sees += 1;
                return send(200, { ok: true, mode: 'live', kind: 'snapshot' });
            }
            if (pathname === '/coord' && req.method === 'POST') {
                seen.coords.push(JSON.parse(body || '{}'));
                return send(200, { ok: true, op: JSON.parse(body || '{}').op });
            }
            return send(404, { ok: false, reason: 'no route ' + pathname });
        });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const url = 'http://127.0.0.1:' + srv.address().port;
    return {
        url,
        seen,
        /** Push one event into the ring the way the world does (frame moves). */
        emit: (type, extra = {}) => {
            frame += 1;
            ring.push(Object.assign({ frame, type }, extra));
            return frame;
        },
        close: () => new Promise((r) => srv.close(r)),
    };
}

function tmpLog(tag) {
    return path.join(os.tmpdir(), 'vant-world-' + tag + '-' + process.pid + '-' + Date.now() + '.jsonl');
}

// ---- W1: open refuses honestly -------------------------------------------
test('W1 open: a bad door is a refusal, never a throw', async () => {
    const missing = world.open({});
    assert.strictEqual(missing.ok, false);
    assert.match(missing.reason, /door URL is required/);

    const badScheme = world.open({ door: 'ftp://example.com' });
    assert.strictEqual(badScheme.ok, false);
    assert.match(badScheme.reason, /http or https/);

    const door = await mintDoor();
    try {
        const opened = world.open({ door: door.url, log: tmpLog('w1') });
        assert.strictEqual(opened.ok, true);
        assert.strictEqual(opened.session.door, door.url);
        const st = world.status(opened.session);
        assert.strictEqual(st.ok, true);
        assert.strictEqual(st.cursor, null);
        assert.deepStrictEqual(st.gated, world.GATED_VERBS.slice());
    } finally {
        await door.close();
    }
});

// ---- W2: one act per turn ------------------------------------------------
test('W2 one act: a turn performs exactly one act and records it', async () => {
    const door = await mintDoor();
    const log = tmpLog('w2');
    try {
        const { session } = world.open({ door: door.url, log });
        const rec = await world.turn(session, {
            move: { handle: 'world:wolf_7', verb: 'Attack' },
        });
        assert.strictEqual(rec.kind, 'act');
        assert.strictEqual(rec.ok, true);
        assert.strictEqual(rec.verb, 'Attack');
        assert.strictEqual(door.seen.acts.length, 1, 'exactly one POST /act');
        assert.strictEqual(door.seen.acts[0].id, 'world:wolf_7');
        assert.strictEqual(door.seen.acts[0].verb, 'Attack');
        assert.strictEqual(world.status(session).acts, 1);
        fs.unlinkSync(log);
    } finally {
        await door.close();
    }
});

// ---- W3: the L1 guard ----------------------------------------------------
test('W3 guard: a gated verb is refused locally and never reaches /act', async () => {
    const door = await mintDoor();
    const log = tmpLog('w3');
    try {
        const { session } = world.open({ door: door.url, log });
        for (const verb of ['trade', 'spend', 'purchase', 'sell', 'drop', 'destroy']) {
            const rec = await world.turn(session, {
                move: { handle: 'world:wolf_7', verb },
            });
            assert.strictEqual(rec.ok, false, verb + ' must be refused');
            assert.strictEqual(rec.gated, true, verb + ' must be flagged gated');
            assert.match(rec.reason, /awaiting approval/);
        }
        assert.strictEqual(door.seen.acts.length, 0, 'the door never saw a gated act');
        // A plain verb still goes through: the guard is not a freeze.
        const ok = await world.turn(session, { move: { handle: 'world:wolf_7', verb: 'Attack' } });
        assert.strictEqual(ok.ok, true);
        assert.strictEqual(door.seen.acts.length, 1);
        fs.unlinkSync(log);
    } finally {
        await door.close();
    }
});

// ---- W3b: the guard on the leisure path ----------------------------------
test('W3b guard (leisure): a want that resolves to a gated verb is refused too', async () => {
    const door = await mintDoor();
    const log = tmpLog('w3b');
    try {
        const { session } = world.open({ door: door.url, log });
        const rec = await world.turn(session, { want: 'sell the loot', verb: 'sell' });
        assert.strictEqual(rec.ok, false);
        assert.strictEqual(rec.gated, true);
        assert.match(rec.reason, /awaiting approval/);
        assert.strictEqual(door.seen.acts.length, 0, 'the door never saw the gated act');
        fs.unlinkSync(log);
    } finally {
        await door.close();
    }
});

// ---- W4: the cursor ------------------------------------------------------
test('W4 cursor: the session cursor follows the door frame and does not re-deliver', async () => {
    const door = await mintDoor();
    const log = tmpLog('w4');
    try {
        const { session } = world.open({ door: door.url, log });
        assert.strictEqual(session.cursor, null);
        await world.turn(session, { move: { handle: 'world:wolf_7', verb: 'Attack' } });
        assert.strictEqual(session.cursor, 10, 'the act does not skip its own event');

        const drained = await world.drain(session);
        assert.strictEqual(drained.ok, true);
        assert.strictEqual(drained.events.length, 1, 'the act event is delivered once');
        assert.strictEqual(drained.events[0].verb, 'Attack');
        assert.strictEqual(session.cursor, 11);

        const again = await world.drain(session);
        assert.strictEqual(again.events.length, 0, 'a drained ring re-delivers nothing');
        assert.strictEqual(session.cursor, 11);
        fs.unlinkSync(log);
    } finally {
        await door.close();
    }
});

// ---- W5: an honest stop --------------------------------------------------
test('W5 honest stop: a world with nothing to offer stops the loop, no fabricated act', async () => {
    const door = await mintDoor({ actions: [] });
    const log = tmpLog('w5');
    try {
        const { session } = world.open({ door: door.url, log });
        const res = await world.run(session, { steps: 3, want: 'look around' });
        assert.strictEqual(res.ok, false);
        assert.strictEqual(res.turns.length, 1, 'the loop stops on the first honest refusal');
        assert.strictEqual(res.turns[0].ok, false);
        assert.strictEqual(door.seen.acts.length, 0);
        fs.unlinkSync(log);
    } finally {
        await door.close();
    }
});

// ---- W6: the budget ------------------------------------------------------
test('W6 budget: run({steps:2}) performs at most two acts', async () => {
    const door = await mintDoor();
    const log = tmpLog('w6');
    try {
        const { session } = world.open({ door: door.url, log });
        const res = await world.run(session, { steps: 2, move: { handle: 'world:wolf_7', verb: 'Attack' } });
        assert.strictEqual(res.ok, true);
        assert.strictEqual(res.turns.length, 2);
        assert.strictEqual(door.seen.acts.length, 2);
        assert.strictEqual(res.status.acts, 2);
        fs.unlinkSync(log);
    } finally {
        await door.close();
    }
});

// ---- W7: the session log -------------------------------------------------
test('W7 log: one JSONL line per turn, readable back', async () => {
    const door = await mintDoor();
    const log = tmpLog('w7');
    try {
        const { session } = world.open({ door: door.url, log });
        await world.turn(session, { move: { handle: 'world:wolf_7', verb: 'Attack' } });
        await world.turn(session, { move: { handle: 'world:wolf_7', verb: 'trade' } });
        const lines = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
        assert.strictEqual(lines.length, 2);
        assert.strictEqual(lines[0].kind, 'act');
        assert.strictEqual(lines[0].ok, true);
        assert.strictEqual(lines[1].gated, true);
        assert.ok(lines[0].ts && lines[0].turn === 1 && lines[1].turn === 2);
        fs.unlinkSync(log);
    } finally {
        await door.close();
    }
});

// ---- W9: readiness -------------------------------------------------------
test('W9 readiness: a half-built world is waited for before any act', async () => {
    const door = await mintDoor({ ready: false, readyAfterWaits: 1 });
    const log = tmpLog('w9');
    try {
        const { session } = world.open({ door: door.url, log });
        const rec = await world.turn(session, { move: { handle: 'world:wolf_7', verb: 'Attack' } });
        assert.strictEqual(rec.ok, true, 'the act lands once the world is dressed');
        assert.deepStrictEqual(door.seen.order, ['wait', 'act'], 'the wait comes first');
        assert.deepStrictEqual(door.seen.waits[0].predicate, { world_ready: true });
        assert.strictEqual(door.seen.waits[0].timeoutMs, world.DEFAULT_READY_MS);
        assert.strictEqual(door.seen.acts.length, 1);
        const st = world.status(session);
        assert.strictEqual(st.ready, false, 'the snapshot that made it wait is recorded');
        assert.strictEqual(st.waited, 1);
        fs.unlinkSync(log);
    } finally {
        await door.close();
    }
});

test('W9b readiness: a world that never dresses is a refusal, not a blind act', async () => {
    const door = await mintDoor({ ready: false, neverReady: true });
    const log = tmpLog('w9b');
    try {
        const { session } = world.open({ door: door.url, log });
        const rec = await world.turn(session, {
            move: { handle: 'world:wolf_7', verb: 'Attack' }, readyMs: 250,
        });
        assert.strictEqual(rec.ok, false);
        assert.strictEqual(rec.kind, 'observe');
        assert.match(rec.reason, /still dressing/);
        assert.match(rec.reason, /timeout/);
        assert.match(rec.reason, /no act was spent/);
        assert.strictEqual(door.seen.waits[0].timeoutMs, 250, 'the caller budget is passed through');
        assert.strictEqual(door.seen.acts.length, 0, 'the door never saw an act');
        fs.unlinkSync(log);
    } finally {
        await door.close();
    }
});

test('W9c readiness: a door that does not publish ready is taken at its word', async () => {
    const door = await mintDoor();
    const log = tmpLog('w9c');
    try {
        const { session } = world.open({ door: door.url, log });
        const rec = await world.turn(session, { move: { handle: 'world:wolf_7', verb: 'Attack' } });
        assert.strictEqual(rec.ok, true);
        assert.strictEqual(door.seen.waits.length, 0, 'no wait was invented for an older door');
        assert.strictEqual(world.status(session).ready, false, 'an absent verdict is not a claim of readiness');
        fs.unlinkSync(log);
    } finally {
        await door.close();
    }
});

// ---- W10: the ring resume ------------------------------------------------
test('W10 resume: the named ring replays from the cursor and never rewinds', async () => {
    const door = await mintDoor({
        seedEvents: [
            { type: 'entity_entered_zone', id: 'world:entity_22', zone: 'village_center' },
            { type: 'entity_left_zone', id: 'world:entity_25', zone: 'village_center' },
        ],
    });
    const log = tmpLog('w10');
    try {
        const { session } = world.open({ door: door.url, log });
        const first = await world.drain(session);
        assert.strictEqual(first.events.length, 2);
        assert.strictEqual(first.events[0].type, 'entity_entered_zone');
        assert.strictEqual(first.events[1].type, 'entity_left_zone');
        const cursor = session.cursor;
        assert.strictEqual(cursor, 12, 'the cursor is the frame the ring was read at');

        const again = await world.drain(session);
        assert.strictEqual(again.events.length, 0, 'a drained ring re-delivers nothing');

        const resumed = await session.world.events(cursor);
        assert.strictEqual(resumed.events.length, 0, 'a resume from the recorded cursor re-delivers nothing');

        door.emit('entity_entered_zone', { id: 'world:entity_23', zone: 'village_center' });
        const next = await world.drain(session);
        assert.strictEqual(next.events.length, 1, 'only what is past the cursor arrives');
        assert.strictEqual(next.events[0].id, 'world:entity_23');
        assert.strictEqual(session.cursor, 13, 'the cursor advanced with the ring');
        fs.rmSync(log, { force: true }); // drain() records no turn, so the log may be absent
    } finally {
        await door.close();
    }
});

test('W10b resume: a reply without a frame never rewinds the cursor', async () => {
    const door = await mintDoor({ badEventsFrame: true });
    const log = tmpLog('w10b');
    try {
        const { session } = world.open({ door: door.url, log });
        session.cursor = 7;
        const res = await world.drain(session);
        assert.strictEqual(res.ok, true);
        assert.strictEqual(session.cursor, 7, 'a cursorless reply leaves the cursor where it was');
        fs.rmSync(log, { force: true });
    } finally {
        await door.close();
    }
});

// ---- W8: the MCP surface -------------------------------------------------
// ---- W11: the eyes -------------------------------------------------------
test('W11 see: the brain looks once, and looking spends no act', async () => {
    const door = await mintDoor({});
    const log = tmpLog('w11');
    try {
        const { session } = world.open({ door: door.url, log });
        const shot = await require('../lib/mcp').call('world_see', {});
        assert.strictEqual(shot.ok, true, 'a door with eyes answers');
        assert.strictEqual(shot.mode, 'live', 'the descriptor comes back as the door wrote it');
        assert.strictEqual(door.seen.sees, 1, '/see is hit once, not polled');
        // The eyes are a read: no act is spent and the cursor does not move.
        const st = world.status(session);
        assert.strictEqual(st.acts, 0, 'looking is not acting');
        assert.strictEqual(st.cursor, null, 'and it does not advance the resume token');
        assert.strictEqual(st.turns, 0, 'no turn is recorded for a look');
    } finally {
        await door.close();
        try { fs.unlinkSync(log); } catch (e) { /* the log is best-effort */ }
    }
});

test('W11b see: a blind door is an honest refusal, never a fabricated frame', async () => {
    const door = await mintDoor({ blind: true });
    const log = tmpLog('w11b');
    try {
        world.open({ door: door.url, log });
        const shot = await require('../lib/mcp').call('world_see', {});
        assert.strictEqual(shot.ok, false, 'no eyes is a refusal, not a throw');
        assert.ok(shot.reason, 'and the refusal says why');
        assert.strictEqual(shot.mode, undefined, 'no mode is invented');
        assert.ok(!shot.base64 && !shot.url && !shot.path, 'no pixels are invented');
        assert.strictEqual(door.seen.sees, 0, 'the door counted nothing');
    } finally {
        await door.close();
        try { fs.unlinkSync(log); } catch (e) { /* the log is best-effort */ }
    }
});

test('W8 MCP: the world_* tools are registered', async () => {
    const mcp = require('../lib/mcp');
    const tools = mcp.listTools().map((t) => t.name);
    for (const name of ['world_connect', 'world_status', 'world_observe', 'world_act',
        'world_turn', 'world_wait', 'world_events', 'world_see', 'world_coord']) {
        assert.ok(tools.includes(name), name + ' must be registered');
    }
});

(async () => {
    for (const [name, fn] of _tests) {
        try {
            await fn();
            console.log('  ✓ ' + name);
            passed += 1;
        } catch (e) {
            console.log('  ✗ ' + name);
            console.log('      ' + (e && e.message ? e.message : String(e)));
            failed += 1;
        }
    }
    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exit(failed === 0 ? 0 : 1);
})();
