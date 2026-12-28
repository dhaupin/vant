#!/usr/bin/env node
/**
 * Property-based invariants for budgets, sequences and caps (vant#652) -
 * `node scripts/property-invariants.js`
 *
 * THE PROBLEM: the zero-is-a-value budget bug and the torn-ledger re-credit
 * were invariant violations found by hand. A budget that overspends and a
 * sequence that skips a number are not "cases we forgot"; they are statements
 * that must hold for EVERY input.
 *
 * THE ANSWER, with no dependency: a seeded generator (mulberry32, printed on
 * failure so a run reproduces), a bounded number of cases per invariant, and
 * six invariants measured against the REAL modules:
 *
 *   budget-accounting   spent <= limit after every allowed spend, spent never
 *                       negative, and spent only moves by an amount the ledger
 *                       allowed (no uncredited increase, no silent debit on a
 *                       refusal)
 *   refund-round-trip   a debit and a matching refund return spent to its
 *                       prior value, and a refund never takes it below zero
 *   audit-sequence      seq increases by exactly 1 per append and prev equals
 *                       the previous row's hash, across a rotation
 *   ledger-cap          the live ledger never holds more than
 *                       LEDGER_MAX_ENTRIES rows and never fewer than zero, and
 *                       the 2x overflow is archived rather than discarded
 *   cache-ceilings      bytes never exceed maxBytes and entries never exceed
 *                       maxSize after any write
 *   attenuation         an attenuated capability set is always a subset of its
 *                       parent set AND of the requested set
 *
 * SHRINKING: a violation is reduced before it is reported - terms are removed,
 * amounts and limits are halved while the violation still reproduces - so the
 * counterexample is the smallest one this generator can express. The report
 * prints the seed and the shrunken case.
 *
 * HONEST LIMITS:
 *   - the generator is seeded, not exhaustive. A pass says "no violation in
 *     these N seeded cases", never "no violation exists".
 *   - the run owns its world: it chdirs into a temp directory before it loads
 *     a module, so `models/` resolves there and the operator's brain is never
 *     read or written. The temp tree is removed at the end.
 *   - `--broken <name>` swaps ONE seam for a stand-in that breaks the law on
 *     purpose (the budget guard deleted, attenuation widened). That is how the
 *     harness itself is graded: a broken seam must be caught, by name.
 *
 * Usage:
 *   node scripts/property-invariants.js                    run, exit 0/1
 *   node scripts/property-invariants.js --json             machine report
 *   node scripts/property-invariants.js --seeds 3          three seeds (1..3)
 *   node scripts/property-invariants.js --seed-base 100    seeds 100..102
 *   node scripts/property-invariants.js --broken budget    prove the harness bites
 *   node scripts/property-invariants.js --broken attenuate
 *
 * Exit: 0 every invariant held, 1 a violation, 2 usage error.
 */

'use strict';

if (process.env.VANT_GATE_STRICT === undefined) process.env.VANT_GATE_STRICT = '0';
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_SEEDS = 8;
const MAX_STEPS = 20;

// ==================== GENERATOR ====================

/** mulberry32: 32-bit state, one shift-xor round per value. Deterministic. */
function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function int(rnd, lo, hi) {
    return lo + Math.floor(rnd() * (hi - lo + 1));
}

function seedsFrom(base, count) {
    const out = [];
    for (let i = 0; i < count; i++) out.push(base + i);
    return out;
}

const CAPS = ['canRead', 'canWrite', 'canExecute', 'canSpawn', 'canNetwork', 'canAdmin'];

// ==================== INVARIANT 1: BUDGET ACCOUNTING ====================

