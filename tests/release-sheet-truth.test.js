#!/usr/bin/env node
/**
 * Release-sheet truth pins (T0G0FT-VANT-DXVVM).
 *
 * The sheets in `release/` are instructions an owner follows at cut time, so a
 * stale one is worse than a missing one: it sends someone to a path that no
 * longer holds the answer, or to a tarball measurement that described a tree
 * three merges ago.
 *
 * The task list moved into a store (`labs/tasks/`, T1271-VANT-KY8WD) and
 * `labs/TASKS.md` became a pointer. That makes two things false the moment they
 * drift, and both are graded here rather than by reading the prose:
 *
 *   R1  no sheet presents `labs/TASKS.md` as the list (the pointer may be named,
 *       but only in a line that says it is a pointer)
 *   R2  a sheet that names the ledger names `labs/tasks/`
 *   R3  every task key a sheet names is recorded in the store (a lane row, or a
 *       dated log note when the base is already taken) - the shape that let
 *       T1266-VANT-474TA ship with no row at all
 *   R4  the two measurement sheets agree on the entry count, the two sizes and
 *       the digest, and the owner sheet keeps the re-measure instruction
 *   R5  the owner sheet's pre-check list carries the store gate and the key gate
 *   R6  every `release/` and `tests/` path a sheet names exists
 *   R7  no changelog, sheet or store file carries a leftover merge marker
 *
 * What was measured, so nobody has to trust the header:
 *
 *   - R5/R5c fail with `git checkout HEAD -- release` (the pre-pass sheets do not
 *     name the store gate and do not say where the ledger lives).
 *   - R4c fails when one sheet's entry count is edited by one (943 vs 942); the
 *     pair is two copies of one measurement, and only agreement is a claim.
 *   - R3 failed on three keys before their records were added (T1271-VANT-Q7X3K,
 *     T1268-VANT-9E9P5 and T1272-VANT-69SH8, all named in these notes with no row
 *     anywhere) - the same shape that let T1266-VANT-474TA ship unrecorded.
 *   - R1, R2, R4b, R4d and R6 are shape guards: they hold on both trees and exist
 *     so the next edit cannot quietly undo them.
 *
 * Run: node tests/release-sheet-truth.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const RELEASE = path.join(ROOT, 'release');
const STORE = path.join(ROOT, 'labs', 'tasks');

let pass = 0, fail = 0;
const failures = [];
function ok(name, cond, detail) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; failures.push(name); console.log('  \u2717 ' + name + (detail ? ' :: ' + String(detail).slice(0, 300) : '')); }
}

const sheets = fs.readdirSync(RELEASE).filter((f) => f.endsWith('.md')).sort();
const read = (f) => fs.readFileSync(path.join(RELEASE, f), 'utf8');
const text = new Map(sheets.map((f) => [f, read(f)]));

// The lane tables AND the dated log notes count as a record: a key whose base is
// already taken by a merged row is written down in the log rather than added as a
// second row, because one number belongs to one task (the store refuses it).
function storeFiles(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...storeFiles(full));
        else if (entry.name.endsWith('.md')) out.push(full);
    }
    return out;
}
const storeText = storeFiles(STORE).map((f) => fs.readFileSync(f, 'utf8')).join('\n');
const storeKeys = new Set((storeText.match(/T[0-9A-Z]{4,5}-[A-Z]+-[A-Z0-9]{5}/g) || []));

console.log('\n\ud83d\udcc4 RELEASE SHEET TRUTH\n');

// R1/R2 - the ledger is the store; the pointer may only be called a pointer.
const pointerMisuse = [];
const ledgerLines = [];
for (const [file, body] of text) {
    body.split('\n').forEach((line) => {
        const claimsTheList = /(task (list|ledger)|TASK KEYS|the list\b)/i.test(line);
        if (/labs\/TASKS\.md/.test(line) && claimsTheList && !/pointer/i.test(line)) pointerMisuse.push(`${file}: ${line.trim().slice(0, 90)}`);
        if (/(task (list|ledger)|TASK KEYS)/i.test(line) && /labs\//.test(line) && !/labs\/tasks\//.test(line)) ledgerLines.push(`${file}: ${line.trim().slice(0, 90)}`);
    });
}
ok('R1 no sheet presents labs/TASKS.md as the list', pointerMisuse.length === 0, pointerMisuse.join(' | '));
ok('R2 a sheet naming the ledger names labs/tasks/', ledgerLines.length === 0, ledgerLines.join(' | '));

// R3 - a key a sheet names must have a row, or the sheet cites a task nobody recorded.
const missing = [];
for (const [file, body] of text) {
    for (const key of new Set(body.match(/T[0-9A-Z]{4,5}-[A-Z]+-[A-Z0-9]{5}/g) || [])) {
        if (!storeKeys.has(key)) missing.push(`${file}: ${key}`);
    }
}
ok('R3 every task key a release sheet names is recorded in the store', missing.length === 0, missing.join(', '));
ok('R3b the store itself reads (control)', storeKeys.size > 100, `keys=${storeKeys.size}`);

// R4 - the owner sheet and the RC sheet are two copies of one measurement.
const owner = text.get('v0.8.6-owner-steps.md') || '';
const rc = text.get('v0.8.6-rc-package-docker.md') || '';
const digests = (body) => [...new Set(body.match(/\b[0-9a-f]{64}\b/g) || [])];
const ownerDigest = digests(owner);
const rcDigest = digests(rc);
ok('R4 both measurement sheets exist', Boolean(owner) && Boolean(rc), `owner=${owner.length} rc=${rc.length}`);
ok('R4b the sheets carry the same tarball digest', ownerDigest.length > 0 && rcDigest.length > 0 && ownerDigest.some((d) => rcDigest.includes(d)), `owner=${ownerDigest} rc=${rcDigest}`);

// The head moves while a release pass runs, so a sheet may carry several
// measurements. The property is therefore agreement FOR ONE HEAD: the head the
// owner sheet measures must appear in the rc sheet's per-head table with the same
// entries, sizes and digest. Two sheets drifting apart is the failure mode; two
// sheets describing different heads is not.
const ownerHead = (owner.match(/Measured head: `axolotl` `([0-9a-f]{7,40})`/) || [])[1];
const ownerPack = owner.match(/`([\d,]{7,})` bytes packed/) || owner.match(/([\d,]{7,}) bytes packed/);
const ownerUnpack = owner.match(/`([\d,]{7,})` bytes unpacked/) || owner.match(/([\d,]{7,}) bytes unpacked/);
const ownerEntries = owner.match(/\*\*(\d[\d,]*) entries\*\*/) || owner.match(/(\d[\d,]*) entries/);
const rows = new Map();
for (const line of rc.split('\n')) {
    const m = line.match(/^\| `([0-9a-f]{7,40})`(?: \(current\))? \| ([\d,]+) \| ([\d,]+) \| ([\d,]+) \| `([0-9a-f]{40,64})` \|/);
    if (m) rows.set(m[1], { entries: m[2], packed: m[3], unpacked: m[4], digest: m[5] });
}
ok('R4c the owner sheet names the head it measured', Boolean(ownerHead), String(ownerHead));
const ownerRow = ownerHead ? rows.get(ownerHead.slice(0, 8)) || rows.get(ownerHead) : null;
ok('R4c2 the rc table carries the head the owner sheet measured', Boolean(ownerRow), `head=${ownerHead} rows=${[...rows.keys()].join(',')}`);
if (ownerRow) {
    ok('R4c3 the sheets agree on the entries', ownerEntries && ownerEntries[1] === ownerRow.entries, `owner=${ownerEntries && ownerEntries[1]} rc=${ownerRow.entries}`);
    ok('R4c4 the sheets agree on the packed bytes', ownerPack && ownerPack[1] === ownerRow.packed, `owner=${ownerPack && ownerPack[1]} rc=${ownerRow.packed}`);
    ok('R4c5 the sheets agree on the unpacked bytes', ownerUnpack && ownerUnpack[1] === ownerRow.unpacked, `owner=${ownerUnpack && ownerUnpack[1]} rc=${ownerRow.unpacked}`);
}
ok('R4d the owner sheet keeps the re-measure instruction', /If more PRs land on `axolotl` before the tag, the measure must be run once more at the final head/.test(owner));

