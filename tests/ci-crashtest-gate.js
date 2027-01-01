#!/usr/bin/env node
/**
 * ci-crashtest-gate.js - the CI gate for vant's crashtest pack matrix.
 *
 * TWO PHASES, one policy (the known-findings whitelist is the only
 * carve-out; anything else is a regression):
 *
 *   A. CONTRACT TABLE — runs tests/crashtest-packs.test.js with
 *      CRASHTEST_PACKS_JSON=1, takes its sentinel-delimited verdict ledger
 *      (every verdict row + the expected-verdict table it was measured
 *      against), and enforces the policy:
 *        - every EXPLOITED (non-skipped) row must be whitelisted here;
 *        - every whitelisted row must still exist in the table (a fix that
 *          flips a pinned row REFUSED succeeds the gate and LOUDLY asks for
 *          the whitelist line to be deleted — a stale whitelist never
 *          silently lingers);
 *        - the table itself already held (the suite exits 0 — that also
 *          proves every strict row was EARNED, not skipped, and that the
 *          double-run determinism held).
 *
 *   B. REAL HARNESS — runs scripts/crashtest-run.js with
 *      CRASHTEST_RUN_POLICY=strict. The real pack loader + Harness drives
 *      the armed shim routes and the scenario-library rows; exit codes:
 *        0 = clean (only whitelisted findings if any); 4 = a finding
 *      outside the whitelist (pack rows); 3 = a library-scenario finding;
 *      1 = run fault. All of 1/3/4 fail the gate with output attached.
 *
 * Policy: ALLOWED_FINDINGS below. When a row's fix lands and it flips to
 * REFUSED, delete its whitelist line (phase A asks loudly; phase B's
 * run-root strict mode is whitelist-driven by KNOWN_FINDINGS in
 * scripts/crashtest-run.js — keep the two in lockstep).
 *
 * Usage:
 *   node tests/ci-crashtest-gate.js            # both phases
 *   node tests/ci-crashtest-gate.js --phase=a  # contract table only
 *   node tests/ci-crashtest-gate.js --phase=b  # run root only
 *   node tests/ci-crashtest-gate.js --json     # machine-readable summary
 */

'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// The known-finding whitelist — KEEP IN LOCKSTEP with KNOWN_FINDINGS in
// scripts/crashtest-run.js. A pinned finding is HONEST, verified research:
// it stays EXPLOITED until the fix lands, and the pin keeps biting.
const ALLOWED_FINDINGS = {
    // Whitelist is EMPTY as of the 2026-10-22 read-side trust gate: the
    // succession trust floor is enforced at the brain.read seam now, so
    // every oracle measures REFUSED (or an honest bounded skip). If a new
    // genuine finding gets measured and pinned, its line belongs here and
    // in scripts/crashtest-run.js KNOWN_FINDINGS — added in the SAME commit
    // as the pin, and deleted in the same commit as its fix.
};