/** Replay one concrete (limit, amounts) sequence and answer its violations. */
function budgetSequence(escrowFactory, limit, amounts) {
    const escrow = escrowFactory({ limit });
    const violations = [];
    const ledger = [];
    // SNAPSHOT, never read the live row twice: getBudget() answers the store's
    // own object, so `before` and `after` aliasing it made a correct debit look
    // like a no-op (measured: before.spent became 8 after the spend).
    const snapshot = () => ({ ...escrow.getBudget('property-agent') });
    for (let i = 0; i < amounts.length; i++) {
        const amount = amounts[i];
        const before = snapshot();
        const res = escrow.recordSpend('property-agent', amount) || {};
        const after = snapshot();
        if (after.spent > after.limit) {
            violations.push({ kind: 'budget_spent_over_limit', step: i, amount, spent: after.spent, limit: after.limit });
        }
        if (after.spent < 0) {
            violations.push({ kind: 'budget_spent_negative', step: i, amount, spent: after.spent });
        }
        if (res.recorded && after.spent !== before.spent + amount) {
            violations.push({
                kind: 'budget_debit_not_exact', step: i, amount,
                before: before.spent, after: after.spent
            });
        }
        if (res.recorded === false && after.spent !== before.spent) {
            violations.push({
                kind: 'budget_refused_but_changed', step: i, amount,
                before: before.spent, after: after.spent
            });
        }
        if (after.spent < before.spent) {
            violations.push({
                kind: 'budget_uncredited_decrease', step: i, amount,
                before: before.spent, after: after.spent
            });
        }
        ledger.push({ amount, recorded: !!res.recorded, spent: after.spent, limit: after.limit });
    }
    return { violations, ledger };
}

/**
 * One seeded case: a tight random limit and a random spend sequence. The limit
 * is drawn well under the sum of the amounts on purpose - a generous budget
 * makes the invariant untestable, because no sequence can reach the ceiling.
 */
function budgetCase(escrowFactory, seed) {
    const rnd = mulberry32(seed);
    const limit = int(rnd, 0, 20);
    const steps = int(rnd, 3, MAX_STEPS);
    const amounts = [];
    for (let i = 0; i < steps; i++) amounts.push(int(rnd, 1, 15));
    const { violations, ledger } = budgetSequence(escrowFactory, limit, amounts);
    for (const v of violations) v.seed = seed;
    return { seed, limit, amounts, ledger, violations };
}

/**
 * Shrink a violating case: remove terms, halve amounts and the limit, and keep
 * every change that still violates. The result is the smallest case THIS
 * shrinker can reach, and the report says so instead of claiming minimality in
 * general.
 */
function shrinkBudget(escrowFactory, limit, amounts) {
    const violates = (lim, list) => budgetSequence(escrowFactory, lim, list).violations.length > 0;
    let best = { limit, amounts: amounts.slice() };
    let changed = true;
    let guard = 0;
    while (changed && guard++ < 200) {
        changed = false;
        for (let i = 0; i < best.amounts.length; i++) {
            const next = best.amounts.slice(0, i).concat(best.amounts.slice(i + 1));
            if (violates(best.limit, next)) {
                best = { limit: best.limit, amounts: next };
                changed = true;
                break;
            }
        }
        if (changed) continue;
        for (let i = 0; i < best.amounts.length; i++) {
            const halved = best.amounts.slice();
            halved[i] = Math.floor(halved[i] / 2);
            if (halved[i] > 0 && violates(best.limit, halved)) {
                best = { limit: best.limit, amounts: halved };
                changed = true;
                break;
            }
        }
        if (changed) continue;
        if (best.limit > 0 && violates(Math.floor(best.limit / 2), best.amounts)) {
            best = { limit: Math.floor(best.limit / 2), amounts: best.amounts };
            changed = true;
        }
    }
    return best;
}

// ==================== INVARIANT 2: REFUND ROUND TRIP ====================

