#!/usr/bin/env node
/**
 * (round 108) The door states market consent, and an admin-only refusal is a
 * permission verdict, not a server fault.
 *
 * MEASURED BEFORE THE FIX (test pod, 2026-12-15):
 *   - `market_list` through the door, with no `context`, refused with
 *     "Governance: listing not allowed" — the copy blamed the module for a
 *     field the CALLER left out. The same call with
 *     `context:{consentGiven:true}` created a listing.
 *   - `market_bid` and `market_trade` had no `context` parameter at all, so
 *     the flag could not reach the gate.
 *   - `security_pipeline_report` and `pairing_voucher_generate` answered a
 *     bare `{"code":"INTERNAL","message":"Internal error"}` (HTTP 500) on a
 *     guest seat. Cause: `_assertNotGuest` threw API_REQUEST_INVALID, the
 *     status table had no row for it, and the class fell through to 500.
 *   - `security_pipeline_report` scanned `<repo>/lib/lib` (does not exist) and
 *     answered `{scanned:0}` as a success on the admin seat.
 *
 * PINS (D1-D6 and D8-D9 fail on the pre-fix tree; D3, D7 and D10 are controls
 * or guards that hold both ways):
 *   D1  the door states consent for market_list
 *   D2  an explicit false is refused BY NAME (E_MARKET_CONSENT), nothing stored
 *   D3  the gate below the door is intact: a library call still needs the flag
 *   D4  the door states consent for market_bid
 *   D5  an explicit false on market_bid is refused by name
 *   D6  market_trade works through the door with no flag, and an explicit
 *       false is refused by name without consuming the listing
 *   D7  the status table: a malformed request is 400, an admin refusal is 403
 *   D8  a guest door call to both admin-only tools answers 403 + a catalogue
 *       sentence, never "Internal error"
 *   D9  the pipeline scan reads the real lib tree
 *   D10 pairing_voucher_generate still mints a voucher on the admin seat
 *
 * Run: node tests/market-consent-door.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r108-door-truth');

process.env.VANT_GATE_QUIET = '1';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };

async function test(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log(`  ✓ ${name}`);
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${(e && e.message) || e}`);
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

const market = require(path.join(ROOT, 'lib', 'market'));
const mcp = require(path.join(ROOT, 'lib', 'mcp'));
const errors = require(path.join(ROOT, 'lib', 'error'));

/** Run a tool as a guest seat (the ALS store the MCP door fills in). */
function guestCall(tool, args = {}) {
    return mcp._requestAls.run({ guest: { id: 'guest:pin', role: 'human', name: 'pin' } }, async () => {
        try {
            const r = await mcp.execute(tool, args);
            return { threw: false, result: r };
        } catch (e) {
            return { threw: true, error: e };
        }
    });
}

