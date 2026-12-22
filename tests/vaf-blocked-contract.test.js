#!/usr/bin/env node
/**
 * (round 122) THE BLOCKED-IP BRANCH OF THE VAF MIDDLEWARE NAMES ITS CLASS AND WAIT.
 *
 * The Round 119 middleware 429 fix left one branch behind: the `block.blocked`
 * 403 answered `{ error: 'Blocked', until, reason }` with no typed code and no
 * Retry-After header. `isBlocked(ip)` returns `{ blocked: true, until: <ms>, reason }`,
 * so the wait is known. The branch now sends `Retry-After` (seconds to `until`,
 * rounded up, at least 1) and carries `code: 'BLOCKED_IP'` (new table row,
 * 403) plus `retryAfterSeconds` equal to the header in the body. A block with
 * no usable `until` sends no header and no hint, and keeps the code.
 *
 * NAME NOTE: the code is `BLOCKED_IP`, not `VAF_BLOCKED`: `httpStatusFor`
 * maps every `VAF_*` code to 400 before it reads the literal map
 * (lib/error.js), so a `VAF_` name can never answer 403 through the table.
 *
 * E_DECRYPT_FAILED (lib/encrypt.js: wrong key or corrupt ciphertext) still
 * maps 500 through the unknown-code fallback: `lib/status-literals.js` only
 * holds 4xx caller rows (status-census-gate G3), so naming this fault needs
 * a FAULT_ALLOWLIST entry in scripts/status-census.js (or a CODES row in
 * lib/error.js) — outside this file's ownership, reported to the parent.
 *
 * PINS:
 *   B1  table rows: BLOCKED_IP 403; E_DECRYPT_FAILED 500 (fallback);
 *       statusForResult maps a returned BLOCKED_IP refusal to 403; no
 *       Retry-After rule for either (they are not 429 codes)
 *   B2  a blocked IP: middleware answers 403, Retry-After = ceil((until-now)/1000)
 *       (>= 1), body code BLOCKED_IP, retryAfterSeconds === header, error /
 *       until / reason kept, next() never called
 *   B3  CONTROL: a non-blocked IP passes through (next called) and req.vaf is set
 *   B4  the finite-until guard and conditional retryAfterSeconds rule (unit shape)
 *   B5  E_DECRYPT_FAILED from Encrypt.decrypt(wrong key): code, table status
 *       500, doorErrorBody is a fault body (code INTERNAL, 'Internal error',
 *       raw detail absent)
 *   B6  the census sees BLOCKED_IP (vaf.js) and reports no unlisted code
 *
 * Run: node tests/vaf-blocked-contract.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// vaf persists blocked IPs under the repo root (anchor.getRepoRoot honors
// VANT_REPO_ROOT); point it at a throwaway dir so the pin leaves no residue.
const TMP_REPO = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r122-vaf-'));
process.env.VANT_REPO_ROOT = TMP_REPO;
process.env.VANT_GATE_QUIET = '1';
process.on('exit', () => {
    try { fs.rmSync(TMP_REPO, { recursive: true, force: true }); } catch (_e) { /* best effort */ }
});

const errors = require(path.join(ROOT, 'lib', 'error'));
const { statusForResult } = require(path.join(ROOT, 'lib', 'status-result'));
const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));
const vaf = require(path.join(ROOT, 'lib', 'vaf'));

let passed = 0, failed = 0;
const failures = [];
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msgText = name + ': ' + ((e && e.message) || e);
        failures.push(msgText);
        console.log('  \u2717 ' + msgText.split('\n')[0]);
    }
}

function mkRes() {
    const r = { statusCode: 200, headers: {}, body: null };
    r.setHeader = (k, v) => { r.headers[String(k).toLowerCase()] = v; return r; };
    r.set = r.setHeader;
    r.status = (s) => { r.statusCode = s; return r; };
    r.json = (b) => { r.body = b; return r; };
    return r;
}

