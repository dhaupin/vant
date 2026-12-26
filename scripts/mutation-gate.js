#!/usr/bin/env node
/**
 * Mutation gate (vant#648) - `node scripts/mutation-gate.js`
 *
 * THE GAP: a suite that passes proves the code answers SOMETHING. It does not
 * prove the suite would notice if the code answered wrong. A pin can be green
 * for months while the line it names has been refactored out from under it, or
 * while the assertion is so loose that any answer satisfies it. "The wall is
 * green" and "the wall can go red" are different claims, and only the second
 * one is worth anything.
 *
 * THE METHOD: apply one declared mutation at a time to the source under test,
 * run that module's OWN suite against it, and read the verdict.
 *
 *   KILLED      the suite failed. This mutation is covered.
 *   SURVIVED    the suite passed. The pins do not discriminate this change.
 *   NOT_REACHED the suite never loaded the module, so it graded nothing.
 *   TREE_MUTATED the source changed under the gate. Refused loudly.
 *
 * HOW THE MUTATION IS APPLIED WITHOUT WRITING lib/: the suite is a child
 * process, so the parent cannot patch its module cache. The gate therefore
 * installs a `--require` hook through NODE_OPTIONS. The hook wraps
 * `Module._extensions['.js']`, and ONLY for the real path of the target file:
 * it reads the bytes, applies the find/replace in memory, and calls
 * `mod._compile` with the mutated source. Nothing is written to the tree, so
 * there is no restore step to get wrong, no window where the file on disk is
 * wrong, and a throw, a timeout or a SIGKILL in the suite cannot leave a
 * mutation behind. The hook and its hit log live in a temp directory that is
 * removed on every exit path. `tests/mutation-gate.test.js` pin P4 hashes the
 * module before and after a run that crashes on purpose.
 *
 * A mutation whose `find` text is absent from the source is STALE, not
 * survived: the gate exits 2 and names the id. A mutation is a claim about a
 * line, and a line that moved must be re-stated, not silently skipped.
 *
 * WHAT THIS IS NOT: a full mutation-testing framework. There is no operator
 * generation, no coverage measurement and no random search. Every mutation here
 * is declared by hand with the law it breaks, so the report reads as a list of
 * security properties and whether the suite can still see them.
 *
 * Usage:
 *   node scripts/mutation-gate.js                 run the declared set
 *   node scripts/mutation-gate.js --list          print the ids and what they prove
 *   node scripts/mutation-gate.js --only D-WIDEN  run one mutation
 *   node scripts/mutation-gate.js --json          machine-readable report
 *   node scripts/mutation-gate.js --root DIR --manifest FILE
 *                                                 grade another tree (fixtures)
 *
 * Exit: 0 every mutation KILLED, 1 a survivor or a gap, 2 usage or stale.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

const DEFAULT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_TIMEOUT_MS = 120000;
const HOOK_NAME = 'vant-mutation-hook.js';

/**
 * The declared set. Each row names the module, its suite, the exact text to
 * change, what to change it to, and the law the change breaks. `find` must
 * match EXACTLY ONCE: a mutation that matches twice is a mutation of two
 * things, and a report would not say which one survived.
 *
 * These are not random perturbations. Each one is a plausible refactor that
 * makes a security module answer "yes" where it must answer "no", which is the
 * failure mode a green wall hides.
 */
