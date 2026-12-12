#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('mem-conflict-' + Date.now().toString(36));

/**
 * Memory conflict handling, the second half of vant#627.
 *
 * WHAT WAS STILL LOST AFTER THE REVISION CAS:
 *
 *   1. the SEMANTIC store (`memory/experiences`, one JSON array rewritten
 *      whole). Two writers that each loaded it before either wrote both saved
 *      their own snapshot, and the later save erased the earlier append.
 *      Measured on 273e1559 with two Memory instances: A then B left
 *      `["B-..."]` on disk - A's row was gone, and both callers were told
 *      success.
 *   2. `learn()` documents. A revision cannot ride inside a document a reader
 *      gets verbatim, so the write stayed last-wins with no way to opt into a
 *      refusal.
 *   3. no resolver: a refused write carried both versions, but nothing applied
 *      a choice or recorded that a human made one.
 *
 * NOW:
 *   - an append re-reads the on-disk list and UNIONS it with this process's
 *     rows before writing (`_save({ merge: true })`); a wipe still passes no
 *     merge, so `clear()` cannot resurrect what it erased;
 *   - `learn(key, content, { expectRev })` is an opt-in CAS. The revision lives
 *     in a reserved STATE row (state rows already CAS), and it is RESERVED
 *     before the document bytes move. No expectRev = last-wins, so the 8
 *     existing call sites are untouched;
 *   - `resolveConflict(key, { keep, value, resolvedBy, reason })` applies the
 *     choice against the row's current revision and writes a
 *     `memory_conflict_resolved` row to the audit chain;
 *   - `vant memory resolve` is the operator door: it lists the stored side and
 *     the refused side (with both revisions), applies a named winner, and
 *     answers exit code 3 for `E_MEMORY_CONFLICT` and 2 for usage.
 *
 * DISCRIMINATING: against 273e1559, L1 leaves only the later row on disk, and
 * C1 accepts the stale learn writer and overwrites the document. R1/R2 fail
 * there by absence (no resolveConflict). Controls L2, L4, C3 and R4 hold on
 * both trees and say so where they are not clean.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const brain = require(path.join(ROOT, 'lib', 'brain'));
const memoryMod = require(path.join(ROOT, 'lib', 'memory'));

const results = { passed: 0, failed: 0 };
const tests = [];
const pin = (name, fn) => tests.push({ name, fn });

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
const stamp = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

/** The persisted experience list, read straight off disk. */
async function diskExperiences() {
    const row = await brain.load('memory/experiences', { fresh: true });
    const raw = (row && typeof row === 'object' && typeof row.content === 'string') ? row.content : row;
    const doc = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return (doc && Array.isArray(doc.experiences)) ? doc.experiences : [];
}

/** The document bytes a reader gets, read straight off disk (no memo cache). */
async function diskDoc(key) {
    const parts = key.split('/');
    const category = parts[0] || 'learnings';
    const fileKey = parts.slice(1).join('/') || 'default.md';
    const row = await brain.load(category + '/' + fileKey.replace(/\.md$/, ''), { fresh: true });
    return row && typeof row.content === 'string' ? row.content : null;
}

/** Run `bin/memory.js` against THIS scratch brain (VANT_BRAIN is inherited). */
function cli(argv) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'memory.js'), ...argv], {
        cwd: ROOT, env: Object.assign({}, process.env), encoding: 'utf8', timeout: 60000
    });
    return { status: r.status, out: String(r.stdout || '') + String(r.stderr || '') };
}

/** Audit rows of one action, read off the ledger file (the cron suite's way). */
function auditRows(action) {
    try {
        const file = path.join(process.cwd(), brain.getBrainPath(), '.audit.json');
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        return (parsed.entries || []).filter((e) => e && e.action === action);
    } catch (e) {
        return [];
    }
}

// ==================== the semantic store: lost append ====================

pin('L1 a writer that loaded before a peer appended no longer erases the peer row', async () => {
    const tag = stamp();
    const A = new memoryMod.Memory();
    const B = new memoryMod.Memory();
    await A._ready;
    await B._ready;
    await A.remember('probe', { who: 'A-' + tag });
    await B.remember('probe', { who: 'B-' + tag });
    const who = (await diskExperiences()).map((e) => e && e.data && e.data.who).filter(Boolean);
    assert(who.includes('A-' + tag), 'the earlier append is gone from disk: ' + JSON.stringify(who));
    assert(who.includes('B-' + tag), 'the later append is not on disk: ' + JSON.stringify(who));
});

