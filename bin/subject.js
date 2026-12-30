#!/usr/bin/env node
/**
 * `vant subject` (vant#668, lane legal).
 *
 * The operator's door to lib/subject.js: find everything held about one person,
 * take it out in a portable file, and delete it with a receipt a third party can
 * check offline.
 *
 * USAGE
 *   vant subject export --id <subject> --out <file> [--json]
 *   vant subject delete --id <subject>              plan (deletes nothing)
 *   vant subject delete --id <subject> --apply [--receipt <file>] [--json]
 *   vant subject verify --receipt <file> [--json]     (offline, needs the key)
 *
 * The delete runs through `lib/erasure.js`: one receipt first, the files second,
 * one `legal:erase` tombstone last. Without `--apply` it prints the plan and
 * deletes nothing. A delete that cannot be signed is refused before the first
 * file leaves, because an unprovable delete is not an answer to a DSAR.
 *
 * Exit 0 on a plan or a completed action, 1 on a refusal (the code is named),
 * 2 when it cannot measure (no --id, no --out).
 */

const fs = require('fs');
const path = require('path');

const USAGE = `Vant subject (vant#668)

Usage:
  vant subject export --id <subject> --out <file> [--json] [--brain-root <dir>]
  vant subject delete --id <subject> [--apply] [--receipt <file>] [--json]
                      [--brain-root <dir>]
  vant subject verify --receipt <file> [--json]

  --id <subject>     the person the request names (required)
  --out <file>       where the export is written (export, required)
  --apply            delete for real; without it the command shows the plan
  --receipt <file>   also write the signed receipt to this path
  --brain-root <dir> tree to read or erase in (default: the active brain)
  --json             print the result as JSON

verify recomputes the receipt's signature offline. It needs the same key the
install signed with (VANT_TOKEN_SECRET), so give the recipient the receipt and
the key, or the verdict is E_SUBJECT_NO_KEY.

Categories: brain files, audit rows, travelers, messages. See
docs/legal/subject-access.md and docs/security/erasure.md.
`;

function parseArgs(argv) {
    const out = {
        verb: null, id: null, out: null, receipt: null,
        apply: false, json: false, brainRoot: null, help: false
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '-h' || a === '--help') { out.help = true; continue; }
        if (a === '--apply') { out.apply = true; continue; }
        if (a === '--json') { out.json = true; continue; }
        if (a === '--id' || a === '--out' || a === '--receipt' || a === '--brain-root') {
            const v = argv[++i];
            if (v === undefined || v === '' || String(v).startsWith('-')) {
                throw Object.assign(new Error(a + ' needs a value'), { code: 'E_SUBJECT_USAGE' });
            }
            if (a === '--id') out.id = v;
            else if (a === '--out') out.out = v;
            else if (a === '--receipt') out.receipt = v;
            else out.brainRoot = v;
            continue;
        }
        if (a.startsWith('--id=') || a.startsWith('--out=') || a.startsWith('--receipt=') || a.startsWith('--brain-root=')) {
            const eq = a.indexOf('=');
            const name = a.slice(0, eq);
            const v = a.slice(eq + 1);
            if (!v) throw Object.assign(new Error(name + ' needs a value'), { code: 'E_SUBJECT_USAGE' });
            if (name === '--id') out.id = v;
            else if (name === '--out') out.out = v;
            else if (name === '--receipt') out.receipt = v;
            else out.brainRoot = v;
            continue;
        }
        if (a.startsWith('-')) throw Object.assign(new Error('unknown flag: ' + a), { code: 'E_SUBJECT_FLAG' });
        if (out.verb === null) { out.verb = a; continue; }
        throw Object.assign(new Error('unexpected argument: ' + a + ' (one verb, then flags)'), { code: 'E_SUBJECT_ARG' });
    }
    return out;
}

function _refuse(code, message) {
    process.stderr.write('subject: ' + message + ' (' + code + ')\n');
    return 1;
}

/** Bad argv (unknown flag, missing value, extra arg, bad verb) is a usage
 *  refusal (2) with usage + next step, before anything is read or written. */
function _usageRefuse(code, message) {
    process.stderr.write('subject: ' + message + ' (' + code + ')\n');
    process.stderr.write('Usage: vant subject <export|delete|verify> [options]\n');
    process.stderr.write('Run `vant subject --help` for usage.\n');
    return 2;
}

/** A missing required input is CANNOT MEASURE (2), not a refusal (1). */
function _cannotMeasure(code, message) {
    process.stderr.write('subject: ' + message + ' (' + code + ')\n');
    process.stderr.write('Run `vant subject --help` for usage.\n');
    return 2;
}

