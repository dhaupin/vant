#!/usr/bin/env node
/**
 * Audit round 20 pins — the MCP door's own boundaries.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round20-mcp.test.js
 *
 *   R20-M1  brain_read handed out `mcp.apiKey` / `github.token` in cleartext
 *           (the storage and config doors already redacted theirs), and the
 *           stolen apiKey replayed as x-api-key carries no guest identity, so
 *           every _assertNotGuest* guard passes — observer to admin.
 *   R20-M2  a non-secret brain file still reads unchanged (CONTROL: the
 *           redaction must not nuke ordinary reads).
 *   R20-M3  a guest pivots every guest-specific door wrapper through
 *           `vant_call`: another tenant's channel came back through the
 *           wrapper while the direct call withheld it.
 *   R20-M4  the same pivot reached an admin verb (guest_list) — 403 now.
 *   R20-M5  x-forwarded-for was the rate-bucket key, so a caller minted a
 *           fresh bucket per request; the budget bounded nothing.
 *   R20-M6  a malformed JSON-RPC body answered 200 with a bare {error}: no
 *           status, no code, no id.
 *   R20-M7  `brain_load` was registered twice (Map.set: the later silently
 *           wins), so the advertised `{name}` shape refused.
 *   R20-M8  api.trustCan sent {entity, permission} to a tool whose schema is
 *           {entityId, action} — every API call answered MCP_INPUT_INVALID.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round20');
const API_KEY = 'DOOR-SECRET-XYZ';
const GH_TOKEN = 'GH-TOKEN-XYZ';

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'ag-r20-mcp-' + Date.now().toString(36)
);

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

function seedBrain() {
    const dir = path.join(ROOT, 'models', 'private', SCRATCH_BRAIN);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
        mcp: { requireKey: true, apiKey: API_KEY },
        github: { token: GH_TOKEN },
        agents: { maxAgents: 3 }
    }, null, 2));
    fs.writeFileSync(path.join(dir, 'identity.json'), JSON.stringify({
        name: 'Round Twenty', role: 'door pin', note: 'no secrets here'
    }, null, 2));
}

/** Run one bounded child against the real door; it prints a single R20JSON line. */
function runDoor(script, extraEnv) {
    const dir = path.join(SCRATCH, 'children');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'child-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6) + '.js');
    fs.writeFileSync(file, script);
    const res = spawnSync(process.execPath, [file], {
        cwd: ROOT,
        timeout: 90_000,
        killSignal: 'SIGKILL',
        encoding: 'utf8',
        env: Object.assign({}, process.env, {
            VANT_BRAIN: SCRATCH_BRAIN,
            VANT_ALLOW_SCRATCH_BRAIN: '1',
            VANT_BRAIN_QUIET: '1',
            VANT_GATE_QUIET: '1',
            VANT_REPO_ROOT: ROOT,
            VANT_TOKEN_SECRET: 'r20-door-token-secret-0123456789abcdef'
        }, extraEnv || {})
    });
    assert(res.status === 0,
        'door child exited rc=' + res.status + (res.signal ? ' signal=' + res.signal : '') +
        '\n--- stdout\n' + (res.stdout || '') + '\n--- stderr\n' + (res.stderr || ''));
    const lines = String(res.stdout || '').split('\n').filter(l => l.startsWith('R20JSON '));
    assert(lines.length === 1, 'child produced no single verdict line:\n' + (res.stdout || '') + '\n' + (res.stderr || ''));
    return JSON.parse(lines[0].slice('R20JSON '.length));
}

const DOOR_HARNESS = `
const R = process.env.VANT_REPO_ROOT;
const http = require('http');
const mcp = require(R + '/lib/mcp');
const guests = require(R + '/lib/guests');
const msg = require(R + '/lib/msg');
const out = {};
function post(port, body, hdrs) {
  return new Promise((resolve) => {
    const data = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/mcp/exec',
      headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, hdrs || {}) },
      (res) => { let b = ''; res.on('data', c => b += c); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
    req.on('error', e => resolve({ status: 0, body: 'ERR ' + e.message }));
    req.end(data);
  });
}
`;

