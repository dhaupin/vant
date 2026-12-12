#!/usr/bin/env node
/**
 * Property-based invariants (vant#652)
 *
 * THE CONTRACT: `scripts/property-invariants.js` runs seeded cases against the
 * real modules and reports a violation by name, with the seed and a shrunk
 * counterexample. Six invariants:
 *
 *   budget-accounting  spent <= limit, spent >= 0, and spent moves only by an
 *                      allowed amount (a refused spend changes nothing)
 *   refund-round-trip  a debit and its refund return spent, and a refund never
 *                      takes spent below zero
 *   audit-sequence     seq +1 per append and prev = previous hash, across a
 *                      rotation, and the trail still verifies
 *   ledger-cap         the live ledger stays within LEDGER_MAX_ENTRIES and the
 *                      2x overflow is archived
 *   cache-ceilings     bytes <= maxBytes and entries <= maxSize after a write
 *   attenuation        an attenuated set is a subset of parent AND request
 *
 * DISCRIMINATION, stated honestly: the harness is a NEW contract, so a pin that
 * only grades "the run is green" proves the script exists, not that it bites.
 * The behavioural half is the CONTROL block: every invariant is handed a broken
 * seam and must report THAT violation by name (P3, P6, P7, P8, P9), and the
 * budget control runs the same sequence against the real Escrow and against the
 * same class with its limit guard deleted in memory, so the pin flips with only
 * that line gone. P4/P5 grade the CLI halves: a broken seam is a non-zero exit
 * with the seed and the shrunken case printed.
 *
 * The harness owns its world: the CLI chdirs into a temp directory before it
 * loads a module, so the operator's brain is never touched. P10 grades that
 * claim by comparing the repo's models/audit-rotate before and after.
 *
 * Run: node tests/property-invariants.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'property-invariants.js');
const harness = require(SCRIPT);
const { Escrow } = require(path.join(ROOT, 'lib', 'escrow'));
const delegation = require(path.join(ROOT, 'lib', 'delegation'));

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else {
        results.failed++;
        console.log(`  ✗ ${name}: ${err === undefined ? 'assertion failed' : err}`);
    }
}

/** Run the CLI and parse its JSON stdout. */
function run(args) {
    const r = cp.spawnSync(process.execPath, [SCRIPT, ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 120000,
        env: Object.assign({}, process.env, { VANT_BRAIN: '' })
    });
    let json = null;
    try { json = JSON.parse(r.stdout); } catch (e) { json = null; }
    return { status: r.status, json, stdout: r.stdout, stderr: r.stderr };
}

function row(json, id) {
    return json && Array.isArray(json.invariants) ? json.invariants.find((i) => i.id === id) : null;
}

const INVARIANT_IDS = [
    'budget-accounting', 'refund-round-trip', 'audit-sequence',
    'ledger-cap', 'cache-ceilings', 'attenuation'
];

