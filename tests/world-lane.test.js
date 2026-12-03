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
    const seen = { acts: [], observes: 0, eventReads: 0, sees: 0, coords: [] };
    let frame = 10;
    const ring = [];
    const actions = opts.actions || [
        { id: 'world:wolf_7', kind: 'entity', action: 'Attack wolf', disabled: false },
        { id: 'ui:login:name', kind: 'lineedit', action: 'Name', disabled: false },
    ];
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
                return send(200, {
                    ok: true, frame, scene: 'globe_world', in_world: true, actions,
                });
            }
            if (pathname === '/act' && req.method === 'POST') {
                const act = JSON.parse(body || '{}');
                seen.acts.push(act);
                frame += 1;
                ring.push({ frame, type: 'act', id: act.id, verb: act.verb });
                return send(200, { ok: true, frame, detail: 'did ' + act.verb });
            }
            if (pathname === '/events' && req.method === 'GET') {
                seen.eventReads += 1;
                return send(200, { ok: true, frame, events: ring.filter((e) => e.frame > since) });
            }
            if (pathname === '/wait_for' && req.method === 'POST') {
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

// ---- W8: the MCP surface -------------------------------------------------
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
