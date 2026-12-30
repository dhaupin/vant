#!/usr/bin/env node
/**
 * (T1027) The refusal-exit census: EVERY bin, not the ten doors I looked at.
 *
 * Round 25 found eight operator doors that printed "Unknown action: <x>" and
 * fell off the end of the file - exit 0, so a script that typed the verb wrong
 * read SUCCESS. It fixed the ten doors a hand-written list named, and pinned
 * that list. Two more bins carried the same shape and the list never grew:
 *
 *   bin/agent-spawner.js  an unknown verb printed the usage screen, exit 0
 *   bin/branch-manager.js the same
 *
 * A hand-written list is the defect. This census DERIVES the door set from
 * `bin/` and grades every one, so a new bin cannot be born answering success
 * while refusing.
 *
 * What it asserts, for every bin:
 *   1. an unknown WORD must not exit 0 when the bin answers it with a usage
 *      screen (that is a refusal: the verb does not exist);
 *   2. `--help` still exits 0 (help is a successful request);
 *   3. the bins that legitimately take a POSITIONAL value first (a search term,
 *      a file, a brain name) are named in POSITIONAL_FIRST with the reason, and
 *      a stale entry fails - a reviewed allowlist, not a skip;
 *   5. (T1031) a REFUSAL never lands on stdout. A usage screen for an
 *      invalid flag is a house-wide convention question (75 of 145 bins print
 *      one there) and is NOT graded here; what IS graded is the refusal
 *      SENTENCE: "Unknown action:", "not configured", "Missing <x>". A caller
 *      doing `vant registry > out.json` used to get the refusal in the file.
 *   4. (T1030) an unknown FLAG is never consumed as a VALUE. A bin that
 *      reads a path (or a name) from its first positional slot used to take
 *      `--verbose` as a file name and answer "File not found: --verbose" -
 *      which reads like a missing file, not a typo'd option. Measured: three
 *      bins did it (compress, brain-unlock, help). The probe echoes the flag
 *      back only when the bin treated it as data; a refusal that QUOTES the
 *      flag ("unknown option ...") is the correct answer and is not flagged.
 *
 * Cost: ~145 children at 8-way concurrency, ~10s on an idle box. The pool is
 * bounded and every child carries a killer timer.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin');
const CHILD_TIMEOUT_MS = 30000;
const CONCURRENCY = 8;

/**
 * A bin whose first positional argument is a VALUE, not a verb. `frobnicate`
 * is then legitimate input and exit 0 is the documented behaviour.
 * Key: file name. Value: why.
 */
const FLAG = '--definitely-not-a-flag-xyz';

// (T1062) clean.js LEFT this list: it now refuses an unknown word AND an unknown
// flag by name (exit 2), so it is no longer a positional-first bin - the census
// said so the moment the refusal landed.
const POSITIONAL_FIRST = {
    'changelog.js': 'renders the changelog; extra args are ignored, there is no verb table',
    'cli-standard.js': 'a standards linter over a directory argument',
    'docs-build.js': 'builds the docs; no verb table',
    'format-test.js': 'runs the format suite; no verb table',
    'init.js': 'the first-run wizard; a stray word is ignored by the prompt flow',
    'islands-boot.js': 'boots the islands; the documented flags are the surface',
    'mesh-status.js': 'prints mesh status; the argument is a peer filter',
    // (T1226-VANT-16BAD) migrate.js now refuses stray words and unknown flags
    // with exit 2 before status/preview/apply, so it left this list.
    'rerank.js': 'takes a QUERY as the first positional',
    'resume.js': 'prints the resume contract; the argument is a stone name',
    'run.js': 'boots the runtime; no verb table',
    'search.js': 'takes a QUERY as the first positional',
    'setup.js': 'the setup wizard; a stray word is ignored by the prompt flow',
    'start.js': 'the full startup; a stray word is ignored',
    'summary.js': 'prints the session summary; no verb table',
    'trace.js': 'prints the trace; the argument is a span filter',
    'test-all.js': 'runs the suite; arguments are test filters',
    // Not a refusal at all: "No help entry for: vant <word>" IS the answer to
    // "tell me about this word", so exit 0 is honest.
    'help.js': 'answering "no help entry for X" is the documented answer, not a refusal',
};

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

function runBin(file, argv) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(BIN, file), ...argv], {
            cwd: ROOT,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, VANT_GATE_QUIET: '1', VANT_TEST: '1', VANT_BRAIN: 'cli-census-' + process.pid },
        });
        const out = [];
        const err = [];
        let timedOut = false;
        const killer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, CHILD_TIMEOUT_MS);
        child.stdout.on('data', (d) => out.push(d));
        child.stderr.on('data', (d) => err.push(d));
        child.on('error', () => { clearTimeout(killer); resolve({ code: -1, out: '', timedOut }); });
        child.on('close', (code) => {
            clearTimeout(killer);
            resolve({
                code: code === null ? -1 : code,
                out: Buffer.concat(out).toString('utf8') + Buffer.concat(err).toString('utf8'),
                stdout: Buffer.concat(out).toString('utf8'),
                timedOut,
            });
        });
    });
}

