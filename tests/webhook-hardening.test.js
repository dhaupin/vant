#!/usr/bin/env node
/**
 * Webhook intake hardening (vant#603).
 *
 * THE REMAINING GAPS, measured on the tree before this change:
 *
 *   - `register({ allowSources: ['10.0.0.0/8'] })` was IGNORED: a signed POST
 *     from 127.0.0.1 answered 200, so a route could not limit who may try.
 *   - `typeof webhooks.rotate` was `undefined`. Re-registering a route with a
 *     new secret cut the old sender off instantly (measured: old secret 401,
 *     new 200), so a rotation had no overlap window at all.
 *   - ReDoS-safe compilation was ALREADY shipped by #618 (`lib/regex-safety`):
 *     a 600-star glob filter refused at LOAD with reason TOO_LONG. H5/H6 below
 *     are GUARDS for that behaviour, not discriminating pins.
 *
 * THE FIX:
 *   - An optional per-route `allowSources` list (IPv4, IPv4 CIDR, exact IPv6
 *     literal). The check runs after the route lookup and BEFORE the body is
 *     read; a disallowed peer gets 403 with no body. v4-mapped peers
 *     (`::ffff:127.0.0.1`) compare as IPv4. A malformed or EMPTY list refuses
 *     at register() with a typed INPUT_VALIDATION_FAILED.
 *   - `webhooks.rotate(name, { windowMs })` mints a 32-byte secret, retires the
 *     old one into `previousSecrets` with a deadline, and every credential
 *     check (header AND the sealed lane) tries the live set. After the window
 *     the old secret refuses with no further action. Default window: 24h.
 *   - `/info/<name>` publishes `allowSources`, `rotatedAt` and
 *     `previousValidUntil` as metadata and still never a secret.
 *
 * WHICH PINS DISCRIMINATE, stated honestly. H2/H2b/H2c flip on BEHAVIOUR (200
 * pre-fix vs 403 now): a route that declares an allowlist refuses an outside
 * peer. H4/H5/H6 fail pre-fix by ABSENCE (`rotate` did not exist, the allowlist
 * was never parsed). H1/H3/H3b are controls that hold on both trees. H7/H8
 * fail pre-fix because there was no overlap to measure. H5/H6 of the ReDoS
 * half (filter load) pass pre-fix: #618 already fixed that, and these pins keep
 * it from regressing.
 *
 * Run: node tests/webhook-hardening.test.js
 */

'use strict';

const path = require('path');
const http = require('http');
const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('wh-hardening-' + process.pid);

const webhooks = require(path.join(ROOT, 'lib', 'webhooks'));
const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));
const CODES = require(path.join(ROOT, 'lib', 'error')).CODES;
const TYPED = CODES.INPUT_VALIDATION_FAILED;

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + extra : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tag = (n) => n + '-' + process.pid;

function post(port, name, body, secret) {
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
    if (secret) headers['X-Signature-256'] = Encrypt.hmacSign(body, secret);
    return new Promise((resolve) => {
        const req = http.request({ host: '127.0.0.1', port, path: '/' + name, method: 'POST', headers },
            (res) => { let out = ''; res.on('data', (d) => { out += d; }); res.on('end', () => resolve({ status: res.statusCode, body: out })); });
        req.on('error', (e) => resolve({ status: 0, body: e.message }));
        req.end(body);
    });
}

function get(port, pathname) {
    return new Promise((resolve) => {
        const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET' },
            (res) => { let out = ''; res.on('data', (d) => { out += d; }); res.on('end', () => resolve({ status: res.statusCode, body: out })); });
        req.on('error', (e) => resolve({ status: 0, body: e.message }));
        req.end();
    });
}

function typed(fn) {
    try { fn(); return { threw: false }; } catch (e) { return { threw: true, code: e && e.code, message: e && e.message }; }
}