pin('L2 control: one writer still appends one row, in order', async () => {
    const tag = stamp();
    const A = new memoryMod.Memory();
    await A._ready;
    await A.remember('probe', { who: 'first-' + tag });
    await A.remember('probe', { who: 'second-' + tag });
    const who = (await diskExperiences()).map((e) => e && e.data && e.data.who).filter((w) => String(w).endsWith(tag));
    assert(who.join(',') === 'first-' + tag + ',second-' + tag, 'single-writer order changed: ' + JSON.stringify(who));
});

pin('L4 a save that follows no append does not duplicate a row already on disk', async () => {
    const tag = stamp();
    const A = new memoryMod.Memory();
    await A._ready;
    await A.remember('probe', { who: 'once-' + tag });
    await A._save({ merge: true });   // a second save with the same rows in memory
    const rows = (await diskExperiences()).filter((e) => e && e.data && e.data.who === 'once-' + tag);
    assert(rows.length === 1, 'merge duplicated the row: ' + rows.length);
});

pin('L3 the size cap still trims the OLDEST rows after a merge', async () => {
    const tag = stamp();
    const A = new memoryMod.Memory();
    const B = new memoryMod.Memory();
    await A._ready;
    await B._ready;
    A.maxExperiences = 2;
    B.maxExperiences = 2;
    await A.remember('cap', { who: 'a1-' + tag });
    await B.remember('cap', { who: 'b1-' + tag });
    await B.remember('cap', { who: 'b2-' + tag });
    const rows = await diskExperiences();
    assert(rows.length <= 2, 'the cap was exceeded after a merge: ' + rows.length);
    const who = rows.map((e) => e && e.data && e.data.who);
    assert(who.includes('b2-' + tag), 'the newest row was trimmed: ' + JSON.stringify(who));
});

// ==================== learn(): opt-in CAS ====================

pin('C1 a stale learn writer is REFUSED with both versions, and the document is untouched', async () => {
    const key = 'cf627/doc-' + stamp();
    const m = new memoryMod.Memory();
    await m.learn(key, 'written by A', { ttl: 600000, expectRev: 0 });
    const rev = await m.learnRev(key);
    assert(rev.rev === 1, 'the first checked write did not land on rev 1: ' + JSON.stringify(rev));

    let caught = null;
    try {
        await m.learn(key, 'written by stale B', { ttl: 600000, expectRev: 0 });
    } catch (e) { caught = e; }
    assert(caught, 'the stale learn writer was accepted (no refusal)');
    assert(caught.code === 'E_MEMORY_CONFLICT', 'expected E_MEMORY_CONFLICT, got ' + caught.code);
    const d = caught.details || {};
    assert(d.expectedRev === 0 && d.actualRev === 1,
        'the refusal does not carry both revisions: ' + JSON.stringify({ e: d.expectedRev, a: d.actualRev }));
    assert(d.current && d.current.value && typeof d.current.value.bytes === 'number',
        'the refusal does not carry the stored version: ' + JSON.stringify(d.current));
    assert(d.attempted && d.attempted.value && d.attempted.value.bytes > 0,
        'the refusal does not carry the refused version: ' + JSON.stringify(d.attempted));
    assert(await diskDoc(key) === 'written by A', 'the refused write reached the document: ' + JSON.stringify(await diskDoc(key)));
});

pin('C2 a learn writer holding the current revision lands, and moves the revision', async () => {
    const key = 'cf627/ok-' + stamp();
    const m = new memoryMod.Memory();
    await m.learn(key, 'v1', { ttl: 600000, expectRev: 0 });
    const landed = await m.learn(key, 'v2', { ttl: 600000, expectRev: 1 });
    assert(landed && landed.rev === 2, 'the accepted write did not report rev 2: ' + JSON.stringify(landed));
    assert(await diskDoc(key) === 'v2', 'the accepted write did not reach the document');
    assert((await m.learnRev(key)).rev === 2, 'the learn revision row did not advance');
});

pin('C3 control: learn() with no expectRev keeps last-wins (every pre-627 caller)', async () => {
    const key = 'cf627/lastwins-' + stamp();
    const a = new memoryMod.Memory();
    await a.learn(key, 'first', { ttl: 600000 });
    await a.learn(key, 'second', { ttl: 600000 });
    assert(await diskDoc(key) === 'second', 'the no-expectRev path changed shape: ' + JSON.stringify(await diskDoc(key)));
});

pin('C4 a document never written with expectRev reads as rev 0 and is marked legacy', async () => {
    const key = 'cf627/plain-' + stamp();
    const m = new memoryMod.Memory();
    await m.learn(key, 'plain', { ttl: 600000 });
    const rev = await m.learnRev(key);
    assert(rev.rev === 0 && rev.legacy === true, 'an unversioned document did not read as legacy rev 0: ' + JSON.stringify(rev));
});

