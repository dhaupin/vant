#!/usr/bin/env node
/**
 * (round 120) MCP RETURNED REFUSALS KEEP THEIR CODE.
 *
 * Round 118 fixed market/trust/msg. This sweep found the same drop in the MCP
 * tool handlers of `lib/mcp.js`: a refusal came back as `{ error: '<message>' }`
 * with no code, so a client reading the result could not map a status.
 * Degraded answers (search/citation/resolution catches, connector probes)
 * keep their old shapes and are NOT coded here.
 *
 * PINS:
 *   M1  brain_save / brain_write invalid name -> MCP_INPUT_INVALID (400)
 *   M2  brain_read missing -> BRAIN_NOT_FOUND (404)
 *   M3  brain_write traveler slot bad packet -> E_TRAVELER_ADDRESS (400)
 *   M4  brain_save saveFile error carries its code, fallback STORAGE_ERROR
 *   M5  vant_get_memory missing -> FILE_NOT_FOUND (404)
 *   M6  agent_proto_load / skill_proto_load missing -> NOT_FOUND (404)
 *   M7  vant_call unknown tool -> NOT_FOUND (404), available list kept
 *   M8  recursion_register -> NOT_IMPLEMENTED (500)
 *   M9  vant_storage_* escapes -> PATH_OUTSIDE_ALLOWED_DIRECTORY (400)
 *   M10 vant_compute_* sudo denied -> SANDBOX_EXEC_DENIED (403);
 *       bad func -> MCP_INPUT_INVALID (400)
 *   M11 vant_habitat_agentContext missing -> AGENT_NOT_FOUND (404)
 *   M12 pairing_voucher_generate ledger failure -> STORAGE_ERROR (500)
 *   M13 brain_evolution_start missing method -> NOT_IMPLEMENTED (500)
 *   M14 trust_setRequired missing module -> MODULE_NOT_FOUND (500)
 *   M15 CONTROL: connector probe keeps its degraded shape (no code)
 *
 * Run: node tests/returned-refusal-carry-mcp.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r120-mcp-carry');

process.env.VANT_GATE_QUIET = '1';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const errors = require(path.join(ROOT, 'lib', 'error'));
const { statusForResult } = require(path.join(ROOT, 'lib', 'status-result'));
const mcp = require(path.join(ROOT, 'lib', 'mcp'));

let passed = 0, failed = 0;
const failures = [];
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msgText = name + ': ' + ((e && e.message) || e);
        failures.push(msgText);
        console.log('  \u2717 ' + msgText.split('\n')[0]);
    }
}

const call = (name, args) => {
    const tool = mcp.methods.get(name);
    assert.ok(tool && typeof tool.handler === 'function', 'tool missing: ' + name);
    return tool.handler(args || {});
};

/** Assert the returned refusal names the code, the table gives the status. */
function assertCoded(result, code, status, textPart) {
    assert.ok(result && typeof result === 'object', 'no result object');
    assert.strictEqual(result.code, code, 'code: ' + JSON.stringify(result));
    assert.strictEqual(errors.httpStatusFor({ code }), status, 'table status for ' + code);
    assert.strictEqual(statusForResult(result).status, status, 'statusForResult for ' + code);
    if (textPart) assert.ok(String(result.error || '').includes(textPart),
        'error text changed: ' + JSON.stringify(result.error));
}

