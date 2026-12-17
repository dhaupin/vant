#!/usr/bin/env node
/**
 * scripts/scan-config-readers.js pins (vant#551).
 *
 * The scanner answers "does every declared config knob have a reader?". A scan
 * that cannot FAIL is documentation, and a scan that cannot tell a consumer
 * from a builder is worse: it blesses the fake knob it exists to find. So the
 * pins below are the discriminating shapes:
 *
 *   - a key declared only in `load()` fails (the #551 shape: the value lands in
 *     the config object and nothing consumes it);
 *   - a per-knob accessor with no caller fails;
 *   - an accessor with a caller passes;
 *   - an env read outside lib/config.js passes;
 *   - a 9-knob spread is not an accessor;
 *   - a stale or unreasoned allow-list entry fails;
 *   - the real vant tree passes, with its three recorded gaps named out loud.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCANNER = path.join(ROOT, 'scripts', 'scan-config-readers.js');
const { scan } = require(SCANNER);

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + e.message.split('\n')[0]); }
}

function tmpTree(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-config-readers-'));
    for (const [rel, text] of Object.entries(files)) {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, text);
    }
    return dir;
}

/** A lib/config.js with the rows given and whatever function text follows. */
function configText(rows, fns = '') {
    return [
        "'use strict';",
        'const ENV_REGISTRY = [',
        ...rows.map((r) => "    { env: '" + r.env + "', key: '" + r.key + "', type: 'number', fallback: 1, secret: false },"),
        '];',
        fns
    ].join('\n') + '\n';
}

const cli = (dir) => {
    const r = spawnSync(process.execPath, [SCANNER, '--json', '--target', dir], { timeout: 60000, encoding: 'utf8' });
    return { code: r.status, report: JSON.parse(r.stdout) };
};

