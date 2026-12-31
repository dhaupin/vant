#!/usr/bin/env node
/**
 * tests/rest-faces.test.js — issue #459 (three HTTP faces, one published contract)
 *
 * Vant serves HTTP from THREE doors, and only the door you happened to start
 * decides what `/health` means:
 *
 *   api     api.startREST()  lib/api.js onto lib/server.js (programmatic;
 *                             `vant api` is a utility CLI, not a server)
 *   server  `vant server`    lib/server.js bare
 *   mcp     `vant mcp`       lib/mcp.js start() (its own http server)
 *
 * Two kinds of pin live here:
 *
 *   STRUCTURAL — docs/openapi.yaml vs the real route table. Every documented
 *   path names the face(s) that serve it (`x-face:`), every `lib/api.js`
 *   REST_ROUTES row is documented, and every built-in the server answers is
 *   documented. This is what fails the next time the spec and the code drift.
 *
 *   LIVE — each face is started on an ephemeral port (0) and asked the things
 *   the spec claims: `/health` names its face + version, `/health?deep=1` is
 *   the verdict rather than the liveness stub, and every documented path on
 *   the mcp face answers instead of 404.
 *
 * Mutating REST rows (POST /market/list, /brain/:name, /streams/:id/*, ...)
 * are graded STRUCTURALLY only on purpose: a suite must not place a market
 * listing or write a brain file to prove a route exists. Their being in
 * REST_ROUTES and in the spec is the claim; the GET rows are proved live.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// The api face's tools read the brain; give the suite a throwaway one.
if (!process.env.VANT_BRAIN) require('./scratch-brain').scratchBrain('rest-faces-suite');

const results = { passed: 0, failed: 0 };

function pass(name) {
    results.passed++;
    console.log(`  ✓ ${name}`);
}
function fail(name, why) {
    results.failed++;
    console.log(`  ✗ ${name}: ${why}`);
}
async function check(name, fn) {
    try {
        const r = await fn();
        if (r === true || (r && r.success)) pass(name);
        else fail(name, (r && r.error) || 'assertion failed');
    } catch (e) {
        fail(name, e.message);
    }
}
function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

// ---------------------------------------------------------------------------
// The YAML we read is the repo's own: the `paths:` block and each path's
// `x-face:`. No YAML dependency, and unknown constructs are a hard error
// rather than a silent skip.
// ---------------------------------------------------------------------------
function readSpec() {
    const file = path.join(ROOT, 'docs', 'openapi.yaml');
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    const start = lines.findIndex((l) => /^paths:\s*$/.test(l));
    assert(start !== -1, 'docs/openapi.yaml has no top-level `paths:` block');
    const paths = new Map();
    let cur = null;
    for (let i = start + 1; i < lines.length; i++) {
        const line = lines[i];
        if (/^\S/.test(line)) break; // left the paths block
        const key = /^ {2}(\/\S*):\s*$/.exec(line);
        if (key) {
            cur = { path: key[1], face: null };
            paths.set(key[1], cur);
            continue;
        }
        if (!cur) continue;
        const face = /^ {4}x-face:\s*(.+)$/.exec(line);
        if (face) cur.face = face[1].trim().replace(/^["']|["']$/g, '');
    }
    return paths;
}

function faceList(spec) {
    return String(spec.face || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
}

// ---------------------------------------------------------------------------
// A bounded HTTP probe. `agent: false` keeps every request on its own socket
// so the ephemeral-port servers cannot be poisoned by keep-alive state.
// ---------------------------------------------------------------------------
function request(port, method, urlPath, body) {
    return new Promise((resolve, reject) => {
        const payload = body === undefined ? null : JSON.stringify(body);
        const req = http.request({
            host: '127.0.0.1',
            port,
            method,
            path: urlPath,
            agent: false,
            timeout: 5000,
            headers: payload === null
                ? {}
                : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
        }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { text += c; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(text); } catch (e) { /* non-JSON answer is fine */ }
                resolve({ status: res.statusCode, headers: res.headers, text, json });
            });
        });
        req.on('timeout', () => req.destroy(new Error('probe timeout after 5000ms')));
        req.on('error', reject);
        if (payload !== null) req.write(payload);
        req.end();
    });
}

