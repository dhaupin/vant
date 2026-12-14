#!/usr/bin/env node
/**
 * Traveler x mesh pins (2 real processes over the crew bus)
 *
 * The traveler's design intent names three carriers: stations, pods, and the
 * mesh. Stations are local hops; pods ride `relay.travel` into a door's
 * append-only store. The mesh had no envelope at all, so a peer could not be
 * handed the job it just advanced.
 *
 * `traveler.install(bus)` + `traveler.sendTraveler(bus, node, packet)` add the
 * crew-bus leg with the same landing law as the door: the receiver re-derives
 * the address BEFORE anything lands, the store stays append-only, and a
 * re-landing of the same id is idempotent rather than an error.
 *
 * Run: node tests/traveler-mesh.test.js
 */

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOST_BRAIN = 'trmesh-h-' + Date.now().toString(36);
const MEMBER_BRAIN = 'trmesh-m-' + Date.now().toString(36);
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

const BASE_PORT = 41000 + (process.pid % 3000);

async function main() {
    console.log('\n🧳 TRAVELER x MESH PINS (crew-bus landing)\n');

    const { spawn } = require('child_process');
    const SHARED = 'trmesh-secret-0123456789abcdef';
    const HOST_PORT = BASE_PORT;
    const MEMBER_PORT = BASE_PORT + 1;

    const hostScript = `
require('${ROOT}/lib/sandbox.js').defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: true, canTrade: true });
const genesis = require('${ROOT}/lib/genesis');
const network = require('${ROOT}/lib/network');
try { network.setAllowedDomains(['127.0.0.1']); } catch (e) {}
(async () => {
  const crewBus = require('${ROOT}/lib/crew-bus');
  const T = require('${ROOT}/lib/traveler');
  crewBus.configure({ name: 'h-node', port: ${HOST_PORT}, secret: '${SHARED}', agentId: 'h-agent' });
  await crewBus.listen(${HOST_PORT});
  const adm = await genesis.admit({ member: { name: 'm-node', agentId: 'm-agent', port: ${MEMBER_PORT} } });
  if (!adm.ok) throw new Error('admit failed: ' + adm.reason);
  T.install(crewBus);
  const packet = T.mint({ from: 'h-node', slots: { title: 'mesh handoff', job: 'J-1' } });
  T.persist(packet);
  console.log('HOST_READY:true');
  await new Promise((r) => setTimeout(r, 6000));

  const ok = await T.sendTraveler(crewBus, 'm-node', packet, { timeoutMs: 6000 });
  console.log('LAND:' + JSON.stringify(ok));

  const again = await T.sendTraveler(crewBus, 'm-node', packet, { timeoutMs: 6000 });
  console.log('RE_LAND:' + JSON.stringify(again));

  // A bent packet never ships from here (sendTraveler refuses locally).
  const bent = JSON.parse(JSON.stringify(packet));
  bent.slots.title = 'bent on the wire';
  let localRefusal = null;
  try { await T.sendTraveler(crewBus, 'm-node', bent, { timeoutMs: 2000 }); } catch (e) { localRefusal = e.code || e.message; }
  console.log('LOCAL_REFUSAL:' + localRefusal);

  // (vant#699) The wire is sealed on the ordered traveler lane: the record
  // names its durable sequence in field 0.
  const rec = await crewBus.laneSeal('traveler', JSON.stringify(packet), { peer: 'm-node' });
  console.log('SEALED:' + (/^[^:]+\\$nonce-ctr-\\d+$/.test(rec.split(':')[0]) ? 'true' : 'false'));
  // The SAME record twice: the first is consumed, the second refuses. Every
  // retry above still lands because sendTraveler seals it fresh (a new number).
  await crewBus.send('m-node', 'traveler.land', { v: 2, sealed: rec, reqId: 'dup-1' }).catch(() => {});
  await crewBus.send('m-node', 'traveler.land', { v: 2, sealed: rec, reqId: 'dup-2' }).catch(() => {});

  // ...and if a hostile sender bypasses the helper, the RECEIVER refuses.
  await crewBus.send('m-node', 'traveler.land', { packet: bent, reqId: 'raw-bent' }).catch(() => {});
  await new Promise((r) => setTimeout(r, 1500));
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
  const T = require('${ROOT}/lib/traveler');
  T.install(crewBus);
  // (vant#699) What this node REFUSED, by code: a replay of a wire record must
  // appear here, and a legitimate retry must not.
  const refused = [];
  require('${ROOT}/lib/event').on('traveler:refused', (r) => { if (r && r.code) refused.push(r.code); });
  console.log('MEMBER_READY:true');
  await new Promise((r) => setTimeout(r, 12000));
  const fs = require('fs');
  let ledger = { travelers: [] };
  try { ledger = JSON.parse(fs.readFileSync(T._ledgerPath(), 'utf8')); } catch (e) {}
  console.log('LEDGER:' + JSON.stringify((ledger.travelers || []).map((r) => ({ id: r.id.slice(0, 12), seq: r.seq }))));
  const bodies = fs.existsSync(require('path').join(require('path').dirname(T._ledgerPath()), 'travelers'))
    ? fs.readdirSync(require('path').join(require('path').dirname(T._ledgerPath()), 'travelers')).length : 0;
  console.log('BODIES:' + bodies);
  console.log('REFUSED:' + JSON.stringify(refused));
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

    await test('a traveler crosses the mesh and lands in the peer append-only store', async () => {
        assert(/HOST_READY:true/.test(hostOut), 'host not ready: ' + hostOut.slice(-300));
        assert(/MEMBER_READY:true/.test(memberOut), 'member not ready: ' + memberOut.slice(-300));
        const m = hostOut.match(/LAND:(\{.*\})/);
        assert(m, 'no landing verdict: ' + hostOut.slice(-400));
        const r = JSON.parse(m[1]);
        assert(r.landed === true, 'the peer refused a valid traveler: ' + JSON.stringify(r));
        assert(/LEDGER:\[/.test(memberOut) && !/LEDGER:\[\]/.test(memberOut), 'the peer ledger is empty: ' + memberOut.slice(-300));
        assert(/BODIES:1/.test(memberOut), 'the peer did not keep exactly one body: ' + memberOut.slice(-300));
    });

    await test('re-landing the same traveler is idempotent (append-only, not an error)', async () => {
        const m = hostOut.match(/RE_LAND:(\{.*\})/);
        assert(m, 'no re-landing verdict: ' + hostOut.slice(-400));
        const r = JSON.parse(m[1]);
        assert(r.landed === true && r.already === true, 're-landing was not idempotent: ' + JSON.stringify(r));
        assert(/BODIES:1/.test(memberOut), 'the append-only store grew on a re-landing: ' + memberOut.slice(-300));
    });

    await test('the wire is sealed on the ordered traveler lane, and a replayed record refuses', async () => {
        assert(/SEALED:true/.test(hostOut), 'laneSeal did not return a counter record: ' + hostOut.slice(-300));
        assert(/ENCRYPT_NONCE_REPLAY/.test(memberOut), 'a byte-identical wire record landed twice: ' + memberOut.slice(-500));
    });

    await test('a packet that does not answer to its address never ships and never lands', async () => {
        const local = hostOut.match(/LOCAL_REFUSAL:(\S+)/);
        assert(local && /E_TRAVELER_ADDRESS/.test(local[1]), 'the sender shipped a bent packet: ' + hostOut.slice(-300));
        assert(!/BODIES:2/.test(memberOut), 'the receiver landed a bent packet: ' + memberOut.slice(-300));
    });

    console.log(`\n${results.failed === 0 ? '✅' : '❌'} ${results.passed} passed, ${results.failed} failed\n`);
    process.exit(results.failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error('SUITE FAIL:', (e && e.stack) || e); process.exit(1); });