test('a key declared only in load() (a hub) FAILS: the #551 shape', () => {
    const dir = tmpTree({
        'lib/config.js': configText(
            [{ env: 'FAKE_KNOB', key: 'fake.knob' }],
            'function load() {\n    return { fake: { knob: parseInt(process.env.FAKE_KNOB || \'1\') } };\n}'
        ),
        'bin/uses.js': "const cfg = require('../lib/config').load();\nmodule.exports = cfg;\n"
    });
    try {
        const { code, report } = cli(dir);
        assert.strictEqual(code, 1, 'a hub-only key must fail, got exit ' + code + ' ' + JSON.stringify(report));
        assert.ok(report.findings.some((f) => f.id === 'no-reader' && f.key === 'fake.knob'), 'expected a no-reader finding for fake.knob');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an accessor that nothing calls FAILS and names the accessor', () => {
    const dir = tmpTree({
        'lib/config.js': configText(
            [{ env: 'FAKE_KNOB', key: 'fake.knob' }],
            "function fakeKnob() { return process.env.FAKE_KNOB || null; }"
        ),
        'bin/other.js': 'module.exports = 1;\n'
    });
    try {
        const { code, report } = cli(dir);
        assert.strictEqual(code, 1, 'a dead accessor must fail');
        const f = report.findings.find((x) => x.id === 'no-reader');
        assert.ok(f && /fakeKnob\(\) has no caller/.test(f.detail), 'the finding must name the dead accessor: ' + JSON.stringify(f));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an accessor WITH a caller passes', () => {
    const dir = tmpTree({
        'lib/config.js': configText(
            [{ env: 'FAKE_KNOB', key: 'fake.knob' }],
            "function fakeKnob() { return process.env.FAKE_KNOB || null; }"
        ),
        'bin/uses.js': "const config = require('../lib/config');\nconst v = config.fakeKnob();\nmodule.exports = v;\n"
    });
    try {
        const { code, report } = cli(dir);
        assert.strictEqual(code, 0, 'a called accessor is a reader: ' + JSON.stringify(report.findings));
        assert.strictEqual(report.counts.read, 1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an env read outside lib/config.js passes', () => {
    const dir = tmpTree({
        'lib/config.js': configText([{ env: 'FAKE_KNOB', key: 'fake.knob' }]),
        'lib/consumer.js': "const v = process.env.FAKE_KNOB;\nmodule.exports = v;\n"
    });
    try {
        const { code, report } = cli(dir);
        assert.strictEqual(code, 0, 'a direct env read is a reader: ' + JSON.stringify(report.findings));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a dotted-key literal outside config.js passes', () => {
    const dir = tmpTree({
        'lib/config.js': configText([{ env: 'FAKE_KNOB', key: 'fake.knob' }]),
        'lib/consumer.js': "const config = require('./config');\nconst v = config.get('fake.knob');\nmodule.exports = v;\n"
    });
    try {
        assert.strictEqual(cli(dir).code, 0, 'a get(\'key\') call is a reader');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a 9-knob spread is NOT an accessor (it is load() by another name)', () => {
    const rows = Array.from({ length: 9 }, (_, i) => ({ env: 'FAKE_' + i, key: 'fake.k' + i }));
    const body = 'function spread() {\n    return {\n' +
        rows.map((r) => "        k: process.env." + r.env + ',').join('\n') + '\n    };\n}';
    const dir = tmpTree({
        'lib/config.js': configText(rows, body),
        'bin/uses.js': "const config = require('../lib/config');\nconst v = config.spread();\nmodule.exports = v;\n"
    });
    try {
        const { code, report } = cli(dir);
        assert.strictEqual(code, 1, 'a spread must not bless 9 keys');
        assert.strictEqual(report.counts.unread, 9, 'all nine must be unread, got ' + report.counts.unread);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a stale allow-list entry fails', () => {
    const dir = tmpTree({
        'lib/config.js': configText([{ env: 'FAKE_KNOB', key: 'fake.knob' }]),
        'lib/consumer.js': "const v = process.env.FAKE_KNOB;\nmodule.exports = v;\n"
    });
    try {
        const report = scan({ target: dir, allowList: [{ keys: ['gone.key'], reason: 'a reason long enough to read as one' }] });
        assert.strictEqual(report.ok, false, 'an allow entry for an undeclared key must fail');
        assert.ok(report.findings.some((f) => f.id === 'stale-allow'), 'expected stale-allow');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an allow-list entry without a real reason fails', () => {
    const dir = tmpTree({
        'lib/config.js': configText([{ env: 'FAKE_KNOB', key: 'fake.knob' }])
    });
    try {
        const report = scan({ target: dir, allowList: [{ keys: ['fake.knob'], reason: 'no reader' }] });
        assert.strictEqual(report.ok, false, 'a reason must say WHY');
        assert.ok(report.findings.some((f) => f.id === 'allow-unreasoned'), 'expected allow-unreasoned');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a tree with no lib/config.js is a FATAL, not a pass', () => {
    const dir = tmpTree({ 'lib/other.js': 'module.exports = 1;\n' });
    try {
        const { code, report } = cli(dir);
        assert.strictEqual(code, 1, 'a missing config.js must not exit 0');
        assert.ok(report.fatal, 'expected a fatal note');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the declarations come from the real source, not a copy', () => {
    const dir = tmpTree({
        'lib/config.js': configText([{ env: 'A_ONE', key: 'a.one' }, { env: 'B_TWO', key: 'b.two' }]),
        'lib/consumer.js': "module.exports = [process.env.A_ONE, process.env.B_TWO];\n"
    });
    try {
        const report = scan({ target: dir });
        assert.strictEqual(report.counts.declared, 2, 'both rows must be derived: ' + JSON.stringify(report.counts));
        assert.strictEqual(report.ok, true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the vant tree passes: every declared knob is read or allow-listed', () => {
    const { code, report } = cli(ROOT);
    assert.strictEqual(code, 0, 'vant tree fails the config-reader scan: ' + JSON.stringify(report.findings));
    assert.ok(report.counts.declared >= 80, 'the scan found only ' + report.counts.declared + ' declared keys — is it parsing lib/config.js?');
    assert.strictEqual(report.counts.unread, 0);
});

test('the recorded GAP is named in the report (a fix must delete its entry)', () => {
    const report = scan({ target: ROOT });
    const gaps = (report.gaps || []).map((g) => g.key).sort();
    // Round 186 closed two of the three: escrow.persistBudgets was WIRED
    // (lib/escrow.js now resolves it from config), and msg.maxPublishDepth was
    // a FALSE gap (lib/msg.js _publishMaxDepth() reads it; the entry is now an
    // allow naming the consumer). test.mode is the one honest gap left.
    assert.deepStrictEqual(gaps, ['test.mode'],
        'the recorded gap list changed: wire the knob and delete its allow entry, or record why: ' + JSON.stringify(gaps));
});

console.log('\n=== config-reader scan: ' + passed + ' passed, ' + failed + ' failed ===\n');
process.exit(failed ? 1 : 0);
