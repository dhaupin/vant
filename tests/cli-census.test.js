#!/usr/bin/env node
'use strict';
/**
 * CLI census suite (issue #457).
 *
 * `tests/cli-smoke.test.js` proves every bin can DESCRIBE itself. This suite
 * pins the harness that proves what a bin DOES — `scripts/cli-census.js` — and
 * the census SHAPE, not every bin's output (a bin that starts crashing must
 * fail the full run; the suite's job is to keep the harness honest and cheap
 * enough to run in CI).
 *
 * What is pinned here:
 *   - the classifier: ok / refusal / crash / hang, and that a typed refusal is
 *     never called a crash (the difference is a stack, not the word "Error");
 *   - the SKIP and PROBES tables: every entry names a bin that EXISTS (a
 *     rename must not silently drop a bin from coverage) and carries a reason;
 *   - the isolation contract: a fixture bin that writes `models/…` writes into
 *     the throwaway run root, never the real tree, and an escape turns the
 *     run's exit code non-zero;
 *   - a deliberately BROKEN bin is classified `crash` and fails the run — the
 *     acceptance criterion, without touching a real bin;
 *   - the cheap real-tree sample stays clean (the full 137-bin census runs
 *     with `CENSUS_FULL=1`, or as `node scripts/cli-census.js`).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
    ROOT,
    SKIP,
    PROBES,
    snapshotTree,
    snapshotRealTree,
    diffSnapshots,
    prepareRunRoot,
    classify,
    firstLine,
    hasUncaughtStack,
    runCensus,
    summarize,
    formatTable,
    exitCodeFor,
} = require('../scripts/cli-census');

const { runBin } = require('./_child');

const BIN_DIR = path.join(ROOT, 'bin');
const results = { passed: 0, failed: 0 };

async function test(name, fn) {
    try {
        const ok = await fn();
        if (ok === false) throw new Error('assertion failed');
        results.passed++;
        console.log(`  ✓ ${name}`);
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

function mkTemp(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFixture(dir, name, body) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, body, { mode: 0o755 });
    return file;
}

/** A temp bin/ of tiny fixtures — one per verdict plus an isolation probe. */
function fixtures() {
    const dir = mkTemp('vant-census-fixtures-');
    writeFixture(dir, 'fixture-ok.js', "console.log('ok: fixture did its job');\n");
    writeFixture(dir, 'fixture-refusal.js',
        "console.log('Usage: fixture <command>');\nprocess.exitCode = 1;\n");
    writeFixture(dir, 'fixture-crash.js',
        "function broken(o) { return o.missing.deeper; }\nbroken(undefined);\n");
    writeFixture(dir, 'fixture-marker.js',
        "require('fs').mkdirSync('models', { recursive: true });\n" +
        "require('fs').writeFileSync('models/.census-marker', 'wrote in cwd');\n" +
        "console.log('marker written');\n");
    writeFixture(dir, 'fixture-hang.js', "setInterval(() => {}, 1000);\n");
    return dir;
}

