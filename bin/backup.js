#!/usr/bin/env node
/**
 * Vant Backup - Brain backup and restore
 * 
 * Usage:
 *   vant backup create          # Create backup
 *   vant backup restore <file>  # Restore from backup
 *   vant backup list           # List backups
 *   vant backup schedule       # Start the real in-process backup scheduler
 */

const path = require('path');

const args = process.argv.slice(2);
const action = args[0];

// Show help
if (args.includes('--help') || args.includes('-h') || !action) {
    console.log(`
Vant Brain Backup

USAGE:
  vant backup create [type]            # Create backup (horcrux|json|incremental)
  vant backup restore <file>           # Restore a full horcrux/json backup (exit 0 only on a complete restore)
  vant backup restore --at <ts>        # Restore the nearest snapshot at or before <ts> (ISO 8601 or epoch)
  vant backup validate <file>          # Decode + verify one artifact (exit 1 on failure)
  vant backup info <file>              # Metadata + verdict for one artifact
  vant backup list                     # List artifacts (deltas marked non-restorable)
  vant backup schedule [start|stop|status]  # Drive the backup scheduler

EXAMPLES:
  vant backup create              # horcrux when VANT_BRAIN_PASSWORD is set, else json
  VANT_BRAIN_PASSWORD=… vant backup create horcrux
  vant backup validate models/backup/backup-json-1796495715681.json
  vant backup restore models/backup/backup-horcrux-1796495715681.svg
  vant backup restore --at 2026-12-01T14:02:00Z
  vant backup restore --at 2026-12-01T14:02:00Z --dry-run   # report the choice and the discard list
  vant backup list
  vant backup schedule start

NOTE: an incremental backup is a DELTA against the newest full backup (its
"base"). It cannot be restored on its own — restore the full backup instead.

EXIT STATUS: a restore exits 0 only when its verdict is "complete" — a
partial/failed/empty restore exits 1 and names what did not land.
`);
    process.exit(0);
}

// Normal backup output is quiet by default: the repeated pipeline INFO lines
// belong behind an explicit VANT_LOG_LEVEL=info, not the normal result.
require('../lib/audit').quietUnlessDetailed(false);

function usageRefusal(message) {
    console.error(message);
    console.error('Run: vant backup --help');
    process.exit(2);
}