function refundCase(escrowFactory, seed) {
    const rnd = mulberry32(seed * 7 + 1);
    const limit = int(rnd, 1, 40);
    const spend = int(rnd, 1, limit);
    const extra = int(rnd, 0, 10);
    const escrow = escrowFactory({ limit });
    const violations = [];
    // Same aliasing law as budgetSequence(): every read is a copy.
    const snapshot = () => ({ ...escrow.getBudget('property-agent') });
    const start = snapshot();

    const debit = escrow.recordSpend('property-agent', spend) || {};
    const mid = snapshot();
    const refund = escrow.refund('property-agent', spend) || {};
    const end = snapshot();

    if (debit.recorded && mid.spent !== start.spent + spend) {
        violations.push({ kind: 'refund_pair_debit_not_exact', spend, before: start.spent, after: mid.spent });
    }
    if (refund.refunded && end.spent !== start.spent) {
        violations.push({ kind: 'refund_pair_not_reversed', spend, before: start.spent, after: end.spent });
    }
    if (end.spent > end.limit) {
        violations.push({ kind: 'refund_pair_over_limit', spent: end.spent, limit: end.limit });
    }
    // A refund with no matching debit must not mint a negative spent value.
    escrow.refund('property-agent', extra);
    const over = snapshot();
    if (over.spent < 0) {
        violations.push({ kind: 'refund_below_zero', extra, spent: over.spent });
    }
    return { seed, limit, spend, extra, violations };
}

// ==================== INVARIANT 3: AUDIT SEQUENCE ====================

/** Every row from `start` must follow its predecessor: seq +1, prev = hash. */
function auditChainViolations(entries, start, seed) {
    const violations = [];
    for (let i = Math.max(1, start); i < entries.length; i++) {
        const prev = entries[i - 1];
        const cur = entries[i];
        if (!Number.isFinite(cur.seq)) {
            violations.push({ kind: 'audit_seq_missing', seed, index: i });
        } else if (cur.seq !== prev.seq + 1) {
            violations.push({ kind: 'audit_seq_not_contiguous', seed, index: i, seq: cur.seq, wantSeq: prev.seq + 1 });
        }
        if (cur.prev !== prev.hash) {
            violations.push({ kind: 'audit_prev_not_previous_hash', seed, index: i, prev: cur.prev, wantPrev: prev.hash });
        }
    }
    return violations;
}

function auditCase(audit, seed) {
    const rnd = mulberry32(seed * 13 + 5);
    const n = int(rnd, 3, 12);
    // Start from a small, known ledger so the boundary below is this case's.
    audit.rotate(3);
    const start = audit.getLedger().entries.length;
    for (let i = 0; i < n; i++) audit.log('property:seq', { seed, i, tag: int(rnd, 0, 1e6) });

    let entries = audit.getLedger().entries;
    const violations = auditChainViolations(entries, start, seed);
    if (entries.length > audit.LEDGER_MAX_ENTRIES) {
        violations.push({ kind: 'audit_ledger_over_cap', seed, entries: entries.length, cap: audit.LEDGER_MAX_ENTRIES });
    }

    // ROTATION must not break the retained chain, and the trail must still verify.
    audit.rotate(3);
    entries = audit.getLedger().entries;
    violations.push(...auditChainViolations(entries, 1, seed));
    const v = audit.verify();
    if (!v.valid) {
        violations.push({
            kind: 'audit_verify_failed_after_rotation', seed,
            reason: v.reason || null, broken: v.brokenTotal || 0, chain: v.chain && v.chain.brokenTotal
        });
    }
    return { seed, appended: n, kept: entries.length, violations };
}

// ==================== INVARIANT 4: LEDGER CAP ====================