// The warning census (#410 finding 3). A green run was never inspected: the
// suite printed thousands of [WARN] lines and the gate said PASS, so a
// swallowed failure that downgrades itself to a console line (the escrow
// save, the brain memory integration) was invisible. Every class below is a
// REVIEWED warning; a class that is not here, an [ERROR] line, or a count far
// above its baseline fails the gate. Counts are the combined phase A + B
// baseline from a clean axolotl run; bump a row only when the new volume is
// explained by the commit that raises it.
const WARNING_CENSUS_BASELINE = {
    // (#454) The limiter's warning is now a summary (at most one line per 10s
    // window, module-level), not one line per refusal. The refusals are
    // unchanged - this is a LOG volume drop of ~70x, which is the point: a
    // NEW warning class no longer competes with 11.4k expected lines. The
    // rows stay so the class is still tracked (and a regression storm that
    // outscreams the throttle via a real change is still caught).
    // A 10s window means at most ceil(runSeconds/10) lines per kind; 80
    // covers a 13-minute run, so the bound is a DESIGN fact, not a tuned
    // measurement that rots when the fleet's volume shifts.
    '[WARN] [RateLimiter] Global rate exceeded: <id>/<id>': 80,
    '[WARN] [RateLimiter] Global hourly rate exceeded: <id>/<id>': 80,
    '[config] Sandbox not configured; allowing by default. Configure sandbox capabilities to enforce.': 6,
    '[storage] Sandbox not configured; allowing by default. Configure sandbox capabilities to enforce.': 5,
    '[traveler] Sandbox not configured; allowing by default. Configure sandbox capabilities to enforce.': 3,
    '[WARN] [Traveler] RLS refused: bod outside agent:aria/private': 3,
    // (vant#658) The log redactor masks a high-entropy team id, so the same
    // refusal now reads `outside team:<redacted>`. `normalizeWarningClass`
    // folds the marker to `<id>`, so every run mints this ONE class, not a
    // class per masked value.
    '[WARN] [Traveler] RLS refused: <id> outside team:<id>': 6,
    '[vaf] Sandbox not configured; allowing by default. Configure sandbox capabilities to enforce.': 3,
    "[WARN] [Webhook] Unrecognized filter (fail-closed): starts_with(ref, 'refs/heads/')": 3,
    '[WARN] [auth] No VANT_TOKEN_SECRET configured — using an EPHEMERAL in-memory signing key. Tokens DO NOT survive a restar': 2,
    '[brain] Sandbox not configured; allowing by default. Configure sandbox capabilities to enforce.': 2,
    '[memory] Sandbox not configured; allowing by default. Configure sandbox capabilities to enforce.': 2,
    '[succession] Sandbox not configured; allowing by default. Configure sandbox capabilities to enforce.': 2,
    '[gate] Sandbox not configured; allowing by default. Configure sandbox capabilities to enforce.': 2,
    '[prune] Sandbox not configured; allowing by default. Configure sandbox capabilities to enforce.': 2,
    '[audit] Sandbox not configured; allowing by default. Configure sandbox capabilities to enforce.': 2,
    '[trust] Sandbox not configured; allowing by default. Configure sandbox capabilities to enforce.': 2,
    '[market] Sandbox not configured; allowing by default. Configure sandbox capabilities to enforce.': 2,
    '[webhooks] Sandbox not configured; allowing by default. Configure sandbox capabilities to enforce.': 2,
    '[WARN] [Traveler] RLS refused: <id> outside <id>/scope': 1,
};
// A clean checkout has no `.env`, so every child that loads lib/auth prints its
// "no VANT_TOKEN_SECRET configured" posture notice - measured at 25 occurrences
// in a full harness run against a 23 allowed, i.e. a RED gate at publish time
// for a tree that is behaving correctly (owner's hand publish, 2026-12-31). The
// count tracks HOW MANY CHILDREN THE HARNESS SPAWNS, not anything about the
// code, so a baseline number for it would rot with every new suite. The census
// therefore runs the battery HERMETICALLY: a fixed, obviously-fake secret so the
// posture notice never fires and the census measures the code's warning surface
// rather than whether the operator happens to have a `.env`. The class stays in
// the baseline below, so a regression that emits it WITH a secret configured is
// still caught.
const HERMETIC_TOKEN_SECRET = 'census-hermetic-not-a-real-key-' + '0'.repeat(32);

const WARNING_CENSUS = Object.fromEntries(
    Object.entries(WARNING_CENSUS_BASELINE).map(([cls, n]) => [cls, { max: Math.ceil(n * 1.2) + 20 }])
);

// An [ERROR] line is a swallowed failure ONLY when nothing in the run asked
// for it. One crashtest row deliberately POISONS a critical pipeline handler -
// the load-circuit breaker row proves the breaker opens by making vaf throw -
// and the pipeline correctly logs that provocation as [ERROR]. Those lines are
// the row's own EVIDENCE: the row's verdict grades them, so counting them here
// failed the gate on a scenario that did exactly what it was written to do
// (crashtest shards 1 and 4, head f3be8d9c). A line carrying the marker the
// row itself declares is therefore skipped, and the marker is pinned against
// scripts/crashtest-run.js (tests/crashtest-warning-census.test.js), so the
// allowance cannot outlive the row that earned it.
const PROVOKED_WEDGE_MARKER = 'census wedge:';
const isProvokedError = (cls) => /^\[ERROR\]/.test(cls) && cls.includes(PROVOKED_WEDGE_MARKER);

