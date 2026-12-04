#!/usr/bin/env node
/**
 * Security odd jobs (secopps lane) — three defects the earlier passes found and
 * deliberately left open, each pinned so it cannot quietly come back.
 *
 *   H1  a stock hermes connector CONNECTS (untouched sandbox: one advisory)
 *   H2  an explicitly GRANTED network capability connects
 *   H3  an explicitly DENIED one refuses typed, naming the capability
 *       (pre-fix every posture refused with "Sandbox: undefined": the code
 *        read `.allowed` off `sandbox.can()`'s BOOLEAN and asked for a
 *        capability name that does not exist)
 *   C1  `importCrew([])` is REFUSED (pre-fix an array passed the object guard
 *       and imported an empty brain)
 *   C2  control: a plain-object crew still imports
 *   G1  `brain_geo_store` lands in the brain VANT_BRAIN pins (pre-fix the
 *       module-load pointer stored it under the DEFAULT brain)
 *   G2  `vant_memory_address` does the same
 *   G3  the five tools the sweep flagged write ONLY inside the run root —
 *       the real checkout's models/ is byte-identical afterwards. Three of
 *       them (brain_share, brain_link, vant_resolution_track) write SHARED
 *       feeds at the models root on purpose; G3 pins that they stay there
 *       and do not leak into the checkout.
 *
 * Every child process runs with cwd = a throwaway root and its own scratch
 * brain, so nothing here can write the operator's models tree.
 *
 * Run: node tests/secopps-findings.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { runNode } = require('./_child');
const { snapshotRealTree, diffSnapshots } = require('../scripts/cli-census');

const SCRATCH_BRAIN = 'secopps-probe';
const ENV = { ...process.env, VANT_BRAIN: SCRATCH_BRAIN, VANT_GATE_QUIET: '0' };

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

function makeRoot() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-secopps-'));
    fs.mkdirSync(path.join(root, 'models', 'private', 'vant'), { recursive: true });
    fs.mkdirSync(path.join(root, 'models', 'public', 'vant'), { recursive: true });
    return root;
}

/** Run a child with the repo's libs, in a throwaway root; return its RESULT json. */
async function inRoot(body) {
    const root = makeRoot();
    const script = `
        const WT = ${JSON.stringify(ROOT)};
        (async () => {
            ${body}
        })().catch((e) => {
            console.log('RESULT ' + JSON.stringify({ fatal: (e && (e.code || e.message)) || 'unknown' }));
        });`;
    let stdout;
    const files = [];
    try {
        stdout = await runNode(script, { cwd: root, env: ENV, timeoutMs: 90000 });
    } finally {
        // read the tree before removing it
        const walk = (dir) => {
            if (!fs.existsSync(dir)) return;
            for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, ent.name);
                if (ent.isDirectory()) walk(full);
                else files.push(path.relative(root, full).split(path.sep).join('/'));
            }
        };
        walk(path.join(root, 'models'));
        fs.rmSync(root, { recursive: true, force: true });
    }
    const line = String(stdout).split('\n').filter((l) => l.startsWith('RESULT ')).pop();
    assert.ok(line, 'child printed no RESULT line (stdout=' + String(stdout).slice(-400) + ')');
    const parsed = JSON.parse(line.slice('RESULT '.length));
    parsed.files = files;
    return parsed;
}

const HERMES = `require(WT + '/lib/connectors/hermes').HermesConnector`;
const SANDBOX = `require(WT + '/lib/sandbox').defaultSandbox`;