// ==================== resolveConflict() ====================

pin('R1 resolving toward the STORED version records the decision in the audit chain', async () => {
    const key = 'cf627-resolve-' + stamp();
    const m = new memoryMod.Memory();
    await m.state(key, { body: 'stored' }, { ttl: 600000, fresh: true });
    const resolved = await m.resolveConflict(key, {
        keep: 'current', resolvedBy: 'pin-operator', reason: 'the stored version is the reviewed one'
    });
    assert(resolved && resolved.resolved === true && resolved.kept === 'current', 'resolve answered ' + JSON.stringify(resolved));
    assert(resolved.rev === 2, 'the resolution did not take the next revision: ' + JSON.stringify(resolved));

    const rows = auditRows('memory_conflict_resolved');
    const row = rows.find((r) => r.data && r.data.key === key);
    assert(row, 'no memory_conflict_resolved row landed for ' + key + ' (' + rows.length + ' rows)');
    assert(row.data.kept === 'current' && row.data.fromRev === 1 && row.data.toRev === 2,
        'the audit row does not carry the decision: ' + JSON.stringify(row.data));
    assert(row.data.resolvedBy === 'pin-operator', 'the audit row does not name the resolver: ' + JSON.stringify(row.data));
});

pin('R2 resolving toward the REFUSED version writes it, and names who chose it', async () => {
    const key = 'cf627-attempt-' + stamp();
    const m = new memoryMod.Memory();
    await m.state(key, { body: 'stored' }, { ttl: 600000, fresh: true });
    const resolved = await m.resolveConflict(key, {
        keep: 'attempted', value: { body: 'refused attempt' }, resolvedBy: 'pin-operator'
    });
    assert(resolved.rev === 2, 'the resolution rev is ' + resolved.rev);
    const env = await m.recall(key, { fresh: true, envelope: true });
    assert(env.body === 'refused attempt', 'the kept version was not written: ' + JSON.stringify(env));
    const row = auditRows('memory_conflict_resolved').find((r) => r.data && r.data.key === key);
    assert(row && row.data.kept === 'attempted', 'the audit row does not say which version was kept: ' + JSON.stringify(row && row.data));
});

pin('R3 misuse is typed: a bad choice, a missing value, an absent row and a tombstone are refused', async () => {
    const m = new memoryMod.Memory();
    const key = 'cf627-misuse-' + stamp();
    await m.state(key, 'value', { ttl: 600000, fresh: true });

    const codeOf = async (fn) => {
        try { await fn(); return null; } catch (e) { return e.code; }
    };
    assert(await codeOf(() => m.resolveConflict(key, { keep: 'whatever' })) === 'MEMORY_INPUT_INVALID',
        'a bad keep was not refused typed');
    assert(await codeOf(() => m.resolveConflict(key, { keep: 'attempted' })) === 'MEMORY_INPUT_INVALID',
        'keep attempted without a value was not refused typed');
    assert(await codeOf(() => m.resolveConflict('cf627-absent-' + stamp(), { keep: 'current' })) === 'MEMORY_INPUT_INVALID',
        'an absent row was not refused typed');

    const gone = 'cf627-gone-' + stamp();
    await m.state(gone, 'live', { ttl: 600000, fresh: true });
    await m.forget(gone, { ttl: 600000, by: 'pin' });
    assert(await codeOf(() => m.resolveConflict(gone, { keep: 'current' })) === 'MEMORY_INPUT_INVALID',
        'a tombstone was not refused typed');
});

pin('R4 control: no call, no resolution row (the audit chain is not noisy)', async () => {
    const key = 'cf627-noop-' + stamp();
    const m = new memoryMod.Memory();
    await m.state(key, 'quiet', { ttl: 600000, fresh: true });
    const rows = auditRows('memory_conflict_resolved').filter((r) => r.data && r.data.key === key);
    assert(rows.length === 0, 'a plain write recorded a resolution row');
});

// ==================== the CLI door (vant memory resolve) ====================