(async () => {
    console.log('\n🧾 CLI CENSUS SUITE\n');

    // ── the classifier ────────────────────────────────────────────────────
    await test('classify: exit 0 is ok, a message with no stack is a refusal', () => {
        assert(classify({ code: 0, stderr: '', stdout: 'done' }) === 'ok', 'exit 0 must be ok');
        assert(classify({ code: 1, stderr: 'Usage: vant foo <bar>\n', stdout: '' }) === 'refusal',
            'a usage line must be a refusal');
    });

    await test('classify: an uncaught throw is a crash, a LOGGED error is not', () => {
        const crash = {
            code: 1,
            stderr: 'TypeError: Cannot read properties of undefined (reading \'deeper\')\n' +
                '    at broken (/tmp/x/bin/fixture.js:2:20)\n',
            stdout: '',
        };
        assert(classify(crash) === 'crash', 'an uncaught stack must be a crash');
        assert(hasUncaughtStack(crash) === true, 'hasUncaughtStack must see the stack');

        // The repo's own modules log "[ERROR] TypeError: …" from a catch. That
        // is a handled failure answering with a message — never a raw throw.
        const logged = { code: 1, stderr: '[ERROR] TypeError: bad input (handled)\n', stdout: '' };
        assert(classify(logged) === 'refusal', 'a logged TypeError must not be a crash');
    });

    await test('classify: a killed or timed-out child is a hang, not a crash', () => {
        assert(classify({ code: null, signal: 'SIGKILL', timedOut: true }) === 'hang', 'timeout must be hang');
        assert(classify({ code: null, signal: 'SIGKILL', timedOut: false }) === 'hang', 'signal must be hang');
    });

    await test('firstLine: the refusal line is found on stdout when stderr is chatter', () => {
        const line = firstLine({
            code: 1,
            stderr: '[brain] state.json missing (fresh install)\n',
            stdout: 'Available: run, eval, list, status\n',
        });
        assert(/Available/.test(line), 'expected the stdout usage line, got: ' + line);
    });

    // ── the policy tables ─────────────────────────────────────────────────
    await test('SKIP: every skipped bin exists and carries a reason', () => {
        const files = new Set(fs.readdirSync(BIN_DIR).filter((f) => f.endsWith('.js')));
        for (const [bin, reason] of Object.entries(SKIP)) {
            assert(files.has(bin), `SKIP names a bin that does not exist: ${bin}`);
            assert(typeof reason === 'string' && reason.length >= 20,
                `SKIP entry ${bin} needs a real reason, got ${JSON.stringify(reason)}`);
        }
    });

    await test('SKIP: the uninterruptible bins are all skipped (servers, loops, self-tests)', () => {
        const must = ['server.js', 'api.js', 'mcp.js', 'run.js', 'watch.js', 'node.js', 'cron.js',
            'bot.js', 'test-all.js', 'test-core.js', 'qc.js', 'cli-standard.js'];
        const missing = must.filter((b) => !SKIP[b]);
        assert(missing.length === 0, 'these would hang or recurse but are not skipped: ' + missing.join(', '));
    });

    await test('PROBES: every probe names a real, non-skipped bin and says what it proves', () => {
        const files = new Set(fs.readdirSync(BIN_DIR).filter((f) => f.endsWith('.js')));
        for (const [bin, probe] of Object.entries(PROBES)) {
            assert(files.has(bin), `PROBES names a bin that does not exist: ${bin}`);
            assert(!SKIP[bin], `PROBES runs ${bin} but SKIP excludes it (dead config)`);
            assert(Array.isArray(probe.argv) && probe.argv.length > 0, `${bin} probe needs argv`);
            assert(typeof probe.why === 'string' && probe.why.length >= 10, `${bin} probe needs a why`);
        }
    });

    // ── the snapshot/detector ─────────────────────────────────────────────
    await test('snapshotTree: notices added, modified and removed files', () => {
        const dir = mkTemp('vant-census-snap-');
        fs.mkdirSync(path.join(dir, 'models'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'models', 'a.txt'), 'one');
        const before = snapshotTree(dir);

        // Different LENGTH, not just different bytes: snapshotTree keys on
        // mtimeMs+size, so an equal-size rewrite inside one millisecond is
        // invisible and this pin flaked.
        fs.writeFileSync(path.join(dir, 'models', 'a.txt'), 'two-changed'); // modified
        fs.writeFileSync(path.join(dir, 'models', 'b.txt'), 'new');       // added
        const after = snapshotTree(dir);
        const changed = diffSnapshots(before, after);
        assert(changed.includes(path.join('models', 'a.txt')), 'a modified file must show up');
        assert(changed.includes(path.join('models', 'b.txt')), 'a new file must show up');

        fs.unlinkSync(path.join(dir, 'models', 'b.txt'));
        const removed = diffSnapshots(after, snapshotTree(dir));
        assert(removed.some((c) => c.includes('b.txt (removed)')), 'a removed file must show up');
        fs.rmSync(dir, { recursive: true, force: true });
    });

    // ── round 21: the fingerprint is content, not stat ────────────────────
    await test('snapshotTree: a same-length rewrite inside one tick is still a change', () => {
        const dir = mkTemp('vant-census-same-');
        fs.mkdirSync(path.join(dir, 'models'), { recursive: true });
        const f = path.join(dir, 'models', 'a.txt');
        fs.writeFileSync(f, 'one');
        const before = snapshotTree(dir);
        // Same byte count, same millisecond: mtime+size cannot tell these apart.
        fs.writeFileSync(f, 'two');
        const st = fs.statSync(f);
        assert(st.size === 3, 'the fixture must keep the same length');
        const changed = diffSnapshots(before, snapshotTree(dir));
        assert(changed.includes(path.join('models', 'a.txt')), 'a same-size rewrite must show up');
        fs.rmSync(dir, { recursive: true, force: true });
    });

    await test('snapshotTree: a touch with identical content is not a change', () => {
        const dir = mkTemp('vant-census-touch-');
        fs.mkdirSync(path.join(dir, 'models'), { recursive: true });
        const f = path.join(dir, 'models', 'a.txt');
        fs.writeFileSync(f, 'same');
        const before = snapshotTree(dir);
        const future = new Date(Date.now() + 60000);
        fs.utimesSync(f, future, future);                                  // mtime moves, bytes do not
        const changed = diffSnapshots(before, snapshotTree(dir));
        assert(!changed.includes(path.join('models', 'a.txt')), 'a bare touch must not report a change');
        fs.rmSync(dir, { recursive: true, force: true });
    });

    // ── the isolation contract, on fixtures ───────────────────────────────
    const fixtureBin = fixtures();
    const watchRoot = mkTemp('vant-census-real-');
    fs.mkdirSync(path.join(watchRoot, 'models'), { recursive: true });
    const fixtureReport = await runCensus({
        binDir: fixtureBin,
        copyCode: false,
        timeoutMs: 1500,
        concurrency: 1,
        skip: {},
        probes: {},
        watchRoot,
    });

    await test('fixtures: ok / refusal / crash / hang are each classified correctly', () => {
        const verdict = {};
        for (const row of fixtureReport.rows) verdict[row.bin] = row.verdict;
        assert(verdict['fixture-ok.js'] === 'ok', 'fixture-ok must be ok, got ' + verdict['fixture-ok.js']);
        assert(verdict['fixture-refusal.js'] === 'refusal', 'fixture-refusal must refuse');
        assert(verdict['fixture-crash.js'] === 'crash', 'fixture-crash must be a crash, got ' + verdict['fixture-crash.js']);
        assert(verdict['fixture-hang.js'] === 'hang', 'fixture-hang must be a hang, got ' + verdict['fixture-hang.js']);
    });

    await test('fixtures: a deliberately broken bin FAILS the run (exit 1)', () => {
        assert(fixtureReport.summary.crash >= 1, 'the broken fixture must be counted as a crash');
        assert(exitCodeFor(fixtureReport) === 1, 'a crash must make the census exit non-zero');
        assert(exitCodeFor({ summary: { crash: 0, hang: 0 }, escaped: [] }) === 0,
            'a clean report must exit zero');
        assert(exitCodeFor({ summary: { crash: 0, hang: 0 }, escaped: ['models/x'] }) === 1,
            'an escape must make the census exit non-zero');
    });

    await test('fixtures: a bin writing models/ lands in the run root, never the real tree', () => {
        const marker = path.join('models', '.census-marker');
        assert(fs.existsSync(path.join(fixtureReport.runRoot, marker)),
            'the fixture\'s write must land inside the run root (it proves the child ran)');
        assert(!fs.existsSync(path.join(watchRoot, marker)),
            'the fixture\'s write must NOT appear in the watched real tree');
        assert(fixtureReport.escaped.length === 0,
            'the serial census must report zero escapes, got: ' + fixtureReport.escaped.join(', '));
        // Every row must carry a line worth reading (the report is the product).
        for (const row of fixtureReport.rows) {
            assert(typeof row.line === 'string' && row.line.length > 0, `${row.bin} has no first line`);
        }
    });

    await test('summary: the counts add up and bins match the distinct names', () => {
        const s = summarize(fixtureReport.rows);
        assert(s.ok + s.refusal + s.crash + s.hang + s.skipped === s.rows,
            'verdict counts must sum to the row count');
        assert(s.bins === new Set(fixtureReport.rows.map((r) => r.bin)).size, 'bin count must be distinct bins');
        const table = formatTable(fixtureReport.rows);
        for (const row of fixtureReport.rows) assert(table.includes(row.bin), `table is missing ${row.bin}`);
    });

    fs.rmSync(fixtureReport.runRoot, { recursive: true, force: true });
    fs.rmSync(fixtureBin, { recursive: true, force: true });
    fs.rmSync(watchRoot, { recursive: true, force: true });

    // The acceptance criterion, faithfully: a REAL bin, in a COPY of the
    // install tree, with a throw injected at the top of it.
    await test('a real bin with an injected throw is a crash and fails the run (in a copy)', async () => {
        const copy = prepareRunRoot({ runRoot: mkTemp('vant-census-inject-') });
        const target = path.join(copy.runRoot, 'bin', 'health.js');
        const original = fs.readFileSync(target, 'utf8');
        const inject = "throw new TypeError('injected by the cli-census suite');\n";
        // Below the shebang: a shebang must stay the first line or node reports
        // a SyntaxError instead of running the injected throw.
        const split = original.indexOf('\n');
        const injected = original.startsWith('#!')
            ? original.slice(0, split + 1) + inject + original.slice(split + 1)
            : inject + original;
        fs.writeFileSync(target, injected);

        const report = await runCensus({
            runRoot: copy.runRoot,
            binDir: path.join(copy.runRoot, 'bin'),
            copyCode: false,
            only: ['health.js'],
            concurrency: 1,
        });
        try {
            const row = report.rows.find((r) => r.bin === 'health.js');
            assert(row && row.verdict === 'crash', 'the injected throw must be classified crash, got ' + (row && row.verdict));
            assert(/injected by the cli-census suite/.test(row.line), 'the report must carry the injected message, got: ' + row.line);
            assert(exitCodeFor(report) === 1, 'a crash must fail the run');
            assert(report.escaped.length === 0, 'the injected run escaped its copy');
        } finally {
            fs.rmSync(copy.runRoot, { recursive: true, force: true });
        }
    });

    // ── the real tree: a cheap sample in CI, the whole census on demand ───
    const realBefore = snapshotRealTree(ROOT);
    const sample = ['health.js', 'agents.js', 'sudo.js', 'theme.js', 'zen.js'];
    const sampleReport = await runCensus({ only: sample, concurrency: 4 });
    await test(`real sample: ${sample.length} known bins answer without a raw throw or a hang`, () => {
        assert(sampleReport.rows.length >= sample.length, 'every sampled bin must have a row');
        const bad = sampleReport.rows.filter((r) => r.verdict === 'crash' || r.verdict === 'hang');
        assert(bad.length === 0, bad.map((r) => `${r.bin}: ${r.line}`).join(' | '));
        assert(sampleReport.escaped.length === 0,
            'the real sample escaped the run root: ' + sampleReport.escaped.join(', '));
        fs.rmSync(sampleReport.runRoot, { recursive: true, force: true });
    });

    if (process.env.CENSUS_FULL === '1') {
        const full = await runCensus({ concurrency: 6 });
        await test('full census: 137 bins, no raw throw, no hang, no escape', () => {
            const s = full.summary;
            assert(s.bins === 137, `expected 137 bins, got ${s.bins}`);
            assert(s.crash === 0, 'raw throws: ' + full.rows.filter((r) => r.verdict === 'crash')
                .map((r) => `${r.bin} ${r.argv}: ${r.line}`).join(' | '));
            assert(s.hang === 0, 'hangs: ' + full.rows.filter((r) => r.verdict === 'hang')
                .map((r) => `${r.bin} ${r.argv}`).join(' | '));
            assert(full.escaped.length === 0, 'escaped: ' + full.escaped.join(', '));
        });
        fs.rmSync(full.runRoot, { recursive: true, force: true });
    } else {
        console.log('  ✓ full census (skipped: set CENSUS_FULL=1, or run node scripts/cli-census.js)');
        results.passed++;
    }

    // The real checkout is the thing the census must never touch: the sample
    // above ran 5 real bins against a COPY, and this is the receipt.
    await test('real tree: the checkout\'s models/ and .env are byte-unchanged by the census', () => {
        assert(realBefore.size > 0, 'snapshotRealTree must see the real models/ tree');
        const drift = diffSnapshots(realBefore, snapshotRealTree(ROOT));
        assert(drift.length === 0, 'the census wrote into the real checkout: ' + drift.join(', '));
    });

    // (vant#457 finding, fixed) The census graded a bare `vant horcrux` as an
    // honest refusal — but the refusal read "Unknown command: help": the bin
    // defaulted to a literal subcommand no branch handled, while --help worked.
    // A default action must describe the command, never name a phantom one.
    await test('a bare invocation describes the command instead of naming a phantom subcommand', async () => {
        const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-horcrux-'));
        let out = '';
        try {
            out = await runBin(path.join(ROOT, 'bin', 'horcrux.js'), [], {
                cwd: scratch,
                env: { ...process.env, VANT_BRAIN: 'census-horcrux' },
                timeoutMs: 30000,
            });
        } finally {
            fs.rmSync(scratch, { recursive: true, force: true });
        }
        assert(!/Unknown command/.test(out), 'bare `vant horcrux` names a phantom subcommand: ' + firstLine(out));
        assert(/usage/i.test(out), 'a bare invocation must print usage');
    });

    console.log(`\n  ${results.passed} passed, ${results.failed} failed`);
    process.exit(results.failed > 0 ? 1 : 0);
})().catch((e) => {
    console.error('\ncli-census suite crashed:', e && e.stack || e);
    process.exit(1);
});