(async () => {
    console.log('security odd jobs');

    // ---- 1. hermes connector reads a capability, not a fiction ------------
    await test('H1: a stock connector connects (untouched sandbox allows, one advisory)', async () => {
        const r = await inRoot(`
            try { await new (${HERMES})({}).connect(); console.log('RESULT ' + JSON.stringify({ ok: true })); }
            catch (e) { console.log('RESULT ' + JSON.stringify({ ok: false, code: e.code || null, message: e.message })); }`);
        assert.strictEqual(r.ok, true, 'stock connect refused: ' + (r.code || r.message || r.fatal));
    });

    await test('H2: an explicitly granted network capability connects', async () => {
        const r = await inRoot(`
            ${SANDBOX}.setCapabilities({ canNetwork: true, canWrite: true });
            try { await new (${HERMES})({}).connect(); console.log('RESULT ' + JSON.stringify({ ok: true })); }
            catch (e) { console.log('RESULT ' + JSON.stringify({ ok: false, code: e.code || null, message: e.message })); }`);
        assert.strictEqual(r.ok, true, 'granted connect refused: ' + (r.code || r.message || r.fatal));
    });

    await test('H3: an explicitly denied capability refuses typed and names it', async () => {
        const r = await inRoot(`
            ${SANDBOX}.setCapabilities({ canNetwork: false, canWrite: true });
            try { await new (${HERMES})({}).connect(); console.log('RESULT ' + JSON.stringify({ ok: true })); }
            catch (e) { console.log('RESULT ' + JSON.stringify({ ok: false, code: e.code || null, message: e.message })); }`);
        assert.strictEqual(r.ok, false, 'a configured deny must refuse');
        assert.strictEqual(r.code, 'SANDBOX_EXEC_DENIED', 'wrong code: ' + r.code);
        assert.match(String(r.message), /canNetwork/, 'the refusal must name the capability, not "undefined"');
    });

    // ---- 2. importCrew refuses a non-plain-object -------------------------
    await test('C1: an array is refused typed (was imported as an empty brain)', async () => {
        const r = await inRoot(`
            const C = new (require(WT + '/lib/connectors/crewai').CrewAIConnector)({});
            try { const b = await C.importCrew([]); console.log('RESULT ' + JSON.stringify({ accepted: true, name: b && b.identity && b.identity.name })); }
            catch (e) { console.log('RESULT ' + JSON.stringify({ accepted: false, code: e.code || null })); }`);
        assert.strictEqual(r.accepted, false, 'importCrew([]) was accepted (name=' + r.name + ')');
        assert.strictEqual(r.code, 'VAF_INPUT_INVALID', 'wrong code: ' + r.code);
    });

    await test('C2: control - a plain-object crew still imports', async () => {
        const r = await inRoot(`
            const C = new (require(WT + '/lib/connectors/crewai').CrewAIConnector)({});
            const b = await C.importCrew({ agents: [{ role: 'r', goal: 'g' }] });
            console.log('RESULT ' + JSON.stringify({ name: b.identity.name, purpose: b.identity.purpose }));`);
        assert.strictEqual(r.name, 'r');
        assert.strictEqual(r.purpose, 'g');
    });

    // ---- 3. brain-scoped tools honour VANT_BRAIN --------------------------
    await test('G1: brain_geo_store stores in the VANT_BRAIN-pinned brain', async () => {
        const r = await inRoot(`
            const mcp = require(WT + '/lib/mcp');
            const out = await mcp.execute('brain_geo_store', { key: 'k1', data: { a: 1 } });
            console.log('RESULT ' + JSON.stringify({ brain: out.brain, stored: out.stored, barcode: out.barcode }));`);
        assert.strictEqual(r.stored, true, 'geo store failed: ' + JSON.stringify(r).slice(0, 300));
        assert.strictEqual(r.brain, SCRATCH_BRAIN, 'stored under "' + r.brain + '" instead of the pinned brain');
        assert.ok(r.files.some((f) => f.startsWith('models/private/' + SCRATCH_BRAIN + '/geometry/')),
            'no geometry file under the pinned brain; files=' + JSON.stringify(r.files));
        assert.ok(!r.files.some((f) => f.startsWith('models/private/vant/geometry/')),
            'geometry leaked into the DEFAULT brain; files=' + JSON.stringify(r.files));
    });

    await test('G2: vant_memory_address addresses in the VANT_BRAIN-pinned brain', async () => {
        const r = await inRoot(`
            const mcp = require(WT + '/lib/mcp');
            const out = await mcp.execute('vant_memory_address', { data: 'hello' });
            console.log('RESULT ' + JSON.stringify({ barcode: out.barcode }));`);
        assert.ok(r.barcode, 'no barcode: ' + JSON.stringify(r).slice(0, 300));
        assert.ok(r.files.some((f) => f.startsWith('models/private/' + SCRATCH_BRAIN + '/geometry/')),
            'no address file under the pinned brain; files=' + JSON.stringify(r.files));
        assert.ok(!r.files.some((f) => f.startsWith('models/private/vant/geometry/')),
            'address leaked into the DEFAULT brain; files=' + JSON.stringify(r.files));
    });

    await test('G3: all five flagged tools write only inside the run root (checkout untouched)', async () => {
        const before = snapshotRealTree(ROOT);
        const r = await inRoot(`
            const mcp = require(WT + '/lib/mcp');
            const out = {};
            for (const [tool, args] of [
                ['brain_geo_store', { key: 'k1', data: { a: 1 } }],
                ['vant_memory_address', { data: 'hello' }],
                ['brain_link', { from: 'a', to: 'b' }],
                ['brain_share', { insight: 'a lesson about testing', tags: ['testing'] }],
                ['vant_resolution_track', { file: 'lib/x.js', change: 'added a pin' }],
            ]) {
                try { out[tool] = await mcp.execute(tool, args); } catch (e) { out[tool] = { threw: e.code || e.message }; }
            }
            console.log('RESULT ' + JSON.stringify(out));`);
        for (const tool of ['brain_geo_store', 'vant_memory_address', 'brain_link', 'brain_share', 'vant_resolution_track']) {
            assert.ok(!r[tool] || !r[tool].threw, tool + ' threw: ' + JSON.stringify(r[tool]));
        }
        const drift = diffSnapshots(before, snapshotRealTree(ROOT));
        assert.deepStrictEqual(drift, [], 'the run wrote into the real checkout: ' + drift.join(', '));
        // The three shared feeds land at the models root by design; the two
        // brain-scoped ones land in the pinned brain. All inside the root.
        for (const rel of ['models/public/insights.json', 'models/public/knowledge-links.json']) {
            assert.ok(r.files.includes(rel), 'missing shared feed ' + rel + '; files=' + JSON.stringify(r.files));
        }
        assert.ok(r.files.some((f) => f.endsWith('.resolution.json')), 'missing resolution ledger; files=' + JSON.stringify(r.files));
    });

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
})();
