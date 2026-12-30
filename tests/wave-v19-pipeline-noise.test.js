#!/usr/bin/env node
/**
 * T1233-VANT-CPQKF: CLI pipeline noise is quiet by default.
 *
 * A fresh `vant remember`, `vant learn`, or `vant onboard` used to print the
 * repeated `[INFO] [BRAIN PIPELINE] OK: ...` diagnostic lines on stderr.
 * Normal command output is now quiet by default; `--verbose` or `--json`
 * keeps the pipeline detail. Flags are removed before key/content assembly so
 * they cannot corrupt a key or stored value.
 *
 * Pins:
 *   N1  default `vant remember` store/recall is quiet on stderr
 *   N2  default `vant learn` is quiet on stderr
 *   N3  `--verbose` restores pipeline detail for remember/learn
 *   N4  `--json` prints one parseable JSON result and keeps pipeline detail
 *   N5  `--verbose`/`--json` flags do not corrupt keys or stored values
 *   N6  default `vant onboard` / `onboard read` stays quiet and keeps output
 *   N7  `vant onboard --verbose` / `--json` keep detail and parseable data
 *   N8  command help names the new flags
 *
 * Run: node tests/wave-v19-pipeline-noise.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP_ROOT = path.join(ROOT, 'tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const SCRATCH = fs.mkdtempSync(path.join(TMP_ROOT, 'wave-v19-noise-'));
process.once('exit', () => {
    try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch (e) { /* best effort */ }
});

let passed = 0;
let failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function cleanEnv() {
    return {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: SCRATCH,
        TMPDIR: SCRATCH,
        TMP: SCRATCH,
        TEMP: SCRATCH,
        VANT_NODE_PARITY: 'off'
    };
}

function run(args) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), ...args], {
        cwd: SCRATCH,
        encoding: 'utf8',
        timeout: 90000,
        killSignal: 'SIGKILL',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: cleanEnv()
    });
    return {
        code: r.status,
        signal: r.signal,
        timedOut: !!(r.error && r.error.code === 'ETIMEDOUT'),
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || ''),
        out: String(r.stdout || '') + String(r.stderr || '')
    };
}

function tail(r) {
    return (r.stderr || r.stdout || '').slice(-400);
}

function pipelineLines(r) {
    return (r.stderr.match(/\[INFO\] \[BRAIN PIPELINE\] OK:/g) || []).length;
}

function parseJson(r, label) {
    assert.strictEqual(r.code, 0, label + ' exit ' + r.code + ': ' + tail(r));
    let parsed;
    try { parsed = JSON.parse(r.stdout.trim()); }
    catch (e) { assert.fail(label + ' stdout is not one JSON object: ' + JSON.stringify(r.stdout.slice(0, 300))); }
    return parsed;
}

console.log('\nT1233-VANT-CPQKF wave v19 pipeline noise pins\n');

const init = run(['init']);
assert.strictEqual(init.code, 0, 'scratch init failed: ' + tail(init));
const start = run(['start']);
assert.strictEqual(start.code, 0, 'scratch start failed: ' + tail(start));

// Run the commands once, then grade the observed output and stored values.
const quietRemember = run(['remember', 'quiet-key', 'quiet value']);
const quietRecall = run(['remember', 'quiet-key']);
const quietLearn = run(['learn', 'quiet/lesson', 'quiet lesson body']);
const verboseRemember = run(['remember', '--verbose', 'verbose-key', 'verbose value']);
const verboseLearn = run(['learn', 'verbose/lesson', '--verbose', 'verbose lesson body']);
const jsonRemember = run(['remember', '--json', 'json-key', 'json value']);
const jsonRecall = run(['remember', 'json-key', '--json']);
const jsonLearn = run(['learn', 'json/lesson', 'json lesson body', '--json']);
const flagValueRemember = run(['remember', 'flag-key', '--verbose', 'value stays exact']);
const flagValueRecall = run(['remember', 'flag-key']);
const quietOnboard = run(['onboard']);
const quietRead = run(['onboard', 'read', 'identity.md']);
const verboseOnboard = run(['onboard', '--verbose']);
const jsonOnboard = run(['onboard', '--json']);
const jsonRead = run(['onboard', 'read', 'identity.md', '--json']);
const jsonFiles = run(['onboard', '--json', 'files']);
const helpRemember = run(['remember', '--help']);
const helpLearn = run(['learn', '--help']);
const helpOnboard = run(['onboard', '--help']);

