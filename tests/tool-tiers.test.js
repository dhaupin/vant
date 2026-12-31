#!/usr/bin/env node
/**
 * The MCP tool surface is tiered (vant#684).
 *
 * THE FINDING. A fresh install registered 356 tools and the MCP HTTP door
 * answered every one. The external surface was the whole catalog: free risk for
 * an install that needs a fraction, and an enumeration map for anyone who
 * connects.
 *
 * WHAT THIS SUITE GRADES:
 *   T1  a default install exposes ONLY the core tier: the door list equals the
 *       core list, and every exposed row is core
 *   T2  NO ORACLE: an extended (hidden) tool and an unknown tool answer the
 *       same status and the same body shape through the REAL HTTP door
 *   T3  an enabled extended tool is exposed and the enable is audited
 *   T4  an admin tool needs an explicit grant (enable alone stays hidden)
 *   T5  VANT_TOOL_TIER=all is the operator's explicit no-tier control
 *
 * Isolation: the tier file is brain-scoped and the door binds an ephemeral
 * loopback port, so this suite owns its world.
 *
 * Run: node tests/tool-tiers.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-tool-tiers-'));
process.chdir(TMP_ROOT);
process.env.VANT_BRAIN = 'tier-test';
delete process.env.VANT_TOOL_TIER;
delete process.env.VANT_MCP_REQUIRE_KEY;
fs.mkdirSync(path.join(TMP_ROOT, 'models', 'private', 'tier-test', 'orgchart'), { recursive: true });

const mcp = require(path.join(ROOT, 'lib', 'mcp.js'));
const audit = require(path.join(ROOT, 'lib', 'audit.js'));

const results = { passed: 0, failed: 0 };
async function pin(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

const rows = () => (audit.getLedger() || {}).entries || [];

async function post(port, body) {
    const res = await fetch('http://127.0.0.1:' + port + '/mcp/exec', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* asserted by the caller */ }
    return { status: res.status, json, text };
}

