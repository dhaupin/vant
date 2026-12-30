#!/usr/bin/env node
'use strict';

/**
 * `vant resume` - the resume contract (vant#792 requirement 4).
 *
 * Prints the ordered list a resuming agent reads first, resolved against THIS
 * install, and the list it must re-derive rather than trust. The order lives in
 * the runtime so the next agent does not have to guess what the last one meant.
 *
 *   vant resume            the briefing, exit 0
 *   vant resume --check    exit 1 unless every canonical read exists and the
 *                          newest stone verifies (a gate for CI)
 *   vant resume --json     machine-readable
 *   vant resume --brain X  grade a brain other than the active one
 */

const path = require('path');
const args = process.argv.slice(2);
const USAGE = 'Usage: vant resume [--check] [--json] [--brain <name>]';

function usageError(message) {
    if (message) console.error(message);
    console.error(USAGE);
    console.error('Run `vant resume --help` for usage.');
    process.exit(2);
}

if (args.includes('-h') || args.includes('--help') || args[0] === 'help') {
    console.log(`vant resume [--check] [--json] [--brain <name>]

  The resume contract: what a resuming agent reads first, in order, and what it
  must re-derive rather than trust.

  --check        exit 1 unless every canonical read exists and the newest stone verifies
  --json         machine-readable contract
  --brain <name> grade a brain other than the active one`);
    process.exit(0);
}

// Validate the whole argv before reading the contract. An unknown flag or a
// missing/invalid value is a usage refusal (exit 2), never a silent default.
let check = false;
let json = false;
let brainName = null;
for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    if (arg === '--check') {
        check = true;
    } else if (arg === '--json') {
        json = true;
    } else if (arg === '--brain' || arg.startsWith('--brain=')) {
        let value;
        if (arg === '--brain') {
            value = args[i + 1];
            if (value === undefined || value === '' || String(value).startsWith('-')) {
                usageError('--brain needs a brain name');
            }
            i++;
        } else {
            value = arg.slice('--brain='.length);
            if (value === '') usageError('--brain needs a brain name');
        }
        brainName = String(value);
    } else if (arg.startsWith('-')) {
        usageError('Unknown option: ' + arg);
    } else {
        usageError('Unexpected argument: ' + arg);
    }
}

if (brainName !== null) {
    const brainMod = require('../lib/brain');
    const valid = typeof brainMod.isValidBrainName === 'function'
        ? brainMod.isValidBrainName(brainName)
        : /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(brainName) && !brainName.includes('..') && brainName.length <= 64;
    if (!valid) {
        usageError('invalid brain name: ' + JSON.stringify(brainName)
            + ' (a brain name is one path segment: a letter or digit first, then [A-Za-z0-9._-], at most 64 chars, no slashes, no "..")');
    }
}

const resume = require('../lib/resume');
let c;
try {
    c = resume.contract({ brain: brainName || undefined });
} catch (e) {
    console.error('\u274c ' + (e && e.message ? e.message : e));
    process.exit(1);
}

if (json) {
    console.log(JSON.stringify(c, null, 2));
    process.exit(check && !c.ok ? 1 : 0);
}

console.log('\n=== Resume contract (vant#792) ===');
console.log('brain: ' + c.brain + '   (' + c.dir + ')');
console.log('\nRead in this order:');
for (const r of c.reads) {
    const where = r.exists ? r.path + (r.source === 'public' ? '  [public template]' : '')
        : r.code ? r.path + '  [unreadable: ' + r.code + ']'
            : '(missing)';
    console.log('  ' + r.order + '. ' + r.label.padEnd(15) + where.padEnd(56) + r.why);
}
const proofWhere = c.proof.path || '(no stone)';
console.log('  ' + (c.reads.length + 1) + '. ' + 'proof'.padEnd(15) + proofWhere.padEnd(56) + c.proof.status + ' - ' + c.proof.detail);
if (c.stateFiles) console.log('\nMachine state: ' + c.stateFiles + ' file(s) under ' + path.join(c.dir, 'state') + '/');

console.log('\nRe-derive, do not trust:');
for (const d of c.reDerive) console.log('  - ' + d.what + '\n      ' + d.how);

console.log('\nNever trust without a check:');
for (const n of c.neverTrust) console.log('  - ' + n);

if (c.missing.length) console.log('\nMissing canonical reads: ' + c.missing.join(', '));
if (c.unreadable && c.unreadable.length) {
    console.log('\nUnreadable canonical reads (present, not readable): '
        + c.unreadable.map((u) => u.label + ' [' + u.code + ']').join(', '));
}
if (c.notGraded && c.notGraded.length) {
    console.log('\nImages not graded as a stone:');
    for (const n of c.notGraded) console.log('  - ' + n.path + '\n      ' + n.reason);
}

if (check) {
    if (c.ok) {
        console.log('\n\u2705 Contract satisfied: every canonical read exists and the stone verifies.');
        process.exit(0);
    }
    const parts = [];
    if (c.missing.length) parts.push('missing ' + c.missing.join(', '));
    if (c.unreadable && c.unreadable.length) parts.push('unreadable ' + c.unreadable.map((u) => u.label + ' [' + u.code + ']').join(', '));
    if (c.proof.status !== 'verified') parts.push('stone is ' + c.proof.status);
    console.error('\n\u274c Contract NOT satisfied: ' + parts.join('; '));
    process.exit(1);
}
process.exit(0);