/** Bounded pool: CONCURRENCY children in flight, results in input order. */
async function runAll(jobs) {
    const results = new Array(jobs.length);
    let next = 0;
    async function worker() {
        while (next < jobs.length) {
            const i = next++;
            results[i] = await runBin(jobs[i].file, jobs[i].argv);
        }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, worker));
    return results;
}

(async () => {
    const bins = fs.readdirSync(BIN).filter((f) => f.endsWith('.js') && f !== 'vant.js').sort();

    // ---- 1/2. the unknown word, and help, for every bin ---------------------
    const jobs = [];
    for (const file of bins) {
        jobs.push({ file, argv: ['frobnicate-xyz'], kind: 'unknown' });
        jobs.push({ file, argv: ['--help'], kind: 'help' });
        jobs.push({ file, argv: [FLAG], kind: 'flag' });
        jobs.push({ file, argv: ['frobnicate-xyz'], kind: 'refusal-stream' });
    }
    const results = await runAll(jobs);

    const badRefusal = [];
    const badHelp = [];
    const badFlagValue = [];
    const badRefusalStream = [];
    // A refusal SENTENCE on stdout while the process failed. Usage screens are
    // excluded by design (see the header); these three shapes are not usage.
    const REFUSAL_SENTENCE = /^(unknown action|unknown command|unknown subcommand)|\bnot configured\b|\[\w+\] missing /i;
    for (let i = 0; i < jobs.length; i += 4) {
        const file = jobs[i].file;
        const unknown = results[i];
        const help = results[i + 1];
        const flag = results[i + 2];
        const stream = results[i + 3];
        if (!stream.timedOut && stream.code !== 0) {
            const onStdout = stream.stdout.split('\n').filter((l) => REFUSAL_SENTENCE.test(l.trim()));
            if (onStdout.length) badRefusalStream.push(file + ' :: ' + onStdout[0].trim().slice(0, 80));
        }
        if (!flag.timedOut && flag.out.includes(FLAG)) {
            // "unknown option/invalid/usage" lines are the refusal quoting the
            // flag; anything else means the bin used it as data.
            const usedAsValue = flag.out.split('\n')
                .filter((l) => l.includes(FLAG) && !/unknown|invalid|not a|unrecognized|usage|no help entry/i.test(l));
            if (usedAsValue.length) badFlagValue.push(file + ' :: ' + usedAsValue[0].trim().slice(0, 90));
        }
        if (unknown.timedOut) continue;
        const answeredWithUsage = /\busage\b/i.test(unknown.out) || /unknown (action|command|subcommand|option)/i.test(unknown.out);
        if (unknown.code === 0 && answeredWithUsage && !POSITIONAL_FIRST[file]) {
            badRefusal.push(file + ' (exit 0 on an unknown word, answered with usage)');
        }
        if (help.code !== 0) badHelp.push(file + ' (--help exited ' + help.code + ')');
    }

    test('no bin refuses an unknown word while exiting 0', () => {
        assert.deepStrictEqual(badRefusal, [],
            'these bins answered a refusal with exit 0: ' + badRefusal.join(', '));
    });

    test('--help exits 0 on every bin (help is not a refusal)', () => {
        assert.deepStrictEqual(badHelp, [], 'these bins failed --help: ' + badHelp.join(', '));
    });

    // ---- 3. the allowlist is live -------------------------------------------
    test('every POSITIONAL_FIRST entry is a real bin, and every exemption is used', () => {
        const missing = Object.keys(POSITIONAL_FIRST).filter((f) => !bins.includes(f));
        assert.deepStrictEqual(missing, [], 'stale allowlist entries (no such bin): ' + missing.join(', '));
        // An entry that no longer needs its exemption is stale too: the bin must
        // still answer an unknown word with exit 0 (the exemption is only for
        // that), otherwise the reason is fiction.
        const unused = [];
        for (let i = 0; i < jobs.length; i += 4) {
            const file = jobs[i].file;
            if (!POSITIONAL_FIRST[file]) continue;
            if (results[i].code !== 0) unused.push(file + ' (exit ' + results[i].code + ' on an unknown word - drop the exemption)');
        }
        assert.deepStrictEqual(unused, [], unused.join('; '));
    });

    test('no bin prints a refusal SENTENCE on stdout (usage screens are not graded)', () => {
        assert.deepStrictEqual(badRefusalStream, [],
            'these bins put their refusal on stdout: ' + badRefusalStream.join(' | '));
    });

    test('no bin consumes an unknown FLAG as a value', () => {
        assert.deepStrictEqual(badFlagValue, [],
            'these bins treated an unknown flag as data: ' + badFlagValue.join(' | '));
    });

    console.log('\n=== cli refusal census: ' + passed + ' passed, ' + failed + ' failed ===');
    process.exit(failed === 0 && passed > 0 ? 0 : 1);
})();
