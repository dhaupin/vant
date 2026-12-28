#!/usr/bin/env node
/**
 * T1209-VANT-5MHTS wave v14 pins: CLI config/init/repos/snapshot fixes.
 *
 *   R1  `vant init` dispatches without loading lib/vaf first (init repairs
 *       .env/encryption posture and must not be relabeled Unknown command)
 *   R2  encrypted install: `vant init --encrypt-existing` and
 *       `vant init --reanchor-audit-head --json` do not answer Unknown command
 *   R3  `vant config set mcp.requireKey notabool` refuses and persists nothing
 *   R4  valid booleans persist as booleans (`mcp.requireKey`, `storage.autoSync`)
 *   R5  `vant repos --pull` accepts the storage.autoSync opt-in that config set
 *       persisted (no Auto-sync disabled refusal)
 *   R6  `vant snapshot` in a scratch folder seals and writes the scratch brain,
 *       not the source checkout's models/ tree
 *
 * Every case builds its own temp project. Run: node tests/wave-v14-config-init.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VANT = path.join(ROOT, 'bin', 'vant.js');
const SNAPSHOT = path.join(ROOT, 'bin', 'snapshot.js');

let passed = 0;
let failed = 0;
const failures = [];
const temps = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const detail = String((e && e.message) || e).split('\n')[0];
        failures.push(name + ': ' + detail);
        console.log('  \u2717 ' + name + ': ' + detail);
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

function tempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    temps.push(dir);
    return dir;
}

function cleanEnv(extra) {
    const env = { ...process.env, VANT_GATE_QUIET: '1', VANT_NODE_PARITY: 'off' };
    for (const k of ['VANT_BRAIN', 'VANT_BRAIN_PATH', 'VANT_CONFIG', 'VANT_REPO_ROOT',
        'VANT_STORAGE_ENCRYPT', 'VANT_STORAGE_KEY', 'VANT_TOKEN_SECRET',
        'VANT_AUDIT_HEAD_SECRET', 'VANT_AUDIT_HEAD_REQUIRE_DEDICATED', 'NODE_OPTIONS']) {
        delete env[k];
    }
    return Object.assign(env, extra || {});
}

function runNode(script, args, cwd, extraEnv) {
    return spawnSync(process.execPath, [script, ...(args || [])], {
        cwd,
        encoding: 'utf8',
        timeout: 90000,
        env: cleanEnv(extraEnv),
        stdio: ['ignore', 'pipe', 'pipe']
    });
}

function output(r) { return String(r.stdout || '') + String(r.stderr || ''); }

console.log('\nWAVE V14 CONFIG/INIT/REPOS/SNAPSHOT PINS\n');

// R1: dispatcher must not hydrate lib/vaf for `init`.
check('R1 init dispatch skips lib/vaf hydration', () => {
    const dir = tempDir('v14-init-preload-');
    const preload = path.join(dir, 'preload.js');
    const marker = path.join(dir, 'vaf-loads.txt');
    fs.writeFileSync(preload, [
        "const fs = require('fs');",
        "const Module = require('module');",
        'const orig = Module._load;',
        'Module._load = function (request) {',
        "  if (/(^|[\\\\/\\\\])lib[\\\\/\\\\]vaf(\\\\.js)?$/.test(String(request))) {",
        "    try { fs.appendFileSync(process.env.V14_VAF_MARKER, 'vaf\\n'); } catch (e) {}",
        '  }',
        '  return orig.apply(this, arguments);',
        '};',
        ''
    ].join('\n'));
    const r = runNode(VANT, ['init', '--help'], dir, {
        NODE_OPTIONS: '--require ' + preload,
        V14_VAF_MARKER: marker
    });
    assert(r.status === 0, 'vant init --help exited ' + r.status + ': ' + output(r).slice(-200));
    assert(/Usage: vant init/.test(output(r)), 'init help was not shown');
    assert(!fs.existsSync(marker), 'dispatcher loaded lib/vaf before routing init');
});

// R2: encrypted install init migration commands must not answer Unknown command.
check('R2 encrypted install: init --encrypt-existing and reanchor do not print Unknown command', () => {
    const dir = tempDir('v14-init-enc-');
    const first = runNode(VANT, ['init', '--yes'], dir);
    assert(first.status === 0, 'fresh vant init --yes exited ' + first.status + ': ' + output(first).slice(-300));
    const enc = runNode(VANT, ['init', '--encrypt-existing'], dir);
    assert(enc.status === 0, 'init --encrypt-existing exited ' + enc.status + ': ' + output(enc).slice(-300));
    assert(!/Unknown command: init/.test(output(enc)), 'encrypt-existing answered Unknown command: init');
    assert(/existing tree sealed under encryption at rest/.test(output(enc)), 'encrypt-existing did not report sealing: ' + output(enc).slice(-300));
    const re = runNode(VANT, ['init', '--reanchor-audit-head', '--json'], dir);
    assert(!/Unknown command: init/.test(output(re)), 'reanchor answered Unknown command: init');
    let parsed = null;
    try { parsed = JSON.parse(String(re.stdout || '').trim()); } catch (e) { /* asserted below */ }
    assert(parsed && typeof parsed.ok === 'boolean', 'reanchor --json did not print a JSON result: ' + output(re).slice(-300));
});