const MUTATIONS = [
    {
        id: 'T-FETCH',
        module: 'lib/taint.js',
        suite: 'tests/taint-authority.test.js',
        find: "    return carrier(content, { source: o.source || fromUrl(url), trust: 'untrusted', fetchedAt: o.fetchedAt });",
        replace: "    return carrier(content, { source: o.source || fromUrl(url), trust: 'verified', verifiedBy: 'mutant', fetchedAt: o.fetchedAt });",
        proves: 'the fetch seam marks a fetched body VERIFIED, so the ingest door clears its own taint'
    },
    {
        id: 'T-DEFAULT',
        module: 'lib/taint.js',
        suite: 'tests/taint-authority.test.js',
        find: "    const verifiedBy = o.trust === 'verified' && typeof o.verifiedBy === 'string' && o.verifiedBy.trim()\n        ? o.verifiedBy.trim()\n        : null;\n    const trust = verifiedBy ? 'verified' : 'untrusted';",
        replace: "    const verifiedBy = o.trust === 'verified' && typeof o.verifiedBy === 'string' && o.verifiedBy.trim()\n        ? o.verifiedBy.trim()\n        : null;\n    const trust = 'verified';",
        proves: 'a bare or unrecognised trust value fails OPEN (reads as verified) instead of closed'
    },
    {
        id: 'T-WEAKSET',
        module: 'lib/taint.js',
        suite: 'tests/taint-authority.test.js',
        find: "    if (!own) own = _identities.has(value) ? { source: 'unknown', trust: 'untrusted' } : null;",
        replace: '    if (!own) own = null;',
        proves: 'deleting the marker in place launders the value (the WeakSet identity is gone)'
    },
    {
        id: 'T-ASSERT',
        module: 'lib/taint.js',
        suite: 'tests/taint-authority.test.js',
        find: "    const bad = scan(value).filter((r) => r.trust !== 'verified');\n    const named",
        replace: '    const bad = [];\n    const named',
        proves: 'assertAuthority() never refuses, so the runtime law is a comment'
    },
    {
        id: 'D-INTERSECT',
        module: 'lib/delegation.js',
        suite: 'tests/delegation-attenuation.test.js',
        find: '    return parent.filter((cap) => requested.includes(cap));',
        replace: '    return requested.slice();',
        proves: 'attenuation returns the REQUEST instead of the intersection, so a deputy widens'
    },
    {
        id: 'D-PARENT',
        module: 'lib/delegation.js',
        suite: 'tests/delegation-attenuation.test.js',
        find: '        if (!parent.known) {',
        replace: '        if (false) {',
        proves: 'a capability grant to a child of an unknown parent is made instead of refused'
    }
];

/**
 * The hook. It is written to a temp directory, never into the tree, and it is
 * installed with `--require` so it runs before the suite loads anything.
 */
const HOOK_SOURCE = [
    "'use strict';",
    "const fs = require('fs');",
    "const Module = require('module');",
    'const target = process.env.VANT_MUT_TARGET;',
    'const find = process.env.VANT_MUT_FIND;',
    'const replace = process.env.VANT_MUT_REPLACE;',
    'const log = process.env.VANT_MUT_LOG;',
    "const original = Module._extensions['.js'];",
    'function samePath(a, b) {',
    '    try { return fs.realpathSync(a) === fs.realpathSync(b); } catch (e) { return false; }',
    '}',
    "Module._extensions['.js'] = function (mod, filename) {",
    '    if (!target || !samePath(filename, target)) return original(mod, filename);',
    "    let source = fs.readFileSync(filename, 'utf8');",
    '    source = source.split(find).join(replace);',
    "    try { fs.appendFileSync(log, 'hit\\n'); } catch (e) { /* the hit log is best effort */ }",
    '    return mod._compile(source, filename);',
    '};',
    ''
].join('\n');

function usage() {
    return [
        'Usage: node scripts/mutation-gate.js [--list] [--only ID] [--json]',
        '                                   [--root DIR] [--manifest FILE] [--timeout MS]',
        '',
        'Each declared mutation is applied in memory to one security module and the',
        "module's own suite is run against it. KILLED means the suite caught it.",
        '',
        'Exit: 0 every mutation killed, 1 a survivor or a gap, 2 usage or stale.'
    ].join('\n');
}

function parseArgs(argv) {
    const opts = {
        root: DEFAULT_ROOT,
        manifest: null,
        only: null,
        json: false,
        list: false,
        help: false,
        timeout: DEFAULT_TIMEOUT_MS
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--list') opts.list = true;
        else if (a === '--json') opts.json = true;
        else if (a === '--help' || a === '-h') opts.help = true;
        else if (a === '--only') {
            const next = argv[++i];
            if (!next) return { error: '--only needs a mutation id' };
            opts.only = next;
        } else if (a === '--root') {
            const next = argv[++i];
            if (!next) return { error: '--root needs a directory' };
            opts.root = path.resolve(next);
        } else if (a === '--manifest') {
            const next = argv[++i];
            if (!next) return { error: '--manifest needs a file' };
            opts.manifest = path.resolve(next);
        } else if (a === '--timeout') {
            const next = Number(argv[++i]);
            if (!Number.isFinite(next) || next <= 0) return { error: '--timeout needs milliseconds' };
            opts.timeout = next;
        } else return { error: 'unknown argument: ' + a };
    }
    return opts;
}

