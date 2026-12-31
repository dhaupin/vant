#!/usr/bin/env node
/**
 * Vant Memory - CLI operations
 * Unified memory API with sandbox + RLS security
 *
 * Usage:
 *   vant memory state <key> <value>   # Store state
 *   vant memory recall <key>          # Get state
 *   vant memory learn <key> <content> # Learn document
 *   vant memory query <key>           # Query document
 *   vant memory address <data>        # Store at geometric address
 *   vant memory locate <barcode>      # Locate by barcode
 *   vant memory resolve <key>         # List a conflict, or keep one side
 *   vant memory recover [--all] [--json]  # Recover interrupted checked learn writes
 *   vant memory list                  # Show stats
 *   vant memory clear                 # Clear semantic rows, state rows, learned documents and caches
 */

// A token that starts with `-` is a FLAG, never a value (T1050):
// `vant <verb> --typo` used to write garbage into a durable record.
const _pos = require('../lib/cli-args').positionals;
const _isFlag = require('../lib/cli-args').isFlag;
// T1239-VANT-ASRSW: normal memory output is quiet by default; pipeline INFO
// diagnostics stay hidden behind an explicit VANT_LOG_LEVEL or config level.
require('../lib/audit').quietUnlessDetailed(false);
const args = process.argv.slice(2);
const action = args[0];

// Show help
if (args.includes('--help') || args.includes('-h') || action === 'help' || !action) {
    console.log(`
Vant Memory - Unified memory CLI

USAGE:
  vant memory state <key> <value>   Store state (key-value, TTL cache)
  vant memory recall <key>          Get state
  vant memory learn <key> <content> Learn document
  vant memory query <key>           Query document
  vant memory address <data>        Store at geometric address (NSC9)
  vant memory locate <barcode>     Locate by barcode (NSC9)
  vant memory resolve <key>         List both sides of a conflict
  vant memory resolve <key> --keep current|attempted|merged [--value <json>]
                                    Resolve a refused write (recorded in the audit chain)
  vant memory recover [--all] [--json]
                                    Recover checked learn writes interrupted by process death
                                    (completes when the document landed, rolls the revision back otherwise)
                                    --all scans every brain under the models tree, sorted by name
  vant memory provenance <id|key>   Show where a row came from (source, trust, session)
  vant memory distrust <pattern> [--by <who>]  Quarantine rows by source (glob, * allowed)
  vant memory list                  Show stats
  vant memory clear                 Clear semantic rows, state rows, learned documents and caches
                                    (system brain folders and geometric addresses stay untouched)

RESOLVE OPTIONS:
  --expect-rev <n>   The revision you read (the one your refused write named)
  --attempted <json> The refused value, shown as the other side
  --value <json>     The value to write for --keep attempted|merged
  --by <who>         Who resolved it (default: $VANT_AGENT, else 'operator')
  --reason <text>    Why this side was kept (recorded with the decision)

RESOLVE EXIT CODES:
  0  resolved, or no conflict    1  refused (absent or tombstoned row)
  2  usage                       3  E_MEMORY_CONFLICT (--expect-rev no longer matches)

SECURITY:
  All operations are secured via sandbox + RLS

EXAMPLES:
  vant memory state session-id abc123
  vant memory recall session-id
  vant memory learn notes "Remember to call mom"
  vant memory query notes
  vant memory address '{"note": "test"}'
  vant memory locate 1-12345-67890-5
  vant memory provenance 9f3c1a2b4d5e6f70
  vant memory distrust 'web:*.example' --by operator

PROVENANCE:
  A write from an untrusted source is QUARANTINED: it stays readable, and it
  cannot authorise an action (E_TAINT_AUTHORITY). "distrust" widens that by
  source, for rows already stored and for later writes.
  vant memory resolve invoice:4421 --expect-rev 2 --attempted '{"body":"draft"}'
  vant memory resolve invoice:4421 --keep current --by operator --reason "the stored version is reviewed"
`);
    process.exit(0);
}

// Lazy-load memory module
let _memory = null;
function getMemory() {
    if (!_memory) {
        try {
            _memory = require('../lib/memory');
        } catch(e) {
            console.error('Failed to load memory:', e.message);
        }
    }
    return _memory;
}

// `vant memory resolve` exit codes. 3 is the CONFLICT: the caller named the
// revision it read and the row is no longer there. It is distinct from 1 (any
// other refusal) and 2 (usage) so a script can tell a lost race from a bad
// command line.
const EXIT_CONFLICT = 3;

