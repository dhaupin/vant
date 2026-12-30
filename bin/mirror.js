#!/usr/bin/env node
/**
 * Vant Mirror CLI — storage replication (prd-storage)
 *
 * Usage:
 *   vant mirror --status [--base <path>] [--mirror <path>...]   Replication config + stats
 *   vant mirror --verify <mirrorPath> [--base <path>]           Drift report (match/missing/differing/extra)
 *   vant mirror --resync [--base <path>] [--mirror <path>...]   Full primary → mirror sync
 *
 * Mirror sources (combined): --mirror flags + VANT_STORAGE_MIRROR env
 * (path.delimiter-separated). The base store defaults to the current working directory.
 */

const path = require('path');
const fs = require('fs');
const mod = require('../lib/storage');

const args = process.argv.slice(2);
const USAGE = 'Usage: vant mirror --status | --verify <mirrorPath> | --resync';

function usageError(message) {
    if (message) console.error(message);
    console.error(USAGE);
    process.exit(2);
}

if (args.includes('-h') || args.includes('--help') || args.length === 0) {
    console.log(`Vant Mirror — storage replication (prd-storage)

Usage:
  vant mirror --status [--base <path>] [--mirror <path>...]   Replication config + stats
  vant mirror --verify <mirrorPath> [--base <path>]           Drift report
  vant mirror --resync [--base <path>] [--mirror <path>...]   Full primary → mirror sync

Mirror sources combine: --mirror flags + VANT_STORAGE_MIRROR env
(${path.delimiter}-separated). Base store defaults to the current working directory.`);
    process.exit(0);
}

// Parse the whole argv before opening the store. Unknown flags, missing values
// and conflicting modes are usage refusals (exit 2) and run no read or write.
let mode = null;
let baseArg = null;
let verifyTarget = null;
const mirrorArgs = [];
function takeValue(name, arg, i) {
    if (arg === name) {
        const next = args[i + 1];
        if (next === undefined || next === '' || String(next).startsWith('-')) {
            usageError(name + ' needs a path');
        }
        return { value: String(next), nextIndex: i + 1 };
    }
    const value = arg.slice(name.length + 1);
    if (value === '' || value.startsWith('-')) usageError(name + ' needs a path');
    return { value, nextIndex: i };
}
function setMode(next) {
    if (mode && mode !== next) usageError('Conflicting options: --' + mode + ' and --' + next + ' cannot be combined');
    if (mode === next) usageError('Duplicate option: --' + next);
    mode = next;
}
for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    if (arg === '--status') {
        setMode('status');
    } else if (arg === '--resync') {
        setMode('resync');
    } else if (arg === '--verify' || arg.startsWith('--verify=')) {
        setMode('verify');
        const { value, nextIndex } = takeValue('--verify', arg, i);
        verifyTarget = value;
        i = nextIndex;
    } else if (arg === '--base' || arg.startsWith('--base=')) {
        const { value, nextIndex } = takeValue('--base', arg, i);
        if (baseArg !== null) usageError('--base may be given only once');
        baseArg = value;
        i = nextIndex;
    } else if (arg === '--mirror' || arg.startsWith('--mirror=')) {
        const { value, nextIndex } = takeValue('--mirror', arg, i);
        mirrorArgs.push(value);
        i = nextIndex;
    } else if (arg.startsWith('-')) {
        usageError('Unknown option: ' + arg);
    } else {
        usageError('Unexpected argument: ' + arg);
    }
}
if (!mode) usageError('Choose one: --status, --verify <mirrorPath>, or --resync');

function openPrimary() {
    const base = path.resolve(baseArg || process.cwd());
    if (!fs.existsSync(base)) {
        console.error('❌ base store does not exist: ' + base);
        process.exit(1);
    }
    const mirrors = [...mirrorArgs];
    if (process.env.VANT_STORAGE_MIRROR) {
        mirrors.push(...process.env.VANT_STORAGE_MIRROR.split(path.delimiter).filter(Boolean));
    }
    return { base, store: new mod.FileStorage({ basePath: base, mirror: mirrors.map(m => path.resolve(m)) }) };
}

function main() {
    if (mode === 'status') {
        const { base, store } = openPrimary();
        const st = store.getReplicationStatus();
        console.log('Primary store: ' + base);
        console.log('  replication: ' + (st.enabled ? 'ENABLED' : 'disabled (no mirrors configured)'));
        for (const m of st.mirrors) console.log('  mirror: ' + m);
        console.log('  per-op stats: writes=' + st.stats.writes + ' deletes=' + st.stats.deletes + ' errors=' + st.stats.errors);
        process.exit(0);
    }

    if (mode === 'verify') {
        const { base, store } = openPrimary();
        const v = store.verifyMirror(verifyTarget);
        console.log('Drift report: ' + base + '  ⇄  ' + v.basePath);
        console.log('  matching:  ' + v.match);
        console.log('  missing:   ' + v.missing.length + (v.missing.length ? '\n    - ' + v.missing.slice(0, 20).join('\n    - ') : ''));
        console.log('  differing: ' + v.differing.length + (v.differing.length ? '\n    - ' + v.differing.slice(0, 20).join('\n    - ') : ''));
        console.log('  extra:     ' + v.extra.length + (v.extra.length ? '\n    - ' + v.extra.slice(0, 20).join('\n    - ') : ''));
        const clean = v.missing.length + v.differing.length + v.extra.length === 0;
        console.log(clean ? '  ✓ mirrors in sync' : '  ⚠ drift detected — run `vant mirror --resync` to heal');
        process.exit(clean ? 0 : 1);
    }

    if (mode === 'resync') {
        const { base, store } = openPrimary();
        const only = mirrorArgs.length ? path.resolve(mirrorArgs[0]) : undefined;
        const r = store.replicateAll(only);
        console.log('Resync: ' + base + ' → ' + r.mirrors.length + ' mirror(s), ' + r.files + ' file(s) scanned');
        for (const m of r.mirrors) {
            console.log('  ' + m.basePath + ': written=' + m.written + ' deleted=' + m.deleted + ' errors=' + m.errors);
        }
        process.exit(r.mirrors.some(m => m.errors > 0) ? 1 : 0);
    }

    usageError();
}

main();
