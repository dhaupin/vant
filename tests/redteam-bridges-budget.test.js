#!/usr/bin/env node
/**
 * Red-team pin (T1260-VANT-9TSZD): the bridges door charged escrow only for a
 * raw `send`/`start` action. `isWrite()` compared the last URL segment without
 * decoding it, while `handle()` decoded every segment before reading the
 * action. A percent-encoded verb (`POST /bridges/<lane>/%73end`) read as "not a
 * write" to the chain and as `send` to the door: the message posted with no
 * escrow spend, on a zero budget.
 *
 * B1 - isWrite() decodes the action like handle(): `%73end`, `st%61rt`, raw
 *      verbs are writes; reads and other verbs are not; malformed encoding is
 *      charged (fail closed).
 * B2 - live door on a zero budget: the encoded send is refused 429
 *      ESCROW_DENIED and writes no message, the same as the raw send.
 * B3 - live door on a zero budget: the encoded start is refused 429 before
 *      any capability or spawn work.
 *
 * Run: node tests/redteam-bridges-budget.test.js
 */

'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

require('./scratch-brain').scratchBrain('redteam-bridges-' + process.pid.toString(36));

const bridges = require(path.join(ROOT, 'lib', 'bridges'));
const teams = require(path.join(ROOT, 'lib', 'teams'));
const msg = require(path.join(ROOT, 'lib', 'msg'));
const { Server } = require(path.join(ROOT, 'lib', 'server'));
const { Escrow } = require(path.join(ROOT, 'lib', 'escrow'));

const results = { passed: 0, failed: 0 };
const _pending = [];

function _verdict(r) {
    if (r === true || (r && r.success)) return { ok: true };
    return { ok: false, why: (r && r.error) || 'assertion failed' };
}

function test(name, fn) {
    let v;
    try { v = _verdict(fn()); } catch (e) { v = { ok: false, why: e.message }; }
    if (v.ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}: ${v.why}`); }
}

function asyncTest(name, fn) { _pending.push({ name, fn }); }

function fakePair(o) {
    const EventEmitter = require('events');
    const req = new EventEmitter();
    req.url = o.url;
    req.method = o.method || 'GET';
    req.headers = o.headers || {};
    req.socket = { remoteAddress: '127.0.0.1' };
    req.setTimeout = function () { /* the pins never run the clock */ };
    const res = {
        headers: {}, status: null, body: '',
        setHeader(k, v) { this.headers[k] = v; },
        writeHead(s, h) { this.status = s; Object.assign(this.headers, h || {}); },
        end(d) { this.body = String(d); }
    };
    return { req, res };
}

async function drive(server, pair, body) {
    const p = server._handleRequest(pair.req, pair.res);
    if (body !== undefined) pair.req.emit('data', Buffer.from(body));
    pair.req.emit('end');
    await p;
    for (let i = 0; i < 200 && pair.res.status === null; i++) await new Promise((r) => setTimeout(r, 10));
    let parsed = null;
    try { parsed = pair.res.body ? JSON.parse(pair.res.body) : null; } catch (e) { parsed = null; }
    return { status: pair.res.status, body: pair.res.body, json: parsed };
}

function seedLane() {
    const org = teams.createOrg('ProbeCo');
    const dept = teams.createDept('Eng', { org: org.id });
    const team = teams.createTeam('Doors', { dept: dept.id });
    const role = teams.createRole('Smith', { team: team.id });
    const agentId = 'agent_probe_' + process.pid.toString(36);
    const assigned = teams.assign(agentId, { org: org.id, dept: dept.id, team: team.id, role: role.id });
    if (assigned && assigned.error) return { error: 'assign: ' + assigned.error };
    return { agentId, path: [org.id, dept.id, team.id, role.id, agentId].join('/') };
}

const lane = seedLane();
const lanePath = lane.error ? null : lane.path;

console.log('\n🌉 RED-TEAM: BRIDGES BUDGET\n');

// ---- B1: isWrite decodes the action ---------------------------------------

test('B1 the write test decodes the same verb the door dispatches', () => {
    const door = bridges.create({
        modules: {
            teams: { listAssignments: () => [], getRoleChain: () => [], assign: () => ({}) },
            msg: { info: () => null, create: () => ({}), post: () => ({}), messages: () => [] },
            agents: { spawn: () => ({}), get: () => null }
        }
    });
    const cases = [
        ['POST', '/bridges/a/b/send', true],
        ['POST', '/bridges/a/b/%73end', true],
        ['POST', '/bridges/a/b/s%65nd?x=1', true],
        ['POST', '/bridges/a/b/start', true],
        ['POST', '/bridges/a/b/st%61rt', true],
        ['POST', '/bridges/a/b/%E0%A4%A/send', true],
        ['POST', '/bridges/a/b/s%ZZend', true],
        ['GET', '/bridges/a/b/%73end', false],
        ['POST', '/bridges/a/b/read', false],
        ['POST', '/bridges', false],
        ['POST', '/calls/%73end', false]
    ];
    for (const [method, url, want] of cases) {
        const got = door.isWrite(method, url);
        if (got !== want) return { error: method + ' ' + url + ' isWrite=' + got + ', want ' + want };
    }
    return true;
});

// ---- B2 / B3: the live chain on a zero budget -----------------------------

asyncTest('B2 the seeded lane exists for the live pins', () => (lane.error ? { error: lane.error } : true));

asyncTest('B2 an encoded send on a zero budget is refused and writes no message', async () => {
    const frozen = new Server({ port: 0, requestTimeout: 60000 });
    frozen._escrow = new Escrow({ defaultBudget: 0 });
    const before = (msg.messages('lane:' + lane.agentId, { limit: 50 }) || []).length;
    const raw = await drive(frozen, fakePair({ url: '/bridges/' + lanePath + '/send', method: 'POST' }), JSON.stringify({ text: 'raw' }));
    const enc = await drive(frozen, fakePair({ url: '/bridges/' + lanePath + '/%73end', method: 'POST' }), JSON.stringify({ text: 'encoded' }));
    const after = (msg.messages('lane:' + lane.agentId, { limit: 50 }) || []).length;
    const ok = raw.status === 429 && enc.status === 429 && enc.json && enc.json.code === 'ESCROW_DENIED' && after === before;
    return ok ? true : { error: 'raw ' + raw.status + ', encoded ' + enc.status + ' ' + enc.body.slice(0, 120) + ', messages ' + before + '->' + after };
});

asyncTest('B3 an encoded start on a zero budget is refused before any spawn', async () => {
    const frozen = new Server({ port: 0, requestTimeout: 60000 });
    frozen._escrow = new Escrow({ defaultBudget: 0 });
    const enc = await drive(frozen, fakePair({ url: '/bridges/' + lanePath + '/st%61rt', method: 'POST' }), JSON.stringify({ name: 'x' }));
    const ok = enc.status === 429 && enc.json && enc.json.code === 'ESCROW_DENIED';
    return ok ? true : { error: 'status ' + enc.status + ' ' + enc.body.slice(0, 120) };
});

(async () => {
    for (const { name, fn } of _pending) {
        let v;
        try { v = _verdict(await fn()); } catch (e) { v = { ok: false, why: e.message }; }
        if (v.ok) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${v.why}`); }
    }
    console.log('\n=== redteam-bridges-budget: ' + results.passed + ' passed, ' + results.failed + ' failed ===\n');
    process.exit(results.failed > 0 ? 1 : 0);
})();