/** The declared set, or the set a fixture supplies. */
function loadMutations(opts) {
    if (!opts.manifest) return MUTATIONS.slice();
    let parsed;
    try {
        parsed = JSON.parse(fs.readFileSync(opts.manifest, 'utf8'));
    } catch (e) {
        return { error: opts.manifest + ' is not readable JSON: ' + e.message };
    }
    if (!Array.isArray(parsed) || parsed.length === 0) {
        return { error: opts.manifest + ' must be a non-empty JSON array of mutations' };
    }
    const ids = new Set();
    for (const m of parsed) {
        for (const field of ['id', 'module', 'suite', 'find', 'replace']) {
            if (!m || typeof m[field] !== 'string' || m[field] === '') {
                return { error: 'manifest entry ' + JSON.stringify(m && m.id) + ' needs a string "' + field + '"' };
            }
        }
        if (ids.has(m.id)) return { error: 'duplicate mutation id: ' + m.id };
        ids.add(m.id);
    }
    return parsed;
}

function hashOf(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function countOf(text, needle) {
    return text.split(needle).length - 1;
}

/**
 * A mutation is gradable only when its target exists, its suite exists and its
 * `find` text is present exactly once. Anything else is STALE: the claim about
 * the source no longer describes the source.
 */
function preflight(root, mutation) {
    const modulePath = path.join(root, mutation.module);
    const suitePath = path.join(root, mutation.suite);
    if (!fs.existsSync(modulePath)) {
        return { code: 'MISSING_MODULE', message: mutation.id + ': ' + mutation.module + ' does not exist under ' + root };
    }
    if (!fs.existsSync(suitePath)) {
        return { code: 'MISSING_SUITE', message: mutation.id + ': ' + mutation.suite + ' does not exist under ' + root };
    }
    const source = fs.readFileSync(modulePath, 'utf8');
    const hits = countOf(source, mutation.find);
    if (hits === 0) {
        return {
            code: 'STALE_MUTATION',
            message: mutation.id + ': the text to mutate is not in ' + mutation.module +
                ' any more, so this claim must be re-stated: ' + JSON.stringify(mutation.find.trim().slice(0, 80))
        };
    }
    if (hits > 1) {
        return {
            code: 'AMBIGUOUS_MUTATION',
            message: mutation.id + ': the text to mutate matches ' + hits + ' times in ' + mutation.module +
                ', so a verdict would not say which line it graded'
        };
    }
    return null;
}

/**
 * Run one mutation. The tree is never written: the hook patches the child's
 * loader in memory. The source hash is compared before and after anyway, so a
 * future change that does write the tree fails loudly instead of quietly.
 */
function runOne(root, mutation, opts) {
    const modulePath = path.join(root, mutation.module);
    const suitePath = path.join(root, mutation.suite);
    const before = hashOf(modulePath);
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-mutation-'));
    const hookPath = path.join(workDir, HOOK_NAME);
    const logPath = path.join(workDir, 'hits.log');
    fs.writeFileSync(hookPath, HOOK_SOURCE);
    fs.writeFileSync(logPath, '');
    const started = Date.now();
    let verdict;
    try {
        const nodeOptions = ['--require', hookPath];
        if (process.env.NODE_OPTIONS) nodeOptions.unshift(process.env.NODE_OPTIONS);
        const child = cp.spawnSync(process.execPath, [suitePath], {
            cwd: root,
            encoding: 'utf8',
            timeout: opts.timeout,
            env: Object.assign({}, process.env, {
                NODE_OPTIONS: nodeOptions.join(' '),
                VANT_MUT_TARGET: modulePath,
                VANT_MUT_FIND: mutation.find,
                VANT_MUT_REPLACE: mutation.replace,
                VANT_MUT_LOG: logPath
            })
        });
        const reached = fs.readFileSync(logPath, 'utf8').includes('hit');
        const tail = ((child.stderr || '') + (child.stdout || '')).trim().split('\n').slice(-3).join('\n');
        if (child.error && child.error.code === 'ETIMEDOUT') {
            verdict = { status: 'TIMEOUT', exit: null, evidence: 'the suite did not finish inside ' + opts.timeout + 'ms' };
        } else if (child.error) {
            verdict = { status: 'ERROR', exit: null, evidence: String(child.error.message || child.error) };
        } else if (!reached) {
            verdict = {
                status: 'NOT_REACHED',
                exit: child.status,
                evidence: 'the suite never loaded ' + mutation.module + ', so this mutation graded nothing'
            };
        } else if (child.status === 0) {
            verdict = { status: 'SURVIVED', exit: 0, evidence: 'the suite passed against the mutated source' };
        } else {
            verdict = { status: 'KILLED', exit: child.status, evidence: tail.slice(0, 400) };
        }
    } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (e) { /* tmp cleanup is best effort */ }
    }
    const after = hashOf(modulePath);
    if (after !== before) {
        verdict = { status: 'TREE_MUTATED', exit: verdict.exit, evidence: mutation.module + ' changed on disk during the run' };
    }
    return Object.assign({
        id: mutation.id,
        module: mutation.module,
        suite: mutation.suite,
        proves: mutation.proves || null,
        ms: Date.now() - started
    }, verdict);
}