check('N1 default vant remember store and recall are quiet on stderr', () => {
    assert.strictEqual(quietRemember.code, 0, 'remember exit ' + quietRemember.code + ': ' + tail(quietRemember));
    assert.ok(/Remembered: quiet-key/.test(quietRemember.stdout), 'remember lost its receipt: ' + quietRemember.stdout.slice(0, 200));
    assert.strictEqual(pipelineLines(quietRemember), 0, 'default remember printed pipeline INFO: ' + quietRemember.stderr.slice(0, 240));
    assert.strictEqual(quietRecall.code, 0, 'recall exit ' + quietRecall.code + ': ' + tail(quietRecall));
    assert.strictEqual(quietRecall.stdout.trim(), 'quiet value', 'recall value changed: ' + JSON.stringify(quietRecall.stdout));
    assert.strictEqual(pipelineLines(quietRecall), 0, 'default recall printed pipeline INFO: ' + quietRecall.stderr.slice(0, 240));
});

check('N2 default vant learn is quiet on stderr', () => {
    assert.strictEqual(quietLearn.code, 0, 'learn exit ' + quietLearn.code + ': ' + tail(quietLearn));
    assert.ok(/Learned: quiet\/lesson/.test(quietLearn.stdout), 'learn lost its receipt: ' + quietLearn.stdout.slice(0, 200));
    assert.strictEqual(pipelineLines(quietLearn), 0, 'default learn printed pipeline INFO: ' + quietLearn.stderr.slice(0, 240));
    assert.ok(fs.existsSync(path.join(SCRATCH, 'models', 'private', 'vant', 'quiet', 'lesson', 'default.md'))
        || fs.existsSync(path.join(SCRATCH, 'models', 'private', 'vant', 'quiet', 'lesson.md')),
        'learned file was not written');
});

check('N3 --verbose restores pipeline detail for remember and learn', () => {
    assert.strictEqual(verboseRemember.code, 0, 'verbose remember exit ' + verboseRemember.code + ': ' + tail(verboseRemember));
    assert.ok(/Remembered: verbose-key/.test(verboseRemember.stdout), 'verbose remember lost its receipt');
    assert.ok(pipelineLines(verboseRemember) > 0, '--verbose remember hid the pipeline detail: ' + verboseRemember.stderr.slice(0, 240));
    assert.strictEqual(verboseLearn.code, 0, 'verbose learn exit ' + verboseLearn.code + ': ' + tail(verboseLearn));
    assert.ok(/Learned: verbose\/lesson/.test(verboseLearn.stdout), 'verbose learn lost its receipt');
    assert.ok(pipelineLines(verboseLearn) > 0, '--verbose learn hid the pipeline detail: ' + verboseLearn.stderr.slice(0, 240));
});

check('N4 --json prints parseable results and keeps pipeline detail', () => {
    const stored = parseJson(jsonRemember, 'json remember');
    assert.strictEqual(stored.ok, true, 'json remember ok=' + stored.ok);
    assert.strictEqual(stored.key, 'json-key', 'json remember key=' + JSON.stringify(stored));
    assert.strictEqual(stored.action, 'store', 'json remember action=' + JSON.stringify(stored));
    assert.ok(pipelineLines(jsonRemember) > 0, '--json remember did not keep pipeline detail');

    const recalled = parseJson(jsonRecall, 'json recall');
    assert.strictEqual(recalled.found, true, 'json recall found=' + JSON.stringify(recalled));
    assert.strictEqual(recalled.value, 'json value', 'json recall value=' + JSON.stringify(recalled));

    const learned = parseJson(jsonLearn, 'json learn');
    assert.strictEqual(learned.ok, true, 'json learn ok=' + learned.ok);
    assert.strictEqual(learned.key, 'json/lesson', 'json learn key=' + JSON.stringify(learned));
    assert.ok(pipelineLines(jsonLearn) > 0, '--json learn did not keep pipeline detail');

    const files = parseJson(jsonFiles, 'json files');
    assert.strictEqual(files.command, 'files', 'json files command=' + JSON.stringify(files));
    assert.ok(Array.isArray(files.files), 'json files did not return a list');
    assert.ok(files.files.some((f) => /json\/lesson/.test(String(f))), 'json learn result missing from files: ' + JSON.stringify(files.files));
});