async function main() {
    console.log('\n🔒 MARKET CONSENT AT THE DOOR + ADMIN REFUSALS (round 108)\n');

    await test('D1: market_list through the door needs no consent flag (the door states it)', async () => {
        const r = await mcp.execute('market_list', { type: 'knowledge', title: 'door default consent' });
        assert(r && !r.error && r.id, 'door listing refused: ' + JSON.stringify(r).slice(0, 200));
    });

    await test('D2: an explicit consentGiven:false is refused by NAME and stores nothing', async () => {
        const before = market.stats().listings;
        const r = await mcp.execute('market_list', {
            type: 'knowledge', title: 'door explicit no', context: { consentGiven: false }
        });
        assert(r && r.code === 'E_MARKET_CONSENT', 'expected E_MARKET_CONSENT, got ' + JSON.stringify(r).slice(0, 200));
        assert(/consent flag missing/.test(r.error || ''), 'refusal does not name the flag: ' + r.error);
        assert(/market_list/.test(r.error || ''), 'refusal does not name the tool: ' + r.error);
        assert(/consentGiven/.test(r.error || ''), 'refusal does not name the field: ' + r.error);
        assert(r.error !== 'Governance: listing not allowed', 'the refusal still blames governance');
        assert(market.stats().listings === before, 'a refused listing was stored');
    });

    await test('D3: the gate below the door is intact (a library call still needs the flag)', async () => {
        const r = await market.list('knowledge', { title: 'lib no consent' }, { agentId: 'lib-anon' });
        assert(r && r.code === 'E_MARKET_CONSENT', 'gate did not refuse: ' + JSON.stringify(r).slice(0, 200));
    });

    await test('D4: market_bid through the door needs no consent flag', async () => {
        const r = await mcp.execute('market_bid', { title: 'door bid default', reward: 'favor:x' });
        assert(r && !r.error && r.id, 'door bid refused: ' + JSON.stringify(r).slice(0, 200));
    });

    await test('D5: an explicit false on market_bid is refused by name', async () => {
        const r = await mcp.execute('market_bid', { title: 'door bid no', context: { consentGiven: false } });
        assert(r && r.code === 'E_MARKET_CONSENT', 'expected E_MARKET_CONSENT, got ' + JSON.stringify(r).slice(0, 200));
        assert(/market_bid/.test(r.error || ''), 'refusal does not name the tool: ' + r.error);
    });

    await test('D6: market_trade works with no flag, and an explicit false is refused by name', async () => {
        const l = await mcp.execute('market_list', { type: 'knowledge', title: 'trade door barter', price: 'favor:x' });
        assert(l && !l.error && l.id, 'listing for the trade failed: ' + JSON.stringify(l).slice(0, 200));
        const ok = await mcp.execute('market_trade', { listingId: l.id, buyerId: 'door-buyer' });
        assert(ok && !ok.error && ok.id, 'consented trade refused: ' + JSON.stringify(ok).slice(0, 200));

        const l2 = await mcp.execute('market_list', { type: 'knowledge', title: 'trade door no consent', price: 'favor:y' });
        const no = await mcp.execute('market_trade', {
            listingId: l2.id, buyerId: 'door-buyer-2', context: { consentGiven: false }
        });
        assert(no && no.code === 'E_MARKET_CONSENT', 'expected E_MARKET_CONSENT, got ' + JSON.stringify(no).slice(0, 200));
        assert(/market_trade/.test(no.error || ''), 'refusal does not name the tool: ' + no.error);
        const after = await market.get(l2.id);
        assert(after && after.trades === 0, 'a refused trade consumed supply: ' + (after && after.trades));
    });

    await test('D7: the status table answers 400 for a bent request and 403 for an admin refusal', () => {
        const bent = new errors.VantError('bent body', { code: errors.CODES.API_REQUEST_INVALID });
        const denied = new errors.VantError('admin-only', { code: errors.CODES.PERMISSION_DENIED });
        assert(errors.httpStatusFor(bent) === 400, 'API_REQUEST_INVALID mapped to ' + errors.httpStatusFor(bent));
        assert(errors.httpStatusFor(denied) === 403, 'PERMISSION_DENIED mapped to ' + errors.httpStatusFor(denied));
    });

    await test('D8: a guest calling the two admin-only tools answers 403, never Internal error', async () => {
        for (const tool of ['security_pipeline_report', 'pairing_voucher_generate']) {
            const r = await guestCall(tool);
            assert(r.threw, tool + ' did not refuse a guest (the guard must throw)');
            const door = errors.doorErrorBody(r.error, { requestId: 'pin-' + tool });
            assert(door.status === 403, tool + ': status ' + door.status);
            assert(door.body.message !== 'Internal error', tool + ': still the generic fault body');
            assert(door.body.code === 'PERMISSION_DENIED', tool + ': code ' + door.body.code);
            assert(!/granted|vhpair-/.test(JSON.stringify(door.body)), tool + ': a refusal carried a result');
        }
    });

    await test('D9: security_pipeline_report scans the real lib tree', async () => {
        const r = await mcp.execute('security_pipeline_report', {});
        assert(r && r.scanned > 0, 'scanned ' + (r && r.scanned));
        assert(path.resolve(r.dir) === path.resolve(ROOT, 'lib'), 'scanned directory ' + r.dir);
        assert(Array.isArray(r.modules) && r.modules.length > 0, 'no modules in the report');
        assert(Array.isArray(r.unwired), 'no unwired list in the report');
    });

    await test('D10: pairing_voucher_generate still mints a voucher on the admin seat', async () => {
        const r = await mcp.execute('pairing_voucher_generate', {});
        assert(r && r.ok === true, 'generate refused: ' + JSON.stringify(r).slice(0, 200));
        assert(/^vhpair-/.test(r.code || ''), 'voucher shape: ' + JSON.stringify(r).slice(0, 200));
        assert(r.shownOnce === true, 'voucher must say it is shown once');
    });

    console.log(`\n=== Market consent at the door: ${results.passed} passed, ${results.failed} failed ===\n`);
    process.exit(results.failed > 0 ? 1 : 0);
}

main().catch((e) => {
    console.error('Test harness error:', e);
    process.exit(1);
});
