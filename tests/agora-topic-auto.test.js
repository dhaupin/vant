#!/usr/bin/env node
/**
 * Topic-replication ergonomics pins (2 real processes over the wire)
 *
 * A ballot implies the ledger. Before this pass a member could only record a
 * remote ballot for a topic it had ALREADY received — `POST /consensus/vote`
 * answered `Vote not found` until an operator pushed the topic by hand.
 *
 * Two halves, both pinned here against real HTTP buses:
 *   1. the asker PUSHES the topic before the ballot (merge-only, idempotent);
 *   2. the owner PULLS it from the voter when it still does not hold it
 *      (`pushFirst:false`), then retries the ballot once.
 * A topic that exists nowhere still refuses cleanly — the pull is not a
 * retry loop.
 *
 * Run: node tests/agora-topic-auto.test.js
 */

const path = require('path');

// Explicit auto opt-in: this pin drives auto-topic ballots over shared-HMAC envelopes.
process.env.VANT_CREW_SIGNATURES = 'auto';
const ROOT = path.resolve(__dirname, '..');
const HOST_BRAIN = 'agauto-h-' + Date.now().toString(36);
const MEMBER_BRAIN = 'agauto-m-' + Date.now().toString(36);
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

const BASE_PORT = 37000 + (process.pid % 3000);