check('N5 flags are parsed before content and never corrupt the stored value', () => {
    assert.strictEqual(flagValueRemember.code, 0, 'flag-value remember exit ' + flagValueRemember.code + ': ' + tail(flagValueRemember));
    assert.strictEqual(flagValueRecall.code, 0, 'flag-value recall exit ' + flagValueRecall.code + ': ' + tail(flagValueRecall));
    assert.strictEqual(flagValueRecall.stdout.trim(), 'value stays exact',
        'stored value was corrupted by a flag: ' + JSON.stringify(flagValueRecall.stdout));
    assert.ok(!/--verbose/.test(flagValueRecall.stdout), 'the flag leaked into the stored value');
});

check('N6 default onboard and onboard read are quiet and keep their normal output', () => {
    assert.strictEqual(quietOnboard.code, 0, 'onboard exit ' + quietOnboard.code + ': ' + tail(quietOnboard));
    assert.ok(/=== Vant Onboarding ===/.test(quietOnboard.stdout), 'onboard summary missing: ' + quietOnboard.stdout.slice(0, 200));
    assert.ok(/Brain Files \(/.test(quietOnboard.stdout), 'onboard file count missing');
    assert.strictEqual(pipelineLines(quietOnboard), 0, 'default onboard printed pipeline INFO: ' + quietOnboard.stderr.slice(0, 240));

    assert.strictEqual(quietRead.code, 0, 'onboard read exit ' + quietRead.code + ': ' + tail(quietRead));
    assert.ok(/NAME: vant/.test(quietRead.stdout), 'onboard read lost content: ' + quietRead.stdout.slice(0, 200));
    assert.strictEqual((quietRead.stdout.match(/^# identity\.md$/gm) || []).length, 1, 'onboard read duplicated the heading');
    assert.strictEqual(pipelineLines(quietRead), 0, 'default onboard read printed pipeline INFO: ' + quietRead.stderr.slice(0, 240));
});

check('N7 onboard --verbose and --json keep detail and parseable data', () => {
    assert.strictEqual(verboseOnboard.code, 0, 'verbose onboard exit ' + verboseOnboard.code + ': ' + tail(verboseOnboard));
    assert.ok(/=== Vant Onboarding ===/.test(verboseOnboard.stdout), 'verbose onboard lost normal output');
    assert.ok(pipelineLines(verboseOnboard) > 0, 'onboard --verbose hid pipeline detail');

    const summary = parseJson(jsonOnboard, 'json onboard');
    assert.strictEqual(summary.command, 'summary', 'json onboard command=' + JSON.stringify(summary));
    assert.ok(summary.install && summary.install.state, 'json onboard lost install state');
    assert.ok(summary.summary && summary.summary.brainFiles >= 1, 'json onboard lost summary files');
    assert.ok(pipelineLines(jsonOnboard) > 0, 'onboard --json did not keep pipeline detail');

    const read = parseJson(jsonRead, 'json onboard read');
    assert.strictEqual(read.command, 'read', 'json onboard read command=' + JSON.stringify(read));
    assert.ok(read.file && /NAME: vant/.test(read.file.content || ''), 'json onboard read lost content');
    assert.ok(pipelineLines(jsonRead) > 0, 'onboard read --json did not keep pipeline detail');
});

check('N8 command help names --verbose and --json', () => {
    for (const [label, r] of [['remember', helpRemember], ['learn', helpLearn], ['onboard', helpOnboard]]) {
        assert.strictEqual(r.code, 0, label + ' --help exit ' + r.code);
        assert.ok(/--verbose/.test(r.stdout), label + ' help does not name --verbose');
        assert.ok(/--json/.test(r.stdout), label + ' help does not name --json');
    }
});

console.log(`\n=== wave v19 pipeline noise: ${passed} passed, ${failed} failed ===\n`);
if (failed) {
    console.log('Failures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