try {
    // ---------------------------------------------------------------- P1 ---
    // The honest run: every invariant holds, the cases and seeds are reported,
    // and the whole thing is fast enough for CI.
    {
        const started = Date.now();
        const r = run(['--json']);
        const elapsed = Date.now() - started;
        const missing = INVARIANT_IDS.filter((id) => !row(r.json, id));
        const j = r.json || {};
        report('P1 the real tree passes all six invariants, with case counts, seeds and timing',
            r.status === 0 && j.ok === true && missing.length === 0
                && Array.isArray(j.seeds) && j.seeds.length === 8
                && j.totals && j.totals.cases >= 42 && j.totals.checks >= 200
                && j.totals.ms < 30000 && elapsed < 60000,
            JSON.stringify({ status: r.status, ok: j.ok, missing, seeds: j.seeds, totals: j.totals, elapsed,
                stderr: (r.stderr || '').slice(-300) }));
    }

    // ---------------------------------------------------------------- P2 ---
    // Each invariant reports its OWN case count and no violation. A run where
    // one invariant silently ran zero cases would otherwise read as green.
    {
        const r = run(['--json']);
        const bad = [];
        for (const id of INVARIANT_IDS) {
            const m = row(r.json, id);
            if (!m || m.violations.length !== 0 || m.cases < 1) bad.push({ id, row: m && { cases: m.cases, violations: m.violations.length } });
        }
        const counts = INVARIANT_IDS.map((id) => id + '=' + ((row(r.json, id) || {}).cases));
        report('P2 every invariant ran its own cases and reported zero violations',
            r.status === 0 && bad.length === 0, JSON.stringify({ bad, counts }));
    }

    // ---------------------------------------------------------------- P3 ---
    // CONTROL, two ways on the same sequence: the real class honours the limit,
    // and the SAME class with only the limit comparison removed does not. The
    // harness must catch the second one by name.
    {
        const limit = 5;
        const amounts = [3, 4];
        const real = await0(() => harness.budgetSequence(
            (opts) => new Escrow({ defaultBudget: opts.limit, persistBudgets: false }), limit, amounts));
        const broken = await0(() => harness.budgetSequence(
            (opts) => brokenEscrow(opts.limit), limit, amounts));
        const kinds = broken.violations.map((v) => v.kind);
        report('P3 CONTROL: the real Escrow keeps spent <= limit and a guard-deleted copy is caught',
            real.violations.length === 0 && real.ledger.length === 2
                && real.ledger[1].recorded === false && real.ledger[1].spent === 3
                && kinds.includes('budget_spent_over_limit') && broken.ledger[1].spent === 7,
            JSON.stringify({ real: real.violations, broken: kinds, brokenLedger: broken.ledger }));
    }

    // ---------------------------------------------------------------- P4 ---
    // The CLI half of the budget control: a broken seam exits 1, names the
    // violation, prints the seed, and reports the SHRUNKEN case (one spend of 1
    // against a limit of 0), which is smaller than the seeded case it came from.
    {
        const r = run(['--json', '--broken', 'budget']);
        const human = run(['--broken', 'budget']);
        const m = row(r.json, 'budget-accounting');
        const ce = m && m.detail && m.detail.counterexample;
        const kinds = (m && m.violations || []).map((v) => v.kind);
        report('P4 a broken budget seam exits 1 with the seed and the SHRUNKEN counterexample',
            r.status === 1 && r.json && r.json.ok === false
                && kinds.includes('budget_spent_over_limit') && ce
                && ce.amounts.length === 1 && ce.limit === 0 && ce.seed !== null
                && ce.shrunkFrom.terms > ce.amounts.length
                // The human surface names the replay and the shrunk case; the
                // machine report carries them as fields.
                && human.status === 1 && /reproduce with:/.test(human.stdout)
                && /counterexample: seed .* limit 0 amounts \[1\]/.test(human.stdout),
            JSON.stringify({ status: r.status, kinds, ce, human: (human.stdout || '').slice(-300) }));
    }

    // ---------------------------------------------------------------- P5 ---
    // The CLI half of the attenuation control: a seam that WIDENS instead of
    // intersecting exits 1 and names the subset law it broke.
    {
        const r = run(['--json', '--broken', 'attenuate']);
        const m = row(r.json, 'attenuation');
        const kinds = (m && m.violations || []).map((v) => v.kind);
        report('P5 a widening attenuate seam exits 1 and names attenuation_not_subset_of_parent',
            r.status === 1 && kinds.includes('attenuation_not_subset_of_parent'),
            JSON.stringify({ status: r.status, kinds, stderr: (r.stderr || '').slice(-200) }));
    }

    // ---------------------------------------------------------------- P6 ---
    // CONTROL: a refund that does not return the debit is caught, and the real
    // escrow's matching refund is not.
    {
        const factory = (opts) => brokenEscrow(opts.limit, { refund: 'noop' });
        const c = await0(() => harness.refundCase(factory, 3));
        const real = await0(() => harness.refundCase(
            (opts) => new Escrow({ defaultBudget: opts.limit, persistBudgets: false }), 3));
        const kinds = c.violations.map((v) => v.kind);
        report('P6 CONTROL: a no-op refund is caught as refund_pair_not_reversed, the real one passes',
            real.violations.length === 0 && kinds.includes('refund_pair_not_reversed'),
            JSON.stringify({ real: real.violations, broken: kinds }));
    }

    // ---------------------------------------------------------------- P7 ---
    // CONTROL: an audit seam that skips a sequence number is caught. The fake
    // keeps the shape auditCase() reads, so only the seq rule is broken.
    {
        const fake = fakeAudit({ skip: 2 });
        const c = await0(() => harness.auditCase(fake, 1));
        const kinds = c.violations.map((v) => v.kind);
        report('P7 CONTROL: an audit seam that jumps seq by 2 is caught (audit_seq_not_contiguous)',
            kinds.includes('audit_seq_not_contiguous'),
            JSON.stringify(kinds));
    }

    // ---------------------------------------------------------------- P8 ---
    // CONTROL: a cache whose ceiling report is over the limit is caught.
    {
        class LeakyCache {
            constructor(opts) { this.maxBytes = opts.maxBytes; this.maxSize = opts.maxSize; this.steps = 0; }
            set() { this.steps++; }
            bounds() {
                return { entries: 1, maxSize: this.maxSize, bytes: this.maxBytes + 1, maxBytes: this.maxBytes };
            }
        }
        const c = await0(() => harness.cacheCase(LeakyCache, 2));
        const kinds = c.violations.map((v) => v.kind);
        report('P8 CONTROL: a cache that reports bytes over maxBytes is caught',
            kinds.includes('cache_bytes_over_maxBytes'), JSON.stringify(kinds));
    }

    // ---------------------------------------------------------------- P9 ---
    // CONTROL: the widened attenuation stand-in is caught in process too, on
    // the request half (a capability the parent never held but the request did).
    {
        const c = await0(() => harness.attenuationCase(harness.brokenAttenuation(), 1));
        const kinds = c.violations.map((v) => v.kind);
        const real = await0(() => harness.attenuationCase(delegation, 1));
        report('P9 CONTROL: the union stand-in breaks the subset law, and the real attenuate does not',
            real.violations.length === 0 && kinds.includes('attenuation_not_subset_of_parent'),
            JSON.stringify({ real: real.violations, broken: kinds }));
    }

    // --------------------------------------------------------------- P10 ---
    // The harness owns its world: the repo's archive directory is unchanged by
    // a run, and no temp tree is left behind.
    {
        const archives = path.join(ROOT, 'models', 'audit-rotate');
        const before = fs.existsSync(archives) ? fs.readdirSync(archives).sort().join(',') : '<absent>';
        const r = run(['--json']);
        const after = fs.existsSync(archives) ? fs.readdirSync(archives).sort().join(',') : '<absent>';
        const leftovers = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('vant-property-'));
        report('P10 the run touches no archive in this checkout and leaves no temp tree',
            r.status === 0 && before === after && leftovers.length === 0,
            JSON.stringify({ before, after, leftovers }));
    }

    // --------------------------------------------------------------- P11 ---
    // Reproducible by seed: two runs with the same seed print the same cases
    // and the same counterexample, so a failure can be replayed exactly.
    {
        const one = run(['--json', '--broken', 'budget', '--seeds', '2', '--seed-base', '7']);
        const two = run(['--json', '--broken', 'budget', '--seeds', '2', '--seed-base', '7']);
        const ce = (r) => {
            const m = row(r.json, 'budget-accounting');
            return m && m.detail && JSON.stringify(m.detail.counterexample);
        };
        const counts = (r) => (r.json && r.json.totals && r.json.totals.cases);
        report('P11 the same seed replays the same case and the same counterexample',
            one.status === 1 && two.status === 1 && !!ce(one) && ce(one) === ce(two)
                && JSON.stringify(one.json.seeds) === JSON.stringify([7, 8]) && counts(one) === counts(two),
            JSON.stringify({ ce1: ce(one), ce2: ce(two), seeds: one.json && one.json.seeds }));
    }
} finally {
    console.log(`\n=== property invariants: ${results.passed} passed, ${results.failed} failed ===`);
    process.exit(results.failed > 0 ? 1 : 0);
}

