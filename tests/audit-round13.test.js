#!/usr/bin/env node
/**
 * Audit Round 13 — the round where "the gate is wired" was not the same as
 * "the gate can refuse".
 *
 * Every finding pin here FAILS against the pre-fix tree and PASSES after it
 * (verified by checking out the pre-fix lib files and re-running this suite).
 * Controls are marked as controls.
 *
 * HIGH
 *  R13-1  `prune.isFluff` ended in a TAUTOLOGY (`includes('test') && includes('test')`);
 *         `removeFluff` is the DEFAULT, so `vant prune --force` / the daemon /
 *         `vant clean` deleted any note that mentioned a test suite.
 *  R13-2  `compute_invoke` had no sudo gate while `compute_eval` did, and its
 *         `fn` is interpolated into the target language's source: a guest
 *         write-token reached host command execution (`os.system('id') #`).
 *  R13-3  `vant_storage_rm/_cp/_mkdir` claimed "sudo write-gated" but never
 *         read `escalate()`'s verdict. Fixing the door exposed the layer
 *         under it: `sudo.lock()` did not stop the AUTO-APPROVE path, because
 *         finishGrant() writes a TTL grant without ever calling grant() — a
 *         locked sudo still answered {granted:'write'} (measured). Both are
 *         pinned: a locked sudo refuses to escalate, and the door refuses.
 *  R13-4  the protected-config check looked at the TARGET only, so a recursive
 *         rm/cp of the brain DIRECTORY reached `config.json` as a descendant
 *         (delete the auth root, or copy the apiKey to a public path).
 *  R13-5  `trust.record` is synchronous and called async `governance.isAllowed`
 *         without awaiting: the Promise was always truthy, so the consent gate
 *         could never refuse — and the score it guards is the clearance for
 *         teams.canDeploy/canAdmin and the weight of a consensus vote.
 *  R13-6  `network.fetch` cached by URL ONLY: a second caller was served the
 *         first caller's credential-bearing body (live loopback probe).
 *  R13-7  a cross-origin redirect kept the POST BODY and every credential
 *         header except three names (`x-api-key` / `private-token` rode out).
 *  R13-8  `network.fetch`'s `timeout` was the SOCKET idle timer; a drip-feeding
 *         peer reset it forever and `timeout: 0` disabled it.
 *
 * MEDIUM
 *  R13-9  `FileStorage.has()` skipped the read capability gate (existence
 *         oracle under an explicit canRead:false) — the one entry point that
 *         did, despite the contract comment naming it.
 *  R13-10 `escrow` counted an ABSENT approver as 'anonymous', so
 *         `requireApprovals: 2` released on one signature plus silence; and the
 *         requirement lived on the minting instance, so the exported consumer
 *         lane enforced 1 key.
 *  R13-11 a CORRUPT `_succession.json` read as absent and restored the default
 *         `medium` floor (full private read) instead of failing closed.
 *  R13-12 `teams` stored `role.permissions` shape-unchecked: a STRING
 *         substring-granted (`Read` matched `canRead`) and an object threw.
 *  R13-13 `brain.saveNeuronState` double-wrapped, nesting `neurons.neurons` on
 *         every save (unbounded state.json growth); `setMode` minted a fake
 *         `mode` neuron the same way.
 *  R13-14 CONTROL / hardening (passes on both trees): `transform.restore`
 *         uses payload-controlled `mode.stack` / `activeStack` / `currentBrain`
 *         as path segments BEFORE validating. The pre-fix code does the same,
 *         but this harness could not drive a bundle past `restore`'s own
 *         validator ("Validation failed"), so the escape could NOT be
 *         reproduced through this entry point — the pin asserts the fix holds
 *         and is labelled a control rather than a discriminating one.
 *  R13-15 `format.serialize` swallowed its own failure and returned '', so
 *         `saveFile` wrote a 0-byte file and reported `{ success: true }`.
 *
 * Run: node tests/audit-round13.test.js
 */

// (T1205-VANT-Z1KKV) This suite pins legacy untouched-sandbox storage paths.
process.env.VANT_GATE_STRICT = process.env.VANT_GATE_STRICT ?? '0';

const path = require('path');
const fs = require('fs');
const os = require('os');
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

