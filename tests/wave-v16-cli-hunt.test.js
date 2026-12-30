#!/usr/bin/env node
/**
 * Wave v16 CLI usability hunt (T1224-VANT-8JPA8).
 *
 * Three small read-only / low-risk doors still ignored bad input and acted
 * anyway before this wave:
 *   - `vant cache`: unknown flags and extra words were silently ignored,
 *     `get --bogus` / `compress --bogus` treated the flag as data,
 *     `clear --bogus` cleared anyway, and a malformed gzip payload printed an
 *     uncaught zlib stack.
 *   - `vant audit-ledger`: unknown flags and `--limit 0|-5|missing` were
 *     ignored, `--action` without `--all`/file was ignored, and `--all` plus
 *     an archive name silently dropped one mode.
 *   - `vant events`: `enable/disable/stats --bogus` ran, `tail --bogus` was
 *     ignored, `--max abc|0|-1|missing` silently used 50, `--name --json`
 *     read the next flag as a filter value, and `--clear` combined with tail
 *     options cleared the sink and exited.
 *
 * Every finding is a usage refusal (exit 2, no action side effect, no stray
 * stack); valid controls still pass. Runs in temp directories only.
 *
 * Run: node tests/wave-v16-cli-hunt.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin');

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
    if (cond) {
        passed++;
        console.log('  ✓ ' + name);
    } else {
        failed++;
        console.log('  ✗ ' + name + (extra ? ' :: ' + String(extra).slice(0, 400) : ''));
    }
}

function run(bin, argv, opts = {}) {
    const env = {
        ...process.env,
        VANT_GATE_STRICT: '0',
        VANT_GATE_QUIET: '1',
        ...(opts.env || {})
    };
    delete env.VANT_BRAIN;
    delete env.VANT_BRAIN_SOURCE;
    return spawnSync(process.execPath, [path.join(BIN, bin), ...argv], {
        cwd: opts.cwd || ROOT,
        env,
        encoding: 'utf8',
        timeout: 30000
    });
}

function tempDir(tag) {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vant-hunt-' + tag + '-'));
}

function cleanup(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

function main() {
    console.log('\nWave v16 CLI hunt (cache, audit-ledger, events)\n');

    // ------------------------------------------------------------ cache ---
    const cacheDir = tempDir('cache');
    try {
        let r = run('cache.js', ['get', '--bogus'], { cwd: cacheDir });
        check('C1 cache get refuses a flag key with exit 2 and no lookup line',
            r.status === 2 && /Unknown option: --bogus/.test(r.stderr) && !/\(not found\)/.test(r.stdout),
            JSON.stringify({ status: r.status, out: r.stdout, err: r.stderr }));

        r = run('cache.js', ['stats', '--bogus'], { cwd: cacheDir });
        check('C2 cache stats refuses an unknown flag before printing stats',
            r.status === 2 && /Unknown option: --bogus/.test(r.stderr) && !/Cache stats/.test(r.stdout),
            JSON.stringify({ status: r.status, out: r.stdout, err: r.stderr }));

        r = run('cache.js', ['clear', '--bogus'], { cwd: cacheDir });
        check('C3 cache clear refuses an unknown flag and does not claim a clear',
            r.status === 2 && /Unknown option: --bogus/.test(r.stderr) && !/Cache cleared/.test(r.stdout),
            JSON.stringify({ status: r.status, out: r.stdout, err: r.stderr }));

        r = run('cache.js', ['compress', '--bogus'], { cwd: cacheDir });
        check('C4 cache compress refuses a flag instead of compressing it',
            r.status === 2 && /Unknown option: --bogus/.test(r.stderr) && r.stdout.trim() === '',
            JSON.stringify({ status: r.status, out: r.stdout, err: r.stderr }));

        r = run('cache.js', ['set', 'k', '--bogus'], { cwd: cacheDir });
        check('C5 cache set refuses a flag value before storing',
            r.status === 2 && /Unknown option: --bogus/.test(r.stderr) && !/Set:/.test(r.stdout),
            JSON.stringify({ status: r.status, out: r.stdout, err: r.stderr }));

        r = run('cache.js', ['get', 'k', 'extra'], { cwd: cacheDir });
        check('C6 cache get refuses an extra positional argument',
            r.status === 2 && /Usage: vant cache get/.test(r.stderr + r.stdout) && !/\(not found\)/.test(r.stdout),
            JSON.stringify({ status: r.status, out: r.stdout, err: r.stderr }));

        r = run('cache.js', ['decompress', '!!!'], { cwd: cacheDir });
        check('C7 cache decompress refuses malformed gzip with exit 2 and no zlib stack',
            r.status === 2 && /Invalid compressed data/.test(r.stderr)
                && !/Z_BUF_ERROR|Z_DATA_ERROR|at Cache\.decompress/.test(r.stderr),
            JSON.stringify({ status: r.status, out: r.stdout, err: r.stderr }));

        r = run('cache.js', ['get', '--help'], { cwd: cacheDir });
        check('C8 cache subcommand --help prints help without looking up a key',
            r.status === 0 && /Usage:/.test(r.stdout) && /vant cache get <key>/.test(r.stdout) && !/\(not found\)/.test(r.stdout),
            JSON.stringify({ status: r.status, out: r.stdout.slice(0, 160), err: r.stderr }));

        // controls
        r = run('cache.js', ['compress', 'hello world'], { cwd: cacheDir });
        const packed = r.stdout.trim();
        const d = run('cache.js', ['decompress', packed], { cwd: cacheDir });
        check('C9 cache compress/decompress round-trip still works (control)',
            r.status === 0 && packed.length > 0 && d.status === 0 && d.stdout.trim() === 'hello world',
            JSON.stringify({ status: r.status, packaged: packed.slice(0, 20), decompressStatus: d.status, out: d.stdout, err: d.stderr }));

        r = run('cache.js', ['stats'], { cwd: cacheDir });
        check('C10 cache stats still answers (control)',
            r.status === 0 && /Cache stats/.test(r.stdout), JSON.stringify({ status: r.status, err: r.stderr }));

        r = run('cache.js', ['clear'], { cwd: cacheDir });
        check('C11 cache clear with no arguments still clears (control)',
            r.status === 0 && /Cache cleared/.test(r.stdout), JSON.stringify({ status: r.status, err: r.stderr }));
    } finally {
        cleanup(cacheDir);
    }

    // ------------------------------------------------------ audit-ledger ---
    const auditDir = tempDir('audit');
    try {
        const archiveDir = path.join(auditDir, 'models', 'audit-rotate');
        fs.mkdirSync(archiveDir, { recursive: true });
        const archiveName = 'audit-1770000000000.json';
        fs.writeFileSync(path.join(archiveDir, archiveName), JSON.stringify([
            { timestamp: 't1', action: 'hunt:alpha', data: { n: 1 } },
            { timestamp: 't2', action: 'hunt:beta', data: { n: 2 } },
            { timestamp: 't3', action: 'hunt:alpha', data: { n: 3 } }
        ]));

        const badCases = [
            { argv: ['--bogus'], want: /unknown option: --bogus/i },
            { argv: ['--all', '--bogus'], want: /unknown option: --bogus/i },
            { argv: ['--all', '--limit', '0'], want: /--limit needs a positive whole number/ },
            { argv: ['--all', '--limit', 'abc'], want: /--limit needs a positive whole number/ },
            { argv: ['--all', '--limit', '-5'], want: /--limit needs a positive whole number/ },
            { argv: ['--all', '--limit'], want: /--limit needs a positive whole number/ },
            { argv: ['--limit'], want: /--limit needs a positive whole number/ },
            { argv: ['--action'], want: /--action needs a non-empty substring value/ },
            { argv: ['--all', '--action'], want: /--action needs a non-empty substring value/ },
            { argv: ['--action', 'fatal'], want: /--action and --limit need --all or one archive name/ },
            { argv: ['--limit', '2'], want: /--action and --limit need --all or one archive name/ },
            { argv: ['--all', archiveName], want: /choose either --all or one archive name, not both/ },
            { argv: [archiveName, 'audit-2.json'], want: /only one archive name is allowed/ },
            { argv: ['../escape.json'], want: /invalid archive name/ }
        ];
        let badOk = true;
        let badDetail = null;
        for (const c of badCases) {
            const res = run('audit-ledger.js', c.argv, { cwd: auditDir });
            if (res.status !== 2 || !c.want.test(res.stderr) || res.stdout.trim() !== '') {
                badOk = false;
                badDetail = JSON.stringify({ argv: c.argv, status: res.status, out: res.stdout.slice(0, 120), err: res.stderr.slice(0, 200) });
                break;
            }
        }
        check('A1 audit-ledger refuses unknown flags, bad values, stray modes and bad names with exit 2 before output',
            badOk, badDetail);

        const all = run('audit-ledger.js', ['--all', '--action', 'alpha', '--limit', '1'], { cwd: auditDir });
        let allJson = null;
        try { allJson = JSON.parse(all.stdout); } catch (e) { allJson = null; }
        check('A2 audit-ledger --all --action --limit still filters to the newest match (control)',
            all.status === 0 && allJson && allJson.returned === 1 && allJson.entries.length === 1
                && allJson.entries[0].action === 'hunt:alpha' && allJson.entries[0].data.n === 3,
            JSON.stringify({ status: all.status, out: all.stdout.slice(0, 200), err: all.stderr.slice(0, 120) }));

        const eq = run('audit-ledger.js', ['--all', '--action=hunt:beta', '--limit=1'], { cwd: auditDir });
        let eqJson = null;
        try { eqJson = JSON.parse(eq.stdout); } catch (e) { eqJson = null; }
        check('A3 audit-ledger accepts --flag=value forms (control)',
            eq.status === 0 && eqJson && eqJson.returned === 1 && eqJson.entries[0].action === 'hunt:beta',
            JSON.stringify({ status: eq.status, out: eq.stdout.slice(0, 160), err: eq.stderr.slice(0, 120) }));

        const oneFile = run('audit-ledger.js', [archiveName], { cwd: auditDir });
        let oneJson = null;
        try { oneJson = JSON.parse(oneFile.stdout); } catch (e) { oneJson = null; }
        check('A4 audit-ledger <file> still dumps one archive (control)',
            oneFile.status === 0 && oneJson && oneJson.file === archiveName && oneJson.entries.length === 3,
            JSON.stringify({ status: oneFile.status, out: oneFile.stdout.slice(0, 160), err: oneFile.stderr.slice(0, 120) }));

        const emptyDir = tempDir('audit-empty');
        try {
            const emptyJson = run('audit-ledger.js', ['--json'], { cwd: emptyDir });
            let parsedEmpty = null;
            try { parsedEmpty = JSON.parse(emptyJson.stdout); } catch (e) { parsedEmpty = null; }
            check('A5 audit-ledger --json answers [] on an empty tree (control)',
                emptyJson.status === 0 && Array.isArray(parsedEmpty) && parsedEmpty.length === 0,
                JSON.stringify({ status: emptyJson.status, out: emptyJson.stdout.slice(0, 120), err: emptyJson.stderr.slice(0, 120) }));
        } finally {
            cleanup(emptyDir);
        }
    } finally {
        cleanup(auditDir);
    }

    // ------------------------------------------------------------ events ---
    const eventsDir = tempDir('events');
    try {
        const sinkDir = path.join(eventsDir, 'vant-events');
        fs.mkdirSync(sinkDir, { recursive: true });
        const now = Date.now();
        const lines = [
            { t: now - 3000, type: 'hunt:one', data: { n: 1 } },
            { t: now - 2000, type: 'hunt:two', data: { n: 2 } },
            { t: now - 1000, type: 'other:three', data: { n: 3 } }
        ].map((x) => JSON.stringify(x)).join('\n') + '\n';
        fs.writeFileSync(path.join(sinkDir, 'session-1.jsonl'), lines);
        const env = { TMPDIR: eventsDir };

        const badCases = [
            [['enable', '--bogus'], /Unknown option: --bogus/, 'Recording events'],
            [['disable', '--bogus'], /Unknown option: --bogus/, 'Stopped recording'],
            [['stats', '--bogus'], /Unknown option: --bogus/, 'Sink:'],
            [['enable', 'extra'], /Unexpected argument: extra/, 'Recording events'],
            [['tail', '--bogus'], /Unknown option: --bogus/, 'hunt:'],
            [['tail', '--max', 'abc'], /--max needs a positive whole number/, 'hunt:'],
            [['tail', '--max', '0'], /--max needs a positive whole number/, 'hunt:'],
            [['tail', '--max', '-1'], /--max needs a positive whole number/, 'hunt:'],
            [['tail', '--max=abc'], /--max needs a positive whole number/, 'hunt:'],
            [['tail', '--max'], /--max needs a value/, 'hunt:'],
            [['tail', '--name'], /--name needs a value/, 'hunt:'],
            [['tail', '--name', '--json'], /--name needs a value/, 'hunt:'],
            [['tail', 'extra'], /Unexpected argument: extra/, 'hunt:'],
            [['tail', '--clear', '--follow'], /--clear runs alone/, 'Fresh session sink started'],
            [['tail', '--clear', '--json'], /--clear runs alone/, 'Fresh session sink started'],
            [['--max', '5'], /Unknown subcommand: --max/, 'hunt:']
        ];
        let badOk = true;
        let badDetail = null;
        for (const [argv, want, forbid] of badCases) {
            const res = run('events.js', argv, { cwd: eventsDir, env });
            if (res.status !== 2 || !want.test(res.stderr) || (forbid && res.stdout.includes(forbid))) {
                badOk = false;
                badDetail = JSON.stringify({ argv, status: res.status, out: res.stdout.slice(0, 160), err: res.stderr.slice(0, 200) });
                break;
            }
        }
        check('E1 events refuses unknown flags, bad values and conflicts with exit 2 before acting',
            badOk, badDetail);

        const t = run('events.js', ['tail', '--json', '--max', '2'], { cwd: eventsDir, env });
        let tailJson = null;
        try { tailJson = JSON.parse(t.stdout); } catch (e) { tailJson = null; }
        check('E2 events tail --json --max 2 still returns the newest two events (control)',
            t.status === 0 && tailJson && Array.isArray(tailJson.events) && tailJson.events.length === 2
                && tailJson.events[0].type === 'other:three' && tailJson.events[1].type === 'hunt:two',
            JSON.stringify({ status: t.status, out: t.stdout.slice(0, 220), err: t.stderr.slice(0, 120) }));

        const m = run('events.js', ['tail', '--module', 'other', '--json'], { cwd: eventsDir, env });
        let modJson = null;
        try { modJson = JSON.parse(m.stdout); } catch (e) { modJson = null; }
        check('E3 events tail --module filter still works (control)',
            m.status === 0 && modJson && modJson.events.length === 1 && modJson.events[0].type === 'other:three',
            JSON.stringify({ status: m.status, out: m.stdout.slice(0, 180), err: m.stderr.slice(0, 120) }));

        const nm = run('events.js', ['tail', '--name=hunt', '--json', '--max=1'], { cwd: eventsDir, env });
        let nmJson = null;
        try { nmJson = JSON.parse(nm.stdout); } catch (e) { nmJson = null; }
        check('E4 events tail accepts --name=value and --max=value (control)',
            nm.status === 0 && nmJson && nmJson.events.length === 1 && nmJson.events[0].type === 'hunt:two',
            JSON.stringify({ status: nm.status, out: nm.stdout.slice(0, 180), err: nm.stderr.slice(0, 120) }));

        const st = run('events.js', ['stats'], { cwd: eventsDir, env });
        check('E5 events stats still answers (control)',
            st.status === 0 && /Sink:/.test(st.stdout), JSON.stringify({ status: st.status, out: st.stdout.slice(0, 120), err: st.stderr.slice(0, 120) }));

        const help = run('events.js', ['--help'], { cwd: eventsDir, env });
        check('E6 events --help still exits 0 with usage (control)',
            help.status === 0 && /vant events tail/.test(help.stdout),
            JSON.stringify({ status: help.status, out: help.stdout.slice(0, 120), err: help.stderr.slice(0, 120) }));
    } finally {
        cleanup(eventsDir);
    }

    console.log(`\n  Passed:  ${passed}`);
    console.log(`  Failed:  ${failed}`);
    console.log(`  Total:   ${passed + failed}\n`);
    process.exit(failed ? 1 : 0);
}

main();