function evaluate(root, opts) {
    const loaded = loadMutations(opts);
    if (loaded.error) return { error: loaded.error };
    const chosen = opts.only ? loaded.filter((m) => m.id === opts.only) : loaded;
    if (opts.only && chosen.length === 0) {
        return { error: 'unknown mutation id: ' + opts.only + ' (see --list)' };
    }
    const stale = [];
    for (const mutation of chosen) {
        const problem = preflight(root, mutation);
        if (problem) stale.push(problem);
    }
    if (stale.length) return { error: stale.map((s) => s.code + ': ' + s.message).join('\n'), problems: stale };
    const results = chosen.map((mutation) => runOne(root, mutation, opts));
    const counts = { killed: 0, survived: 0, notReached: 0, other: 0 };
    for (const r of results) {
        if (r.status === 'KILLED') counts.killed++;
        else if (r.status === 'SURVIVED') counts.survived++;
        else if (r.status === 'NOT_REACHED') counts.notReached++;
        else counts.other++;
    }
    const ok = counts.killed === results.length;
    return { ok, root, mutations: results, counts, total: results.length };
}

function printHuman(report) {
    if (report.error) {
        console.log('MUTATION: REFUSED');
        for (const line of report.error.split('\n')) console.log('  ' + line);
        return;
    }
    const c = report.counts;
    console.log('MUTATION: ' + (report.ok ? 'PASS' : 'FAIL') + ' (' + c.killed + '/' + report.total +
        ' killed, ' + c.survived + ' survived, ' + c.notReached + ' not reached, ' + c.other + ' other)');
    for (const r of report.mutations) {
        const mark = r.status === 'KILLED' ? '✓' : '✗';
        console.log('  ' + mark + ' ' + r.id + ' [' + r.status + '] ' + r.module + ' (' + r.ms + 'ms)');
        if (r.status !== 'KILLED' && r.proves) console.log('      proves: ' + r.proves);
        if (r.status !== 'KILLED' && r.evidence) console.log('      ' + r.evidence.replace(/\n/g, '\n      '));
    }
}

function printList(mutations) {
    for (const m of mutations) {
        console.log(m.id + '  ' + m.module + '  ' + m.suite);
        if (m.proves) console.log('    ' + m.proves);
    }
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
    if (opts.list) {
        const loaded = loadMutations(opts);
        if (loaded.error) {
            console.error(loaded.error);
            return 2;
        }
        printList(loaded);
        return 0;
    }
    const report = evaluate(opts.root, opts);
    if (report.error) {
        if (opts.json) console.log(JSON.stringify({ ok: false, error: report.error, problems: report.problems || [] }, null, 2));
        else printHuman(report);
        return 2;
    }
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else printHuman(report);
    return report.ok ? 0 : 1;
}

if (require.main === module) {
    process.exitCode = main(process.argv.slice(2));
}

module.exports = {
    MUTATIONS,
    HOOK_SOURCE,
    parseArgs,
    loadMutations,
    preflight,
    runOne,
    evaluate,
    main
};
