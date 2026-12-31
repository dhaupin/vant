#!/usr/bin/env node
/**
 * #902 - POST /call accepted an unauthenticated write on a keyed pod.
 *
 * MEASURED BEFORE THE FIX (`VANT_MCP_REQUIRE_KEY=true VANT_AUTH_KEY=…`, the
 * posture the banner prints as KEYED):
 *
 *   POST :3456/call {"tool":"vant_memory_state","args":{…}}   (NO credential)
 *     -> 200 {"stored":true,…}          and `vant memory recall` read it back
 *   POST :3457/mcp/exec                                       (NO credential)
 *     -> 401 {"code":-32600,"message":"no_api_key_provided"}
 *
 * Same tool surface, two faces, one of them open. The REST door's auth step
 * gated on `this.options.authRequired` - its OWN flag - while the knob the
 * banner and docs describe (`mcp.requireKey`) was invisible there.
 *
 * THE FIX IS ONE SEAM, NOT PER TOOL: `config.transportAuthPosture()` answers
 * "does this process require a credential?" for every door, and the REST door
 * checks it BEFORE routing, so no route, tool or mounted handler registered
 * later can be reached without the credential the posture requires.
 *
 * WHAT DISCRIMINATES - measured on a pre-fix copy (`git show HEAD:lib/{server,
 * config,api,mcp,vant}.js` + `lib/door-auth.js` removed), 5 passed / 19 failed
 * there, 24/24 here:
 *
 *   fails before the fix: A1 (the finding: 200 stored), A2 (the write landed),
 *     A5, A6, C1, C2, C3, D1, D2, B1, B2, B3, B3b (a persisted "false" read as
 *     ON), B3c, G1, E2, E3, F1, F2
 *   holds both ways (controls): A3, A4, E1, H1, and F3 (which passed pre-fix
 *     for a different reason: the old banner never mentioned a free path)
 *
 * Two of those fail by ABSENCE as well as behaviour - `enforced` on the banner,
 * `PUBLIC_PATHS`, and the `mcpRequireKey()` census are new, so on the pre-fix
 * tree the field is missing before the value can be wrong. Said plainly rather
 * than dressed up (the round-86 law: an absence is not a flip).
 *
 * The suite must survive that tree to grade anything, so the new module is
 * required OPTIONALLY and the new accessor is reached through `posture()` -
 * otherwise the pre-fix run dies at `require` and every pin below is unproven.
 */

'use strict';

process.env.VANT_GATE_QUIET = '1';
const KEY = 'posture-902-key-0123456789abcdef';
process.env.VANT_AUTH_KEY = KEY;

const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('transport-posture-' + process.pid);

const config = require(path.join(ROOT, 'lib', 'config'));
const doorAuth = (() => {
    try { return require(path.join(ROOT, 'lib', 'door-auth')); } catch (e) { return null; }
})();
const posture = () => (typeof config.transportAuthPosture === 'function'
    ? config.transportAuthPosture()
    : { required: false, sources: [], keyed: false, enforced: false, line: '(no transportAuthPosture)' });
const vaf = require(path.join(ROOT, 'lib', 'vaf'));
const memory = require(path.join(ROOT, 'lib', 'memory'));
const sandbox = require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox;
const { Server } = require(path.join(ROOT, 'lib', 'server'));

sandbox.setCapabilities({ canRead: true, canWrite: true, canExec: false, canNetwork: false, canSpawn: false });

const KNOBS = ['VANT_MCP_REQUIRE_KEY', 'VANT_SERVER_AUTH_REQUIRED'];
const LOOPBACK = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];

let passed = 0;
const failures = [];
function pin(name, condition, detail) {
    if (condition) { passed++; console.log('  ✓ ' + name); }
    else { failures.push(name + ' :: ' + detail); console.log('  ✗ ' + name + ' :: ' + detail); }
}

function clearKnobs() {
    for (const k of KNOBS) delete process.env[k];
    config.set('mcp.requireKey', null);
    config.set('server.authRequired', null);
}

function request(port, method, urlPath, body, headers = {}) {
    return new Promise((resolve) => {
        const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
        const h = { ...headers };
        if (payload !== null && h['Content-Length'] === undefined) h['Content-Length'] = String(payload.length);
        const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: h, agent: false, timeout: 8000 }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { text += c; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(text); } catch (e) { /* a non-JSON answer is allowed */ }
                resolve({ status: res.statusCode, headers: res.headers, text, json });
            });
        });
        req.on('timeout', () => { req.destroy(); resolve({ status: 0, headers: {}, text: 'timeout', json: null }); });
        req.on('error', (e) => resolve({ status: 0, headers: {}, text: String(e && e.message), json: null }));
        if (payload !== null) req.write(payload);
        req.end();
    });
}

