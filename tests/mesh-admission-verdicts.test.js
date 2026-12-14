#!/usr/bin/env node
/**
 * Mesh admission + peer-verdict pins (vant#534, vant#537)
 *
 * #534 — RING ADMISSION IS NOT ONE RITE AT A TIME.
 * The host used to hold ONE `_admitHelloState` slot: a second `admit()` before
 * the first member's hello overwrote it, so the dropped ceremony could never be
 * acked. Admission is the mesh's trust boundary — a clobberable slot drops a
 * legitimate ceremony (denial of service) and can bind the wrong public key to
 * the wrong joiner.
 *
 * Pins in this suite:
 *   1. two admits for DIFFERENT joiners both open, with distinct tickets
 *   2. a second admit for the SAME joiner is refused E_ADMIT_IN_PROGRESS and
 *      the first ticket is NOT overwritten
 *   2b. two admits for the SAME joiner issued in the SAME TICK: exactly one
 *      opens, the other refuses (the slot is claimed before the first await)
 *   3. an abandoned ceremony expires on its TTL and frees the joiner name
 *   4. THE ANTI-CLOBBER PIN: with A and B both open, A's hello is still acked
 *      (pre-fix, B's admit had already replaced A's slot and A never acked)
 *   5. an expired ceremony cannot ack (TTL is enforced, not decorative)
 *   6. a hello with no open ceremony is ignored (the pass-68 rule, kept)
 *   7. a duplicate hello acks once (a ceremony is consumed by one hello)
 *
 * #537 — PEER VERDICTS SAY STALE / REVOKED / VERIFIED.
 * `vant mesh status` reported a row and a lastSeen; a revoked or silent peer
 * read like a healthy one. The report now carries `peerVerdicts` and the CLI
 * exits 2 when any peer is `revoked`.
 *
 * Pins in this suite:
 *   8. a pinned, unrevoked, fresh peer is `verified`
 *   9. a peer whose pinned key a revocation names is `revoked` (+ epoch), the
 *      worst verdict is `revoked`, and the section's exitCode is 2
 *  10. a peer with no pinned key is `stale` (fail-closed: not provable), and a
 *      peer silent past the presence TTL is `stale` (silent-past-ttl)
 *  11. the CLI exits 2 with a revoked peer in BOTH modes, and the JSON carries
 *      peerVerdicts; a clean install still exits 0
 *
 * Run: node tests/mesh-admission-verdicts.test.js
 */

const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

// A suite that writes protocol state must not write the operator's live brain.
require('./scratch-brain').scratchBrain('mesh-admit-' + Date.now().toString(36));
process.chdir(ROOT);

