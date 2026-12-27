#!/usr/bin/env node
/**
 * Pins for T1138-VANT-KYFBF - door, stream, tmp and shell truth gaps.
 *
 *   D1  a matched REST route handler that answers for itself (res.json /
 *       res.writeHead) still carries Cache-Control: no-store + Pragma:
 *       no-cache on POST; a GET route stays cacheable (no header).
 *   S1  the stream gate's VAF layer is real: an overlong or traversal stream
 *       name refuses VALIDATION_FAILED.
 *   S2  the stream gate's QoS layer is real: a refusing limiter returns
 *       RATE_LIMIT_EXCEEDED with its hint; the real limiter allows a normal op.
 *   S3  the stream gate's escrow quota check runs (ESCROW_LIMIT + limit/hint).
 *   S4  the stream gate's approval lane uses the real Escrow instance API:
 *       pending -> approve -> consume passes; a replay is refused single-use.
 *   T1  tmp put/delete consult the real escrow budget API (canSpend): a
 *       frozen budget refuses BUDGET_INSUFFICIENT, a normal one works, and a
 *       present-but-unusable escrow layer fails closed.
 *   H1  shell.exec consults canSpend + hold/release with a real hold id: a
 *       frozen budget refuses, the normal path releases its own hold id, and
 *       a broken escrow layer fails closed.
 *
 * Run: node tests/known-gap-door-stream-tmp.test.js
 */

'use strict';

const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
if (!process.env.VANT_BRAIN) require('./scratch-brain').scratchBrain('k8doortmp' + process.pid.toString(36));
process.env.VANT_GATE_QUIET = '1';

let passed = 0, failed = 0;
async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