// Validate the WHOLE argv before the backup module runs. A stray flag used
// to be ignored: `backup create bogus` silently made a default JSON backup,
// `backup restore <file> --dry-run` performed the restore, and `--at <ts>
// <file>` silently chose --at and dropped the file.
let createTypeArg = null;
function validateArgv() {
    const rest = args.slice(1);
    const isFlag = (a) => typeof a === 'string' && a.startsWith('-');
    switch (action) {
        case 'create': {
            const pos = [];
            for (let i = 0; i < rest.length; i++) {
                const a = rest[i];
                if (a === '--type') {
                    if (createTypeArg !== null) usageRefusal('backup create: --type was given more than once');
                    const value = rest[i + 1];
                    if (!value || isFlag(value)) usageRefusal('backup create: --type needs a value');
                    createTypeArg = value;
                    i++;
                    continue;
                }
                if (a.startsWith('--type=')) {
                    if (createTypeArg !== null) usageRefusal('backup create: --type was given more than once');
                    if (!a.slice('--type='.length).trim()) usageRefusal('backup create: --type needs a value');
                    createTypeArg = a.slice('--type='.length);
                    continue;
                }
                if (isFlag(a)) usageRefusal('backup create: unknown option ' + a);
                pos.push(a);
            }
            if (pos.length > 1) usageRefusal('backup create takes at most one type');
            if (createTypeArg !== null && pos.length > 0) usageRefusal('backup create: use either <type> or --type <type>, not both');
            const chosen = createTypeArg !== null ? createTypeArg : pos[0];
            if (chosen !== undefined && !['horcrux', 'json', 'incremental'].includes(chosen.toLowerCase())) {
                usageRefusal('backup create: unknown type "' + chosen + '" (expected horcrux, json or incremental)');
            }
            break;
        }
        case 'restore': {
            let atSet = false;
            let dryRun = false;
            const pos = [];
            for (let i = 0; i < rest.length; i++) {
                const a = rest[i];
                if (a === '--dry-run') { dryRun = true; continue; }
                if (a === '--at') {
                    if (atSet) usageRefusal('backup restore: --at was given more than once');
                    const value = rest[i + 1];
                    if (!value || isFlag(value)) usageRefusal('backup restore: --at needs a timestamp');
                    atSet = true;
                    i++;
                    continue;
                }
                if (a.startsWith('--at=')) {
                    if (atSet) usageRefusal('backup restore: --at was given more than once');
                    if (!a.slice('--at='.length).trim()) usageRefusal('backup restore: --at needs a timestamp');
                    atSet = true;
                    continue;
                }
                if (isFlag(a)) usageRefusal('backup restore: unknown option ' + a);
                pos.push(a);
            }
            if (dryRun && !atSet) usageRefusal('backup restore: --dry-run is only supported with --at <ts>');
            if (atSet && pos.length > 0) usageRefusal('backup restore: use either <file> or --at <ts>, not both');
            if (!atSet && pos.length !== 1) usageRefusal('Usage: vant backup restore <file> | vant backup restore --at <ts>');
            break;
        }
        case 'validate':
        case 'info': {
            const bad = rest.find(isFlag);
            if (bad) usageRefusal('backup ' + action + ': unknown option ' + bad);
            if (rest.length !== 1) usageRefusal('Usage: vant backup ' + action + ' <file>');
            break;
        }
        case 'list': {
            const bad = rest.find(isFlag);
            if (bad) usageRefusal('backup list: unknown option ' + bad);
            if (rest.length > 0) usageRefusal('backup list takes no arguments');
            break;
        }
        case 'schedule': {
            const bad = rest.find(isFlag);
            if (bad) usageRefusal('backup schedule: unknown option ' + bad);
            if (rest.length > 1) usageRefusal('backup schedule takes at most one action');
            if (rest.length === 1 && !['start', 'stop', 'status'].includes(rest[0].toLowerCase())) {
                usageRefusal('Usage: vant backup schedule [start|stop|status]');
            }
            break;
        }
        default:
            break;
    }
}

// Lazy-load backup module
let backup = null;
function getBackup() {
    if (!backup) {
        try { backup = require('../lib/backup'); } catch(e) {}
    }
    return backup;
}

