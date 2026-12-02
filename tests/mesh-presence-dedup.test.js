#!/usr/bin/env node
/**
 * Mesh presence dedup pins (pilot-mesh finding, pass 379).
 *
 * THE DEFECT: a node carries TWO registry rows — the crew-bus transport
 * self-registration (`crew_<name>`, written by bus.listen()) and the vetted
 * identity written by genesis vetting or an explicit register(). Presence
 * surfaces counted ROWS, so a three-pod mesh reported six peers
 * (`vant mesh status` → "mesh 6 node(s)"), and getStats().total inflated with
 * it. resolvePrincipal() already knew the two-row reality; the counts did not.
 *
 * THE LAW: presence counts NODES (distinct names), never rows. `list()` keeps
 * its row semantics (id-keyed lookups depend on it); `listNodes()` is the one
 * canonical row per name, and every presence surface reads it.
 *
 * Run: node tests/mesh-presence-dedup.test.js
 */
const path = require('path');
const assert = require('assert');
const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('mesh-presence-' + Date.now().toString(36));

require(path.join(ROOT, 'lib', 'sandbox.js')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canExec: true
});
const registry = require(path.join(ROOT, 'lib', 'node-registry'));
const meshStatus = require(path.join(ROOT, 'lib', 'mesh-status'));

let pass = 0, fail = 0;
async function test(name, fn) {
    try { await fn(); console.log('  \u2713 ' + name); pass++; }
    catch (e) { console.log('  \u2717 ' + name + ': ' + e.message); fail++; }
}

async function main() {
    console.log('\n\ud83d\udd78\ufe0f  MESH PRESENCE DEDUP\n');

    await test('a node with both a crew_ transport row and a vetted row counts ONCE', async () => {
        registry.register({ id: 'crew-node-x', name: 'node-x', host: 'localhost', port: 5001, status: 'alive', metadata: { kind: 'crew-node' } });
        registry.register({ id: 'node-x', name: 'node-x', host: '127.0.0.1', port: 5001, status: 'alive' });
        assert.strictEqual(registry.list().filter((n) => n.name === 'node-x').length, 2,
            'precondition: the registry keeps both rows (list() is id-keyed)');
        assert.strictEqual(registry.listNodes().filter((n) => n.name === 'node-x').length, 1,
            'listNodes must collapse the two rows into one node');
        assert.strictEqual(registry.getStats().total, 1, 'stats must count the node once');
    });

    await test('the canonical row is the PRINCIPAL, not the crew_ transport id', async () => {
        const row = registry.listNodes().find((n) => n.name === 'node-x');
        assert.strictEqual(row.id, 'node-x', 'a real principal id beats the crew_ transport id');
    });

    await test('distinct nodes still count separately', async () => {
        registry.register({ id: 'crew-node-y', name: 'node-y', host: 'localhost', port: 5002, status: 'alive' });
        registry.register({ id: 'node-y', name: 'node-y', host: '127.0.0.1', port: 5002, status: 'alive' });
        assert.strictEqual(registry.getStats().total, 2, 'two nodes, two rows-per-node, total 2');
    });

    await test('a transport-only node still counts (crew_ row is a node)', async () => {
        registry.register({ id: 'crew-node-z', name: 'node-z', host: 'localhost', port: 5003, status: 'alive' });
        assert.strictEqual(registry.getStats().total, 3, 'a node with only its crew_ row is still a node');
        const row = registry.listNodes().find((n) => n.name === 'node-z');
        assert.strictEqual(row.id, 'crew-node-z', 'the crew_ row is the fallback when nothing better exists');
    });

    await test('mesh status reports NODES, not rows', async () => {
        const r = meshStatus.buildReport();
        assert.strictEqual(r.registry.count, 3, 'buildReport registry.count must be 3 nodes, got ' + r.registry.count);
        assert.strictEqual(r.registry.stats.total, 3, 'stats.total must be 3, got ' + r.registry.stats.total);
        const shareable = meshStatus.shareableReport(null);
        assert.strictEqual(shareable.registry.count, 3, 'shareableReport registry.count must be 3, got ' + shareable.registry.count);
        const names = shareable.registry.peers.map((p) => p.name);
        assert.deepStrictEqual(names.slice().sort(), ['node-x', 'node-y', 'node-z'], 'no duplicated peer names');
    });

    console.log(`\n=== mesh presence dedup: ${pass} passed, ${fail} failed ===\n`);
    process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
