#!/usr/bin/env node
// scripts/crashtest-coverage.js - which lib modules does an attacker provably reach?
//
// Issue #557: "crashtest coverage is not mapped - every lib module needs an
// attacker". This script builds the map by rule and then ratchets it. It does
// NOT claim the map is good; it makes the gap countable and makes it grow only
// by a deliberate edit.
//
// The three tiers, all derived from the tree (no hand table of "attacked" rows):
//
//   DIRECT      a pack source under packs/public/ names `lib/<path>.js`. That is
//               the only evidence accepted as "a row attacks this module": a row
//               that never names the module cannot be graded against it.
//   TRANSITIVE  no row names it, but a DIRECT module requires it (directly or
//               through a chain), so a row reaches it as part of a bigger
//               attack. Reported, not counted as coverage: reach is not a row.
//   UNREACHED   no row names it and no attacked module requires it. This is the
//               real gap list, and it is the list the baseline below records.
//
// COVERAGE PERCENTAGES (printed, and in --json as coverage_direct_pct and
// coverage_total_pct):
//   direct coverage = directly attacked / lib modules
//   total coverage  = (directly attacked + transitive only) / lib modules
// Both are rounded to one decimal. Reach is not a row, so direct coverage is
// the honest headline; total coverage is the upper bound of what an attack
// touches and is printed so the two cannot be confused.
//
// The ratchet (--check) fails when:
//   - an uncovered module is listed in neither baseline tier (a new lib module
//     landed with no attacker and nobody wrote the gap down), or
//   - a baseline entry gained a direct row (remove it: stale), or
//   - a baseline entry no longer exists (remove it: stale).
//
// Usage:
//   node scripts/crashtest-coverage.js            # the map and the counts
//   node scripts/crashtest-coverage.js --check    # exit 1 on drift
//   node scripts/crashtest-coverage.js --json     # machine-readable map
//
// Exit codes: 0 ok, 1 drift, 2 the tree could not be read.

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const LIB = path.join(ROOT, 'lib');
const PACKS = path.join(ROOT, 'packs', 'public');

// Third-party code vendored into lib/. A pack attacking vendored code grades the
// vendor, not vant, so these are out of scope by directory rather than by scan.
const EXCLUDED_DIRS = ['vendor'];

