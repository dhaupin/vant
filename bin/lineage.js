#!/usr/bin/env node
/**
 * Vant Lineage CLI
 *
 * (audit round 20) `trace` printed the raw result of a per-process Map that
 * nothing hydrates (a fresh CLI always printed "null" with rc 0, which reads
 * exactly like "no lineage"), `verify` called a function the lib does not
 * export ("lineage.verify is not a function"), and `history`/`graph`/
 * `parents` printed intent and exited 0. `trace`/`children` are now honest
 * verdicts over the lib's real store; the verbs the lib does not implement
 * refuse by name.
 *
 * Exit codes: 0 found · 1 absent or refusal · 2 usage error.
 */

// A token that starts with `-` is a FLAG, never a value (T1050):
// `vant <verb> --typo` used to write garbage into a durable record.
const _pos = require('../lib/cli-args').positionals;
const args = process.argv.slice(2);
const subcmd = args[0] || 'help';

const USAGE = `Vant Lineage CLI - trace and audit trail

Usage:
  vant lineage trace <id>      Trace a document (rc 1 when nothing is recorded)
  vant lineage children <id>   Show child entries
  vant lineage history <id>    Refused: lib/lineage.js has no history()
  vant lineage graph <id>      Refused: lib/lineage.js has no graph()
  vant lineage parents <id>    Refused: lib/lineage.js has no parents()
  vant lineage verify <id>     Refused: lib/lineage.js exports no verify()

Lineage is a PER-PROCESS store: lib/lineage.js keeps a Map that only code in
the same process can populate. A CLI process that did not record anything has
no lineage to read - that is reported as absent, not as a successful null.

Exit codes: 0 found · 1 absent or refusal · 2 usage error`;

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help' || args.includes('-h') || args.includes('--help')) {
    console.log(USAGE);
    process.exit(0);
}

// Every lineage verb takes one id and no options. A stray flag or extra
// positional is a usage error, never silently dropped while the verb runs.
const rest = args.slice(1);
const badFlag = rest.find((a) => String(a).startsWith('-'));
if (badFlag) {
    console.error('Unknown option: ' + badFlag);
    console.error(USAGE);
    process.exit(2);
}
if (rest.length > 1) {
    console.error('Unexpected argument: ' + rest[1]);
    console.error(USAGE);
    process.exit(2);
}

function refuse(verb, why) {
    console.error('Refused: ' + verb + ' is not implemented. ' + why);
    process.exit(1);
}

const lineage = require('../lib/lineage');

if (subcmd === 'trace') {
    const id = _pos(args)[1];
    if (!id) {
        console.error('Usage: vant lineage trace <id>');
        process.exit(2);
    }
    const entry = lineage.trace(id);
    if (!entry) {
        console.error('\u2717 no lineage recorded for ' + id +
            ' in this process (the lineage store is per-process and nothing hydrates it here)');
        process.exit(1);
    }
    console.log(JSON.stringify(entry, null, 2));
    process.exit(0);
}

if (subcmd === 'children' || subcmd === 'child') {
    const id = _pos(args)[1];
    if (!id) {
        console.error('Usage: vant lineage children <id>');
        process.exit(2);
    }
    const kids = lineage.children(id);
    const rows = Array.isArray(kids) ? kids : [];
    console.log('Children of ' + id + ': ' + rows.length);
    for (const k of rows) console.log(JSON.stringify(k));
    process.exit(0);
}

if (subcmd === 'history' || subcmd === 'log') {
    if (!_pos(args)[1]) {
        console.error('Usage: vant lineage history <id>');
        process.exit(2);
    }
    return refuse('lineage history',
        'lib/lineage.js exports record/trace/children/getStats; there is no history() ' +
        'accessor. `vant lineage trace <id>` walks the recorded ancestors.');
}

if (subcmd === 'graph' || subcmd === 'deps') {
    if (!_pos(args)[1]) {
        console.error('Usage: vant lineage graph <id>');
        process.exit(2);
    }
    return refuse('lineage graph',
        'lib/lineage.js has no graph() accessor; trace() returns the ancestor chain and ' +
        'children() the direct dependents.');
}

if (subcmd === 'parents' || subcmd === 'parent') {
    if (!_pos(args)[1]) {
        console.error('Usage: vant lineage parents <id>');
        process.exit(2);
    }
    return refuse('lineage parents',
        'lib/lineage.js has no parents() accessor; trace() returns the ancestor chain.');
}

if (subcmd === 'verify' || subcmd === 'check') {
    if (!_pos(args)[1]) {
        console.error('Usage: vant lineage verify <id>');
        process.exit(2);
    }
    return refuse('lineage verify',
        'lib/lineage.js exports no verify(); integrity checking lives in the escrow/' +
        'audit lanes, not here.');
}

console.error('Unknown lineage command: ' + subcmd);
console.error(USAGE);
process.exit(2);