/**
 * T1236-VANT-212SN: validate a subcommand's whole argv before any read or
 * write. Unknown flags, missing/empty flag values and extra positionals exit 2
 * with the command's usage instead of being ignored or coerced to a default.
 */
function parseCommandArgs(argv, { flags = [], minPos = 1, maxPos = 1, usage, missing = 'argument' }) {
    const allowed = new Set(flags);
    const values = {};
    const pos = [];
    for (let i = 0; i < argv.length; i++) {
        const token = String(argv[i]);
        if (_isFlag(token)) {
            const eq = token.indexOf('=');
            const name = eq === -1 ? token : token.slice(0, eq);
            if (!allowed.has(name)) {
                console.error('Unknown option: ' + token);
                console.error(usage);
                process.exit(2);
            }
            if (eq !== -1) {
                const val = token.slice(eq + 1);
                if (val.trim() === '') {
                    console.error('Option ' + name + ' needs a value');
                    console.error(usage);
                    process.exit(2);
                }
                values[name] = val;
            } else {
                const val = argv[i + 1];
                if (val === undefined || String(val).trim() === '' || _isFlag(String(val))) {
                    console.error('Option ' + name + ' needs a value');
                    console.error(usage);
                    process.exit(2);
                }
                values[name] = val;
                i++;
            }
            continue;
        }
        pos.push(token);
    }
    if (pos.length < minPos) {
        console.error('Missing argument: ' + missing + '.');
        console.error(usage);
        process.exit(2);
    }
    if (pos.length > maxPos) {
        console.error('Unexpected argument: ' + pos[maxPos]);
        console.error(usage);
        process.exit(2);
    }
    return { pos, values };
}

/** CLI values are JSON when they parse and text when they do not (state's rule). */
function parseCliValue(raw) {
    try { return JSON.parse(raw); } catch (e) { return raw; }
}

function printSide(label, side) {
    const when = side.storedAt ? new Date(Number(side.storedAt)).toISOString() : 'unknown time';
    console.log(`${label}: rev ${side.rev}${side.legacy ? ' (pre-revision row)' : ''}, written ${when}`);
    console.log(`  value: ${JSON.stringify(side.value)}`);
}

/**
 * (T1192-VANT-0Q2WS + T1196-VANT-FFF6H) `vant memory recover [--all] [--json]` - heal checked learn()
 * writes interrupted between the revision reservation and the document write;
 * `--all` scans every brain under the models tree in sorted order.
 * Exit 0 when no recovery errors were reported, 1 on errors, 2 on usage.
 */
async function recoverCmd(mem) {
    const allowed = new Set(['--json', '--all']);
    const extra = args.slice(1).filter((a) => !allowed.has(a));
    const badFlag = extra.find((a) => String(a).startsWith('-'));
    if (badFlag || extra.length > 0) {
        console.error(badFlag ? 'Unknown option: ' + badFlag : 'Unexpected argument: ' + extra[0]);
        console.error('Usage: vant memory recover [--all] [--json]');
        process.exit(2);
    }
    if (typeof mem.recover !== 'function') {
        console.error('memory recover is unavailable');
        process.exit(1);
    }
    const allBrains = args.includes('--all');
    const report = await mem.recover(allBrains ? { allBrains: true } : {});
    if (args.includes('--json')) {
        console.log(JSON.stringify(report));
    } else {
        if (Array.isArray(report.brains)) {
            console.log(`Recovered checked learn writes across ${report.brains.length} brain(s): scanned ${report.scanned}, completed ${report.completed}, rolled back ${report.rolledBack}, skipped ${report.skipped}, errors ${report.errors.length}`);
            for (const b of report.brains) {
                console.log(`  ${b.name}: scanned ${b.scanned}, completed ${b.completed}, rolled back ${b.rolledBack}, skipped ${b.skipped}, errors ${b.errors}`);
            }
        } else {
            console.log(`Recovered checked learn writes: scanned ${report.scanned}, completed ${report.completed}, rolled back ${report.rolledBack}, skipped ${report.skipped}, errors ${report.errors.length}`);
        }
        for (const e of report.entries || []) {
            const where = e.brain ? '[' + e.brain + '] ' : '';
            if (e.action === 'error') console.log(`  ERROR ${where}${e.key || e.intent}: ${e.error}`);
            else console.log(`  ${e.action}${where ? ' ' + e.brain + ':' : ''}${e.key ? ' ' + e.key : ''}${e.rev !== null && e.rev !== undefined ? ' rev ' + e.rev : ''}${e.reason ? ' (' + e.reason + ')' : ''}`);
        }
    }
    process.exit(report.errors && report.errors.length > 0 ? 1 : 0);
}