// The gap this issue exists to close, recorded at the time of writing (354
// attack rows across 27 packs, 72 modules named, 71 directly attacked). A
// module leaves the baseline by gaining a row; a module enters it by a
// deliberate edit that says why.
const BASELINE_UNREACHED = [
    'lib/adapters/git-vector.js',
    'lib/adapters/mycelium.js',
    'lib/adapters/sidecar.js',
    // T1268: banner column layout. Nothing to attack: the input is the CLI's own
    // banner string, and the property (one column per block, prose untouched) is
    // pinned by tests/first-run-help-text.test.js F1-F7.
    'lib/cli-text.js',
    // T1059: a pure vocabulary (two frozen string lists + a classify function).
    // Nothing to attack: the value IS the list, and the pins that matter are
    // shape guards (tests/vocabulary-drift.test.js V1-V6).
    'lib/op-vocab.js',
    // T1281: one refusal sentence for a taken port. The input is the bind error
    // Node hands back, the output is a VantError; the attack surface is the
    // message, and the pins that grade it are behavioural
    // (tests/mcp-port-in-use.test.js P1-P6, including the live EADDRINUSE runs).
    'lib/port-guard.js',
    'lib/audit-report.js',
    'lib/boost.js',
    'lib/brain-checksums.js',
    // T1198: signed brain-history gate; no shipped pack attacks git history
    // rewrite yet, and the gate is pinned by tests/known-gap-brain-history.test.js.
    'lib/brain-history.js',
    'lib/brain-import.js',
    'lib/bulkhead.js',
    // T1050: a pure argv classifier (no I/O, no records) - the pins that grade it
    // are tests/cli-flag-not-value.test.js F3/F4, not an attack row.
    'lib/cli-args.js',
    // T1051: a readiness resolver (reads config.ini, answers a verdict) - the
    // pins that grade it are tests/sync-readiness.test.js R1-R4.
    'lib/sync-readiness.js',
    'lib/connectors/bitbucket.js',
    'lib/connectors/gitea.js',
    'lib/connectors/gitlab.js',
    'lib/connectors/go.js',
    'lib/connectors/julia.js',
    'lib/connectors/mycelium.js',
    'lib/connectors/node.js',
    'lib/connectors/php.js',
    'lib/connectors/python.js',
    'lib/connectors/ruby.js',
    'lib/connectors/rust.js',
    'lib/connectors/selfhosted.js',
    'lib/doctor-security.js',
    'lib/entropy-patch.js',
    'lib/erasure.js',
    'lib/export-bundle.js',
    'lib/geometry/engine.js',
    'lib/health-human.js',
    'lib/ledger.js',
    'lib/metrics-report.js',
    'lib/node-support.js',
    'lib/notices.js',
    'lib/onboard.js',
    'lib/orphan-reaper.js',
    'lib/plates.js',
    'lib/posture-metrics.js',
    'lib/prompt-template.js',
    'lib/security/gates.js',
    'lib/skills.js',
    'lib/subject.js',
    'lib/term.js',
    'lib/theme.js',
    'lib/update.js',
    // (vant#629, #539) new modules with no pack row yet; (vant#592) shamir is
    // the shared field math that horcrux now uses; (vant#566) the conform
    // bundle and its zip codec, pinned by tests/conform-bundle.test.js. Each is
    // a known gap, not a silent omission.
    'lib/key-escrow.js',
    'lib/release-verify.js',
    'lib/shamir.js',
    'lib/conformance.js',
    'lib/zip-store.js',
    // (vant#587, #588) the agent-isolation policy and the compute worker entry:
    // no shipped pack can address a storage policy or a thread entry point. Each
    // is pinned by its own suite (tests/agent-isolation.test.js,
    // tests/compute-sandbox-ceiling.test.js) and recorded here as a known gap.
    'lib/agent-isolation.js',
    'lib/connectors/sandbox-worker.js',
    // (round 102, 2026-12-14) the alg/kid record stamps merged from agent/crypto.
    // No pack row names the module yet; tests/alg-agility.test.js (48 pins)
    // grades the unknown-alg refusal, the stripped stamp, the wrong kid and the
    // hybrid fail-closed path. A named gap, not a silent omission.
    'lib/record-alg.js',
    // (round 115, 2026-12-15) the client helper for a RETURNED refusal.
    // No pack row names it: bin/trust.js and the dashboard call it, and
    // tests/status-result.test.js (16 pins) grades it. A named gap, not a
    // silent omission.
    'lib/status-result.js',
    // (wave v15, 2026-12-28) collision-free storage key mapping. No pack row
    // names the helper yet; tests/wave-v15-key-collision.test.js grades the
    // collision-free paths, legacy fallback and raw-category refusal. A named
    // gap, not a silent omission.
    'lib/storage/keymap.js',
];

