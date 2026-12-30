#!/usr/bin/env node
/**
 * Audit round 38 pins — the REST door's fault body and its budget scope.
 *
 *   R38-S1  a genuine 500 no longer echoes e.message (an errno + absolute path
 *           such as 'ENOENT /workspace/…') to the client: it answers a generic
 *           body + requestId, and the detail stays on the server:error event
 *           (with the stack).
 *   R38-S2  the escrow budget covers a POST through a registered Router route,
 *           not just /call: an exhausted budget refuses it 429 + Retry-After.
 *   R38-S3  CONTROL: the same router POST under a normal budget succeeds.
 *   R38-S4  CONTROL: 4xx bodies keep their precise messages (400 bent body,
 *           404 unknown tool, 404 unknown path).
 *   R38-S5  a GET is not budget-charged (only mutating verbs spend): a GET on
 *           a POST-only route answers 405 + Allow (not a spend), and an
 *           unknown POST path stays a 404 rather than a spend.
 */

'use strict';

const assert = require('assert');

const { Server } = require('../lib/server');
const { Escrow } = require('../lib/escrow');
const event = require('../lib/event');

let passed = 0, failed = 0;
const failures = [];
const TIMEOUT = 6000;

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

function post(base, p, body) {
    return fetch(base + p, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body || {}),
        signal: AbortSignal.timeout(TIMEOUT)
    });
}

(async () => {
    const started = [];
    async function start(opts) {
        const s = new Server(Object.assign({ port: 0, host: '127.0.0.1' }, opts || {}));
        s.route('/charge', async (req, res) => { res.json({ charged: true }); }, 'post');
        s.route('/boom', async () => {
            const err = new Error('ENOENT /workspace/secret/path/config.json');
            err.code = 'EIO';
            throw err;
        }, 'post');
        await s.listen(0, '127.0.0.1');
        started.push(s);
        return { s, base: 'http://127.0.0.1:' + s._server.address().port };
    }

    async function stopAll() {
        for (const s of started) {
            try { await s.stop(); } catch (e) { /* already down */ }
        }
    }

    try {
        const normal = await start({});
        const tight = await start({});
        // The server's own Escrow is built from maxRequestCost (a per-op cost
        // cap), not the spend budget, so exhaust the budget on the instance the
        // door actually consults: defaultBudget 0 is the explicit "nothing to
        // spend" value (see lib/escrow.js).
        tight.s._escrow = new Escrow({ defaultBudget: 0 });
        assert.strictEqual(tight.s._escrow.canSpend('request', 10).allowed, false,
            'fixture: the tight server still has budget');

        await check('R38-S1 a genuine 500 keeps its detail off the wire', async () => {
            const captured = [];
            const cap = (d) => captured.push(d);
            event.on('server:error', cap);
            try {
                const r = await post(normal.base, '/boom');
                const text = await r.text();
                assert.strictEqual(r.status, 500, 'expected 500, got ' + r.status + ': ' + text);
                assert.ok(!text.includes('ENOENT'), 'the 500 body echoed the errno: ' + text);
                assert.ok(!text.includes('/workspace'), 'the 500 body echoed an absolute path: ' + text);
                const body = JSON.parse(text);
                assert.strictEqual(body.error, 'Internal error',
                    'the 500 body is not generic: ' + JSON.stringify(body));
                assert.ok(typeof body.requestId === 'string' && body.requestId.length > 0,
                    'the 500 body names no request id: ' + JSON.stringify(body));
                assert.strictEqual(body.code, undefined,
                    'the 500 body leaked a code: ' + JSON.stringify(body));
                const fault = captured.find((e) => e && e.fault === true && e.status === 500);
                assert.ok(fault, 'no fault server:error event was emitted: ' + JSON.stringify(captured));
                assert.ok(String(fault.error).includes('ENOENT'),
                    'the server-side event lost the detail: ' + JSON.stringify(fault));
                assert.ok(typeof fault.stack === 'string' && fault.stack.length > 0,
                    'the fault event carries no stack: ' + JSON.stringify(fault));
            } finally {
                event.off('server:error', cap);
            }
        });

        await check('R38-S2 an exhausted budget refuses a ROUTER POST (429 + Retry-After)', async () => {
            const r = await post(tight.base, '/charge');
            const text = await r.text();
            assert.strictEqual(r.status, 429,
                'a router POST bypassed the budget: ' + r.status + ' ' + text);
            assert.ok(r.headers.get('retry-after'), '429 carries no Retry-After');
            const body = JSON.parse(text);
            assert.ok(/budget/i.test(String(body.error)), 'the refusal is not the budget: ' + text);
        });

        await check('R38-S3 CONTROL: the same router POST succeeds under a normal budget', async () => {
            const r = await post(normal.base, '/charge');
            const body = await r.json();
            assert.strictEqual(r.status, 200, 'the control POST was refused: ' + JSON.stringify(body));
            assert.deepStrictEqual(body, { charged: true });
        });

        await check('R38-S4 CONTROL: 4xx bodies keep their precise messages', async () => {
            const bent = await post(normal.base, '/call', '{not json');
            const bentBody = await bent.json();
            assert.strictEqual(bent.status, 400, 'a bent body is not 400: ' + JSON.stringify(bentBody));
            assert.notStrictEqual(bentBody.error, 'Internal error',
                'a 400 body was genericised');
            assert.ok(typeof bentBody.error === 'string' && bentBody.error.length > 0);

            const unknownTool = await post(normal.base, '/call', { tool: 'definitely_not_a_tool_r38' });
            const toolBody = await unknownTool.json();
            assert.strictEqual(unknownTool.status, 404,
                'an unknown tool is not 404: ' + unknownTool.status + ' ' + JSON.stringify(toolBody));
            assert.ok(/definitely_not_a_tool_r38|not found|unknown/i.test(String(toolBody.error)),
                'the unknown-tool message went missing: ' + JSON.stringify(toolBody));

            const missing = await fetch(normal.base + '/nope', { signal: AbortSignal.timeout(TIMEOUT) });
            const missingBody = await missing.json();
            assert.strictEqual(missing.status, 404);
            assert.strictEqual(missingBody.error, 'Not Found',
                'the unknown-path body changed: ' + JSON.stringify(missingBody));
        });

        await check('R38-S5 only mutating dispatches spend: GET and unknown POST paths do not', async () => {
            const get = await fetch(tight.base + '/charge', { signal: AbortSignal.timeout(TIMEOUT) });
            assert.strictEqual(get.status, 405,
                'a wrong-method GET on a POST route should answer 405, not a spend: ' + get.status);
            assert.strictEqual(get.headers.get('allow'), 'POST',
                'a 405 GET carries no Allow: POST: ' + get.headers.get('allow'));
            const getBody = await get.json();
            assert.strictEqual(getBody.code, 'E_METHOD_NOT_ALLOWED',
                'a 405 GET body lost its code: ' + JSON.stringify(getBody));
            assert.strictEqual(get.headers.get('retry-after'), null,
                'a wrong-method GET was budget-charged (Retry-After present)');
            const unknown = await post(tight.base, '/not-a-route');
            assert.strictEqual(unknown.status, 404,
                'an unknown POST path was charged instead of 404: ' + unknown.status);
        });
    } finally {
        await stopAll();
    }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