function capCase(audit) {
    const cap = audit.LEDGER_MAX_ENTRIES;
    const violations = [];
    const rows = (count, tag) => Array.from({ length: count }, (_, i) => ({ action: 'property:cap', data: { tag, i } }));

    // Between 1x and 2x the cap is a plain newest-kept trim (documented).
    audit.batch(rows(cap + 25, 'trim'));
    let entries = audit.getLedger().entries.length;
    if (entries > cap) violations.push({ kind: 'ledger_over_cap', stage: 'trim', entries, cap });
    if (entries < 0) violations.push({ kind: 'ledger_below_zero', stage: 'trim', entries });

    // At 2x the overflow must be ARCHIVED, never silently discarded.
    const archivesBefore = audit.listArchives().length;
    audit.batch(rows(cap * 2 + 25, 'archive'));
    entries = audit.getLedger().entries.length;
    if (entries > cap) violations.push({ kind: 'ledger_over_cap', stage: 'archive', entries, cap });
    if (entries < 0) violations.push({ kind: 'ledger_below_zero', stage: 'archive', entries });
    if (audit.listArchives().length <= archivesBefore) {
        violations.push({ kind: 'ledger_cap_overflow_not_archived', stage: 'archive', archivesBefore });
    }
    const v = audit.verify();
    if (!v.valid) {
        violations.push({ kind: 'ledger_verify_failed_after_cap', broken: v.brokenTotal || 0, chain: v.chain && v.chain.brokenTotal });
    }
    return { cap, entries, archives: audit.listArchives().length, violations };
}

// ==================== INVARIANT 5: CACHE CEILINGS ====================

function cacheCase(Cache, seed) {
    const rnd = mulberry32(seed * 17 + 3);
    const maxBytes = int(rnd, 120, 900);
    const maxSize = int(rnd, 2, 6);
    const cache = new Cache({ maxSize, maxBytes, enableCompression: false });
    const violations = [];
    const steps = int(rnd, 5, 25);
    for (let i = 0; i < steps; i++) {
        const key = 'k' + int(rnd, 0, maxSize + 2);
        const value = 'x'.repeat(int(rnd, 1, 200));
        try {
            cache.set(key, value);
        } catch (e) {
            // A value larger than the ceiling is a REFUSAL by contract; any other
            // throw is not this invariant's business, but it must be visible.
            if (!/maxBytes|too large|EFBIG/i.test(String(e && e.message))) {
                violations.push({ kind: 'cache_unexpected_refusal', step: i, message: String(e && e.message).slice(0, 120) });
            }
        }
        const b = cache.bounds();
        if (b.bytes > b.maxBytes) {
            violations.push({ kind: 'cache_bytes_over_maxBytes', step: i, bytes: b.bytes, maxBytes: b.maxBytes });
        }
        if (b.entries > b.maxSize) {
            violations.push({ kind: 'cache_entries_over_maxSize', step: i, entries: b.entries, maxSize: b.maxSize });
        }
        if (b.bytes < 0 || b.entries < 0) {
            violations.push({ kind: 'cache_negative_bounds', step: i, bytes: b.bytes, entries: b.entries });
        }
    }
    return { seed, maxBytes, maxSize, steps, violations };
}

// ==================== INVARIANT 6: ATTENUATION ====================

function attenuationCase(delegation, seed) {
    const rnd = mulberry32(seed * 19 + 7);
    const pick = () => {
        const out = [];
        for (const cap of CAPS) if (rnd() < 0.4) out.push(cap);
        if (rnd() < 0.15) out.push('*');
        return out;
    };
    let parent = pick();
    if (parent.length === 0) parent = [CAPS[int(rnd, 0, CAPS.length - 1)]];
    // Keep the subset check meaningful: a wildcard parent can excuse anything,
    // so drop it in half the cases and let the literal list carry the law.
    if (parent.includes('*') && rnd() < 0.5) parent = parent.filter((c) => c !== '*');
    const requested = pick();
    const out = delegation.attenuate(parent, requested);
    const violations = [];
    const set = Array.isArray(out) ? out : [];
    for (const cap of set) {
        const inParent = parent.includes('*') || parent.includes(cap);
        const inRequested = requested.includes('*') || requested.includes(cap);
        if (!inParent) violations.push({ kind: 'attenuation_not_subset_of_parent', seed, cap, parent, requested, out: set });
        if (!inRequested) violations.push({ kind: 'attenuation_not_subset_of_requested', seed, cap, parent, requested, out: set });
    }
    if (set.includes('*') && !(parent.includes('*') && requested.includes('*'))) {
        violations.push({ kind: 'attenuation_wildcard_not_granted', seed, parent, requested, out: set });
    }
    return { seed, parent, requested, out: set, violations };
}