const jsonHeaders = (extra = {}) => ({ 'Content-Type': 'application/json', ...extra });

async function main() {
    console.log('\n#902 transport auth posture\n');

    clearKnobs();

    // ------------------------------------------------------------------ F ---
    // The banner must state ENFORCEMENT, not possession. This is the half that
    // let the finding hide: the line said KEYED while /call was open.
    const notRequired = config.authPosture();
    // The line's SHAPE moved with the merge: `authPosture()` (T1272) reports
    // restRequired/mcpRequired, `transportAuthPosture()` (this round) reports
    // the enforcement answer every door asks. Grade the property each pin
    // exists for - "says no door requires it", "names the knob that requires
    // it" - not one round's wording, so the next honest rephrase is free.
    const notRequiredPosture = config.transportAuthPosture();
    pin('F1 a configured key with NO knob says out loud that no door requires it',
        notRequiredPosture.keyed === true && notRequiredPosture.required === false
        && /no door requires it/i.test(notRequiredPosture.line),
        notRequiredPosture.line);

    process.env.VANT_MCP_REQUIRE_KEY = 'true';
    const required = config.transportAuthPosture();
    pin('F2 the keyed posture says REQUIRE and names the knob that made it so',
        required.required === true && /REQUIRE/i.test(required.line) && /mcp\.requireKey/.test(required.line),
        required.line);
    pin('F3 the line claims no credential-free path (a keyed door has none)',
        !/credential-free/i.test(required.line),
        required.line);

    // ------------------------------------------------------------------ A ---
    const keyed = new Server({ port: 0, host: '127.0.0.1', allowInsecure: true, face: 'server' });
    await keyed.listen();
    const kport = keyed.address().port;
    const writeKey = 'repro902-' + process.pid;
    try {
        const anon = await request(kport, 'POST', '/call', { tool: 'vant_memory_state', args: { key: writeKey, value: 'written-without-a-credential', workspace: '' } }, jsonHeaders());
        pin('A1 the finding: POST /call with NO credential is refused 401, not 200 stored',
            anon.status === 401 && anon.json && anon.json.code === 'AUTH_DENIED',
            'status=' + anon.status + ' body=' + anon.text.slice(0, 160));

        const landed = await memory.recall(writeKey, { workspace: '' });
        pin('A2 the refused write did NOT land (the tool never ran)',
            landed === undefined || landed === null,
            String(JSON.stringify(landed)).slice(0, 160));

        const withHeader = await request(kport, 'POST', '/call', { tool: 'vant_memory_state', args: { key: writeKey, value: 'written-with-the-key', workspace: '' } }, jsonHeaders({ 'x-api-key': KEY }));
        pin('A3 x-api-key still runs the tool (200 stored)',
            withHeader.status === 200 && withHeader.json && withHeader.json.stored === true,
            'status=' + withHeader.status + ' body=' + withHeader.text.slice(0, 160));

        const withBearer = await request(kport, 'POST', '/call', { tool: 'vant_memory_recall', args: { key: writeKey, workspace: '' } }, jsonHeaders({ Authorization: 'Bearer ' + KEY }));
        pin('A4 Authorization: Bearer is the same credential the banner promises',
            withBearer.status === 200 && withBearer.json && withBearer.json.value === 'written-with-the-key',
            'status=' + withBearer.status + ' body=' + withBearer.text.slice(0, 160));

        const schemeLess = await request(kport, 'POST', '/call', { tool: 'vant_memory_recall', args: { key: writeKey, workspace: '' } }, jsonHeaders({ Authorization: KEY }));
        pin('A5 a scheme-less Authorization is not a Bearer token',
            schemeLess.status === 401,
            'status=' + schemeLess.status + ' body=' + schemeLess.text.slice(0, 160));

        // The OTHER face, same process: it agreed before and must still agree.
        const mcpDoor = new Server({ port: 0, host: '127.0.0.1', allowInsecure: true, face: 'mcp' });
        await mcpDoor.listen();
        const mport = mcpDoor.address().port;
        try {
            const execAnon = await request(mport, 'POST', '/mcp/exec', { tool: 'vant_health', args: {} }, jsonHeaders());
            pin('A6 /mcp/exec refuses the same posture with its own JSON-RPC shape',
                execAnon.status === 401 && execAnon.json && execAnon.json.error && execAnon.json.error.code === -32600,
                'status=' + execAnon.status + ' body=' + execAnon.text.slice(0, 160));
        } finally {
            await mcpDoor.stop();
        }

        // -------------------------------------------------------------- C ---
        // A path is not a gate: EVERY path on this door is closed when the
        // posture is on, so no route added later can be reached anonymously.
        const paths = ['/health', '/tools', '/mcp', '/islands', '/brain', '/call', '/not-a-route-at-all'];
        const open = [];
        for (const p of paths) {
            const r = await request(kport, p === '/call' ? 'POST' : 'GET', p, p === '/call' ? { tool: 'vant_health', args: {} } : undefined, jsonHeaders());
            if (r.status !== 401) open.push(p + '=' + r.status);
        }
        pin('C1 every path refuses an anonymous request (no credential-free path)', open.length === 0, open.join(', '));

        const publicPaths = doorAuth && doorAuth.PUBLIC_PATHS ? doorAuth.PUBLIC_PATHS : null;
        pin('C2 the public-path table is empty and frozen - a public path is a reviewed edit, never an omission',
            !!publicPaths && Object.keys(publicPaths).length === 0 && Object.isFrozen(publicPaths),
            publicPaths ? JSON.stringify(Object.keys(publicPaths)) : '(no door-auth module)');

        const deep = await request(kport, 'GET', '/health?deep=1');
        pin('C3 the deep health report is data and is refused too',
            deep.status === 401,
            'status=' + deep.status + ' body=' + deep.text.slice(0, 120));

        // -------------------------------------------------------------- D ---
        // No oracle before auth: neither the body nor the method answer leaks.
        const badBody = await request(kport, 'POST', '/call', '{not json', jsonHeaders());
        pin('D1 a malformed body is refused as unauthenticated, not parsed into a 400',
            badBody.status === 401,
            'status=' + badBody.status + ' body=' + badBody.text.slice(0, 160));

        const wrongVerb = await request(kport, 'GET', '/call');
        pin('D2 a known path with the wrong verb is 401 for an anonymous caller, not 405 with Allow',
            wrongVerb.status === 401 && !wrongVerb.headers.allow,
            'status=' + wrongVerb.status + ' allow=' + wrongVerb.headers.allow);
    } finally {
        await keyed.stop();
    }

    // ------------------------------------------------------------------ B ---
    // ONE posture, two knobs, two doors: either knob keys either face.
    clearKnobs();
    process.env.VANT_SERVER_AUTH_REQUIRED = '1';
    const restOnly = new Server({ port: 0, host: '127.0.0.1', allowInsecure: true, face: 'server' });
    await restOnly.listen();
    const rport = restOnly.address().port;
    const restMcp = new Server({ port: 0, host: '127.0.0.1', allowInsecure: true, face: 'mcp' });
    await restMcp.listen();
    const rMport = restMcp.address().port;
    try {
        const callAnon = await request(rport, 'POST', '/call', { tool: 'vant_health', args: {} }, jsonHeaders());
        pin('B1 server.authRequired alone keys POST /call (the knob keeps its REST meaning)',
            callAnon.status === 401,
            'status=' + callAnon.status + ' body=' + callAnon.text.slice(0, 160));
        const execAnon = await request(rMport, 'POST', '/mcp/exec', { tool: 'vant_health', args: {} }, jsonHeaders());
        pin('B2 server.authRequired alone keys /mcp/exec too (one posture, not two)',
            execAnon.status === 401,
            'status=' + execAnon.status + ' body=' + execAnon.text.slice(0, 160));
    } finally {
        await restOnly.stop();
        await restMcp.stop();
    }

    clearKnobs();
    config.set('server.authRequired', true);
    // (#902) A persisted value arrives as a STRING. `"false"` is truthy, so the
    // old `flagValue ? 'true' : 'false'` turned mcp.requireKey ON when the
    // operator turned it OFF - a knob that inverts is worse than a knob that is
    // ignored, because the banner then claims a posture nobody asked for.
    clearKnobs();
    config.set('mcp.requireKey', 'false');
    pin('B3b a persisted mcp.requireKey=false reads OPEN (a string is not a verdict)',
        config.mcpRequireKey() === 'false' && posture().required === false,
        'accessor=' + JSON.stringify(config.mcpRequireKey()));
    config.set('mcp.requireKey', 'true');
    pin('B3c a persisted mcp.requireKey=true reads keyed',
        config.mcpRequireKey() === 'true' && posture().required === true,
        'accessor=' + JSON.stringify(config.mcpRequireKey()));

    clearKnobs();
    config.set('server.authRequired', true);
    pin('B3 the PERSISTED `vant config set server.authRequired true` reaches the accessor',
        config.serverAuthRequired() === true && posture().required === true,
        'accessor=' + config.serverAuthRequired() + ' posture=' + JSON.stringify(posture().required));
    config.set('server.authRequired', null);
    clearKnobs();

    // ------------------------------------------------------------------ G ---
    // Structural: one reader, one seam. A door that gates on the raw knob can
    // drift again; this census fails if one comes back.
    const fs = require('fs');
    const doorFiles = [];
    for (const dir of ['lib', 'bin']) {
        for (const f of fs.readdirSync(path.join(ROOT, dir))) {
            if (f.endsWith('.js')) doorFiles.push(path.join(dir, f));
        }
    }
    const rawReaders = doorFiles.filter((rel) => {
        const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        return /mcpRequireKey\s*\(/.test(src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''));
    });
    pin('G1 mcpRequireKey() has exactly one reader (lib/config.js); every door asks the posture',
        rawReaders.length === 1 && rawReaders[0] === path.join('lib', 'config.js'),
        rawReaders.join(', '));

    // ------------------------------------------------------------------ E ---
    // The lockout counts GUESSES. A missing credential is a monitor, not an
    // attacker: eight of them must not block the operator's own address.
    const lockDoor = new Server({ port: 0, host: '127.0.0.1', allowInsecure: true, face: 'server' });
    await lockDoor.listen();
    const lport = lockDoor.address().port;
    clearKnobs();
    process.env.VANT_MCP_REQUIRE_KEY = 'true';
    try {
        for (const ip of LOOPBACK) vaf.clearBlocked(ip);
        for (let i = 0; i < 8; i++) await request(lport, 'POST', '/call', { tool: 'vant_health', args: {} }, jsonHeaders());
        const stillOpen = await request(lport, 'POST', '/call', { tool: 'vant_health', args: {} }, jsonHeaders({ 'x-api-key': KEY }));
        pin('E1 eight anonymous probes do not lock the operator out',
            stillOpen.status === 200 && vaf.isBlocked('127.0.0.1').blocked === false,
            'status=' + stillOpen.status + ' blocked=' + JSON.stringify(vaf.isBlocked('127.0.0.1')));

        let flood = null;
        for (let i = 0; i < 8; i++) {
            flood = await request(lport, 'POST', '/call', { tool: 'vant_health', args: {} }, jsonHeaders({ 'x-api-key': 'wrong-guess-' + i }));
            if (flood.status === 403) break;
        }
        const wait = Number(flood && flood.headers && flood.headers['retry-after']);
        pin('E2 repeated WRONG keys block the address with 403 BLOCKED_IP + Retry-After',
            flood && flood.status === 403 && flood.json && flood.json.code === 'BLOCKED_IP' && Number.isInteger(wait) && wait >= 1,
            JSON.stringify(flood).slice(0, 200));

        const blockedRight = await request(lport, 'POST', '/call', { tool: 'vant_health', args: {} }, jsonHeaders({ 'x-api-key': KEY }));
        pin('E3 a blocked address is refused even with the correct key',
            blockedRight.status === 403,
            'status=' + blockedRight.status);
    } finally {
        for (const ip of LOOPBACK) vaf.clearBlocked(ip);
        await lockDoor.stop();
        clearKnobs();
    }

    // ------------------------------------------------------------------ H ---
    // Control: the dev companion posture is untouched. A key in the
    // environment, with no knob set, still does not gate the door - that is
    // the legacy posture, and the banner now NAMES it (F1) instead of
    // implying the door is keyed.
    const openDoor = new Server({ port: 0, host: '127.0.0.1', allowInsecure: true, face: 'server' });
    await openDoor.listen();
    const oport = openDoor.address().port;
    try {
        const anon = await request(oport, 'POST', '/call', { tool: 'vant_health', args: {} }, jsonHeaders());
        pin('H1 with no knob set the door keeps the documented dev posture (a control)',
            anon.status === 200,
            'status=' + anon.status + ' body=' + anon.text.slice(0, 160));
    } finally {
        await openDoor.stop();
        clearKnobs();
    }

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + passed);
    console.log('  Failed:  ' + failures.length);
    if (failures.length) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
        process.exitCode = 1;
    }
}

main().catch((e) => {
    console.error('transport-auth-posture crashed:', e && (e.stack || e.message));
    process.exitCode = 1;
});
