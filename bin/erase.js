#!/usr/bin/env node
/**
 * `vant erase` (vant#667, lane legal).
 *
 * The operator's door to lib/erasure.js: name a subject and the files that hold
 * their data, see the plan, then apply it. Applying deletes the files, writes a
 * receipt under `<brain>/legal/erasures/` and appends one `legal:erase`
 * tombstone to the audit chain. The chain is never rewritten: the tombstone
 * records that the erasure happened and the file digests prove which bytes
 * went, so the evidence stays and the data does not.
 *
 * USAGE
 *   vant erase <subject> --file <rel> [--file <rel>]      plan (deletes nothing)
 *   vant erase <subject> --file <rel> --apply             erase + receipt
 *   vant erase <subject> --file <rel> --apply --json      machine-readable
 *
 * FLAGS
 *   --file <rel>       a path inside the brain (repeatable; required)
 *   --apply            perform the erasure; without it this is a dry run
 *   --brain-root <dir> the tree to erase in (default: the active brain)
 *   --json             print the plan or receipt as JSON
 *
 * Exit 0 on a plan or a completed erasure, 1 on a refusal (the code is named).
 */

const path = require('path');

const USAGE = `Vant erase (vant#667)

Usage:
  vant erase <subject> --file <rel> [--file <rel>] [--apply] [--json] [--brain-root <dir>]

  --file <rel>       a path inside the brain (repeatable, required)
  --apply            erase for real; without it, the command only shows the plan
  --brain-root <dir> tree to erase in (default: the active brain)
  --json             print the plan or the receipt as JSON

Personal data lives in the brain and the brain is erasable. The audit chain is
not rewritten: one legal:erase tombstone is appended, so the erasure is provable
and the evidence stays. See docs/security/erasure.md.
`;

function parseArgs(argv) {
    const out = { subject: null, files: [], apply: false, json: false, brainRoot: null, help: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '-h' || a === '--help') { out.help = true; continue; }
        if (a === '--apply') { out.apply = true; continue; }
        if (a === '--json') { out.json = true; continue; }
        if (a === '--file' || a === '--brain-root') {
            const v = argv[++i];
            if (v === undefined || v === '' || String(v).startsWith('-')) {
                throw Object.assign(new Error(a + ' needs a value'), { code: 'E_ERASE_USAGE' });
            }
            if (a === '--file') out.files.push(v); else out.brainRoot = v;
            continue;
        }
        if (a.startsWith('--file=')) {
            const v = a.slice(7);
            if (!v) throw Object.assign(new Error('--file needs a value'), { code: 'E_ERASE_USAGE' });
            out.files.push(v);
            continue;
        }
        if (a.startsWith('--brain-root=')) {
            const v = a.slice(13);
            if (!v) throw Object.assign(new Error('--brain-root needs a value'), { code: 'E_ERASE_USAGE' });
            out.brainRoot = v;
            continue;
        }
        if (a.startsWith('-')) throw Object.assign(new Error('unknown flag: ' + a), { code: 'E_ERASE_FLAG' });
        if (out.subject === null) { out.subject = a; continue; }
        throw Object.assign(new Error('unexpected argument: ' + a + ' (name one subject)'), { code: 'E_ERASE_ARG' });
    }
    out.files = out.files.filter((f) => typeof f === 'string' && f.length > 0);
    return out;
}

function main(argv) {
    // (smoke law) no arguments is a usage screen on stdout, exit 0: a bare
    // `vant erase` has nothing to plan, so it must not read as a broken bin.
    if (argv.length === 0) { process.stdout.write(USAGE); return 0; }
    const args = parseArgs(argv);
    if (args.help) { process.stdout.write(USAGE); return 0; }
    const erasure = require('../lib/erasure');
    const run = () => erasure.erase({
        subject: args.subject,
        files: args.files,
        brainRoot: args.brainRoot || undefined,
        apply: args.apply
    });
    // (vant#659 wiring) --apply deletes files and writes a receipt: it takes the
    // install lock, so a second install cannot erase under a live writer. A plan
    // writes nothing and takes nothing.
    let result;
    if (args.apply) {
        const installLock = require('../lib/install-lock');
        result = installLock.withInstallLock(run, { waitMs: installLock.HOLD_WAIT_MS });
        if (result && result.aborted) {
            process.stderr.write('erase: ' + result.detail + '\n');
            return 1;
        }
    } else {
        result = run();
    }
    // A refused --apply (no receipt, nothing deleted) is a refusal, not a
    // plan: report it on stderr with exit 1 in both human and JSON modes.
    const refused = !!(result && (result.refused || result.phase === 'refused'));
    if (args.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
        return refused ? 1 : 0;
    }
    if (refused) {
        process.stderr.write('erase: refused (' + (result.code || result.refused || 'E_ERASE_REFUSED') + '): '
            + (result.receiptError || result.error || 'the receipt could not be written; nothing was erased') + '\n');
        return 1;
    }
    if (!result.applied) {
        if (args.apply) {
            process.stderr.write('erase: nothing was erased for ' + result.subjectRef + ' and no receipt was written\n');
            return 1;
        }
        process.stdout.write('erase: PLAN for ' + result.subjectRef + ' in '
            + path.relative(process.cwd(), result.brainRoot) + ' (no --apply, so nothing was deleted)\n');
    } else {
        process.stdout.write('erase: ' + result.erased + ' file(s) erased for ' + result.subjectRef + '\n');
        if (result.receipt) process.stdout.write('  receipt:  ' + result.receipt + '\n');
        if (result.tombstone) {
            process.stdout.write('  tombstone: legal:erase seq ' + result.tombstone.seq
                + ' hash ' + result.tombstone.hash + '\n');
        }
        if (!result.recorded) {
            process.stdout.write('  WARNING: the files are gone and the tombstone was NOT recorded'
                + (result.receiptError ? ': ' + result.receiptError : '') + '\n');
        }
    }
    for (const t of result.targets || []) {
        process.stdout.write('  ' + (t.exists ? '-' : '?') + ' ' + t.path
            + (t.bytes === null ? ' (absent)' : ' (' + t.bytes + ' bytes, ' + t.sha256 + ')') + '\n');
    }
    for (const f of result.failed || []) {
        process.stdout.write('  ! ' + f.path + ': ' + f.reason + '\n');
    }
    process.stdout.write('  residual: ' + result.residual + '\n');
    return 0;
}

if (require.main === module) {
    let code = 0;
    try {
        code = main(process.argv.slice(2));
    } catch (e) {
        const usageErr = e && ['E_ERASE_FLAG', 'E_ERASE_ARG', 'E_ERASE_USAGE'].includes(e.code);
        process.stderr.write('erase: ' + (e.code ? '[' + e.code + '] ' : '') + e.message + '\n');
        if (usageErr) {
            process.stderr.write('Usage: vant erase <subject> --file <rel> [--file <rel>] [--apply] [--json] [--brain-root <dir>]\n');
            process.stderr.write('Run `vant erase --help` for usage.\n');
        }
        code = usageErr ? 2 : 1;
    }
    process.exit(code);
}

module.exports = { main, parseArgs, USAGE };