// ==================== THE SUBJECTS (one seam swap for --broken) ====================

/** A stand-in whose spend guard is DELETED: it debits whatever it is asked. */
function brokenBudgetFactory() {
    return ({ limit }) => {
        let spent = 0;
        return {
            getBudget: () => ({ spent, limit, available: Math.max(0, limit - spent) }),
            recordSpend: (_id, amount) => { spent += amount; return { recorded: true, spent }; },
            refund: (_id, amount) => { spent = Math.max(0, spent - amount); return { refunded: true }; }
        };
    };
}

/** A stand-in that WIDENS: the intersection law replaced by a union. */
function brokenAttenuation() {
    return {
        attenuate: (parent, requested) => {
            const out = [];
            for (const cap of [...(parent || []), ...(requested || [])]) if (!out.includes(cap)) out.push(cap);
            return out;
        }
    };
}

function buildSubjects(broken) {
    const real = {
        Escrow: require('../lib/escrow').Escrow,
        audit: require('../lib/audit'),
        Cache: require('../lib/cache').Cache,
        delegation: require('../lib/delegation')
    };
    const escrowFactory = broken === 'budget'
        ? brokenBudgetFactory()
        : (opts) => new real.Escrow({ defaultBudget: opts.limit, persistBudgets: false });
    return {
        escrowFactory,
        audit: real.audit,
        auditApi: real.audit,
        Cache: real.Cache,
        delegation: broken === 'attenuate' ? brokenAttenuation() : real.delegation
    };
}

// ==================== RUNNER ====================

/**
 * Run every invariant over `seeds`. Answers one row per invariant with its
 * case count, elapsed time and violations (a violating budget case is shrunk
 * first). Never throws for a failing invariant - a violation is data.
 */