async function main() {
    validateArgv();
    const mod = getBackup();
    
    if (!mod) {
        console.error('Backup module not available');
        process.exit(1);
    }
    
    switch (action) {
        case 'create': {
            // (round 14) this called mod.create() with NO outputPath, which the
            // module refuses ('outputPath is required for horcrux backups') —
            // the one verb the help text documents had never produced a file.
            // The module now defaults to a timestamped artifact under the
            // scheduler's backup dir; an explicit type is honoured.
            // (round 14, review) Defaulting to horcrux made the documented verb
            // still fail on a fresh install: horcrux REQUIRES a password. The
            // scheduler's own watchdog already carries the law — horcrux when
            // VANT_BRAIN_PASSWORD is set, plain json otherwise ("an unencrypted
            // json beats a loss"). Same rule at the door.
            const wanted = String(createTypeArg !== null ? createTypeArg : (args[1] || '')).toLowerCase();
            const type = ['horcrux', 'json', 'incremental'].includes(wanted)
                ? wanted
                : (process.env.VANT_BRAIN_PASSWORD ? 'horcrux' : 'json');
            if (!mod.create) {
                console.error('Error: backup module does not support create');
                process.exit(1);
            }
            const result = await mod.create({ type, quiet: true });
            console.log('Backup created:', result.path);
            console.log('  size:', result.size, 'bytes  format:', result.format || type);
            break;
        }
            
        case 'restore': {
            // (vant#590) Point-in-time form: `restore --at <ts>` picks the
            // nearest restorable snapshot at or before the timestamp, names
            // every snapshot it will discard, and then runs the same restore
            // path as a file argument.
            const atEq = args.find((a) => a.startsWith('--at='));
            const atIdx = args.indexOf('--at');
            const at = atEq ? atEq.slice('--at='.length) : (atIdx >= 0 ? args[atIdx + 1] : null);
            let backupFile = args[1];
            let result = null;
            if (at) {
                if (!mod.restoreAt) {
                    console.error('Error: backup module does not support --at');
                    process.exit(1);
                }
                const pitr = await mod.restoreAt(at, { dryRun: args.includes('--dry-run') });
                console.log('Snapshot at or before:', new Date(pitr.snapshot.timestamp).toISOString(), '—', path.basename(pitr.snapshot.path));
                console.log('  digest:', pitr.snapshot.digest || '(unavailable)');
                console.log('  verified:', pitr.snapshot.verified ? 'yes' : 'no');
                console.log('  discarded:', pitr.discarded.length + (pitr.discarded.length === 1 ? ' snapshot' : ' snapshots') + ' newer than ' + pitr.at);
                for (const d of pitr.discarded) {
                    console.log('    - ' + path.basename(d.path) + '  ' + new Date(d.timestamp).toISOString() + (d.restorable ? '' : '  [delta]'));
                }
                if (pitr.dryRun) {
                    console.log('  dry run: nothing restored');
                    break;
                }
                backupFile = pitr.snapshot.path;
                result = pitr.verdict;
            } else {
                if (!backupFile || backupFile.startsWith('--')) {
                    console.error('Usage: vant backup restore <file> | vant backup restore --at <ts>');
                    process.exit(2);
                }
                // (pass 24) lib/backup.restore was never exported — this used to
                // print 'Restoring from: X' and exit 0 doing nothing. Fail loudly
                // if the module can't restore; report AFTER success, and let
                // main().catch surface validation/decoding failures.
                if (!mod.restore) {
                    console.error('Error: backup module does not support restore');
                    process.exit(1);
                }
                result = await mod.restore(backupFile);
            }
            // (round 43) The restore answer is a VERDICT, not a formality.
            // lib/transform.restore has returned `verdict` (complete|partial|
            // failed|empty), `refused[]` and `brainFiles` since round 41 —
            // exactly because it used to report success while every write was
            // denied. This CLI ignored all of it: measured with read scopes
            // only, it printed 'Restored from:' and exited like a success
            // while the one brain file was refused. Report what landed, name
            // what did not, and let the exit status BE the verdict (house
            // contract: refusal 1).
            const restored = result && Array.isArray(result.restored) ? result.restored : [];
            const refused = result && Array.isArray(result.refused) ? result.refused : [];
            const errors = result && Array.isArray(result.errors) ? result.errors : [];
            const verdict = result && result.verdict ? result.verdict : 'complete';
            const files = result && result.brainFiles ? result.brainFiles : null;

            console.log('Restored from:', backupFile);
            console.log('  verdict:', verdict);
            console.log('  restored:', restored.length ? restored.join(', ') : '(nothing)');
            if (files) {
                console.log('  brain files: ' + files.landed + '/' + files.declared + ' landed' +
                    (files.refused ? ', ' + files.refused + ' refused' : ''));
            }
            if (refused.length) {
                console.error('  Refused ' + refused.length + ' brain file(s):');
                for (const r of refused) console.error('    ' + r.brain + '/' + r.path + ' — ' + r.error);
            }
            if (errors.length) {
                // The verdict is the headline; these are its reasons. A failure
                // in one section must be readable without re-running with debug.
                const shown = errors.slice(0, 5).map((e) => Object.entries(e).map(([k, v]) => k + ': ' + v).join(' '));
                for (const line of shown) console.error('  error: ' + line);
                if (errors.length > shown.length) console.error('  … ' + (errors.length - shown.length) + ' more error(s)');
            }
            if (verdict === 'complete') break;
            if (verdict === 'empty') {
                console.error('Nothing was restored: this artifact carries no restorable sections.');
                process.exit(1);
            }
            console.error(verdict === 'partial'
                ? '⚠ Partial restore — some state did not land (NOT a clean restore).'
                : '✗ Restore failed — no state landed.');
            process.exit(1);
            break; // unreachable (process.exit), but no-fallthrough is a gate
        }
            
        case 'validate': {
            // (round 14c) the module has had validate() all along and the CLI
            // never exposed it — the one check an operator wants before a
            // restore. The exit code carries the verdict (a script reads it);
            // a delta answers a typed "not a backup" rather than a decode error.
            const file = args[1];
            if (!file) { console.error('Usage: vant backup validate <file>'); process.exit(2); }
            const verdict = await mod.validate(file);
            const ok = !!(verdict && verdict.valid !== false);
            console.log('Validation: ' + (ok ? 'PASS' : 'FAIL'));
            if (verdict) {
                if (verdict.code) console.log('  code: ' + verdict.code);
                if (verdict.error) console.log('  error: ' + verdict.error);
                if (verdict.version) console.log('  version: ' + verdict.version);
                if (verdict.timestamp) console.log('  timestamp: ' + new Date(Number(verdict.timestamp)).toISOString());
                if (verdict.restorable === false) console.log('  restorable: no');
            }
            process.exit(ok ? 0 : 1);
            break; // unreachable (process.exit), but no-fallthrough is a gate
        }

        case 'info': {
            const file = args[1];
            if (!file) { console.error('Usage: vant backup info <file>'); process.exit(2); }
            const detail = await mod.info(file);
            for (const [key, value] of Object.entries(detail || {})) {
                if (value === undefined) continue;
                console.log('  ' + key + ': ' + (value instanceof Date ? value.toISOString() : value));
            }
            process.exit(detail && detail.valid !== false && !detail.error ? 0 : 1);
            break; // unreachable (process.exit), but no-fallthrough is a gate
        }

        case 'list': {
            // (round 14) three answers to "where are the backups": this listed
            // <repo>/backups, the scheduler wrote models/models/backup, and
            // `create` wrote nothing at all. One index now — the module's
            // disk-backed list() over the resolved backup dir.
            const rows = mod.list();
            if (!rows.length) { console.log('No backups found'); break; }
            console.log('Available backups:');
            for (const b of rows) {
                const where = b.filepath || b.path;
                const flag = b.restorable === false ? '  [delta — not restorable]' : '';
                console.log(` - ${path.basename(where)}  ${b.size} bytes  ${new Date(b.timestamp).toISOString()}  (${b.type})${flag}`);
            }
            break;
        }
            
        case 'schedule': {
            // (pass 23 census) this was a silent stub — printed 'Scheduling'
            // and did nothing. (pass 189) REAL PLUMBING EXISTS now:
            // lib/backup.js's BackupScheduler registers the daily/weekly
            // backup jobs with lib/cron.js (and the nature entropy trigger),
            // so the CLI drives THAT instead of printing a cron recipe.
            // Note: like every CLI run this is its own process — 'start'
            // schedules jobs into that process; a long-running runtime
            // should call lib/backup.start() at boot, or run the scheduler
            // via cron driving `vant backup create`.
            const sub = (args[1] || 'status').toLowerCase();
            const scheduler = mod.getInstance && mod.getInstance();
            if (sub === 'start') {
                const sched = mod.start();
                console.log('Backup scheduler started in this process.');
                console.log('  Registered jobs:');
                for (const s of sched.config.schedules) {
                    console.log(`    ${s.id}: cron ${s.cron} (keep ${s.retention})`);
                }
                console.log('  Keep-alive: this process stays alive running the schedules.');
                await new Promise(() => {}); // hold the process for the cron jobs
            } else if (sub === 'stop') {
                mod.stop();
                console.log('Backup scheduler stopped.');
            } else if (sub === 'status') {
                const jobs = scheduler && scheduler._jobs ? [...scheduler._jobs.keys()] : [];
                console.log('Backup scheduler:');
                console.log('  type: in-process BackupScheduler (lib/backup.js)');
                console.log('  jobs defined (daily/weekly): ' + (scheduler && scheduler.config ? scheduler.config.schedules.map(s => `${s.id} ${s.cron}`).join(', ') : 'n/a'));
                console.log('  jobs registered in THIS process: ' + (jobs.length ? jobs.join(', ') : 'none (start first)'));
                console.log('  backups dir: ' + (scheduler && scheduler.backupDir ? scheduler.backupDir() : 'n/a'));
            } else {
                console.error('Usage: vant backup schedule [start|stop|status]');
                process.exit(2);
            }
        }
        break;

        default:
            console.error('Unknown action:', action);
            console.error('Run: vant backup --help');
            process.exit(2);
    }
}

main().catch(err => {
    console.error('Error:', err.message);
    process.exit(1);
});