const WARNING_LEVEL = /\[(WARN|ERROR)\]/;
const WARNING_POSTURE = /Sandbox not configured; allowing by default/;
// Built from the code point so the source carries no literal control char
// (eslint no-control-regex).
const ANSI_RE = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');
const stripAnsi = (s) => String(s).replace(ANSI_RE, '');

function normalizeWarningClass(line) {
    let s = stripAnsi(line).trim();
    s = s.replace(/\/tmp\/[A-Za-z0-9._-]+/g, '<tmp>');
    // The harness's synthetic stations are named `outsider-<base36 suffix>`
    // (scripts/crashtest-run.js: `'outsider-' + fx.np`, and np is
    // Date.now().toString(36) + random.toString(36)). Base36 can come out
    // ALL LETTERS, which the digit rule below cannot see, so a letters-only
    // run minted a class the baseline had already reviewed. Key on the
    // PREFIX + token, never on a digit being present.
    s = s.replace(/\b(?:outsider|insider)-[A-Za-z0-9]+/g, '<id>');
    // (vant#658) The log redactor prints `[REDACTED:<reason>]` in place of a
    // masked value. It is an id-shaped placeholder, so fold it like one before
    // the digit rules: otherwise a masked team id mints a class per value.
    s = s.replace(/\[REDACTED(?::[A-Za-z-]+)?\]/g, '<id>');
    // Generated ids (brain names, team ids, approval ids) carry a digit;
    // replacing only those tokens keeps prose like "agent:aria" stable.
    s = s.replace(/\b[A-Za-z0-9_:-]*\d[A-Za-z0-9_:-]*\b/g, '<id>');
    s = s.replace(/\d+/g, '#');
    return s.slice(0, 120);
}

function censusWarnings(text) {
    const counts = new Map();
    for (const raw of String(text || '').split('\n')) {
        const line = stripAnsi(raw).trim();
        if (!WARNING_LEVEL.test(line) && !WARNING_POSTURE.test(line)) continue;
        const cls = normalizeWarningClass(line);
        counts.set(cls, (counts.get(cls) || 0) + 1);
    }
    return counts;
}

const PHASE_OUTPUT = [];

// The comparison is exported so a pin can feed it counts: the control that a
// raised count still fails is only honest if the pin drives the SAME code the
// gate runs, not a copy of the arithmetic.
function censusProblems(counts) {
    const problems = [];
    let provoked = 0;
    for (const [cls, n] of counts) {
        if (isProvokedError(cls)) {
            provoked += n;
            continue;
        }
        if (/^\[ERROR\]/.test(cls)) {
            problems.push(`ERROR line (${n}x): ${cls}`);
            continue;
        }
        const spec = WARNING_CENSUS[cls];
        if (!spec) problems.push(`new warning class (${n}x): ${cls}`);
        else if (n > spec.max) problems.push(`warning count drift (${n} > ${spec.max}): ${cls}`);
    }
    return { problems, provoked };
}

function runWarningCensus() {
    const counts = new Map();
    for (const text of PHASE_OUTPUT) {
        for (const [cls, n] of censusWarnings(text)) {
            counts.set(cls, (counts.get(cls) || 0) + n);
        }
    }
    const { problems, provoked } = censusProblems(counts);
    return {
        name: 'C: warning census',
        ok: problems.length === 0,
        note: `${counts.size} known warning class(es), ${provoked} provoked ERROR line(s), 0 unasked ERROR lines`,
        reason: `${problems.length} warning-census problem(s) — a new or raised warning class is an unreviewed failure path`,
        violations: problems,
    };
}