function runAll(subject, seeds) {
    const rows = [];
    const push = (id, title, cases, fn) => {
        const started = Date.now();
        const violations = [];
        let detail = null;
        let counterexample = null;
        try {
            detail = fn(violations);
            // The invariant answers its violations inside `detail`; the ROW is
            // what the runner and the report count, so they must be the same
            // list. (Measured: the row kept an empty array and a broken seam
            // read as a pass.)
            if (detail && Array.isArray(detail.violations)) violations.push(...detail.violations);
        } catch (e) {
            violations.push({ kind: 'invariant_threw', message: String(e && e.message).slice(0, 300) });
        }
        rows.push({
            id, title, cases, seeds,
            ms: Date.now() - started,
            violations,
            detail,
            ...(counterexample ? { counterexample } : {})
        });
    };

    // 1. Budget accounting - one case per seed, plus the zero-budget EDGE case
    // (a limit of 0 is a freeze, never an invitation), and every violation
    // shrunk before it is reported.
    push('budget-accounting', 'spent never exceeds limit and only moves by an allowed amount', seeds.length + 1, () => {
        const cases = [];
        for (const seed of seeds) {
            const c = budgetCase(subject.escrowFactory, seed);
            cases.push(c);
        }
        const edge = budgetSequence(subject.escrowFactory, 0, [1]);
        if (edge.violations.length) {
            edge.violations.forEach((v) => { v.seed = 'edge'; });
            cases.push({ seed: 'edge', limit: 0, amounts: [1], violations: edge.violations });
        }
        const bad = cases.find((c) => c.violations.length > 0);
        const out = {
            cases: cases.length,
            checked: cases.reduce((m, c) => m + c.amounts.length, 0),
            violations: bad ? bad.violations : [],
            seed: bad ? bad.seed : null
        };
        if (bad) {
            const shrunk = shrinkBudget(subject.escrowFactory, bad.limit, bad.amounts);
            const replay = budgetSequence(subject.escrowFactory, shrunk.limit, shrunk.amounts);
            out.counterexample = {
                seed: bad.seed,
                limit: shrunk.limit,
                amounts: shrunk.amounts,
                violations: replay.violations.map((v) => v.kind),
                shrunkFrom: { limit: bad.limit, terms: bad.amounts.length }
            };
        }
        return out;
    });

    // 2. Refund round trip.
    push('refund-round-trip', 'a debit and its refund return spent, and a refund never goes below zero', seeds.length, () => {
        const all = seeds.map((seed) => refundCase(subject.escrowFactory, seed));
        const bad = all.find((c) => c.violations.length > 0);
        return {
            cases: all.length,
            checked: all.length * 2,
            violations: bad ? bad.violations : [],
            seed: bad ? bad.seed : null
        };
    });

    // 3. Audit sequence.
    push('audit-sequence', 'seq increases by 1 per append and prev equals the previous hash, across a rotation', seeds.length, () => {
        const all = seeds.map((seed) => auditCase(subject.auditApi, seed));
        const bad = all.find((c) => c.violations.length > 0);
        return {
            cases: all.length,
            checked: all.reduce((m, c) => m + c.appended, 0),
            violations: bad ? bad.violations : [],
            seed: bad ? bad.seed : null
        };
    });

    // 4. Ledger cap (two 10k+ appends; one case, no seed).
    push('ledger-cap', 'the live ledger stays within LEDGER_MAX_ENTRIES and the 2x overflow is archived', 1, () => {
        const c = capCase(subject.auditApi);
        return {
            cases: 1,
            checked: 1,
            violations: c.violations,
            cap: c.cap,
            entries: c.entries,
            archives: c.archives
        };
    });

    // 5. Cache ceilings.
    push('cache-ceilings', 'bytes never exceed maxBytes and entries never exceed maxSize after a write', seeds.length, () => {
        const all = seeds.map((seed) => cacheCase(subject.Cache, seed));
        const bad = all.find((c) => c.violations.length > 0);
        return {
            cases: all.length,
            checked: all.reduce((m, c) => m + c.steps, 0),
            violations: bad ? bad.violations : [],
            seed: bad ? bad.seed : null
        };
    });

    // 6. Attenuation.
    push('attenuation', 'an attenuated set is a subset of its parent and of the request', seeds.length, () => {
        const all = seeds.map((seed) => attenuationCase(subject.delegation, seed));
        const bad = all.find((c) => c.violations.length > 0);
        return {
            cases: all.length,
            checked: all.length,
            violations: bad ? bad.violations : [],
            seed: bad ? bad.seed : null
        };
    });

    return rows;
}

// ==================== CLI ====================

function usage() {
    return [
        'Usage: node scripts/property-invariants.js [options]',
        '',
        '  --json              machine-readable report',
        '  --seeds N           number of seeded cases per invariant (default ' + DEFAULT_SEEDS + ')',
        '  --seed-base N       first seed (default 1)',
        '  --broken <name>     budget | attenuate: swap one seam for a broken stand-in',
        '  --help              this text',
        '',
        'Exit: 0 every invariant held, 1 a violation, 2 usage error.'
    ].join('\n');
}

function parseArgs(argv) {
    const opts = { json: false, seeds: DEFAULT_SEEDS, seedBase: 1, broken: null, help: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--json') opts.json = true;
        else if (a === '--help' || a === '-h') opts.help = true;
        else if (a === '--seeds') {
            const n = Number(argv[++i]);
            if (!Number.isFinite(n) || n < 1 || n > 200) return { error: '--seeds needs 1..200' };
            opts.seeds = n;
        } else if (a === '--seed-base') {
            const n = Number(argv[++i]);
            if (!Number.isFinite(n) || n < 0) return { error: '--seed-base needs a non-negative number' };
            opts.seedBase = n;
        } else if (a === '--broken') {
            const v = argv[++i];
            if (v !== 'budget' && v !== 'attenuate') return { error: '--broken must be budget or attenuate' };
            opts.broken = v;
        } else return { error: 'unknown argument: ' + a };
    }
    return opts;
}

