#!/usr/bin/env node
/**
 * Vant Prune CLI
 * Clean up old/stale brain files
 * 
 * All args should have both long (--arg) and short (-a) forms.
 * 
 * Usage:
 *   vant prune -h|--help
 *   vant prune -d|--dry-run [-f|--force]
 *   vant prune -D|--daemon
 *   vant prune -s|--stats
 *   vant prune -l|--list
 */

const args = process.argv.slice(2);

function help() {
    console.log(`
Vant Prune CLI

Usage: vant prune [options]

Options:
  -h, --help         Show this help
  -d, --dry-run      Preview without making changes (always wins)
  -f, --force        Run for real (a plain run is a preview unless prune.autoClean is true)
  -D, --daemon       Run the cleanup loop in the foreground
  -s, --stats        Show prune statistics
  -l, --list         List prunable files
  --stale-days=<n>   Age threshold in days (default: prune.staleDays, 90)
  --interval=<ms>    Loop interval in ms (default: 86400000)
  --no-fluff         --list only: skip the fluff check
  --all-brains       Also scan every other private brain (default: the active
                     brain only; models/public is never in scope)
  --verbose          Loop: log every tick

Environment:
  VANT_PRUNE_STALE_DAYS   Age threshold in days (default: 90)
  VANT_PRUNE_AUTO_CLEAN   Set true to run without --force (default: false)

Examples:
  vant prune --dry-run
  vant prune --list
  vant prune --force
  vant prune --stats
  vant prune --daemon --interval=21600000
`);
}

// -h/--help wins anywhere on the command line
if (args.includes('-h') || args.includes('--help')) {
    help();
    process.exit(0);
}

const fs = require('fs');
const path = require('path');
const prune = require('../lib/prune');
const config = require('../lib/config');

const command = args[0];

// Refuse unknown options and bad numeric values before any scan or delete.
// `--stale-days=-5` was accepted and made every file stale; `--stale-days=abc`
// and `--interval=abc` silently fell back to the default. `0` stays a real
// value for --stale-days (everything older than today).
const PRUNE_KNOWN_FLAGS = new Set([
    '-h', '--help', '-d', '--dry-run', '-f', '--force', '-D', '--daemon',
    '-s', '--stats', '-l', '--list', '--no-fluff', '--all-brains', '--verbose',
    '--stale-days', '--interval'
]);
for (const a of args) {
    if (a === '--stale-days' || a === '--interval') {
        console.error(`[Prune] ${a} needs a value (example: ${a}=${a === '--interval' ? '86400000' : '30'})`);
        console.error('Run `vant prune --help` for usage.');
        process.exit(2);
    } else if (a.startsWith('--stale-days=')) {
        const raw = a.slice('--stale-days='.length);
        const n = Number(raw);
        if (raw.trim() === '' || !Number.isFinite(n) || n < 0) {
            console.error(`[Prune] --stale-days must be a number of days, 0 or more (got ${JSON.stringify(raw)})`);
            console.error('Run `vant prune --help` for usage.');
            process.exit(2);
        }
    } else if (a.startsWith('--interval=')) {
        const raw = a.slice('--interval='.length);
        const n = Number(raw);
        if (raw.trim() === '' || !Number.isSafeInteger(n) || n <= 0) {
            console.error(`[Prune] --interval must be a positive whole number of milliseconds (got ${JSON.stringify(raw)})`);
            console.error('Run `vant prune --help` for usage.');
            process.exit(2);
        }
    } else if (a.startsWith('-') && !PRUNE_KNOWN_FLAGS.has(a)) {
        console.error(`[Prune] Unknown option: ${a}`);
        console.error('Usage: vant prune [--dry-run] [--force] [--stale-days=<n>] [--list] [--stats]');
        process.exit(2);
    }
}
// Flag-mode runs take no positional tokens; `prune help` is the only bare word
// accepted (and then it takes nothing else). `prune --force stray` used to run
// a real prune and silently drop `stray`.
const _positionals = args.filter((a) => !a.startsWith('-'));
if (command === 'help' && args.length > 1) {
    console.error('[Prune] help takes no extra arguments: ' + _positionals.slice(1).join(' '));
    process.exit(2);
}
if ((!command || command.startsWith('-')) && _positionals.length > 0) {
    console.error('[Prune] Unexpected argument: ' + _positionals[0]);
    process.exit(2);
}