(async () => {
    console.log('\n\u270d  WEBHOOK INTAKE HARDENING (#603)\n');

    const SECRET = 'hardening-secret-' + process.pid;
    const OPEN = tag('wh-open');
    const GUARD = tag('wh-guard');
    const CIDR = tag('wh-cidr');
    const BAD = tag('wh-bad');
    const ROT = tag('wh-rotate');
    const WINDOW = tag('wh-window');
    const SEAL = tag('wh-seal-rotate');
    const SEAL_OLD = 'seal-old-' + process.pid + '-0123456789abcdef';
    const SEAL_EXTRA = 'seal-extra-' + process.pid + '-0123456789abcdef';

    webhooks.register({ name: OPEN, source: 'hardening', secret: SECRET });
    webhooks.register({ name: GUARD, source: 'hardening', secret: SECRET, allowSources: ['10.0.0.0/8'] });
    webhooks.register({ name: CIDR, source: 'hardening', secret: SECRET, allowSources: ['127.0.0.0/8'] });
    webhooks.register({ name: BAD, source: 'hardening', secret: SECRET, allowSources: ['::1'] });
    webhooks.register({ name: ROT, source: 'hardening', secret: 'rotate-old-' + process.pid });
    webhooks.register({ name: WINDOW, source: 'hardening', secret: 'rotate-window-' + process.pid });
    webhooks.register({ name: SEAL, source: 'hardening', secret: SEAL_OLD, sealMode: true,
        sealKeys: [SEAL_OLD, SEAL_EXTRA], eventKeyExpr: 'event' });

    const server = webhooks.startServer(0);
    await new Promise((r) => server.on('listening', r));
    const port = server.address().port;

    // ---------------------------------------------------------------- H1 ---
    {
        const body = JSON.stringify({ type: 'ping', n: 1, ts: Date.now() });
        const r = await post(port, OPEN, body, SECRET);
        ok('H1 control: a route with no allowlist still accepts a signed peer', r.status === 200, JSON.stringify(r));
    }

    // ---------------------------------------------------------------- H2 ---
    // The measured gap: an off-allowlist peer answered 200 pre-fix.
    {
        const body = JSON.stringify({ type: 'ping', n: 2, ts: Date.now() });
        const r = await post(port, GUARD, body, SECRET);
        ok('H2 an off-allowlist peer is refused with 403', r.status === 403, JSON.stringify(r));
        ok('H2b ... with NO body (the refusal names nothing)', r.body === '', JSON.stringify(r.body));

        // Source FIRST: a credentialed BAD body is a 403, never the 400 the
        // parse would answer - the body is not read for a refused source.
        const bad = '{not json';
        const rb = await post(port, GUARD, bad, SECRET);
        ok('H2c the source check runs before the body is parsed (403, not 400)', rb.status === 403, JSON.stringify(rb));

        // No credential either: source is still first.
        const rn = await post(port, GUARD, body, null);
        ok('H2d an off-allowlist unsigned request is 403, not 401', rn.status === 403, JSON.stringify(rn));
    }

    // ---------------------------------------------------------------- H3 ---
    // No over-reach: the allowlisted network is accepted, and the v6 control
    // for this process is `::1` only by literal, so loopback stays an exact
    // match on the v4 path below.
    {
        const body = JSON.stringify({ type: 'ping', n: 3, ts: Date.now() });
        const r = await post(port, CIDR, body, SECRET);
        ok('H3 control: a peer INSIDE the declared CIDR block is accepted', r.status === 200, JSON.stringify(r));
        const meta = await get(port, '/info/' + CIDR);
        ok('H3b /info publishes the allowlist and still no secret',
            meta.status === 200 && /"allowSources":\["127\.0\.0\.0\/8"\]/.test(meta.body)
            && !/"secret"|previousSecret/.test(meta.body), meta.body.slice(0, 200));
        const badMeta = await get(port, '/info/' + BAD);
        ok('H3c an exact IPv6 literal is published as written',
            badMeta.status === 200 && /"allowSources":\["::1"\]/.test(badMeta.body), badMeta.body.slice(0, 160));
    }

    // ---------------------------------------------------------------- H4 ---
    // A malformed list is a LOAD error, never a runtime surprise.
    {
        const cases = [
            ['not-an-ip', 'non-address'],
            ['127.0.0.0/33', 'out-of-range prefix'],
            ['::1/64', 'IPv6 CIDR'],
            ['10.0.0.0/x', 'non-numeric prefix'],
        ];
        for (const [entry, label] of cases) {
            const v = typed(() => webhooks.register({ name: tag('wh-entry'), source: 'x', secret: SECRET, allowSources: [entry] }));
            ok('H4 ' + label + ' refuses at register, typed', v.threw && v.code === TYPED, JSON.stringify(v));
        }
        const empty = typed(() => webhooks.register({ name: tag('wh-entry2'), source: 'x', secret: SECRET, allowSources: [] }));
        ok('H5 an EMPTY allowlist refuses (it would deny everyone while reading as "no limit")',
            empty.threw && empty.code === TYPED, JSON.stringify(empty));
        const notList = typed(() => webhooks.register({ name: tag('wh-entry3'), source: 'x', secret: SECRET, allowSources: '10.0.0.1' }));
        ok('H5b a non-array allowlist refuses typed', notList.threw && notList.code === TYPED, JSON.stringify(notList));
    }

    // ---------------------------------------------------------------- H6 ---
    // The ReDoS half: already shipped by #618, pinned so it cannot regress.
    {
        const pathological = 'glob(p, "' + '*'.repeat(600) + '")';
        const v = typed(() => webhooks.addFilter(OPEN, '*', pathological));
        ok('H6 (guard) a pathological glob is refused at LOAD, typed', v.threw && v.code === TYPED, JSON.stringify(v));
        const nested = typed(() => webhooks.addFilter(OPEN, '*', 'glob(p, "(a+)+")'));
        const big = typed(() => webhooks.addFilter(OPEN, '*', 'glob(p, "' + 'a'.repeat(300) + '")'));
        const safe = typed(() => webhooks.addFilter(OPEN, '*', 'glob(p, "myorg/*")'));
        ok('H6b (guard) an oversized glob refuses too, and a safe one still lands',
            big.threw && !nested.threw && !safe.threw, JSON.stringify({ nested, big, safe }));
    }

    // ---------------------------------------------------------------- H7 ---
    // Rotation never existed: `webhooks.rotate` was undefined.
    {
        const v = typed(() => webhooks.rotate(tag('no-such-route')));
        ok('H7 rotate() refuses an unregistered route, typed', v.threw && v.code === TYPED, JSON.stringify(v));
        const w = typed(() => webhooks.rotate(ROT, { windowMs: -1 }));
        ok('H7b rotate() refuses a negative window, typed', w.threw && w.code === TYPED, JSON.stringify(w));

        const OLD = 'rotate-old-' + process.pid;
        const before = await post(port, ROT, JSON.stringify({ type: 'ping', n: 7, ts: Date.now() }), OLD);
        let out = null;
        try { out = webhooks.rotate(ROT, { windowMs: 60_000 }); } catch (e) { out = { error: e.message }; }
        ok('H7c rotate() mints a fresh 32-byte secret and names the overlap deadline',
            typeof out.secret === 'string' && /^[0-9a-f]{64}$/.test(out.secret) && out.secret !== OLD
            && Number.isFinite(out.previousValidUntil) && out.previousValidUntil > Date.now(),
            JSON.stringify({ secret: 'redacted', rotatedAt: out.rotatedAt, previousValidUntil: out.previousValidUntil }));
        ok('H7d control: the route worked before the rotation', before.status === 200, JSON.stringify(before));

        const withOld = await post(port, ROT, JSON.stringify({ type: 'ping', n: 8, ts: Date.now() }), OLD);
        const withNew = await post(port, ROT, JSON.stringify({ type: 'ping', n: 9, ts: Date.now() }), out.secret);
        ok('H7e the OLD secret still authenticates inside the overlap window', withOld.status === 200, JSON.stringify(withOld));
        ok('H7f the NEW secret authenticates immediately', withNew.status === 200, JSON.stringify(withNew));

        const meta = await get(port, '/info/' + ROT);
        ok('H7g /info reports the rotation and never the secrets',
            meta.status === 200 && /"previousValidUntil":\d+/.test(meta.body)
            && !meta.body.includes(OLD) && !meta.body.includes(out.secret),
            meta.body.slice(0, 200));
    }

    // ---------------------------------------------------------------- H8 ---
    // The window CLOSES: the retired secret refuses without any further call.
    {
        const OLD = 'rotate-window-' + process.pid;
        let out = null;
        try { out = webhooks.rotate(WINDOW, { windowMs: 40 }); } catch (e) { out = { error: e.message }; }
        const inside = await post(port, WINDOW, JSON.stringify({ type: 'ping', n: 10, ts: Date.now() }), OLD);
        ok('H8 control: the retired secret works right after the rotation', inside.status === 200, JSON.stringify(inside));
        await sleep(120);
        const after = await post(port, WINDOW, JSON.stringify({ type: 'ping', n: 11, ts: Date.now() }), OLD);
        const fresh = await post(port, WINDOW, JSON.stringify({ type: 'ping', n: 12, ts: Date.now() }), out.secret);
        ok('H8b after the window the OLD secret is refused (401)', after.status === 401, JSON.stringify(after));
        ok('H8c ... and the NEW secret is unaffected', fresh.status === 200, JSON.stringify(fresh));
    }

    // ---------------------------------------------------------------- H8s ---
    // Seal-lane rotation: a sealKeys copy of the retiring route secret must
    // expire with the header secret, not stay accepted forever.
    {
        const sealReq = (ct, key) => post(port, SEAL,
            JSON.stringify({ ct, seal: { sig: Encrypt.hmacSign(ct, key), ts: Date.now() } }), null);
        let out = null;
        // A 1000ms window keeps the three in-window requests safe under load;
        // the 1200ms wait still proves the retired key expires on the clock.
        try { out = webhooks.rotate(SEAL, { windowMs: 1000 }); } catch (e) { out = { error: e.message }; }
        const insideOld = await sealReq('seal-ct-inside-old', SEAL_OLD);
        const insideExtra = await sealReq('seal-ct-inside-extra', SEAL_EXTRA);
        const insideNew = await sealReq('seal-ct-inside-new', out.secret);
        ok('H8s control: the old route-secret seal works inside the overlap window', insideOld.status === 200, JSON.stringify(insideOld));
        ok('H8s-b an independent mounted seal key still works', insideExtra.status === 200, JSON.stringify(insideExtra));
        ok('H8s-c the new route secret seal works immediately', insideNew.status === 200, JSON.stringify(insideNew));
        await sleep(1200);
        const afterOld = await sealReq('seal-ct-after-old', SEAL_OLD);
        const afterExtra = await sealReq('seal-ct-after-extra', SEAL_EXTRA);
        const afterNew = await sealReq('seal-ct-after-new', out.secret);
        ok('H8s-d after the window the retiring route-secret seal is refused (401)', afterOld.status === 401, JSON.stringify(afterOld));
        ok('H8s-e the independent mounted seal key still works after the window', afterExtra.status === 200, JSON.stringify(afterExtra));
        ok('H8s-f the new route secret seal still works after the window', afterNew.status === 200, JSON.stringify(afterNew));
    }

    // ---------------------------------------------------------------- H9 ---
    // (vant#685 / abuse case E) A route cannot be created, rotated or widened
    // by a principal with no write capability. The shared gate enforces once
    // the sandbox is explicitly configured, and stays standalone otherwise.
    {
        const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
        const refusal = CODES.CAPABILITY_NOT_ALLOWED;
        sandbox.defaultSandbox.setCapabilities({ canWrite: false });
        let reg = 'allowed';
        try { webhooks.register({ name: tag('h9-refused'), source: 'test', secret: 'x'.repeat(40) }); }
        catch (e) { reg = e.code; }
        let rot = 'allowed';
        try { webhooks.rotate(ROT); } catch (e) { rot = e.code; }
        let filt = 'allowed';
        try { webhooks.addFilter(ROT, 'ping', 'icontains(type, "ping")'); } catch (e) { filt = e.code; }
        sandbox.defaultSandbox.setCapabilities({ canWrite: true });
        ok('H9 register refuses without canWrite (typed)', reg === refusal, String(reg));
        ok('H9b rotate refuses without canWrite (typed)', rot === refusal, String(rot));
        ok('H9c addFilter refuses without canWrite (typed)', filt === refusal, String(filt));
        let after = null;
        try { after = webhooks.register({ name: tag('h9-allowed'), source: 'test', secret: 'y'.repeat(40) }); }
        catch (e) { after = { error: e.code || e.message }; }
        ok('H9d control: the same register works once canWrite is granted',
            !!after && after.id === tag('h9-allowed'), JSON.stringify(after));
    }

    server.close();
    await new Promise((r) => server.on('close', r));

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);
    process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
    console.error('  \u2717 suite crashed: ' + (e && e.message));
    process.exit(1);
});
