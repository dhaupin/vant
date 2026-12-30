#!/usr/bin/env node
/**
 * Vant Clean CLI
 * Unified cleanup for logs, tmp, cache, and prune
 * 
 * Usage:
 *   vant clean                   # Clean everything
 *   vant clean --dry-run        # Preview without changes
 *   vant clean logs             # Clean logs only
 *   vant clean tmp              # Clean tmp only
 *   vant clean cache            # Clean cache only
 *   vant clean prune            # Run prune only
 *   vant clean all              # Clean everything
 *   vant clean --setup-cron     # Schedule in-process clean jobs
 */

const args = process.argv.slice(2);
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../lib/config');

// (1b) Capability gates — CLI writes route through lib/gate.js, the one
// policy owner (round 63). The old probe read the STATIC sandbox verdict
// (false on a fresh install) and "self-granted" by calling setCapabilities,
// which flips the process into enforcement mode just to get its own write
// through; a module that failed to load read as "no sandbox" and allowed;
// and the refusal was a bare Error with no code. gate.requireCapability keeps
// the documented first-run posture (an untouched stub allows with one
// advisory) and refuses an explicitly locked-down host with a typed code.
function _checkWrite() {
    try {
        require('../lib/gate').requireCapability('canWrite', { scope: 'clean-cli', operation: 'clean' });
    } catch (e) {
        const code = (e && e.code) || 'CAPABILITY_NOT_ALLOWED';
        console.error('[clean] refused (' + code + '): ' + ((e && e.message) || e));
        process.exit(1);
    }
}

// Handle cron setup commands early
// (R4-F6, #194) Jobs now use cron's OWN interval grammar ("24h", "1h")
// via lib/cron.add — the local parseCronToMs cron-expression fork
// ("0 3 * * *") is gone; the two paths and the docs now speak ONE model:
// intervals in-process, real crontab entries for fixed system-time
// schedules. These slots are in-process (not persisted), like every
// scheduler the lib ships.
// ONE list for setup AND removal: the two used to drift (setup minted
// `daily-tmp-clean`, removal cancelled `weekly-tmp-clean`), so --remove-cron
// left the tmp job scheduled while printing a clean removal.
const CLEAN_CRON_JOBS = [
    { spec: '24h', cmd: 'vant clean prune', name: 'daily-prune' },
    { spec: '1h', cmd: 'vant clean cache', name: 'hourly-cache-clean' },
    { spec: '24h', cmd: 'vant clean logs', name: 'daily-log-clean' },
    { spec: '24h', cmd: 'vant clean tmp', name: 'daily-tmp-clean' }
];

// (T1062 + wave v17) The flag surface is checked BEFORE the early cron doors:
// those doors used to bypass the unknown-flag scan, so `clean --setup-cron
// --bogus` scheduled jobs and `--setup-cron --remove-cron` silently chose the
// first action. One target, one cron action, no stray tokens.
const KNOWN_FLAGS = new Set([
    '--auto', '--dry-run', '--force', '--help', '--install', '--list', '--list-cron',
    '--remove-cron', '--setup-cron', '--uninstall', '--verbose',
    '-a', '-d', '-f', '-h', '-v'
]);
const unknownFlags = args.filter((a) => a.startsWith('-') && !KNOWN_FLAGS.has(a));
if (unknownFlags.length > 0) {
    console.error('[clean] unknown flag: ' + unknownFlags.join(', '));
    console.error('  run `vant clean --help` for the accepted flags (nothing was cleaned)');
    process.exit(2);
}
const targets = args.filter(a => !a.startsWith('-'));

