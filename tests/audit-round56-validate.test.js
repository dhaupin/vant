#!/usr/bin/env node
/**
 * Round 56 - `vant validate --ledger` and its help/usage truth.
 *
 * The defect: `bin/validate.js` read `audit.getLedger(10)` as an ARRAY, but
 * getLedger() takes no argument and answers the LEDGER OBJECT
 * `{ version, entries }`. Measured pre-fix, `vant validate --ledger` printed
 * `Last undefined entries:` and then `Error: entries is not iterable` with
 * exit 1 - the command documented in docs/advanced/audit.md could never work,
 * on any ledger, empty or full.
 *
 * The pins:
 *   V1  a seeded ledger prints its entries (count, action, time) and exits 0
 *   V2  more than ten entries print the LAST ten and say how many of how many
 *   V3  an empty ledger prints `Last 0 of 0 entries:` and exits 0 (control:
 *       an absent trail is not a refusal)
 *   V4  a torn ledger is a named refusal (exit 1, E_AUDIT_LEDGER_CORRUPT, the
 *       recovery path named on stderr) - never a stack trace over a partial read
 *   V5  --help names all four implemented flags and states the exit law
 *   V6  a bogus flag is usage 2 (control: held both ways)
 *
 * Run: node tests/audit-round56-validate.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const VALIDATE_BIN = path.join(ROOT, 'bin', 'validate.js');

// Point every module and child at a throwaway brain BEFORE requiring audit.
// (The returned name is not needed: VANT_BRAIN is how both sides resolve it.)
require('./scratch-brain').scratchBrain('r56val' + Date.now().toString(36));

const { spawnCollect, runNode } = require('./_child');

let passed = 0, failed = 0;
const failures = [];

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

/** Run the CLI and return {code, stdout, stderr} whether it exits 0 or not. */
async function runCli(argv) {
    try {
        const out = await spawnCollect(process.execPath, [VALIDATE_BIN, ...argv], {
            cwd: ROOT,
            label: 'bin/validate.js',
            timeoutMs: 30000
        });
        return { code: 0, stdout: out.stdout || '', stderr: out.stderr || '' };
    } catch (e) {
        return { code: e.code, stdout: e.stdout || '', stderr: e.stderr || '' };
    }
}

// brain.getBrainPath() already names models/private/<brain> (VANT_BRAIN is
// pointed at the scratch brain before the module is required).
function brainPath() {
    const brain = require(path.join(ROOT, 'lib', 'brain'));
    return path.join(ROOT, brain.getBrainPath());
}

function ledgerPath() { return path.join(brainPath(), '.audit.json'); }

function resetLedger() {
    try { fs.rmSync(ledgerPath(), { force: true }); } catch (e) { /* absent */ }
    for (const f of (fs.existsSync(brainPath()) ? fs.readdirSync(brainPath()) : [])) {
        if (f.includes('.audit.json.corrupt-')) {
            try { fs.rmSync(path.join(brainPath(), f), { force: true }); } catch (e) { /* absent */ }
        }
    }
    fs.mkdirSync(brainPath(), { recursive: true });
}

/** Seed through a CHILD: the parent's audit module caches the ledger it read. */
async function seed(actions) {
    const script = 'const a = require(' + JSON.stringify(path.join(ROOT, 'lib', 'audit')) + ');' +
        'for (const action of ' + JSON.stringify(actions) + ') a.log(action, {});';
    await runNode(script, { cwd: ROOT, timeoutMs: 30000, label: 'seed-ledger' });
}

