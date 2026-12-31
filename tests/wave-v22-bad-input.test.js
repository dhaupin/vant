#!/usr/bin/env node
/**
 * Wave v22 bad-input audit pin (T1246-VANT-9Y099).
 *
 * The user asked for every command in the shipped command list to reject
 * unknown flags, missing values, wrong types and extra arguments BEFORE it
 * changes anything, with exit code 2 and a next step.
 *
 * This suite runs the real dispatcher from an isolated throwaway copy of the
 * install tree (bin/, lib/, models/, the one shipped docs page, package.json,
 * node_modules symlinked). It grades:
 *
 *   D1  the inventory is derived from the real `COMMANDS` table + inline
 *       commands (153 entries; not a hand-maintained subset).
 *   D2  every command refuses an unknown flag with exit 2, a usage/help next
 *       step and no stack trace.
 *   D3  every audited value flag refuses a missing value with exit 2.
 *   D4  every audited numeric option refuses a wrong type/bound with exit 2.
 *   D5  closed-grammar commands/subcommands refuse extra arguments with exit 2.
 *   D6  the refusal sweeps leave the brain/config tree byte-identical.
 *   D7  controls: help and documented valid commands still exit 0.
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v22-bad-input.test.js
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v22-bad-input-'));

function cleanup() {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}
process.once('exit', cleanup);

for (const dir of ['bin', 'lib', 'models']) {
    fs.cpSync(path.join(ROOT, dir), path.join(TMP, dir), { recursive: true });
}
// A COLD tree on purpose: `models/state.json` is the operator's, and its presence
// changes which refusal a command reaches first. With a warm one this audit passed
// while CI (cold) failed - `horcrux create --brains` answered the guessed-brain
// refusal (exit 1) before the missing value (exit 2) (T1275-VANT-DVBHY).
fs.rmSync(path.join(TMP, 'models', 'state.json'), { force: true });
fs.mkdirSync(path.join(TMP, 'docs', 'security'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'docs', 'security', 'known-gaps.md'), path.join(TMP, 'docs', 'security', 'known-gaps.md'));
fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(TMP, 'package.json'));
try {
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(TMP, 'node_modules'), 'dir');
} catch (e) { /* node_modules is optional for syntax-only refusal paths */ }

const VANT = path.join(TMP, 'bin', 'vant.js');
const CHILD_ENV = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: TMP,
    TMPDIR: TMP,
    TMP: TMP,
    TEMP: TMP,
    VANT_GATE_STRICT: '0',
    VANT_GATE_QUIET: '1',
    VANT_BRAIN_QUIET: '1',
    VANT_NODE_PARITY: 'off',
    VANT_REPO_ROOT: TMP
};

// A refusal costs ~120-170ms measured idle, but this suite runs on a shard shared
// with five other CI jobs, and 5s was killing healthy children under that load: a
// SIGKILL arrives as `status -1`, which reads as "did not exit 2" and names no
// cause (T1275-VANT-DVBHY). 20s is still a bound - a real hang is reported as a
// timeout with its elapsed time, not as a wrong exit code.
const REFUSAL_TIMEOUT_MS = 20000;

