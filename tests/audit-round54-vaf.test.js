#!/usr/bin/env node
/**
 * Round 54 pins - `vant vaf` validated nothing.
 *
 * Measured pre-fix: `vant vaf validate /tmp/does-not-exist.json` printed
 * `Validating: /tmp/does-not-exist.json` and exited 0, exactly like a valid
 * JSON object - the CLI never called lib/vaf, so the advertised validation
 * door certified anything. These pins grade BEHAVIOUR through a real child:
 * a missing target and malformed JSON must refuse (1), a valid input must
 * pass (0) and say so, and the audit/rules doors must run the module.
 *
 * Run: node tests/audit-round54-vaf.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'vaf.js');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'vaf54-'));

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try { await fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

/** Run the bin; always answer {code, stdout, stderr} (never throw on a refusal). */
async function vaf(argv) {
    try {
        const r = await spawnCollect(process.execPath, [BIN, ...argv], {
            label: 'vant vaf',
            timeoutMs: 30000,
            cwd: SCRATCH,
            env: { ...process.env, VANT_BRAIN: '', VANT_GATE_QUIET: '1' }
        });
        return { code: 0, stdout: r.stdout, stderr: r.stderr };
    } catch (e) {
        return { code: e.code, stdout: e.stdout || '', stderr: e.stderr || '' };
    }
}

(async () => {
    console.log('\n=== round 54 vaf CLI: a verdict, not a slogan ===\n');

    const goodPath = path.join(SCRATCH, 'good.json');
    fs.writeFileSync(goodPath, JSON.stringify({ hello: 'world', count: 2 }));
    const badPath = path.join(SCRATCH, 'bad.json');
    fs.writeFileSync(badPath, '{"broken": ');

    // V1 - the measured pre-fix failure: a missing file was "validated".
    await check('V1 a missing target is refused, not validated', async () => {
        const r = await vaf(['validate', path.join(SCRATCH, 'does-not-exist.json')]);
        assert(r.code !== 0, 'a missing file exited 0: ' + JSON.stringify(r));
        assert(!/^Validating:/m.test(r.stdout), 'the CLI still only echoed the argument');
        assert(/INVALID|cannot read|not valid/i.test(r.stderr + r.stdout), 'no refusal was named: ' + JSON.stringify(r));
    });

    // V2 - malformed JSON cannot pass as data.
    await check('V2 malformed JSON is refused with a code', async () => {
        const r = await vaf(['validate', badPath]);
        assert(r.code === 1, 'malformed JSON must refuse (1), got ' + r.code + ': ' + JSON.stringify(r));
        assert(/JSON/i.test(r.stderr + r.stdout), 'the refusal did not name the JSON problem: ' + JSON.stringify(r));
    });

    // V3 - a valid object passes AND says what it checked.
    await check('V3 a valid object passes and names the verdict', async () => {
        const r = await vaf(['validate', goodPath]);
        assert(r.code === 0, 'a valid file was refused: ' + JSON.stringify(r));
        assert(/VALID: good\.json \(file, \d+ bytes\)/.test(r.stdout), 'no verdict line: ' + JSON.stringify(r.stdout));
    });

    // V4 - inline text is validated through the same module (a traversal
    // payload is the module's own refusal, not the CLI's guess).
    await check('V4 inline traversal text is refused by the module', async () => {
        const r = await vaf(['validate', '../../etc/passwd']);
        assert(r.code === 1, 'a traversal payload passed: ' + JSON.stringify(r));
        assert(/INVALID/.test(r.stderr) && /Path blocked/.test(r.stderr),
            'the refusal did not come from lib/vaf: ' + JSON.stringify(r.stderr));
    });

    // V5 - check prints every row and agrees with validate on a good input.
    await check('V5 check reports each row and passes a valid input', async () => {
        const r = await vaf(['check', goodPath]);
        assert(r.code === 0, 'check refused a valid file: ' + JSON.stringify(r));
        assert(/PASS: file extension/.test(r.stdout), 'no file-type row: ' + JSON.stringify(r.stdout));
        assert(/CHECK PASSED: 3 check\(s\)/.test(r.stdout), 'no row summary: ' + JSON.stringify(r.stdout));
    });

    // V6 - check fails a traversal payload (the control V4 needs).
    await check('V6 check fails a traversal payload', async () => {
        const r = await vaf(['check', '../../etc/passwd']);
        assert(r.code === 1, 'check passed a traversal payload: ' + JSON.stringify(r));
        assert(/FAIL: traversal/.test(r.stdout), 'the traversal row was not failed: ' + JSON.stringify(r.stdout));
    });

    // V7 - audit runs the module's posture and can fail it.
    await check('V7 audit reports module invariants', async () => {
        const r = await vaf(['audit']);
        assert(r.code === 0, 'audit failed on a healthy tree: ' + JSON.stringify(r));
        assert(/AUDIT PASSED: 4 invariant\(s\)/.test(r.stdout), 'no invariant rows: ' + JSON.stringify(r.stdout));
        assert(/maxStringLength is a positive bound/.test(r.stdout), 'the config was not graded');
    });

    // V8 - rules prints the effective config (the stub said "use vaf.rules()").
    await check('V8 rules prints the effective rule set', async () => {
        const r = await vaf(['rules']);
        assert(r.code === 0, 'rules failed: ' + JSON.stringify(r));
        assert(/maxStringLength: \d+/.test(r.stdout), 'no length rule: ' + JSON.stringify(r.stdout));
        assert(/blockedExtensions: \S+/.test(r.stdout), 'no extension rule: ' + JSON.stringify(r.stdout));
    });

    // V9 - usage stays 2, help stays 0.
    await check('V9 usage is 2 and help is 0', async () => {
        const noTarget = await vaf(['validate']);
        assert(noTarget.code === 2, 'validate with no target exited ' + noTarget.code);
        const unknown = await vaf(['bogus-subcommand']);
        assert(unknown.code === 2, 'unknown subcommand exited ' + unknown.code);
        const help = await vaf(['--help']);
        assert(help.code === 0, 'help exited ' + help.code);
        assert(/Usage:/.test(help.stdout), 'help printed no usage');
    });

    try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch (e) { /* best effort */ }

    console.log('\n=== round 54 vaf: ' + passed + ' passed, ' + failed + ' failed ===');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