async function main() {
    console.log('\n\ud83d\udd0d AUDIT ROUND 56 (VALIDATE LEDGER)\n');
    fs.mkdirSync(brainPath(), { recursive: true });
    // ---------------------------------------------------------------- V1
    await check('V1 a seeded ledger prints its entries and exits 0', async () => {
        resetLedger();
        await seed(['r56:alpha', 'r56:beta']);
        const r = await runCli(['--ledger']);
        assert(r.code === 0, 'expected exit 0, got ' + r.code + ': ' + String(r.stderr).trim().slice(0, 160));
        assert(/Last 2 of 2 entries:/.test(r.stdout), 'did not report the entry count: ' + JSON.stringify(r.stdout));
        assert(/r56:alpha/.test(r.stdout) && /r56:beta/.test(r.stdout), 'an action was not printed: ' + JSON.stringify(r.stdout));
        assert(!/undefined/.test(r.stdout), 'the output still says undefined: ' + JSON.stringify(r.stdout));
        assert(/\d\d:\d\d:\d\d/.test(r.stdout), 'no entry timestamp was printed: ' + JSON.stringify(r.stdout));
    });

    // ---------------------------------------------------------------- V2
    await check('V2 more than ten entries print the LAST ten', async () => {
        resetLedger();
        await seed(Array.from({ length: 12 }, (_, i) => 'r56:row' + i));
        const r = await runCli(['--ledger']);
        assert(r.code === 0, 'expected exit 0, got ' + r.code + ': ' + String(r.stderr).trim().slice(0, 160));
        assert(/Last 10 of 12 entries:/.test(r.stdout), 'did not slice to the last ten: ' + JSON.stringify(r.stdout));
        assert(/r56:row11/.test(r.stdout), 'the newest entry was not printed');
        assert(!/r56:row0\b/.test(r.stdout) && !/r56:row1\b/.test(r.stdout), 'an entry older than the last ten was printed');
    });

    // ---------------------------------------------------------------- V3
    await check('V3 an empty ledger is not a refusal', async () => {
        resetLedger();
        const r = await runCli(['--ledger']);
        assert(r.code === 0, 'an absent trail must not refuse: exit ' + r.code + ' ' + String(r.stderr).trim().slice(0, 160));
        assert(/Last 0 of 0 entries:/.test(r.stdout), 'an empty ledger was not reported as empty: ' + JSON.stringify(r.stdout));
    });

    // ---------------------------------------------------------------- V4
    await check('V4 a torn ledger is a named refusal that names the recovery path', async () => {
        resetLedger();
        await seed(['r56:will-be-torn']);
        const torn = fs.readFileSync(ledgerPath(), 'utf8').slice(0, 40);
        fs.writeFileSync(ledgerPath(), torn);
        const r = await runCli(['--ledger']);
        assert(r.code === 1, 'a torn ledger must exit 1, got ' + r.code);
        assert(/E_AUDIT_LEDGER_CORRUPT/.test(r.stderr), 'the refusal did not name the code: ' + JSON.stringify(r.stderr));
        assert(/recoverLedger/.test(r.stderr), 'the refusal did not name the recovery path: ' + JSON.stringify(r.stderr));
        assert(!/is not iterable|TypeError/.test(r.stderr), 'the refusal is still a raw crash: ' + JSON.stringify(r.stderr));
        assert(!/Last \d+ of/.test(r.stdout), 'a torn ledger was printed as if it were readable: ' + JSON.stringify(r.stdout));
        // the bytes are evidence, never silently replaced
        assert(fs.readFileSync(ledgerPath(), 'utf8') === torn, 'the readable-Torn bytes were overwritten by a read');
    });

    // ---------------------------------------------------------------- V5
    await check('V5 --help names every implemented flag and the exit law', async () => {
        const r = await runCli(['--help']);
        assert(r.code === 0, 'help must exit 0, got ' + r.code);
        for (const flag of ['--check', '--schema', '--ledger', '--circuits']) {
            assert(r.stdout.includes(flag), 'help does not mention ' + flag + ': ' + JSON.stringify(r.stdout));
        }
        assert(/Exit:/.test(r.stdout), 'help does not state the exit law: ' + JSON.stringify(r.stdout));
    });

    // ---------------------------------------------------------------- V6
    await check('V6 a bogus flag is usage 2', async () => {
        const r = await runCli(['--nonsense']);
        assert(r.code === 2, 'a bogus flag must be usage 2, got ' + r.code);
    });

    resetLedger();

    console.log('\n=== round 56 validate: ' + passed + ' passed, ' + failed + ' failed ===');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
}

main().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