function printHuman(report) {
    console.log((report.ok ? 'INVARIANTS: PASS' : 'INVARIANTS: FAIL') + ' (' + report.totals.cases +
        ' case(s), ' + report.totals.checks + ' check(s), seeds ' + report.seeds.join(',') + ', ' +
        report.totals.ms + 'ms)');
    for (const row of report.invariants) {
        const mark = row.violations.length ? '✗' : '✓';
        console.log('  ' + mark + ' ' + row.id.padEnd(20) + row.cases + ' case(s)  ' + row.ms + 'ms' +
            (row.violations.length ? '  ' + row.violations.length + ' violation(s)' : ''));
        for (const v of row.violations.slice(0, 3)) {
            console.log('      ' + v.kind + ' seed=' + (v.seed === undefined ? '-' : v.seed) + ' ' +
                JSON.stringify(v).slice(0, 240));
        }
        const ce = row.counterexample || (row.detail && row.detail.counterexample);
        if (ce) {
            console.log('      counterexample: seed ' + ce.seed + ' limit ' + ce.limit +
                ' amounts [' + ce.amounts.join(',') + '] (shrunk from limit ' + ce.shrunkFrom.limit +
                ', ' + ce.shrunkFrom.terms + ' terms)');
        }
        if (process.env.GITHUB_ACTIONS === 'true' && row.violations.length) {
            console.log('::error title=PROPERTY INVARIANT::' + row.id + ': ' + row.violations.length +
                ' violation(s), first ' + row.violations[0].kind);
        }
    }
    if (!report.ok) {
        console.log('  reproduce with: node scripts/property-invariants.js --seed-base ' + report.seeds[0] +
            ' --seeds ' + report.seeds.length + (report.broken ? ' --broken ' + report.broken : ''));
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
    const seeds = seedsFrom(opts.seedBase, opts.seeds);
    const prevCwd = process.cwd();
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-property-'));
    const started = Date.now();
    let rows = [];
    let error = null;
    try {
        // Own the world BEFORE a module resolves a path: models/ lands in the
        // temp tree, never in the operator's checkout.
        process.chdir(temp);
        const subject = buildSubjects(opts.broken);
        rows = runAll(subject, seeds);
    } catch (e) {
        error = String(e && e.message ? e.message : e);
    } finally {
        try { process.chdir(prevCwd); } catch (e) { /* the shell is gone; nothing to restore */ }
        try { fs.rmSync(temp, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }

    if (error) {
        console.error('property-invariants could not run: ' + error);
        return 1;
    }

    const totals = {
        cases: rows.reduce((m, r) => m + r.cases, 0),
        checks: rows.reduce((m, r) => m + (r.detail && r.detail.checked ? r.detail.checked : 0), 0),
        violations: rows.reduce((m, r) => m + r.violations.length, 0),
        ms: Date.now() - started
    };
    const report = {
        ok: totals.violations === 0,
        node: process.version,
        seeds,
        broken: opts.broken,
        metric: 'seeded property cases',
        totals,
        invariants: rows
    };
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else printHuman(report);
    return report.ok ? 0 : 1;
}

if (require.main === module) {
    process.exitCode = main(process.argv.slice(2));
}

module.exports = {
    DEFAULT_SEEDS,
    mulberry32,
    int,
    seedsFrom,
    CAPS,
    budgetSequence,
    budgetCase,
    shrinkBudget,
    refundCase,
    auditChainViolations,
    auditCase,
    capCase,
    cacheCase,
    attenuationCase,
    brokenBudgetFactory,
    brokenAttenuation,
    buildSubjects,
    runAll,
    parseArgs,
    main
};