function runVant(argv, timeoutMs = REFUSAL_TIMEOUT_MS) {
    return new Promise((resolve) => {
        const t0 = Date.now();
        const child = spawn(process.execPath, [VANT, ...argv], {
            cwd: TMP,
            env: CHILD_ENV,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let stdout = '', stderr = '', timedOut = false;
        const killer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, timeoutMs);
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('error', (err) => {
            clearTimeout(killer);
            resolve({ status: -1, signal: null, timedOut, stdout, stderr, out: stdout + stderr + err.message, ms: Date.now() - t0 });
        });
        child.on('close', (code, signal) => {
            clearTimeout(killer);
            resolve({
                status: code === null ? -1 : code,
                signal,
                timedOut,
                stdout,
                stderr,
                out: stdout + stderr,
                ms: Date.now() - t0
            });
        });
    });
}

/** Bounded worker pool, results in input order. */
async function runPool(jobs, concurrency = 6) {
    const results = new Array(jobs.length);
    let next = 0;
    async function worker() {
        while (next < jobs.length) {
            const i = next++;
            results[i] = await runVant(jobs[i]);
        }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
    return results;
}

function sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function snapshotTree(dir, relBase = '') {
    const out = {};
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const abs = path.join(dir, entry.name);
        const rel = relBase ? relBase + '/' + entry.name : entry.name;
        if (entry.isSymbolicLink()) { out[rel] = 'symlink'; continue; }
        if (entry.isDirectory()) {
            if (!relBase && entry.name === 'node_modules') continue;
            Object.assign(out, snapshotTree(abs, rel));
        } else if (entry.isFile()) {
            out[rel] = sha256(fs.readFileSync(abs));
        }
    }
    return out;
}

function commandInventory() {
    const src = fs.readFileSync(path.join(ROOT, 'bin', 'vant.js'), 'utf8');
    const start = src.indexOf('const COMMANDS = {');
    const end = src.indexOf('\n};', start);
    assert.ok(start !== -1 && end !== -1, 'could not locate the shipped COMMANDS table');
    const cmds = new Set();
    for (const line of src.slice(start, end).split('\n')) {
        const m = line.match(/^\s*['"]?([a-zA-Z0-9_-]+)['"]?\s*:\s*'([^']+\.js)'/);
        if (m) cmds.add(m[1]);
    }
    for (const inline of ['learn', 'remember', 'address', 'locate', 'headless', 'mcp', 'api', 'all', 'distributed', 'version', 'help', 'init']) {
        cmds.add(inline);
    }
    return [...cmds].sort();
}

const NEXT_STEP = /(usage:|usage\b|--help|Run `vant|Available|try:|help\b)/i;

function assertRefusalBatch(label, jobs, results) {
    const failures = [];
    for (let i = 0; i < jobs.length; i++) {
        const r = results[i];
        const argvText = jobs[i].join(' ');
        if (r.timedOut) { failures.push(argvText + ' :: timed out after ' + r.ms + 'ms'); continue; }
        if (r.status !== 2) { failures.push(argvText + ' :: exit ' + r.status + ' :: ' + r.out.replace(/\s+/g, ' ').slice(0, 180)); continue; }
        if (!NEXT_STEP.test(r.out)) { failures.push(argvText + ' :: no usage/help next step :: ' + r.out.replace(/\s+/g, ' ').slice(0, 180)); continue; }
        if (/\n\s+at\s+/.test(r.out) || /\b(TypeError|ReferenceError|SyntaxError)\b/.test(r.out)) {
            failures.push(argvText + ' :: leaked a stack trace :: ' + r.out.slice(0, 180));
        }
    }
    // One line on purpose: the CI annotation renderer keeps only the first line of
    // an assertion message, so a newline-separated list arrives as a bare header
    // (T1275-VANT-DVBHY saw "missing value failures:" and nothing else).
    assert.deepStrictEqual(failures, [], label + ' failures: ' + failures.slice(0, 20).join('; '));
}

// ---------------------------------------------------------------------------
// Audited bad-input cases. Each case is argv after `vant`.
// ---------------------------------------------------------------------------

const MISSING_VALUE_CASES = [
    ['start', '--brain-name'],
    ['sync', '--count'],
    ['server', '--port'], ['server', '--key'],
    ['changelog', '--since'], ['changelog', '--format'], ['changelog', '--limit'],
    ['watch', '--interval'],
    ['node', '--mcp-port'], ['node', '--poll-interval'],
    ['resolution', 'resolve', 'identity', 'Test', 'reason', '--ttl'],
    ['compress', '--output'],
    ['prune', '--stale-days'], ['prune', '--interval'],
    ['search', 'query', '--mode'], ['search', 'query', '--limit'], ['search', 'query', '--max-tokens'],
    ['rerank', 'hello', '--top-k'], ['rerank', 'hello', '--max-tokens'],
    ['boot', '--image'], ['boot', '--decrypt'],
    ['islands', '--triggers'], ['islands', '--as'],
    ['traveler', '--stage'], ['traveler', '--file'],
    ['carrier', '--out'], ['lock', '--agent'],
    ['horcrux', 'create', '--brains'], ['resume', '--brain'], ['era', 'close', '--next'],
    ['migrate', '--brain-name'], ['mirror', '--base'],
    ['spawn', '--name'], ['spawn', '--role'],
    ['audit', '--out'], ['audit-ledger', '--limit'],
    ['erase', '--file'], ['erase', '--brain-root'],
    ['subject', '--id'], ['subject', '--out'], ['subject', '--receipt'],
    ['conform', '--since'], ['brain', '--lines'], ['teams', '--role'], ['cron', '--capability'],
    ['nodes', '--port'], ['events', 'tail', '--name'], ['events', 'tail', '--module'], ['events', 'tail', '--max'],
    ['security', 'signals', '--limit'], ['security', 'signals', '--code'],
    ['agents', 'spawn', 'x', '--role'], ['agents', 'spawn', 'x', '--brain'], ['agents', 'spawn', 'x', '--parent'],
    ['key', '--out'], ['escrow', '--since'], ['model', '--provider'], ['model', '--model'],
    ['agora', 'vote', 'n', 't', 'o', '--agent'], ['agora', 'vote', 'n', 't', 'o', '--timeout'],
    ['genesis', 'create', '--name'], ['genesis', 'create', '--port'], ['genesis', 'join', '--secret'],
    ['notices', 'post', 'title', '--body'], ['notices', 'post', 'title', '--ttl-ms'],
    ['universe', 'snapshot', 'n', '--universe'], ['universe', 'record', 'n', '--state-root'],
    ['universe', 'record', 'n', '--values'], ['universe', 'resume', 'id', '--actor'],
    ['scenario', 'crew', 'c', '--agents'], ['scenario', 'crew', 'c', '--budget'], ['scenario', 'task', 'c', 'desc', '--cost'],
    ['export', 'bundle', '--out'], ['export', 'bundle', '--label'], ['export', 'bundle', '--password'],
    ['market', '--agent'], ['transform', 'gather', '--brains'],
    ['backup', '--type'], ['backup', '--at'],
    ['memory', 'state', 'k', 'v', '--ttl'],
    ['verify', '--provenance'], ['verify', '--sbom'], ['verify', '--bundle'], ['verify', '--identity'],
    ['tempo', 'deep', '--slice'], ['tempo', 'deep', '--label'],
    ['leisure', 'want', 'x', '--note'], ['leisure', 'pursue', 'x', '--duration'], ['leisure', 'pursue', 'x', '--slice'],
    ['guest', 'create', '--name'], ['guest', 'create', '--code'],
    ['org', 'grant', '--scopes'], ['org', 'grant', '--capabilities'], ['org', 'config', '--set-operator-scopes'],
    ['snapshot', '--password'], ['snapshot', '--output'], ['snapshot', '--agent'],
    ['node-registry', 'register', '--id'], ['node-registry', 'register', '--port'],
    ['learn', 'k', 'v', '--ttl'], ['remember', 'k', 'v', '--ttl'],
    ['onboard', 'read'], ['onboard', 'search'], ['memory', 'state', 'k']
];

const WRONG_TYPE_CASES = [
    ['server', '--port', 'abc'],
    ['changelog', '--limit', 'abc'], ['changelog', '--limit', '0'],
    ['watch', '--interval', 'abc'], ['watch', '--interval', '0'],
    ['node', '--mcp-port', 'abc'], ['node', '--poll-interval', '2'],
    ['resolution', 'resolve', 'identity', 'Test', 'reason', '--ttl', 'abc'],
    ['prune', '--stale-days', 'abc'], ['prune', '--interval', 'abc'],
    ['search', 'query', '--limit', 'abc'], ['search', 'query', '--max-tokens', 'abc'],
    ['rerank', 'hello', '--top-k', 'abc'], ['rerank', 'hello', '--max-tokens', 'abc'],
    ['events', 'tail', '--max', 'abc'], ['security', 'signals', '--limit', 'abc'],
    ['scenario', 'crew', 'testcrew', '--agents', 'abc'], ['scenario', 'crew', 'testcrew', '--budget', 'abc'],
    ['scenario', 'task', 'testcrew', 'desc', '--cost', 'abc'],
    ['agora', 'vote', 'node', 'topic', 'outcome', '--timeout', 'abc'],
    ['learn', 'k', 'v', '--ttl', 'abc'], ['remember', 'k', 'v', '--ttl', 'abc'],
    ['notices', 'post', 'title', '--ttl-ms', 'abc'],
    ['genesis', 'create', '--name', 'n', '--agent', 'a', '--port', 'abc'],
    ['genesis', 'create', '--name', 'n', '--agent', 'a', '--port', '1', '--joiner', 'j', '--joiner-agent', 'ja', '--joiner-port', 'abc'],
    ['audit-ledger', '--limit', 'abc']
];

const EXTRA_ARG_CASES = [
    ['load', 'a', 'b'], ['run', 'extra'], ['test', 'smoke', 'extra'], ['boot', 'extra'],
    ['onboard', 'status', 'extra'], ['config', 'get', 'key', 'extra'], ['resolution', 'status', 'extra'],
    ['succession', 'status', 'extra'], ['clean', 'logs', 'extra'], ['migrate', '--status', 'extra'],
    ['org', 'status', 'extra'], ['leisure', 'list', '1', 'extra'], ['scenario', 'crew', 'name', 'extra'],
    ['export', 'verify', 'dir', 'extra'], ['universe', 'snapshot', 'name', 'extra'], ['agents', 'list', 'extra'],
    ['doctor', 'extra'], ['erase', 'subject', 'extra'], ['subject', 'delete', 'extra'], ['security', 'signals', 'extra'],
    ['mesh', 'status', 'extra'], ['islands-boot', 'extra'], ['trace', 'extra'], ['resume', 'extra'],
    ['summary', 'extra'], ['setup', 'extra'], ['changelog', 'extra'], ['bot', 'extra'],
    ['transform', 'gather', 'extra'], ['notices', 'list', 'extra'], ['era', 'list', 'extra'], ['embed', 'list', 'extra'],
    ['canvas', 'spiral', '2', 'extra'], ['node', 'extra'], ['server', 'extra'], ['sync', 'extra'], ['start', 'extra'],
    ['help', 'a', 'b'], ['erase', 's', '--file', 'a', '--file']
];

const CONTROL_CASES = [
    ['version'], ['memory', '--help'], ['agents', 'list'], ['universe', 'status', '--json'],
    ['mesh', 'status', '--json'], ['doctor', '--help'], ['load', '--help'], ['boot', '--help']
];

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n').slice(0, 12).join('\n    '));
    }
}

(async () => {
    console.log('\nT1246-VANT-9Y099 wave v22 full-command bad-input audit\n');

    const commands = commandInventory();
    // Warm parent hydration once (a refusal) so the pre/post snapshot grades
    // only side effects from the refusal sweeps themselves.
    await runVant(['doctor', '--bogus-warmup']);
    const before = snapshotTree(TMP);

    await check('D1 the command inventory is derived from the shipped table (150+ commands)', () => {
        assert.ok(commands.length >= 150, 'inventory too small: ' + commands.length);
        for (const must of ['memory', 'search', 'remember', 'init', 'help', 'agents', 'scenario', 'migrate']) {
            assert.ok(commands.includes(must), 'inventory missing ' + must);
        }
    });

    await check('D2 every command refuses an unknown flag with exit 2 and a next step', async () => {
        const jobs = commands.map((cmd) => [cmd, '--definitely-bogus-wave22-flag']);
        const results = await runPool(jobs);
        assertRefusalBatch('unknown flag', jobs, results);
    });

    await check('D3 every audited value flag refuses a missing value with exit 2', async () => {
        const results = await runPool(MISSING_VALUE_CASES);
        assertRefusalBatch('missing value', MISSING_VALUE_CASES, results);
    });

    await check('D4 every audited numeric option refuses a wrong type or bound with exit 2', async () => {
        const results = await runPool(WRONG_TYPE_CASES);
        assertRefusalBatch('wrong type', WRONG_TYPE_CASES, results);
    });

    await check('D5 closed-grammar commands and subcommands refuse extra arguments with exit 2', async () => {
        const results = await runPool(EXTRA_ARG_CASES);
        assertRefusalBatch('extra argument', EXTRA_ARG_CASES, results);
    });

    await check('D6 the refusal sweeps leave the brain/config tree byte-identical', () => {
        const after = snapshotTree(TMP);
        const changed = [];
        for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
            if (before[k] !== after[k]) changed.push(k + (before[k] === undefined ? ' (added)' : after[k] === undefined ? ' (removed)' : ' (changed)'));
        }
        assert.deepStrictEqual(changed, [], 'refused commands changed the tree: ' + changed.slice(0, 20).join(', '));
    });

    await check('D7 controls: help and documented valid commands still exit 0', async () => {
        const results = await runPool(CONTROL_CASES);
        const bad = [];
        for (let i = 0; i < CONTROL_CASES.length; i++) {
            const r = results[i];
            if (r.timedOut || r.status !== 0) {
                bad.push(CONTROL_CASES[i].join(' ') + ' :: exit ' + r.status + ' :: ' + r.out.replace(/\s+/g, ' ').slice(0, 180));
            }
        }
        assert.deepStrictEqual(bad, [], 'valid controls failed: ' + bad.join(' | '));
    });

    console.log('\n=== T1246-VANT-9Y099 bad-input audit: ' + passed + ' passed, ' + failed + ' failed ===\n');
    if (failed) {
        for (const f of failures) console.log('  - ' + f.split('\n')[0]);
        process.exit(1);
    }
})().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
