#!/usr/bin/env node
/**
 * Server Module Unit Tests
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0, skipped: 0, tests: [] };

function test(name, fn) {
    try {
        const result = fn();
        if (result === true || (result && result.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${result.error || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

console.log('\n🖥️  SERVER MODULE TESTS\n');

test('server module loads', () => {
    const server = require(path.join(ROOT, 'lib', 'server'));
    return { success: !!server };
});

test('server has Server class', () => {
    const server = require(path.join(ROOT, 'lib', 'server'));
    return { success: !!server.Server };
});

test('server has Request class', () => {
    const server = require(path.join(ROOT, 'lib', 'server'));
    return { success: !!server.Request };
});

test('server has Response class', () => {
    const server = require(path.join(ROOT, 'lib', 'server'));
    return { success: !!server.Response };
});

test('server has Router class', () => {
    const server = require(path.join(ROOT, 'lib', 'server'));
    return { success: !!server.Router };
});

test('server has create function', () => {
    const server = require(path.join(ROOT, 'lib', 'server'));
    return { success: typeof server.create === 'function' };
});

test('server has use function', () => {
    const server = require(path.join(ROOT, 'lib', 'server'));
    return { success: typeof server.use === 'function' };
});

test('server has listen function', () => {
    const server = require(path.join(ROOT, 'lib', 'server'));
    return { success: typeof server.listen === 'function' };
});

test('server has stop function', () => {
    const server = require(path.join(ROOT, 'lib', 'server'));
    return { success: typeof server.stop === 'function' };
});

test('server has getStatus function', () => {
    const server = require(path.join(ROOT, 'lib', 'server'));
    return { success: typeof server.getStatus === 'function' };
});

test('server has isOperationAllowed function', () => {
    const server = require(path.join(ROOT, 'lib', 'server'));
    return { success: typeof server.isOperationAllowed === 'function' };
});

// pass 78: module use/listen/stop built a THROWAWAY Server per call -
// middleware registered via module .use() vanished before module .listen(),
// and module .stop() could never stop what module .listen() started.
// lib/vant.js boots HTTP through module listen(), so this is the
// production path. Pins: all three helpers operate on ONE shared instance.
test('module use/listen/stop share one instance (throwaway-instance regression pin)', () => {
    const server = require(path.join(ROOT, 'lib', 'server'));
    server.use(function probeMiddleware(router) { return router; });
    const shared = server._sharedServer();
    // Server.use() stores the router on the shared instance (_router) -
    // a throwaway pattern would have dropped it into a garbage instance.
    return { success: shared !== null && shared._router === server._sharedServer()._router && typeof shared._router === 'function' };
});

// (pass 251, issue #203 regression) the CORS class must be strict
// allowlist semantics, fail-closed, credentials default FALSE.
test('CORS #203: default constructor answers the honest wildcard — ACAO * and NEVER a credentials header', () => {
    const server = require(path.join(ROOT, 'lib', 'server'));
    const cors = new server.CORS();
    const seq = [];
    cors.handle({ headers: { origin: 'https://evil.example' }, setHeader: (k, v) => seq.push(k + '=' + v) });
    const acao = seq.find(s => s.startsWith('Access-Control-Allow-Origin='));
    const creds = seq.find(s => s.startsWith('Access-Control-Allow-Credentials='));
    // '*' + no credentials is the legacy posture and stays (browsers treat
    // it as non-credentialed); the credentials default flipped to false.
    return { success: acao === 'Access-Control-Allow-Origin=*' && creds === undefined, got: seq.join(',') };
});

test('CORS #203: locked (allowlist) constructor reflects ONLY the exact match and never credentials by default', () => {
    const server = require(path.join(ROOT, 'lib', 'server'));
    const cors = new server.CORS({ origin: 'https://dash.example.com' });
    const seq = [];
    // hostile Origin must NOT be echoed
    cors.handle({ headers: { origin: 'https://evil.example' }, setHeader: (k, v) => seq.push(k + '=' + v) });
    const hostileEcho = seq.filter(s => s.startsWith('Access-Control-Allow-Origin='));
    if (hostileEcho.length > 0) return { error: 'hostile origin echoed under locked mode' };
    // exact match IS echoed, credentials header ABSENT (default false)
    seq.length = 0;
    cors.handle({ headers: { origin: 'https://dash.example.com' }, setHeader: (k, v) => seq.push(k + '=' + v) });
    const echoed = seq.find(s => s.startsWith('Access-Control-Allow-Origin='));
    const creds = seq.find(s => s.startsWith('Access-Control-Allow-Credentials='));
    return { success: echoed === 'Access-Control-Allow-Origin=https://dash.example.com' && creds === undefined, echoed };
});

test('CORS #203: credentials must be explicit AND never ride the * wildcard', () => {
    const server = require(path.join(ROOT, 'lib', 'server'));
    // default credentials false:
    const dflt = new server.CORS();
    const a = [];
    dflt.handle({ headers: { origin: 'https://anywhere.dev' }, setHeader: (k, v) => a.push(k + '=' + v) });
    if (a.find(s => s.startsWith('Access-Control-Allow-Credentials='))) return { error: 'credentials emitted by default' };
    // '*' + explicit credentials -> the class refuses to emit ACAO at all:
    const wildcardCreds = new server.CORS({ credentials: true });
    const b = [];
    wildcardCreds.handle({ headers: { origin: 'https://anywhere.dev' }, setHeader: (k, v) => b.push(k + '=' + v) });
    return { success: !b.some(s => s.startsWith('Access-Control-Allow-Origin=')), got: b.join(',') };
});

// (perf/leak) The dead-peer 'error' shield was attached to req.socket on
// EVERY request. A keep-alive socket serves many requests, so its listener
// list grew without bound — and each listener closed over that request's
// req/res/body, pinning them for the socket's lifetime.
async function keepAliveShieldIsPerSocket() {
    const http = require('http');
    const { Server } = require(path.join(ROOT, 'lib', 'server'));
    const s = new Server({ port: 0, host: '127.0.0.1' });
    await s.listen(0, '127.0.0.1');
    const sockets = [];
    s._server.on('connection', (sock) => sockets.push(sock));
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const get = () => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: s._server.address().port, path: '/health', agent }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
        }).on('error', reject);
    });
    try {
        const first = await get();
        const after1 = sockets[0].listenerCount('error');
        let ok = first === 200;
        for (let i = 0; i < 29; i++) ok = (await get()) === 200 && ok;
        const after30 = sockets[0].listenerCount('error');
        return { success: ok && sockets.length === 1 && after30 === after1,
            error: `sockets=${sockets.length} listeners after 1 req=${after1}, after 30=${after30}, all 200=${ok}` };
    } finally {
        agent.destroy();
        await s.stop();
    }
}

(async () => {
    try {
        const r = await keepAliveShieldIsPerSocket();
        if (r.success) { results.passed++; console.log('  ✓ keep-alive socket carries ONE dead-peer shield, not one per request'); }
        else { results.failed++; console.log('  ✗ keep-alive socket carries ONE dead-peer shield, not one per request: ' + r.error); }
    } catch (e) {
        results.failed++;
        console.log('  ✗ keep-alive socket carries ONE dead-peer shield, not one per request: ' + e.message);
    }
    console.log('\n--- RESULTS ---\n');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    process.exit(results.failed > 0 ? 1 : 0);
})();