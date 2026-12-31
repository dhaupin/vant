#!/usr/bin/env node
/**
 * Vant Migrate CLI — brain layout versioning (prd-storage.md migration tool)
 *
 * Usage:
 *   vant migrate --status        Show layout version + pending migrations
 *   vant migrate                 Preview a pending migration (NO writes)
 *   vant migrate --apply         Apply pending migrations (verified snapshot first)
 *   vant migrate --dry-run       Preview (the same plan, said out loud)
 *   vant migrate --rollback      Restore the newest snapshot, byte for byte
 *   vant migrate --rollback <id> Restore a named snapshot
 *   vant migrate --snapshots     List migration snapshots
 *
 * (vant#655) THE WRITE INTENT IS EXPLICIT. A bare `vant migrate` on a pending
 * tree used to rewrite the brain: the one operation that moves everything the
 * product preserves ran because the caller typed the command's name, with no
 * preview, no snapshot and no way back. A bare run now prints the plan and
 * touches nothing; `--apply` is the word that writes, and it takes a verified
 * snapshot under models/.snapshots/migrations/<id>/ first, so `--rollback` can put
 * the tree back byte for byte. `vant start` passes `--apply` because booting a
 * legacy tree is its job, and the snapshot it gets is what makes that recoverable.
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
// Migrations act on the caller's project tree (cwd), even when this bin is
// reached from a package install outside that tree.
migrations.setProjectRoot(process.cwd());

// (round 59) The flag surface is closed: anything dash-shaped that is not one
// of these is a USAGE refusal (exit 2), never silently ignored. `--brain-name`
// and `--rollback` take the next token as a value, so that token is exempt
// from the scan.
const USAGE_RE = /^(--status|--dry-run|-d|--force|-h|--help|--brain-name|--apply|--rollback|--snapshots)$/;
const _brainIdx = args.indexOf('--brain-name');
const _valueIdx = _brainIdx === -1 ? -1 : _brainIdx + 1;
const _rollbackRawIdx = args.indexOf('--rollback');
const _rollbackIdx = _rollbackRawIdx === -1 ? -1 : _rollbackRawIdx + 1;
const unknownFlag = args.find((a, i) => i !== _valueIdx && i !== _rollbackIdx && /^-/.test(a) && !USAGE_RE.test(a));
const has = (flag) => args.includes(flag);

// (vant#655) `--rollback <id>`: the id is optional, and a dash-shaped token is
// never an id (it is a flag the scans above already judged).
const rollbackId = _rollbackIdx > 0 && args[_rollbackIdx] && !/^-/.test(args[_rollbackIdx])
    ? args[_rollbackIdx]
    : undefined;

function usageRefusal(message) {
    console.error('❌ ' + message);
    console.error('Usage:\n  vant migrate [--status|--snapshots] [--dry-run|-d] [--apply] [--rollback [id]]\n' +
        '               [--force] [--brain-name <name>]\n' +
        '  Exit: 0 ok · 1 runtime failure (including a corrupt layout marker on --status) · 2 usage');
    console.error('Run `vant migrate --help` for usage.');
    process.exit(2);
}

async function main() {
    // (vant#655) No args = PREVIEW a pending migration. Help only on explicit
    // -h/--help; a bare `vant migrate` printing usage instead of a plan was an
    // auto-run trap, and a bare `vant migrate` APPLYING was the trap this round
    // closes. Neither: it answers the plan and names the write flag.
    if (args.includes('-h') || args.includes('--help')) {
        console.log(`
Vant Migrate — brain layout versioning

Usage:
  vant migrate --status             Show layout version + pending migrations
  vant migrate                      Preview a pending migration (no writes)
  vant migrate --apply              Apply pending migrations (snapshot first)
  vant migrate --dry-run            Preview (same plan, said out loud)
  vant migrate --rollback [id]      Restore a snapshot byte for byte (default: newest)
  vant migrate --snapshots          List migration snapshots
  vant migrate --brain-name <name>  Name the imported brain (legacy import; default: vant)
  vant migrate --force              Keep a corrupt layout marker's bytes aside (.corrupt-<ts>) and apply

  A bare run (or --dry-run) never writes. --apply takes a verified snapshot
  under models/.snapshots/migrations/<id>/ before the first write, and --rollback
  restores it and records the reversal in that snapshot's ROLLBACK.json.

Exit: 0 ok · 1 runtime failure (a corrupt layout marker) · 2 usage

Layout target: v${migrations.LAYOUT_VERSION}
`);
        process.exit(0);
    }

    if (unknownFlag) usageRefusal('Unknown migrate option: ' + unknownFlag);
    if (args.includes('--brain-name') && (!args[_valueIdx] || /^-/.test(args[_valueIdx]))) {
        usageRefusal('--brain-name needs a value');
    }
    // Stray positional tokens used to be ignored: `vant migrate --apply stray`
    // still migrated the tree, and `--status stray` still claimed status. Only
    // --brain-name's and --rollback's values are positionals.
    const stray = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--brain-name' || a === '--rollback') {
            if (args[i + 1] !== undefined && !/^-/.test(args[i + 1])) i++;
            continue;
        }
        if (!/^-/.test(a)) stray.push(a);
    }
    if (stray.length > 0) usageRefusal('Unexpected argument: ' + stray[0]);

    // One command per run. Mixing a read command with a write flag (or two
    // commands) is ambiguous, and an ambiguous migration is not a migration.
    const commands = ['--status', '--snapshots', '--rollback'].filter(has);
    if (commands.length > 1) usageRefusal('Choose one command: ' + commands.join(' / '));
    const writeIntent = ['--apply', '--dry-run', '-d', '--force'].filter(has);
    if (commands.length === 1 && writeIntent.length > 0) {
        usageRefusal(commands[0] + ' cannot be combined with ' + writeIntent.join(' / '));
    }
    if (has('--apply') && (has('--dry-run') || has('-d'))) {
        usageRefusal('--apply cannot be combined with --dry-run');
    }
    // (vant#655) --force preserves the corrupt marker's bytes aside, which is a
    // write: it needs --apply, and it can never ride a preview (round 59).
    if (has('--force') && (has('--dry-run') || has('-d'))) {
        usageRefusal('--force cannot be combined with --dry-run (keeping the corrupt marker aside is a write)');
    }
    if (has('--force') && !has('--apply')) {
        usageRefusal('--force is a write: pair it with --apply');
    }

    // ---- snapshots: what is available to roll back to ----
    if (has('--snapshots')) {
        const list = migrations.listSnapshots();
        if (list.length === 0) {
            console.log('No migration snapshots. A snapshot is taken by `vant migrate --apply`.');
            process.exit(0);
        }
        console.log('Migration snapshots (newest first):\n');
        for (const s of list) {
            console.log('  ' + s.id + '  ' + (s.files || 0) + ' file(s), ' + (s.bytes == null ? '?' : s.bytes) + ' bytes'
                + (s.at ? '  (' + s.at + ')' : ''));
        }
        console.log('\nRoll back with: vant migrate --rollback [id]');
        process.exit(0);
    }

    // ---- rollback: restore a snapshot, byte for byte ----
    if (has('--rollback')) {
        if (args.length > (rollbackId ? 2 : 1)) usageRefusal('--rollback takes at most one snapshot id');
        const r = migrations.rollback({ id: rollbackId });
        console.log('✓ Rolled back to ' + r.id + ': ' + r.restored + ' file(s) restored, '
            + r.removed + ' removed, verified byte for byte.');
        console.log('  Receipt: ' + r.receipt + ' (the snapshot is kept as evidence).');
        process.exit(0);
    }

    const status = migrations.status();
    if (has('--status')) {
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
                console.log('     Run `vant migrate --apply` to import it — your brain is not');
                console.log('     visible to the current loader until migrated.');
                console.log('     Name it: `vant migrate --apply --brain-name <name>` (default: vant).');
            }
        }
        if (Array.isArray(status.leftBehind) && status.leftBehind.length) {
            // Two kinds of leftover, two headings: a pre-0.8.5 version tree is an
            // old shape the import never knew; a models-root directory is a place
            // the import knows and cannot claim. Each remedy stays attached to the
            // thing it fixes.
            const versionRows = status.leftBehind.filter((r) => r.kind !== 'dir');
            const dirRows = status.leftBehind.filter((r) => r.kind === 'dir');
            console.log('');
            if (versionRows.length) {
                console.log('  ⚠  OLD BRAIN DIRECTORIES THE IMPORT CANNOT READ:');
                for (const row of versionRows) {
                    console.log('     - ' + row.dir + ' (' + row.files + ' file' + (row.files === 1 ? '' : 's') + ')');
                }
                console.log('     That is the pre-0.8.5 shape (models/v<version>/ with category dirs). The');
                console.log('     layout import only knows the flat public/private shape, so these stay on');
                console.log('     disk and are not visible through the brain. Copy what you need into');
                console.log('     models/private/<brain>/ by hand, then remove the directory.');
            }
            if (dirRows.length) {
                console.log('  ⚠  DIRECTORIES AT THE MODELS ROOT THE IMPORT DOES NOT READ:');
                for (const row of dirRows) {
                    console.log('     - ' + row.dir + ' (' + row.files + ' file' + (row.files === 1 ? '' : 's') + ')');
                    console.log('       ' + (row.why || 'not a brain directory') + ' — left in place; move it into');
                    console.log('       models/private/<brain>/ yourself if it is yours.');
                }
            }
        }
        if (markerBroken) {
            console.log('');
            console.log('  ❌ Layout marker is ' + status.markerState + ' — this tree is NOT verified current.');
            console.log('     Evidence: ' + (status.evidence || []).join(', '));
            console.log('     Fix it by moving the marker aside, or run `vant migrate --apply --force`');
            console.log('     to keep its bytes as .corrupt-<ts> evidence and migrate over it.');
            process.exit(1);
        }
        process.exit(0);
    }

    // ---- migrate: preview by default, write only with --apply ----
    const apply = has('--apply');
    const dryRun = !apply || has('--dry-run') || has('-d');
    const force = has('--force');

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
    const result = await migrations.migrate({ apply, dryRun, brainName, force });

    if (result.applied.length === 0) {
        console.log('✓ Nothing to migrate — layout is up to date.');
        process.exit(0);
    }

    if (result.dryRun) {
        console.log('[DRY-RUN] Would apply:\n');
        for (const a of result.applied) {
            console.log(`  ${a.id}`);
            for (const mv of (a.plan || [])) {
                console.log(`    ${mv.from || '(new)'} → ${mv.to}`);
            }
        }
        console.log('\nNo changes made. Run `vant migrate --apply` to apply.');
        process.exit(0);
    }

    if (result.snapshot) {
        console.log('Snapshot: ' + result.snapshot.id + ' (' + result.snapshot.files + ' file(s), '
            + result.snapshot.bytes + ' bytes)');
        console.log('Roll back with: vant migrate --rollback' + '\n');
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
        console.log('   Inspect models/{public,private}/<name>/ and re-run `vant migrate --apply`.');
        if (result.snapshot) console.log('   Roll back with: vant migrate --rollback ' + result.snapshot.id);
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
