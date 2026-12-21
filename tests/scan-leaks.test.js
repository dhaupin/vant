#!/usr/bin/env node
/**
 * scripts/scan-leaks.js pins.
 *
 * The scanner is the thing that answers "is the brain still private?", so it
 * must (a) catch a real leak, (b) not cry wolf on the repo's own PEM-header
 * constant or on crashtest fixtures, and (c) refuse to bless a tree whose
 * brain is not gitignored.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCANNER = path.join(ROOT, 'scripts', 'scan-leaks.js');

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + e.message.split('\n')[0]); }
}

function sandbox() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-leaks-'));
    execFileSync('git', ['init', '-q'], { timeout: 30000, cwd: dir });
    fs.mkdirSync(path.join(dir, 'models', 'private'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.gitignore'), 'models/private/\n');
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = 1;\n');
    fs.writeFileSync(path.join(dir, 'models', 'private', 'identity.md'), '# private\n');
    execFileSync('git', ['add', 'index.js', '.gitignore'], { timeout: 30000, cwd: dir });
    return dir;
}
function scan(dir) {
    const r = spawnSync(process.execPath, [SCANNER, '--json', '--target', dir], { timeout: 30000, encoding: 'utf8' });
    return { code: r.status, report: JSON.parse(r.stdout) };
}
function scanDir(dir) {
    const r = spawnSync(process.execPath, [SCANNER, '--json', '--dir', dir], { timeout: 30000, encoding: 'utf8' });
    return { code: r.status, report: JSON.parse(r.stdout) };
}
function artifact() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-leaks-dist-'));
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    return dir;
}
const ids = (report) => report.findings.map((f) => f.id);

test('a clean tree with an ignored brain passes', () => {
    const dir = sandbox();
    const { code, report } = scan(dir);
    assert.strictEqual(code, 0, 'expected exit 0, got ' + code + ' ' + JSON.stringify(report.findings));
    assert.strictEqual(report.counts.fail, 0);
    assert.ok(!ids(report).includes('ignore-coverage'));
    assert.ok(ids(report).includes('brain-in-tree'), 'the untracked brain should be reported as info');
});

test('a placeholder word elsewhere on the line does not blind the scanner', () => {
    // The placeholder exemption used to test the whole LINE, so one sample URL
    // hid every secret beside it. Same law as lib/stone-secrets.js.
    const dir = sandbox();
    const key = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
    fs.writeFileSync(path.join(dir, 'leak.js'),
        'const url = "https://api.example.com"; const token = "' + key + '";\n');
    execFileSync('git', ['add', 'leak.js'], { timeout: 30000, cwd: dir });
    const { code, report } = scan(dir);
    assert.notStrictEqual(code, 0, 'a real token beside a sample URL must fail the scan');
    assert.ok(ids(report).includes('github-token'), JSON.stringify(ids(report)));
});

test('a placeholder VALUE is still exempt', () => {
    const dir = sandbox();
    fs.writeFileSync(path.join(dir, 'doc.md'), 'token: your-token-here-0000000000\n');
    execFileSync('git', ['add', 'doc.md'], { timeout: 30000, cwd: dir });
    const { report } = scan(dir);
    assert.strictEqual(report.counts.fail, 0, JSON.stringify(report.findings));
});

test('a tracked AWS key fails', () => {
    const dir = sandbox();
    fs.writeFileSync(path.join(dir, 'leak.js'), "const k = 'AKIA" + 'Q'.repeat(16) + "';\n");
    execFileSync('git', ['add', 'leak.js'], { timeout: 30000, cwd: dir });
    const { code, report } = scan(dir);
    assert.strictEqual(code, 1, 'a real key must fail the scan');
    assert.ok(ids(report).includes('aws-access-key'));
});

test('an assignment is caught in the shape a real file uses (JSON and ini)', () => {
    // The pattern demanded `key[:=]"value"` - quotes around the VALUE and none
    // around the KEY - which is only the YAML spelling. A JSON key's closing
    // quote (`"api_key": "..."`) never matched, and an ini/env line
    // (`API_KEY=...`) has no quotes at all, so the two shapes a real config
    // actually uses were invisible to the scanner that answers "is the brain
    // still private?".
    const dir = sandbox();
    fs.writeFileSync(path.join(dir, 'conf.json'), JSON.stringify({ api_key: 'abcdefghijklmnop' }) + '\n');
    fs.writeFileSync(path.join(dir, 'conf.ini'), 'OPENAI_API_KEY=sk-proj-Ab3xK9mQ2pL7vR4t\n');
    execFileSync('git', ['add', 'conf.json', 'conf.ini'], { timeout: 30000, cwd: dir });
    const { report } = scan(dir);
    const hits = (report.findings || []).filter((f) => f.id === 'secret-assign').map((f) => f.file);
    assert.ok(hits.includes('conf.json'), 'a JSON-quoted assignment was not seen: ' + JSON.stringify(report.findings));
    assert.ok(hits.includes('conf.ini'), 'an ini/env assignment was not seen: ' + JSON.stringify(report.findings));
});

test('an identifier expression is not an assignment secret (no false positive)', () => {
    const dir = sandbox();
    fs.writeFileSync(path.join(dir, 'expr.js'),
        "const token = process.env.GITHUB_TOKEN;\n"
        + "const secret = process.env.VANT_MESH_SECRET || 'vant-mesh';\n"
        + "password = config.resolveFilenamePassword(target);\n");
    execFileSync('git', ['add', 'expr.js'], { timeout: 30000, cwd: dir });
    const { code, report } = scan(dir);
    assert.ok(!ids(report).includes('secret-assign'), 'a variable reference is not a literal: ' + JSON.stringify(report.findings));
    assert.strictEqual(code, 0);
});

test('a PEM header CONSTANT alone is not a key (no false positive)', () => {
    const dir = sandbox();
    fs.writeFileSync(path.join(dir, 'keys.js'), "const H = '-----BEGIN PRIVATE KEY-----';\nmodule.exports = H;\n");
    execFileSync('git', ['add', 'keys.js'], { timeout: 30000, cwd: dir });
    const { code, report } = scan(dir);
    assert.strictEqual(code, 0, 'a header constant must not fail: ' + JSON.stringify(report.findings));
    assert.ok(!ids(report).includes('private-key-block'));
});

test('a real PEM key block fails', () => {
    const dir = sandbox();
    const body = 'MIIEowIBAAKCAQEA' + 'a'.repeat(64);
    fs.writeFileSync(path.join(dir, 'k.pem.txt'), '-----BEGIN RSA PRIVATE KEY-----\n' + body + '\n-----END RSA PRIVATE KEY-----\n');
    execFileSync('git', ['add', 'k.pem.txt'], { timeout: 30000, cwd: dir });
    const { code, report } = scan(dir);
    assert.strictEqual(code, 1);
    assert.ok(ids(report).includes('private-key-block'));
});

test('a tracked private path fails', () => {
    const dir = sandbox();
    execFileSync('git', ['add', '-f', 'models/private/identity.md'], { timeout: 30000, cwd: dir });
    const { code, report } = scan(dir);
    assert.strictEqual(code, 1);
    assert.ok(ids(report).includes('tracked-private'));
});

test('a tree whose brain is NOT gitignored fails ignore-coverage', () => {
    const dir = sandbox();
    fs.writeFileSync(path.join(dir, '.gitignore'), '# nothing\n');
    execFileSync('git', ['add', '.gitignore'], { timeout: 30000, cwd: dir });
    const { code, report } = scan(dir);
    assert.strictEqual(code, 1);
    assert.ok(ids(report).includes('ignore-coverage'));
});

test('a subdirectory target does not invent an ignore-coverage leak', () => {
    const dir = sandbox();
    const sub = path.join(dir, 'models');
    const { code, report } = scan(sub);
    assert.strictEqual(code, 0, 'a subdir target must not fail: ' + JSON.stringify(report.findings));
    assert.ok(!ids(report).includes('ignore-coverage'), 'ignore rules are repo-root rules');
});

test('a planted token in a build artifact directory fails the dir scan (vant#602)', () => {
    const dir = artifact();
    fs.writeFileSync(path.join(dir, 'assets', 'app.js'),
        "const k = 'AKIA" + 'Q'.repeat(16) + "';\nexport default k;\n");
    const { code, report } = scanDir(dir);
    assert.strictEqual(code, 1, 'a planted AWS token in dist/ must fail the scan: ' + JSON.stringify(report.findings));
    assert.ok(ids(report).includes('aws-access-key'), 'the failure must name aws-access-key');
    assert.strictEqual(report.mode, 'dir');
});

test('a clean build artifact directory passes the dir scan', () => {
    const dir = artifact();
    fs.writeFileSync(path.join(dir, 'assets', 'app.js'), 'export const ok = 1;\n');
    const { code, report } = scanDir(dir);
    assert.strictEqual(code, 0, 'a clean dist/ must pass: ' + JSON.stringify(report.findings));
    assert.strictEqual(report.counts.fail, 0);
});

test('a binary file in a build artifact directory is not decoded as text', () => {
    const dir = artifact();
    fs.writeFileSync(path.join(dir, 'assets', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x41, 0x4b, 0x49, 0x41]));
    const { code, report } = scanDir(dir);
    assert.strictEqual(code, 0, 'a binary artifact must not be scanned as text: ' + JSON.stringify(report.findings));
});

test('the vant tree itself has no fail-severity leak', () => {
    const { code, report } = scan(ROOT);
    assert.strictEqual(code, 0, 'vant tree fails the leak scan: ' + JSON.stringify(report.findings.filter((f) => f.severity === 'fail')));
});

console.log('\n=== leak scan: ' + passed + ' passed, ' + failed + ' failed ===\n');
process.exit(failed ? 1 : 0);
