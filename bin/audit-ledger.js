#!/usr/bin/env node
/**
 * Vant Audit Ledger Inspector (pass 118, post-PRD #6a)
 *
 * The pass-113 ledger cap rotates trimmed entries into
 * models/audit-rotate/audit-<ts>.json (BARE JSON ARRAYS). This CLI makes
 * that archive queryable; every field it prints comes from lib/audit.js
 * listArchives()/readArchive() — nothing invented.
 *
 * USAGE:
 *   vant audit-ledger                  # list archives (summary table)
 *   vant audit-ledger --all            # dump every archived entry (JSON)
 *   vant audit-ledger <file>           # dump one archive, e.g. audit-1770.json
 *   vant audit-ledger --action <name>  # filter by action substring (with --all)
 *   vant audit-ledger --limit N        # newest N of the match set
 *   vant audit-ledger --json           # machine-readable list output
 */

const args = process.argv.slice(2);
const audit = require('../lib/audit');

const USAGE = 'Usage: vant audit-ledger [--all|<audit-N.json>] [--action <substr>] [--limit <n>] [--json]';

function usageError(msg) {
    console.error('audit-ledger: ' + msg);
    console.error(USAGE);
    process.exit(2);
}

if (args.includes('-h') || args.includes('--help') || args[0] === 'help') {
    console.log(`
Vant Audit Ledger Inspector - models/audit-rotate/ archive

Usage:
  vant audit-ledger                  List archives (summary)
  vant audit-ledger --json           Machine-readable archive list
  vant audit-ledger --all            Dump all archived entries (JSON array)
  vant audit-ledger <audit-N.json>   Dump one archive (JSON array)
  vant audit-ledger --all --action fatal --limit 20
                                     Filter + newest-N

Read-only. Every field comes from audit.listArchives()/readArchive().
`);
    process.exit(0);
}

// Parse the WHOLE argv before reading or listing: a flag is never ignored and
// an invalid value is a usage error (exit 2), not a silent default.
let fileArg = null;
let action = null;
let limit = null;
let wantAll = false;
let jsonOut = false;

for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    if (arg === '--all') { wantAll = true; continue; }
    if (arg === '--json') { jsonOut = true; continue; }

    if (arg === '--action' || arg.startsWith('--action=')) {
        let val;
        if (arg === '--action') {
            if (i + 1 >= args.length || String(args[i + 1]).startsWith('-')) {
                usageError('--action needs a non-empty substring value');
            }
            val = String(args[++i]);
        } else {
            val = arg.slice('--action='.length);
        }
        if (val === '') usageError('--action needs a non-empty substring value');
        action = val;
        continue;
    }

    if (arg === '--limit' || arg.startsWith('--limit=')) {
        let raw;
        if (arg === '--limit') {
            if (i + 1 >= args.length) usageError('--limit needs a positive whole number');
            raw = String(args[++i]);
        } else {
            raw = arg.slice('--limit='.length);
        }
        if (!/^[0-9]+$/.test(raw) || Number(raw) < 1 || !Number.isSafeInteger(Number(raw))) {
            usageError('--limit needs a positive whole number (got ' + JSON.stringify(raw) + ')');
        }
        limit = Number(raw);
        continue;
    }

    if (arg.startsWith('-')) usageError('unknown option: ' + arg);

    // One positional archive name (audit-<digits>.json), never anything else.
    if (fileArg !== null) usageError('only one archive name is allowed');
    if (!/^audit-[0-9]+\.json$/.test(arg)) usageError('invalid archive name: ' + arg);
    fileArg = arg;
}

if (fileArg && wantAll) usageError('choose either --all or one archive name, not both');
if ((action !== null || limit !== null) && !fileArg && !wantAll) {
    usageError('--action and --limit need --all or one archive name');
}

try {
    if (fileArg || wantAll) {
        const { entries, total, skipped, complete } = audit.readArchive(fileArg, { action, limit });
        const skippedRows = Array.isArray(skipped) ? skipped : [];
        const isComplete = complete !== false && skippedRows.length === 0;
        console.log(JSON.stringify({
            file: fileArg || null,
            total,
            returned: entries.length,
            complete: isComplete,
            skipped: skippedRows,
            entries
        }, null, 2));
        if (!isComplete) {
            const names = skippedRows.map((s) => (s && (s.file || s.error)) || String(s)).filter(Boolean);
            console.error('audit-ledger: unreadable archive(s): ' + (names.join(', ') || 'incomplete read'));
            process.exit(1);
        }
        process.exit(0);
    }

    const archives = audit.listArchives();
    // `--json` first: the EMPTY list is the common case (a fresh install, or a
    // tree a prune just cleaned), and a machine mode that answers prose there
    // makes JSON.parse fail exactly when nothing is wrong.
    if (jsonOut) {
        console.log(JSON.stringify(archives, null, 2));
        process.exit(0);
    }
    if (archives.length === 0) {
        console.log('No audit archives (models/audit-rotate/ is empty or absent).');
        process.exit(0);
    }
    console.log('Audit ledger archives (models/audit-rotate/):\n');
    let totalEntries = 0, totalBytes = 0;
    for (const a of archives) {
        totalEntries += a.entries > 0 ? a.entries : 0;
        totalBytes += a.bytes;
        if (a.entries < 0) {
            console.log(`  ${a.file}  UNREADABLE (${a.error})`);
        } else {
            console.log(`  ${a.file}  ${a.entries} entries  ${(a.bytes / 1024).toFixed(1)} KB  ${a.first || '?'} → ${a.last || '?'}`);
        }
    }
    console.log(`\n  total: ${archives.length} archive(s), ${totalEntries} entries, ${(totalBytes / 1024).toFixed(1)} KB`);
    process.exit(0);
} catch (e) {
    console.error('audit-ledger: ' + e.message);
    process.exit(e.code === 'E_INVALID_ARCHIVE' ? 2 : 1);
}