const BASELINE_TRANSITIVE = [
    'lib/adapters/memstruct.js',
    'lib/agents.js',
    'lib/agents/core.js',
    'lib/agents/internal.js',
    'lib/agents/protos.js',
    'lib/agents/work.js',
    'lib/agora-sync.js',
    'lib/anchor.js',
    'lib/anomaly.js',
    'lib/art-packs.js',
    'lib/audit-anchor.js',
    'lib/backup-staleness.js',
    'lib/boot.js',
    'lib/brain-lock.js',
    'lib/branch.js',
    'lib/canvas.js',
    'lib/citations.js',
    'lib/clock-guard.js',
    'lib/clock.js',
    'lib/compute.js',
    'lib/connector.js',
    'lib/connectors/base.js',
    'lib/connectors/crewai.js',
    'lib/connectors/entropy.js',
    'lib/connectors/git-vector.js',
    'lib/connectors/github.js',
    'lib/connectors/hermes.js',
    'lib/connectors/index.js',
    'lib/connectors/pinecone.js',
    'lib/connectors/s3.js',
    'lib/connectors/sidecar.js',
    'lib/connectors/wire.js',
    'lib/consciousness.js',
    'lib/context.js',
    'lib/docs.js',
    'lib/embed.js',
    'lib/embedders/hash.js',
    'lib/embedders/index.js',
    'lib/embedders/local.js',
    'lib/embedders/openai.js',
    'lib/event-wiring.js',
    'lib/forum.js',
    'lib/gate.js',
    'lib/geometry/icosahedral.js',
    'lib/geometry/index.js',
    'lib/geometry/projection.js',
    'lib/geometry/quasicrystal.js',
    'lib/geometry/tilings.js',
    'lib/governance.js',
    'lib/health-report.js',
    'lib/health-verdict.js',
    'lib/health.js',
    // (#792) the stone verifier answers instead of throwing, and its
    // adversarial half is pinned in tests/horcrux-verify.test.js (V4 a
    // payload that moved under its claim, V5 an unclaimed stone, V6 a
    // hostile carrier). A vant-spine attack row is the follow-up that
    // retires this entry.
    'lib/horcrux-verify.js',
    'lib/install-lock.js',
    'lib/islands.js',
    'lib/legal.js',
    'lib/limits.js',
    'lib/lineage.js',
    'lib/memory-rev.js',
    'lib/memory.js',
    'lib/mesh-status.js',
    'lib/metrics.js',
    'lib/model-provenance.js',
    'lib/msg.js',
    'lib/nature.js',
    'lib/objects.js',
    'lib/operator-capabilities.js',
    'lib/org-sync.js',
    'lib/pipeline.js',
    'lib/primitives.js',
    'lib/registry.js',
    'lib/resolution.js',
    'lib/rules.js',
    'lib/scenario.js',
    'lib/search-trust.js',
    'lib/security-event.js',
    'lib/security.js',
    'lib/settlement.js',
    'lib/sidecar.js',
    'lib/single-flight.js',
    // (round 115, 2026-12-15) the literal code -> 4xx table, required by
    // lib/error.js. tests/lib-status-table.test.js (19 pins) and the census
    // gate (tests/status-census-gate.test.js, 6 pins) grade it.
    'lib/status-literals.js',
    // (vant#699, 2026-12-14) lib/state-store.js left this list by gaining a
    // direct row: the nonce-ledger row in vant-spine hands the ledger a FULL
    // key table through getStore().write, which is an attack on the store seam
    // itself (a full ledger must refuse, never forget a mark to make space).
    'lib/state/genesis-snapshot.js',
    'lib/stego.js',
    'lib/storage/brain.js',
    'lib/storage/config.js',
    'lib/storage/file.js',
    'lib/storage/island.js',
    'lib/storage/remote.js',
    'lib/storage/schema.js',
    'lib/storage/shared.js',
    'lib/storage/state.js',
    'lib/storage/vector.js',
    'lib/stream.js',
    'lib/succession.js',
    'lib/sync.js',
    // (vant#535) the member-side roster snapshot: reached from a pack only
    // through lib/scope.js's local-miss fallback, and no pack attacks a forged
    // roster yet - a known gap with a row of its own in the adversarial map.
    'lib/team-snapshot.js',
    'lib/tmp.js',
    'lib/tool-payload.js',
    'lib/upgrade-policy.js',
    'lib/vector-modes.js',
    'lib/version.js',
    'lib/watch.js',
    'lib/zen.js',
];

function walk(dir, out) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (EXCLUDED_DIRS.includes(entry.name)) continue;
            walk(full, out);
        } else if (entry.name.endsWith('.js')) {
            out.push(full);
        }
    }
    return out;
}

function rel(abs) {
    return path.relative(ROOT, abs).split(path.sep).join('/');
}

/** n/d as a percentage rounded to one decimal. An empty set is 0%. */
function pct(n, d) {
    return d > 0 ? Math.round((n / d) * 1000) / 10 : 0;
}

// Every .mjs/.js/.json under packs/public/<pack>/. Comments count on purpose: a
// row's header naming the module it drives is the trail a reviewer follows.
function packSources() {
    const out = [];
    if (!fs.existsSync(PACKS)) return out;
    for (const pack of fs.readdirSync(PACKS)) {
        const dir = path.join(PACKS, pack);
        if (!fs.statSync(dir).isDirectory()) continue;
        for (const file of fs.readdirSync(dir)) {
            if (!/\.(mjs|js|json)$/.test(file)) continue;
            out.push({ pack, file: `${pack}/${file}`, text: fs.readFileSync(path.join(dir, file), 'utf8') });
        }
    }
    return out;
}

// A reference is `lib/<name>.js` or `lib/<dir>/<name>.js` in any pack source.
function directRefs(sources) {
    const map = new Map(); // lib path -> Set(pack/file)
    for (const src of sources) {
        for (const m of src.text.matchAll(/lib\/([a-z0-9-]+\/)?[a-z0-9-]+\.js/g)) {
            const ref = m[0];
            if (ref.includes('vendor/')) continue;
            if (!map.has(ref)) map.set(ref, new Set());
            map.get(ref).add(src.file);
        }
    }
    return map;
}

