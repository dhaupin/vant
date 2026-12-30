#!/usr/bin/env node
/**
 * Vant WAL CLI — storage crash-recovery journal (prd-storage)
 *
 * Usage:
 *   vant wal --status <basePath>    Journal state (records, pending intents)
 *   vant wal --drill <basePath>     Reopen the store → replay → verify → report
 *   vant wal --reset <basePath>     Drop the journal (DANGEROUS: abandons
 *                                   pending intents — verify first)
 *
 * The drill is the recovery path end-users hit after a crash: reopen →
 * replay applies lost writes (mtime-rule idempotent) → status shows clean.
 */

const path = require('path');
const fs = require('fs');

const args = process.argv.slice(2);
const USAGE = 'Usage: vant wal --status <basePath> | --drill <basePath> | --reset <basePath> --yes';

function usageError(message) {
    if (message) console.error(message);
    console.error(USAGE);
    process.exit(2);
}

if (args.includes('-h') || args.includes('--help') || args.includes('help') || args.length === 0) {
    console.log(`Vant WAL - storage crash-recovery journal

Usage:
  vant wal --status <basePath>             Journal state (records, pending intents)
  vant wal --drill <basePath>              Reopen, replay, verify, report
  vant wal --reset <basePath> --yes        Drop the journal after confirmation

The store basePath is the root the FileStorage was constructed with
(brain stores live under models/private/<brain>).
--reset abandons pending intents. Inspect --status first; without --yes the
command refuses and exits 1.`);
    process.exit(0);
}

// Validate the whole argv before touching the filesystem: unknown flags,
// missing/extra paths and conflicting modes are usage refusals (exit 2).
let mode = null;
let baseRaw = null;
let yes = false;
for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    if (arg === '--yes') {
        if (yes) usageError('Duplicate option: --yes');
        yes = true;
        continue;
    }
    const m = /^--(status|drill|reset)(?:=(.*))?$/.exec(arg);
    if (m) {
        const nextMode = m[1];
        if (mode && mode !== nextMode) usageError('Conflicting options: --' + mode + ' and --' + nextMode + ' cannot be combined');
        if (mode === nextMode) usageError('Duplicate option: --' + nextMode);
        mode = nextMode;
        let value;
        if (m[2] !== undefined) {
            value = m[2];
        } else {
            value = args[i + 1];
            if (value !== undefined && String(value).startsWith('-')) {
                // Do not swallow a following flag as a path. Name an unknown
                // flag explicitly; a known flag means the path is missing.
                if (!/^--(?:status|drill|reset)(?:=|$)|^--yes$|^-h$|^--help$/.test(String(value))) {
                    usageError('Unknown option: ' + value);
                }
                value = undefined;
            } else if (value !== undefined) {
                i++;
            }
        }
        if (value === undefined || value === '') usageError('--' + nextMode + ' needs a basePath');
        baseRaw = String(value);
        continue;
    }
    if (arg.startsWith('-')) usageError('Unknown option: ' + arg);
    usageError('Unexpected argument: ' + arg);
}
if (!mode) usageError('Choose one: --status <basePath>, --drill <basePath>, or --reset <basePath> --yes');
if (yes && mode !== 'reset') usageError('--yes is valid only with --reset');

function resolveBase() {
    return path.resolve(baseRaw);
}

/** --drill only: opening the store IS the recovery (constructor replays). */
function openStore(base) {
    const mod = require('../lib/storage');
    const { FileStorage } = mod;
    return new FileStorage({ basePath: base, wal: true });
}

