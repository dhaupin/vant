#!/usr/bin/env node
/**
 * History private-path ratchet (vant#543, lane supply-chain)
 *
 * THE GAP: `models/private` is gitignored today, but 49 private brain paths
 * were committed before it was. They were deleted from HEAD and stayed in
 * history, where any clone can still fetch them. `scripts/scan-leaks.js`
 * reports that as a WARN (`history-private`) by design: a fail would be red on
 * every run until history is rewritten, and a gate that is always red gets
 * switched off. The shape nothing covered is the FORWARD one: a new commit
 * that adds another private path, which CI would not notice at all.
 *
 * So this is a ratchet, not a rewrite:
 *
 *   - BASELINE below lists the 49 paths that are already in history.
 *   - `--check` fails when history carries a private path that is NOT in the
 *     list (the class grew), or when a listed path is no longer in history
 *     (the list rotted, so it no longer describes what a clone can fetch).
 *
 * It never rewrites anything. Removing the 49 old paths is a separate,
 * destructive decision (`git filter-repo` + force-push + re-clone for every
 * collaborator); `docs/security/history-paths.md` states that position and the
 * measured evidence for it.
 *
 *   node scripts/history-paths.js                  # report, exit 0
 *   node scripts/history-paths.js --check          # exit 1 on growth or rot
 *   node scripts/history-paths.js --json           # machine output
 *   node scripts/history-paths.js --repo <dir>     # inspect another checkout
 *   node scripts/history-paths.js --allow <file>   # JSON array, replaces baseline
 *   node scripts/history-paths.js --from <file>    # grade git log --name-only text
 *
 * Exit codes: 0 ok, 1 check failed, 2 usage or not a git repository.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const GIT_TIMEOUT_MS = 60000;

/**
 * The paths a clone can still fetch, measured on 2026-12-13 over `git log
 * --all --name-only` (49 paths, 71 commits touching them, July 2026 and
 * earlier). Frozen: growth is a failure, not a refresh. Regenerating this list
 * to make a red run green defeats the ratchet and is the one change this file
 * must refuse to make easy.
 */
const BASELINE = [
    'models/private/.audit.json',
    'models/private/.citations.json',
    'models/private/.prune_ledger.json',
    'models/private/.state.json',
    'models/private/README.md',
    'models/private/agent/goals.md',
    'models/private/agent/identity.md',
    'models/private/agent/lessons.md',
    'models/private/agent/preferences.md',
    'models/private/agent/qc.md',
    'models/private/agent/weisync/project.md',
    'models/private/api-test.md',
    'models/private/boot-test2.md',
    'models/private/brain/test-brain.md',
    'models/private/bulk1.md',
    'models/private/bulk2.md',
    'models/private/chain-test.md',
    'models/private/flow-test.md',
    'models/private/goals.md',
    'models/private/identity.md',
    'models/private/lessons.md',
    'models/private/lib-crawl.md',
    'models/private/mcp-fix.md',
    'models/private/mcp-test.md',
    'models/private/my-island.md',
    'models/private/nova/geometry/coordinates.json',
    'models/private/nova/geometry/tilings.json',
    'models/private/nova/identity.md',
    'models/private/planning.txt',
    'models/private/repos/config.json',
    'models/private/rest-test.md',
    'models/private/runtime-test.md',
    'models/private/scribe-goals.md',
    'models/private/scribe-identity.md',
    'models/private/scribe-learnings.md',
    'models/private/security_findings.md',
    'models/private/security_round2.md',
    'models/private/stream/agent_mp4l6s5lf8u',
    'models/private/stream/agent_mp4l75liydm',
    'models/private/stream/agent_test',
    'models/private/stream/t',
    'models/private/stream/test',
    'models/private/stream/test-stream',
    'models/private/stream/test2',
    'models/private/test-island.md',
    'models/private/test-new.md',
    'models/private/test-save.md',
    'models/private/testkey/test content',
    'models/private/todos/.gitkeep',
];

/**
 * The classes this gate covers. Only `brain` appears in history today; the
 * other three are the same kind of path (content that never belongs in a
 * public clone) and are gated before they do. A docs fixture such as
 * `docs/security/x.md` is not private, so the match is anchored at the root.
 */
const CLASSES = [
    { id: 'brain', re: /^models\/private(\/|$)/ },
    { id: 'secrets', re: /^secrets(\/|$)/ },
    { id: 'state', re: /^state(\/|$)/ },
    { id: 'env', re: /(^|\/)\.env$/ },
];

function classify(p) {
    for (const c of CLASSES) {
        if (c.re.test(p)) return c.id;
    }
    return null;
}

/** Git's `--name-only` stream into a sorted, deduped path list. */
function parseNameOnly(text) {
    const seen = new Set();
    for (const line of String(text || '').split(/\r?\n/)) {
        const p = line.trim();
        if (!p) continue;
        seen.add(p);
    }
    return [...seen].sort();
}