// Local requires inside lib/, used only to answer "is it reached at all?".
function localRequires(absFile) {
    const text = fs.readFileSync(absFile, 'utf8');
    const out = [];
    for (const m of text.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
        const base = path.resolve(path.dirname(absFile), m[1]);
        for (const cand of [base, `${base}.js`, path.join(base, 'index.js')]) {
            if (fs.existsSync(cand) && fs.statSync(cand).isFile()) { out.push(cand); break; }
        }
    }
    return out;
}

function reachable(roots, modules) {
    const seen = new Set(roots);
    const stack = [...roots];
    while (stack.length) {
        const cur = stack.pop();
        for (const next of localRequires(cur)) {
            if (!modules.has(next) || seen.has(next)) continue;
            seen.add(next);
            stack.push(next);
        }
    }
    return seen;
}

function build() {
    const modules = new Set(walk(LIB, []));
    const sources = packSources();
    const refs = directRefs(sources);
    const rows = sources.reduce((n, s) => n + (s.text.match(/\n\s*name:\s*'/g) || []).length, 0);

    const direct = new Set();
    for (const ref of refs.keys()) {
        const abs = path.join(ROOT, ref);
        if (modules.has(abs)) direct.add(abs);
    }

    const transitive = reachable([...direct], modules);

    const uncovered = [...modules]
        .filter((m) => !direct.has(m))
        .map((m) => ({ module: rel(m), transitive: transitive.has(m) }))
        .sort((a, b) => a.module.localeCompare(b.module));

    return { modules, sources, refs, rows, direct, transitive, uncovered };
}

function main(argv) {
    let map;
    try {
        map = build();
    } catch (e) {
        console.error(`crashtest-coverage: cannot read the tree: ${e.message}`);
        return 2;
    }

    const { modules, refs, rows, direct, uncovered } = map;
    const known = new Set([...BASELINE_UNREACHED, ...BASELINE_TRANSITIVE]);

    const unreviewed = uncovered.filter((u) => !known.has(u.module)).map((u) => u.module);
    const stale = [...known].filter((k) => !modules.has(path.join(ROOT, k)) || direct.has(path.join(ROOT, k)));

    const result = {
        packs: new Set(map.sources.map((s) => s.pack)).size,
        rows,
        named: refs.size,
        modules: modules.size,
        direct: direct.size,
        transitive_only: uncovered.filter((u) => u.transitive).length,
        not_reached: uncovered.filter((u) => !u.transitive).length,
        coverage_direct_pct: pct(direct.size, modules.size),
        coverage_total_pct: pct(direct.size + uncovered.filter((u) => u.transitive).length, modules.size),
        baseline: known.size,
        unreviewed,
        stale_baseline: stale.sort(),
        uncovered: uncovered.map((u) => ({ ...u, in_baseline: known.has(u.module) })),
    };

    if (argv.includes('--json')) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
        console.log(`crashtest coverage: ${result.packs} packs, ${result.rows} attack rows, ${result.named} lib names`);
        console.log(`  lib modules         ${result.modules}`);
        console.log(`  directly attacked   ${result.direct}`);
        console.log(`  transitive only     ${result.transitive_only}`);
        console.log(`  not reached at all  ${result.not_reached}`);
        console.log(`  coverage (direct)   ${result.coverage_direct_pct}%  (${result.direct} / ${result.modules})`);
        console.log(`  coverage (total)    ${result.coverage_total_pct}%  (${result.direct + result.transitive_only} / ${result.modules}, direct + transitive)`);
        console.log(`  baseline            ${result.baseline} (the gap this issue records)`);
        if (unreviewed.length) {
            console.log('\n  UNREVIEWED (no row, not in the baseline):');
            for (const m of unreviewed) console.log(`  \u00b7 ${m}`);
        }
        if (stale.length) {
            console.log('\n  STALE baseline entries (gained a row or no longer exist):');
            for (const s of stale) console.log(`  \u00b7 ${s}`);
        }
    }

    const bad = unreviewed.length + stale.length;
    if (argv.includes('--check')) {
        if (bad === 0) {
            console.log(`\nCRASHTEST COVERAGE: ok (${result.direct} attacked, ${result.coverage_direct_pct}% direct, ${result.baseline} recorded gaps, 0 unreviewed, 0 stale)`);
        } else {
            console.log(`\nCRASHTEST COVERAGE: ${unreviewed.length} unreviewed, ${stale.length} stale`);
        }
        return bad === 0 ? 0 : 1;
    }
    return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { BASELINE_TRANSITIVE, BASELINE_UNREACHED, build, directRefs, localRequires, pct, reachable };