async function main() {
    console.log('\n=== returned refusal carry (MCP): pins ===\n');

    await test('M1: brain_save and brain_write invalid names carry MCP_INPUT_INVALID (400)', async () => {
        const a = await call('brain_save', { name: '../evil', content: 'x' });
        assertCoded(a, 'MCP_INPUT_INVALID', 400, 'Invalid brain file name');
        const b = await call('brain_write', { name: '../evil', content: 'x' });
        assertCoded(b, 'MCP_INPUT_INVALID', 400, 'Invalid brain file name');
    });

    await test('M2: brain_read missing carries BRAIN_NOT_FOUND (404)', async () => {
        const r = await call('brain_read', { name: 'r120-missing-brain-xyz' });
        assertCoded(r, 'BRAIN_NOT_FOUND', 404, 'Brain not found: r120-missing-brain-xyz');
    });

    await test('M3: brain_write traveler slot bad packet carries E_TRAVELER_ADDRESS (400)', async () => {
        const name = 'traveler-' + 'a'.repeat(64) + '-tr1.json';
        const r = await call('brain_write', { name, content: 'not-json' });
        assertCoded(r, 'E_TRAVELER_ADDRESS', 400, 'E_TRAVELER_ADDRESS:');
    });

    await test('M4: brain_save saveFile error carries its code, fallback STORAGE_ERROR', async () => {
        const brain = require(path.join(ROOT, 'lib', 'vant')).brain;
        const old = brain.saveFile;
        try {
            brain.saveFile = async () => ({ error: 'disk full pin', code: 'STORAGE_ERROR' });
            const a = await call('brain_save', { name: 'r120-save-err', content: 'x' });
            assertCoded(a, 'STORAGE_ERROR', 500, 'disk full pin');
            brain.saveFile = async () => ({ error: 'disk full no code' });
            const b = await call('brain_save', { name: 'r120-save-err', content: 'x' });
            assertCoded(b, 'STORAGE_ERROR', 500, 'disk full no code');
        } finally {
            brain.saveFile = old;
        }
    });

    await test('M5: vant_get_memory missing carries FILE_NOT_FOUND (404)', async () => {
        const r = await call('vant_get_memory', { category: 'learnings', filename: 'r120-missing-xyz' });
        assertCoded(r, 'FILE_NOT_FOUND', 404, 'Brain file not found');
    });

    await test('M6: proto loaders missing carry NOT_FOUND (404)', async () => {
        const a = await call('agent_proto_load', { name: 'r120-missing-proto' });
        assertCoded(a, 'NOT_FOUND', 404, 'Proto not found: r120-missing-proto');
        const b = await call('skill_proto_load', { name: 'r120-missing-proto' });
        assertCoded(b, 'NOT_FOUND', 404, 'Proto not found: r120-missing-proto');
    });

    await test('M7: vant_call unknown tool carries NOT_FOUND (404), available kept', async () => {
        const r = await call('vant_call', { name: 'r120_no_such_tool', args: {} });
        assertCoded(r, 'NOT_FOUND', 404, 'Tool not found: r120_no_such_tool');
        assert.strictEqual(r.error, 'Tool not found: r120_no_such_tool');
        assert.ok(Array.isArray(r.available) && r.available.length > 0, 'available list dropped');
    });

    await test('M8: recursion_register carries NOT_IMPLEMENTED (500)', async () => {
        const r = await call('recursion_register', {});
        assertCoded(r, 'NOT_IMPLEMENTED', 500, 'Use agent context to register functions securely');
    });

    await test('M9: vant_storage_* escapes carry PATH_OUTSIDE_ALLOWED_DIRECTORY (400)', async () => {
        const a = await call('vant_storage_listRecursive', { dir: '../../etc' });
        assertCoded(a, 'PATH_OUTSIDE_ALLOWED_DIRECTORY', 400, 'Path escapes models root');
        const b = await call('vant_storage_rm', { path: '../../etc/passwd' });
        assertCoded(b, 'PATH_OUTSIDE_ALLOWED_DIRECTORY', 400, 'Path escapes models root');
        const c = await call('vant_storage_cp', { src: '../../etc/passwd', dest: 'models/public/x' });
        assertCoded(c, 'PATH_OUTSIDE_ALLOWED_DIRECTORY', 400, 'Source escapes models root');
        const d = await call('vant_storage_cp', { src: 'models/public/x', dest: '../../etc/x' });
        assertCoded(d, 'PATH_OUTSIDE_ALLOWED_DIRECTORY', 400, 'Destination escapes models root');
        const e = await call('vant_storage_mkdir', { dir: '../../etc' });
        assertCoded(e, 'PATH_OUTSIDE_ALLOWED_DIRECTORY', 400, 'Path escapes models root');
        const f = await call('vant_storage_write', { path: '../../etc/passwd', content: 'x' });
        assertCoded(f, 'PATH_OUTSIDE_ALLOWED_DIRECTORY', 400, 'Path escapes models root');
    });

    await test('M10: compute sudo denial and bad func carry codes', async () => {
        const prev = global._sudo;
        try {
            global._sudo = { can: () => false };
            const a = await call('vant_compute_eval', { code: '1', lang: 'node' });
            assertCoded(a, 'SANDBOX_EXEC_DENIED', 403, 'EPERM: compute not allowed');
            const b = await call('vant_compute_invoke', { func: 'a.b', args: {} });
            assertCoded(b, 'SANDBOX_EXEC_DENIED', 403, 'EPERM: compute not allowed');
            global._sudo = { can: () => true };
            const c = await call('vant_compute_invoke', { func: 'bad func!', args: {} });
            assertCoded(c, 'MCP_INPUT_INVALID', 400, 'func must be a dotted identifier');
        } finally {
            global._sudo = prev;
        }
    });

    await test('M11: vant_habitat_agentContext missing carries AGENT_NOT_FOUND (404)', async () => {
        const r = await call('vant_habitat_agentContext', { agentId: 'r120-missing-agent' });
        assertCoded(r, 'AGENT_NOT_FOUND', 404, 'AGENT_NOT_FOUND: r120-missing-agent');
    });

    await test('M12: pairing_voucher_generate ledger failure carries STORAGE_ERROR (500)', async () => {
        const guests = require(path.join(ROOT, 'lib', 'guests'));
        const old = guests.offerPairing;
        try {
            guests.offerPairing = () => false;
            const r = await call('pairing_voucher_generate', {});
            assertCoded(r, 'STORAGE_ERROR', 500, 'ledger write refused (fail-closed)');
            assert.strictEqual(r.ok, false);
        } finally {
            guests.offerPairing = old;
        }
    });

    await test('M13: brain_evolution_start missing method carries NOT_IMPLEMENTED (500)', async () => {
        const brain = require(path.join(ROOT, 'lib', 'vant')).brain;
        const old = brain.startEvolutionSession;
        try {
            brain.startEvolutionSession = undefined;
            const r = await call('brain_evolution_start', {});
            assertCoded(r, 'NOT_IMPLEMENTED', 500, 'evolution not available');
        } finally {
            brain.startEvolutionSession = old;
        }
    });

    await test('M14: trust_setRequired missing module carries MODULE_NOT_FOUND (500)', async () => {
        const trust = require(path.join(ROOT, 'lib', 'trust'));
        const old = trust.setRequired;
        try {
            trust.setRequired = undefined;
            const r = await call('trust_setRequired', { permission: 'x', minTrust: 0.5 });
            assertCoded(r, 'MODULE_NOT_FOUND', 500, 'Trust module not available');
        } finally {
            trust.setRequired = old;
        }
    });

    await test('M15 CONTROL: connector probe keeps its degraded shape (no code)', async () => {
        const r = await call('vant_connector_connect', { service: 'r120-no-such-service' });
        assert.strictEqual(r.connected, false);
        assert.ok(String(r.error).includes('Unknown connector service'));
        assert.strictEqual(r.code, undefined, 'connector probe gained a code: ' + JSON.stringify(r));
    });

    console.log(`\n=== returned refusal carry (MCP): ${passed} passed, ${failed} failed ===\n`);
    if (failed) {
        console.log('Failures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
}

main().catch((e) => {
    console.error('Test harness error:', e);
    process.exit(1);
});
