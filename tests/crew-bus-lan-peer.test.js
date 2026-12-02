#!/usr/bin/env node
/**
 * crew-bus LAN peer admission pins.
 *
 * A registered peer is the operator's own trust decision. Without this, a
 * LAN peer's host is refused by the SSRF domain wall on the very next
 * delivery — including the genesis ack, which is why every mesh test had to
 * call network.setAllowedDomains(['127.0.0.1']) first. That workaround is the
 * tell: a boot-configured install (network.allowedDomains empty) cannot run a
 * local mesh at all.
 *
 * The fix admits the peer's OWN host at registration time, and ONLY when it
 * is a private-LAN address (loopback / RFC1918 / ULA) or the literal name
 * 'localhost'. Public peers still need the explicit allowlist; cloud
 * metadata and link-local are never admitted.
 */
const path = require('path');
const assert = require('assert');
const ROOT = path.resolve(__dirname, '..');
// A suite that writes protocol state must not write the operator's live
// brain: mint a throwaway one and point every pinned path at it.
require('./scratch-brain').scratchBrain('crew-bus-lan-' + Date.now().toString(36));


require(path.join(ROOT, 'lib', 'sandbox.js')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canExec: true
});
const network = require(path.join(ROOT, 'lib', 'network'));
const crewBus = require(path.join(ROOT, 'lib', 'crew-bus'));

const PORT_A = 4981;
const PORT_B = 4982;
const SECRET = 'lan-peer-test-secret-0123456789abcdef';

let pass = 0;
let fail = 0;
async function test(name, fn) {
    try { await fn(); console.log('  \u2713 ' + name); pass++; }
    catch (e) { console.log('  \u2717 ' + name + ': ' + e.message); fail++; }
}

async function main() {
    console.log('\n\ud83d\udd0c CREW-BUS LAN PEER ADMISSION\n');

    const saved = network.getAllowedDomains();
    // The boot-configured posture: a domain wall with no loopback carve-out.
    network.setAllowedDomains([]);

    const busA = crewBus.createBus();
    const busB = crewBus.createBus();
    busA.configure({ name: 'lan-a', port: PORT_A, secret: SECRET, agentId: 'lan-a' });
    busB.configure({ name: 'lan-b', port: PORT_B, secret: SECRET, agentId: 'lan-b' });
    await busA.listen(PORT_A);
    await busB.listen(PORT_B);
    let seen = 0;
    busB.onDispatch('ping', () => { seen++; });

    await test('registering a loopback peer admits its host (empty allowlist)', async () => {
        busA.registerNode({ name: 'lan-b', url: 'http://127.0.0.1:' + PORT_B, secret: SECRET });
        assert(network.getAllowedDomains().includes('127.0.0.1'),
            'loopback peer host was not admitted: ' + JSON.stringify(network.getAllowedDomains()));
    });

    await test('delivery to that peer actually lands (no setAllowedDomains workaround)', async () => {
        const r = await busA.send('lan-b', 'ping', { n: 1 });
        assert(r && r.ok, 'delivery refused: ' + JSON.stringify(r));
        assert.strictEqual(seen, 1, 'handler did not run');
    });

    await test('the literal name localhost is admitted too', async () => {
        network.setAllowedDomains([]);
        busA.registerNode({ name: 'lan-local', url: 'http://localhost:' + PORT_B, secret: SECRET });
        assert(network.getAllowedDomains().includes('localhost'),
            'localhost peer host was not admitted');
    });

    await test('a PUBLIC peer host is NOT auto-allowlisted (no global widening)', async () => {
        network.setAllowedDomains([]);
        busA.registerNode({ name: 'pub', url: 'http://example.com:80', secret: SECRET });
        assert(!network.getAllowedDomains().includes('example.com'),
            'a public peer host was auto-allowlisted');
        assert.strictEqual(network.getAllowedDomains().length, 0, 'allowlist widened unexpectedly');
    });

    await test('cloud metadata / link-local is NEVER admitted', async () => {
        network.setAllowedDomains([]);
        busA.registerNode({ name: 'meta', url: 'http://169.254.169.254:80', secret: SECRET });
        assert(!network.getAllowedDomains().includes('169.254.169.254'),
            'cloud metadata host was admitted by peer registration');
    });

    busA.stop();
    busB.stop();
    network.setAllowedDomains(saved);
    console.log('\n=== crew-bus LAN peer: ' + pass + ' passed, ' + fail + ' failed ===\n');
    process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