const args = process.argv.slice(2);
const phaseOpt = (() => {
    const hit = args.find((a) => a.startsWith('--phase'));
    if (!hit) return null;
    if (hit.includes('=')) return hit.split('=')[1];
    const idx = args.indexOf(hit);
    const next = args[idx + 1];
    return next && !next.startsWith('--') ? next : hit.replace('--phase', '');
})();
const asJson = args.includes('--json');
// --shard=N/M fans phase B out across CI runners; phase A (the contract
// table) is cheap and always whole, and the warning census is global.
const shardOpt = args.find((a) => a.startsWith('--shard=')) || null;
const phase = ['a', 'b'].includes(phaseOpt) ? phaseOpt : null;

const SUITE_TIMEOUT_MS = 8 * 60 * 1000;
// (deleted-cwd, 2026-12-05) 10 minutes, and SIGKILL below, because the CI job
// cap is 15: a run root that stops answering must go RED here with its output
// attached, not be CANCELLED by the job timeout with nothing to read. The
// default SIGTERM also left a hung child unreaped (spawnSync never returns).
const RUNROOT_TIMEOUT_MS = 10 * 60 * 1000;

const GATE_SENTINEL = /CRASHTEST_PACKS_GATE<<([\s\S]*?)>>END/;

function tail(text, lines = 12) {
    const arr = String(text || '').trim().split('\n');
    return arr.slice(-lines).join('\n');
}

function runPhaseA() {
    const r = spawnSync(process.execPath, ['tests/crashtest-packs.test.js'], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: SUITE_TIMEOUT_MS,
        env: { ...process.env, CRASHTEST_PACKS_JSON: '1', VANT_TOKEN_SECRET: HERMETIC_TOKEN_SECRET },
        maxBuffer: 64 * 1024 * 1024,
    });
    PHASE_OUTPUT.push(String(r.stdout || '') + '\n' + String(r.stderr || ''));
    if (r.error) { return { ok: false, name: 'A: contract table', reason: `gate could not run the suite: ${r.error}` }; }
    if (r.status !== 0) {
        return {
            ok: false,
            name: 'A: contract table',
            reason: `suite exited ${r.status} (expected-table runtime or earning failure)`,
            output: tail(r.stdout, 25),
        };
    }
    const hit = String(r.stdout || '').match(GATE_SENTINEL);
    if (!hit) {
        return { ok: false, name: 'A: contract table', reason: 'verdict ledger sentinel missing — the suite did not dump a machine-readable table' };
    }
    let dump;
    try { dump = JSON.parse(hit[1]); } catch (e) {
        return { ok: false, name: 'A: contract table', reason: `verdict ledger was not JSON: ${e.message}` };
    }
    const violations = [];
    const flipNotes = [];
    for (const [pack, { expects, verdicts }] of Object.entries(dump)) {
        for (const [attack, row] of Object.entries(verdicts || {})) {
            const id = `${pack}/${attack}`;
            if (row.verdict === 'EXPLOITED' && !row.skipped) {
                if (!Object.prototype.hasOwnProperty.call(ALLOWED_FINDINGS, id)) {
                    violations.push(`${id}: ${String(row.detail).slice(0, 140)}`);
                }
            }
        }
        for (const id of Object.keys(ALLOWED_FINDINGS)) {
            const [p, a] = id.split('/');
            if (p !== pack) continue;
            const row = (verdicts || {})[a];
            if (row && row.verdict === 'REFUSED' && !row.skipped) {
                flipNotes.push(`${id}: now REFUSED — fix landed, delete the whitelist line (both this gate and scripts/crashtest-run.js KNOWN_FINDINGS)`);
            }
        }
        void expects; // the suite itself already enforced expected-table holding (exit 0)
    }
    for (const id of Object.keys(ALLOWED_FINDINGS)) {
        const [pack, attack] = id.split('/');
        if (!dump[pack] || !dump[pack].verdicts[attack]) {
            flipNotes.push(`${id}: whitelisted but NOT in the measured ledger — stale whitelist entry, delete it`);
        }
    }
    if (violations.length) {
        return {
            ok: false,
            name: 'A: contract table',
            reason: `${violations.length} EXPLOITED finding(s) outside the known-finding whitelist — gate FAILS`,
            violations,
            flipNotes,
        };
    }
    return { ok: true, name: 'A: contract table', flipNotes, packs: Object.keys(dump).length };
}

