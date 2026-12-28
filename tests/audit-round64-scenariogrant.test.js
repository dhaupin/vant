'use strict';
// (T1205-VANT-Z1KKV) This suite pins the legacy untouched-stub posture control.
process.env.VANT_GATE_STRICT = process.env.VANT_GATE_STRICT ?? '0';
/**
 * Audit round 64, lane 1 — the MCP scenario door's capability lift.
 *
 * MEASURED DEFECT (HEAD): `vant_scenario_crew` called
 * `sandbox.defaultSandbox.setCapabilities({canRead:true,canWrite:true,canSpawn:true})`
 * with a "for THIS execution ... Persist-free" comment, but nothing undid it.
 * One door call left canWrite/canSpawn true for every LATER call in the
 * process, overwrote a host's explicit `canWrite:false`, and marked the
 * sandbox explicitly configured (which changes every other module's gate
 * posture). The fix borrows the posture only for the untouched stub, refuses
 * typed when the host configured a denial, and restores the table plus the
 * explicit/boot markers in `finally`.
 *
 * Pins:
 *   T1  a refused assembly leaves the capability table byte-identical (RED pre-fix)
 *   T2  it also leaves the explicit-configured and boot markers untouched (RED pre-fix)
 *   T3  a THROWING assembly still restores the borrowed table (RED pre-fix)
 *   T4  a host-configured canWrite:false is not overridden - typed refusal,
 *       table unchanged (RED pre-fix)
 *   T5  CONTROL: the untouched default posture is not blocked by the gate
 *       (the assembly's own refusal is what comes back)
 *   T6  the sandbox's live canWrite verdict after the call equals the one
 *       before it (RED pre-fix)
 *
 * Every state write lands in a temp tree; the real models/ tree is untouched.
 */
const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r64-scenariogrant-'));
process.env.VANT_TMP_ROOT = TMP;
process.env.VANT_BRAIN = path.join(TMP, 'brain');
process.env.VANT_GATE_QUIET = '1';

const sandbox = require('../lib/sandbox');
const scenario = require('../lib/scenario');
const mcp = require('../lib/mcp');

const SB = sandbox.defaultSandbox;

let passed = 0, failed = 0;
async function ok(name, fn) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.log('  ✗ ' + name + ': ' + e.message); }
}

function snapshot() {
    return {
        capabilities: SB.getCapabilities(),
        explicitlyConfigured: SB._explicitlyConfigured === true,
        bootConfigured: SB._bootConfigured === true,
        canWrite: SB.can('canWrite')
    };
}

// Direct assignment: setCapabilities() would re-mark the sandbox as
// host-configured, which is the very state under test.
function restore(s) {
    SB.capabilities = { ...s.capabilities };
    SB._explicitlyConfigured = s.explicitlyConfigured;
    SB._bootConfigured = s.bootConfigured;
}

function scenarioCrew() {
    const tool = mcp.methods.get('vant_scenario_crew');
    assert(tool && typeof tool.handler === 'function', 'vant_scenario_crew handler is not registered');
    return tool;
}

(async () => {
    // ---- T1: a refused assembly must not change the capability table ------
    await ok('R64-L1-T1 a refused assembly leaves the capability table unchanged', async () => {
        const before = snapshot();
        try {
            const r = await scenarioCrew().handler({ name: '!!', agents: 2, budget: 2 });
            assert.strictEqual(r.ok, false, 'an invalid crew name must refuse');
            assert.deepStrictEqual(SB.getCapabilities(), before.capabilities,
                'the door lift outlived the call');
        } finally {
            restore(before);
        }
    });

    // ---- T2: markers restored too -----------------------------------------
    await ok('R64-L1-T2 the explicit-configured and boot markers are untouched', async () => {
        const before = snapshot();
        try {
            await scenarioCrew().handler({ name: '!!', agents: 2, budget: 2 });
            assert.strictEqual(SB._explicitlyConfigured, before.explicitlyConfigured,
                'the lift marked the sandbox explicitly configured');
            assert.strictEqual(SB._bootConfigured, before.bootConfigured,
                'the lift cleared the boot marker');
        } finally {
            restore(before);
        }
    });

    // ---- T3: a throwing assembly still restores ---------------------------
    await ok('R64-L1-T3 a throwing assembly still restores the borrowed table', async () => {
        const before = snapshot();
        const realAssemble = scenario.assembleCrew;
        scenario.assembleCrew = () => { throw new Error('pinned assembly failure'); };
        try {
            const r = await scenarioCrew().handler({ name: 'crew-t3', agents: 2, budget: 5 });
            assert.strictEqual(r.ok, false, 'the throw must answer a refusal');
            assert.deepStrictEqual(SB.getCapabilities(), before.capabilities,
                'the lift survived a throw');
        } finally {
            scenario.assembleCrew = realAssemble;
            restore(before);
        }
    });

    // ---- T4: a configured denial wins -------------------------------------
    await ok('R64-L1-T4 a host-configured canWrite:false is not overridden', async () => {
        const before = snapshot();
        try {
            SB.setCapabilities({ canWrite: false });
            const afterConfigure = SB.getCapabilities();
            const r = await scenarioCrew().handler({ name: 'crew-t4', agents: 2, budget: 5 });
            assert.strictEqual(r.ok, false, 'a configured denial must refuse');
            assert.strictEqual(r.code, 'CAPABILITY_NOT_ALLOWED',
                'the refusal must name the gate code, got ' + r.code);
            assert.strictEqual(SB.getCapabilities().canWrite, afterConfigure.canWrite,
                'the handler overrode the configured denial');
        } finally {
            restore(before);
        }
    });

    // ---- T5: CONTROL - the untouched stub is not gate-blocked -------------
    await ok('R64-L1-T5 CONTROL the untouched default posture reaches the assembly', async () => {
        const before = snapshot();
        assert.strictEqual(before.explicitlyConfigured, false,
            'this control needs an untouched sandbox (another pin leaked its restore)');
        try {
            const r = await scenarioCrew().handler({ name: '!!', agents: 2, budget: 2 });
            assert.strictEqual(r.code, 'E_SCENARIO_NAME',
                'expected the assembly own refusal, got ' + r.code);
        } finally {
            restore(before);
        }
    });

    // ---- T6: the live verdict, not just the table -------------------------
    await ok('R64-L1-T6 the live canWrite verdict after the call equals the one before it', async () => {
        const before = snapshot();
        try {
            await scenarioCrew().handler({ name: '!!', agents: 2, budget: 2 });
            assert.strictEqual(SB.can('canWrite'), before.canWrite,
                'can(canWrite) changed across the call');
        } finally {
            restore(before);
            try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }
        }
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exit(failed > 0 ? 1 : 0);
})();
