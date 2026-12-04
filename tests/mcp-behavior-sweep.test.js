#!/usr/bin/env node
/**
 * (#458) The MCP behavioural sweep: 356 tools, and until now nothing CALLED one.
 *
 * The existing MCP tests assert existence - `for (const t of TOOLS) assert(
 * names.has(t))` - so a handler with a typo, a missing `await`, or a
 * `params.x.y` on an undefined `x` is only found when an agent happens to call
 * it. Every tool already publishes an `inputSchema`, which makes a sweep
 * mechanical: derive a minimal valid payload, call it through the REAL door
 * (`mcp.execute`, the same dispatch `/mcp/exec` uses), classify the answer.
 *
 * The census lives in scripts/audit-mcp-surface.js; this suite pins its shape,
 * not any tool's output:
 *
 *   M1 the sweep covers the whole registry (swept + skipped === total)
 *   M2 every skip names a documented reason, on a tool that still exists
 *   M3 no tool leaks a raw throw (a coded refusal is the accepted answer)
 *   M4 no tool hangs past the per-tool bound
 *   M5 the schema-derived payload survives every declared schema
 *   M6 the run mutated neither the operator brain nor its config (canary)
 *   M7 a deliberately broken handler is classified raw-throw and fails the run
 *   M8 the sweep refuses a real brain, and refuses no brain at all
 *
 * M7 is the discrimination pin: the injected handler is registered through the
 * public `addMethod` seam and swept like any other tool, so the classifier is
 * exercised end to end rather than asserted in prose.
 *
 * Run: node tests/mcp-behavior-sweep.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'audit-mcp-surface.js');
const { spawnCollect } = require('./_child');
const { REASONS } = require(SCRIPT);

// The scratch brain name is ALSO minted as a real repo scratch brain (reaped
// on exit), but the sweep itself runs in a throwaway TREE: `lib/brain.js`
// resolves the models root as `<cwd>/models`, so a child whose cwd is a copy
// cannot write the operator's models/ at all (the crashtest row precedent -
// cwd = the sandbox, absolute requires for the code under test). Belt and
// braces: the script's own canary reports any write that still lands in the
// repo's models/ or config.
const SCRATCH = require('./scratch-brain').scratchBrain('p458-mcp-sweep');
const SWEEP_TIMEOUT_MS = 180000;
const REPORTS = [];
const TREES = [];

/** A throwaway models root: the public template (so reads resolve), an empty
 * private scratch brain, a fresh state.json, and the repo's lib symlinked so
 * the registry is the real one. */
function makeScratchTree() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sweep-'));
    TREES.push(dir);
    fs.mkdirSync(path.join(dir, 'models', 'private', SCRATCH), { recursive: true });
    fs.mkdirSync(path.join(dir, 'models', 'public'), { recursive: true });
    const template = path.join(ROOT, 'models', 'public', 'vant');
    if (fs.existsSync(template)) {
        fs.cpSync(template, path.join(dir, 'models', 'public', 'vant'), { recursive: true });
    }
    fs.writeFileSync(path.join(dir, 'models', 'state.json'),
        JSON.stringify({ stack: ['vant'], currentBrain: 'vant', mode: 'dual' }));
    fs.symlinkSync(path.join(ROOT, 'lib'), path.join(dir, 'lib'), 'dir');
    return dir;
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

function childEnv(overrides) {
    const env = { ...process.env, VANT_GATE_QUIET: '1', VANT_BRAIN_QUIET: '1', VANT_AUDIT_QUIET: '1' };
    delete env.VANT_SWEEP_INJECT_THROW;
    for (const [k, v] of Object.entries(overrides || {})) {
        if (v === undefined) delete env[k];
        else env[k] = v;
    }
    return env;
}

/** Run the census in a child (it owns process exit and the scratch brain) and
 * return { code, report, stderr }. The report is a file because the pod's libs
 * log to stdout; a JSON-on-stdout read would parse their banners. */
async function runSweep(overrides) {
    const reportPath = path.join(ROOT, `.sweep-report-${process.pid}-${REPORTS.length}.json`);
    REPORTS.push(reportPath);
    let outcome = { code: 0, stderr: '' };
    try {
        await spawnCollect(process.execPath, [SCRIPT, '--json=' + reportPath], {
            cwd: makeScratchTree(),
            env: childEnv(overrides),
            label: 'mcp-sweep',
            timeoutMs: SWEEP_TIMEOUT_MS
        });
    } catch (e) {
        outcome = { code: e.code, stderr: String(e.stderr || '') };
    }
    const report = fs.existsSync(reportPath)
        ? JSON.parse(fs.readFileSync(reportPath, 'utf8'))
        : null;
    return { ...outcome, report };
}

function names(rows) {
    return (rows || []).map(r => r.name).join(', ');
}