pin('R5 the CLI lists BOTH sides with their revisions and exits 3 on a stale rev, without writing', async () => {
    const key = 'cf627-cli-list-' + stamp();
    const m = new memoryMod.Memory();
    await m.state(key, { body: 'stored' }, { ttl: 600000, fresh: true });
    await m.state(key, { body: 'stored' }, { ttl: 600000, expectRev: 1 });   // rev 2

    const r = cli(['resolve', key, '--expect-rev', '1', '--attempted', '{"body":"refused"}']);
    assert(r.status === 3, 'a stale --expect-rev did not exit 3: ' + r.status + ' | ' + r.out);
    assert(/E_MEMORY_CONFLICT/.test(r.out), 'the refusal did not name E_MEMORY_CONFLICT: ' + r.out);
    assert(/Stored: rev 2/.test(r.out), 'the stored revision is not printed: ' + r.out);
    assert(/Refused: rev 1/.test(r.out), 'the refused revision is not printed: ' + r.out);
    assert(/"stored"/.test(r.out) && /"refused"/.test(r.out), 'both values are not printed: ' + r.out);

    const after = await m.stateRevision(key);
    assert(after.rev === 2, 'the listing wrote the row: ' + JSON.stringify(after));
    const rows = auditRows('memory_conflict_resolved').filter((row) => row.data && row.data.key === key);
    assert(rows.length === 0, 'a listing recorded a resolution row: ' + rows.length);
});

pin('R6 control: a matching --expect-rev exits 0 and says there is no conflict', async () => {
    const key = 'cf627-cli-clean-' + stamp();
    const m = new memoryMod.Memory();
    await m.state(key, 'current', { ttl: 600000, fresh: true });
    const r = cli(['resolve', key, '--expect-rev', '1', '--attempted', '"refused"']);
    assert(r.status === 0, 'a matching revision did not exit 0: ' + r.status + ' | ' + r.out);
    assert(/No conflict/.test(r.out), 'the clean answer is not stated: ' + r.out);
});

pin('R7 the CLI resolves toward the stored side and names the resolver and reason in the audit chain', async () => {
    const key = 'cf627-cli-keep-' + stamp();
    const m = new memoryMod.Memory();
    await m.state(key, { body: 'stored' }, { ttl: 600000, fresh: true });

    const r = cli(['resolve', key, '--keep', 'current', '--by', 'cli-pin', '--reason', 'the stored version is reviewed']);
    assert(r.status === 0, 'the resolution did not exit 0: ' + r.status + ' | ' + r.out);
    assert(/kept:\s+current/.test(r.out), 'the kept side is not printed: ' + r.out);
    assert(/rev:\s+1 -> 2/.test(r.out), 'the revision move is not printed: ' + r.out);

    const row = auditRows('memory_conflict_resolved').find((x) => x.data && x.data.key === key);
    assert(row, 'the CLI resolution left no audit row for ' + key);
    assert(row.data.kept === 'current' && row.data.fromRev === 1 && row.data.toRev === 2,
        'the audit row does not carry the decision: ' + JSON.stringify(row.data));
    assert(row.data.resolvedBy === 'cli-pin' && row.data.reason === 'the stored version is reviewed',
        'the audit row does not name who and why: ' + JSON.stringify(row.data));
});

pin('R8 the CLI can keep the REFUSED side through --attempted, and writes it', async () => {
    const key = 'cf627-cli-attempt-' + stamp();
    const m = new memoryMod.Memory();
    await m.state(key, { body: 'stored' }, { ttl: 600000, fresh: true });

    const r = cli(['resolve', key, '--keep', 'attempted', '--attempted', '{"body":"refused"}', '--by', 'cli-pin']);
    assert(r.status === 0, 'keeping the refused side did not exit 0: ' + r.status + ' | ' + r.out);
    const after = await m.stateRevision(key);
    assert(after.rev === 2 && after.value && after.value.body === 'refused',
        'the refused value did not land: ' + JSON.stringify(after));
});

pin('R9 misuse is usage (exit 2), not a crash or a silent write', async () => {
    const key = 'cf627-cli-misuse-' + stamp();
    const m = new memoryMod.Memory();
    await m.state(key, 'value', { ttl: 600000, fresh: true });

    const missing = cli(['resolve']);
    assert(missing.status === 2, 'a missing key did not exit 2: ' + missing.status);
    const badKeep = cli(['resolve', key, '--keep', 'whatever']);
    assert(badKeep.status === 2, 'a bad --keep did not exit 2: ' + badKeep.status);
    const missingValue = cli(['resolve', key, '--keep', 'merged']);
    assert(missingValue.status === 2, 'a missing merged value did not exit 2: ' + missingValue.status);
    const after = await m.stateRevision(key);
    assert(after.rev === 1, 'a usage refusal wrote the row: ' + JSON.stringify(after));
});

(async () => {
    for (const { name, fn } of tests) {
        try {
            await fn();
            results.passed++;
            console.log('  \u2713 ' + name);
        } catch (e) {
            results.failed++;
            console.log('  \u2717 ' + name + ': ' + ((e && e.message) || e));
        }
    }
    console.log('\n=== memory conflicts: ' + results.passed + ' passed, ' + results.failed + ' failed ===');
    process.exit(results.failed > 0 ? 1 : 0);
})();
