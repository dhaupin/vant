#!/usr/bin/env node
/**
 * Agent-key rotation pins
 *
 * Peers pin a principal's public key once (genesis hello/ack or ring intro)
 * and refuse ballots that do not verify against it. Before rotation existed,
 * a re-keyed principal was bricked on every peer forever (the live mesh hit
 * it: alpha kept a stale pin and every host ballot failed E_BAD_SIGNATURE
 * until its state was cleared by hand).
 *
 * The rule these pins hold:
 *   - a pinned key changes ONLY along a chain whose every link is signed by
 *     the key it replaces (only the holder can rotate);
 *   - no chain => no change (immutability preserved);
 *   - a chain that does not start at OUR pin is not ours to follow;
 *   - a chain cannot be walked backwards (no downgrade).
 *
 * Run: node tests/agent-keys-rotation.test.js
 */

const path = require('path');

// Explicit auto opt-in: this pin drives the rotation ceremony over shared-HMAC envelopes.
process.env.VANT_CREW_SIGNATURES = 'auto';
const ROOT = path.resolve(__dirname, '..');
const HOST_BRAIN = 'akrot-h-' + Date.now().toString(36);
const MEMBER_BRAIN = 'akrot-m-' + Date.now().toString(36);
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

const agentKeys = require(path.join(ROOT, 'lib', 'agent-keys'));
const genesis = require(path.join(ROOT, 'lib', 'genesis'));
const crewBusMod = require(path.join(ROOT, 'lib', 'crew-bus'));
const registry = require(path.join(ROOT, 'lib', 'node-registry'));

const BASE_PORT = 34000 + (process.pid % 3000);

