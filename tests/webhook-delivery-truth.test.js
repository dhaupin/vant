#!/usr/bin/env node
/**
 * Webhook delivery truth (wave-5 lane: events).
 *
 * One class: a failure reported as a success, or a success reported before it
 * happened. Every pin here measured a real answer on the pre-fix tree:
 *
 *   D1/D2  the ack's `handlers` counted INVOCATIONS, so "two subscribers got
 *          it" and "both subscribers threw it away" produced the same body
 *          (measured: `{"handlers":2}` with one handler throwing).
 *   D3     a recursion-blocked emit DROPPED the event and left one console
 *          warning; nothing countable survived (measured: stats had no field
 *          and the sink no record).
 *   D4/D5  an unparseable or empty body answered 500 with the parser's own
 *          message quoted back ("Unexpected end of JSON input").
 *   D6     a JSON array or `null` answered 200 with an undefined event (array)
 *          or 500 (null, from parseEvent's TypeError).
 *   D7     a body missing the route's event key was emitted on
 *          `webhook:undefined` and acked `received:true`.
 *   D8     every enqueued job reached `completed` with `{processed:true}`
 *          although this queue had no processor at all.
 *   D9     the durable replay ledger flushed only at 25 inserts, so a process
 *          that handled one envelope wrote NO ledger: the same signed body
 *          replayed 200 after a clean exit (measured in two child processes).
 *
 * Run: node tests/webhook-delivery-truth.test.js
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SECRET = 'delivery-truth-secret-aaaaaaaa';

// The replay ledger is env-routed; point it at scratch BEFORE any delivery so
// this suite never writes into the repo's brain.
const LEDGER = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vant-wht-')), 'replay.json');
process.env.VANT_WEBHOOK_REPLAY_LEDGER = LEDGER;
process.env.VANT_WEBHOOK_WATERMARK_LEDGER = path.join(path.dirname(LEDGER), 'replay.watermark.json');
process.env.VANT_BRAIN = process.env.VANT_BRAIN || 'wh-delivery-truth';
// (stability/mesh #536) These fixtures post signed bodies with no `ts`, so the
// suite declares the ts-less exception it depends on. The default (refuse) is
// pinned in tests/replay-watermark.test.js.
process.env.VANT_WEBHOOK_TSLESS_ALLOW = process.env.VANT_WEBHOOK_TSLESS_ALLOW || '*';

const webhooks = require(path.join(ROOT, 'lib', 'webhooks'));
const event = require(path.join(ROOT, 'lib', 'event'));

const results = { passed: 0, failed: 0 };
const _pending = [];

function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); return; }
    results.failed++; console.log(`  ✗ ${name}: ${err || 'assertion failed'}`);
}
function test(name, fn) {
    try {
        const r = fn();
        if (r && typeof r.then === 'function') { return testAsync(name, () => r); }
        if (r === true || (r && r.success)) report(name, true);
        else report(name, false, (r && r.error) || 'assertion failed');
    } catch (e) {
        report(name, false, e.message);
    }
}
function testAsync(name, fn) {
    try {
        const r = fn();
        if (r && typeof r.then === 'function') {
            _pending.push(r.then((x) => ({ name, x }), (e) => ({ name, x: { success: false, error: e.message } })));
        } else {
            test(name, () => r);
        }
    } catch (e) {
        report(name, false, e.message);
    }
}

const sign = (body) => crypto.createHmac('sha256', SECRET).update(body).digest('hex');

function request(port, name, bodyStr, { sig, omitSig } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (!omitSig) headers['X-Signature-256'] = sig === undefined ? sign(bodyStr) : sig;
    return fetch(`http://127.0.0.1:${port}/${name}`, { method: 'POST', headers, body: bodyStr })
        .then(async (r) => ({ status: r.status, text: await r.text(), json: await Promise.resolve(null) }))
        .then((r) => {
            try { r.json = JSON.parse(r.text); } catch (e) { r.json = null; }
            return r;
        });
}

let server = null;
let port = 0;

function boot() {
    // One listener for the whole suite; port 0 so a neighbour can never hold it.
    server = webhooks.startServer(0);
    return new Promise((resolve, reject) => {
        server.on('listening', () => { port = server.address().port; resolve(); });
        server.on('error', reject);
    });
}

const ROUTES = ['d1', 'd2', 'd4', 'd5', 'd6', 'd7', 'c1'];

async function main() {
    console.log('\n🚚 WEBHOOK DELIVERY TRUTH\n');
    ROUTES.forEach((name) => webhooks.register({ name, source: 'src-' + name, eventKeyExpr: 'event', secret: SECRET }));
    await boot();

    // ---------- D1/D2: a throwing subscriber is not a delivery ----------
    let quiet = 0;
    event.on('webhook:d1evt', () => { throw new Error('subscriber boom'); });
    event.on('webhook:d1evt', () => { quiet++; });
    const d1 = await request(port, 'd1', JSON.stringify({ event: 'd1evt' }));
    test('D1 ack names the failed subscriber instead of counting it as delivered', () => {
        if (!d1.json) return { error: 'no ack body: ' + d1.text.slice(0, 120) };
        if (d1.status !== 200) return { error: 'status ' + d1.status };
        if (quiet !== 1) return { error: 'the healthy subscriber ran ' + quiet + ' times' };
        if (d1.json.handlers !== 2) return { error: 'handlers=' + d1.json.handlers + ' (expected 2 invocations)' };
        if (d1.json.handlersFailed !== 1) return { error: 'handlersFailed=' + JSON.stringify(d1.json.handlersFailed) + ' (pre-fix: absent)' };
        if (d1.json.delivered !== true) return { error: 'delivered=' + JSON.stringify(d1.json.delivered) };
        return { success: true };
    });

    event.on('webhook:d2evt', () => { throw new Error('boom a'); });
    event.on('webhook:d2evt', () => { throw new Error('boom b'); });
    const d2 = await request(port, 'd2', JSON.stringify({ event: 'd2evt' }));
    test('D2 an ack where EVERY subscriber threw is not `delivered`', () => {
        if (!d2.json) return { error: 'no ack body' };
        if (d2.json.handlers !== 2) return { error: 'handlers=' + d2.json.handlers };
        if (d2.json.handlersFailed !== 2) return { error: 'handlersFailed=' + JSON.stringify(d2.json.handlersFailed) };
        if (d2.json.delivered !== false) return { error: 'delivered=' + JSON.stringify(d2.json.delivered) + ' with 2/2 handlers throwing' };
        return { success: true };
    });

    // ---------- D3: a blocked emit is counted, not just warned ----------
    test('D3 a recursion-blocked emit is countable (stats + sink), not a lone stderr warn', () => {
        // The sink is module-level, not per-instance: drive the shared bus.
        const bus = event.defaultEvent;
        const before = (bus.stats().blockedDropped || 0);
        const loop = () => { event.emit('d3:loop', { n: 1 }); };
        event.sinkEnable();
        event.on('d3:loop', loop);
        event.emit('d3:loop', { n: 0 });
        event.off('d3:loop', loop);
        const after = (bus.stats().blockedDropped || 0);
        if (after - before !== 1) return { error: 'blockedDropped delta=' + (after - before) + ' (pre-fix: field absent, nothing countable)' };
        const tail = event.sinkTail({ max: 20, nameFilter: 'd3:loop' });
        const blockedRow = (tail.events || []).find((r) => r.data && r.data.blocked === true);
        if (!blockedRow) return { error: 'the sink recorded no blocked row' };
        if (!(blockedRow.data.depth >= 1)) return { error: 'blocked row carries no depth' };
        event.sinkDisable();
        return { success: true };
    });

    // ---------- D4/D5: a bad body is the client's fault ----------
    const d4 = await request(port, 'd4', '{not json');
    test('D4 malformed JSON body answers 400, not 500 with the parser message', () => {
        if (d4.status !== 400) return { error: 'status ' + d4.status + ' (pre-fix: 500) body=' + d4.text.slice(0, 80) };
        if (/position|Unexpected|Expected property/i.test(d4.text)) return { error: 'parser detail leaked: ' + d4.text.slice(0, 80) };
        return { success: true };
    });
    const d5 = await request(port, 'd5', '');
    test('D5 empty body answers 400, not 500', () => {
        if (d5.status !== 400) return { error: 'status ' + d5.status + ' (pre-fix: 500) body=' + d5.text.slice(0, 80) };
        return { success: true };
    });

    // ---------- D6: a body that is not an object ----------
    const d6a = await request(port, 'd6', 'null');
    const d6b = await request(port, 'd6', '[]');
    const d6c = await request(port, 'd6', '42');
    test('D6 a non-object body is refused (null/array/number never reach the emitter)', () => {
        if (d6a.status !== 400) return { error: 'null -> ' + d6a.status + ' (pre-fix: 500)' };
        if (d6b.status !== 400) return { error: 'array -> ' + d6b.status + ' (pre-fix: 200 webhook:undefined)' };
        if (d6c.status !== 400) return { error: 'number -> ' + d6c.status };
        return { success: true };
    });

    // ---------- D7: the route declared an event key ----------
    const d7 = await request(port, 'd7', JSON.stringify({ foo: 1 }));
    test('D7 a body with no event key is refused by name (never webhook:undefined)', () => {
        if (d7.status !== 400) return { error: 'status ' + d7.status + ' (pre-fix: 200) body=' + d7.text.slice(0, 80) };
        if (!/event/.test(d7.text)) return { error: 'the refusal does not name the missing key: ' + d7.text.slice(0, 80) };
        return { success: true };
    });

    // ---------- D8: a job nobody processes cannot complete ----------
    testAsync('D8 an enqueue with no processor FAILS by name instead of completing {processed:true}', async () => {
        const q = new event.Queue();
        const job = q.enqueue('d8-unhandled', { n: 1 });
        await new Promise((r) => setTimeout(r, 40));
        if (job.state !== 'failed') return { success: false, error: 'state=' + job.state + ' result=' + JSON.stringify(job.result) + ' (pre-fix: completed {processed:true})' };
        if (!/no processor/i.test(String(job.error || ''))) return { success: false, error: 'failure does not name the cause: ' + job.error };
        const q2 = new event.Queue();
        q2.register('d8-handled', async (data) => ({ doubled: data.n * 2 }));
        const job2 = q2.enqueue('d8-handled', { n: 21 });
        await new Promise((r) => setTimeout(r, 40));
        if (job2.state !== 'completed') return { success: false, error: 'registered processor did not complete: ' + job2.state + ' ' + job2.error };
        if (!job2.result || job2.result.doubled !== 42) return { success: false, error: 'processor result lost: ' + JSON.stringify(job2.result) };
        return { success: true };
    });

    // ---------- C1: the control, holding both ways ----------
    let seen = 0;
    event.on('webhook:c1evt', () => { seen++; });
    const c1 = await request(port, 'c1', JSON.stringify({ event: 'c1evt', n: 1 }));
    const c1Again = await request(port, 'c1', JSON.stringify({ event: 'c1evt', n: 1 }));
    const c1Bad = await request(port, 'c1', JSON.stringify({ event: 'c1evt', n: 2 }), { sig: 'deadbeef' });
    test('C1 a clean delivery still acks delivery, dedupes a replay and refuses a bad signature', () => {
        if (!c1.json) return { error: 'no ack body' };
        if (c1.json.handlers !== 1 || c1.json.handlersFailed !== 0 || c1.json.delivered !== true) {
            return { error: 'clean ack wrong: ' + c1.text.slice(0, 120) };
        }
        if (seen !== 1) return { error: 'subscriber ran ' + seen + ' times' };
        if (c1Again.status !== 409) return { error: 'replay answered ' + c1Again.status + ' (expected 409)' };
        if (c1Bad.status !== 401) return { error: 'bad signature answered ' + c1Bad.status + ' (expected 401)' };
        return { success: true };
    });

    // ---------- D9: the ledger survives a clean exit ----------
    server.close();
    await new Promise((r) => setTimeout(r, 30));

    const childLedger = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vant-wht-restart-')), 'replay.json');
    const body = JSON.stringify({ event: 'd9evt', n: 9 });
    const child = `
        const path = require('path');
        const crypto = require('crypto');
        const webhooks = require(path.join(${JSON.stringify(ROOT)}, 'lib', 'webhooks'));
        const SECRET = ${JSON.stringify(SECRET)};
        const body = ${JSON.stringify(body)};
        const sig = crypto.createHmac('sha256', SECRET).update(body).digest('hex');
        webhooks.register({ name: 'd9', source: 'src-d9', eventKeyExpr: 'event', secret: SECRET });
        const server = webhooks.startServer(0);
        server.on('listening', async () => {
            const r = await fetch('http://127.0.0.1:' + server.address().port + '/d9', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Signature-256': sig },
                body
            });
            console.log('ACK=' + r.status);
            server.close();
            process.exit(0);
        });
    `;
    const run = () => spawnSync(process.execPath, ['-e', child], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 60000,
        env: { ...process.env, VANT_BRAIN: 'wh-delivery-truth', VANT_WEBHOOK_REPLAY_LEDGER: childLedger, VANT_GATE_QUIET: '1' }
    });
    const first = run();
    const wroteLedger = fs.existsSync(childLedger);
    const second = run();
    test('D9 a clean exit persists the replay ledger, so the same bytes are refused after a restart', () => {
        if (!/ACK=200/.test(first.stdout || '')) return { error: 'first delivery did not ack 200: ' + (first.stdout || '').slice(-120) + (first.stderr || '').slice(-120) };
        if (!wroteLedger) return { error: 'no ledger was written before the clean exit (pre-fix: absent)' };
        const line = (second.stdout || '').split('\n').find((l) => l.startsWith('ACK=')) || '';
        if (!/ACK=409/.test(line)) return { error: 'replay after restart answered ' + (line || '(nothing)') + ' (pre-fix: ACK=200)' };
        return { success: true };
    });

    // D10 (2026-12-04): register() handed back a URL built from `source` while
    // the intake routes on `name` (`pathname.slice(1)` -> get(path)), so the
    // advertised URL 404s whenever the two differ.
    test('D10 register() advertises the URL the intake actually routes', () => {
        const webhooks = require(path.join(process.cwd(), 'lib', 'webhooks'));
        const hook = webhooks.register({ name: 'd-ten-' + process.pid, source: 'some-src', eventKeyExpr: 'event', secret: 'pw' });
        if (!hook || !hook.webhook_url) return { error: 'register returned no webhook_url' };
        if (!hook.webhook_url.endsWith('/d-ten-' + process.pid)) {
            return { error: 'webhook_url is ' + hook.webhook_url + ' (routes on name, so this must end with the name)' };
        }
        return { success: true };
    });

    const settled = await Promise.all(_pending);
    for (const { name, x } of settled) {
        if (x && x.success) report(name, true);
        else report(name, false, (x && x.error) || 'assertion failed');
    }

    console.log(`\n=== webhook delivery truth: ${results.passed} passed, ${results.failed} failed ===`);
    process.exit(results.failed ? 1 : 0);
}

main().catch((e) => {
    console.error('suite crashed: ' + (e && e.stack || e));
    process.exit(1);
});
