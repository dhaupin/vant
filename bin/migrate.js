#!/usr/bin/env node
/**
 * Vant Migrate CLI — brain layout versioning (prd-storage.md migration tool)
 *
 * Usage:
 *   vant migrate --status     Show layout version + pending migrations
 *   vant migrate --dry-run    Preview what would move (no changes)
 *   vant migrate              Apply pending migrations in order
 *
 * The layout version records WHERE brain data lives (multibrain dirs,
 * brain-scoped orgchart stores, tmp-space anchoring) — distinct from the
 * package version. Every step is idempotent; detection is content-based
 * so the marker alone is never trusted.
 *
 * (pass 121) Default import name: --brain-name wins, then VANT_BRAIN (a
 * scoped agent's own name for their brain), then 'vant'. Without this, a
 * VANT_BRAIN-scoped start on a legacy tree imported the old brain as
 * 'vant' and then seeded a starter placeholder in the scoped brain — the
 * user's real content landed in the one brain they were not scoped to.
 */

const args = process.argv.slice(2);

const migrations = require('../lib/migrations');

// (round 59) The flag surface is closed: anything dash-shaped that is not one
// of these is a USAGE refusal (exit 2), never silently ignored. `--brain-name`
// takes the next token as its value, so that token is exempt from the scan.
const USAGE_RE = /^(--status|--dry-run|-d|--force|-h|--help|--brain-name)$/;
const _valueIdx = args.indexOf('--brain-name') + 1;
const unknownFlag = args.find((a, i) => i !== _valueIdx && /^-/.test(a) && !USAGE_RE.test(a));

function usageRefusal(message) {
    console.error('❌ ' + message);
    console.error('Usage:\n  vant migrate [--status] [--dry-run] [--force] [--brain-name <name>]\n' +
        '  Exit: 0 ok · 1 runtime failure (including a corrupt layout marker on --status) · 2 usage');
    process.exit(2);
}