/**
 * (vant#627) `vant memory resolve <key>` - list both sides of a refused write,
 * or apply a named winner through memory.resolveConflict(), which records the
 * decision in the audit chain.
 */
async function resolveCmd(mem) {
    const usage = 'Usage: vant memory resolve <key> [--keep current|attempted|merged] [--value <json>]\n'
        + '       vant memory resolve <key> --expect-rev <n> [--attempted <json>]   # show both sides';
    const parsed = parseCommandArgs(args.slice(1), {
        flags: ['--keep', '--attempted', '--value', '--expect-rev', '--reason', '--by'],
        usage,
        missing: 'key'
    });
    const key = parsed.pos[0];
    const keep = parsed.values['--keep'] ?? null;
    const attemptedRaw = parsed.values['--attempted'] ?? null;
    const valueRaw = parsed.values['--value'] ?? null;
    const expectRaw = parsed.values['--expect-rev'] ?? null;
    const reason = parsed.values['--reason'] ?? null;
    const resolvedBy = parsed.values['--by'] || process.env.VANT_AGENT || 'operator';

    if (keep !== null && ['current', 'attempted', 'merged'].indexOf(keep) === -1) {
        console.error(`Usage: --keep must be current, attempted or merged (got ${JSON.stringify(keep)})`);
        process.exit(2);
    }
    let expectRev = null;
    if (expectRaw !== null) {
        expectRev = Number(expectRaw);
        if (!Number.isInteger(expectRev) || expectRev < 0) {
            console.error(`Usage: --expect-rev must be a non-negative integer (got ${JSON.stringify(expectRaw)})`);
            process.exit(2);
        }
    }

    const current = await mem.stateRevision(key);
    if (!current) {
        console.error(`MEMORY_INPUT_INVALID: no live row at ${JSON.stringify(key)} - nothing to resolve`);
        console.error('Next: check the key with `vant memory recall <key>`, or run `vant memory list`.');
        process.exit(1);
    }
    if (current.deleted) {
        console.error(`MEMORY_INPUT_INVALID: ${JSON.stringify(key)} is a tombstone - nothing to resolve`);
        console.error('Next: use a different key, or write a new value with `vant memory state <key> <value>`.');
        process.exit(1);
    }

    printSide('Stored', current);
    if (attemptedRaw !== null) {
        console.log(`Refused: rev ${expectRev === null ? 'unknown' : expectRev}`);
        console.log(`  value: ${JSON.stringify(parseCliValue(attemptedRaw))}`);
    } else if (expectRev !== null) {
        console.log(`Refused: rev ${expectRev} (no value supplied with --attempted)`);
    } else {
        console.log('Refused: (not supplied - add --expect-rev <n> --attempted <json> to show the other side)');
    }

    const stale = expectRev !== null && expectRev !== current.rev;
    if (keep === null) {
        if (stale) {
            console.error(`E_MEMORY_CONFLICT: the row is at rev ${current.rev}, your attempt named rev ${expectRev}`);
            process.exit(EXIT_CONFLICT);
        }
        console.log(expectRev === null
            ? 'No conflict check requested; pass --keep to resolve.'
            : 'No conflict: the row is still at the revision you read.');
        process.exit(0);
    }

    if (stale) {
        console.log(`Note: the row moved from rev ${expectRev} to rev ${current.rev} since your attempt; resolving against the current revision.`);
    }

    let value;
    if (keep === 'attempted') {
        if (attemptedRaw !== null) value = parseCliValue(attemptedRaw);
        else if (valueRaw !== null) value = parseCliValue(valueRaw);
        else {
            console.error('Usage: --keep attempted needs the refused value (--attempted <json> or --value <json>)');
            process.exit(2);
        }
    } else if (keep === 'merged') {
        if (valueRaw === null) {
            console.error('Usage: --keep merged needs the merged value (--value <json>)');
            process.exit(2);
        }
        value = parseCliValue(valueRaw);
    }

    const opts = { keep, resolvedBy };
    if (value !== undefined) opts.value = value;
    if (reason !== null && reason !== '') opts.reason = reason;
    const resolved = await mem.resolveConflict(key, opts);

    console.log(`Resolved: ${key}`);
    console.log(`  kept:   ${resolved.kept}`);
    console.log(`  rev:    ${current.rev} -> ${resolved.rev}`);
    console.log(`  by:     ${resolved.resolvedBy}`);
    if (reason) console.log(`  reason: ${reason}`);
    process.exit(0);
}