async function main() {
    console.log('\n=== vaf blocked-IP contract + E_DECRYPT_FAILED: pins ===\n');

    await test('B1: the table maps BLOCKED_IP 403 and E_DECRYPT_FAILED 500; neither is a 429 rule', () => {
        assert.strictEqual(errors.httpStatusFor({ code: 'BLOCKED_IP' }), 403);
        assert.strictEqual(errors.httpStatusFor({ code: 'E_DECRYPT_FAILED' }), 500);
        assert.strictEqual(errors.retryAfterFor({ code: 'BLOCKED_IP' }), null);
        assert.strictEqual(errors.retryAfterFor({ code: 'E_DECRYPT_FAILED' }), null);
        assert.ok(!Object.prototype.hasOwnProperty.call(errors.RETRY_AFTER_RULES || {}, 'BLOCKED_IP'));
        assert.ok(!Object.prototype.hasOwnProperty.call(errors.RETRY_AFTER_RULES || {}, 'E_DECRYPT_FAILED'));
        const mapped = statusForResult({ error: 'Blocked', code: 'BLOCKED_IP', retryAfterSeconds: 12 });
        assert.strictEqual(mapped.refusal, true);
        assert.strictEqual(mapped.code, 'BLOCKED_IP');
        assert.strictEqual(mapped.status, 403);
        assert.strictEqual(mapped.retryAfterSeconds, 12);
        assert.ok(mapped.message, 'the catalogue sentence is missing');
    });

    await test('B2: a blocked IP answers 403 with Retry-After, code BLOCKED_IP and matching retryAfterSeconds', () => {
        const ip = '203.0.113.' + ((Date.now() % 200) + 1) + '-r122';
        for (let i = 0; i < 6; i++) vaf.recordFailedAttempt(ip, 'pin failed attempts');
        const state = vaf.isBlocked(ip);
        assert.strictEqual(state.blocked, true, 'the 6th failed attempt did not block: ' + JSON.stringify(state));
        assert.ok(Number.isFinite(Number(state.until)), 'until missing: ' + JSON.stringify(state));
        const mw = vaf.middleware();
        const res = mkRes();
        // (round 348) the client is the SOCKET peer now: a forwarded header is
        // client-supplied and is ignored unless VANT_TRUST_PROXY opts in, so the
        // fixture must name its address the way a real connection does.
        const req = { headers: {}, socket: { remoteAddress: ip }, path: '/r122-vaf-blocked' };
        let nextCalled = 0;
        mw(req, res, () => { nextCalled++; });
        assert.strictEqual(nextCalled, 0, 'a blocked IP was admitted to next()');
        assert.strictEqual(res.statusCode, 403, 'status ' + res.statusCode);
        const header = res.headers['retry-after'];
        assert(/^[1-9][0-9]*$/.test(String(header)), 'Retry-After header missing/bad: ' + JSON.stringify(header));
        const wantSecs = Math.max(1, Math.ceil((Number(state.until) - Date.now()) / 1000));
        // The header was computed moments before this line; allow 1s of clock drift.
        assert.ok(Math.abs(Number(header) - wantSecs) <= 1, 'header ' + header + ' vs ~' + wantSecs);
        assert.strictEqual(res.body && res.body.code, 'BLOCKED_IP', 'body: ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.error, 'Blocked', 'error text changed: ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.until, state.until, 'until lost: ' + JSON.stringify(res.body));
        assert.ok(res.body.reason, 'reason lost: ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.retryAfterSeconds, Number(header),
            'body hint does not match the header: ' + JSON.stringify(res.body));
    });

    await test('B3: CONTROL: a non-blocked IP passes through (next called)', () => {
        const ip = '203.0.113.' + (((Date.now() + 77) % 200) + 1) + '-r122-ok';
        assert.strictEqual(vaf.isBlocked(ip).blocked, false, 'the control IP is blocked by residue');
        const mw = vaf.middleware();
        const res = mkRes();
        const req = { headers: {}, socket: { remoteAddress: ip }, path: '/r122-vaf-ok' };
        let nextCalled = 0;
        mw(req, res, () => { nextCalled++; });
        assert.strictEqual(nextCalled, 1, 'the non-blocked request was refused: ' + JSON.stringify(res.body));
        assert.strictEqual(res.statusCode, 200, 'status changed on an admitted request: ' + res.statusCode);
        assert.ok(req.vaf && typeof req.vaf.ip === 'string', 'req.vaf was not attached');
    });

    await test('B4: the blocked refusal shape has no hint when `until` is unusable (arithmetic rule)', () => {
        // The public block API always sets a numeric `until`; isBlocked never
        // returns a non-finite one, so the no-hint half is pinned by the rule
        // the branch uses: Number.isFinite(Number(until)) guards the header.
        const src = fs.readFileSync(path.join(ROOT, 'lib', 'vaf.js'), 'utf8');
        assert.ok(/const rawUntil = Number\(block\.until\);\s*\n\s*const secs = Number\.isFinite\(rawUntil\)/.test(src),
            'the finite-until guard moved');
        assert.ok(/if \(secs !== null\) blockedBody\.retryAfterSeconds = secs;/.test(src),
            'the conditional retryAfterSeconds moved');
        assert.strictEqual(Number.isFinite(Number(undefined)), false);
        assert.strictEqual(Number.isFinite(Number('not-a-number')), false);
    });

    await test('B5: E_DECRYPT_FAILED from a wrong key maps 500 and the door body is a fault body', () => {
        const rec = Encrypt.encrypt('r122 plaintext', 'right password');
        let thrown = null;
        try { Encrypt.decrypt(rec, 'wrong password'); } catch (e) { thrown = e; }
        assert.ok(thrown, 'wrong password did not throw');
        assert.strictEqual(thrown.code, 'E_DECRYPT_FAILED', 'code: ' + thrown.code);
        assert.strictEqual(errors.httpStatusFor(thrown), 500, 'table status for E_DECRYPT_FAILED');
        const built = errors.doorErrorBody(thrown, { status: 500, requestId: 'req-r122', faultCode: 'INTERNAL' });
        assert.strictEqual(built.status, 500);
        assert.strictEqual(built.fault, true);
        assert.strictEqual(built.body.code, 'INTERNAL', 'fault body leaked the raw code: ' + JSON.stringify(built.body));
        assert.strictEqual(built.body.error, 'Internal error', 'fault body shape: ' + JSON.stringify(built.body));
        assert.strictEqual(built.body.requestId, 'req-r122');
        assert.ok(!JSON.stringify(built.body).includes('wrong password'), 'fault body echoed the caller input');
    });

    await test('B6: the census sees BLOCKED_IP (vaf.js) and reports no unlisted code', () => {
        const censusMod = require(path.join(ROOT, 'scripts', 'status-census'));
        const out = censusMod.summarize();
        const rows = out.byCode.get('BLOCKED_IP');
        assert.ok(rows && rows.length > 0, 'BLOCKED_IP is not in the census');
        assert.ok(rows.some((s) => s.file === 'vaf.js'), 'BLOCKED_IP site file: ' + JSON.stringify(rows));
        const missing = out.unmapped.filter((e) => !e.allowReason);
        assert.strictEqual(missing.length, 0, 'unlisted 500 codes: ' + missing.map((e) => e.code).join(', '));
    });

    console.log('\n=== vaf blocked + E_DECRYPT_FAILED contract: ' + passed + ' passed, ' + failed + ' failed ===\n');
    if (failed) {
        console.log('Failures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
}

main().catch((e) => {
    console.error('FATAL ' + (e && (e.stack || e.message)));
    process.exit(1);
});
