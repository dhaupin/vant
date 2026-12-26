#!/usr/bin/env node
/**
 * Edge contract pins (vant#605).
 *
 * THE DEFECT this suite grades, measured on the tree before the fix:
 *   - `web/relay/functions/api/r/relay.ts` verified every inbound envelope
 *     (HMAC header or seal) and then forwarded it with NO credential of its
 *     own. The hop target received `{ ct }` and a version header, nothing it
 *     could verify.
 *   - It accepted one outbound fetch per request that passed the gate, so a
 *     flood of valid envelopes was an unbounded fan-out from the isolate.
 *   - `lib/sidecar.js` serialized evals on an unbounded promise chain: a
 *     flood of `evalOn` calls grew the chain forever.
 *
 * The pins:
 *   E1  the slot pool accepts 16 + 64, refuses the 81st (drop-new), and
 *       drains to zero (bounded queue + documented drop policy)
 *   E2  the refusal names E_RELAY_QUEUE_FULL and a retry hint
 *   E3  the sidecar eval queue refuses past its bound with
 *       E_SIDECAR_QUEUE_FULL, and the accepted calls still complete
 *   E4  the REAL edge handler refuses an unsigned hop with 401 and never
 *       calls the upstream (an unauthenticated forward is refused)
 *   E5  a signed hop forwards a verifiable `x-relay-forward` HMAC; the gate
 *       secret never appears in the upstream request
 *   E6  the REAL handler floods: one 503 + Retry-After, 80 accepted calls
 *       complete after the gate opens (bounded fan-out, no dropped accept)
 *   E7  shape guards on the sources and the published contract
 *   E8  live SSE streams are bounded per isolate: 16 held, the 17th refused
 *       with a retry hint, cancel frees a slot; the stream handler wires it
 *
 * E1-E3, E6 and E8 are behavioural. E4/E5 drive the real handler in a child,
 * staged as ESM through tests/import-ts.js so the floor node (no type
 * stripping) can run this suite too. E7 and the shape half of E8 are shape
 * guards and say so.
 *
 * Run: node tests/edge-contract.test.js
 */

'use strict';

const assert = require('assert');
const { stageTypeScript } = require('./import-ts');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const edge = require(path.join(ROOT, 'web/relay/functions/lib/edge-control.cjs'));
const sidecar = require(path.join(ROOT, 'lib/sidecar'));

let passed = 0;
let failed = 0;
function ok(name, cond, extra) {
    if (cond) { passed++; console.log('  \u2713 ' + name); }
    else { failed++; console.log('  \u2717 ' + name + (extra ? ': ' + extra : '')); }
}
async function pin(name, fn) {
    try { const r = await fn(); ok(name, r === undefined ? true : r); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message : String(e))); }
}

console.log('\nEDGE CONTRACT (vant#605)\n');

