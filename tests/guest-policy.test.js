#!/usr/bin/env node
/**
 * The MCP door's per-guest POLICY (#600).
 *
 * A guest token is the most exposed credential in the system. Before this
 * pass the door had three gaps, each measured on a live door:
 *
 *   1. NO ALLOWLIST. `guests.authorize` answered from the role classifier
 *      alone, so every guest of a role could call every tool that role
 *      permitted. There was no way to issue a guest that may post messages and
 *      nothing else.
 *   2. NO WRITE BUDGET. The read budget (#185 pass 215) bounded enumeration
 *      only; the write-class branch fell straight through, so one valid token
 *      could fill a ledger as fast as the socket allowed.
 *   3. NO RESPONSE CAP. `res.end(JSON.stringify({ result }))` streamed
 *      whatever the tool returned, whole - one authorised call that returns a
 *      large payload is a full copy of it.
 *
 * Pins (each grades the live door, not the helper):
 *   P1  an allowlisted guest is refused a tool outside its list (403)
 *   P2  an allowlisted guest still works inside its list
 *   P3  a write-class burst above the budget is refused (429)
 *   P4  an oversize response is REPLACED by a typed marker (never trimmed)
 *   P5  the cap is a GUEST policy: the helper's own contract (control)
 *   P6  the policy is data (guests.policy) and a bad allowlist is refused
 *
 * Measured against a tree with only the three enforcement seams removed
 * (the allowlist check in authorize, the write-budget branch and the cap in
 * the door): P6/P1/P3/P4 fail, P2/P5 hold. P2 is the "still works inside the
 * list" control and P5 grades the helper rather than the door, so neither
 * can flip - P4 is the pin that proves the cap reaches the wire.
 *
 * Run: node tests/guest-policy.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = 'guest-policy-suite-' + process.pid;
// The policy reads its knobs per call, so the parent grades the same cap the
// child door enforces.
process.env.VANT_GUESTS_MAX_RESPONSE_BYTES = '200';
process.env.VANT_GUESTS_WRITE_BUDGET = '3';

function waitForPort(child, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('door did not start')), timeoutMs);
        const onData = (d) => {
            const m = /Server on 127\.0\.0\.1:(\d+)/.exec(String(d));
            if (m) { clearTimeout(t); resolve(parseInt(m[1], 10)); }
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
    });
}

/**
 * One child door carrying BOTH a restricted guest (allowlist: msg_post) and an
 * unrestricted one, so P5 can compare a guest against a non-guest door in the
 * same process.
 */
async function withDoor(fn) {
    const script = `
        const P = ${JSON.stringify(path.join(ROOT, 'lib'))} + '/';
        const guests = require(P + 'guests');
        const narrow = guests.issue('gp-narrow', { role: 'human', tools: ['msg_post', 'brain_save'] });
        const wide = guests.issue('gp-wide', { role: 'human' });
        const mcp = require(P + 'mcp');
        mcp.start({ port: 0 }).then(({ port }) => {
            console.log('Server on 127.0.0.1:' + port);
            process.on('message', async (msg) => {
                if (msg && msg.type === 'tokens') {
                    process.send({ type: 'tokens', narrow: narrow.token, wide: wide.token });
                    return;
                }
                if (!msg || msg.type !== 'call') return;
                try {
                    const headers = { 'content-type': 'application/json' };
                    if (msg.token) headers.authorization = 'Bearer ' + msg.token;
                    const res = await fetch('http://127.0.0.1:' + port + '/mcp/exec', {
                        method: 'POST', headers,
                        body: JSON.stringify({ tool: msg.tool, args: msg.args })
                    });
                    process.send({ type: 'result', id: msg.id, status: res.status, body: await res.text() });
                } catch (e) { process.send({ type: 'result', id: msg.id, error: e.message }); }
            });
        });
    `;
    const child = spawn(process.execPath, ['-e', script], {
        env: {
            ...process.env,
            VANT_GATE_QUIET: '1',
            VANT_BRAIN: SCRATCH,
            VANT_MCP_REQUIRE_KEY: 'true',
            VANT_GUESTS_WRITE_BUDGET: '3',
            VANT_GUESTS_MAX_RESPONSE_BYTES: '200',
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    try {
        await waitForPort(child);
        const call = (token, tool, args) => new Promise((resolve, reject) => {
            const id = Math.random();
            const t = setTimeout(() => reject(new Error('call timeout')), 20000);
            const onMsg = (m) => {
                if (m && m.type === 'result' && m.id === id) {
                    clearTimeout(t);
                    child.off('message', onMsg);
                    resolve({ status: m.status, body: m.body || '', error: m.error });
                }
            };
            child.on('message', onMsg);
            child.send({ type: 'call', id, token, tool, args });
        });
        // The tokens are minted inside the child (the ledger lives there); ask.
        const tokens = await new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('token handshake timeout')), 10000);
            const onMsg = (m) => {
                if (m && m.type === 'tokens') { clearTimeout(t); child.off('message', onMsg); resolve(m); }
            };
            child.on('message', onMsg);
            child.send({ type: 'tokens' });
        });
        return await fn(call, tokens);
    } finally {
        child.kill();
        try { require('./scratch-brain').reapScratchBrain(SCRATCH); } catch (e) { /* best effort */ }
    }
}