if (args.includes('-h') || args.includes('--help')) {
    console.log(`
Vant Clean CLI - Unified cleanup

Usage:
  vant clean                       Clean logs, tmp, cache, prune, and marked scratch brains using config settings
  vant clean --dry-run            Preview without making changes (alias: -d)
  vant clean --verbose            Show extra detail (alias: -v)
  vant clean logs                 Clean log files only
  vant clean tmp                  Clean temp files only
  vant clean cache                Clean cache only
  vant clean prune                Run prune only
  vant clean brains               Reap MARKED scratch brains (tests/demos)
  vant clean all                  Clean everything
  vant clean --setup-cron         Schedule clean jobs in this process (alias: --install)
  vant clean --remove-cron        Remove clean jobs from this process (alias: --uninstall)
  vant clean --list-cron          List clean jobs in this process (alias: --list)

Config (env):
  VANT_CLEAN_LOGS=true           Enable log cleaning (default: true)
  VANT_CLEAN_TMP=true            Enable tmp cleaning (default: true)
  VANT_CLEAN_CACHE=true          Enable cache cleaning (default: true)
  VANT_CLEAN_MAX_LOG_MB=10       Max log file size MB
  VANT_CLEAN_MAX_LOG_AGE_DAYS=7  Max log age in days
  VANT_CLEAN_TMP_AGE_HOURS=24    Max temp file age in hours
`);
    process.exit(0);
}

const cronActions = [
    args.includes('--setup-cron') || args.includes('--install') ? 'setup' : null,
    args.includes('--remove-cron') || args.includes('--uninstall') ? 'remove' : null,
    args.includes('--list-cron') || args.includes('--list') ? 'list' : null
].filter(Boolean);
if (cronActions.length > 1) {
    console.error('[clean] choose one cron action: ' + cronActions.join(' / ') + ' (nothing was cleaned)');
    console.error('  Run `vant clean --help` for usage.');
    process.exit(2);
}
if (cronActions.length === 1 && targets.length > 0) {
    console.error('[clean] cron flags take no target: ' + targets[0] + ' (nothing was cleaned)');
    console.error('  Run `vant clean --help` for usage.');
    process.exit(2);
}
if (cronActions.length === 1) {
    const conflicts = args.filter((a) => ['--dry-run', '-d', '--force', '-f', '--auto', '-a'].includes(a));
    if (conflicts.length > 0) {
        console.error('[clean] ' + cronActions[0] + ' cannot be combined with ' + conflicts.join(' / ') + ' (nothing was cleaned)');
        console.error('  Run `vant clean --help` for usage.');
        process.exit(2);
    }
}
if (targets.length > 1) {
    console.error('[clean] choose one target: ' + targets.join(' ') + ' (nothing was cleaned)');
    console.error('  Run `vant clean --help` for usage.');
    process.exit(2);
}

if (args.includes('--setup-cron') || args.includes('--install')) {
    const cron = require('../lib/cron');
    console.log('Setting up auto-clean jobs (this process, interval schedulers)...\n');
    let failed = 0;
    for (const job of CLEAN_CRON_JOBS) {
        try {
            const existing = cron.list().find(j => j.id === job.name);
            if (existing) console.log(`  [SKIP] ${job.name} (exists)`);
            else {
                cron.schedule({
                    id: job.name,
                    handler: () => console.log(`[CLEAN] Running: ${job.cmd}`),
                    interval: _intervalSpecToMs(job.spec),
                    enabled: true
                });
                console.log(`  [ADD] ${job.name}: every ${job.spec}`);
            }
        } catch (e) {
            failed++;
            console.log(`  [ERROR] ${job.name}: ${e.message}`);
        }
    }
    if (failed) {
        console.log(`\n✗ ${failed} job(s) failed to schedule. Note: these are in-process scheduler slots (not persisted across restarts).`);
        process.exit(1);
    }
    console.log('\n✓ Done. Note: these are in-process scheduler slots (not persisted across restarts). For durable schedules, put the clean command in a real crontab entry.');
    process.exit(0);
}

// (R4-F6) Interval-spec resolver (shared grammar with lib/cron _specToMs).
function _intervalSpecToMs(spec) {
    const s = String(spec).trim();
    const m = s.match(/^(\d+)([smh])$/);
    if (m) {
        const n = parseInt(m[1], 10);
        if (n < 1) return 60000;
        return m[2] === 's' ? n * 1000 : m[2] === 'm' ? n * 60000 : n * 3600000;
    }
    return 3600000; // fallback: hourly
}