async function main() {
    // ---------------------------------------------------------------- E1 ---
    await pin('E1 the slot pool bounds 16 in flight + 64 waiting and refuses the 81st', async () => {
        edge.reset();
        const held = [];
        for (let i = 0; i < edge.LIMITS.maxInFlight; i++) {
            const s = edge.acquire();
            assert(s && s.ok === true, 'slot ' + i + ' was not granted');
            held.push(s);
        }
        const waiting = [];
        for (let i = 0; i < edge.LIMITS.maxQueue; i++) waiting.push(edge.acquire());
        const over = edge.acquire();
        assert(over && over.ok === false, 'the 81st acquire was granted');
        assert.strictEqual(over.inFlight, edge.LIMITS.maxInFlight);
        assert.strictEqual(over.queued, edge.LIMITS.maxQueue);
        const st = edge.stats();
        assert.strictEqual(st.accepted, edge.LIMITS.maxInFlight + edge.LIMITS.maxQueue);
        assert.strictEqual(st.refused, 1);
        // drain: each release hands its slot to the next waiter. Release
        // AS each waiter resolves, or the 17th waiter waits on a slot that
        // is released only after the loop, and the empty event loop exits.
        for (const s of held) s.release();
        for (const w of waiting) {
            const s = await w;
            s.release();
        }
        const end = edge.stats();
        assert.strictEqual(end.inFlight, 0, 'slots leaked: ' + JSON.stringify(end));
        assert.strictEqual(end.queued, 0);
        assert.strictEqual(end.completed, edge.LIMITS.maxInFlight + edge.LIMITS.maxQueue);
        return true;
    });

    // ---------------------------------------------------------------- E2 ---
    await pin('E2 the refusal is typed and carries a retry hint', async () => {
        edge.reset();
        for (let i = 0; i < edge.LIMITS.maxInFlight; i++) edge.acquire();
        for (let i = 0; i < edge.LIMITS.maxQueue; i++) edge.acquire();
        const over = edge.acquire();
        assert.strictEqual(over.code, edge.CODE_QUEUE_FULL);
        assert.strictEqual(over.code, 'E_RELAY_QUEUE_FULL');
        assert(Number(over.retryAfter) >= 1, 'no retry hint: ' + JSON.stringify(over));
        edge.reset();
        return true;
    });

    // ---------------------------------------------------------------- E3 ---
    await pin('E3 the sidecar eval queue refuses past its bound and accepted calls finish', async () => {
        let releaseGate;
        const gate = new Promise((r) => { releaseGate = r; });
        const server = http.createServer((req, res) => {
            req.on('data', () => {});
            req.on('end', () => {
                gate.then(() => {
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ ok: true, stdout: 'done' }));
                });
            });
        });
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const port = server.address().port;
        const spec = sidecar.buildSpec('node', { host: '127.0.0.1', port, token: 'edge-contract-token', maxQueuedEvals: 1 });
        try {
            const p1 = sidecar.evalOn(spec, 'one', 5000);
            const p2 = sidecar.evalOn(spec, 'two', 5000);
            let refused = null;
            try { await sidecar.evalOn(spec, 'three', 5000); }
            catch (e) { refused = e; }
            assert(refused, 'the third eval was accepted past the bound');
            assert.strictEqual(refused.code, 'E_SIDECAR_QUEUE_FULL', 'refusal code was ' + refused.code);
            assert.strictEqual(sidecar.DEFAULT_MAX_QUEUED_EVALS, 64);
            releaseGate();
            const [r1, r2] = await Promise.all([p1, p2]);
            assert(r1 && r1.success === true && r1.stdout === 'done', 'the running eval did not finish');
            assert(r2 && r2.success === true, 'the queued eval did not finish');
        } finally {
            releaseGate();
            await new Promise((r) => server.close(r));
        }
        return true;
    });

    // ------------------------------------------------------------- E4-E6 ---
    const child = path.join(os.tmpdir(), 'vant-edge-contract-' + process.pid + '.mjs');
    fs.writeFileSync(child, EDGE_CHILD);
    // The handler is TypeScript. `--experimental-strip-types` only exists on
    // node >= 22.6, so the floor node (20.19) refused the flag and the whole
    // suite died. Stage it through the tree's own typescript instead: the child
    // then imports plain ESM and needs no runtime feature at all.
    const handler = stageTypeScript(path.join(ROOT, 'web/relay/functions/api/r/relay.ts'));
    const contractUrl = 'file://' + path.join(ROOT, 'web/relay/functions/lib/relay-contract.cjs');
    let out;
    try {
        const run = await spawnCollect(process.execPath, [child, handler.url, contractUrl], {
            cwd: ROOT,
            timeoutMs: 120000,
            label: 'edge-child'
        });
        const stdout = String(run.stdout || '');
        const m = stdout.match(/EDGE_OUT<<([\s\S]*?)>>END/);
        assert(m, 'the edge child produced no marker: ' + stdout.slice(0, 300) + ' | stderr: ' + String(run.stderr || '').slice(0, 300));
        out = JSON.parse(m[1]);
    } finally {
        try { fs.rmSync(child, { force: true }); } catch (_e) { /* tmp */ }
        handler.cleanup();
    }

    await pin('E4 the real edge refuses an unsigned hop (401) and calls no upstream', async () => {
        assert.strictEqual(out.noAuth.status, 401, 'unsigned hop answered ' + out.noAuth.status);
        assert.strictEqual(out.noAuth.upstreamCalls, 0, 'the unsigned hop reached the upstream');
        return true;
    });

    await pin('E5 a signed hop carries a verifiable x-relay-forward credential and no secret', async () => {
        assert.strictEqual(out.signed.status, 200, 'signed hop answered ' + out.signed.status);
        assert(out.forward && /^[0-9a-f]{64}$/.test(out.forward), 'forward header absent or not a digest: ' + out.forward);
        assert(out.forwardOk === true, 'the forward digest did not verify over METHOD\\norigin\\npath\\nbody');
        assert(out.secretLeak === false, 'the gate secret appeared in the upstream request');
        return true;
    });

    await pin('E6 the real handler floods: one 503 + Retry-After, 80 accepted calls complete', async () => {
        assert.strictEqual(out.flood.refused.length, 1, 'expected one refusal, got ' + JSON.stringify(out.flood.refused));
        assert.strictEqual(out.flood.refused[0].status, 503);
        assert.strictEqual(out.flood.refused[0].code, 'E_RELAY_QUEUE_FULL');
        assert.strictEqual(out.flood.refused[0].retryAfter, String(edge.LIMITS.retryAfterSec));
        assert.strictEqual(out.flood.completed, edge.LIMITS.maxInFlight + edge.LIMITS.maxQueue,
            'accepted calls did not all complete: ' + out.flood.completed);
        return true;
    });

    // ---------------------------------------------------------------- E8 ---
    await pin('E8 live streams are bounded per isolate: 16 held, the 17th refused, cancel frees a slot', async () => {
        edge.reset();
        const held = [];
        for (let i = 0; i < edge.STREAM_LIMITS.maxStreams; i++) {
            const s = edge.acquireStream();
            assert(s && s.ok === true, 'stream slot ' + i + ' was not granted');
            held.push(s);
        }
        const over = edge.acquireStream();
        assert(over && over.ok === false, 'the stream over the bound was granted');
        assert.strictEqual(over.code, 'E_RELAY_QUEUE_FULL');
        assert.strictEqual(over.inFlight, edge.STREAM_LIMITS.maxStreams);
        assert.strictEqual(over.retryAfter, edge.STREAM_LIMITS.retryAfterSec);
        assert.strictEqual(edge.stats().streamsRefused, 1);
        held[0].release();
        held[0].release();
        assert.strictEqual(edge.stats().streamsInFlight, edge.STREAM_LIMITS.maxStreams - 1,
            'release was not idempotent');
        const next = edge.acquireStream();
        assert(next && next.ok === true, 'a freed stream slot was not reusable');
        next.release();
        for (const s of held.slice(1)) s.release();
        assert.strictEqual(edge.stats().streamsInFlight, 0);
        assert.strictEqual(edge.stats().streamsCompleted, edge.STREAM_LIMITS.maxStreams + 1);
        const evSrc = fs.readFileSync(path.join(ROOT, 'web/relay/functions/api/r/events.ts'), 'utf8');
        assert(evSrc.includes('acquireStream'), 'the stream handler does not acquire a stream slot');
        assert(evSrc.includes('slot.release()'), 'the stream handler never releases the slot');
        assert(evSrc.includes('retry-after'), 'the stream 503 carries no retry hint');
        return true;
    });

    // ---------------------------------------------------------------- E7 ---
    await pin('E7 shape: the handler wires the limiter, the forward header and the bytes cap', async () => {
        const src = fs.readFileSync(path.join(ROOT, 'web/relay/functions/api/r/relay.ts'), 'utf8');
        assert(src.includes('from "../../lib/edge-control.cjs"'), 'the handler does not import the limiter');
        assert(src.includes('acquire(LIMITS)'), 'the handler does not acquire a slot');
        assert(src.includes('slot.release()'), 'the handler never releases the slot');
        assert(src.includes('x-relay-forward'), 'the forward credential header is absent');
        assert(src.includes('retry-after'), 'the 503 carries no retry hint');
        assert(src.includes('BODY_LIMIT = 1024 * 1024'), 'the 1 MiB body cap moved');
        assert(src.includes('onRequestPost'), 'POST is no longer the mounted method');
        const doc = fs.readFileSync(path.join(ROOT, 'docs/security/edge-contract.md'), 'utf8');
        assert(doc.includes('E_RELAY_QUEUE_FULL'), 'the contract doc does not name the refusal');
        assert(/drop-new/i.test(doc), 'the contract doc does not state the drop policy');
        return true;
    });

    console.log('\n' + (failed === 0 ? 'PASS' : 'FAIL') + ': ' + passed + '/' + (passed + failed) + ' pins\n');
    process.exit(failed === 0 ? 0 : 1);
}

