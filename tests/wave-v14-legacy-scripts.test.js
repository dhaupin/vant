#!/usr/bin/env node
/**
 * Wave v14 receipts (T1214-VANT-71W4M): legacy script and entrypoint bugs.
 *
 *   L1  scripts/verify-backup.js verifies a fresh JSON backup from an
 *       encrypted install (sealed records unsealed through VANT_STORAGE_KEY
 *       from the install .env; the live artifact is unchanged)
 *   L2  a tampered sealed JSON backup is still refused (no weakening)
 *   L3  scripts/verify-backup.js refuses a sealed JSON backup without a key
 *   L4  bin/load.sh delegates to bin/load.js: --help and current config layout
 *   L5  lib/stego.js direct run: --help exits 0 and points at bin/stego.js
 *   L6  lib/stego.js direct run: unknown args exit non-zero
 *   L7  requiring lib/stego.js as a library is unchanged
 *
 * Run: node tests/wave-v14-legacy-scripts.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const INIT = path.join(ROOT, 'bin', 'init.js');
const VANT = path.join(ROOT, 'bin', 'vant.js');
const VERIFY = path.join(ROOT, 'scripts', 'verify-backup.js');
const LOAD_SH = path.join(ROOT, 'bin', 'load.sh');
const STEGO_LIB = path.join(ROOT, 'lib', 'stego.js');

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
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-wave14-' + prefix + '-'));
    temps.push(d);
    return d;
}

function cleanEnv(extra = {}) {
    const env = Object.assign({}, process.env, {
        VANT_BRAIN: '',
        VANT_GATE_QUIET: '1',
        VANT_GATE_STRICT: '0'
    });
    for (const key of [
        'VANT_STORAGE_KEY', 'VANT_STORAGE_ENCRYPT', 'VANT_TOKEN_SECRET',
        'VANT_AUDIT_HEAD_SECRET', 'VANT_BRAIN_PASSWORD', 'GITHUB_TOKEN'
    ]) delete env[key];
    return Object.assign(env, extra);
}

function runNode(args, cwd, extraEnv) {
    return spawnSync(process.execPath, args, {
        cwd,
        encoding: 'utf8',
        timeout: 120000,
        killSignal: 'SIGKILL',
        env: cleanEnv(extraEnv)
    });
}

function newestJson(dir) {
    const names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
    if (!names.length) return null;
    return names.map((n) => path.join(dir, n))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}

console.log('\n=== wave v14 legacy scripts (T1214-VANT-71W4M) ===\n');

let encryptedWorld = null;
function makeEncryptedBackup() {
    if (encryptedWorld) return encryptedWorld;
    const cwd = tempDir('enc');
    const home = tempDir('home');
    const init = runNode([INIT, '--yes'], cwd, { HOME: home });
    assert(init.signal === null && init.status === 0,
        'init failed (' + init.status + '/' + init.signal + '): ' + String(init.stderr || init.stdout).slice(-400));
    assert(fs.existsSync(path.join(cwd, '.env')), 'fresh init did not write .env');
    const created = runNode([VANT, 'backup', 'create', '--type', 'json'], cwd, { HOME: home });
    assert(created.signal === null && created.status === 0,
        'backup create failed (' + created.status + '): ' + String(created.stderr || created.stdout).slice(-400));
    const artifact = newestJson(path.join(cwd, 'models', 'backup'));
    assert(artifact && fs.existsSync(artifact), 'backup create wrote no JSON artifact');
    encryptedWorld = { cwd, home, artifact };
    return encryptedWorld;
}

check('L1 verify-backup verifies a fresh JSON backup from an encrypted install', () => {
    const { cwd, home, artifact } = makeEncryptedBackup();
    const before = fs.readFileSync(artifact, 'utf8');
    const r = runNode([VERIFY, artifact, '--json'], cwd, { HOME: home });
    assert(r.signal === null, 'verify killed by ' + r.signal);
    assert(r.status === 0, 'verify exited ' + r.status + ': ' + String(r.stderr || r.stdout).slice(-500));
    let v;
    try { v = JSON.parse(r.stdout); } catch (e) { throw new Error('--json output did not parse: ' + r.stdout.slice(0, 200)); }
    assert(v.ok === true && v.verdict === 'restorable', 'verdict was not restorable: ' + JSON.stringify(v.failures));
    assert(v.restored.files > 0 && v.checked.json > 0, 'sealed JSON record was not restored and parsed');
    assert(v.artifact.path === artifact && v.artifact.encrypted === true, 'artifact receipt lost path/encrypted state');
    assert(v.warnings.some((w) => w.code === 'AT_REST_SEALED'), 'missing sealed-record warning');
    assert(fs.readFileSync(artifact, 'utf8') === before, 'verify-backup mutated the live artifact');
});

check('L2 verify-backup still refuses a tampered sealed JSON backup', () => {
    const { cwd, home, artifact } = makeEncryptedBackup();
    const doc = JSON.parse(fs.readFileSync(artifact, 'utf8'));
    const rec = doc.payload.brainStorage.brains.vant.files.find((f) => f.path === 'config.json');
    assert(rec && String(rec.content).startsWith('vant-enc:v1:'), 'seed drift: config.json is not sealed');
    const last = rec.content.slice(-1);
    rec.content = rec.content.slice(0, -1) + (last === 'a' ? 'b' : 'a');
    const tampered = path.join(cwd, 'models', 'backup', 'tampered.json');
    fs.writeFileSync(tampered, JSON.stringify(doc, null, 2));
    const r = runNode([VERIFY, tampered, '--json'], cwd, { HOME: home });
    assert(r.status === 1, 'tampered artifact exited ' + r.status + ', want 1');
    const v = JSON.parse(r.stdout);
    assert(v.ok === false && v.verdict === 'refused', 'tampered artifact was not refused');
    assert(v.failures.some((f) => f.code === 'E_ARTIFACT_UNDECODABLE'), 'tamper refusal lost typed code: ' + JSON.stringify(v.failures));
});

check('L3 verify-backup refuses a sealed JSON backup without VANT_STORAGE_KEY', () => {
    const { home, artifact } = makeEncryptedBackup();
    const noEnv = tempDir('noenv');
    // No .env in cwd and no exported key: the sealed records cannot open.
    const r = runNode([VERIFY, artifact, '--json'], noEnv, { HOME: home });
    assert(r.status === 1, 'missing-key verify exited ' + r.status + ', want 1');
    const v = JSON.parse(r.stdout);
    assert(v.ok === false && v.failures.some((f) => f.code === 'E_ARTIFACT_UNDECODABLE'),
        'missing-key refusal did not name undecodable: ' + JSON.stringify(v.failures));
    assert(/VANT_STORAGE_KEY/.test(v.failures[0].message), 'refusal did not name VANT_STORAGE_KEY');
});

check('L4 bin/load.sh delegates to bin/load.js and reads the current layout/config.ini', () => {
    const cwd = tempDir('load');
    const brain = path.join(cwd, 'models', 'private', 'vant');
    fs.mkdirSync(brain, { recursive: true });
    fs.writeFileSync(path.join(brain, 'identity.md'), '# identity\n\nNAME: Temp Brain\n');
    fs.writeFileSync(path.join(cwd, 'config.ini'), 'VANT_VERSION=v0.8.6\nMODEL_PATH=models/private/vant\n');
    const help = spawnSync('bash', [LOAD_SH, '--help'], { cwd, encoding: 'utf8', timeout: 30000, env: cleanEnv() });
    assert(help.status === 0 && /Usage: vant load/.test(help.stdout), 'load.sh --help did not delegate: ' + help.stdout + help.stderr);
    assert(!/Loading VANT/.test(help.stdout), 'load.sh still runs the old shell loader');
    const loaded = spawnSync('bash', [LOAD_SH], { cwd, encoding: 'utf8', timeout: 30000, env: cleanEnv() });
    assert(loaded.status === 0, 'load.sh exited ' + loaded.status + ': ' + loaded.stderr.slice(-300));
    assert(/Loaded config: config\.ini/.test(loaded.stdout), 'load.sh did not read config.ini: ' + loaded.stdout);
    assert(/Brain loaded: models\/private\/vant/.test(loaded.stdout), 'load.sh did not load current brain layout: ' + loaded.stdout);
});

check('L5 lib/stego.js --help shows library usage and exits 0', () => {
    const r = runNode([STEGO_LIB, '--help'], ROOT);
    assert(r.status === 0, 'stego --help exited ' + r.status);
    assert(/library module/i.test(r.stdout) && /bin\/stego\.js --help/.test(r.stdout),
        'stego --help did not point at the real CLI: ' + r.stdout);
});

check('L6 lib/stego.js unknown arguments exit non-zero', () => {
    const r = runNode([STEGO_LIB, 'bogus'], ROOT);
    assert(r.status !== 0, 'unknown args exited 0');
    assert(r.status === 2, 'unknown args exited ' + r.status + ', want 2');
    assert(/no standalone commands/.test(r.stderr), 'unknown args printed no usage error: ' + r.stderr);
});

check('L7 requiring lib/stego.js as a library is unchanged', () => {
    const probe = 'const s = require(' + JSON.stringify(STEGO_LIB) + ');'
        + 'if (typeof s.encode !== "function" || typeof s.decode !== "function" || typeof s.encodeSvg !== "function") process.exit(1);'
        + 'if (s.version !== "0.8.6") process.exit(2);'
        + 'process.stdout.write("ok");';
    const r = runNode(['-e', probe], ROOT);
    assert(r.status === 0 && r.stdout === 'ok', 'library require changed: ' + r.status + ' ' + r.stderr);
});

for (const d of temps) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* tmp */ }
}

console.log('\n=== wave v14 legacy scripts: ' + passed + ' passed, ' + failed + ' failed ===\n');
if (failures.length) for (const f of failures) console.error('  ' + f);
process.exitCode = failed ? 1 : 0;