(async () => {
    console.log('\n=== tool-tiers ===\n');

    const door = await mcp.start({ port: 0, bind: '127.0.0.1' });
    try {
        await pin('T1 a default install exposes only the core tier', async () => {
            const surface = mcp.toolSurface();
            assert.strictEqual(surface.tier, 'core', 'default tier is not core: ' + surface.tier);
            const exposed = surface.tools.filter((t) => t.exposed);
            assert.ok(exposed.length > 0, 'nothing is exposed');
            assert.ok(exposed.length < surface.total, 'the whole catalog is still exposed');
            assert.deepStrictEqual(exposed.map((t) => t.name).sort(), [...mcp.TOOL_TIER_CORE].sort(),
                'the exposed set is not exactly the core list');
            const list = await fetch('http://127.0.0.1:' + door.port + '/mcp/tools').then((r) => r.json());
            assert.strictEqual(list.tools.length, mcp.TOOL_TIER_CORE.length,
                'the door lists ' + list.tools.length + ' tools, not the core tier');
            assert.ok(!list.tools.some((t) => t.name === 'brain_write'), 'an extended tool is listed on the door');
        });

        await pin('T2 a hidden tool and an unknown tool answer the SAME shape (no oracle)', async () => {
            const hidden = await post(door.port, { tool: 'brain_write', args: {} });
            const unknown = await post(door.port, { tool: 'definitely_not_a_tool_xyz', args: {} });
            assert.strictEqual(hidden.status, unknown.status, 'status differs: ' + hidden.status + ' vs ' + unknown.status);
            assert.ok(hidden.json && hidden.json.result, 'hidden answer is not the result envelope');
            assert.ok(unknown.json && unknown.json.result, 'unknown answer is not the result envelope');
            assert.strictEqual(hidden.json.result.error, 'not found', 'hidden tool did not answer not found');
            assert.strictEqual(unknown.json.result.error, 'not found', 'unknown tool did not answer not found');
            assert.deepStrictEqual(Object.keys(hidden.json.result).sort(), Object.keys(unknown.json.result).sort(),
                'the two bodies have different shapes');
            // CONTROL: a core tool still runs through the same door.
            const core = await post(door.port, { tool: 'brain_current', args: {} });
            assert.strictEqual(core.status, 200, 'a core call failed: ' + core.status);
            assert.notStrictEqual(core.json.result && core.json.result.error, 'not found',
                'a core tool was refused by the tier gate');
        });

        await pin('T3 an enabled extended tool is exposed, and the enable is audited', async () => {
            const before = rows().filter((r) => r.action === 'tool:tier:enable').length;
            const out = mcp.enableTool('brain_write', { actor: 'test' });
            assert.strictEqual(out.tier, 'extended');
            assert.strictEqual(out.exposed, true, 'an enabled extended tool is still hidden');
            assert.strictEqual(out.audited, true, 'the enable was not audited');
            const after = rows().filter((r) => r.action === 'tool:tier:enable').length;
            assert.strictEqual(after, before + 1, 'no tool:tier:enable row landed');
            const list = await fetch('http://127.0.0.1:' + door.port + '/tools').then((r) => r.json());
            assert.ok(list.some((t) => t.name === 'brain_write'), 'the door list did not pick up the enable');
            mcp.disableTool('brain_write', { actor: 'test' });
            assert.strictEqual(mcp.isToolExposed('brain_write'), false, 'disable did not hide the tool');
        });

        await pin('T4 an admin tool needs an explicit grant', async () => {
            mcp.enableTool('compute_eval', { actor: 'test' });
            assert.strictEqual(mcp.toolTier('compute_eval'), 'admin');
            assert.strictEqual(mcp.isToolExposed('compute_eval'), false, 'enable alone exposed an admin tool');
            mcp.enableTool('compute_eval', { grant: true, actor: 'test' });
            assert.strictEqual(mcp.isToolExposed('compute_eval'), true, 'the grant did not expose the tool');
            mcp.disableTool('compute_eval', { actor: 'test' });
        });

        await pin('T5 VANT_TOOL_TIER=all is the explicit no-tier control', async () => {
            process.env.VANT_TOOL_TIER = 'all';
            try {
                assert.strictEqual(mcp.isToolExposed('brain_write'), true, 'all did not expose an extended tool');
                assert.strictEqual(mcp.isToolExposed('compute_eval'), true, 'all did not expose an admin tool');
            } finally {
                delete process.env.VANT_TOOL_TIER;
            }
        });

        await pin('T6 docs match the live core tier, counts, and write-class names', () => {
            const surface = mcp.toolSurface();
            const coreNames = [...mcp.TOOL_TIER_CORE].sort();
            const liveCore = surface.tools.filter((t) => t.tier === 'core').map((t) => t.name).sort();
            assert.deepStrictEqual(liveCore, coreNames, 'surface core tools differ from TOOL_TIER_CORE');
            // Round 434 added vant_audit_tamper (admin): 354 -> 355, admin 93 -> 94.
            assert.strictEqual(surface.total, 355, 'live tool count drifted from docs: ' + surface.total);
            assert.deepStrictEqual(surface.counts, { core: 15, extended: 246, admin: 94 },
                'live tier counts drifted from docs: ' + JSON.stringify(surface.counts));

            const runtimeDoc = fs.readFileSync(path.join(ROOT, 'docs/runtime/mcp.md'), 'utf8');
            const toolsDoc = fs.readFileSync(path.join(ROOT, 'docs/reference/mcp-tools.md'), 'utf8');
            const pickCoreLine = (text, prefix) => {
                const line = text.split('\n').find((l) => l.startsWith(prefix));
                assert.ok(line, 'core tier line not found: ' + prefix);
                const names = [...line.split('. ')[0].matchAll(/`([^`]+)`/g)].map((m) => m[1]).sort();
                return { names, line };
            };
            const runtimeCore = pickCoreLine(runtimeDoc, 'The current core tier is ');
            const toolsCore = pickCoreLine(toolsDoc, 'The core tier: ');
            assert.deepStrictEqual(runtimeCore.names, coreNames, 'docs/runtime/mcp.md core list differs from live');
            assert.deepStrictEqual(toolsCore.names, coreNames, 'docs/reference/mcp-tools.md core list differs from live');
            assert.ok(runtimeDoc.includes('The current tree has ' + surface.total + ' registered tools: '
                + surface.counts.core + ' core, ' + surface.counts.extended + ' extended, and '
                + surface.counts.admin + ' admin.'), 'docs/runtime/mcp.md tier counts differ from live');

            const writeCore = coreNames.filter((name) => mcp._isMcpWriteMethod(name)).sort();
            assert.deepStrictEqual(writeCore,
                ['brain_current', 'brain_stack', 'vant_boot_status', 'vant_sync_status'].sort(),
                'core write-class set drifted');
            for (const docCore of [runtimeCore, toolsCore]) {
                assert.ok(/classified `write`/.test(docCore.line), 'core line does not state write classification');
                assert.ok(/not a read-only guarantee/.test(docCore.line),
                    'core line does not say core is not a read-only guarantee');
                for (const name of writeCore) {
                    assert.ok(docCore.line.includes('`' + name + '`'),
                        'core line omits write-class tool ' + name);
                }
            }
            assert.ok(!/not tiered yet/.test(toolsDoc), 'tools docs still call stdio or REST untiered');
        });
    } finally {
        if (typeof mcp.stop === 'function') await mcp.stop();
    }

    console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed\n');
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    console.error('tool-tiers crashed: ' + (e && e.stack ? e.stack : e));
    try { mcp.stop(); } catch (_e) { /* already stopped */ }
    process.exit(1);
});