function _has(argv, ...names) { return names.some((n) => argv.includes(n)); }

// '--stale-days=30' -> 30; a bare '--stale-days' -> true; absent -> null.
// The old parser sliced a fixed offset off the raw token, so the documented
// '--stale-days=30' became '=30' -> NaN -> silently the 90-day default, and
// the daemon's '-D=' alias was read as a stale-days value.
function _numArg(argv, name) {
    const hit = argv.find((a) => a === name || a.startsWith(name + '='));
    if (!hit) return null;
    // (round-13) A BARE flag used to answer `true`, and `Number(true) === 1`
    // made `--stale-days` with no value mean "one day old" — a destructive
    // default behind a typo. Absent value = the documented default (90).
    if (hit === name) return null;
    const n = Number(String(hit.slice(name.length + 1)).trim());
    return Number.isFinite(n) ? n : null;
}

/**
 * Run prune operation
 */
async function runPrune(argv) {
    const dryRunFlag = _has(argv, '--dry-run', '-d');
    const force = _has(argv, '--force', '-f');
    // `prune.autoClean` is the operator's "clean without asking" switch;
    // without it a plain run stays a preview, exactly as before.
    const autoClean = config.get('prune.autoClean', false) === true;
    const staleDays = _numArg(argv, '--stale-days');

    const options = {
        // The safety flag always wins: a run that says --dry-run never writes.
        dryRun: dryRunFlag ? true : !(force || autoClean),
        staleDays,
        removeFluff: true,
        // Other private brains are OPT-IN: the default scope is the active
        // brain, the one the caller named. models/public is never in scope.
        allBrains: _has(argv, '--all-brains'),
        // CLI user - in production this would come from auth
        userCtx: { role: 'admin', id: 'cli-user' }
    };

    if (options.dryRun) {
        console.log('[Prune] DRY RUN - No changes will be made');
    }
    
    try {
        const stats = await prune.prune(options);
        
        console.log('\n[Prune] Results:');
        // (this round) the brain-aware scan reports WHICH brains it walked, and
        // an empty scan names its reason instead of a bare clean bill.
        console.log(`  Brain: ${stats.brain}`);
        console.log(`  Brains scanned: ${(stats.brainsScanned || []).join(', ') || '(none)'}`);
        if (stats.brainsSkipped && stats.brainsSkipped.length) {
            console.log(`  Brains out of scope: ${stats.brainsSkipped.join(', ')} (--all-brains)`);
        }
        if (stats.note) console.log(`  Nothing to scan: ${stats.note}`);
        console.log(`  Files scanned: ${stats.filesScanned}`);
        // (round-13) A dry run used to print the same "Stale removed" /
        // "Fluff removed" numbers as a real delete while removing nothing.
        if (stats.wouldRemove) console.log(`  Would remove: ${stats.wouldRemove}`);
        console.log(`  Stale removed: ${stats.staleRemoved}`);
        console.log(`  Fluff removed: ${stats.fluffRemoved}`);
        console.log(`  Kept: ${stats.kept}`);
        console.log(`  LTC entries: ${stats.ltcEntries}`);
        if (Array.isArray(stats.removed) && stats.removed.length) {
            console.log(`  Removed: ${stats.removed.join(', ')}`);
        }
        
        if (stats.errors.length > 0) {
            console.log('\n[Prune] Errors:');
            stats.errors.forEach(e => console.log(`  - ${e}`));
            process.exitCode = 1;
        }
    } catch (e) {
        console.error(`[Prune] Error: ${e.message}`);
        process.exit(1);
    }
}

/**
 * Show prune statistics
 */