function main(argv) {
    // (smoke law) no arguments is a usage screen on stdout, exit 0.
    if (argv.length === 0 || (argv.length === 1 && argv[0] === 'help')) { process.stdout.write(USAGE); return 0; }
    let args;
    try { args = parseArgs(argv); } catch (e) {
        return _usageRefuse(e.code || 'E_SUBJECT_ARG', e.message);
    }
    if (args.help) { process.stdout.write(USAGE); return 0; }
    if (args.verb !== 'export' && args.verb !== 'delete' && args.verb !== 'verify') {
        return _usageRefuse('E_SUBJECT_VERB', 'name one verb: export, delete or verify');
    }

    const subject = require('../lib/subject');

    if (args.verb === 'verify') {
        if (!args.receipt) return _cannotMeasure('E_SUBJECT_RECEIPT', '--receipt <file> is required');
        let receipt = null;
        try { receipt = JSON.parse(fs.readFileSync(path.resolve(args.receipt), 'utf8')); } catch (e) {
            return _cannotMeasure('E_SUBJECT_RECEIPT', 'cannot read ' + args.receipt + ': ' + (e && e.message));
        }
        const verdict = subject.verifyReceipt(receipt);
        if (args.json) { process.stdout.write(JSON.stringify(verdict, null, 2) + '\n'); return verdict.valid ? 0 : 1; }
        process.stdout.write('subject verify: ' + (verdict.valid ? 'VALID' : 'INVALID (' + verdict.code + ')')
            + (verdict.subjectRef ? ' for ' + verdict.subjectRef : '') + '\n');
        return verdict.valid ? 0 : 1;
    }

    if (!args.id) return _cannotMeasure('E_SUBJECT_ID', '--id <subject> is required');
    const opts = { id: args.id, brainRoot: args.brainRoot || undefined };

    if (args.verb === 'export') {
        if (!args.out) return _cannotMeasure('E_SUBJECT_OUT', '--out <file> is required');
        const result = subject.writeExport(Object.assign({ out: args.out }, opts));
        if (args.json) { process.stdout.write(JSON.stringify(result, null, 2) + '\n'); return 0; }
        process.stdout.write('subject export: ' + result.out + '\n');
        process.stdout.write('  subject: ' + result.subjectRef + '\n');
        for (const name of result.categories) {
            process.stdout.write('  ' + name + ': ' + result.counts[name] + ' row(s)\n');
        }
        process.stdout.write('  residual: ' + subject.RESIDUAL + '\n');
        return 0;
    }

    const result = subject.deleteSubject(Object.assign({ apply: args.apply }, opts));
    // A refused --apply is a refusal in --json mode too: exit 1, never a plan
    // or success. Without --apply the result carries no `refused` and stays 0.
    if (args.json) { process.stdout.write(JSON.stringify(result, null, 2) + '\n'); return result.refused ? 1 : 0; }

    if (!result.applied) {
        if (result.refused) {
            process.stderr.write('subject delete: refused (' + result.code + '): ' + result.error + '\n');
            return 1;
        }
        process.stdout.write('subject delete: PLAN for ' + result.subjectRef + ' (no --apply, so nothing was deleted)\n');
        process.stdout.write('  targets: ' + result.targets.length + ' file(s)\n');
        for (const t of result.targets) process.stdout.write('  - ' + t + '\n');
        process.stdout.write('  message rows: ' + result.counts.messages + ' (rewritten in place, other parties kept)\n');
        process.stdout.write('  residual: ' + subject.RESIDUAL + '\n');
        return 0;
    }

    if (args.receipt) {
        fs.mkdirSync(path.dirname(path.resolve(args.receipt)), { recursive: true });
        fs.writeFileSync(path.resolve(args.receipt), JSON.stringify(result.receipt, null, 2) + '\n');
    }
    process.stdout.write('subject delete: ' + result.erased + ' file(s) erased for ' + result.subjectRef + '\n');
    process.stdout.write('  message rows erased: ' + (result.messagesErased || 0) + '\n');
    if (result.messageError) process.stdout.write('  WARNING: the message store was not rewritten: ' + result.messageError + '\n');
    if (result.receiptRel) process.stdout.write('  receipt: ' + result.receiptRel + '\n');
    if (args.receipt) process.stdout.write('  copy:    ' + path.resolve(args.receipt) + '\n');
    if (result.receipt.tombstone) {
        process.stdout.write('  tombstone: legal:erase seq ' + result.receipt.tombstone.seq
            + ' hash ' + result.receipt.tombstone.hash + '\n');
    }
    if (result.receiptError) process.stdout.write('  WARNING: the receipt was not written: ' + result.receiptError + '\n');
    process.stdout.write('  residual: ' + subject.RESIDUAL + '\n');
    return 0;
}

if (require.main === module) {
    let code = 0;
    try { code = main(process.argv.slice(2)); } catch (e) {
        const c = e && e.code ? e.code : 'E_SUBJECT';
        process.stderr.write('subject: ' + (e && e.message ? e.message : String(e)) + ' (' + c + ')\n');
        code = 1;
    }
    process.exit(code);
}

module.exports = { main, parseArgs, USAGE };