// The child drives the REAL handler. No backticks or ${} inside: this is a
// template literal.
const EDGE_CHILD = `
import { createHmac, randomBytes } from 'node:crypto';

const handlerUrl = process.argv[2];
const contractUrl = process.argv[3];
const mod = await import(handlerUrl);
const contract = await import(contractUrl);
const KEYS = contract.EDGE_ENV_KEYS || (contract.default && contract.default.EDGE_ENV_KEYS);
const SECRET = 'edge-flood-secret-0123456789abcdef';
const env = {};
env[KEYS.enabled] = 'true';
env[KEYS.gateKey] = SECRET;
const CT = 'a'.repeat(32) + ':' + 'b'.repeat(24) + ':' + 'c'.repeat(32) + ':' + 'ff';
let blocking = false;
let release = () => {};
let gate = Promise.resolve();
const seen = [];
globalThis.fetch = async (url, init) => {
    seen.push({
        url: String(url),
        headers: Object.fromEntries(new Headers((init && init.headers) || {}).entries()),
        body: String((init && init.body) || '')
    });
    if (blocking) await gate;
    return new Response('pong', { status: 200 });
};
function makeReq(withSig) {
    const e = {
        event: 'relay.hop',
        from: 'edge-contract-suite',
        ts: Date.now(),
        nonce: randomBytes(8).toString('hex'),
        payload: { origin: 'https://pod.example.com', path: '/relay', ct: CT },
        v: { major: 2 }
    };
    const raw = JSON.stringify(e);
    const headers = { 'content-type': 'application/json' };
    if (withSig) headers['x-signature-256'] = createHmac('sha256', SECRET).update(raw).digest('hex');
    return new Request('https://edge.local/api/r/relay', { method: 'POST', headers, body: raw });
}
function call(req) {
    return mod.onRequestPost({ request: req, env, params: {} });
}

const noAuthBefore = seen.length;
const noAuthRes = await call(makeReq(false));
const noAuthUpstream = seen.length - noAuthBefore;

const signedRes = await call(makeReq(true));
const fwd = seen[seen.length - 1] || null;
let forwardOk = false;
if (fwd) {
    const expect = createHmac('sha256', SECRET)
        .update(['POST', 'https://pod.example.com', '/relay', fwd.body].join('\\n'))
        .digest('hex');
    forwardOk = fwd.headers['x-relay-forward'] === expect;
}
const secretLeak = JSON.stringify(seen).includes(SECRET);

blocking = true;
gate = new Promise((r) => { release = r; });
const calls = [];
for (let i = 0; i < 81; i++) calls.push(call(makeReq(true)));
const raced = await Promise.all(calls.map((c) => Promise.race([
    c.then((r) => r).catch((e) => ({ threw: String(e && e.message) })),
    new Promise((r) => setTimeout(() => r(null), 800))
])));
const refused = [];
for (const r of raced) {
    if (!r || !r.status || r.status === 200) continue;
    let code = null;
    try { code = (await r.clone().json()).code; } catch (e) { code = null; }
    refused.push({ status: r.status, code: code, retryAfter: r.headers.get('retry-after') });
}
release();
const final = await Promise.all(calls);
const completed = final.filter((r) => r && r.status === 200).length;
process.stdout.write('EDGE_OUT<<' + JSON.stringify({
    noAuth: { status: noAuthRes.status, upstreamCalls: noAuthUpstream },
    signed: { status: signedRes.status },
    forward: fwd && fwd.headers['x-relay-forward'] ? fwd.headers['x-relay-forward'] : null,
    forwardOk: forwardOk,
    secretLeak: secretLeak,
    flood: { refused: refused, completed: completed }
}) + '>>END');
`;

main().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