function main() {
    const base = resolveBase();

    if (!fs.existsSync(base)) {
        console.error('❌ basePath does not exist: ' + base);
        process.exit(1);
    }

    // NOTE: never construct a FileStorage for --status — the constructor
    // replays the journal (side effect). --status is a pure journal read;
    // --drill is the explicit recovery trigger.
    const mod = require('../lib/storage');

    if (mode === 'status') {
        const st = mod.getWalStatus(base);
        // (round 58) A denial is not absence and garbage is not an empty
        // journal: this printed "No WAL journal" for a chmod-000 journal and
        // `records: 0` for 58 bytes of torn lines, both exit 0.
        if (st.state === 'absent' || (!st.exists && !st.state)) {
            console.log('No WAL journal at ' + path.join(base, '.wal'));
            process.exit(0);
        }
        console.log('WAL journal: ' + path.join(base, '.wal', 'wal.log'));
        if (st.state === 'denied') {
            console.error('  ✗ journal is UNREADABLE (' + (st.reason || 'read denied') + ') — this is a DENIAL, not an empty journal.');
            console.error('  Fix the permissions/ownership before recovering; do not reset or rebuild from this view.');
            process.exit(1);
        }
        if (st.state === 'corrupt') {
            console.error('  ✗ journal is CORRUPT: ' + st.lines + ' line(s), none parseable (' + st.bytes + ' bytes).');
            console.error('  Inspect ' + path.join(base, '.wal') + ' before resetting; a reset discards whatever it held.');
            process.exit(1);
        }
        console.log('  records: ' + st.records + '  (' + st.bytes + ' bytes)');
        if (st.dropped > 0) {
            console.error('  ⚠ ' + st.dropped + ' unparseable line(s) skipped (' + st.lines + ' total) — the journal is partly corrupt.');
        }
        console.log('  pending intents: ' + st.pendingIntents);
        for (const p of st.pending) {
            console.log(`    - ${p.op} ${p.file} (${new Date(p.ts).toISOString()})`);
        }
        if (st.pendingIntents > 0) {
            console.log('\n  Reopen the store (or run --drill) to replay pending intents.');
        }
        process.exit(0);
    }

    if (mode === 'drill') {
        const before = mod.getWalStatus(base);
        // (round 58) `pendingCount()` is 0 for an unreadable journal, so the
        // drill read a denied (or garbage) journal as "nothing to recover" and
        // exited 0. The drill's job is recovery; it cannot certify a journal it
        // could not read.
        if (before.state === 'denied' || before.state === 'corrupt') {
            console.error('✗ WAL replay drill: the journal is ' + before.state.toUpperCase() +
                (before.reason ? ' (' + before.reason + ')' : '') + ' — nothing was replayed.');
            console.error('  Inspect ' + path.join(base, '.wal') + '; recovery cannot be certified from an unreadable journal.');
            process.exit(1);
        }
        const hadPending = before.exists ? before.pendingIntents : 0;
        const store = openStore(base); // constructor replays pending intents
        const after = mod.getWalStatus(base);
        // (round 17) Count what replay actually APPLIED. The old delta
        // (pending-before − pending-after) read "recovery complete" after a
        // permanently failing intent was tombstoned ABORTED: the journal was
        // clean because the intent was given up on, not because it recovered.
        const replay = store && typeof store.walReplay === 'function' ? store.walReplay() : null;
        const applied = replay && Number.isFinite(replay.replayed)
            ? replay.replayed
            : Math.max(0, hadPending - (after.exists ? after.pendingIntents : 0));
        // (round 58) replay() has always counted `denied` and `dropped`; the
        // drill ignored both, so a read-denied journal certified as clean.
        const denied = replay && Number.isFinite(replay.denied) ? replay.denied : 0;
        const droppedByReplay = replay && Number.isFinite(replay.dropped) ? replay.dropped : 0;
        console.log('WAL replay drill: ' + base);
        console.log('  pending before: ' + hadPending);
        console.log('  pending after:  ' + (after.exists ? after.pendingIntents : 0));
        console.log('  replayed:       ' + applied);
        if (droppedByReplay > 0) console.log('  dropped:        ' + droppedByReplay + ' (unparseable/invalid record(s))');
        if (denied > 0) {
            console.error('  ✗ the journal was READ DENIED during replay — recovery is not certified.');
            process.exit(1);
        }
        if (hadPending > 0 && applied === hadPending) console.log('  ✓ journal clean — recovery complete');
        else if (hadPending === 0) console.log('  ✓ nothing to recover — journal already clean');
        else console.log('  ⚠ some intents did not replay (missing blobs?) — inspect ' + path.join(base, '.wal'));
        // (round 15) The drill warned on stderr and then exited 0 — a recovery
        // drill that recovered nothing reported success to any script reading
        // the exit code. A refusal must answer like one.
        process.exit(hadPending > 0 && applied !== hadPending ? 1 : 0);
    }

    if (mode === 'reset') {
        if (!yes) {
            console.error('⚠ --reset abandons pending intents (lost writes are gone forever).');
            console.error('  Re-run with --yes to confirm, after inspecting --status.');
            process.exit(1);
        }
        const { Wal } = require('../lib/wal');
        const w = new Wal(base, { enabled: true });
        // --yes is the explicit abandon: drop even with intents pending.
        const ok = w.reset({ force: true });
        console.log(ok ? '✓ journal dropped at ' + path.join(base, '.wal') : '❌ reset failed');
        process.exit(ok ? 0 : 1);
    }

    usageError();
}

main();
