#!/usr/bin/env node
/**
 * The bridges door — the lane model served by a Vant install.
 *
 * Every pin here runs the REAL chain: a real `Server`, real `lib/teams.js`,
 * `lib/msg.js` and `lib/agents.js`, and a scratch brain. The requests are
 * driven straight into `_handleRequest`, so the security chain (VAF, QoS,
 * auth, escrow) is the one under test as much as the door is.
 *
 * Run: node tests/bridges-door.test.js
 */

'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

// Hermetic: a throwaway brain, so an orgchart created here never lands in the
// operator's store.
require('./scratch-brain').scratchBrain('bridges-door-' + process.pid.toString(36));

const bridges = require(path.join(ROOT, 'lib', 'bridges'));
const traveler = require(path.join(ROOT, 'lib', 'traveler'));
const errors = require(path.join(ROOT, 'lib', 'error'));
const teams = require(path.join(ROOT, 'lib', 'teams'));
const msg = require(path.join(ROOT, 'lib', 'msg'));
const { Server } = require(path.join(ROOT, 'lib', 'server'));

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

/** A fake request (EventEmitter with url/method) + a recording res. */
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

function freshServer() { return new Server({ port: 0, requestTimeout: 60000 }); }

// ---- the address, as a value ----------------------------------------------

console.log('\n🌉 BRIDGES DOOR\n');

test('a lane address parses positionally and round-trips', () => {
    const p = bridges.parseLaneAddress('org_1|dept_1|team_1|role_1|agent_1');
    const ok = p.org === 'org_1' && p.dept === 'dept_1' && p.team === 'team_1'
        && p.role === 'role_1' && p.agent === 'agent_1';
    if (!ok) return { error: 'parse: ' + JSON.stringify(p) };
    const back = bridges.formatLaneAddress({ org: 'org_1', team: 'team_1' });
    return back === 'org_1|team_1' ? true : { error: 'format printed ' + back };
});

test('an empty segment refuses by index and kind, not by silence', () => {
    try {
        bridges.parseLaneAddress('org_1||team_1');
        return { error: 'an empty segment parsed' };
    } catch (e) {
        const names = e instanceof errors.VantError && e.code === errors.CODES.VAF_REQUIRED_FIELD
            && /segment 2 \(dept\)/.test(e.message);
        return names ? true : { error: 'refusal was ' + e.constructor.name + '/' + e.code + ': ' + e.message };
    }
});

test('a sixth segment is refused: the address has five kinds and no more', () => {
    try {
        bridges.parseLaneAddress('a|b|c|d|e|f');
        return { error: 'a six-segment address parsed' };
    } catch (e) {
        return e instanceof errors.VantError && e.code === errors.CODES.VAF_TYPE_INVALID
            ? true : { error: 'refusal was ' + e.code + ': ' + e.message };
    }
});

// ---- the contract is read from the authorities, never copied --------------

test('the contract publishes lib/traveler.js verbatim (no second vocabulary)', () => {
    const c = bridges.contract();
    const ok = c.traveller.tr === traveler.TRAVEL_VERSION
        && c.traveller.av === traveler.ADDRESS_VERSION
        && c.traveller.profiles['tr/1'].maxSteps === traveler.PROFILES['tr/1'].maxSteps
        && c.traveller.profiles['tr/1'].maxBytes === traveler.PROFILES['tr/1'].maxBytes
        && c.traveller.known.join(',') === traveler.TRAVEL_KNOWN.join(',');
    if (!ok) return { error: 'contract drifted: ' + JSON.stringify(c.traveller) };
    const lane = c.lane.shape === 'org|dept|team|role|agent' && c.lane.segmentsMax === 5;
    return lane ? true : { error: 'lane shape: ' + JSON.stringify(c.lane) };
});

// ---- the live door --------------------------------------------------------

// One orgchart for the whole run: an org, a dept, a team, a role and an agent.
function seedLane() {
    const org = teams.createOrg('BridgeCo');
    if (!org || org.error) return { error: 'createOrg: ' + (org && org.error) };
    const dept = teams.createDept('Engineering', { org: org.id });
    if (!dept || dept.error) return { error: 'createDept: ' + (dept && dept.error) };
    const team = teams.createTeam('Doors', { dept: dept.id });
    if (!team || team.error) return { error: 'createTeam: ' + (team && team.error) };
    const role = teams.createRole('DoorSmith', { team: team.id });
    if (!role || role.error) return { error: 'createRole: ' + (role && role.error) };
    const agentId = 'agent_door_' + process.pid.toString(36);
    const assigned = teams.assign(agentId, { org: org.id, dept: dept.id, team: team.id, role: role.id });
    if (assigned && assigned.error) return { error: 'assign: ' + assigned.error };
    return { org: org.id, dept: dept.id, team: team.id, role: role.id, agent: agentId };
}