async function main() {
    // No args = RUN migrations (the common path — and what `vant start`
    // invokes). Help only on explicit -h/--help; a bare `vant migrate`
    // printing usage instead of migrating was an auto-run trap: start's
    // invocation silently did nothing while exiting 0.
    if (args.includes('-h') || args.includes('--help')) {
        console.log(`
Vant Migrate — brain layout versioning

Usage:
  vant migrate --status             Show layout version + pending migrations
  vant migrate --dry-run            Preview what would move (no changes)
  vant migrate                      Apply pending migrations in order
  vant migrate --brain-name <name>  Name the imported brain (legacy import; default: vant)
  vant migrate --force              Keep a corrupt layout marker's bytes aside (.corrupt-<ts>) and migrate

Exit: 0 ok · 1 runtime failure (a corrupt layout marker) · 2 usage

Layout target: v${migrations.LAYOUT_VERSION}
`);
        process.exit(0);
    }

    if (unknownFlag) usageRefusal('Unknown migrate option: ' + unknownFlag);
    if (args.includes('--brain-name') && (!args[_valueIdx] || /^-/.test(args[_valueIdx]))) {
        usageRefusal('--brain-name needs a value');
    }

    const status = migrations.status();
    if (args.includes('--status')) {
        console.log('Brain layout status:');
        // (round 59) A marker we cannot read is a FAILURE state, not a quiet
        // 'no marker'. Say what is wrong, print the evidence, and exit 1 so a
        // script or a start banner never reads a corrupt layout as current.
        const markerBroken = status.markerState === 'corrupt' || status.markerState === 'unreadable';
        // (vant#656) A tree written by a NEWER binary is not a pending job, it
        // is an unreadable future: name it and exit 1, exactly like a corrupt
        // marker, so a script never reads a downgraded tree as current.
        if (status.downgrade) {
            console.log('  marker version: v' + status.markerVersion + ' (NEWER than this binary)');
            console.log('  target version: v' + status.targetVersion);
            console.log('');
            console.log('  \u274c This brain was written by a newer Vant (layout v' + status.markerVersion +
                '); this binary supports v' + status.targetVersion + '.');
            console.log('     Nothing was changed. Upgrade the binary to read this tree.');
            for (const row of (status.pending || [])) {
                if (row.evidence && row.evidence.length) console.log('     evidence: ' + row.evidence.join(', '));
            }
            process.exit(1);
        }
        if (markerBroken) {
            console.log('  marker state:', status.markerState + ' (' + status.markerReason + ')' +
                (status.markerCode ? ' [' + status.markerCode + ']' : ''));
            console.log('  marker version: (unreadable — NOT treated as none)');
        } else {
            console.log('  marker version:', status.markerVersion === null ? '(none)' : 'v' + status.markerVersion);
        }
        console.log('  target version: v' + status.targetVersion);
        if (status.upToDate) {
            console.log('  ✓ up to date');
        } else {
            console.log('  pending:');
            for (const p of status.pending) {
                console.log(`    - ${p.id}: ${p.description}`);
                for (const e of p.evidence) console.log(`        evidence: ${e}`);
            }
            // Loud legacy notice: --status is the user-facing diagnostic and
            // should TELL them what to do, not just list a step id.
            const legacy = status.pending.find(p => p.id === 'legacy.multibrain-import');
            if (legacy) {
                console.log('');
                console.log('  ⚠  OLD-STYLE BRAIN DETECTED (pre-multi-brain layout).');
                console.log('     Run `vant migrate` to import it — your brain is not');
                console.log('     visible to the current loader until migrated.');
                console.log('     Name it: `vant migrate --brain-name <name>` (default: vant).');
            }
        }
        if (markerBroken) {
            console.log('');
            console.log('  ❌ Layout marker is ' + status.markerState + ' — this tree is NOT verified current.');
            console.log('     Evidence: ' + (status.evidence || []).join(', '));
            console.log('     Fix it by moving the marker aside, or run `vant migrate --force`');
            console.log('     to keep its bytes as .corrupt-<ts> evidence and migrate over it.');
            process.exit(1);
        }
        process.exit(0);
    }

    const dryRun = args.includes('--dry-run') || args.includes('-d');
    const force = args.includes('--force');
    // (round 59) --force writes: it renames the unusable marker to
    // .corrupt-<ts> BEFORE the library's dry-run branch runs, so pairing it
    // with --dry-run would mutate a tree the operator asked to leave alone.
    if (dryRun && force) {
        usageRefusal('--force cannot be combined with --dry-run (keeping the corrupt marker aside is a write)');
    }

    // --force (round 59): only meaningful over a corrupt layout marker, where
    // it asks the library to keep the bytes as .corrupt-<ts> evidence and
    // migrate as if absent. If the library does not honour it the run still
    // refuses below — and the refusal says so instead of looping.

    // --brain-name <name>: names the brain for the legacy.multibrain-import
    // step (pre-multibrain single-public-brain layouts). Validated downstream
    // by migrations._validBrainName; invalid names (including a hostile
    // VANT_BRAIN) fall back to 'vant'.
    const nameIdx = args.indexOf('--brain-name');
    let brainName = nameIdx !== -1 && args[nameIdx + 1] ? args[nameIdx + 1] : undefined;
    // (pass 121) Env-scoped default: the import lands where the runtime is
    // scoped. Non-string/empty/whitespace env values are ignored; hostile
    // values are rejected downstream by _validBrainName (safe fallback).
    if (brainName === undefined) {
        const envBrain = process.env.VANT_BRAIN;
        if (typeof envBrain === 'string' && envBrain.trim().length > 0) {
            brainName = envBrain.trim();
            if (brainName !== 'vant') {
                console.log(`[Migrate] No --brain-name given; using VANT_BRAIN for the imported brain: "${brainName}"`);
            }
        }
    }
    const result = await migrations.migrate({ dryRun, brainName, force });

    if (result.applied.length === 0) {
        console.log('✓ Nothing to migrate — layout is up to date.');
        process.exit(0);
    }

    if (dryRun) {
        console.log('[DRY-RUN] Would apply:\n');
        for (const a of result.applied) {
            console.log(`  ${a.id}`);
            for (const mv of (a.plan || [])) {
                console.log(`    ${mv.from || '(new)'} → ${mv.to}`);
            }
        }
        console.log('\nNo changes made. Run `vant migrate` to apply.');
        process.exit(0);
    }

    console.log('Applying migrations:\n');
    for (const a of result.applied) {
        console.log(`  ✓ ${a.id} ${JSON.stringify(a.result || {})}`);
    }
    if (result.failedVerify) {
        // Migration RAN but could not verify the brain is readable — treat
        // as failure so users (and start's banner logic) don't celebrate a
        // broken import. Marker was withheld; next run retries.
        console.log('\n❌ Migration ran but could not verify the imported brain is readable.');
        console.log('   Your brain content was moved; the layout was NOT marked migrated.');
        console.log('   Inspect models/{public,private}/<name>/ and re-run `vant migrate`.');
        if (process.env.DEBUG) console.error(JSON.stringify(result, null, 2));
        process.exit(1);
    }
    console.log(`\n✓ Layout at v${migrations.LAYOUT_VERSION}. Run \`vant migrate --status\` to verify.`);
    process.exit(0);
}

main().catch(e => {
    // (round 59) A corrupt-marker refusal after --force means the library did
    // not take the option: report the capability gap, don't imply the tree was
    // forced. Everything else keeps the runtime-failure exit.
    if (args.includes('--force') && e && e.code === 'E_LAYOUT_MARKER_CORRUPT') {
        console.error('❌ Migrate refused: the layout library did not honour --force.');
        console.error('   ' + e.message);
        process.exit(1);
    }
    console.error('❌ Migrate failed:', e.message);
    if (e && e.code) console.error('   code: ' + e.code);
    if (process.env.DEBUG) console.error(e.stack);
    process.exit(1);
});