// An SSE tap never ends on its own: grade the STATUS the moment the headers
// land, then tear the stream down (the door's own `req.on('close')` cleanup).
function probeStream(port, urlPath) {
    return new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, path: urlPath, agent: false, timeout: 5000 }, (res) => {
            const status = res.statusCode;
            res.destroy();
            req.destroy();
            resolve({ status });
        });
        req.on('timeout', () => { req.destroy(); reject(new Error('stream probe timeout')); });
        req.on('error', (e) => {
            // A destroyed-by-us socket can surface as ECONNRESET after the
            // status resolved; only a pre-response error is a real failure.
            if (e && e.code === 'ECONNRESET') return;
            reject(e);
        });
    });
}

// ---------------------------------------------------------------------------
// The faces, as this suite claims them to be. Each entry is PROBED below;
// this table is the claim, not the evidence.
// ---------------------------------------------------------------------------
const BUILTINS = [
    // Served by lib/server.js's built-in branch on the bare face AND on the
    // api face (startREST arms the same class with face:'api').
    { path: '/health', face: ['api', 'server'], method: 'GET' },
    { path: '/tools', face: ['api', 'server', 'mcp'], method: 'GET' },
    { path: '/call', face: ['api', 'server'], method: 'POST' },
    { path: '/mcp', face: ['api', 'server'], method: 'GET' },
    { path: '/islands', face: ['api', 'server'], method: 'GET' },
    // The bridges door (lib/bridges.js) is a built-in on both lib/server.js faces.
    { path: '/bridges', face: ['api', 'server'], method: 'GET' },
    { path: '/bridges/capabilities', face: ['api', 'server'], method: 'GET' },
    { path: '/bridges/{lane}', face: ['api', 'server'], method: 'GET' },
    { path: '/bridges/{lane}/read', face: ['api', 'server'], method: 'GET' },
    { path: '/bridges/{lane}/send', face: ['api', 'server'], method: 'POST' },
    { path: '/bridges/{lane}/start', face: ['api', 'server'], method: 'POST' }
];

const MCP_DOOR = ['/health', '/tools', '/mcp/tools', '/mcp/exec', '/mcp/events'];