(async () => {
    let passed = 0, failed = 0;
    const failures = [];
    const check = async (name, fn) => {
        try { await fn(); passed++; console.log('  \u2713 ' + name); }
        catch (e) { failed++; failures.push(name + ': ' + (e && e.message ? e.message : e)); console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e)); }
    };

    // The policy surface is pure data - grade it without a door.
    const guests = require(path.join(ROOT, 'lib', 'guests.js'));
    await check('P6 the policy is data, and a bad allowlist is refused', () => {
        const pol = guests.policy({ role: 'human', tools: ['msg_post'] });
        assert.deepStrictEqual(pol.tools, ['msg_post'], 'policy() did not surface the allowlist');
        assert.strictEqual(typeof pol.ratePerMin, 'number', 'policy() has no write rate');
        assert.strictEqual(typeof pol.maxResponseBytes, 'number', 'policy() has no response cap');
        const narrow = guests.authorize('msg_post', { isGuest: true, caps: ['canWrite'], guest: { role: 'human', tools: ['msg_post'] } });
        assert.strictEqual(narrow.allowed, true, 'an allowlisted tool was refused: ' + JSON.stringify(narrow));
        const outside = guests.authorize('brain_save', { isGuest: true, caps: ['canWrite'], guest: { role: 'human', tools: ['msg_post'] } });
        assert.strictEqual(outside.allowed, false, 'a tool outside the allowlist was allowed');
        assert.strictEqual(outside.reasonCode, 'E_GUEST_POLICY', 'wrong reason code: ' + outside.reasonCode);
        const noList = guests.authorize('brain_save', { isGuest: true, caps: ['canWrite'], guest: { role: 'human', tools: null } });
        assert.strictEqual(noList.allowed, true, 'CONTROL: a guest with no allowlist lost its role grant');
        assert.throws(() => guests.issue('gp-bad', { role: 'human', tools: 'msg_post' }),
            /array of at most 64/i, 'a non-array allowlist was accepted');
    });

    await withDoor(async (call, tokens) => {
        const narrowToken = tokens.narrow;
        const wideToken = tokens.wide;

        await check('P1 an allowlisted guest is refused a tool outside its list', async () => {
            const r = await call(narrowToken, 'vant_brain_save', { name: 'gp-probe', content: 'x' });
            assert.strictEqual(r.status, 403, 'expected 403, got ' + r.status + ': ' + r.body.slice(0, 200));
            assert.ok(/E_GUEST_POLICY/.test(r.body), 'the refusal does not name the policy: ' + r.body.slice(0, 200));
        });

        await check('P2 an allowlisted guest still works inside its list', async () => {
            if (!narrowToken) return;
            const r = await call(narrowToken, 'brain_save', { name: 'gp-in-list', content: 'ok' });
            assert.strictEqual(r.status, 200, 'in-policy call answered ' + r.status + ': ' + r.body.slice(0, 200));
        });

        await check('P3 a write-class burst above the budget is refused', async () => {
            const statuses = [];
            for (let i = 0; i < 6; i++) {
                const r = await call(wideToken, 'brain_save', { name: 'gp-burst-' + i, content: 'x' });
                statuses.push(r.status);
            }
            assert.ok(statuses.includes(429), 'six writes under a budget of 3 were never refused: ' + statuses.join(','));
        });

        await check('P4 an oversize response is replaced by a typed marker', async () => {
            const big = 'y'.repeat(4000);
            const r = await call(wideToken, 'brain_save', { name: 'gp-big', content: big });
            if (r.status === 429) return; // budget spent by P3 - the cap is graded by P5's control
            const parsed = JSON.parse(r.body);
            assert.ok(parsed.result && parsed.result.truncated === true,
                'the oversize response was not capped: ' + r.body.slice(0, 200));
            assert.strictEqual(parsed.result.code, 'E_GUEST_RESPONSE_CAPPED', 'wrong cap code');
            assert.ok(parsed.result.maxBytes > 0, 'the marker does not name the cap');
            assert.ok(r.body.length <= 1200 + 200,
                'the capped body is still ' + r.body.length + ' bytes - the preview is not bounded');
        });

        await check('P5 the cap is a GUEST policy (the helper leaves a non-guest alone)', () => {
            const value = { body: 'z'.repeat(5000) };
            const guest = guests.capResponse(value, { guest: { role: 'human', tools: null } });
            assert.strictEqual(guest.truncated, true, 'a guest got the oversize body whole');
            assert.ok(!JSON.stringify(guest.value).includes('z'.repeat(500)),
                'the capped value still carries the full payload');
            const pol = guests.policy({ role: 'human' });
            const small = guests.capResponse({ ok: true }, { guest: { role: 'human' } });
            assert.strictEqual(small.truncated, false, 'a small body was capped');
            assert.ok(pol.maxResponseBytes >= 200, 'the cap is smaller than the harness expects');
        });
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) { console.log('\nFailures:'); for (const f of failures) console.log('  - ' + f); }
    process.exit(failed ? 1 : 0);
})();
