#!/usr/bin/env node
/**
 * Mesh identity pins (the live four-node lab's findings)
 *
 * The lab (a host + three members over the signed crew bus) surfaced three
 * ways the identity path broke while every layer looked healthy:
 *
 *   1. A host that REUSES genesis state (a restart, so create() never runs)
 *      had no node-registry row for its OWN agent principal, so
 *      consensus.localvote refused the host's own ballot E_NOT_REGISTRY.
 *   2. A member threw away the host principal the admit ack carries, so
 *      agora-sync's vote identity binding resolved host -> node name and
 *      dropped every host ballot (fail-closed, but silent).
 *   3. That drop was a bare `return`: the asker could only report 'timeout',
 *      which is indistinguishable from a dead link.
 *
 * Run: node tests/genesis-mesh-identity.test.js
 */

const path = require('path');

// Explicit auto opt-in: this pin drives the shared-HMAC genesis mesh, not signature posture.
process.env.VANT_CREW_SIGNATURES = 'auto';
const ROOT = path.resolve(__dirname, '..');
// A live mesh may hold 4890-4903; derive a per-run base so this suite never
// fights the operator's install.
const BASE_PORT = 30000 + (process.pid % 5000);

const HOST_BRAIN = 'meshid-h-' + Date.now().toString(36);
const MEMBER_BRAIN = 'meshid-m-' + Date.now().toString(36);
const scratch = require('./scratch-brain');
scratch.scratchBrain(HOST_BRAIN);
scratch.scratchBrain(MEMBER_BRAIN);
process.env.VANT_BRAIN = HOST_BRAIN;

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
const agoraSync = require(path.join(ROOT, 'lib', 'agora-sync'));
const consensus = require(path.join(ROOT, 'lib', 'consensus'));
const registry = require(path.join(ROOT, 'lib', 'node-registry'));

// In-process stub: deliver across buses by NAME (no HTTP). The envelope gates
// are crew-bus's own and are pinned by genesis-ring.
const BUSES = {};
function wireBus(bus) {
    bus.send = async (nodeName, type, payload) => {
        const target = BUSES[nodeName];
        if (!target) throw new Error('Unknown crew node: ' + nodeName);
        const env = { event: 'crew.' + type, from: bus.status().name, type, payload, ts: Date.now(), nonce: Math.random() };
        const handler = target._state.dispatchers.get(type);
        if (handler) handler(env);
        return { ok: true, handlers: handler ? 1 : 0 };
    };
}