const results = { passed: 0, failed: 0 };
function test(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then(() => { results.passed++; console.log(`  ✓ ${name}`); })
        .catch((e) => { results.failed++; console.log(`  ✗ ${name}: ${e.message.split('\n')[0]}`); });
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

const genesis = require(path.join(ROOT, 'lib', 'genesis'));
const crewBusMod = require(path.join(ROOT, 'lib', 'crew-bus'));
const registry = require(path.join(ROOT, 'lib', 'node-registry'));
const agentKeys = require(path.join(ROOT, 'lib', 'agent-keys'));
const meshStatus = require(path.join(ROOT, 'lib', 'mesh-status'));
const stateStore = require(path.join(ROOT, 'lib', 'state-store'));
const secretStore = require(path.join(ROOT, 'lib', 'secret'));

const defaultBus = crewBusMod.default;
const BASE_PORT = 21000 + (process.pid % 20000);
// The ring secret the host admits with: env is the documented restart path
// (memory is set only by create/join, which this harness does not run).
process.env.VANT_MESH_SECRET = 'mesh-admit-pin-secret-0123456789';

function hello(joiner, agentId) {
    const handler = defaultBus._state.dispatchers.get('genesis.hello');
    if (!handler) throw new Error('no genesis.hello dispatcher installed');
    handler({ from: joiner, type: 'genesis.hello', payload: { joiner, agentId: agentId || joiner + '-a' } });
}

async function main() {
    console.log('\n🔐 MESH ADMISSION + PEER VERDICTS (vant#534 / #537)\n');

    // Boot the host bus and capture what the rite sends. The wire gates are
    // crew-bus's own and are pinned elsewhere; this harness grades the ceremony
    // state machine, so send/broadcast are recorded in-process.
    const sent = [];
    crewBusMod.configure({
        name: 'admit-host', port: BASE_PORT,
        secret: 'mesh-admit-pin-secret-0123456789', agentId: 'admit-host-a'
    });
    defaultBus.send = async (node, type, payload) => { sent.push({ node, type, payload }); return { ok: true }; };
    defaultBus.broadcast = async (type, payload) => { sent.push({ node: '*', type, payload }); return []; };

    // ---------- #534: the admission ceremony map ----------

    await test('#534 two admits for DIFFERENT joiners both open, distinct tickets', async () => {
        const [a, b] = await Promise.all([
            genesis.admit({ member: { name: 'joiner-a', agentId: 'joiner-a-a', port: BASE_PORT + 1 } }),
            genesis.admit({ member: { name: 'joiner-b', agentId: 'joiner-b-a', port: BASE_PORT + 2 } })
        ]);
        assert(a.ok && b.ok, 'both admits must succeed: ' + JSON.stringify([a.ok, b.ok, a.reason, b.reason]));
        assert(a.ticket && b.ticket && a.ticket.id !== b.ticket.id, 'tickets must be distinct: ' + JSON.stringify([a.ticket, b.ticket]));
        const open = genesis.admitCeremonies().open.map((c) => c.joiner).sort();
        assert(open.includes('joiner-a') && open.includes('joiner-b'),
            'both ceremonies must be open, got ' + JSON.stringify(open));
    });

    await test('#534 same joiner is refused E_ADMIT_IN_PROGRESS (first ticket not overwritten)', async () => {
        const first = genesis.admitCeremonies().open.find((c) => c.joiner === 'joiner-a');
        assert(first, 'joiner-a ceremony missing before the retry');
        const again = await genesis.admit({ member: { name: 'joiner-a', agentId: 'joiner-a-a', port: BASE_PORT + 1 } });
        assert(again.ok === false, 'a second rite for the same joiner must be refused');
        assert(again.code === 'E_ADMIT_IN_PROGRESS', 'typed code expected, got ' + JSON.stringify(again.code));
        assert(/admit_in_progress/.test(again.reason), 'reason must name the refusal: ' + again.reason);
        assert(again.ticket && again.ticket.id === first.id,
            'refusal must name the OPEN ticket, not replace it: ' + JSON.stringify([again.ticket, first]));
        const open = genesis.admitCeremonies().open.filter((c) => c.joiner === 'joiner-a');
        assert(open.length === 1 && open[0].id === first.id, 'the open ceremony was replaced: ' + JSON.stringify(open));
    });

    await test('#534 two admits for the SAME joiner in one tick: one opens, one refuses', async () => {
        // Force the SLOW path on purpose. With the ring secret in env, admit()
        // reached its `set()` before any await and a same-tick pair already
        // refused. With the secret in the store it must await the lookup - and
        // the ceremony used to be created only AFTER that await, so both calls
        // passed the guard and the second overwrote the first. The topology
        // below gives prevSecretTypes() a pair type to look up.
        stateStore.persist({
            moduleName: 'genesis',
            stateFile: 'state/genesis.json',
            data: { role: 'host', self: { name: 'admit-host', agentId: 'admit-host-a' }, peers: [{ name: 'pre-host' }] }
        });
        const prevSecret = process.env.VANT_MESH_SECRET;
        assert(typeof prevSecret === 'string' && prevSecret.length >= 16, 'the suite needs its ring secret in env first');
        await secretStore.set('mesh-admit-host-pre-host', prevSecret);
        delete process.env.VANT_MESH_SECRET;
        try {
            const member = { name: 'joiner-sametick', agentId: 'joiner-sametick-a', port: BASE_PORT + 6 };
            const [a, b] = await Promise.all([genesis.admit({ member }), genesis.admit({ member })]);
            const opened = [a, b].filter((r) => r && r.ok === true);
            const refused = [a, b].filter((r) => r && r.ok === false);
            assert(opened.length === 1,
                'exactly one same-tick admit must open, got ' + JSON.stringify([a.ok, b.ok, a.reason, b.reason]));
            assert(refused.length === 1 && refused[0].code === 'E_ADMIT_IN_PROGRESS',
                'the other must refuse E_ADMIT_IN_PROGRESS, got ' + JSON.stringify(refused[0] && refused[0].code));
            const open = genesis.admitCeremonies().open.filter((c) => c.joiner === 'joiner-sametick');
            assert(open.length === 1 && open[0].id === opened[0].ticket.id,
                'the open ceremony must be the winner, not a second one: ' + JSON.stringify(open));
        } finally {
            if (prevSecret === undefined) delete process.env.VANT_MESH_SECRET;
            else process.env.VANT_MESH_SECRET = prevSecret;
        }
    });

    await test('#534 ANTI-CLOBBER: hello for A still acks after B was admitted', async () => {
        // Pre-fix this was the defect: admitting B replaced A's slot, so A's
        // hello matched nothing and A never got a membership ack.
        sent.length = 0;
        hello('joiner-a');
        await wait(20);
        const acks = sent.filter((s) => s.type === 'genesis.ack');
        assert(acks.length === 1 && acks[0].node === 'joiner-a',
            'A must be acked exactly once, got ' + JSON.stringify(acks.map((a) => a.node)));
        const open = genesis.admitCeremonies().open.map((c) => c.joiner);
        assert(!open.includes('joiner-a'), 'A ceremony must close on its ack: ' + JSON.stringify(open));
        assert(open.includes('joiner-b'), 'B ceremony must still be open: ' + JSON.stringify(open));

        // B acks on its own hello — the second ceremony was never damaged.
        sent.length = 0;
        hello('joiner-b');
        await wait(20);
        const acksB = sent.filter((s) => s.type === 'genesis.ack');
        assert(acksB.length === 1 && acksB[0].node === 'joiner-b',
            'B must be acked once, got ' + JSON.stringify(acksB.map((a) => a.node)));
        const recent = genesis.admitCeremonies().recent.filter((c) => c.stage === 'accepted').map((c) => c.joiner);
        assert(recent.includes('joiner-a') && recent.includes('joiner-b'),
            'both rites must be recorded accepted: ' + JSON.stringify(recent));
    });

    await test('#534 a duplicate hello acks once (one ceremony, one hello)', async () => {
        const adm = await genesis.admit({ member: { name: 'joiner-dup', agentId: 'joiner-dup-a', port: BASE_PORT + 3 } });
        assert(adm.ok, 'admit failed: ' + adm.reason);
        sent.length = 0;
        hello('joiner-dup');
        hello('joiner-dup');
        await wait(20);
        const acks = sent.filter((s) => s.type === 'genesis.ack');
        assert(acks.length === 1, 'a second hello must not ack again, got ' + acks.length);
    });

    await test('#534 an abandoned ceremony expires and frees the joiner name', async () => {
        const first = await genesis.admit({ member: { name: 'joiner-ttl', agentId: 'joiner-ttl-a', port: BASE_PORT + 4, }, ttlMs: 5 });
        assert(first.ok, 'admit failed: ' + first.reason);
        await wait(25);
        const open = genesis.admitCeremonies().open.map((c) => c.joiner);
        assert(!open.includes('joiner-ttl'), 'expired ceremony still pins the name: ' + JSON.stringify(open));
        const again = await genesis.admit({ member: { name: 'joiner-ttl', agentId: 'joiner-ttl-a', port: BASE_PORT + 4 } });
        assert(again.ok, 'an expired ceremony must free the name: ' + again.reason);
        assert(again.ticket.id !== first.ticket.id, 'the new rite must carry a NEW ticket');
        const expired = genesis.admitCeremonies().recent.filter((c) => c.joiner === 'joiner-ttl' && c.stage === 'expired');
        assert(expired.length >= 1, 'the expiry must be recorded, not silent');
    });

    await test('#534 an EXPIRED ceremony cannot ack (TTL is enforced)', async () => {
        await genesis.admit({ member: { name: 'joiner-late', agentId: 'joiner-late-a', port: BASE_PORT + 5 }, ttlMs: 5 });
        await wait(25);
        sent.length = 0;
        hello('joiner-late');
        await wait(20);
        assert(sent.filter((s) => s.type === 'genesis.ack').length === 0,
            'a hello after the TTL must not be acked');
    });

    await test('#534 a hello with no open ceremony is ignored (pass-68 rule kept)', async () => {
        sent.length = 0;
        hello('rogue-node', 'rogue-a');
        await wait(20);
        assert(sent.filter((s) => s.type === 'genesis.ack').length === 0,
            'an unexpected joiner must not be acked');
    });

    // ---------- #537: peer verdicts ----------

    await test('#537 a pinned, unrevoked, fresh peer is verified', async () => {
        agentKeys.ensure('ver-peera');
        const reg = await registry.registerAsync({ id: 'ver-peera', name: 'ver-node', host: '127.0.0.1', port: BASE_PORT + 10, status: 'alive' });
        assert(reg && !reg.error, 'register failed: ' + JSON.stringify(reg));
        const pv = meshStatus.buildReport().peerVerdicts;
        assert(pv.error === undefined, 'verdicts degraded: ' + pv.error);
        const row = pv.peers.find((p) => p.id === 'ver-peera');
        assert(row, 'peer row missing: ' + JSON.stringify(pv.peers));
        assert(row.trust === 'verified', 'expected verified, got ' + JSON.stringify(row));
        assert(typeof row.fingerprint === 'string' && row.fingerprint.length === 16,
            'fingerprint must be a short public digest: ' + JSON.stringify(row.fingerprint));
        assert(row.revocation === 'none' && row.revocationEpoch === 0, 'no revocation expected: ' + JSON.stringify(row));
        assert(Number.isFinite(row.lastSeenMs), 'lastSeenMs missing: ' + JSON.stringify(row));
        assert(pv.counts.verified >= 1, 'verified count must include the peer');
    });

    await test('#537 a revocation naming the pinned key reads revoked, worst verdict revoked, exitCode 2', async () => {
        agentKeys.ensure('rev-issuer');
        agentKeys.ensure('rev-peera');
        await registry.registerAsync({ id: 'rev-peera', name: 'rev-node', host: '127.0.0.1', port: BASE_PORT + 11, status: 'alive' });
        const rec = agentKeys.revoke('rev-peera', { by: 'rev-issuer' });
        assert(rec && rec.epoch === 1, 'revocation not minted: ' + JSON.stringify(rec));
        const pv = meshStatus.buildReport().peerVerdicts;
        const row = pv.peers.find((p) => p.id === 'rev-peera');
        assert(row, 'revoked peer row missing');
        assert(row.trust === 'revoked', 'expected revoked, got ' + JSON.stringify(row));
        assert(row.revocation === 'revoked' && row.revocationEpoch === 1,
            'revocation must carry the epoch: ' + JSON.stringify(row));
        assert(row.reason === 'revoked-key', 'reason must name the cause: ' + row.reason);
        assert(pv.worst === 'revoked', 'worst verdict must be revoked: ' + pv.worst);
        assert(pv.exitCode === 2, 'the section exitCode must be 2: ' + pv.exitCode);
        const text = meshStatus.renderReport(meshStatus.buildReport());
        assert(/revoked-key/.test(text) && /worst: REVOKED/.test(text),
            'the human view must name the revoked peer and the worst verdict');
    });

    await test('#537 a peer with no pinned key is stale (fail-closed), a silent peer is stale', async () => {
        await registry.registerAsync({ id: 'nokey-peera', name: 'nokey-node', host: '127.0.0.1', port: BASE_PORT + 12, status: 'alive' });
        await registry.registerAsync({ id: 'silent-peera', name: 'silent-node', host: '127.0.0.1', port: BASE_PORT + 13, status: 'alive' });
        agentKeys.ensure('silent-peera');
        // Simulate a peer silent for ten minutes: the registry row is the
        // in-memory record, so the clock is the only field to move.
        const silentRow = registry.get('silent-peera');
        assert(silentRow, 'silent peer row missing');
        silentRow.lastSeen = Date.now() - (10 * 60 * 1000);
        const pv = meshStatus.buildReport().peerVerdicts;
        const nokey = pv.peers.find((p) => p.id === 'nokey-peera');
        const silent = pv.peers.find((p) => p.id === 'silent-peera');
        assert(nokey && nokey.trust === 'stale' && nokey.reason === 'no-pinned-key',
            'an unpinned peer must read stale/no-pinned-key: ' + JSON.stringify(nokey));
        assert(silent && silent.trust === 'stale' && silent.reason === 'silent-past-ttl',
            'a silent peer must read stale/silent-past-ttl: ' + JSON.stringify(silent));
        assert(pv.counts.stale >= 2, 'stale count must include both: ' + pv.counts.stale);
    });

    // ---------- the CLI contract ----------

    await test('#537 CLI exits 2 with a revoked peer, 0 when clean (json + human)', async () => {
        const run = (args) => new Promise((resolve, reject) => {
            const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), 'mesh', 'status', ...args], { cwd: ROOT, env: process.env });
            let out = '', err = '';
            const timer = setTimeout(() => { child.kill(); reject(new Error('cli timeout')); }, 25000);
            child.stdout.on('data', (d) => { out += d; });
            child.stderr.on('data', (d) => { err += d; });
            child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
            child.on('error', reject);
        });
        const json = await run(['--json']);
        assert(json.code === 2, 'json mode must exit 2 with a revoked peer, got ' + json.code + ': ' + json.err.slice(0, 200));
        const parsed = JSON.parse(json.out.split('\n').filter((l) => !l.startsWith('[')).join('\n'));
        assert(parsed.peerVerdicts && parsed.peerVerdicts.worst === 'revoked',
            'json must carry the verdict section: ' + JSON.stringify(parsed.peerVerdicts && parsed.peerVerdicts.worst));
        assert(parsed.peerVerdicts.exitCode === 2, 'json exitCode must be 2');
        const human = await run([]);
        assert(human.code === 2, 'human mode must exit 2 too, got ' + human.code);
        assert(/REVOKED/.test(human.out), 'human mode must name the revoked verdict');
    });

    await test('#537 CLI still exits 0 when no peer is revoked (stale is not an error)', async () => {
        // Drop the revoked principal's row: the remaining peers are stale only.
        registry.unregister('rev-peera');
        const run = () => new Promise((resolve, reject) => {
            const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), 'mesh', 'status'], { cwd: ROOT, env: process.env });
            let out = '', err = '';
            const timer = setTimeout(() => { child.kill(); reject(new Error('cli timeout')); }, 25000);
            child.stdout.on('data', (d) => { out += d; });
            child.stderr.on('data', (d) => { err += d; });
            child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
            child.on('error', reject);
        });
        const r = await run();
        assert(r.code === 0, 'no revoked peer must exit 0, got ' + r.code + ': ' + r.err.slice(0, 200));
    });

    console.log(`\n  ${results.passed} passed, ${results.failed} failed\n`);
    process.exit(results.failed ? 1 : 0);
}

main().catch((e) => { console.error('FATAL:', e); process.exit(1); });
