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
  vant backup restore <file>           # Restore a full horcrux/json backup
  vant backup validate <file>          # Decode + verify one artifact (exit 1 on failure)
  vant backup info <file>              # Metadata + verdict for one artifact
  vant backup list                     # List artifacts (deltas marked non-restorable)
  vant backup schedule [start|stop|status]  # Drive the backup scheduler

EXAMPLES:
  vant backup create              # horcrux when VANT_BRAIN_PASSWORD is set, else json
  VANT_BRAIN_PASSWORD=… vant backup create horcrux
  vant backup validate models/backup/backup-json-1796495715681.json
  vant backup restore models/backup/backup-horcrux-1796495715681.svg
  vant backup list
  vant backup schedule start

NOTE: an incremental backup is a DELTA against the newest full backup (its
"base"). It cannot be restored on its own — restore the full backup instead.
`);
    process.exit(0);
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
            const wanted = String(args[1] || '').toLowerCase();
            const type = ['horcrux', 'json', 'incremental'].includes(wanted)
                ? wanted
                : (process.env.VANT_BRAIN_PASSWORD ? 'horcrux' : 'json');
            if (!mod.create) {
                console.error('Error: backup module does not support create');
                process.exit(1);
            }
            const result = await mod.create({ type });
            console.log('Backup created:', result.path);
            console.log('  size:', result.size, 'bytes  format:', result.format || type);
            break;
        }
            
        case 'restore':
            const backupFile = args[1];
            if (!backupFile) {
                console.error('Usage: vant backup restore <file>');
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
            await mod.restore(backupFile);
            console.log('Restored from:', backupFile);
            break;
            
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
