#!/usr/bin/env node
/**
 * Pod relay parity pins (T1085).
 *
 * - relay.sync refuses a batch over 64 entries before any door call, accepts
 *   the 64-entry boundary and the empty-entries single-shape fallback, and
 *   refuses in-band door refusals (`isError`/`ok:false`/truncated) typed.
 * - The ride nonce table never evicts a live nonce: at 4096 live entries the
 *   oldest nonce still replays and a fresh nonce fails closed.
 * - The pod hop forwards 4xx/5xx answers raw, passes the 512 KiB answer cap
 *   and the 400-599 allowStatus set to network.fetch, accepts the exact
 *   512 KiB boundary, and answers a capped answer with the typed body-cap
 *   refusal.
 *
 * Run: node tests/relay-pod-parity.test.js
 */

'use strict';

const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const api = require(path.join(ROOT, 'lib', 'api'));
const relay = api.relay;
const config = require(path.join(ROOT, 'lib', 'config'));
const network = require(path.join(ROOT, 'lib', 'network'));

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + extra : '')); }
}

const CT = '00'.repeat(16) + ':' + '11'.repeat(12) + ':' + '22'.repeat(16) + ':aabb';

async function dispatchHop(origin, pathname) {
    const ds = { dispatched: 0 };
    await relay._dispatchHop({
        body: { event: 'relay.hop', payload: { origin, path: pathname, ct: CT } },
        _dispatchState: ds
    });
    return ds.reply;
}

