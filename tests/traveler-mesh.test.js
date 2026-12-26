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
 * READINESS, NOT DELAYS (the #510 law). This suite used to start the member a
 * fixed 2500ms after the host, sleep 6000ms before the first send, and sleep
 * 12000ms before the member printed. A loaded runner broke the first gap once
 * (ECONNREFUSED on the member port, reported as "member not ready"). The two
 * children now hand-shake through files in a temp dir: the host writes its
 * ready marker and WAITS for the member's, the member waits for the host's
 * DONE marker, then waits for its own durable evidence (one body and the
 * replay refusal) before it prints. Ports are allocated by the OS, so two
 * runs cannot collide. No fixed sleep decides whether a process is ready.
 *
 * Run: node tests/traveler-mesh.test.js
 */

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

// Explicit auto opt-in: this pin drives the traveler landing over shared-HMAC envelopes.
process.env.VANT_CREW_SIGNATURES = 'auto';
const ROOT = path.resolve(__dirname, '..');
const HOST_BRAIN = 'trmesh-h-' + Date.now().toString(36);
const MEMBER_BRAIN = 'trmesh-m-' + Date.now().toString(36);
const scratch = require('./scratch-brain');
scratch.scratchBrain(HOST_BRAIN);
scratch.scratchBrain(MEMBER_BRAIN);
process.env.VANT_BRAIN = HOST_BRAIN;

const READY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-traveler-mesh-'));
const HOST_READY = path.join(READY_DIR, 'host.ready');
// The child scripts name member.ready and done themselves, from READY_DIR.

const results = { passed: 0, failed: 0 };
function test(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then(() => { results.passed++; console.log(`  ✓ ${name}`); })
        .catch((e) => { results.failed++; console.log(`  ✗ ${name}: ${e.message.split('\n')[0]}`); });
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

/** Resolve when `file` exists; reject with a named timeout when it never does. */
function waitForFile(file, timeoutMs) {
    const started = Date.now();
    return new Promise((resolve, reject) => {
        const tick = () => {
            if (fs.existsSync(file)) return resolve(true);
            if (Date.now() - started > timeoutMs) return reject(new Error('timeout waiting for ' + path.basename(file)));
            setTimeout(tick, 25);
        };
        tick();
    });
}

/** A port the OS says is free. Closing it and binding it again is a tiny race,
 *  but far smaller than a pid-derived constant two shards can share. */
function freePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const port = srv.address().port;
            srv.close(() => resolve(port));
        });
    });
}

async function main() {
    console.log('\n🧳 TRAVELER x MESH PINS (crew-bus landing)\n');

    const { spawn } = require('child_process');
    const SHARED = 'trmesh-secret-0123456789abcdef';
    const HOST_PORT = await freePort();
    let MEMBER_PORT = await freePort();
    while (MEMBER_PORT === HOST_PORT) MEMBER_PORT = await freePort();

    const hostScript = `
const fs = require('fs');
const READY_DIR = ${JSON.stringify(READY_DIR)};
const HOST_READY = READY_DIR + '/host.ready';
const MEMBER_READY = READY_DIR + '/member.ready';
const DONE = READY_DIR + '/done';
function waitFor(file, ms) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (fs.existsSync(file)) return resolve(true);
      if (Date.now() - started > ms) return reject(new Error('host: timeout waiting for ' + file));
      setTimeout(tick, 25);
    };
    tick();
  });
}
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
  fs.writeFileSync(HOST_READY, '1');
  await waitFor(MEMBER_READY, 25000);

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
  // The member prints only after this marker: its assertions read facts it has
  // already recorded, never a delay that hoped the work was done.
  fs.writeFileSync(DONE, '1');
  process.exit(0);
})().catch((e) => { console.error('CHILD_FAIL:' + e.message); process.exit(1); });
`;

    const memberScript = `
const fs = require('fs');
const path = require('path');
const READY_DIR = ${JSON.stringify(READY_DIR)};
const MEMBER_READY = READY_DIR + '/member.ready';
const DONE = READY_DIR + '/done';
function waitFor(file, ms) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (fs.existsSync(file)) return resolve(true);
      if (Date.now() - started > ms) return reject(new Error('member: timeout waiting for ' + file));
      setTimeout(tick, 25);
    };
    tick();
  });
}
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
  fs.writeFileSync(MEMBER_READY, '1');
  await waitFor(DONE, 30000);

  // Wait for the FACTS, not the clock: the landing body is on disk and the
  // replay refusal was recorded. Bounded, so a broken tree still prints.
  const travelersDir = path.join(path.dirname(T._ledgerPath()), 'travelers');
  const countBodies = () => fs.existsSync(travelersDir) ? fs.readdirSync(travelersDir).length : 0;
  const deadline = Date.now() + 10000;
  let bodies = countBodies();
  while (Date.now() < deadline && !(bodies >= 1 && refused.indexOf('ENCRYPT_NONCE_REPLAY') !== -1)) {
    await new Promise((r) => setTimeout(r, 50));
    bodies = countBodies();
  }

  let ledger = { travelers: [] };
  try { ledger = JSON.parse(fs.readFileSync(T._ledgerPath(), 'utf8')); } catch (e) {}
  console.log('LEDGER:' + JSON.stringify((ledger.travelers || []).map((r) => ({ id: r.id.slice(0, 12), seq: r.seq }))));
  console.log('BODIES:' + bodies);
  console.log('REFUSED:' + JSON.stringify(refused));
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
    let hostReady = false;
    try { await waitForFile(HOST_READY, 25000); hostReady = true; } catch (e) { hostReady = false; }
    const memberP = run(memberScript, MEMBER_BRAIN);
    const [hostOut, memberOut] = await Promise.all([hostP, memberP]);

    await test('a traveler crosses the mesh and lands in the peer append-only store', async () => {
        assert(hostReady, 'host never announced ready: ' + hostOut.slice(-300));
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

    fs.rmSync(READY_DIR, { recursive: true, force: true });

    console.log(`\n${results.failed === 0 ? '✅' : '❌'} ${results.passed} passed, ${results.failed} failed\n`);
    process.exit(results.failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error('SUITE FAIL:', (e && e.stack) || e); process.exit(1); });