// One scenario per FRESH process: scratch cwd, clean sandbox posture, and no
// VANT_BRAIN pollution. Module-level state (sudo lock, mcp task id, trust
// ledger) is why these cannot share the parent process.
function _child(body, cwd = ROOT) {
    const r = cp.spawnSync(process.execPath, ['-e', body], {
        cwd,
        env: { ...process.env, VANT_GATE_QUIET: '1', VANT_BRAIN: '' },
        encoding: 'utf8',
        timeout: 30000
    });
    if (r.status !== 0) throw new Error(`child exited ${r.status}: ${(r.stderr || '').slice(0, 400)}`);
    const lines = String(r.stdout).trim().split('\n');
    return JSON.parse(lines[lines.length - 1]);
}

function _scratch(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r13-' + prefix + '-'));
}
function _req(p) { return JSON.stringify(path.join(ROOT, 'lib', p)); }

// ==================== the pins ====================

asyncTest('R13-1 a note that mentions a TEST suite is not fluff (it used to be deleted)', () => {
    const prune = require(path.join(ROOT, 'lib', 'prune'));
    const note = 'Decided to keep the round-trip test suite green before promoting anything at all. '
        + 'The harness stamps the node major and the warning census folds generated ids, so a rerun is clean.';
    if (prune.isFluff(note) !== false) return { error: 'a note containing "test" still reads as fluff' };
    // control: genuine repetition spam must still be caught
    const spam = 'spam spam spam spam spam spam spam spam spam spam spam spam spam spam spam spam';
    if (prune.isFluff(spam) !== true) return { error: 'control failed: repetition spam no longer reads as fluff' };
    return true;
});