async function main() {
    console.log('\n🔑 AGENT-KEY ROTATION PINS\n');

    await test('rotate() re-keys, signs the hop with the OLD key, and the new key signs', async () => {
        const before = agentKeys.ensure('rot-a').publicKey;
        const rec = agentKeys.rotate('rot-a');
        assert(rec && rec.kind === 'vant-key-rotation', 'no rotation record');
        assert(rec.old === before, 'record does not name the old key');
        assert(rec.new !== before, 'key did not change');
        assert(agentKeys.getKeyPair('rot-a').publicKey === rec.new, 'local key not replaced');
        assert(agentKeys.verify(rec.old, { kind: rec.kind, principal: rec.principal, old: rec.old, new: rec.new, ts: rec.ts }, rec.signature),
            'the hop is not signed by the old key');
        const sig = agentKeys.sign('rot-a', { kind: 'vant-vote', topic: 't', agentId: 'rot-a', outcome: 'yes', ts: 1 });
        assert(agentKeys.verify(rec.new, { kind: 'vant-vote', topic: 't', agentId: 'rot-a', outcome: 'yes', ts: 1 }, sig),
            'the NEW key does not verify a fresh signature');
        assert(agentKeys.chainFor('rot-a').length === 1, 'chain not recorded');
    });

    await test('enroll() follows a valid chain from the pinned key', async () => {
        agentKeys.ensure('rot-b');
        const oldKey = agentKeys.getKeyPair('rot-b').publicKey;
        agentKeys.enroll('peer-b', oldKey);                 // peer pinned the old key
        const rec = agentKeys.rotate('rot-b');              // rot-b re-keys
        assert(agentKeys.enroll('peer-b', rec.new, { chain: agentKeys.chainFor('rot-b') }) === true,
            'a valid rotation chain was refused');
        assert(agentKeys.enrolledKey('peer-b') === rec.new, 'pin did not move to the new key');
    });

    await test('no chain => no change (immutability preserved)', async () => {
        const cur = agentKeys.getKeyPair('rot-b').publicKey;
        const stranger = agentKeys.ensure('stranger-c').publicKey;
        assert(agentKeys.enroll('peer-b', stranger) === false, 'a bare re-enroll replaced a pinned key');
        assert(agentKeys.enrolledKey('peer-b') === cur, 'pin moved without proof');
    });

    await test('a FORGED chain (signature by another key) is refused', async () => {
        const cur = agentKeys.enrolledKey('peer-b');
        const attacker = agentKeys.ensure('attacker-d');
        const victimNew = agentKeys.ensure('victim-e').publicKey;
        const forged = { kind: 'vant-key-rotation', principal: 'peer-b', old: cur, new: victimNew, ts: Date.now() };
        forged.signature = agentKeys.sign('attacker-d', { kind: forged.kind, principal: forged.principal, old: forged.old, new: forged.new, ts: forged.ts });
        assert(agentKeys.enroll('peer-b', victimNew, { chain: [forged] }) === false, 'a forged chain was accepted');
        assert(agentKeys.enrolledKey('peer-b') === cur, 'pin moved on a forged chain');
        assert(attacker, 'sanity: attacker key exists');
    });

    await test('a chain that does not start at OUR pin is not ours to follow', async () => {
        const cur = agentKeys.enrolledKey('peer-b');
        const rec = agentKeys.rotate('rot-b');
        const other = agentKeys.ensure('other-f');
        // Re-target the genuine-looking hop at a different starting key.
        const chain = agentKeys.chainFor('rot-b').map((r) => ({ ...r }));
        assert(agentKeys.enroll('peer-b', other.publicKey, { chain }) === false, 'an unrelated chain was accepted');
        assert(agentKeys.enrolledKey('peer-b') === cur, 'pin moved on an unrelated chain');
        assert(rec, 'sanity: rotation happened');
    });

    await test('a multi-hop chain walks (two rotations in one ceremony)', async () => {
        agentKeys.ensure('rot-g');
        const start = agentKeys.getKeyPair('rot-g').publicKey;
        agentKeys.enroll('peer-g', start);
        const r1 = agentKeys.rotate('rot-g');
        const r2 = agentKeys.rotate('rot-g');
        assert(agentKeys.chainFor('rot-g').length === 2, 'chain length is not 2');
        assert(agentKeys.enroll('peer-g', r2.new, { chain: agentKeys.chainFor('rot-g') }) === true,
            'a two-hop chain was refused');
        assert(agentKeys.enrolledKey('peer-g') === r2.new, 'pin did not reach the latest key');
        assert(r1.new !== r2.new, 'sanity: two distinct keys');
    });

    await test('a chain cannot be walked BACKWARDS (no downgrade to a retired key)', async () => {
        const latest = agentKeys.enrolledKey('peer-g');
        const chain = agentKeys.chainFor('rot-g');
        const first = chain[0].old; // the retired key
        assert(agentKeys.enroll('peer-g', first, { chain }) === false, 'a retired key was re-pinned from the chain');
        assert(agentKeys.enrolledKey('peer-g') === latest, 'pin moved backwards');
    });

    await test('the chain is PERSISTED with the pins (a restart keeps it)', async () => {
        const { store, file } = require(path.join(ROOT, 'lib', 'state-store')).getStore('state/agent-keys.json');
        assert(store.has(file), 'agent-keys state file missing');
        const data = JSON.parse(store.read(file));
        assert(data.rotations && Array.isArray(data.rotations['rot-g']) && data.rotations['rot-g'].length === 2,
            'rotation chain not persisted: ' + JSON.stringify(data.rotations && data.rotations['rot-g']));
        assert(data.rotations['rot-g'][0].signature && data.rotations['rot-g'][0].old,
            'persisted chain lost its proof fields');
    });

    await test('genesis ack carries the host rotation chain (member follows it over the wire)', async () => {
        const { spawn } = require('child_process');
        const SHARED = 'akrot-child-secret-0123456789abcd';
        const HOST_PORT = BASE_PORT + 10;
        const MEMBER_PORT = BASE_PORT + 11;
        const keyFile = `/tmp/akrot-${process.pid}.json`;
        // Keygen child: mint + rotate the host principal in the HOST brain and
        // publish both PEMs for the member to pre-pin.
        const keygen = `
require('${ROOT}/lib/sandbox.js').defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: true, canTrade: true });
const agentKeys = require('${ROOT}/lib/agent-keys');
const fs = require('fs');
const oldPem = agentKeys.ensure('host-a').publicKey;
const rec = agentKeys.rotate('host-a');
fs.writeFileSync('${keyFile}', JSON.stringify({ old: oldPem, new: rec.new }));
console.log('KEYGEN_OK');
`;
        const run = (script, env) => new Promise((resolve) => {
            const child = spawn(process.execPath, ['-e', script], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
            let out = '';
            child.stdout.on('data', (d) => { out += d.toString(); });
            child.stderr.on('data', (d) => { out += d.toString(); });
            child.on('close', () => resolve(out));
        });
        const kgOut = await run(keygen, { VANT_BRAIN: HOST_BRAIN });
        assert(/KEYGEN_OK/.test(kgOut), 'keygen failed: ' + kgOut.slice(-300));
        const keys = JSON.parse(require('fs').readFileSync(keyFile, 'utf8'));

        const hostScript = `
require('${ROOT}/lib/sandbox.js').defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: true, canTrade: true });
const genesis = require('${ROOT}/lib/genesis');
const network = require('${ROOT}/lib/network');
try { network.setAllowedDomains(['127.0.0.1']); } catch (e) {}
(async () => {
  const crewBus = require('${ROOT}/lib/crew-bus');
  crewBus.configure({ name: 'rot-host', port: ${HOST_PORT}, secret: '${SHARED}', agentId: 'host-a' });
  await crewBus.listen(${HOST_PORT});
  const adm = await genesis.admit({ member: { name: 'rot-member', agentId: 'rot-member-a', port: ${MEMBER_PORT} } });
  if (!adm.ok) throw new Error('admit failed: ' + adm.reason);
  console.log('HOST_ADMITTED:true');
  await new Promise((r) => setTimeout(r, 7000));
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
  const agentKeys = require('${ROOT}/lib/agent-keys');
  // The member arrives holding the OLD pin (a peer that met the host before
  // it rotated).
  agentKeys.enroll('host-a', ${JSON.stringify(keys.old)});
  const acc = await genesis.accept({
    host: 'rot-host', hostPort: ${HOST_PORT}, secret: '${SHARED}',
    name: 'rot-member', agentId: 'rot-member-a', port: ${MEMBER_PORT}, timeoutMs: 8000
  });
  console.log('MEMBER_ACKED:' + (acc.ok && acc.acked));
  const pinned = agentKeys.enrolledKey('host-a') || '';
  console.log('PIN_IS_NEW:' + (pinned.trim() === ${JSON.stringify(keys.new)}.trim()));
  console.log('CHAIN_LEN:' + agentKeys.chainFor('host-a').length);
  await new Promise((r) => setTimeout(r, 150));
  process.exit(acc.ok && acc.acked ? 0 : 1);
})().catch((e) => { console.error('CHILD_FAIL:' + e.message); process.exit(1); });
`;
        const hostP = run(hostScript, { VANT_BRAIN: HOST_BRAIN, VANT_MESH_SECRET: SHARED });
        await wait(2500);
        const memberOut = await run(memberScript, { VANT_BRAIN: MEMBER_BRAIN, VANT_MESH_SECRET: SHARED });
        const hostOut = await hostP;
        require('fs').unlinkSync(keyFile);
        assert(/HOST_ADMITTED:true/.test(hostOut), 'host did not admit: ' + hostOut.slice(-300));
        assert(/MEMBER_ACKED:true/.test(memberOut), 'member not acked: ' + memberOut.slice(-400));
        assert(/PIN_IS_NEW:true/.test(memberOut), 'the member did not follow the ack chain: ' + memberOut.slice(-400));
    });

    console.log(`\n${results.failed === 0 ? '✅' : '❌'} ${results.passed} passed, ${results.failed} failed\n`);
    process.exit(results.failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error('SUITE FAIL:', (e && e.stack) || e); process.exit(1); });
