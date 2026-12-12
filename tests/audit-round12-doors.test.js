#!/usr/bin/env node
/**
 * Audit Round 12 — the network-facing doors.
 *
 * Every finding pin here FAILS against the pre-fix code and PASSES after it
 * (verified by `git checkout -- lib/server.js lib/vant.js lib/api.js`).
 *
 * D1 (HIGH): the REST door answered `Access-Control-Allow-Origin: *` on every
 * response, INCLUDING `POST /call`, which runs any of the 356 MCP tools. The
 * module has shipped a strict CORS engine since pass 251 (wildcard only
 * without credentials, else an exact-origin match, else no header — all three
 * postures pinned in tests/server.test.js) and `_handleRequest` never
 * consulted it: it hardcoded the wildcard. Measured pre-fix: a request with
 * `Origin: https://evil.example` got `ACAO: *` and a 200 from a real tool
 * call, so any page the operator visited could drive the local pod
 * (`authRequired` defaults false) and read the answers. The rule is now the
 * webhook intake's (R4-7): an origin is echoed only when it is configured
 * (`VANT_SERVER_CORS_ORIGINS` / `server.corsOrigins`), and the empty default
 * sets no ACAO at all.
 *
 * D2/D3 (medium): `lib/vant.executeTool` dispatched built-ins with
 * `if (tools[toolName])`, a plain-object truthiness test, so every
 * Object.prototype member was a "tool": `{tool:'constructor'}` answered 200
 * `{}` and `{tool:'toString'}` answered 200 `"[object Object]"` — an unknown
 * tool reporting SUCCESS. The lookup is own-property only now, and an unknown
 * tool is a typed NOT_FOUND (404).
 *
 * D4 (medium): the same function replaced every tool refusal with the
 * not-found answer (`if (result && !result.error) return result` + a bare
 * catch). Measured: `mcp.execute('brain_write', {key,content})` answered
 * `MCP_INPUT_INVALID / missing required param: name`, and the door told the
 * caller `Unknown tool: brain_write`. A refusal now keeps its own code.
 *
 * D5 (medium): with the swallow gone, the chain's refusals reached the catch
 * block and answered 500 — a capability denial read as a broken server. The
 * guard-honesty law in this file already maps each guard family; permissions
 * are 403 now (`CAPABILITY_NOT_ALLOWED` measured).
 *
 * D6 (low): `lib/api.execute` parsed the Authorization header with
 * `.replace('Bearer ', '')`, which strips the scheme anywhere and passes a
 * scheme-less value through whole — the shape rls.middleware closed in R5-4.
 * Measured pre-fix: `Authorization: <key>` (no scheme) authenticated. Only an
 * exact `Bearer <token>` is a credential now.
 *
 * Run: node tests/audit-round12-doors.test.js
 */

const path = require('path');
const http = require('http');
const cp = require('child_process');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };
const _asyncTests = [];

function _verdict(r) {
    if (r === true || (r && r.success)) return { ok: true };
    return { ok: false, why: (r && r.error) || (r && r.why) || 'assertion failed' };
}
function asyncTest(name, fn) { _asyncTests.push({ name, fn }); }
async function _runAsync() {
    for (const { name, fn } of _asyncTests) {
        let v;
        try { v = _verdict(await fn()); } catch (e) { v = { ok: false, why: e.message }; }
        if (v.ok) { results.passed++; console.log(`  \u2713 ${name}`); }
        else { results.failed++; console.log(`  \u2717 ${name}: ${v.why}`); }
    }
}

// ---- live-door plumbing (ephemeral port, always stopped) ------------------
function hit(port, method, p, body, headers = {}) {
    return new Promise((resolve) => {
        const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
            let d = '';
            res.on('data', (c) => { d += c; });
            res.on('end', () => resolve({
                status: res.statusCode,
                acao: res.headers['access-control-allow-origin'] || null,
                vary: res.headers.vary || null,
                body: d,
                json: (() => { try { return JSON.parse(d); } catch (e) { return null; } })(),
            }));
        });
        req.on('error', (e) => resolve({ status: 'ERR', error: e.message }));
        if (body) req.write(body);
        req.end();
    });
}

