#!/usr/bin/env node
'use strict';
/**
 * CLI census — what `cli-smoke` cannot see (issue #457).
 *
 * `tests/cli-smoke.test.js` proves every bin in bin/ can DESCRIBE itself
 * (`--help`, exit 0, non-empty usage). It says nothing about a bin's real
 * action: its default path (no args), its first documented subcommand, or the
 * "not configured yet" refusal. The repo's worst bugs of this shape were
 * invisible to every gate: `msg_list` ignoring its arguments, `travel.mint`
 * dropping `body`, `vant init` on a TTY-less shell.
 *
 * This harness runs the action and CLASSIFIES the result:
 *
 *   ok        exit 0 — the bin did its job (or printed its own usage and
 *             chose success; the report keeps the exit code either way)
 *   refusal   non-zero, with a message and NO uncaught stack — an honest
 *             "not configured", "usage: …", "unknown subcommand" answer
 *   crash     non-zero, with an uncaught TypeError/ReferenceError/… stack —
 *             the class this census exists to name
 *   hang      killed at the bound (a bin that would never return)
 *   skipped   not run, with a one-line reason from SKIP below
 *
 * ISOLATION. The census runs a COPY of the install tree (`bin/`, `lib/`,
 * `models/`, `scripts/`, the manifests; `node_modules` is symlinked), so a
 * bin's `__dirname`-anchored write — `lib/migrations.js` pins its layout marker
 * to the install root regardless of env, `lib/carriers.js` writes plate
 * `.sha256` sidecars beside the boot artifacts — lands in the throwaway copy,
 * not the operator's checkout. Each child gets
 *   cwd            = <run root>            (the copy's root)
 *   HOME           = <run root>/home
 *   VANT_REPO_ROOT = <run root>
 *   VANT_BRAIN     = census-brain          (a real-shaped brain inside the run
 *                                           root, never a scratch marker: the
 *                                           service-entry guard refuses those)
 * and a scrubbed env (no GITHUB_TOKEN, none of the operator's VANT_*).
 * `snapshotRealTree()` takes a before/after picture of the REAL checkout, so
 * an escape is a failing row instead of a silent scribble on a developer's
 * brain or `.env`.
 *
 * DESTRUCTIVE BINS. Nothing is skipped merely for mutating: the run root is a
 * copy, so `clean`, `snapshot`, `backup` and `org` write into it and their
 * verdicts are real. What IS skipped is what would hang or recurse (the
 * servers and loops) or re-run another lane (`test-all`, `qc`) — each entry
 * carries its reason, the way cli-smoke documents its SKIP list.
 *
 * Usage:
 *   node scripts/cli-census.js            # full census (135 bins + probes)
 *   node scripts/cli-census.js --json     # machine-readable report
 *   node scripts/cli-census.js --only health.js,agents.js
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN_DIR = path.join(ROOT, 'bin');

// The pieces of the install tree the census copies into its throwaway root:
// the code (so __dirname-anchored writes stay inside), the data (a real-shaped
// brain), and the manifests. node_modules is symlinked, never copied.
const COPY_ENTRIES = ['bin', 'lib', 'models', 'scripts', 'package.json', 'package-lock.json', 'bun.lock'];
const ROOT_FILES_TO_WATCH = ['.env', 'package.json', 'vant.config.js', 'bun.lock'];

const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_CONCURRENCY = 6;

/**
 * Bins the census does NOT run, and why. The bar for an entry is "running it
 * can only ever time out, re-enter the test wall, or need a human at a TTY" —
 * not "it mutates" (the run root is disposable).
 */
const SKIP = {
    'server.js': 'long-running HTTP service: binds a port and serves until signalled',
    'api.js': 'long-running HTTP service: binds a port and serves until signalled',
    'mcp.js': 'long-running MCP door: binds a port (its --help path is cli-smoke\'s)',
    'run.js': 'agent loop: runs until signalled',
    'watch.js': 'GitHub poll loop: runs until signalled',
    'node.js': 'persistent mesh node: runs until signalled',
    'cron.js': 'scheduler daemon loop',
    'bot.js': 'token-gated Telegram daemon; with no token it exits 1 by design',
    'test-all.js': 'self-test harness: would run the whole wall inside the census',
    'test-core.js': 'self-test harness: the `vant test` smoke lane',
    'build-test.js': 'self-test harness: build verification',
    'format-test.js': 'self-test harness for lib/format; it runs its own fixtures',
    'qc.js': 'first-user battery: minutes of real onboarding, its own lane',
    'start.js': 'boot sequence incl. sync (network-bound); the onboarding lane owns it',
    'sync.js': 'network sync (pull/push); mutates and needs providers',
    'hybrid-sync.js': 'network sync (public/private); needs providers',
    'update.js': 'network: checks GitHub releases',
    'docs.js': 'build step: writes the docs site',
    'docs-build.js': 'build step: stamps docs frontmatter and may commit',
    'cli-standard.js': 'copy-paste TEMPLATE for new CLIs, not a routed command',
};