// R5 - the pre-check list is the gate set; the store gate is part of it now.
ok('R5 the owner pre-check list names the store gate', /tasks:check/.test(owner));
ok('R5b the owner pre-check list names the key gate', /lint:task-ids/.test(owner));
ok('R5c the owner sheet says where the ledger lives', /labs\/tasks\//.test(owner));

// R6 - a path a sheet names must exist, or the owner follows a dead end.
const deadPaths = [];
for (const [file, body] of text) {
    for (const rel of new Set(body.match(/`(release|tests)\/[A-Za-z0-9._/-]+`/g) || [])) {
        const clean = rel.replace(/`/g, '');
        if (clean.includes('*') || clean.endsWith('/')) continue;
        if (!fs.existsSync(path.join(ROOT, clean))) deadPaths.push(`${file}: ${clean}`);
    }
}
ok('R6 every release/ and tests/ path a sheet names exists', deadPaths.length === 0, deadPaths.join(', '));

// R7 - a merge marker is a resolution nobody finished. axolotl shipped two of them
// in CHANGELOG.md (from a release-sheet lane, of all places) and every gate passed,
// because nothing reads the file for that shape. The files this suite owns are
// graded here: the changelog, the feed generated from it, the sheets, and the store.
const MARKED = ['CHANGELOG.md', 'web/home/src/generated/changelog.json',
    ...sheets.map((f) => path.join('release', f)),
    ...storeFiles(STORE).map((f) => path.relative(ROOT, f))];
const marked = [];
for (const rel of MARKED) {
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full)) continue;
    const body = fs.readFileSync(full, 'utf8');
    const hasRef = /^(<<<<<<< |>>>>>>> )/m.test(body);
    body.split('\n').forEach((line, n) => {
        // A bare '=======' is a legal setext heading underline; it is a marker only
        // when the same file also carries a '<' or '>' marker line with a ref.
        if (/^(<<<<<<< |>>>>>>> )/.test(line) || (hasRef && line === '=======')) marked.push(`${rel}:${n + 1}`);
    });
}
ok('R7 no changelog, sheet or store file carries a merge marker', marked.length === 0, marked.join(', '));
ok('R7b the marker scan reads the changelog (control)', MARKED.includes('CHANGELOG.md') && fs.existsSync(path.join(ROOT, 'CHANGELOG.md')));

console.log(`\nRESULTS: ${pass} passed, ${fail} failed`);
if (fail > 0) {
    console.error('failed: ' + failures.join(', '));
    process.exit(1);
}
