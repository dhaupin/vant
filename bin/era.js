#!/usr/bin/env node
/**
 * Vant Era CLI — the resumable incarnation ledger (issues #177/#178 Phase 2).
 *
 * Usage (via `vant era`):
 *   vant era start <intent>     Open a new era (one at a time)
 *   vant era                    Alias of `current`
 *   vant era current [--json]   Show the open era (or typed absence)
 *   vant era close [--next "sentence"] [--json]
 *                               Close + archive the era with a signed rollup
 *   vant era list [--json]      List archived rollups (integrity-checked)
 *   vant era verify <id-prefix> Re-verify an archived rollup's checksum
 *
 * Exit codes: 0 ok · 1 typed lib error · 2 usage.
 */

const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const cmd = args[0];
const USAGE = 'Usage: vant era <start <intent>|current [--json]|close [--next "<sentence>"] [--json]|list [--json]|verify <id-prefix>>';
const HINT = 'Run `vant era --help` for usage.';

if (cmd === '-h' || cmd === '--help') {
    console.log(`
Vant Era — resumable incarnation ledger

Usage:
  vant era start <intent>          Open a new era (one at a time)
  vant era [current] [--json]      Show the open era (or typed absence)
  vant era close [--next "…"] [--json]
                                   Close + archive with a signed rollup
  vant era list [--json]           List archived rollups (integrity-checked)
  vant era verify <id-prefix>      Re-verify an archived rollup's checksum

The subscriber folds bus events (escrow, agents, forum, …) into the OPEN
era automatically — no era open means everything stays a no-op.
`);
    process.exit(0);
}

rejectUnknownFlags(args, ['-h', '--help', '--json', '--next'], USAGE, HINT);
for (let i = 0; i < args.length; i++) {
    if (args[i] === '--next') {
        const v = args[++i];
        if (v === undefined || String(v).startsWith('-')) refuseUsage('--next needs a sentence.', USAGE, HINT);
    } else if (String(args[i]).startsWith('--next=')) {
        refuseUsage('Use --next "<sentence>" (space form).', USAGE, HINT);
    }
}
const ERA_CMDS = new Set(['start', 'current', 'close', 'list', 'verify']);
const _eraCmd = cmd || 'current';
if (!ERA_CMDS.has(_eraCmd)) refuseUsage('Unknown era verb: ' + cmd, USAGE, HINT);
const _eraRaw = args.slice(1);
const _eraPos = [];
for (let i = 0; i < _eraRaw.length; i++) {
    const a = String(_eraRaw[i]);
    if (a === '--next') { i++; continue; }
    if (a === '--json') continue;
    if (a.startsWith('-')) refuseUsage('Unknown option: ' + a, USAGE, HINT);
    _eraPos.push(a);
}
if (_eraCmd === 'current' && _eraPos.length > 0) refuseUsage('Unexpected argument: ' + _eraPos[0], 'Usage: vant era current [--json]', HINT);
if (_eraCmd === 'list' && _eraPos.length > 0) refuseUsage('Unexpected argument: ' + _eraPos[0], 'Usage: vant era list [--json]', HINT);
if (_eraCmd === 'close' && _eraPos.length > 0) refuseUsage('Unexpected argument: ' + _eraPos[0], 'Usage: vant era close [--next "<sentence>"] [--json]', HINT);
if (_eraCmd === 'start' && _eraPos.length === 0) refuseUsage('Missing intent.', 'Usage: vant era start <intent>', HINT);
if (_eraCmd === 'verify' && _eraPos.length === 0) refuseUsage('Missing id prefix.', 'Usage: vant era verify <id-prefix>', HINT);

const era = require('../lib/era');

const wantJson = args.includes('--json');

function printEra(e) {
    console.log('Era ID:      ' + e.id);
    console.log('Intent:      ' + e.intent);
    console.log('Opened:      ' + new Date(e.startedAt).toISOString());
    console.log('Closed:      ' + (e.closedAt ? new Date(e.closedAt).toISOString() : '(open)'));
    if (e.next) console.log('Next:        ' + e.next);
    if (e.checksum) console.log('Checksum:    ' + e.checksum);
    for (const f of ['threads', 'spend', 'social', 'stones', 'memory']) {
        const v = e[f];
        if (Array.isArray(v)) console.log('  ' + f + ':       ' + v.length + ' line-items');
        else if (v && typeof v === 'object') {
            console.log('  ' + f + ':       ' + v.count + ' (compacted' + (v.overflow ? ', OVERFLOWED — counts may be lower than observed' : '') + ')');
            for (const [t, n] of Object.entries(v.byType || {})) console.log('    ' + t + ' ×' + n);
        }
    }
}