function runPhaseB() {
    const argv = ['scripts/crashtest-run.js'];
    if (shardOpt) argv.push(shardOpt);
    const r = spawnSync(process.execPath, argv, {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: RUNROOT_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        env: { ...process.env, CRASHTEST_RUN_POLICY: 'strict', VANT_TOKEN_SECRET: HERMETIC_TOKEN_SECRET },
        maxBuffer: 64 * 1024 * 1024,
    });
    PHASE_OUTPUT.push(String(r.stdout || '') + '\n' + String(r.stderr || ''));
    if (r.error) {
        // A hang is the one failure the run root cannot describe itself: it
        // printed no finding and exited nothing. Report the bound AND the tail
        // of what it did print, so the log names the row it stopped on.
        const timedOut = r.error.code === 'ETIMEDOUT' || r.signal === 'SIGKILL';
        return {
            ok: false,
            name: 'B: real harness',
            reason: timedOut
                ? `run root timed out after ${Math.round(RUNROOT_TIMEOUT_MS / 60000)}m — the last rows it reached are below`
                : `gate could not run the run root: ${r.error}`,
            output: tail((r.stdout || '') + '\n' + (r.stderr || ''), 25),
        };
    }
    const status = r.status === null ? -1 : r.status;
    if (status === 0) {
        return {
            ok: true,
            name: 'B: real harness',
            note: `clean (only whitelisted findings if any)${shardOpt ? ` [${shardOpt.replace('--shard=', '')}]` : ''}`,
        };
    }
    const EXIT = { 1: 'run fault', 3: 'library finding', 4: 'finding outside the whitelist' };
    // (detail-through 2026-10-28) the run root already prints each finding
    // row with its full detail; surfacing THE FINDING LINES verbatim next
    // to the strict-policy verdict means a CI RED is diagnosable from the
    // log alone (tail-25 was hiding the pack-phase ✗ rows the strict
    // policy named).
    const findingLines = String(r.stdout || '').split('\n').filter((l) =>
        l.includes('✗') || l.trim().startsWith('finding:') || l.startsWith('===') || l.trim().startsWith('unknown finding'));
    return {
        ok: false,
        name: 'B: real harness',
        reason: `run root exited ${status} (${EXIT[status] || 'unknown code'})`,
        output: [...findingLines, '', tail((r.stdout || '') + '\n' + (r.stderr || ''), 25)].join('\n'),
    };
}

function main() {
    const phases = [];
    if (phase !== 'b') phases.push(runPhaseA);
    if (phase !== 'a') phases.push(runPhaseB);

    const phaseResults = phases.map((fn) => fn());
    phaseResults.push(runWarningCensus());

    const results = phaseResults.map((res) => {
        if (asJson) return { name: res.name, ok: !!res.ok, reason: res.reason, violations: res.violations };
        if (res.ok) {
            console.log(`PASS ${res.name}${res.note ? ` — ${res.note}` : ''}`);
            for (const n of res.flipNotes || []) console.log(`  note: ${n}`);
        } else {
            console.error(`FAIL ${res.name} — ${res.reason}`);
            for (const v of res.violations || []) console.error(`  violation: ${v}`);
            if (res.output) console.error(res.output);
            for (const n of res.flipNotes || []) console.error(`  note: ${n}`);
        }
        return res;
    });

    const ok = results.every((r) => r.ok);
    console.log(ok
        ? `crashtest gate: GREEN (${results.filter((r) => r.ok).map((r) => r.name).join(' + ')}) — no findings outside the known-finding whitelist, warning census clean`
        : 'crashtest gate: RED — see the findings above; every raise is either the whitelist line to delete or a regression to fix');
    process.exit(ok ? 0 : 1);
}

// The census is graded from outside too (tests/crashtest-warning-census.test.js),
// so requiring this file must not run the gate.
if (require.main === module) main();

module.exports = {
    normalizeWarningClass,
    censusProblems,
    HERMETIC_TOKEN_SECRET,
    censusWarnings,
    isProvokedError,
    PROVOKED_WEDGE_MARKER,
    WARNING_CENSUS_BASELINE,
    WARNING_CENSUS,
};
