#!/usr/bin/env node
/**
 * Quarantine flake lane (vant#654) - `node scripts/quarantine-flake.js`
 *
 * THE GAP this closes: `scripts/test-quarantine.js` records that a suite is
 * parked, but nothing measures what the parking costs. An operator could not
 * answer "is this suite still flaky, or is it fixed and the entry stale?" with
 * a number, only with an opinion.
 *
 * WHAT THIS LANE DOES
 *
 *   - reads tests/quarantine.json (the same register the gate reads)
 *   - runs every REGISTERED suite once, now
 *   - appends one JSON line per run to a store (tests/quarantine-runs.jsonl
 *     by default)
 *   - reports, per suite: runs, passes, failures, rate and the last failure
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 *
 * It never blocks. A failing quarantined suite is the reason the entry exists,
 * so a non-zero exit for that would turn the lane into a second copy of the
 * wall. Exit 0 means "the lane ran and reported". Exit 1 is reserved for a
 * store or register that cannot be read: a report built on unreadable bytes
 * would say "no failures" when it means "no data". Exit 2 is a usage error.
 *
 * THE STORE is append-only with a ceiling (2000 lines by default). One JSON
 * object per line: { at, file, ok, status, ms }. The oldest lines are dropped
 * first, so the ceiling bounds the file without a rewrite of history. A
 * corrupt line refuses the run: a torn store must not read as a clean one.
 *
 * Usage:
 *   node scripts/quarantine-flake.js                 run, record, report
 *   node scripts/quarantine-flake.js --json          machine report
 *   node scripts/quarantine-flake.js --root DIR      another tree (fixtures)
 *   node scripts/quarantine-flake.js --store FILE    another store
 *   node scripts/quarantine-flake.js --ceiling N     keep the last N lines
 *   node scripts/quarantine-flake.js --timeout MS    per-suite timeout
 *
 * Exit: 0 reported, 1 unreadable register or store, 2 usage error.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const DEFAULT_ROOT = path.resolve(__dirname, '..');
const REGISTER_REL = path.join('tests', 'quarantine.json');
const STORE_REL = path.join('tests', 'quarantine-runs.jsonl');
const DEFAULT_CEILING = 2000;
const DEFAULT_TIMEOUT_MS = 120000;
const RATE_DIGITS = 3;

function usage() {
    return [
        'Usage: node scripts/quarantine-flake.js [options]',
        '',
        'Runs every suite registered in tests/quarantine.json, records the run in',
        'tests/quarantine-runs.jsonl and reports the per-suite flake rate.',
        '',
        '  --json            machine-readable report',
        '  --root DIR        scan another tree (fixtures)',
        '  --store FILE      another store file',
        '  --ceiling N       keep the last N store lines (default 2000)',
        '  --timeout MS      per-suite timeout (default 120000)',
        '',
        'This lane reports and never blocks: a failing suite still exits 0.',
        'Exit: 0 reported, 1 unreadable register or store, 2 usage error.'
    ].join('\n');
}

function parseArgs(argv) {
    const opts = {
        json: false,
        root: DEFAULT_ROOT,
        store: null,
        ceiling: DEFAULT_CEILING,
        timeout: DEFAULT_TIMEOUT_MS,
        help: false
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--json') opts.json = true;
        else if (a === '--help' || a === '-h') opts.help = true;
        else if (a === '--root') {
            const next = argv[i + 1];
            if (!next) return { error: '--root needs a directory' };
            opts.root = path.resolve(next);
            i++;
        } else if (a === '--store') {
            const next = argv[i + 1];
            if (!next) return { error: '--store needs a file' };
            opts.store = path.resolve(next);
            i++;
        } else if (a === '--ceiling') {
            const next = argv[i + 1];
            if (next === undefined) return { error: '--ceiling needs a number' };
            const n = Number(next);
            if (!Number.isInteger(n) || n < 1 || n > 1000000) return { error: '--ceiling must be 1..1000000' };
            opts.ceiling = n;
            i++;
        } else if (a === '--timeout') {
            const next = argv[i + 1];
            if (next === undefined) return { error: '--timeout needs milliseconds' };
            const n = Number(next);
            if (!Number.isFinite(n) || n <= 0) return { error: '--timeout must be a positive number' };
            opts.timeout = n;
            i++;
        } else return { error: 'unknown argument: ' + a };
    }
    if (!opts.store) opts.store = path.join(opts.root, STORE_REL);
    return opts;
}

/** The register, read the same way the gate reads it. */
function readRegister(root) {
    const file = path.join(root, REGISTER_REL);
    if (!fs.existsSync(file)) return { entries: [], problems: [] };
    let parsed;
    try {
        parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        return {
            entries: [],
            problems: [{ code: 'REGISTER_UNREADABLE', message: REGISTER_REL + ' is not valid JSON: ' + e.message }]
        };
    }
    if (!Array.isArray(parsed)) {
        return {
            entries: [],
            problems: [{ code: 'REGISTER_UNREADABLE', message: REGISTER_REL + ' must be a JSON array of entries' }]
        };
    }
    const entries = parsed.filter((e) => e && typeof e === 'object' && typeof e.file === 'string' && e.file.trim());
    const missing = parsed.length - entries.length;
    if (missing > 0) {
        return {
            entries,
            problems: [{
                code: 'REGISTER_UNREADABLE',
                message: REGISTER_REL + ' has ' + missing + ' entry(ies) with no "file": the lane cannot run a suite it cannot name'
            }]
        };
    }
    return { entries, problems: [] };
}