if (args.includes('--remove-cron') || args.includes('--uninstall')) {
    const cron = require('../lib/cron');
    console.log('Removing auto-clean cron jobs...\n');
    let failed = 0;
    for (const job of CLEAN_CRON_JOBS) {
        // cron.cancel answers a BOOLEAN (false = nothing was scheduled) and does
        // not throw for an absent id, so the verdict is the return value, not a catch.
        try {
            console.log(cron.cancel(job.name) ? `  [REMOVE] ${job.name}` : `  [SKIP] ${job.name} (not scheduled)`);
        } catch (e) {
            failed++;
            console.log(`  [ERROR] ${job.name}: ${e.message}`);
        }
    }
    if (failed) {
        console.log(`\n✗ ${failed} job(s) could not be removed.`);
        process.exit(1);
    }
    console.log('\n✓ Done.');
    process.exit(0);
}

if (args.includes('--list-cron') || args.includes('--list')) {
    const cron = require('../lib/cron');
    const jobs = cron.list().filter(j => j.name?.includes('prune') || j.name?.includes('cache') || j.name?.includes('log') || j.name?.includes('tmp') || j.cmd?.includes('vant clean'));
    console.log('Auto-Clean Cron Jobs:\n');
    if (jobs.length === 0) console.log('  None configured. Run "vant clean --setup-cron".\n');
    else jobs.forEach(j => console.log(`  ${j.name}: ${j.spec} → ${j.cmd}\n`));
    process.exit(0);
}

// Parse flags
const flags = {
    dryRun: args.includes('--dry-run') || args.includes('-d'),
    force: args.includes('--force') || args.includes('-f'),
    auto: args.includes('--auto') || args.includes('-a'),
    verbose: args.includes('--verbose') || args.includes('-v')
};

function log(msg) {
    if (flags.verbose || !flags.dryRun) {
        console.log(msg);
    }
}

function dry(msg) {
    if (flags.dryRun) {
        console.log('[DRY-RUN] ' + msg);
    } else {
        log(msg);
    }
}

// Clean log files
async function cleanLogs() {
    const maxSize = config.get('clean.maxLogSize', 10) * 1024 * 1024;
    const maxAge = config.get('clean.maxLogAge', 7); // days
    
    if (!config.get('clean.logs', true)) {
        log('Log cleaning disabled in config');
        return { cleaned: 0, skipped: 0 };
    }
    
    let cleaned = 0;
    let skipped = 0;
    const now = Date.now();
    const maxAgeMs = maxAge * 24 * 60 * 60 * 1000;
    
    // NOTE (fs→storage census): cleanLogs targets vant.log/vant.log.old at
    // the repo root — process logs, not models-data. Stay-on-fs by design
    // (prd-storage.md): no security chain applies to the app's own logs.
    // 
    // NOTE: cleanTmp targets OS-level dirs (.agent_tmp, tmp, and the OS temp
    // dir) — outside the storage tree, so stay-on-fs per prd-storage.md.
    // lib/tmp.js's store-backed spaces (models/tmp-space/*) are the
    // storage-managed tmp: use `vant clean` + lib/tmp clear() for those.
    // (R4-F2, #194) `logFile` was a refactor orphan — never declared since
    // the migration-era rewrite, so EVERY clean run that reached this loop
    // crashed with plain `logFile is not defined`. The census note above is
    // the source of truth: the process logs live at the repo root.
    const logFile = 'vant.log';
    if (fs.existsSync(logFile)) {
        const stats = fs.statSync(logFile);
        
        // Check size
        if (stats.size > maxSize) {
            dry(`Log file ${logFile} exceeds ${maxSize / 1024 / 1024}MB (${(stats.size / 1024 / 1024).toFixed(1)}MB)`);
            if (!flags.dryRun) {
                // Rotate: rename to vant.log.old
                const oldLog = 'vant.log.old';
                if (fs.existsSync(oldLog)) fs.unlinkSync(oldLog);
                fs.renameSync(logFile, oldLog);
                // Create new empty log
                fs.writeFileSync(logFile, '');
                cleaned++;
            }
        }
        
        // Check age
        const age = now - stats.mtimeMs;
        if (age > maxAgeMs) {
            dry(`Log file ${logFile} older than ${maxAge} days`);
            if (!flags.dryRun) {
                fs.unlinkSync(logFile);
                cleaned++;
            }
        }
        skipped++;
    }
    
    // Clean vant.log.old
    if (fs.existsSync('vant.log.old')) {
        dry('Removing vant.log.old');
        if (!flags.dryRun) {
            fs.unlinkSync('vant.log.old');
            cleaned++;
        }
    }
    
    return { cleaned, skipped };
}