/**
 * The first documented READ-ONLY action for bins that declare one. Each entry
 * is the invocation the bin's own usage block advertises, chosen so it answers
 * without a mutation, a peer or an operator grant; `why` is what it proves.
 * A bin absent from this map is still censused by its no-args path — the
 * report says so rather than pretending coverage.
 */
const PROBES = {
    'agents.js': { argv: ['list'], why: 'the roster read path' },
    'agora.js': { argv: ['nodes'], why: 'the mesh roster as the local node sees it' },
    'brain-registry.js': { argv: ['list'], why: 'brains on disk (private + public)' },
    'branch.js': { argv: ['list'], why: 'repo-code branch enumeration' },
    'cache.js': { argv: ['get', 'census-missing-key'], why: 'a miss is a typed refusal, not a throw' },
    'carrier.js': { argv: ['list'], why: 'the carrier roster (built-ins + plates)' },
    'citations.js': { argv: ['list'], why: 'citation read path' },
    'config.js': { argv: ['get', 'brain.name'], why: 'config read path' },
    'connector.js': { argv: ['list'], why: 'connector factory catalogue' },
    'consciousness.js': { argv: ['status'], why: 'status read' },
    'consensus.js': { argv: ['status'], why: 'status read' },
    'embed.js': { argv: ['list'], why: 'embedder provider catalogue' },
    'error.js': { argv: ['list'], why: 'error-code catalogue read' },
    'escrow.js': { argv: ['status'], why: 'escrow status' },
    'forum.js': { argv: ['list'], why: 'tenancy-filtered publications' },
    'habitat.js': { argv: ['status'], why: 'workspaces + boundaries, read-only' },
    'islands.js': { argv: ['list'], why: 'island catalogue read' },
    'keys.js': { argv: ['list'], why: 'local principals + enrolled peers' },
    'mesh-status.js': { argv: ['status'], why: 'mesh summary' },
    'migrate.js': { argv: ['--status'], why: 'layout version without migrating' },
    'mirror.js': { argv: ['--status'], why: 'replication config + stats' },
    'nature.js': { argv: ['status'], why: 'flywheel state' },
    'node-registry.js': { argv: ['list'], why: 'known peers' },
    'nodes.js': { argv: ['list'], why: 'known nodes' },
    'onboard.js': { argv: ['status'], why: 'install state: fresh | legacy | current' },
    'org.js': { argv: ['status'], why: 'scopes + capabilities (default, read-only)' },
    'qos.js': { argv: ['status'], why: 'QoS status' },
    'registry.js': { argv: ['count'], why: 'registry summary' },
    'relay.js': { argv: ['status'], why: 'posture truth + liveness counters' },
    'remote.js': { argv: ['list'], why: 'configured remote hosts' },
    'resolution.js': { argv: ['status'], why: 'resolution summary' },
    'rules.js': { argv: ['list'], why: 'rule catalogue read' },
    's3.js': { argv: ['--status'], why: 'config summary, secrets omitted' },
    'sandbox.js': { argv: ['status'], why: 'sandbox enforcement status' },
    'secret.js': { argv: ['list'], why: 'secret types (not values)' },
    'skills.js': { argv: ['list'], why: 'installed skills' },
    'storage.js': { argv: ['list'], why: 'storage backends' },
    'stream.js': { argv: ['list'], why: 'stream catalogue' },
    'sudo.js': { argv: ['status'], why: 'sudo status' },
    'succession.js': { argv: ['status'], why: 'succession state' },
    'system.js': { argv: ['status'], why: 'system status' },
    'theme.js': { argv: ['show'], why: 'renders the current surface (pure read)' },
    'tmp.js': { argv: ['list'], why: 'temp-file listing' },
    'trust.js': { argv: ['score', 'census-node'], why: 'a score for an unknown entity is a typed answer' },
    'wal.js': { argv: ['--status', '.'], why: 'journal state for an idle base path' },
    'webhooks.js': { argv: ['list'], why: 'webhook route listing (metadata only)' },
    'zen.js': { argv: ['quote'], why: 'static read path' },
};