async function main() {
    // ---- 1. relay.sync batch limit -------------------------------------------------
    const doorCalls = [];
    relay.setDoorTransport(async ({ body }) => {
        doorCalls.push(body);
        return { ok: true, status: 200, body: JSON.stringify({ saved: true }) };
    });
    try {
        const entries = Array.from({ length: 65 }, (_, i) => ({ name: 'batch-' + i + '.md', content: 'x' }));
        const over = await relay.dispatchBridge('relay.sync', { entries });
        ok('1. a 65-entry relay.sync batch refuses typed before any door call',
            over && over.ok === false && over.code === 'E_RIDE_DECODE'
            && /64/.test(String(over.error)) && doorCalls.length === 0,
            JSON.stringify({ over, doorCalls: doorCalls.length }));

        const batch64 = Array.from({ length: 64 }, (_, i) => ({ name: 'batch64-' + i + '.md', content: 'x' }));
        const atCap = await relay.dispatchBridge('relay.sync', { entries: batch64 });
        ok('1b. a 64-entry relay.sync batch is accepted and lands all 64 door calls (cap boundary)',
            atCap && atCap.ok === true && doorCalls.length === 64,
            JSON.stringify({ atCap, doorCalls: doorCalls.length }));

        doorCalls.length = 0;
        const fallback = await relay.dispatchBridge('relay.sync', { name: 'single-fallback.md', content: 'x', entries: [] });
        ok('1c. an empty entries array falls back to the single { name, content } shape',
            fallback && fallback.ok === true && doorCalls.length === 1
            && doorCalls[0].args.name === 'single-fallback.md',
            JSON.stringify({ fallback, doorCalls }));

        // A door refusal marked in-band (isError / ok:false / truncated) is
        // still a refusal; it must stop the batch and never answer ok:true.
        const refusalShapes = [
            ['ok:false without error text', { result: { ok: false, code: 'E_WRITE_REFUSED' } }],
            ['isError with error', { result: { isError: true, error: 'blocked by policy' } }],
            ['truncated marker', { result: { truncated: true, code: 'E_GUEST_RESPONSE_CAPPED', bytes: 9, maxBytes: 8 } }]
        ];
        for (const [label, shape] of refusalShapes) {
            const calls = [];
            relay.setDoorTransport(async ({ body }) => {
                calls.push(body);
                return { ok: true, status: 200, body: JSON.stringify(shape) };
            });
            const refused = await relay.dispatchBridge('relay.sync', { entries: [
                { name: 'first.md', content: 'a' }, { name: 'second.md', content: 'b' }
            ] });
            ok('1d. in-band door refusal (' + label + ') stops the batch with E_RIDE_DISPATCH after one call',
                refused && refused.ok === false && refused.code === 'E_RIDE_DISPATCH'
                && /door refused/.test(String(refused.error)) && calls.length === 1,
                JSON.stringify({ refused, calls: calls.length }));
        }
        relay.setDoorTransport(async ({ body }) => {
            doorCalls.push(body);
            return { ok: true, status: 200, body: JSON.stringify({ result: { saved: true } }) };
        });
        const normal = await relay.dispatchBridge('relay.sync', { name: 'wrapped-ok.md', content: 'x' });
        ok('1e. a normal wrapped door result still succeeds (control)',
            normal && normal.ok === true && normal.answer && normal.answer.result && normal.answer.result.saved === true,
            JSON.stringify(normal));
    } finally {
        relay.setDoorTransport(null);
    }

    // ---- 2. ride nonce table never evicts a live nonce -----------------------------
    const savedRide = { enabled: config.get('relay.enabled'), channelKey: config.get('relay.channelKey') };
    const CHANNEL_KEY = 'test-channel-key-0123456789abcdef';
    relay._resetNonces();
    try {
        let first = null, last = null;
        for (let i = 0; i < 4096; i++) {
            const d = api._rideReplayDecision('nonce-cap-' + i);
            if (i === 0) first = d;
            if (i === 4095) last = d;
        }
        const replayOldest = api._rideReplayDecision('nonce-cap-0');
        const replayNewest = api._rideReplayDecision('nonce-cap-4095');
        const freshFull = api._rideReplayDecision('nonce-cap-fresh');
        const freshStill = api._rideReplayDecision('nonce-cap-fresh');
        ok('2a. at the 4096 live-nonce cap the oldest nonce replays and a fresh nonce fails closed',
            first && first.ok === true && last && last.ok === true
            && replayOldest.ok === false && replayOldest.code === 'E_RIDE_REPLAY' && !replayOldest.capacity
            && replayNewest.ok === false && replayNewest.code === 'E_RIDE_REPLAY' && !replayNewest.capacity
            && freshFull.ok === false && freshFull.code === 'E_RIDE_REPLAY' && freshFull.capacity === true
            && freshStill.ok === false && freshStill.code === 'E_RIDE_REPLAY' && freshStill.capacity === true,
            JSON.stringify({ first, last, replayOldest, replayNewest, freshFull, freshStill }));

        config.set('relay.enabled', true);
        config.set('relay.channelKey', CHANNEL_KEY);
        let doorHit = 0;
        relay.setDoorTransport(async () => { doorHit++; return { ok: true, status: 200, body: '{}' }; });
        const nonce = 'ride-capacity-0000001';
        const inner = JSON.stringify({
            nonce,
            ctx: { origin: 'pod-webhook-intake', path: '/relay', nonce },
            bearer: null,
            body: { tool: 'echo_test', args: {} }
        });
        const ds = { dispatched: 0 };
        await relay._dispatchRide({ body: { event: 'relay.ride', payload: { ct: relay.envelope(inner, CHANNEL_KEY) } }, _dispatchState: ds });
        ok('2b. a fresh ride at the live-nonce cap refuses typed in the ack without a door call',
            ds.reply && ds.reply.ok === false && ds.reply.code === 'E_RIDE_REPLAY'
            && /full/i.test(String(ds.reply.error)) && doorHit === 0,
            JSON.stringify({ reply: ds.reply, doorHit }));
    } finally {
        relay.setDoorTransport(null);
        config.set('relay.enabled', savedRide.enabled);
        config.set('relay.channelKey', savedRide.channelKey);
        relay._resetNonces();
    }

    // ---- 3. hop answer parity and cap ----------------------------------------------
    const savedAllowPrivate = config.get('relay.allowPrivateOrigins');
    config.set('relay.allowPrivateOrigins', true);
    let secretHits = 0;
    const upstream = http.createServer((req, res) => {
        if (req.url === '/notfound') {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end('{"missing":true}');
        } else if (req.url === '/boom') {
            res.writeHead(500, { 'content-type': 'text/plain' });
            res.end('boom-body');
        } else if (req.url === '/big') {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('x'.repeat(600 * 1024));
        } else if (req.url === '/big-utf8') {
            res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('\u00e9'.repeat(300 * 1024)); // 600 KiB UTF-8, 300K chars
        } else if (req.url === '/exact') {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('x'.repeat(512 * 1024)); // exactly the 512 KiB cap
        } else if (req.url === '/redir') {
            res.writeHead(302, { location: '/secret' });
            res.end();
        } else if (req.url === '/secret') {
            secretHits++;
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('top-secret');
        } else {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('ok');
        }
    });
    try {
        await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
        const origin = 'http://127.0.0.1:' + upstream.address().port;
        try {
            const notFound = await dispatchHop(origin, '/notfound');
            const boom = await dispatchHop(origin, '/boom');
            const big = await dispatchHop(origin, '/big');
            const bigUtf8 = await dispatchHop(origin, '/big-utf8');
            const exact = await dispatchHop(origin, '/exact');
            const redir = await dispatchHop(origin, '/redir');
            ok('3. pod hop forwards 404/500 answers raw like the edges',
                notFound && notFound.ok === true && notFound.raw === '{"missing":true}'
                && boom && boom.ok === true && boom.raw === 'boom-body',
                JSON.stringify({ notFound, boom }));
            ok('3b. a hop redirect to a disallowed loopback target is revalidated by the network wall and refused (no secret fetched)',
                redir && redir.ok === false && redir.code === 'E_RELAY_UPST'
                && redir.error === 'The hop target could not be reached.'
                && redir.raw === undefined && secretHits === 0,
                JSON.stringify({ redir, secretHits }));
            ok('4. pod hop refuses an answer over 512 KiB with a typed body-cap error',
                big && big.ok === false && big.code === 'E_RELAY_UPST'
                && big.error === 'The hop target answered beyond the body cap.'
                && big.raw === undefined,
                JSON.stringify(big));
            ok('4b. pod hop applies the 512 KiB cap to UTF-8 bytes, not only character count',
                bigUtf8 && bigUtf8.ok === false && bigUtf8.code === 'E_RELAY_UPST'
                && bigUtf8.error === 'The hop target answered beyond the body cap.'
                && bigUtf8.raw === undefined,
                JSON.stringify(bigUtf8));
            ok('4c. pod hop accepts an answer exactly at the 512 KiB cap (boundary)',
                exact && exact.ok === true && exact.raw && exact.raw.length === 512 * 1024,
                JSON.stringify({ ok: exact && exact.ok, len: exact && exact.raw && exact.raw.length, error: exact && exact.error }));

            const siteLocal = await dispatchHop('https://[fec0::1]', '/site-local');
            ok('4d. pod hop refuses IPv6 site-local fec0::/10 before any dial (typed E_RELAY_UPST)',
                siteLocal && siteLocal.ok === false && siteLocal.code === 'E_RELAY_UPST'
                && siteLocal.error === 'The hop target could not be reached.' && siteLocal.raw === undefined,
                JSON.stringify(siteLocal));

            const savedFetch = network.fetch;
            let seen = null;
            network.fetch = async (url, opts) => { seen = { url: String(url), opts }; return '{"stub":true}'; };
            let stub;
            try {
                stub = await dispatchHop('https://up.example.com', '/stub');
            } finally {
                network.fetch = savedFetch;
            }
            ok('5. pod hop passes allowStatus 400-599 and maxBodyChars 512 KiB to network.fetch',
                stub && stub.ok === true && stub.raw === '{"stub":true}'
                && seen && seen.opts && seen.opts.maxBodyChars === 512 * 1024
                && Array.isArray(seen.opts.allowStatus)
                && seen.opts.allowStatus.includes(400) && seen.opts.allowStatus.includes(404)
                && seen.opts.allowStatus.includes(500) && seen.opts.allowStatus.includes(599)
                && !seen.opts.allowStatus.includes(302),
                JSON.stringify(seen && seen.opts && { maxBodyChars: seen.opts.maxBodyChars, allowStatus: seen.opts.allowStatus && seen.opts.allowStatus.slice(0, 3) }));
        } finally {
            await new Promise((resolve) => upstream.close(resolve));
        }
    } finally {
        config.set('relay.allowPrivateOrigins', savedAllowPrivate);
    }

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);
    process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