const lane = seedLane();
// The URL form: the same five segments, separated by `/` (VAF refuses `|`).
const lanePath = lane.error ? null : [lane.org, lane.dept, lane.team, lane.role, lane.agent].join('/');

test('the orgchart seeded for the live pins', () => (lane.error ? { error: lane.error } : true));

asyncTest('GET /bridges/capabilities answers the contract on its own', async () => {
    const r = await drive(freshServer(), fakePair({ url: '/bridges/capabilities' }));
    if (r.status !== 200) return { error: 'status ' + r.status + ' ' + r.body.slice(0, 120) };
    const c = r.json.contract;
    return c && c.traveller.tr === traveler.TRAVEL_VERSION && c.permissions.includes('lane:send')
        ? true : { error: 'contract: ' + r.body.slice(0, 200) };
});

asyncTest('GET /bridges answers the roster and the contract', async () => {
    const r = await drive(freshServer(), fakePair({ url: '/bridges' }));
    if (r.status !== 200) return { error: 'status ' + r.status + ' ' + r.body.slice(0, 120) };
    const ok = Array.isArray(r.json.lanes) && r.json.lanes.some((e) => e.agent === lane.agent)
        && r.json.contract.traveller.tr === traveler.TRAVEL_VERSION
        && r.json.lanes.every((e) => typeof e.address === 'string' && e.source === 'lane');
    return ok ? true : { error: 'roster shape: ' + r.body.slice(0, 200) };
});

asyncTest('GET /bridges/<lane> names the members and their roles', async () => {
    const r = await drive(freshServer(), fakePair({ url: '/bridges/' + lanePath }));
    if (r.status !== 200) return { error: 'status ' + r.status + ' ' + r.body.slice(0, 160) };
    const m = r.json.lane.members.find((x) => x.agent === lane.agent);
    if (!m) return { error: 'the agent is not in the lane: ' + r.body.slice(0, 160) };
    return m.roles[0] === lane.role ? true : { error: 'roles: ' + JSON.stringify(m.roles) };
});

asyncTest('a well-formed address that names nothing is a 404, not an empty 200', async () => {
    const r = await drive(freshServer(), fakePair({ url: '/bridges/org_nope' }));
    return r.status === 404 && r.json && r.json.code === errors.CODES.NOT_FOUND
        ? true : { error: 'answered ' + r.status + ' ' + r.body.slice(0, 120) };
});

asyncTest('POST /bridges/<lane>/send delivers, creates the channel once, and the transcript proves it', async () => {
    const s = freshServer();
    const text = 'door ping ' + process.pid.toString(36);
    const first = await drive(s, fakePair({ url: '/bridges/' + lanePath + '/send', method: 'POST' }), JSON.stringify({ text }));
    if (first.status !== 200) return { error: 'first send ' + first.status + ' ' + first.body.slice(0, 160) };
    if (first.json.delivered !== true || first.json.created !== true) {
        return { error: 'first send shape: ' + first.body.slice(0, 160) };
    }
    const second = await drive(s, fakePair({ url: '/bridges/' + lanePath + '/send', method: 'POST' }), JSON.stringify({ text: text + ' again' }));
    if (second.status !== 200 || second.json.created !== false) {
        return { error: 'second send re-created the channel: ' + second.body.slice(0, 160) };
    }
    const channel = first.json.channel;
    const held = msg.messages(channel, { limit: 10 }) || [];
    if (!held.some((m) => String(m.content).includes(text))) {
        return { error: 'the channel does not hold the text: ' + JSON.stringify(held).slice(0, 200) };
    }
    const read = await drive(s, fakePair({ url: '/bridges/' + lanePath + '/read?limit=10' }));
    if (read.status !== 200 || !read.json.messages.length) {
        return { error: 'read answered ' + read.status + ' ' + read.body.slice(0, 160) };
    }
    return true;
});

asyncTest('POST /bridges/<lane>/send with no text is a 400 that names the shape', async () => {
    const r = await drive(freshServer(), fakePair({ url: '/bridges/' + lanePath + '/send', method: 'POST' }), '{}');
    return r.status === 400 ? true : { error: 'answered ' + r.status + ' ' + r.body.slice(0, 160) };
});

asyncTest('POST /bridges/<lane>/start on a stock install is a 403 (canSpawn is deny-by-default)', async () => {
    const r = await drive(freshServer(), fakePair({ url: '/bridges/' + lanePath + '/start', method: 'POST' }), JSON.stringify({ name: 'door-child' }));
    // The 403 body is the door's normalised refusal (a refusal never echoes
    // internals over HTTP), so the class is what a caller gets here.
    return r.status === 403 && r.json && r.json.code === errors.CODES.CAPABILITY_NOT_ALLOWED
        ? true : { error: 'expected 403 CAPABILITY_NOT_ALLOWED, got ' + r.status + ' ' + r.body.slice(0, 160) };
});