async function withDoor(options, fn) {
    const serverMod = require(path.join(ROOT, 'lib/server'));
    const server = serverMod.create(Object.assign({
        port: 0, host: '127.0.0.1', allowInsecure: true, authRequired: false, face: 'r12-probe',
    }, options));
    await server.listen();
    try {
        return await fn(server._server.address().port, server);
    } finally {
        await server.stop();
    }
}

// ---- D1: cross-origin access is an allowlist -----------------------------
asyncTest('D1a a foreign Origin gets NO Access-Control-Allow-Origin', () => withDoor({}, async (port) => {
    const r = await hit(port, 'GET', '/health', null, { Origin: 'https://evil.example' });
    return r.acao === null ? true : { error: `the door echoed a cross-origin grant to a foreign page: ACAO=${r.acao}` };
}));

asyncTest('D1b a foreign Origin cannot drive POST /call through a browser', () => withDoor({}, async (port) => {
    const preflight = await hit(port, 'OPTIONS', '/call', null, {
        Origin: 'https://evil.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
    });
    if (preflight.acao !== null) return { error: `preflight granted a foreign origin: ACAO=${preflight.acao}` };
    const r = await hit(port, 'POST', '/call', JSON.stringify({ tool: 'brain_list' }), {
        Origin: 'https://evil.example', 'Content-Type': 'application/json',
    });
    // The tool still runs server-to-server (curl, a local script), but a
    // browser cannot read the answer, so the cross-origin drive is closed.
    return r.acao === null ? true : { error: `a foreign origin read POST /call: ACAO=${r.acao}` };
}));

asyncTest('D1c an explicitly allowed origin is echoed, with Vary: Origin', () => withDoor({ corsOrigins: ['https://dash.example.com'] }, async (port) => {
    const ok = await hit(port, 'GET', '/health', null, { Origin: 'https://dash.example.com' });
    if (ok.acao !== 'https://dash.example.com') return { error: `the allowed origin was not echoed: ACAO=${ok.acao}` };
    if (!/origin/i.test(String(ok.vary || ''))) return { error: `no Vary: Origin on a half-open door (got ${ok.vary})` };
    const other = await hit(port, 'GET', '/health', null, { Origin: 'https://evil.example' });
    return other.acao === null ? true : { error: `the allowlist echoed a non-member: ACAO=${other.acao}` };
}));

// ---- D2/D3: prototype keys are not tools, unknown tools are 404 ----------
asyncTest('D2 an Object.prototype key is not a tool (constructor/toString/hasOwnProperty)', () => withDoor({}, async (port) => {
    for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
        const r = await hit(port, 'POST', '/call', JSON.stringify({ tool: name }), { 'Content-Type': 'application/json' });
        if (r.status >= 200 && r.status < 300) {
            return { error: `POST /call {tool:'${name}'} answered ${r.status} ${String(r.body).slice(0, 80)} — an unknown tool reported success` };
        }
    }
    return true;
}));

asyncTest('D3 an unknown tool is a typed 404, not a 200 refusal body', () => withDoor({}, async (port) => {
    const r = await hit(port, 'POST', '/call', JSON.stringify({ tool: 'nope_not_a_tool' }), { 'Content-Type': 'application/json' });
    if (r.status !== 404) return { error: `unknown tool answered ${r.status} (want 404)` };
    if (!r.json || r.json.code !== 'NOT_FOUND') return { error: `the refusal carries no NOT_FOUND code: ${String(r.body).slice(0, 120)}` };
    return true;
}));

// ---- D4: a refusal keeps its own code -----------------------------------
asyncTest('D4 a tool that refuses its params keeps ITS code (not "Unknown tool")', () => withDoor({}, async (port) => {
    const r = await hit(port, 'POST', '/call', JSON.stringify({ tool: 'brain_write', args: { key: 'x', content: 'y' } }), { 'Content-Type': 'application/json' });
    const text = String(r.body || '');
    if (/Unknown tool/i.test(text)) {
        return { error: `a parameter refusal was erased into a not-found answer: ${text.slice(0, 140)}` };
    }
    // (Round 86) The payload gate (#633) answers BEFORE the declared-schema
    // validator, so this caller gets E_TOOL_ARGUMENT_UNKNOWN (the undeclared
    // `key`) rather than MCP_INPUT_INVALID (the missing `name`). Both are the
    // tool's own typed refusal; the order is deliberate - the payload gate must
    // run first so an oversize or over-deep document is never walked as schema
    // input. What this pin exists to catch is the not-found answer above, and a
    // code-less body, not which of the two typed codes arrives.
    if (!/(MCP_INPUT_INVALID|E_TOOL_ARGUMENT_UNKNOWN|E_TOOL_PAYLOAD_[A-Z_]+)/.test(text)) {
        return { error: `the refusal lost its typed code: ${text.slice(0, 200)}` };
    }
    return true;
}));