(async () => {
    console.log('\n🌐 REST FACES — three doors, one contract (#459)\n');
    const spec = readSpec();
    const version = require(path.join(ROOT, 'lib', 'version'));

    await check('spec: every documented path names its face in x-face', () => {
        const bare = [...spec.values()].filter((p) => !p.face);
        assert(bare.length === 0, `paths with no x-face: ${bare.map((p) => p.path).join(', ')}`);
        const bad = [];
        for (const p of spec.values()) {
            const faces = faceList(p);
            if (faces.length === 0) bad.push(`${p.path} (empty)`);
            for (const f of faces) if (!['api', 'server', 'mcp'].includes(f)) bad.push(`${p.path} -> ${f}`);
        }
        assert(bad.length === 0, `unrecognised x-face values: ${bad.join(', ')}`);
        return true;
    });

    await check('spec: the built-ins the server answers are all documented, on the right faces', () => {
        const missing = [];
        for (const b of BUILTINS) {
            const entry = spec.get(b.path);
            if (!entry) { missing.push(`${b.path} (undocumented)`); continue; }
            const faces = faceList(entry);
            for (const f of b.face) if (!faces.includes(f)) missing.push(`${b.path} is served by ${f} but x-face=${faces.join(',')}`);
        }
        assert(missing.length === 0, missing.join('; '));
        return true;
    });

    await check('spec: every bridges door route is documented on the api and server faces', () => {
        const bridges = require(path.join(ROOT, 'lib', 'bridges'));
        const canon = (p) => String(p)
            .replace('<org>/<dept>/<team>/<role>/<agent>', '{lane}')
            .replace(/<lane>/g, '{lane}');
        const missing = [];
        for (const r of bridges.ROUTES) {
            const p = canon(r.pattern);
            const entry = spec.get(p);
            if (!entry) { missing.push(`${r.method} ${p} (undocumented)`); continue; }
            const faces = faceList(entry);
            if (!faces.includes('api') || !faces.includes('server')) {
                missing.push(`${r.method} ${p} x-face=${entry.face || '(none)'}`);
            }
        }
        assert(missing.length === 0, missing.join('; '));
        return true;
    });

    await check('spec: the mcp door\'s own paths are documented on the mcp face', () => {
        const missing = [];
        for (const p of MCP_DOOR) {
            const entry = spec.get(p);
            if (!entry) { missing.push(`${p} (undocumented)`); continue; }
            if (!faceList(entry).includes('mcp')) missing.push(`${p} x-face=${entry.face || '(none)'}`);
        }
        assert(missing.length === 0, missing.join('; '));
        return true;
    });

    await check('spec <-> REST_ROUTES: every api-face REST path is documented, and every row is a documented path', () => {
        // The router writes :param; OpenAPI writes {param}. One canonical form.
        const canon = (p) => p.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
        const REST_ROUTES = require(path.join(ROOT, 'lib', 'api')).REST_ROUTES;
        const patterns = new Set([...spec.keys()].map(canon));
        const undocumented = REST_ROUTES.filter((r) => !patterns.has(canon(r.path))).map((r) => r.path);
        // /health is a built-in on every lib/server.js instance (the router is
        // never consulted for it), so it is documented but not a REST row.
        const builtinPaths = new Set(BUILTINS.map((b) => b.path));
        const unserved = [...spec.entries()]
            .filter(([, p]) => faceList(p).includes('api'))
            .filter(([p]) => !builtinPaths.has(p) && !p.startsWith('/mcp'))
            .filter(([p]) => !REST_ROUTES.some((r) => canon(r.path) === canon(p)))
            .map(([p]) => p);
        assert(undocumented.length === 0, `REST_ROUTES rows missing from the spec: ${undocumented.join(', ')}`);
        assert(unserved.length === 0, `documented api paths with no REST_ROUTES row: ${unserved.join(', ')}`);
        return true;
    });

    // --- the bare server face -------------------------------------------
    const Server = require(path.join(ROOT, 'lib', 'server')).Server;
    const server = new Server({ port: 0, face: 'server' });
    await server.listen();
    const serverPort = server.address().port;
    try {
        await check('server face: /health names the face and the version', async () => {
            const r = await request(serverPort, 'GET', '/health');
            assert(r.status === 200, `status ${r.status}`);
            assert(r.json && r.json.face === 'server', `face=${r.json && r.json.face}`);
            assert(r.json && r.json.version === version, `version=${r.json && r.json.version} (expected ${version})`);
            assert(r.json.status === 'ok', `status field=${r.json.status}`);
            assert(typeof r.json.uptime === 'number', 'uptime missing');
            return true;
        });

        await check('server face: /health?deep=1 is the verdict, not the liveness stub', async () => {
            const r = await request(serverPort, 'GET', '/health?deep=1');
            assert(r.status === 200, `status ${r.status}`);
            assert(r.json && r.json.face === 'server', `face=${r.json && r.json.face}`);
            assert(r.json.version === version, `version=${r.json.version}`);
            assert(typeof r.json.ok === 'boolean', `deep payload has no boolean ok: ${r.text.slice(0, 120)}`);
            assert(Array.isArray(r.json.checks) || typeof r.json.brainPath === 'string',
                `deep payload is not the health report: ${r.text.slice(0, 120)}`);
            return true;
        });

        await check('server face: /tools is the 410 pointer; /mcp and /islands name the face', async () => {
            const tools = await request(serverPort, 'GET', '/tools');
            assert(tools.status === 410, `/tools status ${tools.status}`);
            for (const p of ['/mcp', '/islands']) {
                const r = await request(serverPort, 'GET', p);
                assert(r.status === 200, `${p} status ${r.status}`);
                assert(r.json && r.json.face === 'server', `${p} face=${r.json && r.json.face}`);
                assert(r.json.version === version, `${p} version missing`);
            }
            return true;
        });

        await check('server face: /bridges and /bridges/capabilities answer through the real door', async () => {
            const roster = await request(serverPort, 'GET', '/bridges');
            assert(roster.status === 200, `/bridges status ${roster.status}`);
            assert(roster.json && roster.json.face === 'server', `face=${roster.json && roster.json.face}`);
            assert(roster.json && Array.isArray(roster.json.lanes), 'lanes missing');
            assert(roster.json.contract && roster.json.contract.lane && Array.isArray(roster.json.contract.lane.kinds), 'contract missing');
            const caps = await request(serverPort, 'GET', '/bridges/capabilities');
            assert(caps.status === 200, `/bridges/capabilities status ${caps.status}`);
            assert(caps.json && caps.json.face === 'server', `face=${caps.json && caps.json.face}`);
            assert(caps.json && caps.json.contract && Array.isArray(caps.json.contract.lane.kinds), 'capabilities contract missing');
            return true;
        });

        await check('server face: an unknown path is an honest 404 (the face does not answer everything)', async () => {
            const r = await request(serverPort, 'GET', '/definitely-not-a-route');
            assert(r.status === 404, `status ${r.status}`);
            return true;
        });
    } finally {
        await server.stop();
    }

    // --- the api face ----------------------------------------------------
    const REST_ROUTES = require(path.join(ROOT, 'lib', 'api')).REST_ROUTES;
    const api = new Server({ port: 0, face: 'api' });
    await api.listen();
    for (const r of REST_ROUTES) api.route(r.path, r.handler, r.method);
    const apiPort = api.address().port;
    try {
        await check('api face: /health says api (the same path, its own face)', async () => {
            const r = await request(apiPort, 'GET', '/health');
            assert(r.status === 200, `status ${r.status}`);
            assert(r.json.face === 'api', `face=${r.json.face}`);
            assert(r.json.version === version, `version=${r.json.version}`);
            return true;
        });

        await check('api face: the documented GET rows answer through the real door', async () => {
            const rows = ['/brain', '/brain/ls', '/streams', '/trust/leaderboard', '/market/stats', '/market/listings'];
            const broken = [];
            for (const p of rows) {
                const r = await request(apiPort, 'GET', p);
                if (r.status !== 200) broken.push(`${p} -> ${r.status} ${r.text.slice(0, 80)}`);
            }
            assert(broken.length === 0, broken.join('; '));
            return true;
        });

        await check('api face: a documented path the router does not have is a 404, not a fake 200', async () => {
            const r = await request(apiPort, 'GET', '/market/not-a-thing');
            assert(r.status === 404, `status ${r.status}`);
            return true;
        });
    } finally {
        await api.stop();
    }

    // --- the mcp door ----------------------------------------------------
    const mcp = require(path.join(ROOT, 'lib', 'mcp'));
    const started = await mcp.start({ port: 0, silent: true });
    try {
        await check('mcp face: /health names the face and the version', async () => {
            const r = await request(started.port, 'GET', '/health');
            assert(r.status === 200, `status ${r.status}`);
            assert(r.json.face === 'mcp', `face=${r.json.face}`);
            assert(r.json.version === version, `version=${r.json.version}`);
            assert(r.json.status === 'ok', `status=${r.json.status}`);
            return true;
        });

        await check('mcp face: every documented mcp path answers (never 404)', async () => {
            const cases = [
                { method: 'GET', path: '/tools' },
                { method: 'GET', path: '/mcp/tools' },
                { method: 'POST', path: '/mcp/exec', body: { tool: 'vant_health', args: {} } }
            ];
            const broken = [];
            for (const c of cases) {
                const r = await request(started.port, c.method, c.path, c.body);
                if (r.status === 404) broken.push(`${c.method} ${c.path} -> 404 ${r.text.slice(0, 80)}`);
                if (r.status >= 500) broken.push(`${c.method} ${c.path} -> ${r.status} ${r.text.slice(0, 80)}`);
            }
            assert(broken.length === 0, broken.join('; '));
            const tap = await probeStream(started.port, '/mcp/events');
            assert(tap.status === 200, `GET /mcp/events -> ${tap.status}`);
            return true;
        });
    } finally {
        await mcp.stop();
    }

    await check('the three faces answer distinct identities behind the one /health name', async () => {
        const s = new Server({ port: 0, face: 'server' });
        await s.listen();
        const a = new Server({ port: 0, face: 'api' });
        await a.listen();
        const m = await mcp.start({ port: 0, silent: true });
        try {
            const bodies = [
                (await request(s.address().port, 'GET', '/health')).json,
                (await request(a.address().port, 'GET', '/health')).json,
                (await request(m.port, 'GET', '/health')).json
            ];
            const faces = bodies.map((b) => b && b.face);
            assert(faces.join(',') === 'server,api,mcp', `faces=${faces.join(',')} (expected server,api,mcp)`);
            for (const b of bodies) assert(b.version === version, `a face answered without the version: ${JSON.stringify(b)}`);
            return true;
        } finally {
            await s.stop();
            await a.stop();
            await mcp.stop();
        }
    });

    console.log('\n--- RESULTS ---\n');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