function nextHint(_id) {
    console.log('');
    console.log('Next steps:');
    console.log('  • Do your work — subscribed bus events fold in automatically.');
    console.log('  • vant era close --next "what the next wake must do first"');
    console.log('  • vant horcrux refresh   (carries the rollup\'s `next` into the boot stone)');
}

async function run() {
    switch (cmd) {
        case undefined:
        case 'current': {
            const c = era.current();
            if (!c.open) {
                if (wantJson) console.log(JSON.stringify({ open: false }, null, 2));
                else console.log('No era is open. Start one: vant era start "<why this wake exists>"');
                process.exit(0);
            }
            if (wantJson) console.log(JSON.stringify({ open: true, era: c.era, integrity: c.integrity }, null, 2));
            else {
                printEra(c.era);
                console.log('Integrity:   ' + (c.integrity ? 'OK (checksum matches)' : 'DRIFTED — last write may have been torn'));
            }
            process.exit(0);
            break;
        }
        case 'start': {
            if (args.includes('--next')) refuseUsage('--next is only valid with close.', 'Usage: vant era start <intent>', HINT);
            const intent = args.slice(1).filter(a => !a.startsWith('-')).join(' ');
            if (!intent) refuseUsage('Missing intent.', 'Usage: vant era start <intent>', HINT);
            const r = await era.start(intent);
            if (!r.ok) {
                console.error('era: ' + (r.error || 'failed'));
                if (wantJson) console.error(JSON.stringify(r, null, 2));
                process.exit(r.code === 'E_ERA_ALREADY_OPEN' ? 1 : 1);
            }
            if (wantJson) console.log(JSON.stringify(r, null, 2));
            else {
                console.log('Era opened: ' + r.era.id);
                console.log('Intent: ' + r.era.intent);
                nextHint(r.era.id);
            }
            process.exit(0);
            break;
        }
        case 'close': {
            const nextIdx = args.indexOf('--next');
            const next = nextIdx !== -1 && args[nextIdx + 1] ? args[nextIdx + 1] : undefined;
            const extras = args.slice(1).filter((a, i, arr) => a !== '--next' && a !== '--json' && !(i > 0 && arr[i - 1] === '--next'));
            if (extras.length > 0) refuseUsage('Unexpected argument: ' + extras[0], 'Usage: vant era close [--next "<sentence>"] [--json]', HINT);
            const r = await era.close({ next });
            if (!r.ok) { console.error('era: ' + (r.error || 'failed')); process.exit(1); }
            if (wantJson) console.log(JSON.stringify(r, null, 2));
            else {
                console.log('Era closed: ' + r.rollup.id);
                console.log('Rollup archived to: ' + r.archiveFile + ' (checksum signed, vant era verify <id>)');
                if (r.rollup.next) console.log('Next: ' + r.rollup.next);
                console.log('');
                console.log('Reminder: vant horcrux refresh regenerates the boot stone —');
                console.log('the next wake inherits `next` as its boot prompt (the #175 hook).');
            }
            process.exit(0);
            break;
        }
        case 'list': {
            if (args.slice(1).some((a) => a !== '--json')) refuseUsage('Unexpected option for list (only --json is valid).', 'Usage: vant era list [--json]', HINT);
            const rows = era.list();
            if (wantJson) console.log(JSON.stringify(rows, null, 2));
            else if (rows.length === 0) console.log('No archived eras yet.');
            else {
                console.log('Archived eras (' + rows.length + '):');
                for (const row of rows) {
                    console.log('  ' + row.id.slice(0, 18) + '  ' + (row.closedAt ? new Date(row.closedAt).toISOString().slice(0, 16) : '?') + '  "' + String(row.intent).slice(0, 50) + '"' + (row.next ? '  → next: ' + String(row.next).slice(0, 40) : '') + (row.integrity ? '' : '  ✗ DRIFTED'));
                }
            }
            process.exit(0);
            break;
        }
        case 'verify': {
            if (args.includes('--next')) refuseUsage('--next is only valid with close.', 'Usage: vant era verify <id-prefix>', HINT);
            const id = args.slice(1).filter(a => !a.startsWith('-')).join(' ').trim();
            if (!id) refuseUsage('Missing id prefix.', 'Usage: vant era verify <id-prefix>', HINT);
            const r = era.verify(id);
            if (!r.ok) { console.error('era: ' + (r.error || 'failed')); process.exit(2); }
            if (wantJson) console.log(JSON.stringify(r, null, 2));
            else console.log((r.match ? '✓ checksum MATCHES: ' : '✗ checksum DRIFTED: ') + r.id);
            process.exit(r.match ? 0 : 1);
            break;
        }
        default:
            refuseUsage('Unknown era verb: ' + cmd + ' (try: start | current | close | list | verify)', USAGE, HINT);
    }
}

run().catch(e => {
    console.error('era: ' + (e && e.message || e));
    process.exit(1);
});