test('the start refusal names canSpawn and its fix where the message is readable', () => {
    try {
        bridges.create().start(lanePath.split('/').join('|'), { name: 'door-child' });
        return { error: 'a stock install spawned an agent through the door' };
    } catch (e) {
        const named = e instanceof errors.VantError && /canSpawn/.test(e.message) && /vant org grant/.test(e.message);
        return named ? true : { error: 'refusal was ' + e.code + ': ' + e.message.slice(0, 160) };
    }
});

test('the door asks for canSpawn itself, so an injected spawner is never reached', () => {
    // Defence in depth: the module below gates its own spawn, but a door that
    // only trusts it hands the whole decision to whatever is wired in.
    const calls = [];
    const door = bridges.create({
        face: 'test',
        // Injected sandbox: the stock default is an untouched stub whose
        // setCapabilities() would leave the whole process enforcing.
        sandbox: { can: (cap) => cap !== 'canSpawn' },
        modules: {
            teams: { listAssignments: () => [{ org: 'org_t', agentId: 'agent_t' }], getRoleChain: () => [], assign: () => calls.push('assign') },
            msg: { info: () => null, create: () => calls.push('create'), post: () => calls.push('post'), messages: () => [] },
            agents: { spawn: () => calls.push('spawn'), get: () => null }
        }
    });
    let code = 'NO_THROW';
    try { door.start('org_t', { name: 'injected' }); } catch (e) { code = e && e.code; }
    return code === errors.CODES.CAPABILITY_NOT_ALLOWED && calls.length === 0
        ? true : { error: 'code ' + code + ' calls ' + JSON.stringify(calls) };
});

asyncTest('a known action with the wrong method is a 404, and the contract lists the real routes', async () => {
    const r = await drive(freshServer(), fakePair({ url: '/bridges/' + lanePath + '/send' }));
    if (!(r.status === 404 && r.json && r.json.code === errors.CODES.NOT_FOUND)) {
        return { error: 'answered ' + r.status + ' ' + r.body.slice(0, 160) };
    }
    const listed = bridges.contract().routes.map((x) => x.method + ' ' + x.pattern);
    return listed.length === 6 && listed.includes('POST /bridges/<lane>/send')
        && listed.includes('GET /bridges/capabilities')
        ? true : { error: 'routes: ' + JSON.stringify(listed) };
});

asyncTest('a six-segment path refuses as an address, not as an unknown route', async () => {
    const r = await drive(freshServer(), fakePair({ url: '/bridges/a/b/c/d/e/f' }));
    return r.status === 400 && r.json && r.json.code === errors.CODES.VAF_TYPE_INVALID
        ? true : { error: 'answered ' + r.status + ' ' + r.body.slice(0, 160) };
});

asyncTest('the door does not shadow /mcp or /islands (the reason it is not a Router route)', async () => {
    const s = freshServer();
    await drive(s, fakePair({ url: '/bridges' }));
    const mcp = await drive(s, fakePair({ url: '/mcp' }));
    const islands = await drive(s, fakePair({ url: '/islands' }));
    const ok = mcp.status === 200 && mcp.json && mcp.json.vant === 'running'
        && islands.status === 200 && islands.json && islands.json.vant === 'running';
    return ok ? true : { error: '/mcp ' + mcp.status + ' /islands ' + islands.status };
});

asyncTest('a registered Router route still answers beside the door', async () => {
    const s = freshServer();
    s.route('/ping', (req, res) => res.json({ pong: true }), 'get');
    const r = await drive(s, fakePair({ url: '/ping' }));
    return r.status === 200 && r.body === '{"pong":true}' ? true : { error: 'router answer ' + r.status + ' ' + r.body };
});

asyncTest('the door charges escrow for its writes and not for its reads', async () => {
    const { Escrow } = require(path.join(ROOT, 'lib', 'escrow'));
    const frozen = freshServer();
    frozen._escrow = new Escrow({ defaultBudget: 0 });
    const write = await drive(frozen, fakePair({ url: '/bridges/' + lanePath + '/send', method: 'POST' }), JSON.stringify({ text: 'x' }));
    const read = await drive(frozen, fakePair({ url: '/bridges' }));
    const ok = write.status === 429 && read.status === 200;
    return ok ? true : { error: 'send ' + write.status + ', list ' + read.status };
});

(async () => {
    for (const { name, fn } of _pending) {
        let v;
        try { v = _verdict(await fn()); } catch (e) { v = { ok: false, why: e.message }; }
        if (v.ok) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${v.why}`); }
    }
    console.log('\n--- RESULTS ---');
    console.log(`  Passed: ${results.passed}`);
    console.log(`  Failed: ${results.failed}`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
