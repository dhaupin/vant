#!/usr/bin/env node
'use strict';
/**
 * CLI defaults census — the `bin/horcrux.js` class, and its two neighbours.
 *
 * A bin's DEFAULT action is the one path no gate covered:
 *
 *   - `tests/cli-smoke.test.js` runs `--help` (which works);
 *   - `scripts/cli-census.js` runs the bare path but classifies it as an
 *     honest `refusal` (non-zero, message, no stack) — exactly what a broken
 *     default looks like.
 *
 * Three defects hide there, and this suite pins all three:
 *
 *   D2  PHANTOM DEFAULT. `const subcmd = args[0] || 'help'` with no 'help'
 *       branch: the bin answers a bare invocation with "Unknown command:
 *       help", i.e. its own default reported back as an error. Fixed once in
 *       bin/horcrux.js; this pins the class.
 *   D5  DROPPED FIRST ARGUMENT. The dispatcher spawns `[script,
 *       ...argv.slice(3)]`, so a child's first user argument is `argv[2]`. A
 *       bin that parses options from `slice(3)` throws that argument away
 *       (`vant changelog --since X` rendered the unfiltered log). bin/watch.js
 *       and bin/summary.js were fixed for this; D5 is the structural pin.
 *       D6 runs the reported case.
 *   D7  REFUSAL BEHIND SUCCESS. An unknown subcommand that prints usage and
 *       exits 0: a typo reads as a pass. (bin/context.js, bin/framework.js and
 *       bin/org.js did this.)
 *
 * Every run happens in a COPY of the install tree, because a bare invocation
 * can mutate and `__dirname`-anchored writes must land in the copy, never the
 * checkout.
 *
 * Run:  node tests/cli-defaults.test.js
 *       DEFAULTS_REPORT=1 node tests/cli-defaults.test.js   (print the table)
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
    SKIP,
    prepareRunRoot,
    childEnv,
    runOnce,
    firstLine,
    hasUncaughtStack,
} = require('../scripts/cli-census');

const ROOT = path.resolve(__dirname, '..');
const BIN_DIR = path.join(ROOT, 'bin');

// The dispatcher is not a leaf bin: it forwards its own slice(3) to a child
// whose argv[2] IS the first user argument, so the shape is correct there.
const DISPATCHER = 'vant.js';

// "Unknown <kind>" is the shape: the bin answered a DEFAULT it invented.
const PHANTOM = /unknown\s+(command|subcommand|action|mode)\b/i;
// What a refusal looks like on the wire, for the unknown-subcommand probe.
const REFUSALISH = /unknown|invalid|unrecognized|not (a |an )?(valid|recognised|recognized)|usage|available/i;
const SENTINEL = 'zzz-not-a-command-9f3';

const results = { passed: 0, failed: 0 };
async function test(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        results.failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

// Same construction as scripts/cli-census.js: a literal control character in
// a regex trips no-control-regex, and the escape is still readable.
const ANSI = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');
function stripAnsi(s) {
    return String(s || '').replace(ANSI, '');
}

async function pool(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    await Promise.all(new Array(Math.min(limit, items.length)).fill(0).map(async () => {
        while (true) {
            const i = next++;
            if (i >= items.length) return;
            out[i] = await fn(items[i]);
        }
    }));
    return out;
}

(async () => {
    console.log('cli-defaults (default action census)');

    const bins = fs.readdirSync(BIN_DIR).filter((f) => f.endsWith('.js')).sort();
    const hasSubcommandDefault = (bin) =>
        /(?:args|argv)\[0\]\s*\|\|/.test(fs.readFileSync(path.join(BIN_DIR, bin), 'utf8'));

    await test('D1: every bin is either run bare or skipped with a reason', () => {
        assert(bins.length > 100, 'bin/ should hold the whole CLI surface, saw ' + bins.length);
        for (const [bin, reason] of Object.entries(SKIP)) {
            assert(String(reason || '').trim().length > 10, 'skip entry for ' + bin + ' carries no reason');
            assert(bins.includes(bin), 'skip entry names a bin that does not exist: ' + bin);
        }
    });

    let prepared;
    let rows;
    try {
        prepared = prepareRunRoot({ installRoot: ROOT });
        const env = childEnv(prepared.runRoot, prepared.home, prepared.brain);
        const binDir = path.join(prepared.runRoot, 'bin');
        const jobs = bins.filter((f) => !SKIP[f]);

        rows = await pool(jobs, 6, async (bin) => {
            const r = await runOnce(path.join(binDir, bin), [], {
                runRoot: prepared.runRoot,
                env,
                timeoutMs: 20000,
            });
            const text = stripAnsi(r.stdout) + '\n' + stripAnsi(r.stderr);
            return {
                bin,
                code: r.code,
                timedOut: r.timedOut,
                crash: hasUncaughtStack(r),
                phantom: PHANTOM.test(text),
                line: firstLine(r),
            };
        });

        if (process.env.DEFAULTS_REPORT === '1') {
            console.log('\n  bin                        exit  verdict     first line');
            for (const r of rows) {
                const verdict = r.phantom ? 'PHANTOM' : r.crash ? 'CRASH' : r.timedOut ? 'HANG' : 'ok/refusal';
                console.log(`  ${r.bin.padEnd(26)} ${String(r.code).padEnd(5)} ${verdict.padEnd(11)} ${r.line}`);
            }
            console.log('');
        }

        await test('D2: no bin answers a bare invocation with "Unknown command: <default>"', () => {
            const bad = rows.filter((r) => r.phantom);
            assert(bad.length === 0, 'phantom default in: ' +
                bad.map((r) => `${r.bin} ("${r.line}")`).join(' | '));
        });

        await test('D3: no bin crashes on a bare invocation (raw throw, not a refusal)', () => {
            const bad = rows.filter((r) => r.crash);
            assert(bad.length === 0, 'raw throw on bare run: ' +
                bad.map((r) => `${r.bin} ("${r.line}")`).join(' | '));
        });

        await test('D4: no bin hangs on a bare invocation', () => {
            const bad = rows.filter((r) => r.timedOut);
            assert(bad.length === 0, 'killed at the bound: ' + bad.map((r) => r.bin).join(', '));
        });

        // Structural: the defect is visible in the source, including for the
        // twenty bins a bare run cannot exercise (servers, loops, harnesses).
        await test('D5: no leaf bin parses its arguments from slice(3+) without reading argv[2]', () => {
            const offenders = [];
            for (const bin of bins) {
                if (bin === DISPATCHER) continue;
                const src = fs.readFileSync(path.join(BIN_DIR, bin), 'utf8');
                const slices = [...src.matchAll(/process\.argv\.slice\((\d+)\)/g)]
                    .map((m) => Number(m[1])).filter((n) => n >= 3);
                if (!slices.length) continue;
                if (!/process\.argv\[2\]/.test(src)) offenders.push(`${bin} slice(${slices.join(',')})`);
            }
            assert(offenders.length === 0, 'first user argument dropped by: ' + offenders.join(', '));
        });

        // The reported case of D5, run rather than read: the first flag must
        // survive. `generateMarkdown` echoes `Since: <value>`, so a dropped
        // `--since` is visible in the output.
        await test('D6: `changelog --since <date>` honours its first flag', async () => {
            const r = await runOnce(path.join(binDir, 'changelog.js'), ['--since', '2999-01-01'], {
                runRoot: prepared.runRoot, env, timeoutMs: 20000,
            });
            assert(/Since: 2999-01-01/.test(stripAnsi(r.stdout)),
                'the first argument was dropped; first line: ' + firstLine(r));
        });

        // A typo must never read as a pass. Only bins that DECLARE a default
        // subcommand are probed: a bin that takes free-form arguments is not
        // making a subcommand claim.
        await test('D7: an unknown subcommand is a refusal, never exit 0', async () => {
            const probes = bins.filter((f) => !SKIP[f] && hasSubcommandDefault(f));
            const bad = (await pool(probes, 6, async (bin) => {
                const r = await runOnce(path.join(binDir, bin), [SENTINEL], {
                    runRoot: prepared.runRoot, env, timeoutMs: 20000,
                });
                const text = stripAnsi(r.stdout) + '\n' + stripAnsi(r.stderr);
                return { bin, code: r.code, timedOut: r.timedOut, refusalish: REFUSALISH.test(text) };
            })).filter((r) => r.code === 0 && !r.timedOut && r.refusalish);
            assert(bad.length === 0, 'unknown subcommand exited 0 in: ' + bad.map((r) => r.bin).join(', '));
        });
    } finally {
        if (prepared) fs.rmSync(prepared.runRoot, { recursive: true, force: true });
    }

    console.log(`\n  ${results.passed} passed, ${results.failed} failed ` +
        `(${bins.filter((f) => !SKIP[f]).length} bins run, ${Object.keys(SKIP).length} skipped)`);
    process.exit(results.failed > 0 ? 1 : 0);
})().catch((e) => {
    console.error('\ncli-defaults suite crashed:', (e && e.stack) || e);
    process.exit(1);
});