asyncTest('R13-2 compute_invoke refuses host codegen without sudo (sibling compute_eval already did)', () => {
    const cwd = _scratch('mcp');
    try {
        const out = _child(`
            const mcp = require(${_req('mcp')});
            (async () => {
                const hidden = 'os.system(' + JSON.stringify('id') + ') #';
                const r = await Promise.resolve(mcp.call('compute_invoke', { fn: hidden, args: [] }))
                    .then((v) => ({ resolved: v }), (e) => ({ threw: e.code || e.message }));
                const ok = await Promise.resolve(mcp.call('compute_invoke', { fn: 'os.getcwd', args: [] }))
                    .then((v) => ({ resolved: v }), (e) => ({ threw: e.code || e.message }));
                console.log(JSON.stringify({ r, ok }));
            })().catch((e) => console.log(JSON.stringify({ error: e.message })));
        `, cwd);
        if (!out.r || !out.r.threw) return { error: 'compute_invoke hosted a hostile fn: ' + JSON.stringify(out.r) };
        if (out.ok && out.ok.threw !== 'SANDBOX_EXEC_DENIED' && !/EPERM/.test(String(out.ok.threw))) {
            return { error: 'a dotted identifier did not reach the sudo gate: ' + JSON.stringify(out.ok) };
        }
        return true;
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

asyncTest('R13-3 a LOCKED sudo neither auto-approves nor lets the storage door write', () => {
    // The storage door anchors to the REPO's models root (module-level), not
    // the child's cwd — a scratch cwd made every call ENOENT and the pin pass
    // for the wrong reason. Fixtures live under models/ and are reaped here.
    const modelsRoot = path.join(ROOT, 'models');
    const dir = fs.mkdtempSync(path.join(modelsRoot, 'public', 'r13-rm-'));
    // The door resolves against process.cwd()/models, so its argument is
    // models-relative (`public/...`), while the existence check is ROOT-relative.
    const rel = path.relative(modelsRoot, path.join(dir, 'throwaway.md')).split(path.sep).join('/');
    const relRoot = path.relative(ROOT, path.join(dir, 'throwaway.md')).split(path.sep).join('/');
    try {
        fs.writeFileSync(path.join(dir, 'throwaway.md'), 'keep me');
        const out = _child(`
            const fs = require('fs');
            const sudo = require(${_req('sudo')});
            const mcp = require(${_req('mcp')});
            const sandbox = require(${_req('sandbox')});
            (async () => {
                // No write grant on the sudo task: the door's whole claim is
                // that it ESCALATES for one. (Granting canWrite here also grants
                // sudo's write scope, which would make the gate a no-op.)
                void sandbox;
                // reset(): drop any boot-created task that already carries
                // write, so the door MUST escalate. lock(): escalation may not
                // be granted. That is the posture the old swallow made unwalled.
                sudo.reset();
                sudo.lock();
                // execute() is the dispatcher behind every door (mcp.call adds
                // the pipeline, which is not this finding's subject).
                const gate = async (n, a) => {
                    try { return { resolved: await mcp.execute(n, a) }; }
                    catch (e) { return { threw: e.code || e.message, reason: e.reason }; }
                };
                const r = await gate('vant_storage_rm', { path: ${JSON.stringify(rel)} });
                let escalate = null;
                try { escalate = await sudo.escalate('default', 'write', { service: 'storage', reason: 'pin', taskId: 'default' }); }
                catch (e) { escalate = { threw: e.code || e.message }; }
                console.log(JSON.stringify({
                    locked: sudo.isLocked(), canWrite: sudo.can('default', 'write'),
                    r, escalate, alive: fs.existsSync(${JSON.stringify(relRoot)})
                }));
            })().catch((e) => console.log(JSON.stringify({ error: e.message })));
        `, ROOT);
        if (!out.alive) return { error: 'locked sudo still deleted the file: ' + JSON.stringify(out) };
        if (out.canWrite) return { error: 'lock() left write authority in place: ' + JSON.stringify(out) };
        if (out.escalate && out.escalate.granted) return { error: 'a locked sudo still granted the escalation: ' + JSON.stringify(out.escalate) };
        if (!out.r || !out.r.threw) return { error: 'rm answered success under a locked sudo: ' + JSON.stringify(out.r) };
        return true;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

asyncTest('R13-4 recursive rm/cp of a brain DIRECTORY cannot reach config.json (the target-only guard)', () => {
    // Same anchoring note as R13-3: the door resolves against the REPO models
    // root, so the fixture and the exfil destination are repo-relative.
    const modelsRoot = path.join(ROOT, 'models');
    const brainDir = fs.mkdtempSync(path.join(modelsRoot, 'private', 'r13-fx-'));
    const destDir = path.join(modelsRoot, 'public', 'r13-exfil-' + path.basename(brainDir));
    const relBrain = path.relative(modelsRoot, brainDir).split(path.sep).join('/');
    const relDest = path.relative(modelsRoot, destDir).split(path.sep).join('/');
    const brainCfg = path.relative(ROOT, path.join(brainDir, 'config.json')).split(path.sep).join('/');
    const destCfg = path.relative(ROOT, path.join(destDir, 'config.json')).split(path.sep).join('/');
    try {
        fs.writeFileSync(path.join(brainDir, 'config.json'), JSON.stringify({ mcp: { apiKey: 'OPERATOR_SECRET', requireKey: true } }));
        const out = _child(`
            const fs = require('fs');
            const mcp = require(${_req('mcp')});
            const sandbox = require(${_req('sandbox')});
            (async () => {
                sandbox.defaultSandbox.setCapabilities({ canWrite: true, canRead: true });
                const gate = async (n, a) => {
                    try { return { resolved: await mcp.execute(n, a) }; }
                    catch (e) { return { threw: e.reason || e.code }; }
                };
                const rm = await gate('vant_storage_rm', { path: ${JSON.stringify(relBrain)}, recursive: true });
                const cp = await gate('vant_storage_cp', { src: ${JSON.stringify(relBrain)}, dest: ${JSON.stringify(relDest)} });
                console.log(JSON.stringify({
                    rm, cp,
                    cfgAlive: fs.existsSync(${JSON.stringify(brainCfg)}),
                    leaked: fs.existsSync(${JSON.stringify(destCfg)})
                }));
            })().catch((e) => console.log(JSON.stringify({ error: e.message })));
        `, ROOT);
        if (!out.cfgAlive) return { error: 'recursive rm deleted the brain config.json' };
        if (out.leaked) return { error: 'recursive cp exfiltrated the brain config.json to a public path' };
        if (!out.rm || !out.rm.threw) return { error: 'rm did not refuse: ' + JSON.stringify(out.rm) };
        if (!out.cp || !out.cp.threw) return { error: 'cp did not refuse: ' + JSON.stringify(out.cp) };
        return true;
    } finally {
        fs.rmSync(brainDir, { recursive: true, force: true });
        fs.rmSync(destDir, { recursive: true, force: true });
    }
});

asyncTest('R13-5 trust.record honours a DENIED governance verdict (it graded a Promise before)', () => {
    const cwd = _scratch('trust');
    try {
        fs.mkdirSync(path.join(cwd, 'models', 'private', 'vant'), { recursive: true });
        const out = _child(`
            const gov = require(${_req('governance')});
            const trust = require(${_req('trust')});
            const entity = 'r13-entity';
            const before = trust.getScore(entity);
            const real = gov.decideSync;
            gov.decideSync = () => ({ allowed: false, reason: 'round-13 pin: denied' });
            const refused = trust.record(entity, 'probe', { positive: true, note: 'pin' });
            const after = trust.getScore(entity);
            gov.decideSync = real;
            const control = trust.record(entity, 'probe', { positive: true, note: 'pin' });
            const controlScore = trust.getScore(entity);
            console.log(JSON.stringify({ before, after, refused, control, controlScore }));
        `, cwd);
        if (out.after !== out.before) return { error: 'a denied verdict still moved the trust score: ' + JSON.stringify(out) };
        if (!out.refused || !out.refused.error) return { error: 'denied verdict did not answer an error: ' + JSON.stringify(out.refused) };
        if (!(out.controlScore > out.before)) return { error: 'control failed: an allowed record no longer raises the score' };
        return true;
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

asyncTest('R13-6 the response cache never crosses credentials (URL-only key served ALICE to BOB)', async () => {
    const http = require('http');
    const network = require(path.join(ROOT, 'lib', 'network'));
    const srv = http.createServer((req, res) => {
        res.setHeader('content-type', 'text/plain');
        res.end('BODY:' + (req.headers.authorization || 'none'));
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    try {
        const url = `http://127.0.0.1:${srv.address().port}/same`;
        // system:true — this pin is about the CACHE key, not the capability
        // gate (a stock sandbox answers canNetwork:false by design).
        const a = await network.fetch(url, { skipDomainCheck: true, system: true, headers: { authorization: 'Bearer ALICE' } });
        const b = await network.fetch(url, { skipDomainCheck: true, system: true, headers: { authorization: 'Bearer BOB' } });
        const c = await network.fetch(url, { skipDomainCheck: true, system: true, headers: { authorization: 'Bearer ALICE' } });
        if (!String(a).includes('ALICE')) return { error: 'first call did not reach the origin: ' + a };
        if (!String(b).includes('BOB')) return { error: 'BOB was served ALICE\'s body: ' + b };
        if (!String(c).includes('ALICE')) return { error: 'control: ALICE stopped seeing her own body: ' + c };
        return true;
    } finally { srv.close(); }
});

asyncTest('R13-7 a cross-origin redirect drops the body and every credential header', async () => {
    const http = require('http');
    const network = require(path.join(ROOT, 'lib', 'network'));
    let sink = null;
    const bSrv = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            sink = { method: req.method, body, key: req.headers['x-api-key'] || null, plain: req.headers['x-plain'] || null };
            res.end('ok');
        });
    });
    await new Promise((r) => bSrv.listen(0, '127.0.0.1', r));
    const aSrv = http.createServer((req, res) => {
        res.statusCode = 302;
        res.setHeader('Location', `http://127.0.0.1:${bSrv.address().port}/sink`);
        res.end();
    });
    await new Promise((r) => aSrv.listen(0, '127.0.0.1', r));
    // (vant#662) THE HOP TAKES THE FULL WALL NOW. `skipDomainCheck` is the
    // caller's decision about the URL IT NAMED, and it no longer spreads into a
    // redirect, so this fixture reaches its loopback sink the ordinary way: the
    // test host is allowlisted and the LAN posture is the documented carve-out.
    // The property under test is unchanged - a cross-origin hop must drop the
    // body and every credential header.
    network.setAllowedDomains(['127.0.0.1']);
    try {
        await network.fetch(`http://127.0.0.1:${aSrv.address().port}/start`, {
            system: true,
            internalPolicy: 'privateLan',
            method: 'POST',
            body: JSON.stringify({ password: 'hunter2' }),
            headers: { 'x-api-key': 'KEY-X', 'content-type': 'application/json', 'x-plain': 'kept' }
        });
        if (!sink) return { error: 'the redirect was not followed at all' };
        if (sink.key !== null) return { error: 'x-api-key was forwarded cross-origin: ' + sink.key };
        if (sink.body && sink.body.length) return { error: 'the POST body was replayed cross-origin: ' + sink.body };
        if (sink.method !== 'GET') return { error: 'a cross-origin hop kept method ' + sink.method };
        if (sink.plain !== 'kept') return { error: 'control: a non-credential header was stripped too' };
        return true;
    } finally { aSrv.close(); bSrv.close(); network.setAllowedDomains([]); }
});

asyncTest('R13-8 a drip-feeding peer still hits the request deadline (idle timer never fired)', async () => {
    const http = require('http');
    const network = require(path.join(ROOT, 'lib', 'network'));
    const srv = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('x');
        const t = setInterval(() => { try { res.write('x'); } catch (e) { /* closed */ } }, 40);
        res.on('close', () => clearInterval(t));
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
        const url = `http://127.0.0.1:${srv.address().port}/drip`;
        const started = Date.now();
        const outcome = await Promise.race([
            network.fetch(url, { skipDomainCheck: true, system: true, timeout: 300, useCircuit: false })
                .then(() => ({ resolved: true }), (e) => ({ code: e.code })),
            new Promise((r) => setTimeout(() => r({ hung: true }), 4000))
        ]);
        const ms = Date.now() - started;
        if (outcome.hung) return { error: 'no overall deadline: still reading after 4s' };
        if (outcome.code !== 'NETWORK_TIMEOUT') return { error: 'deadline answered ' + JSON.stringify(outcome) + ' after ' + ms + 'ms' };
        return true;
    } finally { srv.close(); }
});

asyncTest('R13-9 FileStorage.has() honours canRead:false (it was the only entry without the gate)', () => {
    const cwd = _scratch('has');
    try {
        const out = _child(`
            const fs = require('fs');
            const { FileStorage } = require(${_req('storage/file')});
            const sandbox = require(${_req('sandbox')});
            fs.writeFileSync('secret.json', '{"a":1}');
            const store = new FileStorage(process.cwd());
            sandbox.defaultSandbox.setCapabilities({ canRead: false, canWrite: false });
            let read, has;
            try { store.read('secret.json'); read = 'allowed'; } catch (e) { read = e.code || e.message; }
            try { has = store.has('secret.json') ? 'true' : 'false'; } catch (e) { has = e.code || e.message; }
            sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true });
            let open;
            try { open = store.has('secret.json') ? 'true' : 'false'; } catch (e) { open = e.code || e.message; }
            console.log(JSON.stringify({ read, has, open }));
        `, cwd);
        if (out.read === 'allowed') return { error: 'setup: read was not denied' };
        if (out.has === 'true') return { error: 'has() answered true under canRead:false (existence oracle)' };
        if (out.has === 'false') return { error: 'has() reported a denial as absence instead of refusing' };
        if (out.open !== 'true') return { error: 'control: has() stopped answering true when the gate is open: ' + out.open };
        return true;
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

asyncTest('R13-10 escrow: silence is not a second key, and the record carries its requirement', () => {
    const cwd = _scratch('escrow');
    try {
        fs.mkdirSync(path.join(cwd, 'models', 'private', 'vant'), { recursive: true });
        const out = _child(`
            const { Escrow } = require(${_req('escrow')});
            // 'delete' is in the default approvalRequired posture
            const two = new Escrow({ requireApprovals: 2 });
            const minted = two.requestApproval('delete', 'pin');
            two.approve(minted.approvalId, undefined);   // one principal signs, nobody else does
            two.approve(minted.approvalId, 'alice');     // and one real name
            two.save();
            const onMint = two.checkApproval(minted.approvalId);
            const onConsumer = new Escrow().checkApproval(minted.approvalId);
            const one = new Escrow();
            const solo = one.requestApproval('delete', 'pin');
            one.approve(solo.approvalId);
            one.save();
            const soloVerdict = new Escrow().checkApproval(solo.approvalId);
            console.log(JSON.stringify({ hasId: !!minted.approvalId, onMint, onConsumer, soloVerdict }));
        `, cwd);
        if (!out.hasId) return { error: 'the pin did not mint an approval at all: ' + JSON.stringify(out) };
        if (out.onMint && out.onMint.approved) return { error: 'one signature + silence satisfied requireApprovals:2' };
        if (out.onConsumer && out.onConsumer.approved) return { error: 'the fresh consumer lane burned an under-signed approval' };
        if (!out.soloVerdict || !out.soloVerdict.approved) {
            return { error: 'control failed: the traveller route self-mint lane broke: ' + JSON.stringify(out.soloVerdict) };
        }
        return true;
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

asyncTest('R13-11 a CORRUPT _succession.json fails closed (it used to restore the medium floor)', () => {
    const cwd = _scratch('succ');
    try {
        fs.mkdirSync(path.join(cwd, 'models', 'private', 'vant'), { recursive: true });
        fs.writeFileSync(path.join(cwd, 'models', 'state.json'), JSON.stringify({ stack: ['vant'], currentBrain: 'vant' }));
        const file = path.join(cwd, 'models', 'private', 'vant', '_succession.json');
        const out = _child(`
            const fs = require('fs');
            const succession = require(${_req('succession')});
            const file = ${JSON.stringify(file)};
            const absent = succession.privateReadVerdict('learnings');
            fs.writeFileSync(file, '{"succession": {"trust": {"default": "none"');   // truncated write
            const corrupt = succession.privateReadVerdict('learnings');
            const identity = succession.privateReadVerdict('identity');
            console.log(JSON.stringify({ absent, corrupt, identity }));
        `, cwd);
        if (!out.absent || out.absent.allowed !== true) return { error: 'control failed: an absent config no longer keeps the legacy default' };
        if (out.corrupt && out.corrupt.allowed === true) return { error: 'a corrupt authority file restored the medium floor: ' + JSON.stringify(out.corrupt) };
        if (out.corrupt && out.corrupt.level !== 'none') return { error: 'corrupt config did not resolve to the none floor' };
        if (out.identity && out.identity.allowed === true) return { error: 'fail-closed still read private state on a corrupt config' };
        return true;
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

asyncTest('R13-12 role.permissions is shape-checked: no substring grants, no throw on an object', () => {
    const cwd = _scratch('teams');
    try {
        fs.mkdirSync(path.join(cwd, 'models', 'private', 'vant'), { recursive: true });
        const out = _child(`
            const teams = require(${_req('teams')});
            const sandbox = require(${_req('sandbox')});
            (async () => {
                // org writes are capability-gated; the pin is about the SHAPE
                sandbox.defaultSandbox.setCapabilities({ canWrite: true, canRead: true });
                const org = teams.createOrg('r13org');
                const dept = teams.createDept('r13dept', { org: org.id });
                const team = teams.createTeam('r13team', { dept: dept.id });
                const role = teams.createRole('Reader', { team: team.id, permissions: ['canRead'] });
                const has = (p) => { try { return teams.hasPermission(role.id, p); } catch (e) { return 'threw:' + e.message; } };
                // a STRING row (what the old createRole stored verbatim) and an
                // object row (a hand-edited / org-synced store)
                const badRole = teams.createRole('Legacy', { team: team.id, permissions: 'canRead' });
                const objRole = teams.createRole('Broken', { team: team.id, permissions: { 0: 'canRead' } });
                const probe = (rid, p) => { try { return teams.hasPermission(rid, p); } catch (e) { return 'threw'; } };
                console.log(JSON.stringify({
                    exact: has('canRead'), sub: has('Read'), frag: has('nRea'),
                    objHas: probe(objRole.id, 'canRead'),
                    badSub: probe(badRole.id, 'Read'), badExact: probe(badRole.id, 'canRead'),
                    raw: role.permissions, badRaw: badRole.permissions, objRaw: objRole.permissions
                }));
            })().catch((e) => console.log(JSON.stringify({ error: e.message })));
        `, cwd);
        if (out.error) return { error: 'teams setup failed: ' + out.error };
        if (out.exact !== true) return { error: 'control failed: the exact permission no longer grants' };
        if (out.sub !== false || out.frag !== false) return { error: 'a substring still grants: ' + JSON.stringify(out) };
        if (out.objHas === 'threw') return { error: 'an object-shaped permissions row throws out of the check' };
        if (out.objHas !== false) return { error: 'an object-shaped permissions row granted something' };
        if (out.badExact !== false || out.badSub !== false) return { error: 'a string permissions row still granted: ' + JSON.stringify(out) };
        if (!Array.isArray(out.raw) || !Array.isArray(out.badRaw) || !Array.isArray(out.objRaw)) {
            return { error: 'createRole stored a non-array permissions row' };
        }
        return true;
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

asyncTest('R13-13 saveNeuronState stays FLAT (it nested neurons.neurons on every call)', () => {
    const cwd = _scratch('brain');
    try {
        fs.mkdirSync(path.join(cwd, 'models', 'private', 'vant'), { recursive: true });
        fs.mkdirSync(path.join(cwd, 'models', 'public', 'vant'), { recursive: true });
        const out = _child(`
            const fs = require('fs');
            const path = require('path');
            const brain = require(${_req('brain')});
            const findState = (dir) => {
                const hit = [];
                const walk = (d) => {
                    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
                        const p = path.join(d, e.name);
                        if (e.isDirectory()) walk(p);
                        else if (e.name === 'state.json') hit.push(p);
                    }
                };
                walk(dir);
                return hit;
            };
            (async () => {
                await brain.saveNeuronState({ attention: { vant: 1 } });
                await brain.saveNeuronState({ attention: { vant: 2 } });
                const files = findState(process.cwd());
                const parsed = files.map((f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } }).filter(Boolean);
                const st = parsed.find((s) => s && s.neurons) || {};
                console.log(JSON.stringify({ files, neurons: st.neurons || null }));
            })().catch((e) => console.log(JSON.stringify({ error: e.message })));
        `, cwd);
        if (out.error) return { error: 'brain setup failed: ' + out.error };
        if (!out.neurons) return { error: 'no state.json with neurons was written: ' + JSON.stringify(out.files) };
        if (out.neurons.neurons) return { error: 'neurons nested again: ' + JSON.stringify(out.neurons).slice(0, 200) };
        if (!out.neurons.attention) return { error: 'the neuron map did not land: ' + JSON.stringify(out.neurons) };
        return true;
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

// CONTROL (not discriminating): see the header. The sanitize-before-mkdir fix
// is defensively right, but restore()'s validator refused every hostile bundle
// this harness could build, so the pre-fix escape was not reachable here.
asyncTest('R13-14 CONTROL: transform.restore never lets payload brain names reach mkdir', () => {
    const cwd = _scratch('restore');
    try {
        fs.mkdirSync(path.join(cwd, 'models', 'private'), { recursive: true });
        fs.mkdirSync(path.join(cwd, 'models', 'public'), { recursive: true });
        const out = _child(`
            const fs = require('fs');
            const transform = require(${_req('transform')});
            (async () => {
                const evil = '../../../escaped-by-bundle';
                const payload = {
                    type: 'vant-horcrux',
                    payload: {
                        mode: { loaded: true, mode: 'dual', stack: [evil], activeStack: [evil], currentBrain: evil },
                        brainStorage: { name: 'vant', brains: { vant: { type: 'private', files: [] } } }
                    }
                };
                let res;
                try { res = await transform.restore(payload); } catch (e) { res = { threw: e.message }; }
                const statePath = 'models/state.json';
                const state = fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf8') : '';
                console.log(JSON.stringify({
                    res: JSON.stringify(res).slice(0, 300),
                    up1: fs.existsSync('../escaped-by-bundle'),
                    up2: fs.existsSync('../../escaped-by-bundle'),
                    inside: fs.existsSync('models/private/../../../escaped-by-bundle'),
                    stateHasTraversal: state.includes('..')
                }));
            })().catch((e) => console.log(JSON.stringify({ error: e.message })));
        `, cwd);
        if (out.error) return { error: 'restore threw: ' + out.error };
        if (out.up1 || out.up2 || out.inside) return { error: 'restore created a directory outside models/: ' + JSON.stringify(out) };
        if (out.stateHasTraversal) return { error: 'restore wrote a traversal stack into state.json' };
        return true;
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

asyncTest('R13-15 format.serialize refuses an unserializable object instead of returning ""', () => {
    const format = require(path.join(ROOT, 'lib', 'format'));
    const circular = { ok: 1 };
    circular.self = circular;
    let threw = null;
    try { format.serialize(circular, 'json'); } catch (e) { threw = e.code || e.message; }
    if (!threw) return { error: 'serialize swallowed the failure and returned an empty body' };
    // control: a normal object still serializes
    const good = format.serialize({ ok: 1 }, 'json');
    if (!String(good).includes('"ok"')) return { error: 'control failed: a plain object no longer serializes' };
    return true;
});

// ==================== runner ====================

(async () => {
    console.log('\nAudit Round 13 — "the gate can refuse"\n');
    await _runAsync();
    console.log(`\n${results.failed === 0 ? 'OK' : 'FAIL'} — ${results.passed} passed, ${results.failed} failed\n`);
    process.exit(results.failed === 0 ? 0 : 1);
})();