// R3/R4: config boolean validation + boolean persistence.
check('R3 invalid mcp.requireKey boolean is refused and not persisted', () => {
    const dir = tempDir('v14-config-bad-');
    const r = runNode(VANT, ['config', 'set', 'mcp.requireKey', 'notabool'], dir);
    assert(r.status !== 0, 'invalid boolean exited 0: ' + output(r));
    assert(/must be a boolean/i.test(output(r)), 'refusal does not explain the boolean contract: ' + output(r));
    assert(!/Set mcp\.requireKey/.test(output(r)), 'invalid boolean reported success');
    const cfgPath = path.join(dir, 'models', 'private', 'vant', 'config.json');
    assert(!fs.existsSync(cfgPath), 'refused boolean write still created config.json');
});

check('R4 valid booleans persist as booleans in the brain config', () => {
    const dir = tempDir('v14-config-bool-');
    const r1 = runNode(VANT, ['config', 'set', 'mcp.requireKey', 'true'], dir);
    assert(r1.status === 0, 'mcp.requireKey true exited ' + r1.status + ': ' + output(r1));
    const r2 = runNode(VANT, ['config', 'set', 'storage.autoSync', 'true'], dir);
    assert(r2.status === 0, 'storage.autoSync true exited ' + r2.status + ': ' + output(r2));
    const cfgPath = path.join(dir, 'models', 'private', 'vant', 'config.json');
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert(raw.mcp && raw.mcp.requireKey === true, 'mcp.requireKey was not persisted as boolean true: ' + JSON.stringify(raw));
    assert(raw.storage && raw.storage.autoSync === true, 'storage.autoSync was not persisted as boolean true: ' + JSON.stringify(raw));
});

// R5: repos --pull reads the CLI-written autoSync opt-in through the same resolver.
check('R5 repos --pull accepts storage.autoSync set through the CLI', () => {
    const dir = tempDir('v14-repos-auto-');
    const set = runNode(VANT, ['config', 'set', 'storage.autoSync', 'true'], dir);
    assert(set.status === 0, 'config set storage.autoSync exited ' + set.status + ': ' + output(set));
    const pull = runNode(VANT, ['repos', '--pull'], dir);
    const out = output(pull);
    assert(!/Auto-sync disabled/.test(out), 'repos --pull still refused the persisted opt-in: ' + out);
    assert(/Nothing mounted to pull/.test(out), 'expected the empty-mounts verdict, got: ' + out);
});

// R6: snapshot anchors content/output to the caller project, not the package checkout.
check('R6 vant snapshot in a scratch folder seals the scratch brain', () => {
    const dir = tempDir('v14-snapshot-scratch-');
    const brain = path.join(dir, 'models', 'private', 'vant');
    fs.mkdirSync(brain, { recursive: true });
    fs.mkdirSync(path.join(dir, 'models', 'public', 'vant'), { recursive: true });
    const marker = 'SCRATCH-BRAIN-MARKER-' + process.pid;
    fs.writeFileSync(path.join(brain, 'identity.md'), '# identity\n\n' + marker + '\n');
    fs.writeFileSync(path.join(dir, 'models', 'state.json'), JSON.stringify({ stack: ['vant'], currentBrain: 'vant' }) + '\n');
    const snap = runNode(SNAPSHOT, ['--brain', 'vant', '--password', 'snapv14', '--output', 'snap.svg'], dir);
    assert(snap.status === 0, 'snapshot exited ' + snap.status + ': ' + output(snap).slice(-300));
    assert(fs.existsSync(path.join(dir, 'snap.svg')), 'snapshot did not write snap.svg in the scratch folder');
    assert(fs.existsSync(path.join(dir, 'snap.svg.sha256')), 'sha256 sidecar missing in scratch folder');
    assert(!fs.existsSync(path.join(ROOT, 'snap.svg')), 'snapshot leaked into the package checkout');
    const decode = runNode('-e', [`
const t = require(${JSON.stringify(path.join(ROOT, 'lib', 'transform'))});
t.fromHorcrux('snap.svg', { password: 'snapv14' }).then((d) => {
    const text = JSON.stringify(d);
    const files = d.brainStorage && d.brainStorage.brains && d.brainStorage.brains.vant && d.brainStorage.brains.vant.files || [];
    console.log('DECODED=' + JSON.stringify({ marker: text.includes(${JSON.stringify(marker)}), files: files.map((f) => f.path) }));
}).catch((e) => { console.error(e.message); process.exit(1); });
`], dir, { VANT_GATE_STRICT: '0' });
    assert(decode.status === 0, 'snapshot decode failed: ' + output(decode).slice(-300));
    const m = /DECODED=(\{.*\})/.exec(String(decode.stdout || ''));
    assert(m, 'decode printed no verdict: ' + output(decode));
    const decoded = JSON.parse(m[1]);
    assert(decoded.marker === true, 'snapshot payload is missing the scratch brain marker');
    assert(decoded.files.includes('identity.md'), 'snapshot brainStorage missing scratch identity.md: ' + JSON.stringify(decoded.files));
});

for (const dir of temps) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

console.log(`\n=== wave-v14-config-init: ${passed} passed, ${failed} failed ===`);
if (failed) {
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