(async () => {
    console.log('\n🧭  MCP BEHAVIOURAL SWEEP (#458)\n');

    const clean = await runSweep({ VANT_BRAIN: SCRATCH });

    await test('M1 the sweep calls every registered tool (swept + skipped === total)', async () => {
        assert.ok(clean.report, 'no report written; child stderr: ' + clean.stderr.slice(0, 400));
        const mcp = require(path.join(ROOT, 'lib', 'mcp'));
        const registry = mcp.listTools().length;
        assert.strictEqual(clean.report.total, registry, `sweep saw ${clean.report.total} tools, registry has ${registry}`);
        assert.strictEqual(clean.report.swept + clean.report.counts.skipped, clean.report.total, 'a tool was neither swept nor skipped');
        assert.strictEqual(clean.code, 0, 'clean sweep exited ' + clean.code + ': ' + clean.stderr.slice(0, 300));
    });

    await test('M2 every skip carries a documented reason, on a tool that still exists', async () => {
        const mcp = require(path.join(ROOT, 'lib', 'mcp'));
        const registry = new Set(mcp.listTools().map(t => t.name));
        const documented = new Set(Object.values(REASONS));
        const stale = clean.report.skipped.filter(s => !registry.has(s.name)).map(s => s.name);
        assert.deepStrictEqual(stale, [], 'skip entries naming tools that no longer exist: ' + stale.join(', '));
        const undocumented = clean.report.skipped.filter(s => !documented.has(s.reason)).map(s => s.name);
        assert.deepStrictEqual(undocumented, [], 'skips without a documented reason: ' + undocumented.join(', '));
        assert.ok(clean.report.skipped.length > 0, 'the sweep skipped nothing at all - the safety list is gone');
    });

    await test('M3 no tool leaks a raw throw', async () => {
        const raw = clean.report.buckets['raw-throw'];
        assert.deepStrictEqual(raw.map(r => r.name), [], 'raw throws: ' + raw.map(r => `${r.name} [${r.msg}]`).join(' | '));
        assert.ok(clean.report.counts.ok > 0, 'not one tool answered - the sweep is not dispatching');
    });

    await test('M4 no tool hangs past the per-tool bound', async () => {
        const hangs = clean.report.buckets.hang;
        assert.deepStrictEqual(hangs.map(r => r.name), [], 'hangs: ' + names(hangs));
    });

    await test('M5 the schema-derived payload survives every declared schema', async () => {
        const invalid = clean.report.buckets.invalid;
        assert.deepStrictEqual(invalid.map(r => r.name), [],
            'a payload derived FROM the tool schema was rejected BY it: ' + invalid.map(r => `${r.name} [${r.msg}]`).join(' | '));
    });

    await test('M6 the run mutated neither the operator brain nor its config', async () => {
        assert.deepStrictEqual(clean.report.escapes, {},
            'the sweep touched operator state: ' + JSON.stringify(clean.report.escapes));
        assert.deepStrictEqual(clean.report.touched.map(t => t.name), [],
            'tools that wrote outside the scratch brain: ' + names(clean.report.touched));
    });

    await test('M7 a deliberately broken handler is classified raw-throw and fails the run', async () => {
        const injected = await runSweep({ VANT_BRAIN: SCRATCH, VANT_SWEEP_INJECT_THROW: 'sweep_probe_injected' });
        assert.ok(injected.report, 'injected run wrote no report; stderr: ' + injected.stderr.slice(0, 300));
        const raw = injected.report.buckets['raw-throw'].find(r => r.name === 'sweep_probe_injected');
        assert.ok(raw, 'the injected TypeError was not classified raw-throw (buckets: ' + JSON.stringify(injected.report.counts) + ')');
        assert.ok(/TypeError/.test(raw.msg), 'classified, but not by type: ' + raw.msg);
        assert.notStrictEqual(injected.code, 0, 'the sweep passed despite an unallowlisted raw throw');
    });

    await test('M8 the sweep refuses a real brain, and refuses no brain at all', async () => {
        const real = await runSweep({ VANT_BRAIN: 'vant' });
        assert.notStrictEqual(real.code, 0, 'swept against a real brain');
        assert.ok(/REFUSED/.test(real.stderr), 'no refusal message: ' + real.stderr.slice(0, 200));
        const none = await runSweep({ VANT_BRAIN: undefined });
        assert.notStrictEqual(none.code, 0, 'swept with no brain set');
        assert.ok(/REFUSED/.test(none.stderr), 'no refusal message: ' + none.stderr.slice(0, 200));
    });

    for (const p of REPORTS) { try { fs.unlinkSync(p); } catch (_e) { /* already gone */ } }
    for (const d of TREES) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_e) { /* already gone */ } }

    console.log(`\n=== mcp-behavior-sweep: ${passed} passed, ${failed} failed ===`);
    console.log(`    ${clean.report.swept} tools swept (${clean.report.counts.ok} ok, ${clean.report.counts.refused} refused), ${clean.report.counts.skipped} skipped with reasons, ${clean.report.durationMs}ms\n`);
    process.exit(failed > 0 ? 1 : 0);
})();
