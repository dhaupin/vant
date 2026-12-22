#!/usr/bin/env node
/**
 * A guest seat sees the brain it can read, not the host's brain inventory (T1055).
 *
 * `brain_read` resolves the ACTIVE brain and nowhere else, so the names of every
 * other brain on the install are not something a guest can act on - they are
 * inventory. Measured on the live door before this round: a `human` guest
 * answered `brain_list` with the full set (every tenant, every mesh node and
 * every scratch brain the test suite had ever minted). The #185 H5 rule - a
 * roster is filtered per tenant - had been applied to agents and teams but not
 * to the brain index itself.
 *
 * G1/G3 fail against the pre-fix handler; G2 and G4 are the controls that the
 * filter is scoped to a GUEST (the operator's own key and the process lane keep
 * the full roster, which is what the dashboard's Brains page needs).
 *
 * The door is started in-process on an ephemeral port with `VANT_AUTH_KEY` set,
 * the same shape round 4b's guest pins use; the guest token travels in the
 * Authorization header because that is the only header the door resolves a
 * `vguest_` identity from.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const scratch = require('./scratch-brain');
const ACTIVE = scratch.scratchBrain('gbe');
const OTHER = ACTIVE + '-other';

const models = path.join(ROOT, 'models', 'private');
for (const name of [ACTIVE, OTHER]) {
    fs.mkdirSync(path.join(models, name), { recursive: true });
    fs.writeFileSync(path.join(models, name, 'identity.md'), '# identity\n' + name + '\n');
}

process.env.VANT_BRAIN = ACTIVE;
process.env.VANT_MCP_REQUIRE_KEY = 'true';
process.env.VANT_AUTH_KEY = 'gbe-door-key';
process.env.VANT_MCP_BIND = '127.0.0.1';

const mcp = require(path.join(ROOT, 'lib', 'mcp'));
const guests = require(path.join(ROOT, 'lib', 'guests'));

let passed = 0, failed = 0;
async function pin(name, fn) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.log('  ✗ ' + name + ': ' + e.message); }
}

async function main() {
    const issued = guests.issue('gbe-guest', { role: 'human' });
    const token = issued.token;
    const server = await mcp.start({ port: 0, host: '127.0.0.1' });
    const port = server.port || (server.address && server.address().port);
    const call = async (headers, tool, args) => {
        const r = await fetch('http://127.0.0.1:' + port + '/mcp/exec', {
            method: 'POST',
            headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
            body: JSON.stringify({ tool, args })
        });
        const text = await r.text();
        const parsed = JSON.parse(text);
        return { status: r.status, result: (parsed && parsed.result) || parsed };
    };

    const guest = await call({ Authorization: 'Bearer ' + token }, 'brain_list', {});
    const operator = await call({ 'x-api-key': 'gbe-door-key' }, 'brain_list', {});

    await pin('G1 a guest is answered the active brain only, and told why', () => {
        assert.strictEqual(guest.status, 200, 'the door refused the guest: ' + JSON.stringify(guest.result).slice(0, 200));
        const brains = guest.result.brains || [];
        assert.deepStrictEqual(brains, [ACTIVE], 'the guest saw ' + JSON.stringify(brains));
        assert.strictEqual(guest.result.filtered, true, 'the answer did not declare the filter');
        assert.ok(/active brain only/.test(String(guest.result.reason || '')), 'the reason did not name the rule');
    });

    await pin('G2 the operator key still sees the whole roster (control)', () => {
        const brains = operator.result.brains || [];
        assert.ok(brains.indexOf(ACTIVE) !== -1, 'the active brain is missing from the operator roster');
        assert.ok(brains.indexOf(OTHER) !== -1, 'the second brain is missing from the operator roster');
        assert.ok(brains.length > 1, 'the operator roster was filtered: ' + JSON.stringify(brains));
        assert.strictEqual(operator.result.filtered, undefined, 'the operator answer was marked filtered');
    });

    await pin('G3 no other brain name crosses to the guest (the enumeration itself)', () => {
        const body = JSON.stringify(guest.result);
        assert.ok(body.indexOf(OTHER) === -1, 'a sibling brain name reached the guest: ' + body);
    });

    await pin('G4 the process lane (no request context) keeps the full roster (control)', async () => {
        // A stdio/CLI caller has no ALS store, so there is no guest identity:
        // the roster is the operator's, exactly as before the filter existed.
        const direct = await mcp.execute('brain_list', {});
        const brains = (direct && direct.brains) || [];
        assert.ok(brains.indexOf(OTHER) !== -1, 'the process lane lost a brain: ' + JSON.stringify(brains));
        assert.strictEqual(direct.filtered, undefined, 'the process lane was marked filtered');
    });

    const stack = await call({ Authorization: 'Bearer ' + token }, 'brain_stack', {});
    const health = await call({ Authorization: 'Bearer ' + token }, 'vant_health', {});
    const read = await call({ Authorization: 'Bearer ' + token }, 'brain_read', { name: 'identity' });

    await pin('G5 a guest stack is its own brain, not the operator\'s stack', () => {
        const list = stack.result.stack || [];
        assert.deepStrictEqual(list, [ACTIVE], 'the guest stack was ' + JSON.stringify(list));
        assert.strictEqual(stack.result.filtered, true, 'the stack answer did not declare the filter');
        assert.ok(JSON.stringify(stack.result).indexOf(OTHER) === -1, 'a sibling brain name reached the guest');
    });

    await pin('G6 guest health carries no per-brain roster of other brains', () => {
        const names = [].concat(health.result.brains || [], Object.keys(health.result.byBrain || {}));
        names.forEach((n) => assert.ok(n === ACTIVE, 'health named another brain: ' + n));
        assert.strictEqual(health.result.filtered, true, 'the health answer did not declare the filter');
        assert.strictEqual(typeof health.result.status, 'string', 'the verdict itself was lost');
    });

    await pin('G7 a guest read carries the document, not the host path', () => {
        assert.ok(read.result.content, 'the document did not cross: ' + JSON.stringify(read.result).slice(0, 160));
        assert.strictEqual(read.result.path, undefined, 'the host path crossed: ' + read.result.path);
        assert.strictEqual(read.result.pathWithheld, true, 'the answer did not say the path was withheld');
        assert.strictEqual(read.result.brain, ACTIVE, 'the read was labelled with another brain');
    });

    await pin('G8 a read is labelled with the brain it came from (lib, no door)', async () => {
        const brain = require(path.join(ROOT, 'lib', 'brain'));
        const row = await brain.read('identity');
        assert.ok(row && row.content, 'the lib read answered nothing');
        assert.strictEqual(row.brain, ACTIVE, 'the label named ' + row.brain + ' while reading ' + row.path);
        assert.ok(String(row.path).indexOf(ACTIVE) !== -1, 'the path did not name the brain read');
    });

    console.log('\n=== guest brain enumeration pins: ' + passed + ' passed, ' + failed + ' failed ===');
    fs.rmSync(path.join(models, OTHER), { recursive: true, force: true });
    // undici keeps the fetch sockets alive, so `server.close()` waits forever on
    // a keep-alive connection; drop them first, and never let the suite hang the
    // harness on a close callback.
    try { server.closeAllConnections && server.closeAllConnections(); } catch (e) { /* older shape */ }
    if (server && server.close) await new Promise((r) => { server.close(() => r()); setTimeout(r, 500); });
    process.exit(failed ? 1 : 0);
}

main().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack || e));
    process.exit(1);
});