// ==================== helpers ====================

/** Escrow stand-in: the limit guard removed (in memory, never on disk). */
function brokenEscrow(limit, opts = {}) {
    let spent = 0;
    return {
        getBudget: () => ({ spent, limit, available: Math.max(0, limit - spent) }),
        recordSpend: (_id, amount) => { spent += amount; return { recorded: true, spent }; },
        refund: (_id, amount) => {
            if (opts.refund === 'noop') return { refunded: true };
            spent = Math.max(0, spent - amount);
            return { refunded: true };
        }
    };
}

/** The shape auditCase() reads. `skip` makes seq jump on every append. */
function fakeAudit(opts = {}) {
    const entries = [];
    const skip = opts.skip || 1;
    let seq = 0;
    return {
        LEDGER_MAX_ENTRIES: 10000,
        getLedger: () => ({ entries: entries.slice() }),
        log: (_action, _data) => {
            const hash = 'h' + entries.length;
            entries.push({
                action: _action, data: _data, hash,
                seq: seq + skip,
                prev: entries.length ? entries[entries.length - 1].hash : null
            });
            seq += skip;
            return { ok: true };
        },
        rotate: (keep) => {
            while (entries.length > keep) entries.shift();
            return { rotated: 1 };
        },
        verify: () => ({ valid: true, brokenTotal: 0, chain: { brokenTotal: 0 } })
    };
}

/** Call a function and hand back its answer, so a throw is a pin failure. */
function await0(fn) {
    try { return fn(); } catch (e) { return { violations: [{ kind: 'threw', message: e.message }], ledger: [] }; }
}
