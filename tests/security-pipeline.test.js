#!/usr/bin/env node
/**
 * Security Pipeline Scanner tests (prd-web.md 4.4)
 * "scan lib, confirm modules use the middleware pipeline, display lib
 * modules outside the pipeline (unless whitelisted)."
 *
 * Runs against a PLANTED tmp fixture for determinism, plus one live probe
 * of the real lib/ tree (shaped assertions only — the tree changes).
 */

const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const result = fn();
        if (result === true || (result && result.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${result.error || 'failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

console.log('\n🛡️  SECURITY PIPELINE TESTS\n');

const pipeline = require(path.join(ROOT, 'lib', 'security-pipeline'));

// ---- fixture: two modules per the spec, one nit deeper than shallow ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-pipeline-'));
fs.writeFileSync(path.join(tmp, 'wired.js'),
    "const vaf = require('./vaf');\nconst escrow = require('./escrow');\nmodule.exports = {};\n");
fs.writeFileSync(path.join(tmp, 'unwired.js'),
    "module.exports = { note: 'no middleware here' };\n");
fs.writeFileSync(path.join(tmp, 'sanitized.js'),
    "const sandbox = require('./sandbox');\nmodule.exports = {};\n");
fs.mkdirSync(path.join(tmp, 'nested'));
fs.writeFileSync(path.join(tmp, 'nested', 'deep.js'),
    "const vaf = require('./vaf');\nmodule.exports = {};\n");

// ---- fixture: shared gate helper calls, require-only control, role split ----
const gateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-pipeline-gate-'));
const gateCall = "const gate = require('./gate');\nmodule.exports = () => gate.checkCapability('canRead', { scope: 'fixture' });\n";
fs.writeFileSync(path.join(gateTmp, 'gate-direct.js'), gateCall);
fs.writeFileSync(path.join(gateTmp, 'gate-inline.js'),
    "module.exports = () => require('./gate').requireCapability('canWrite', { scope: 'fixture' });\n");
fs.writeFileSync(path.join(gateTmp, 'gate-destructured.js'),
    "const { checkCapability: check } = require('./gate');\nmodule.exports = () => check('canRead', { scope: 'fixture' });\n");
fs.writeFileSync(path.join(gateTmp, 'gate-require-only.js'),
    "const gate = require('./gate');\nmodule.exports = gate;\n");
fs.writeFileSync(path.join(gateTmp, 'mcp.js'), gateCall);
fs.writeFileSync(path.join(gateTmp, 'helper.js'),
    "module.exports = { note: 'no checks here' };\n");

test('scan shape: v-1 report with dir/generatedAt/exempt', () => {
    const r = pipeline.scan(tmp, { maxDepth: 99 });
    if (r.v !== 1) return { error: 'v != 1' };
    if (typeof r.generatedAt !== 'string' || !r.generatedAt) return { error: 'no generatedAt' };
    if (r.dir !== tmp) return { error: 'dir mismatch' };
    if (!Array.isArray(r.modules) || !Array.isArray(r.unwired) || !Array.isArray(r.exempt)) return { error: 'bad arrays' };
    if (!r.entryPoints || !r.helpers) return { error: 'missing entryPoints/helpers groups' };
    if (r.entryPoints.scanned + r.helpers.scanned !== r.modules.length) return { error: 'group counts do not sum to modules' };
    if (r.scanned !== 4) return { error: `scanned ${r.scanned} != 4 (recursion on)` };
    return true;
});

test('wired detection: middleware requires are found per layer', () => {
    const r = pipeline.scan(tmp, { maxDepth: 99 });
    const wired = r.modules.find((m) => m.name === 'wired');
    if (!wired) return { error: 'wired.js missing' };
    if (!wired.layers.vaf || !wired.layers.escrow) return { error: 'vaf/escrow not detected' };
    if (!wired.wired.includes('vaf') || !wired.wired.includes('escrow')) return { error: 'wired list wrong' };
    return true;
});

test('shallow depth (default 1) keeps nested/ out of the top-level scan', () => {
    const r = pipeline.scan(tmp); // default depth
    if (r.modules.some((m) => m.name.startsWith('nested'))) return { error: 'nested module leaked into shallow scan' };
    if (r.scanned !== 3) return { error: `shallow scanned ${r.scanned} != 3` };
    return true;
});

test('nothing wired: unwired stays UNWIRED (nothing greenwashed)', () => {
    const r = pipeline.scan(tmp, { maxDepth: 99 });
    if (!r.unwired.includes('unwired')) return { error: 'unwired.js not reported as unwired' };
    const u = r.modules.find((m) => m.name === 'unwired');
    if (u.wired.length !== 0) return { error: 'unwired module got wired layers' };
    if (u.layers.sandbox || u.layers.vaf || u.layers.qos || u.layers.escrow || u.layers.gate) return { error: 'unwired module got gate flags' };
    return true;
});

test('miscount pin: shared gate helper callers count as gated, require-only does not', () => {
    const r = pipeline.scan(gateTmp);
    for (const name of ['gate-direct', 'gate-inline', 'gate-destructured', 'mcp']) {
        const m = r.modules.find((x) => x.name === name);
        if (!m) return { error: `${name} missing` };
        if (m.layers.gate !== true) return { error: `${name} did not record gate helper evidence` };
        if (!m.wired.includes('gate')) return { error: `${name} wired list lacks gate` };
        if (r.unwired.includes(name)) return { error: `${name} still listed unwired` };
    }
    const requireOnly = r.modules.find((m) => m.name === 'gate-require-only');
    if (!requireOnly) return { error: 'gate-require-only missing' };
    if (requireOnly.layers.gate !== false || requireOnly.wired.length !== 0) {
        return { error: 'requiring gate without calling it must not count as gated' };
    }
    if (!r.unwired.includes('gate-require-only')) return { error: 'require-only control is not listed unwired' };
    return true;
});

test('report separates outward entry points from helpers behind pod doors', () => {
    const r = pipeline.scan(gateTmp);
    if (!r.modules.every((m) => m.role === 'entry' || m.role === 'helper')) return { error: 'module role missing' };
    const mcp = r.modules.find((m) => m.name === 'mcp');
    if (!mcp || mcp.role !== 'entry') return { error: 'mcp fixture not marked as an entry point' };
    if (r.entryPoints.scanned !== 1 || r.entryPoints.gated !== 1 || r.entryPoints.unwired.length !== 0) {
        return { error: `entryPoints group wrong: ${JSON.stringify(r.entryPoints)}` };
    }
    if (r.helpers.scanned !== 5 || r.helpers.gated !== 3) {
        return { error: `helpers group wrong: ${JSON.stringify(r.helpers)}` };
    }
    if (r.helpers.unwired.join(',') !== 'gate-require-only,helper') {
        return { error: `helpers.unwired wrong: ${JSON.stringify(r.helpers.unwired)}` };
    }
    if (r.unwired.join(',') !== 'gate-require-only,helper') {
        return { error: `top-level unwired wrong: ${JSON.stringify(r.unwired)}` };
    }
    return true;
});

test('whitelist: allowed modules are EXEMPT (a stated choice, not a gap)', () => {
    const r = pipeline.scan(tmp, { maxDepth: 99, allow: ['unwired'] });
    if (r.unwired.includes('unwired')) return { error: 'whitelisted module still reported unwired' };
    if (!r.exempt.includes('unwired')) return { error: 'whitelisted module not tagged exempt' };
    if (r.scanned !== 4) return { error: 'exempt module not counted in scanned' };
    // allow.js suffixes and whitespace are normalized by the door verb, but
    // scan() itself takes clean names; '.js'-suffixed names still work here:
    const r2 = pipeline.scan(tmp, { maxDepth: 99, allow: ['unwired.js'] });
    if (!r2.exempt.includes('unwired')) return { error: 'allow with .js suffix not normalized' };
    return true;
});

test('informational layers never gate: audit/habitat do not count as wired', () => {
    const r = pipeline.scan(tmp, { maxDepth: 99 });
    const wired = r.modules.find((m) => m.name === 'wired');
    if (wired.layers.audit !== false || wired.layers.habitat !== false) return { error: 'fixture has no audit — flags must be false' };
    if (pipeline.GATE_LAYERS.includes('audit') || pipeline.GATE_LAYERS.includes('habitat')) return { error: 'informational layers leaked into GATE_LAYERS' };
    return true;
});

test('missing module file stays readable=false honest flag', () => {
    const r = pipeline.scan(tmp, { maxDepth: 99 });
    if (!r.modules.every((m) => m.readable === true)) return { error: 'fixture files should all read' };
    // unreadable dir behaves like an empty scan, never a crash
    const r2 = pipeline.scan(path.join(tmp, 'does-not-exist'));
    if (r2.scanned !== 0) return { error: 'missing dir must scan to zero' };
    return true;
});

// ---- live probe of the REAL lib/ tree (shaped assertions only) ----
test('live lib/ scan: real topology, known wired + known unwired truth', () => {
    const r = pipeline.scan(path.join(ROOT, 'lib'));
    if (r.scanned < 100) return { error: `live lib should hold 100+ modules, got ${r.scanned}` };
    // mcp.js IS the door of the chain: sandbox require is pinned elsewhere in
    // the suite; here we only demand the door carries SOME gate evidence.
    const door = r.modules.find((m) => m.name === 'mcp');
    if (!door) return { error: 'lib/mcp.js not scanned' };
    if (door.wired.length === 0) return { error: 'the door shows no gate wiring evidence' };
    // config.js is a leaf util: zero gate layers is an honest, expected answer.
    const leaf = r.modules.find((m) => m.name === 'theme');
    if (leaf && leaf.wired.length === 0 && !r.unwired.includes('theme')) return { error: 'unwired leaf not listed in unwired[]' };
    return true;
});

// ---- pin for the current miscount on the real lib/ tree ----
// Before this fix the five modules below called ./gate (directly or inline)
// and were still reported in unwired[] because the scanner only counted
// direct sandbox/vaf/qos/escrow requires. They must stay gated, and the
// outward entry points must stay in their own group.
test('miscount pin: real gate-helper callers are gated, not in unwired', () => {
    const r = pipeline.scan(path.join(ROOT, 'lib'));
    for (const name of ['citations', 'health', 'lineage', 'node-registry', 'schema']) {
        const m = r.modules.find((x) => x.name === name);
        if (!m) return { error: `${name} missing from live scan` };
        if (m.layers.gate !== true) return { error: `${name} has no gate helper evidence` };
        if (!m.wired.includes('gate')) return { error: `${name} wired list lacks gate` };
        if (r.unwired.includes(name)) return { error: `${name} still listed unwired (old direct-import miscount)` };
        if (m.role === 'entry' ? r.entryPoints.unwired.includes(name) : r.helpers.unwired.includes(name)) {
            return { error: `${name} is still in its group unwired list` };
        }
    }
    const entryNames = r.modules.filter((m) => m.role === 'entry').map((m) => m.name);
    for (const name of pipeline.ENTRY_POINT_MODULES) {
        if (!entryNames.includes(name)) return { error: `live scan lost entry point ${name}` };
    }
    const crewBus = r.modules.find((m) => m.name === 'crew-bus');
    if (!crewBus || crewBus.role !== 'helper') {
        return { error: 'crew-bus owns no listener: it must be a helper behind webhooks' };
    }
    if (entryNames.includes('theme')) return { error: 'theme is a helper, not an entry point' };
    if (r.entryPoints.unwired.length !== 0) {
        return { error: `live outward entry points without checks: ${r.entryPoints.unwired.join(', ')}` };
    }
    if (r.entryPoints.scanned + r.helpers.scanned !== r.modules.length) {
        return { error: 'live group counts do not sum to modules' };
    }
    return true;
});

fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(gateTmp, { recursive: true, force: true });

console.log(`\n  ${results.passed} passed, ${results.failed} failed\n`);
process.exit(results.failed > 0 ? 1 : 0);