/** The store, line by line. A corrupt line refuses the run. */
function readStore(store) {
    if (!fs.existsSync(store)) return { records: [], problems: [] };
    let text;
    try {
        text = fs.readFileSync(store, 'utf8');
    } catch (e) {
        return { records: [], problems: [{ code: 'STORE_UNREADABLE', message: store + ' cannot be read: ' + e.message }] };
    }
    const records = [];
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        let rec;
        try {
            rec = JSON.parse(line);
        } catch (e) {
            return {
                records: [],
                problems: [{
                    code: 'STORE_UNREADABLE',
                    message: store + ':' + (i + 1) + ' is not JSON: a torn store reports nothing, so the lane refuses'
                }]
            };
        }
        if (!rec || typeof rec !== 'object' || typeof rec.file !== 'string' || typeof rec.ok !== 'boolean') {
            return {
                records: [],
                problems: [{
                    code: 'STORE_UNREADABLE',
                    message: store + ':' + (i + 1) + ' is not a run record (needs "file" and "ok")'
                }]
            };
        }
        records.push(rec);
    }
    return { records, problems: [] };
}

/** Append under the ceiling: drop the oldest lines, never rewrite history. */
function appendStore(store, records, ceiling) {
    fs.mkdirSync(path.dirname(store), { recursive: true });
    const existing = fs.existsSync(store)
        ? fs.readFileSync(store, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean)
        : [];
    const next = existing.concat(records.map((r) => JSON.stringify(r)));
    const kept = next.slice(Math.max(0, next.length - ceiling));
    fs.writeFileSync(store, kept.join('\n') + (kept.length ? '\n' : ''));
    return kept.length;
}

/** One run of one suite. Never throws: a crash is a failed run, recorded. */
function runSuite(root, rel, timeout) {
    const started = Date.now();
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) {
        return { at: new Date().toISOString(), file: rel, ok: false, status: 'missing', ms: 0 };
    }
    const env = { ...process.env };
    delete env.VANT_BRAIN;
    const run = cp.spawnSync(process.execPath, [file], { cwd: root, env, timeout, encoding: 'utf8' });
    const timedOut = !!(run.error && (run.error.code === 'ETIMEDOUT' || /timed? ?out/i.test(String(run.error.message))));
    return {
        at: new Date(started).toISOString(),
        file: rel,
        ok: !run.error && run.status === 0,
        status: timedOut ? 'timeout' : (run.error ? 'error' : run.status),
        ms: Date.now() - started
    };
}

/** Per-suite counts from the store, for every registered and recorded suite. */
function rateTable(registered, records) {
    const files = [...new Set(registered.concat(records.map((r) => r.file)))].sort();
    return files.map((file) => {
        const mine = records.filter((r) => r.file === file);
        const passes = mine.filter((r) => r.ok).length;
        const failures = mine.length - passes;
        const lastFailure = mine.filter((r) => !r.ok).map((r) => r.at).sort().pop() || null;
        return {
            file,
            registered: registered.includes(file),
            runs: mine.length,
            passes,
            failures,
            rate: mine.length ? Math.round((passes / mine.length) * Math.pow(10, RATE_DIGITS)) / Math.pow(10, RATE_DIGITS) : null,
            lastFailure
        };
    });
}

function printHuman(report) {
    if (report.registered === 0 && report.suites.length === 0) {
        console.log('QUARANTINE FLAKE: 0 registered, nothing to run');
        return;
    }
    console.log('QUARANTINE FLAKE: ' + report.registered + ' registered, ' + report.runs +
        ' run(s) recorded in ' + path.basename(report.store));
    for (const s of report.suites) {
        const rate = s.rate === null ? 'n/a' : String(s.rate);
        console.log('  ' + s.file.padEnd(44) + String(s.runs).padStart(4) + ' run(s)  ' +
            String(s.passes).padStart(4) + ' pass  ' + String(s.failures).padStart(4) + ' fail  rate ' +
            rate + (s.lastFailure ? '  last failure ' + s.lastFailure : ''));
    }
    for (const p of report.problems) console.log('  ' + p.code + ': ' + p.message);
}

function main(argv) {
    const opts = parseArgs(argv);
    if (opts.error) {
        console.error(opts.error + '\n\n' + usage());
        return 2;
    }
    if (opts.help) {
        console.log(usage());
        return 0;
    }

    const register = readRegister(opts.root);
    const store = readStore(opts.store);
    const problems = register.problems.concat(store.problems);
    if (problems.length) {
        const report = {
            ok: false, root: opts.root, store: opts.store, ceiling: opts.ceiling,
            registered: register.entries.length, runs: store.records.length, suites: [], problems
        };
        if (opts.json) console.log(JSON.stringify(report, null, 2));
        else printHuman(report);
        return 1;
    }

    const registeredFiles = [...new Set(register.entries.map((e) => e.file))];
    const fresh = registeredFiles.map((rel) => runSuite(opts.root, rel, opts.timeout));
    if (fresh.length) appendStore(opts.store, fresh, opts.ceiling);

    const records = store.records.concat(fresh).slice(-opts.ceiling);
    const report = {
        ok: true,
        root: opts.root,
        store: opts.store,
        ceiling: opts.ceiling,
        registered: registeredFiles.length,
        runs: records.length,
        suites: rateTable(registeredFiles, records),
        problems: []
    };
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else printHuman(report);
    return 0;
}

if (require.main === module) {
    process.exitCode = main(process.argv.slice(2));
}

module.exports = {
    DEFAULT_CEILING,
    REGISTER_REL,
    STORE_REL,
    readRegister,
    readStore,
    appendStore,
    rateTable,
    main
};