async function main() {
    console.log('\n📡 TOPIC REPLICATION PINS (auto-push + auto-pull)\n');

    const { spawn } = require('child_process');
    const SHARED = 'agauto-secret-0123456789abcdef';
    const HOST_PORT = BASE_PORT;
    const MEMBER_PORT = BASE_PORT + 1;

    const hostScript = `
require('${ROOT}/lib/sandbox.js').defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: true, canTrade: true });
const genesis = require('${ROOT}/lib/genesis');
const network = require('${ROOT}/lib/network');
try { network.setAllowedDomains(['127.0.0.1']); } catch (e) {}
(async () => {
  const crewBus = require('${ROOT}/lib/crew-bus');
  const agoraSync = require('${ROOT}/lib/agora-sync');
  const consensus = require('${ROOT}/lib/consensus');
  crewBus.configure({ name: 'h-node', port: ${HOST_PORT}, secret: '${SHARED}', agentId: 'h-agent' });
  await crewBus.listen(${HOST_PORT});
  const adm = await genesis.admit({ member: { name: 'm-node', agentId: 'm-agent', port: ${MEMBER_PORT} } });
  if (!adm.ok) throw new Error('admit failed: ' + adm.reason);
  agoraSync.install(crewBus);
  consensus.create('wire-auto-a', { ballot: ['yes', 'no'], minQuorum: 1 });
  consensus.create('wire-auto-b', { ballot: ['yes', 'no'], minQuorum: 1 });
  console.log('HOST_READY:true');
  await new Promise((r) => setTimeout(r, 6000));
  const a = await agoraSync.vote(crewBus, 'm-node', 'wire-auto-a', 'yes', { timeoutMs: 6000 });
  console.log('RESULT_A:' + JSON.stringify(a));
  const b = await agoraSync.vote(crewBus, 'm-node', 'wire-auto-b', 'yes', { timeoutMs: 6000, pushFirst: false });
  console.log('RESULT_B:' + JSON.stringify(b));
  const c = await agoraSync.vote(crewBus, 'm-node', 'wire-auto-nowhere', 'yes', { timeoutMs: 6000 });
  console.log('RESULT_C:' + JSON.stringify(c));
  await new Promise((r) => setTimeout(r, 2500));
  await new Promise((r) => setTimeout(r, 150));
  process.exit(0);
})().catch((e) => { console.error('CHILD_FAIL:' + e.message); process.exit(1); });
`;

    const memberScript = `
require('${ROOT}/lib/sandbox.js').defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: true, canTrade: true });
const genesis = require('${ROOT}/lib/genesis');
const network = require('${ROOT}/lib/network');
try { network.setAllowedDomains(['127.0.0.1']); } catch (e) {}
(async () => {
  const acc = await genesis.accept({
    host: 'h-node', hostPort: ${HOST_PORT}, secret: '${SHARED}',
    name: 'm-node', agentId: 'm-agent', port: ${MEMBER_PORT}, timeoutMs: 8000
  });
  if (!acc.ok || !acc.acked) throw new Error('accept failed: ' + acc.reason);
  const crewBus = require('${ROOT}/lib/crew-bus');
  require('${ROOT}/lib/agora-sync').install(crewBus);
  console.log('MEMBER_READY:true');
  await new Promise((r) => setTimeout(r, 11000));
  const consensus = require('${ROOT}/lib/consensus');
  const ta = consensus.tally('wire-auto-a');
  const tb = consensus.tally('wire-auto-b');
  console.log('TALLY_A:' + (ta && ta.totalVotes));
  console.log('TALLY_B:' + (tb && tb.totalVotes));
  console.log('HAS_C:' + !!consensus.get('wire-auto-nowhere'));
  await new Promise((r) => setTimeout(r, 150));
  process.exit(0);
})().catch((e) => { console.error('CHILD_FAIL:' + e.message); process.exit(1); });
`;

    const run = (script, brain) => new Promise((resolve) => {
        const env = { ...process.env, VANT_BRAIN: brain, VANT_MESH_SECRET: SHARED };
        const child = spawn(process.execPath, ['-e', script], { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.on('data', (d) => { out += d.toString(); });
        child.stderr.on('data', (d) => { out += d.toString(); });
        child.on('close', () => resolve(out));
    });

    const hostP = run(hostScript, HOST_BRAIN);
    await new Promise((r) => setTimeout(r, 2500));
    const memberP = run(memberScript, MEMBER_BRAIN);
    const [hostOut, memberOut] = await Promise.all([hostP, memberP]);

    await test('auto-push: a ballot lands on a peer that never received the topic', async () => {
        assert(/HOST_READY:true/.test(hostOut), 'host not ready: ' + hostOut.slice(-300));
        assert(/MEMBER_READY:true/.test(memberOut), 'member not ready: ' + memberOut.slice(-300));
        const m = hostOut.match(/RESULT_A:(\{.*\})/);
        assert(m, 'no result for topic A: ' + hostOut.slice(-400));
        const r = JSON.parse(m[1]);
        assert(r.voted === true, 'the ballot was refused (topic never pushed): ' + JSON.stringify(r));
        assert(/TALLY_A:1/.test(memberOut), 'the member did not record the ballot: ' + memberOut.slice(-300));
    });

    await test('auto-pull backstop: with push disabled the owner still pulls the topic and votes', async () => {
        const m = hostOut.match(/RESULT_B:(\{.*\})/);
        assert(m, 'no result for topic B: ' + hostOut.slice(-400));
        const r = JSON.parse(m[1]);
        assert(r.voted === true, 'the pull backstop did not recover the ballot: ' + JSON.stringify(r));
        assert(/TALLY_B:1/.test(memberOut), 'the member did not record the pulled ballot: ' + memberOut.slice(-300));
    });

    await test('a topic that exists nowhere refuses cleanly (no retry loop, no phantom ledger)', async () => {
        const m = hostOut.match(/RESULT_C:(\{.*\})/);
        assert(m, 'no result for topic C: ' + hostOut.slice(-400));
        const r = JSON.parse(m[1]);
        assert(r.voted === false, 'a ballot on a nonexistent topic was accepted: ' + JSON.stringify(r));
        assert(/Vote not found/.test(String(r.reason)), 'unexpected refusal reason: ' + JSON.stringify(r));
        assert(/HAS_C:false/.test(memberOut), 'the member invented a ledger from a null pull: ' + memberOut.slice(-300));
    });

    console.log(`\n${results.failed === 0 ? '✅' : '❌'} ${results.passed} passed, ${results.failed} failed\n`);
    process.exit(results.failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error('SUITE FAIL:', (e && e.stack) || e); process.exit(1); });