async function main() {
    console.log('\n🔗 MESH IDENTITY PINS (reused-host principal, ack principal, acked refusal)\n');

    const defaultBus = crewBusMod.default;
    const SECRET = 'mesh-identity-secret-0123456789abcdef';

    await test('admit() registers the HOST principal too — a reused host can cast its own ballot', async () => {
        process.env.VANT_MESH_SECRET = SECRET;
        crewBusMod.configure({ name: 'reuse-host', port: BASE_PORT, secret: SECRET, agentId: 'reuse-host-a' });
        await defaultBus.listen(BASE_PORT);
        assert(!registry.get('reuse-host-a'), 'precondition: the host principal was already registered');
        const r = await genesis.admit({ member: { name: 'reuse-member', agentId: 'reuse-member-a', port: BASE_PORT + 1 } });
        assert(r.ok, 'admit failed: ' + JSON.stringify(r));
        assert(registry.get('reuse-host-a'), 'admit did NOT register the host principal (create-only rule)');
        assert(registry.resolvePrincipal('reuse-host') === 'reuse-host-a',
            'resolvePrincipal(reuse-host) = ' + registry.resolvePrincipal('reuse-host'));
        assert(registry.get('reuse-member-a'), 'the member principal is missing');
        consensus.create('host-self-vote', { ballot: ['yes', 'no'], minQuorum: 1 });
        const v = await consensus.vote('host-self-vote', 'yes', 'reuse-host-a');
        assert(!v.error, 'the host\'s own ballot was refused: ' + JSON.stringify(v));
        delete process.env.VANT_MESH_SECRET;
    });

    await test('accept() learns the host principal from the ack (member on its own brain)', async () => {
        const { spawn } = require('child_process');
        const SHARED = 'mesh-identity-child-secret-0123456789';
        const HOST_PORT = BASE_PORT + 10;
        const MEMBER_PORT = BASE_PORT + 11;
        const script = (role) => `
require('${ROOT}/lib/sandbox.js').defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: true, canTrade: true });
const genesis = require('${ROOT}/lib/genesis');
const network = require('${ROOT}/lib/network');
try { network.setAllowedDomains(['127.0.0.1']); } catch (e) {}
(async () => {
  if ('${role}' === 'host') {
    const crewBus = require('${ROOT}/lib/crew-bus');
    crewBus.configure({ name: 'ring-host', port: ${HOST_PORT}, secret: '${SHARED}', agentId: 'host-a' });
    await crewBus.listen(${HOST_PORT});
    const adm = await genesis.admit({ member: { name: 'wire-member', agentId: 'wire-member-a', port: ${MEMBER_PORT} } });
    if (!adm.ok) throw new Error('admit failed: ' + adm.reason);
    console.log('HOST_ADMITTED:true');
    await new Promise((r) => setTimeout(r, 6000));
    await new Promise((r) => setTimeout(r, 150));
    process.exit(0);
  } else {
    const acc = await genesis.accept({
      host: 'ring-host', hostPort: ${HOST_PORT}, secret: '${SHARED}',
      name: 'wire-member', agentId: 'wire-member-a', port: ${MEMBER_PORT}, timeoutMs: 8000
    });
    console.log('MEMBER_ACKED:' + (acc.ok && acc.acked));
    console.log('MEMBER_HOST_AGENT:' + acc.hostAgent);
    const reg = require('${ROOT}/lib/node-registry');
    console.log('MEMBER_REGISTRY_HAS_HOST:' + !!reg.get('host-a'));
    console.log('MEMBER_RESOLVED:' + reg.resolvePrincipal('ring-host'));
    console.log('MEMBER_TOPO_HOST_AGENT:' + ((acc.topology && acc.topology.peers && acc.topology.peers[0] && acc.topology.peers[0].agentId) || 'null'));
    await new Promise((r) => setTimeout(r, 150));
    process.exit(acc.ok && acc.acked ? 0 : 1);
  }
})().catch((e) => { console.error('CHILD_FAIL:' + e.message); process.exit(1); });
`;
        const run = (role) => new Promise((resolve) => {
            const env = { ...process.env };
            env.VANT_MESH_SECRET = SHARED;
            // The member boots its OWN brain: a shared registry file would
            // hand it the host's row for free and hide the defect.
            if (role === 'member') env.VANT_BRAIN = MEMBER_BRAIN;
            else env.VANT_BRAIN = HOST_BRAIN;
            const child = spawn(process.execPath, ['-e', script(role)], { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
            let out = '';
            child.stdout.on('data', (d) => { out += d.toString(); });
            child.stderr.on('data', (d) => { out += d.toString(); });
            child.on('close', () => resolve(out));
        });
        const hostP = run('host');
        await wait(2500);
        const memberOut = await run('member');
        const hostOut = await hostP;
        assert(/HOST_ADMITTED:true/.test(hostOut), 'host did not admit: ' + hostOut.slice(-300));
        assert(/MEMBER_ACKED:true/.test(memberOut), 'member not acked: ' + memberOut.slice(-900));
        assert(/MEMBER_HOST_AGENT:host-a/.test(memberOut), 'accept dropped the acked host principal: ' + memberOut.slice(-900));
        assert(/MEMBER_REGISTRY_HAS_HOST:true/.test(memberOut), 'the host principal never reached the member registry: ' + memberOut.slice(-900));
        assert(/MEMBER_RESOLVED:host-a/.test(memberOut),
            'resolvePrincipal(ring-host) did not resolve the host agent: ' + memberOut.slice(-900));
        assert(/MEMBER_TOPO_HOST_AGENT:host-a/.test(memberOut), 'topology lost the host principal: ' + memberOut.slice(-900));
    });

    await test('a ballot claiming a principal the sender is not bound to is REFUSED and never counted', async () => {
        // The refusal is deliberately SILENT on the wire (the owner is not a
        // vote oracle for a peer probing principal bindings) — agora-distributed
        // pins that. What this pin adds is the fail-closed half at the decision
        // point: nothing lands in the ledger.
        const asker = crewBusMod.createBus();
        const target = crewBusMod.createBus();
        asker.configure({ name: 'asker-node', port: BASE_PORT + 20, secret: SECRET, agentId: 'impostor-a' });
        target.configure({ name: 'target-node', port: BASE_PORT + 21, secret: SECRET, agentId: 'target-a' });
        BUSES['asker-node'] = asker;
        BUSES['target-node'] = target;
        wireBus(asker);
        wireBus(target);
        target.registerNode({ name: 'asker-node', url: 'http://127.0.0.1:' + (BASE_PORT + 20), secret: SECRET });
        agoraSync.install(asker);
        agoraSync.install(target);
        registry.register({ id: 'vetted-a', name: 'asker-node', host: 'h', port: BASE_PORT + 20 });
        registry.register({ id: 'impostor-a', name: 'impostor-node', host: 'h', port: BASE_PORT + 22 });
        consensus.create('identity-probe', { ballot: ['yes', 'no'], minQuorum: 1 });
        const r = await agoraSync.vote(asker, 'target-node', 'identity-probe', 'yes', { timeoutMs: 900 });
        assert(r.voted === false, 'the impostor ballot was ACCEPTED: ' + JSON.stringify(r));
        const tally = consensus.tally('identity-probe');
        assert(tally.totalVotes === 0, 'a refused ballot still landed: ' + JSON.stringify(tally));
    });

    await test('control: a correctly bound ballot still votes (the refusal does not over-reach)', async () => {
        const asker = crewBusMod.createBus();
        const target = crewBusMod.createBus();
        asker.configure({ name: 'plain-node', port: BASE_PORT + 30, secret: SECRET, agentId: 'plain-a' });
        target.configure({ name: 'tally-node', port: BASE_PORT + 31, secret: SECRET, agentId: 'tally-a' });
        BUSES['plain-node'] = asker;
        BUSES['tally-node'] = target;
        wireBus(asker);
        wireBus(target);
        target.registerNode({ name: 'plain-node', url: 'http://127.0.0.1:' + (BASE_PORT + 30), secret: SECRET });
        agoraSync.install(asker);
        agoraSync.install(target);
        registry.register({ id: 'plain-a', name: 'plain-node', host: 'h', port: BASE_PORT + 30 });
        consensus.create('identity-control', { ballot: ['yes', 'no'], minQuorum: 1 });
        const r = await agoraSync.vote(asker, 'tally-node', 'identity-control', 'yes', { timeoutMs: 4000 });
        assert(r.voted === true, 'a correctly bound ballot was refused: ' + JSON.stringify(r));
        const tally = consensus.tally('identity-control');
        assert(tally.totalVotes === 1, 'the ballot did not land: ' + JSON.stringify(tally));
    });

    console.log(`\n${results.failed === 0 ? '✅' : '❌'} ${results.passed} passed, ${results.failed} failed\n`);
    process.exit(results.failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error('SUITE FAIL:', e && e.stack || e); process.exit(1); });
