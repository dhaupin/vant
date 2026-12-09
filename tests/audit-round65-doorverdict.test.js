#!/usr/bin/env node
/**
 * tests/audit-round65-doorverdict.test.js
 *
 * Round 65 - the REST door re-answered a handler that had already answered.
 *
 * `lib/server.js` handed a route handler a `Server.Response` wrapper whose
 * `.send()`/`.json()` write the REAL response, then, after the handler
 * returned ANY value, wrote the door's own 200 on top:
 *
 *   res.writeHead(200, ...)            // ERR_HTTP_HEADERS_SENT
 *   ... catch (e) { httpStatusFor(e) } // -> 500 "Internal error"
 *
 * Measured before the fix: a handler that answered `res.writeHead(400);
 * res.end(...)` and returned a value reached the client as **500 Internal
 * error** (its refusal replaced by a fault), the same for a 204, and a
 * handler written in raw-http style threw `res.writeHead is not a function`
 * because the wrapper carried no raw-write surface. The POST no-store
 * setHeader ran before the guard, so the rejection moved rather than went.
 *
 * Two more shapes in the same family:
 *   - `/call` chose the sandbox capability class from `request.read`, a
 *     CALLER-SUPPLIED flag (`read: "false"` is truthy), so a write could be
 *     graded as a read on any router that takes /call. The class now comes
 *     from lib/mcp.js's write classifier; an unknown name is a write.
 *   - a handler that answers and returns nothing is the documented success
 *     path and must not change (CONTROL).
 *
 * Discriminating: T1, T2, T3 and T5 fail on the pre-fix tree.
 * Controls: T4 (the documented `.status().json()` shape, already correct)
 * and T6 (a plain returned value is still a 200 JSON answer).
 *
 * Run: node tests/audit-round65-doorverdict.test.js
 */

const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
// The door reads a brain on some paths; give the suite a throwaway one.
if (!process.env.VANT_BRAIN) require('./scratch-brain').scratchBrain('r65-doorverdict');

const results = { passed: 0, failed: 0 };
function pass(name) { results.passed++; console.log(`  \u2713 ${name}`); }
function fail(name, why) { results.failed++; console.log(`  \u2717 ${name}: ${why}`); }
async function check(name, fn) {
    try {
        const r = await fn();
        if (r === true || (r && r.success)) pass(name);
        else fail(name, (r && r.error) || 'assertion failed');
    } catch (e) { fail(name, e.message); }
}
const ok = () => ({ success: true });
const bad = (m) => ({ success: false, error: m });

const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
const { Server } = require(path.join(ROOT, 'lib', 'server'));

function post(port, p, body) {
    return new Promise((resolve) => {
        const r = http.request({
            port, method: 'POST', path: p,
            headers: { 'content-type': 'application/json' }
        }, (res) => {
            let d = '';
            res.on('data', (c) => { d += c; });
            res.on('end', () => resolve({ status: res.statusCode, body: d }));
        });
        r.on('error', (e) => resolve({ error: e.message }));
        r.end(JSON.stringify(body || {}));
    });
}

(async () => {
    console.log('\n\ud83d\udeaa THE DOOR ANSWERS ONCE\n');

    // Unhandled rejections are the measured symptom of a double answer; any
    // that escape during this suite are a failure of T1/T2/T3 by another name.
    const rejections = [];
    process.on('unhandledRejection', (e) => rejections.push(String((e && e.code) || (e && e.message) || e)));

    sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canSpawn: true });

    const s = new Server({ port: 0, face: 'server' });
    let ran = { refuse: 0, noContent: 0, raw: 0, json: 0, plain: 0 };
    s.route('/r65-refuse', async (req, res) => {
        ran.refuse++;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'refused by handler' }));
        return { ok: false }; // a handler that answers AND returns
    }, 'POST');
    s.route('/r65-204', async (req, res) => {
        ran.noContent++;
        res.writeHead(204);
        res.end();
        return { ok: true };
    }, 'POST');
    s.route('/r65-json', async (req, res) => {
        ran.json++;
        res.status(403).json({ error: 'nope' });
        return { ok: false };
    }, 'POST');
    s.route('/r65-plain', async () => { ran.plain++; return { ok: true }; }, 'POST');
    await s.listen();
    const port = s.address().port;

    try {
        await check('T1 a handler that answers 400 and returns keeps its 400 (not a 500 fault)', async () => {
            const r = await post(port, '/r65-refuse', {});
            if (r.status !== 400) return bad(`status ${r.status}: ${String(r.body).slice(0, 160)}`);
            if (!/refused by handler/.test(r.body || '')) return bad('the handler body was replaced: ' + String(r.body).slice(0, 160));
            return ok();
        });

        await check('T2 a handler that answers 204 and returns keeps its 204', async () => {
            const r = await post(port, '/r65-204', {});
            if (r.status !== 204) return bad(`status ${r.status}: ${String(r.body).slice(0, 160)}`);
            if (r.body) return bad('204 carried a body: ' + String(r.body).slice(0, 160));
            return ok();
        });

        await check('T3 a raw-http handler (res.writeHead/res.end) is callable', async () => {
            const r = await post(port, '/r65-refuse', {});
            if (ran.refuse < 1) return bad('handler never ran');
            if (/Internal error/.test(r.body || '')) return bad('raw write surfaced as a server fault');
            return ok();
        });

        await check('T4 CONTROL: .status(403).json() is still the handler\'s status', async () => {
            const r = await post(port, '/r65-json', {});
            if (r.status !== 403) return bad(`status ${r.status}: ${String(r.body).slice(0, 160)}`);
            return ok();
        });

        await check('T6 CONTROL: a plain returned value is still a 200 JSON answer', async () => {
            const r = await post(port, '/r65-plain', {});
            if (r.status !== 200) return bad(`status ${r.status}`);
            let j = null;
            try { j = JSON.parse(r.body); } catch (_e) { /* reported below */ }
            if (!j || j.ok !== true) return bad('body is not the handler value: ' + String(r.body).slice(0, 160));
            return ok();
        });

        await check('T7 no request in this suite left an unhandled rejection', () => {
            if (rejections.length) return bad('unhandled: ' + rejections.slice(0, 3).join(' | '));
            return ok();
        });
    } finally {
        await s.stop();
    }

    // --- the caller does not choose the capability class -------------------
    sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: false, canSpawn: false });
    const foreign = new Server({ port: 0, face: 'server' });
    let foreignRuns = 0;
    foreign.use({ match() { return null; }, handle() { foreignRuns++; return { ran: true }; } });
    await foreign.listen();
    const fport = foreign.address().port;
    try {
        await check('T5 a caller\'s read:true cannot grade a write as a read on /call', async () => {
            const r = await post(fport, '/call', { tool: 'r65_write_tool', read: true, args: {} });
            if (foreignRuns !== 0) return bad('the write handler ran under a read:true flag');
            if (r.status !== 403) return bad(`status ${r.status}: ${String(r.body).slice(0, 160)}`);
            if (!/SANDBOX|capability_not_allowed/i.test(r.body || '')) return bad('refusal is not the sandbox\'s: ' + String(r.body).slice(0, 160));
            return ok();
        });
    } finally {
        await foreign.stop();
    }

    console.log(`\n${results.passed} passed, ${results.failed} failed`);
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    console.error('SUITE CRASH:', e && e.stack);
    process.exit(1);
});