const CRASH_NAMES = /^(TypeError|ReferenceError|RangeError|SyntaxError|EvalError|URIError|AssertionError|UnhandledPromiseRejection)\b/;
const STACK_FRAME = /^\s+at .+:\d+:\d+/m;

/** A recursive picture of a directory: path -> "mtimeMs:size". */
// Content, not `mtime:size`: a same-length rewrite inside one clock tick is
// invisible to a stat-only signature, and catching a bin that scribbled on the
// tree is the whole point of the before/after snapshot. Hashing the tree is
// cheap (a few MB, ~50ms) and it also stops a bare `touch` from reporting a
// change that never happened.
function _fingerprint(full) {
    try {
        const buf = fs.readFileSync(full);
        return buf.length + ':' + crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16);
    } catch (_e) {
        return null;
    }
}

function snapshotTree(dir) {
    const out = new Map();
    if (!fs.existsSync(dir)) return out;
    const walk = (cur) => {
        let entries;
        try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch (_e) { return; }
        for (const ent of entries) {
            const full = path.join(cur, ent.name);
            const rel = path.relative(dir, full);
            if (ent.isDirectory()) { walk(full); continue; }
            const sig = _fingerprint(full);
            if (sig) out.set(rel, sig);
        }
    };
    walk(dir);
    return out;
}

function diffSnapshots(before, after) {
    const changed = [];
    for (const [k, v] of after) if (before.get(k) !== v) changed.push(k);
    for (const k of before.keys()) if (!after.has(k)) changed.push(k + ' (removed)');
    return changed;
}

/**
 * The REAL checkout's picture: every file under models/ plus the root files a
 * bin could scribble on (`.env` is the one that would hurt). Cheap enough to
 * take before and after the whole run.
 */
function snapshotRealTree(root = ROOT) {
    const out = new Map();
    for (const [rel, sig] of snapshotTree(path.join(root, 'models'))) out.set('models/' + rel, sig);
    for (const name of ROOT_FILES_TO_WATCH) {
        const sig = _fingerprint(path.join(root, name));
        if (sig) out.set(name, sig);
    }
    return out;
}

/**
 * Prepare the throwaway run root: a copy of the install tree plus a home/.
 * `copyCode:false` is for fixture runs, where the suite supplies binDir and a
 * bare models/ is enough.
 */
function prepareRunRoot(options = {}) {
    const runRoot = options.runRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'vant-census-'));
    const home = path.join(runRoot, 'home');
    const brain = options.brainName || 'census-brain';
    fs.mkdirSync(home, { recursive: true });

    if (options.copyCode === false) {
        fs.mkdirSync(path.join(runRoot, 'models', 'private', brain), { recursive: true });
    } else {
        const src = options.installRoot || ROOT;
        for (const entry of COPY_ENTRIES) {
            const from = path.join(src, entry);
            if (!fs.existsSync(from)) continue;
            fs.cpSync(from, path.join(runRoot, entry), { recursive: true });
        }
        fs.mkdirSync(path.join(runRoot, 'models', 'private'), { recursive: true });
        fs.mkdirSync(path.join(runRoot, 'models', 'private', brain), { recursive: true });
        // Dependencies are linked, not copied: the census loads them read-only.
        const modules = path.join(src, 'node_modules');
        if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(runRoot, 'node_modules'), 'dir');
    }
    return { runRoot, home, brain };
}