function git(repo, argv) {
    return execFileSync('git', ['-C', repo, ...argv], {
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
}

function isRepo(repo) {
    try {
        return git(repo, ['rev-parse', '--is-inside-work-tree']).trim() === 'true';
    } catch (_e) {
        return false;
    }
}

/**
 * Grade a history path list against an allow-list.
 *
 * @param {object} opts
 * @param {string} [opts.repo]   checkout to read (default: this tree)
 * @param {string[]} [opts.allow] allow-list (default: BASELINE)
 * @param {string} [opts.from]   file of `git log --name-only` text to grade instead of git
 */
function scan(opts = {}) {
    const repo = path.resolve(opts.repo || ROOT);
    const allow = (opts.allow || BASELINE).slice().sort();
    const failures = [];

    let raw;
    let source;
    if (opts.from) {
        try {
            raw = fs.readFileSync(path.resolve(opts.from), 'utf8');
        } catch (e) {
            return { ok: false, failures: [`E_READ: ${e.message}`], stats: {}, added: [], stale: [] };
        }
        source = path.resolve(opts.from);
    } else {
        if (!isRepo(repo)) {
            return { ok: false, failures: [`E_NOT_A_REPO: ${repo} is not a git work tree`], stats: {}, added: [], stale: [] };
        }
        raw = git(repo, ['log', '--all', '--pretty=format:', '--name-only']);
        source = `${repo} (git log --all)`;
    }

    const all = parseNameOnly(raw);
    const priv = all.filter((p) => classify(p) !== null);

    const allowSet = new Set(allow);
    const privSet = new Set(priv);
    const added = priv.filter((p) => !allowSet.has(p));
    const stale = allow.filter((p) => !privSet.has(p));

    const byClass = {};
    for (const p of priv) {
        const c = classify(p);
        byClass[c] = (byClass[c] || 0) + 1;
    }

    if (added.length) {
        failures.push(
            `E_HISTORY_GROWTH: ${added.length} private path(s) in history are not in the baseline ` +
            `(${added.slice(0, 5).join(', ')}${added.length > 5 ? ', ...' : ''}). ` +
            'Remove the path from the commit that added it before it is pushed, or rotate and rewrite. ' +
            'Do NOT add it to BASELINE to make this pass.'
        );
    }
    if (stale.length) {
        failures.push(
            `E_BASELINE_STALE: ${stale.length} baseline path(s) are no longer in history ` +
            `(${stale.slice(0, 5).join(', ')}${stale.length > 5 ? ', ...' : ''}). ` +
            'Either the history was rewritten (good: shrink BASELINE to the measurement) ' +
            'or the source is incomplete (bad: check the refs you scanned).'
        );
    }
    if (!allow.length) {
        failures.push('E_EMPTY_BASELINE: an empty allow-list grades nothing. Pass the measured list.');
    }

    return {
        ok: failures.length === 0,
        failures,
        source,
        added,
        stale,
        stats: {
            sourcePaths: all.length,
            privatePaths: priv.length,
            baselinePaths: allow.length,
            byClass,
            classesGated: CLASSES.map((c) => c.id),
        },
    };
}

function printReport(r) {
    if (r.failures.some((f) => f.startsWith('E_NOT_A_REPO') || f.startsWith('E_READ'))) {
        for (const f of r.failures) console.error(f);
        return 2;
    }
    console.log('history private-path ratchet (vant#543)');
    console.log(`  source:   ${r.source}`);
    console.log(`  scanned:  ${r.stats.sourcePaths} path(s) in history, ${r.stats.privatePaths} private`);
    console.log(`  baseline: ${r.stats.baselinePaths} path(s), classes gated: ${r.stats.classesGated.join(', ')}`);
    const classes = Object.entries(r.stats.byClass || {}).map(([k, v]) => `${k} ${v}`).join(', ');
    if (classes) console.log(`  by class: ${classes}`);
    if (r.added.length) {
        console.log('\n  NEW private paths in history (a clone can fetch these):');
        for (const p of r.added) console.log(`    + ${p}`);
    }
    if (r.stale.length) {
        console.log('\n  baseline paths no longer in history (the list needs a measurement):');
        for (const p of r.stale) console.log(`    - ${p}`);
    }
    if (r.ok) {
        console.log('\n  no growth, no rot: history carries exactly the known 49 private paths.');
        return 0;
    }
    console.log('');
    for (const f of r.failures) console.log(`  ${f}`);
    return 1;
}

function main(argv) {
    const args = argv.slice(2);
    const opts = {};
    let json = false;
    for (let i = 0; i < args.length; i += 1) {
        const a = args[i];
        if (a === '--check') continue;                    // the only mode; kept for CI spelling
        else if (a === '--json') json = true;
        else if (a === '--repo') opts.repo = args[++i];
        else if (a === '--from') opts.from = args[++i];
        else if (a === '--allow') {
            const file = args[++i];
            try {
                const parsed = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
                if (!Array.isArray(parsed)) throw new Error('not a JSON array');
                opts.allow = parsed;
            } catch (e) {
                console.error(`E_ALLOW: ${e.message}`);
                return 2;
            }
        } else if (a === '--help' || a === '-h') {
            console.log('usage: node scripts/history-paths.js [--check] [--json] [--repo <dir>] [--allow <file.json>] [--from <file>]');
            return 0;
        } else {
            console.error(`E_USAGE: unknown argument ${a}`);
            return 2;
        }
    }

    const result = scan(opts);
    if (json) {
        console.log(JSON.stringify(result, null, 2));
        return result.ok ? 0 : 1;
    }
    return printReport(result);
}

if (require.main === module) {
    process.exitCode = main(process.argv);
}

module.exports = { BASELINE, CLASSES, classify, parseNameOnly, scan };