function showStats() {
    const stats = prune.getStats();
    
    if (!stats.operations || stats.operations.length === 0) {
        console.log('[Prune] No prune operations recorded');
        return;
    }
    
    const recent = stats.operations.slice(-10);
    console.log('[Prune] Recent operations:');
    
    recent.forEach(op => {
        console.log(`\n${op.date}`);
        if (op.dryRun) console.log('  DRY RUN');
        console.log(`  Scanned: ${op.stats.filesScanned}`);
        console.log(`  Removed: ${op.stats.staleRemoved + op.stats.fluffRemoved}`);
        console.log(`  Kept: ${op.stats.kept}`);
    });
}

/**
 * List prunable files
 */
function listPrunable(argv) {
    const staleDays = _numArg(argv, '--stale-days');
    const noFluff = _has(argv, '--no-fluff');

    // scanPrunable is the SAME walk prune() runs, plus the evidence the old
    // list could not give: which brains were walked, how many category dirs
    // were found, and why an empty answer is empty. The count it prints is the
    // engine's count, by construction - there is one scan.
    const detail = prune.scanPrunable({
        staleDays,
        removeFluff: !noFluff,
        allBrains: _has(argv, '--all-brains')
    });
    const files = detail.files;

    console.log(`[Prune] Brains scanned: ${detail.brains.join(', ') || '(none)'}`);
    if (detail.brainsSkipped.length) {
        console.log(`[Prune] Brains out of scope: ${detail.brainsSkipped.join(', ')} (--all-brains)`);
    }

    if (files.length === 0) {
        console.log('[Prune] No prunable files found');
        if (detail.note) console.log(`  why: ${detail.note}`);
        return;
    }

    console.log(`[Prune] Prunable files (${files.length}):`);
    files.forEach(f => console.log(`  - ${f}`));
}

/**
 * Run daemon mode
 */
async function runDaemon(argv) {
    const iv = _numArg(argv, '--interval');
    const interval = typeof iv === 'number' ? iv : 24 * 60 * 60 * 1000; // 24h default
    const staleDays = _numArg(argv, '--stale-days'); // null -> lib/config default
    const verbose = _has(argv, '--verbose');
    
    console.log(`[Prune] Daemon started, interval: ${interval / (1000 * 60 * 60)} hours`);
    
    async function tick() {
        try {
            const stats = await prune.prune({
                staleDays,
                removeFluff: true,
                // lib/prune fail-closes without a userCtx; the daemon runs
                // under its own admin identity, same as a CLI operator
                userCtx: { role: 'admin', id: 'prune-daemon' }
            });
            
            if (verbose || stats.staleRemoved > 0 || stats.fluffRemoved > 0) {
                console.log(`[Prune] ${new Date().toISOString()}`);
                console.log(`  Removed: ${stats.staleRemoved + stats.fluffRemoved}`);
                console.log(`  LTC entries: ${stats.ltcEntries}`);
            }
        } catch (e) {
            console.error(`[Prune] Error: ${e.message}`);
        }
    }
    
    // Run immediately then on interval
    await tick();
    setInterval(tick, interval);
}

// Main
// The dispatcher used to hand each handler `args.slice(1)` - dropping the
// very flag the handler then looked for. So `--force` was a dry run and
// `--dry-run --force` was a REAL prune: the safety flag was inverted by
// argument order. Handlers now receive the full argv.
async function main() {
    switch (command) {
        case '--dry-run': case '-d':
        case '--force': case '-f':
            await runPrune(args);
            break;
        case '--stats': case '-s':
            showStats();
            break;
        case '--list': case '-l':
            listPrunable(args);
            break;
        case '--daemon': case '-D':
            await runDaemon(args);
            break;
        case 'help':
        case '--help':
        case '-h':
            help();
            break;
        default:
            if (!command || command.startsWith('-')) {
                await runPrune(args);
            } else {
                help();
                process.exit(2);
            }
    }
}

main().catch(e => {
    console.error(`Error: ${e.message}`);
    process.exit(1);
});