async function main() {
    const mem = getMemory();
    if (!mem) {
        console.error('Memory module not available');
        process.exit(1);
    }

    switch (action) {
        // Store state (key-value)
        case 'state':
        case 'set': {
            // T1050: a token starting with `-` is a flag, never a value. This
            // door read raw args, so `state k --bogus` stored the literal flag,
            // `state --bogus k v` shifted key/value, and `state k` printed
            // success with no value. Refuse flags and require a real value.
            const rest = args.slice(1);
            const badFlag = rest.find((a) => _isFlag(a));
            if (badFlag) {
                console.error('Unknown option: ' + badFlag);
                if (badFlag === '--ttl') {
                    console.error('`vant memory` has no --ttl flag. Use: vant remember <key> <value> --ttl <ms>');
                }
                console.error('Usage: vant memory state <key> <value>');
                process.exit(2);
            }
            const pos = _pos(args);
            const key = pos[1];
            const value = pos.slice(2).join(' ');
            if (!key || !value.trim()) {
                console.error('Missing key or value.');
                console.error('Usage: vant memory state <key> <value>');
                process.exit(2);
            }
            // (fit-check #2) A refused persist must not print success: `state`
            // answered { success: true, persisted: false, error } for a keyspace
            // the storage layer refuses (a '..' segment), and this door printed
            // "Stored: .." with exit 0 while nothing reached the disk. The
            // verdict is `persisted`, and a refusal is a non-zero exit.
            const stored = await mem.state(key, value);
            if (stored && stored.persisted === false) {
                console.error('Error: memory state was NOT stored: ' + (stored.error || 'persist refused')
                    + (stored.code ? ' (' + stored.code + ')' : ''));
                process.exitCode = 1;
                break;
            }
            console.log('Stored:', key);
            break;
        }

        // Recall state
        case 'recall':
        case 'get': {
            const parsed = parseCommandArgs(args.slice(1), {
                usage: 'Usage: vant memory ' + action + ' <key>',
                missing: 'key'
            });
            const val = await mem.recall(parsed.pos[0]);
            console.log(val || '(not found)');
            break;
        }

        // Learn document
        case 'learn': {
            // Same rule as state: a token starting with `-` is a flag, never
            // the key or document text. `learn k --bogus` stored the flag as
            // the document; `learn --bogus k v` stored key `k` with `k v`.
            const rest = args.slice(1);
            const badFlag = rest.find((a) => _isFlag(a));
            if (badFlag) {
                console.error('Unknown option: ' + badFlag);
                console.error('Usage: vant memory learn <key> <content>');
                process.exit(2);
            }
            const pos = _pos(args);
            const learnKey = pos[1];
            const content = pos.slice(2).join(' ');
            if (!learnKey || !content.trim()) {
                console.error('Missing key or content.');
                console.error('Usage: vant memory learn <key> <content>');
                process.exit(2);
            }
            await mem.learn(learnKey, content);
            console.log('Learned:', learnKey);
            break;
        }

        // Query document
        case 'query': {
            const parsed = parseCommandArgs(args.slice(1), {
                usage: 'Usage: vant memory query <key>',
                missing: 'key'
            });
            const doc = await mem.query(parsed.pos[0]);
            console.log(doc || '(not found)');
            break;
        }

        // Store at geometric address
        case 'address': {
            const addrArgs = args.slice(1);
            const badFlag = addrArgs.find((a) => _isFlag(a));
            if (badFlag) {
                console.error('Unknown option: ' + badFlag);
                console.error('Usage: vant memory address <data>');
                process.exit(2);
            }
            const addrData = addrArgs.join(' ');
            if (!addrData) {
                console.error('Missing data.');
                console.error('Usage: vant memory address <data>');
                process.exit(2);
            }
            let parsed;
            try { parsed = JSON.parse(addrData); } catch(e) { parsed = addrData; }
            const barcode = await mem.address(parsed);
            console.log('Addressed:', barcode);
            break;
        }

        // Locate by barcode
        case 'locate': {
            const parsed = parseCommandArgs(args.slice(1), {
                usage: 'Usage: vant memory locate <barcode>',
                missing: 'barcode'
            });
            const result = await mem.locate(parsed.pos[0]);
            console.log(result || '(not found)');
            break;
        }

        // (vant#627) List a conflict's two sides, or keep one (audited)
        case 'resolve':
            await resolveCmd(mem);
            break;

        // (T1192-VANT-0Q2WS) Recover interrupted checked learn writes
        case 'recover':
            await recoverCmd(mem);
            break;

        // (vant#582) Where a row came from.
        case 'provenance': {
            const parsed = parseCommandArgs(args.slice(1), {
                usage: 'Usage: vant memory provenance <id|state-key>',
                missing: 'id or key'
            });
            const id = parsed.pos[0];
            const found = await mem.provenance(id);
            if (!found) {
                console.error('No row matches:', id);
                process.exit(1);
            }
            console.log(`row: ${found.kind} ${found.id || found.key}${found.type ? ' (' + found.type + ')' : ''}`);
            console.log(`  source:      ${found.source || '(none recorded)'}`);
            console.log(`  trust:       ${found.trust || '(none recorded)'}`);
            console.log(`  session:     ${found.sessionId || '(none recorded)'}`);
            console.log(`  tainted:     ${found.tainted ? 'yes' : 'no'}`);
            console.log(`  quarantine:  ${found.quarantined ? 'QUARANTINED (readable, cannot authorise)' : 'clear'}`);
            if (found.at) console.log(`  at:          ${new Date(Number(found.at)).toISOString()}`);
            if (found.rules && found.rules.length) console.log(`  rules:       ${found.rules.map(r => r.pattern).join(', ')}`);
            break;
        }

        // (vant#582) Invalidate rows by source.
        case 'distrust': {
            const parsed = parseCommandArgs(args.slice(1), {
                flags: ['--by'],
                usage: 'Usage: vant memory distrust <source-glob> [--by <who>]',
                missing: 'source pattern'
            });
            const result = await mem.distrust(parsed.pos[0], { by: parsed.values['--by'] || undefined });
            console.log(`Distrusted: ${result.pattern} (${result.quarantined} stored row(s) quarantined)`);
            break;
        }

        case 'list':
        case 'stats':
            if (args.length > 1) {
                console.error('Unknown option: ' + args.slice(1).join(' '));
                console.error('Usage: vant memory list');
                process.exit(2);
            }
            console.log(JSON.stringify(mem.getStats(), null, 2));
            break;

        case 'clear':
            // A destructive verb takes no options. `clear --bogus` (a typo, or
            // an assumed --dry-run) used to clear the store anyway.
            if (args.length > 1) {
                console.error('Unknown option: ' + args.slice(1).join(' '));
                console.error('Usage: vant memory clear');
                process.exit(2);
            }
            {
                const cleared = await mem.clear();
                const summary = `${cleared.semantic || 0} semantic row(s), ${cleared.state || 0} state row(s), ${cleared.documents || 0} learned document(s)`;
                if (!cleared || cleared.persisted === false) {
                    console.error('Error: memory clear did not persist all stores (' + summary + ')');
                    if (cleared && cleared.errors && cleared.errors.length) {
                        for (const err of cleared.errors) {
                            console.error('  ' + (err.store || 'store') + ': ' + (err.code || (err.message || 'failed')));
                        }
                    }
                    process.exit(1);
                }
                console.log('Cleared: ' + summary);
            }
            break;

        default:
            console.error('Unknown action:', action);   // (T1031) a refusal belongs on stderr, not in the caller's pipe
            console.error('Run: vant memory --help');
            process.exit(2);
    }
}

main().catch(err => {
    const code = err && err.code ? String(err.code) : null;
    console.error((code ? code + ': ' : 'Error: ') + (err && err.message ? err.message : String(err)));
    if (code === 'E_MEMORY_CONFLICT' && err.details) {
        console.error(`  revisions: expected ${err.details.expectedRev}, stored ${err.details.actualRev}`);
        console.error('Next: read the row again, then retry with the current revision, or run `vant memory resolve <key>`.');
    } else if (code === 'LOCK_TIMEOUT' || code === 'LOCK_FAILED') {
        console.error('Next: retry when the other writer finishes, or run `vant memory recover` if a writer crashed while holding the lock.');
    } else if (code === 'BRAIN_NOT_FOUND' || code === 'BRAIN_LOAD_FAIL') {
        console.error('Next: run `vant brain list` to see available brains, or check the VANT_BRAIN value.');
    } else if (code === 'MEMORY_INPUT_INVALID') {
        console.error('Next: check the key and arguments, then run `vant memory --help` for usage.');
    }
    process.exit(code === 'E_MEMORY_CONFLICT' ? EXIT_CONFLICT : 1);
});