(async () => {
    seedBrain();
    const mcp = require('../lib/mcp');

    await check('R20-M1 brain_read redacts secret leaves (data + content)', async () => {
        const result = await mcp.execute('brain_read', { name: 'config' });
        assert(result && !result.error, 'brain_read refused the config file: ' + JSON.stringify(result));
        const body = JSON.stringify(result);
        assert(!body.includes(API_KEY), 'mcp.apiKey crossed the door in cleartext');
        assert(!body.includes(GH_TOKEN), 'github.token crossed the door in cleartext');
        assert(result.redacted === true, 'the read was not marked redacted');
        assert(result.data && result.data.agents && result.data.agents.maxAgents === 3,
            'redaction ate a non-secret leaf: ' + JSON.stringify(result.data));
    });

    await check('R20-M2 a non-secret brain file reads unchanged (CONTROL)', async () => {
        const result = await mcp.execute('brain_read', { name: 'identity' });
        assert(result && !result.error, 'brain_read refused identity: ' + JSON.stringify(result));
        assert(!result.redacted, 'a file with no secret leaf was marked redacted');
        assert(JSON.stringify(result).includes('Round Twenty'), 'the file body did not survive the read');
    });

    await check('R20-M3 a guest cannot pivot the tenant gate through vant_call', async () => {
        const verdict = runDoor(DOOR_HARNESS + `
(async () => {
  const chan = '#r20-other-tenant';
  msg.setChannelOwner(chan, 'org:other');
  try { const r = msg.send(chan, { text: 'TOP-SECRET-OTHER-TENANT' }); if (r && r.catch) await r; } catch (e) {}
  const issued = await guests.issue('r20-guest', { role: 'human', trustLevel: 'medium', scopeOwner: 'org:acme' });
  const tok = issued.token || issued.raw || (issued.guest && issued.guest.token);
  const srv = await mcp.start({ port: 0 });
  const auth = { Authorization: 'Bearer ' + tok };
  out.direct = await post(srv.port, { tool: 'msg_list', args: { channel: chan } }, auth);
  out.pivot = await post(srv.port, { tool: 'vant_call', args: { name: 'msg_list', args: { channel: chan } } }, auth);
  out.adminPivot = await post(srv.port, { tool: 'vant_call', args: { name: 'guest_list', args: {} } }, auth);
  out.malformed = await post(srv.port, {}, { 'x-api-key': ${JSON.stringify(API_KEY)} });
  console.log('R20JSON ' + JSON.stringify(out));
  process.exit(0);
})().catch(e => { console.error('CHILD-FATAL ' + (e && e.stack || e)); process.exit(1); });
`, { VANT_MCP_RATE_LIMIT: '240' });

        assert(verdict.direct.status === 200, 'direct msg_list did not answer 200: ' + JSON.stringify(verdict.direct));
        assert(!verdict.direct.body.includes('TOP-SECRET-OTHER-TENANT'),
            'the direct read leaked the other tenant (test setup is wrong)');
        assert(!verdict.pivot.body.includes('TOP-SECRET-OTHER-TENANT'),
            'the vant_call pivot returned another tenant\'s messages: ' + verdict.pivot.body.slice(0, 200));
        assert(verdict.pivot.status === 200, 'pivot answered unexpectedly: ' + verdict.pivot.status);

        assert(verdict.adminPivot.status === 403,
            'an admin verb rode vant_call past the guest gate: ' + verdict.adminPivot.status + ' ' + verdict.adminPivot.body.slice(0, 160));

        assert(verdict.malformed.status === 400,
            'a malformed JSON-RPC body still answered ' + verdict.malformed.status);
        assert(verdict.malformed.body.includes('-32600'),
            'no JSON-RPC invalid-request code: ' + verdict.malformed.body.slice(0, 160));
    });

    await check('R20-M5 rotated X-Forwarded-For does not mint a fresh rate bucket', async () => {
        const verdict = runDoor(DOOR_HARNESS + `
(async () => {
  const srv = await mcp.start({ port: 0 });
  const key = { 'x-api-key': ${JSON.stringify(API_KEY)} };
  const codes = [];
  for (let i = 0; i < 5; i++) {
    codes.push((await post(srv.port, { tool: 'vant_health' }, Object.assign({ 'x-forwarded-for': '10.0.0.' + i }, key))).status);
  }
  out.rate = codes;
  console.log('R20JSON ' + JSON.stringify(out));
  process.exit(0);
})().catch(e => { console.error('CHILD-FATAL ' + (e && e.stack || e)); process.exit(1); });
`, { VANT_MCP_RATE_LIMIT: '2' });

        assert(Array.isArray(verdict.rate) && verdict.rate.length === 5, 'no rate verdict: ' + JSON.stringify(verdict));
        assert(verdict.rate[0] === 200 && verdict.rate[1] === 200,
            'the budget refused inside its allowance: ' + verdict.rate.join(','));
        assert(verdict.rate[2] === 429,
            'a spoofed hop bought a fresh bucket (limit 2): ' + verdict.rate.join(','));
    });

    await check('R20-M7 no tool name is registered twice', async () => {
        const src = fs.readFileSync(path.join(ROOT, 'lib', 'mcp.js'), 'utf8');
        const names = [];
        const re = /_methods\.set\('([^']+)'/g;
        let m;
        while ((m = re.exec(src))) names.push(m[1]);
        const dupes = [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];
        assert(dupes.length === 0, 'duplicate registrations (later silently wins): ' + dupes.join(', '));
        assert(names.includes('brain_load'), 'brain_load is not registered at all');
    });

    await check('R20-M8 api.trustCan speaks the tool\'s schema', async () => {
        const api = require('../lib/api');
        const result = await api.trustCan('agent-r20', 'canWrite');
        assert(result && result.error !== 'MCP_INPUT_INVALID',
            'the API wrapper still sends the wrong param names: ' + JSON.stringify(result));
        assert(result.entityId === 'agent-r20' && result.action === 'canWrite',
            'the verdict did not echo the call: ' + JSON.stringify(result));
        assert(typeof result.allowed === 'boolean', 'no boolean verdict: ' + JSON.stringify(result));
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