function request(port, method, p, body) {
    return new Promise((resolve) => {
        const r = http.request({
            port, method, path: p,
            headers: method === 'POST' ? { 'content-type': 'application/json' } : {}
        }, (res) => {
            let d = '';
            res.on('data', (c) => { d += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
        });
        r.on('error', (e) => resolve({ error: e.message }));
        r.end(body === undefined ? '' : JSON.stringify(body));
    });
}

function runChild(script) {
    const res = spawnSync(process.execPath, ['-e', script], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30000,
        killSignal: 'SIGKILL',
        env: Object.assign({}, process.env, {
            VANT_GATE_QUIET: '1',
            VANT_BRAIN: '',
            VANT_BRAIN_QUIET: '1'
        })
    });
    const out = String(res.stdout || '');
    const line = out.split('\n').filter((l) => l.startsWith('K8JSON ')).pop();
    assert(res.status === 0, 'child rc=' + res.status + '\n' + out + '\n' + String(res.stderr || ''));
    assert(line, 'child printed no verdict:\n' + out + '\n' + String(res.stderr || ''));
    return JSON.parse(line.slice('K8JSON '.length));
}

(async () => {
    console.log('\n=== door / stream / tmp / shell truth (T1138-VANT-KYFBF) ===\n');

    // ---------------------------------------------------------------- D1 ---
    await check('D1 POST handler-answered routes carry no-store; GET stays clean', async () => {
        const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
        sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true });
        const { Server } = require(path.join(ROOT, 'lib', 'server'));
        const s = new Server({ port: 0, face: 'server' });
        s.route('/k8-post-json', async (req, res) => {
            res.status(201).json({ ok: true });
            return { ok: true };
        }, 'POST');
        s.route('/k8-post-raw', async (req, res) => {
            res.writeHead(202, { 'Content-Type': 'application/json' });
            res.end('{"ok":true}');
            return { ok: true };
        }, 'POST');
        s.route('/k8-get', async () => ({ ok: true }), 'GET');
        await s.listen();
        const port = s.address().port;
        try {
            const post = await request(port, 'POST', '/k8-post-json', {});
            assert(post.status === 201, 'json POST status ' + post.status + ': ' + post.body.slice(0, 120));
            assert(post.headers['cache-control'] === 'no-store',
                'handler-answered POST lost Cache-Control: ' + JSON.stringify(post.headers));
            assert(post.headers['pragma'] === 'no-cache',
                'handler-answered POST lost Pragma: ' + JSON.stringify(post.headers));
            const raw = await request(port, 'POST', '/k8-post-raw', {});
            assert(raw.status === 202, 'raw POST status ' + raw.status);
            assert(raw.headers['cache-control'] === 'no-store',
                'raw-writeHead POST lost Cache-Control: ' + JSON.stringify(raw.headers));
            const get = await request(port, 'GET', '/k8-get', undefined);
            assert(get.status === 200, 'GET control status ' + get.status);
            assert(get.headers['cache-control'] === undefined,
                'GET control grew Cache-Control: ' + JSON.stringify(get.headers));
        } finally {
            await s.stop();
        }
    });

    const stream = require(path.join(ROOT, 'lib', 'stream'));
    const escrow = require(path.join(ROOT, 'lib', 'escrow'));

    // ---------------------------------------------------------------- S1 ---
    await check('S1 stream gate runs real VAF: overlong and traversal names refuse', async () => {
        const tooLong = 'k8-' + 'x'.repeat(220);
        const r = await stream.enqueue(tooLong, { task: 'x' });
        assert(r && r.code === 'VALIDATION_FAILED' && /too long/i.test(String(r.error)),
            'overlong stream name was not refused by VAF: ' + JSON.stringify(r).slice(0, 200));
        const trav = await stream.enqueue('../k8-escape', { task: 'x' });
        assert(trav && trav.code === 'VALIDATION_FAILED', 'traversal name was not refused: ' + JSON.stringify(trav).slice(0, 200));
        const ok = await stream.enqueue('k8-valid', { task: 'x' });
        assert(ok && ok.id && !ok.error, 'CONTROL: valid enqueue refused: ' + JSON.stringify(ok).slice(0, 200));
    });

    // ---------------------------------------------------------------- S2 ---
    await check('S2 stream gate runs a real QoS limiter: refusal carries the hint', async () => {
        stream._setStreamLimiter({
            check: async () => false,
            retryAfterSeconds: () => 12
        });
        try {
            const r = await stream.enqueue('k8-rate', { task: 'x' });
            assert(r && r.error === 'rate_limited' && r.code === 'RATE_LIMIT_EXCEEDED' && r.retryAfterSeconds === 12,
                'rate refusal shape: ' + JSON.stringify(r));
        } finally {
            stream._setStreamLimiter(null);
        }
        const ok = await stream.enqueue('k8-rate', { task: 'x' });
        assert(ok && ok.id && !ok.error, 'CONTROL: real limiter refused a normal enqueue: ' + JSON.stringify(ok).slice(0, 200));
    });

    // ---------------------------------------------------------------- S3 ---
    await check('S3 stream gate runs escrow.checkQuota: refusal carries limit and hint', async () => {
        const prev = escrow.checkQuota;
        escrow.checkQuota = () => ({ allowed: false, used: 2, limit: 2, retryAfterSeconds: 9 });
        try {
            const r = await stream.enqueue('k8-quota', { task: 'x' });
            assert(r && r.error === 'quota_exceeded' && r.code === 'ESCROW_LIMIT' && r.limit === 2 && r.retryAfterSeconds === 9,
                'quota refusal shape: ' + JSON.stringify(r));
        } finally {
            escrow.checkQuota = prev;
        }
    });

    // ---------------------------------------------------------------- S4 ---
    await check('S4 stream approval uses the real Escrow API and burns once', async () => {
        const proto = escrow.Escrow.prototype;
        const realNeeds = proto.needsApproval;
        proto.needsApproval = function (op) { return op === 'complete'; };
        try {
            const pending = await stream.complete('w_k8_missing', { ok: true });
            assert(pending && pending.error === 'escrow_pending' && pending.code === 'E_ESCROW_PENDING',
                'pending approval shape: ' + JSON.stringify(pending));
            assert(typeof pending.approvalId === 'string' && pending.approvalId.length > 0,
                'pending approval carried no approvalId: ' + JSON.stringify(pending));
            const signed = escrow.approve(pending.approvalId, 'k8-pin');
            assert(signed && signed.approved === true, 'approval did not sign: ' + JSON.stringify(signed));
            const passedGate = await stream.complete('w_k8_missing', { ok: true }, { approvalId: pending.approvalId });
            assert(passedGate && passedGate.code === 'NOT_FOUND',
                'approved call did not reach the post-gate NOT_FOUND: ' + JSON.stringify(passedGate));
            const replay = await stream.complete('w_k8_missing', { ok: true }, { approvalId: pending.approvalId });
            assert(replay && replay.code === 'E_ESCROW_PENDING',
                'a burnt approval was accepted again: ' + JSON.stringify(replay));
        } finally {
            proto.needsApproval = realNeeds;
        }
    });

    // ---------------------------------------------------------------- T1 ---
    await check('T1 tmp budget gate uses canSpend (frozen refuses, control works, broken fails closed)', async () => {
        const out = runChild(`
const fs = require('fs'), path = require('path'), os = require('os');
const ROOT = ${JSON.stringify(ROOT)};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-k8-tmp-'));
process.chdir(dir);
process.env.VANT_TMP_ROOT = path.join(dir, 'models');
process.env.VANT_BRAIN = '';
process.env.VANT_GATE_QUIET = '1';
const tmp = require(ROOT + '/lib/tmp');
const sandbox = require(ROOT + '/lib/sandbox');
sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canDelete: true });
const out = {};
(async () => {
  const space = new tmp.TmpSpace({ name: 'workspace', secured: false });
  let calls = [];
  global._escrow = { canSpend: (id, amt) => { calls.push([id, amt]); return { allowed: false, reason: 'budget_exceeded' }; } };
  for (const op of ['put', 'delete']) {
    try { await space[op]('k8.txt', 'hello'); out[op + 'Frozen'] = 'NO_THROW'; }
    catch (e) { out[op + 'Frozen'] = e.code || 'RAW'; }
  }
  out.calls = calls;
  global._escrow = { canSpend: () => ({ allowed: true }) };
  const put = await space.put('k8.txt', 'hello');
  const got = await space.get('k8.txt');
  const del = await space.delete('k8.txt');
  out.control = { put: put && put.saved, got: got && got.content, del: del && del.deleted };
  global._escrow = {};
  try { await space.put('k8.txt', 'hello'); out.broken = 'NO_THROW'; }
  catch (e) { out.broken = e.code || 'RAW'; }
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('K8JSON ' + JSON.stringify(out));
})().catch(e => { console.error('FATAL ' + (e && e.stack)); process.exit(1); });
`);
        assert(out.putFrozen === 'BUDGET_INSUFFICIENT' && out.deleteFrozen === 'BUDGET_INSUFFICIENT',
            'frozen budget did not refuse put/delete: ' + JSON.stringify(out));
        assert(out.calls.length === 2 && out.calls.every((c) => c[0] === 'tmp:workspace' && c[1] === 1),
            'canSpend was not asked with the tmp budget key: ' + JSON.stringify(out.calls));
        assert(out.control.put === 'k8.txt' && out.control.got === 'hello' && out.control.del === 'k8.txt',
            'CONTROL: normal tmp round-trip broke: ' + JSON.stringify(out.control));
        assert(out.broken === 'BUDGET_INSUFFICIENT', 'unusable escrow layer did not fail closed: ' + out.broken);
    });

    // ---------------------------------------------------------------- H1 ---
    await check('H1 shell.exec budget gate uses canSpend and real hold/release ids', async () => {
        const out = runChild(`
const fs = require('fs'), path = require('path'), os = require('os');
const ROOT = ${JSON.stringify(ROOT)};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-k8-shell-'));
process.chdir(dir);
const sudo = require(ROOT + '/lib/sudo');
sudo.can = () => true;
const audit = require(ROOT + '/lib/audit');
audit.log = () => {}; audit.info = () => {}; audit.warn = () => {};
const sandbox = require(ROOT + '/lib/sandbox');
sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canExec: true });
global._sandbox = sandbox.defaultSandbox;
global._qos = { canProceed: () => true };
const lock = require(ROOT + '/lib/brain-lock');
lock.acquireBrainLock = async () => 'tok';
lock.releaseBrainLock = () => {};
const shell = require(ROOT + '/lib/shell');
const out = {};
(async () => {
  let holds = 0, releases = 0, checks = 0;
  global._escrow = {
    canSpend: (id, amt) => { checks++; out.spendKey = id; out.spendAmount = amt; return { allowed: false, reason: 'budget_exceeded' }; },
    hold: () => { holds++; return { held: true, holdId: 'h' }; },
    release: () => { releases++; }
  };
  try { await shell.exec('echo k8-probe', { timeout: 5000 }); out.frozen = 'NO_THROW'; }
  catch (e) { out.frozen = e.code || 'RAW'; }
  out.frozenCounts = { checks, holds, releases };
  global._escrow = {
    canSpend: () => ({ allowed: true }),
    hold: (id) => { holds++; out.heldId = id; return { held: true, holdId: id }; },
    release: (id) => { releases++; out.releasedId = id; }
  };
  const ctrl = await shell.exec('echo k8-ok', { timeout: 5000 });
  out.control = { code: ctrl.code, stdout: String(ctrl.stdout).trim() };
  out.allowedCounts = { holds, releases };
  global._escrow = { hold: () => ({ held: true }) };
  try { await shell.exec('echo k8-broken', { timeout: 5000 }); out.broken = 'NO_THROW'; }
  catch (e) { out.broken = e.code || 'RAW'; }
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('K8JSON ' + JSON.stringify(out));
})().catch(e => { console.error('FATAL ' + (e && e.stack)); process.exit(1); });
`);
        assert(out.frozen === 'SANDBOX_BUDGET_EXCEEDED',
            'frozen budget did not refuse shell.exec: ' + JSON.stringify(out));
        assert(out.spendKey === 'exec' && out.spendAmount === 1,
            'canSpend was not asked for the exec budget: ' + JSON.stringify(out));
        assert(out.frozenCounts.holds === 0 && out.frozenCounts.releases === 0,
            'frozen budget still took a hold: ' + JSON.stringify(out.frozenCounts));
        assert(out.control.code === 0 && out.control.stdout === 'k8-ok',
            'CONTROL: normal exec broke: ' + JSON.stringify(out.control));
        assert(out.allowedCounts.holds === 1 && out.allowedCounts.releases === 1,
            'normal exec did not hold/release once: ' + JSON.stringify(out.allowedCounts));
        assert(out.heldId && out.releasedId === out.heldId,
            'release used a different id than hold: ' + JSON.stringify({ held: out.heldId, released: out.releasedId }));
        assert(out.broken === 'SANDBOX_BUDGET_EXCEEDED',
            'unusable escrow layer did not fail closed: ' + out.broken);
    });

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('SUITE CRASH:', e && e.stack);
    process.exit(1);
});