// Clean tmp files
async function cleanTmp() {
    if (!config.get('clean.tmp', true)) {
        log('Tmp cleaning disabled in config');
        return { cleaned: 0, skipped: 0 };
    }

    let cleaned = 0;
    let skipped = 0;
    const now = Date.now();
    const ageMs = config.get('clean.tmpAgeHours', 24) * 60 * 60 * 1000;

    // Project-local scratch dirs belong to this tree: sweep them whole.
    for (const dir of ['.agent_tmp', 'tmp']) {
        if (!fs.existsSync(dir)) continue;

        try {
            const files = fs.readdirSync(dir);
            for (const file of files) {
                const filePath = path.join(dir, file);
                try {
                    const stats = fs.statSync(filePath);
                    if (stats.isFile()) {
                        dry(`Would remove tmp: ${filePath}`);
                        if (!flags.dryRun) {
                            fs.unlinkSync(filePath);
                            cleaned++;
                        }
                    } else if (stats.isDirectory()) {
                        // Skip directories for safety
                        skipped++;
                    }
                } catch (e) {
                    // Skip inaccessible files
                    skipped++;
                }
            }
        } catch (e) {
            // Skip inaccessible directories
            skipped++;
        }
    }

    // The OS temp dir is SHARED with every other process on the host, so only
    // entries this project owns are candidates, and only once they are older
    // than the retention window: a fresh vant- file may belong to a live vant
    // process, and a file without the prefix was never ours to delete.
    const osTmp = os.tmpdir();
    try {
        for (const file of fs.readdirSync(osTmp)) {
            if (!file.startsWith('vant-')) {
                skipped++;
                continue;
            }
            const filePath = path.join(osTmp, file);
            try {
                const stats = fs.statSync(filePath);
                if (!stats.isFile() || now - stats.mtimeMs < ageMs) {
                    skipped++;
                    continue;
                }
                dry(`Would remove tmp: ${filePath}`);
                if (!flags.dryRun) {
                    fs.unlinkSync(filePath);
                    cleaned++;
                }
            } catch (e) {
                skipped++;
            }
        }
    } catch (e) {
        skipped++;
    }

    // (T1037 follow-up) The atomic-write crash residue. `atomicWriteFile`
    // writes `.<basename>.<uuid>.tmp` beside its target and renames it onto the
    // target; a SIGKILL between the write and the rename leaves the temp behind
    // (documented in lib/primitives.js) and NOTHING else ever removes it, so a
    // crashed run leaves hidden files in docs/ and models/ forever - three were
    // found in docs/ during round 317, left by an interrupted docs-build.
    //
    // The match is the primitive's own shape (a v4 uuid between the dots), so a
    // user's `.foo.tmp` is never touched, and the age gate keeps a temp that a
    // LIVE write is holding right now.
    const installRoot = path.resolve(__dirname, '..');
    // The mutex dir name comes from lib/lock (callers classify, never build a
    // lock path); a literal here reads as a second formula to the lock audit.
    const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', '.agent_tmp',
        require(path.join(__dirname, '..', 'lib', 'lock')).LOCK_DIR]);
    const ATOMIC_TEMP = /^\..+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
    const walkTemps = (dir, depth) => {
        if (depth > 6) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!SKIP_DIRS.has(entry.name)) walkTemps(full, depth + 1);
                continue;
            }
            if (!entry.isFile() || !ATOMIC_TEMP.test(entry.name)) continue;
            try {
                const stats = fs.statSync(full);
                if (now - stats.mtimeMs < ageMs) { skipped++; continue; }
                dry(`Would remove stale write temp: ${full}`);
                if (!flags.dryRun) { fs.unlinkSync(full); cleaned++; }
            } catch (e) {
                skipped++;
            }
        }
    };
    walkTemps(installRoot, 0);

    return { cleaned, skipped };
}