// ---- D5: a capability refusal is 403, never 200 or 500 ------------------
asyncTest('D5 a sandbox capability denial answers 403 (a child keeps the posture isolated)', () => {
    const script = `
        const path = require('path');
        const ROOT = ${JSON.stringify(ROOT)};
        const http = require('http');
        const { defaultSandbox } = require(path.join(ROOT, 'lib/sandbox'));
        defaultSandbox.setCapabilities({ canWrite: false, canRead: true });
        const serverMod = require(path.join(ROOT, 'lib/server'));
        (async () => {
            const s = serverMod.create({ port: 0, host: '127.0.0.1', allowInsecure: true, authRequired: false, face: 'r12-d5' });
            await s.listen();
            const port = s._server.address().port;
            const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/call', headers: { 'Content-Type': 'application/json' } }, (res) => {
                let d = ''; res.on('data', (c) => { d += c; });
                res.on('end', async () => { await s.stop(); process.stdout.write('R12<<' + res.statusCode + '|' + d.slice(0, 200) + '>>'); });
            });
            req.on('error', async (e) => { await s.stop(); process.stdout.write('R12<<ERR|' + e.message + '>>'); });
            req.write(JSON.stringify({ tool: 'brain_write', args: { name: 'r12', content: 'x' } }));
            req.end();
        })().catch((e) => process.stdout.write('R12<<ERR|' + e.message + '>>'));
    `;
    const out = cp.spawnSync(process.execPath, ['-e', script], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    const m = /R12<<([^|]*)\|([\s\S]*)>>/.exec(String(out.stdout || ''));
    if (!m) return { error: `the probe answered nothing (stderr: ${String(out.stderr || '').slice(-200)})` };
    if (m[1] !== '403') return { error: `a capability denial answered ${m[1]}: ${m[2].slice(0, 160)}` };
    if (!/CAPABILITY_NOT_ALLOWED/.test(m[2])) return { error: `the 403 lost the refusal code: ${m[2].slice(0, 160)}` };
    return true;
});

// ---- D6: only an exact Bearer credential authenticates -------------------
asyncTest('D6 a scheme-less Authorization is not a Bearer token', async () => {
    const apiMod = require(path.join(ROOT, 'lib/api'));
    // A FRESH instance: the module-level `requireAuth()` wrapper authenticates
    // its own caller (bootstrap has no key yet), which is not the path under
    // test here — api.execute's header parse is.
    const api = apiMod.create({ requireAuth: true });
    const KEY = 'r12-credential';
    const prev = process.env.VANT_AUTH_KEY;
    process.env.VANT_AUTH_KEY = KEY;
    try {
        const noop = async () => 'ok';
        const raw = await api.execute('read', noop, { headers: { authorization: KEY } })
            .then((r) => ({ allowed: true, r })).catch((e) => ({ allowed: false, code: e && e.code }));
        if (raw.allowed) return { error: 'a scheme-less Authorization header authenticated as a Bearer credential' };
        const bearer = await api.execute('read', noop, { headers: { authorization: 'Bearer ' + KEY, 'x-api-key': KEY } })
            .then(() => true).catch((e) => ({ error: `a valid x-api-key was refused: ${e && e.message}` }));
        if (bearer !== true) return bearer;
        const goodBearer = await api.execute('read', noop, { headers: { authorization: 'Bearer ' + KEY } })
            .then(() => true).catch((e) => ({ error: `an exact Bearer token was refused: ${e && e.message}` }));
        return goodBearer;
    } finally {
        if (prev === undefined) delete process.env.VANT_AUTH_KEY; else process.env.VANT_AUTH_KEY = prev;
    }
});

(async () => {
    await _runAsync();
    console.log('');
    console.log(`=== audit-round12-doors: ${results.passed} passed, ${results.failed} failed ===`);
    process.exit(results.failed === 0 ? 0 : 1);
})();