/** The scrubbed child env: no token, no operator VANT_* leak, run-root paths. */
function childEnv(runRoot, home, brain) {
    const env = {
        PATH: process.env.PATH,
        HOME: home,
        TMPDIR: path.join(runRoot, 'tmp'),
        LANG: process.env.LANG || 'C.UTF-8',
        VANT_REPO_ROOT: runRoot,
        VANT_BRAIN: brain,
        VANT_GATE_QUIET: '1',
        NO_COLOR: '1',
    };
    if (process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT;
    fs.mkdirSync(env.TMPDIR, { recursive: true });
    return env;
}

/** Run one bin action. Never throws: the verdict is data. */
function runOnce(binPath, argv, options) {
    const { runRoot, env, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
    return new Promise((resolve) => {
        const started = Date.now();
        let child;
        try {
            child = spawn(process.execPath, [binPath, ...argv], {
                cwd: runRoot,
                env,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
        } catch (e) {
            return resolve({
                code: null, signal: null, timedOut: false, ms: 0,
                stdout: '', stderr: 'spawn failed: ' + e.message,
            });
        }
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        // A child needs a deadline (AGENTS.md test law): SIGKILL at the bound.
        const killer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, timeoutMs);
        child.on('error', (e) => {
            clearTimeout(killer);
            resolve({ code: null, signal: null, timedOut, ms: Date.now() - started, stdout, stderr: 'spawn error: ' + e.message });
        });
        child.on('close', (code, signal) => {
            clearTimeout(killer);
            resolve({ code, signal, timedOut, ms: Date.now() - started, stdout, stderr });
        });
    });
}

const ANSI = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');
const CHATTER = /^\[(brain|vant|config|storage|qos|audit|vault|sync|escrow|wal)\]/i;
const SIGNAL = /error|refus|requires|unknown|usage|missing|not configured|denied|invalid|failed|expected/i;

/** The line worth reading: the error/usage answer, not boot chatter. */
function firstLine(result) {
    // Both streams: a usage refusal is printed to stdout by some bins while
    // stderr carries only boot chatter (boot, canvas, geometry, schema, …).
    const raw = String(result.stderr || '') + '\n' + String(result.stdout || '');
    const text = raw.replace(ANSI, '');
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    if (hasUncaughtStack(result)) {
        const named = lines.find((l) => CRASH_NAMES.test(l)) || lines[0] || '';
        const frame = (text.match(/^\s+at .+:\d+:\d+.*$/m) || [''])[0].trim();
        return (named + (frame ? '  ' + frame : '')).slice(0, 200);
    }
    const meaningful = lines.filter((l) => !CHATTER.test(l));
    const pick = meaningful.find((l) => SIGNAL.test(l)) || meaningful[meaningful.length - 1] || lines[0] || '';
    if (!pick) return result.timedOut ? '(no output: killed at the bound)' : '(no output)';
    return pick.slice(0, 160);
}

function hasUncaughtStack(result) {
    const err = String(result.stderr || '');
    if (!err) return false;
    const named = err.split('\n').some((l) => CRASH_NAMES.test(l.trim()));
    return named && STACK_FRAME.test(err);
}

/** Classify one run. */
function classify(result) {
    if (result.timedOut) return 'hang';
    if (result.code === 0) return 'ok';
    if (result.signal) return 'hang';
    if (hasUncaughtStack(result)) return 'crash';
    return 'refusal';
}

async function mapPool(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const workers = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
        while (true) {
            const i = next++;
            if (i >= items.length) return;
            out[i] = await fn(items[i], i);
        }
    });
    await Promise.all(workers);
    return out;
}

/**
 * Run the census. `binDir` and the real-tree snapshot dir are injectable so a
 * suite can point the harness at fixture bins and a temp "real" tree.
 */
async function runCensus(options = {}) {
    const only = options.only ? new Set(options.only) : null;
    const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
    const concurrency = options.concurrency || DEFAULT_CONCURRENCY;
    const skip = options.skip || SKIP;
    const probes = options.probes || PROBES;
    const snap = options.snapshotReal || (() => snapshotRealTree(options.watchRoot || ROOT));

    const prepared = prepareRunRoot(options);
    const { runRoot, home, brain } = prepared;
    const binDir = options.binDir || path.join(runRoot, 'bin');
    const env = childEnv(runRoot, home, brain);
    // A global before/after names WHAT escaped; a serial run can also name
    // WHICH row did it (one tree walk per child, cheap on a models/ tree).
    const trackPerRow = concurrency === 1;

    const files = fs.readdirSync(binDir).filter((f) => f.endsWith('.js')).sort()
        .filter((f) => !only || only.has(f));

    const rows = [];
    const before = snap();

    const jobs = [];
    for (const file of files) {
        const reason = skip[file];
        if (reason) {
            rows.push({ bin: file, argv: '', verdict: 'skipped', code: null, ms: 0, escaped: [], line: reason });
            continue;
        }
        jobs.push({ file, argv: [], label: '' });
        const probe = probes[file];
        if (probe && (probe.argv.length > 0 || probe.why)) {
            if (probe.argv.length === 0) continue;
            jobs.push({ file, argv: probe.argv, label: probe.argv.join(' ') });
        }
    }

    const results = await mapPool(jobs, concurrency, async (job) => {
        const binPath = path.join(binDir, job.file);
        const pre = trackPerRow ? snap() : null;
        const r = await runOnce(binPath, job.argv, { runRoot, env, timeoutMs });
        const escaped = trackPerRow ? diffSnapshots(pre, snap()) : [];
        return Object.assign({ file: job.file, argv: job.label, escaped }, r);
    });

    for (const r of results) {
        rows.push({
            bin: r.file,
            argv: r.argv,
            verdict: classify(r),
            code: r.code,
            ms: r.ms,
            escaped: r.escaped,
            line: firstLine(r),
        });
    }

    const after = snap();
    const escaped = diffSnapshots(before, after);
    if (escaped.length) {
        // Attribute the escape to every executed row that has no per-row
        // verdict of its own (the serial path already names its culprit).
        for (const row of rows) {
            if (row.verdict !== 'skipped' && row.escaped.length === 0) row.escaped = escaped;
        }
    }

    rows.sort((a, b) => (a.bin === b.bin ? a.argv.localeCompare(b.argv) : a.bin.localeCompare(b.bin)));

    return {
        rows,
        summary: summarize(rows),
        runRoot,
        binCount: fs.readdirSync(binDir).filter((f) => f.endsWith('.js')).length,
        escaped,
    };
}

function summarize(rows) {
    const counts = { ok: 0, refusal: 0, crash: 0, hang: 0, skipped: 0 };
    for (const r of rows) counts[r.verdict] = (counts[r.verdict] || 0) + 1;
    const byBin = new Set(rows.map((r) => r.bin));
    return {
        bins: byBin.size,
        rows: rows.length,
        ...counts,
    };
}

/** The census's verdict for a script: a raw throw, a hang, or an escape
 *  fails the run; honest refusals and documented skips do not. */
function exitCodeFor(report) {
    const s = report.summary || report;
    const bad = (s.crash || 0) + (s.hang || 0) + (report.escaped || []).length;
    return bad > 0 ? 1 : 0;
}

function formatTable(rows) {
    const head = ['bin', 'argv', 'exit', 'verdict', 'ms', 'first line'];
    const body = rows.map((r) => [
        r.bin,
        r.argv || '-',
        r.code === null ? '-' : String(r.code),
        r.verdict,
        r.verdict === 'skipped' ? '-' : String(r.ms),
        r.line,
    ]);
    const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
    const fmt = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
    return [fmt(head), fmt(widths.map((w) => '-'.repeat(w))), ...body.map(fmt)].join('\n');
}

async function main() {
    const argv = process.argv.slice(2);
    const json = argv.includes('--json');
    const onlyArg = argv.find((a) => a.startsWith('--only=')) || (argv.includes('--only') ? argv[argv.indexOf('--only') + 1] : null);
    const only = onlyArg ? String(onlyArg).replace(/^--only=/, '').split(',').map((s) => s.trim()).filter(Boolean) : null;

    const report = await runCensus({ only });
    if (json) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        console.log('\n🧾 CLI CENSUS — every bin\'s real action, in a throwaway tree\n');
        console.log(`  ${report.binCount} bins in bin/, ${report.rows.length} runs, run root ${report.runRoot}\n`);
        console.log(formatTable(report.rows));
        const s = report.summary;
        console.log(`\n  ${s.bins} bins: ${s.ok} ok, ${s.refusal} refusal, ${s.crash} crash, ${s.hang} hang, ${s.skipped} skipped`);
        if (report.escaped.length) console.log(`  ⚠ ESCAPED the run root (real models/ changed): ${report.escaped.join(', ')}`);
        const crashes = report.rows.filter((r) => r.verdict === 'crash');
        if (crashes.length) {
            console.log('\n  raw throws (the class this census exists to name):');
            for (const c of crashes) console.log(`    ${c.bin} ${c.argv} -> ${c.line}`);
        }
    }
    // The run root is a ~13 MB copy; keep it only on request.
    if (!argv.includes('--keep')) {
        try { fs.rmSync(report.runRoot, { recursive: true, force: true }); } catch (_e) { /* best effort */ }
    }
    process.exit(exitCodeFor(report));
}

module.exports = {
    ROOT,
    BIN_DIR,
    SKIP,
    PROBES,
    COPY_ENTRIES,
    DEFAULT_TIMEOUT_MS,
    snapshotTree,
    snapshotRealTree,
    diffSnapshots,
    prepareRunRoot,
    childEnv,
    runOnce,
    classify,
    firstLine,
    hasUncaughtStack,
    runCensus,
    summarize,
    formatTable,
    exitCodeFor,
};

if (require.main === module) {
    main().catch((e) => {
        console.error('cli-census failed:', e && e.stack || e);
        process.exit(1);
    });
}