// Clean cache
async function cleanCache() {
    if (!config.get('clean.cache', true)) {
        log('Cache cleaning disabled in config');
        return { cleaned: 0, skipped: 0 };
    }
    
    let cleaned = 0;
    
    // Clean cache files in models/
    const cacheFiles = [
        '.cache.json',
        'cache.json',
        '.search-index.json',
        '.vector-index.json'
    ];
    
    // (fs→storage migration) models/ cache files are models-data: delete
    // through FileStorage so the sandbox + vaf security chain gates every
    // unlink. Other cache locations stay raw by design.
    let store = null;
    function _cacheStore() {
        if (!store) {
            const Storage = require('../lib/storage');
            store = new Storage.FileStorage({ basePath: path.resolve('models') });
        }
        return store;
    }
    
    for (const cacheFile of cacheFiles) {
        dry(`Removing cache: models/${cacheFile}`);
        if (!flags.dryRun) {
            try {
                if (_cacheStore().delete(cacheFile)) cleaned++;
            } catch (e) {
                if (flags.verbose) log(`Cache delete blocked for ${cacheFile}: ${e.message}`);
            }
        }
    }
    
    return { cleaned, skipped: 0 };
}

// Run prune
async function runPrune() {
    dry('Running prune...');
    
    try {
        const prune = require('../lib/prune');
        
        const result = await prune.prune({ 
            dryRun: flags.dryRun,
            userCtx: { userId: 'cli-clean', permissions: ['write'] }
        });
        
        // (round-13) prune() answers a FLAT stats object (staleRemoved /
        // fluffRemoved / kept); `stats.pruned` never existed, so the summary
        // said "Pruned: 0" while files were deleted.
        const st = (result && result.stats) || result || {};
        const errors = Array.isArray(st.errors) ? st.errors.slice() : [];
        for (const err of errors) console.error('  [ERROR] prune: ' + err);
        return {
            cleaned: (Number(st.staleRemoved) || 0) + (Number(st.fluffRemoved) || 0),
            skipped: Number(st.kept) || 0,
            errors
        };
    } catch (e) {
        console.error('  [ERROR] prune: ' + e.message);
        return { cleaned: 0, skipped: 0, errors: [e.message] };
    }
}

/**
 * (T1056) Reap the harness's throwaway brains.
 *
 * `tests/scratch-brain.js` and `tests/run-all.js` mint a brain per suite and
 * reap it on exit - but a SIGKILLed suite, a killed CI job or a crashed
 * `node tests/x.test.js` leaves the directory behind forever, and nothing in
 * the product ever removed one. Measured on a working tree before this round:
 * 31 brain directories under models/private, none of them the operator's.
 *
 * The MARKER is the only signal. The house law (round "brain-pin-safety") is
 * explicit: scratch-ness is a file the harness writes, never a name pattern the
 * product infers - `pin-*` could be a real brain, and deleting by name is how a
 * cleanup eats an operator's memory. So an unmarked directory survives whatever
 * it is called, and every skip is reported with its reason.
 *
 * Two refusals beyond the marker: the ACTIVE brain is never reaped (a marked
 * brain can be pinned with VANT_BRAIN or be the current pointer), and neither is
 * a brain the STACK names - reaping one would leave models/state.json pointing
 * at a directory that no longer exists (the dangling-pointer law, #112).
 */
async function cleanBrains() {
    const brain = require('../lib/brain');
    const modelsRoot = path.resolve(__dirname, '..', 'models');
    const roots = [path.join(modelsRoot, 'private'), path.join(modelsRoot, 'public')];

    let active = null;
    try { active = brain.getCurrentBrain(); } catch (e) { active = null; }
    const envPinned = process.env.VANT_BRAIN && process.env.VANT_BRAIN !== '1' ? process.env.VANT_BRAIN : null;
    let stack = [];
    try { stack = (brain.getStack && brain.getStack()) || []; } catch (e) { stack = []; }

    let cleaned = 0;
    let skipped = 0;
    for (const root of roots) {
        let entries;
        try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { continue; }
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const name = entry.name;
            const dir = path.join(root, name);
            const marked = fs.existsSync(path.join(dir, '.vant-scratch'));
            if (!marked) {
                skipped++;
                if (flags.verbose) console.log(`  [KEEP] ${name} (${path.basename(root)}): not a scratch brain`);
                continue;
            }
            if (name === active || name === envPinned) {
                skipped++;
                console.log(`  [KEEP] ${name}: the active brain`);
                continue;
            }
            if (stack.indexOf(name) !== -1) {
                skipped++;
                console.log(`  [KEEP] ${name}: the stack names it (switch away first)`);
                continue;
            }
            dry(`Reaping scratch brain ${name} (${path.basename(root)})`);
            if (!flags.dryRun) {
                try { fs.rmSync(dir, { recursive: true, force: true }); cleaned++; }
                catch (e) { skipped++; console.log(`  [ERROR] ${name}: ${e.message}`); }
            } else {
                cleaned++;
            }
        }
    }
    return { cleaned, skipped };
}

// The target set is CLOSED. A mistyped verb used to print the banner, clean
// nothing and exit 0 - the verdict-surface class (a refusal must not answer 0),
// which is the same shape `vant config`/`vant prune` were fixed for.
const CLEAN_TARGETS = ['all', 'logs', 'tmp', 'cache', 'prune', 'brains'];

// Main
async function run() {
    const target = targets[0] || 'all';
    if (CLEAN_TARGETS.indexOf(target) === -1) {
        console.error(`[clean] unknown target: ${target}`);
        console.error(`  valid targets: ${CLEAN_TARGETS.join(', ')}`);
        console.error('  Run `vant clean --help` for usage.');
        process.exit(2);
    }
    
    console.log('╔══════════════════════════════════════════╗');
    console.log('║         Vant Clean                      ║');
    console.log('╚══════════════════════════════════════════╝');
    
    // (1b) destructive ops require write capability — checked AFTER the
    // banner so smoke/usage output is visible; refusal still precedes any
    // deletion. Dry-run stays ungated.
    if (!flags.dryRun) _checkWrite();
    
    if (flags.dryRun) {
        console.log('[DRY-RUN MODE - No changes will be made]\n');
    }
    
    let totalCleaned = 0;
    let totalSkipped = 0;
    
    if (target === 'all' || target === 'logs') {
        console.log('\n--- Cleaning Logs ---');
        const result = await cleanLogs();
        console.log(`  Cleaned: ${result.cleaned}, Skipped: ${result.skipped}`);
        totalCleaned += result.cleaned;
        totalSkipped += result.skipped;
    }
    
    if (target === 'all' || target === 'tmp') {
        console.log('\n--- Cleaning Tmp ---');
        const result = await cleanTmp();
        console.log(`  Cleaned: ${result.cleaned}, Skipped: ${result.skipped}`);
        totalCleaned += result.cleaned;
        totalSkipped += result.skipped;
    }
    
    if (target === 'all' || target === 'cache') {
        console.log('\n--- Cleaning Cache ---');
        const result = await cleanCache();
        console.log(`  Cleaned: ${result.cleaned}`);
        totalCleaned += result.cleaned;
    }
    
    if (target === 'all' || target === 'brains') {
        console.log('\n--- Reaping Scratch Brains ---');
        const result = await cleanBrains();
        console.log(`  Reaped: ${result.cleaned}, Kept: ${result.skipped}`);
        totalCleaned += result.cleaned;
        totalSkipped += result.skipped;
    }

    if (target === 'all' || target === 'prune') {
        console.log('\n--- Running Prune ---');
        const result = await runPrune();
        console.log(`  Pruned: ${result.cleaned}, Kept: ${result.skipped}`);
        totalCleaned += result.cleaned;
        if (result.errors && result.errors.length > 0) process.exitCode = 1;
    }
    
    console.log('\n╔══════════════════════════════════════════╗');
    console.log('║  Results                                 ║');
    console.log('╚══════════════════════════════════════════╝');
    console.log(`  Total cleaned: ${totalCleaned}`);
    console.log(`  Total skipped: ${totalSkipped}`);
    
    if (flags.dryRun) {
        console.log('\n[DRY-RUN COMPLETE - No changes made]');
        console.log('Run without --dry-run to apply changes');
    }
}

run().catch(e => {
    console.error('Error:', e.message);
    process.exit(1);
});
