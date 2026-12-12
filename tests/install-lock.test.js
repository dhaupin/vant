#!/usr/bin/env node
/**
 * Install-level writer lock (vant#659)
 *
 * THE GAP. Two installs can point at one `models/` directory: a CLI and a
 * server, two checkouts, a container and its host. `lib/lock.js` serializes one
 * resource inside one brain and `lib/brain-lock.js` answers who may write a
 * brain, but nothing detected or refused a SECOND process over the same tree.
 * Measured on the pre-fix tree: two processes both wrote the same models file,
 * neither refused, and no row said two writers were there.
 *
 * THE FIX under test: `lib/install-lock.js` - one lockfile per models root
 * (`models/.locks-global/install-root.lock`), a refusal that names the holder,
 * a heartbeat that keeps a live holder inside its window, and a stale reclaim
 * that writes `install-lock:stale-reclaimed` to the audit ledger.
 *
 * DISCRIMINATION, stated honestly. `lib/install-lock.js` does not exist on the
 * pre-fix tree, so EVERY pin here fails there with MODULE_NOT_FOUND - a missing
 * contract, not a behaviour flip. The behavioural halves are proved by removing
 * one seam at a time (see the note on each pin): P4 fails without the reclaim
 * audit call, P5's held half fails when heartbeat() does nothing, P2/P3 fail
 * when the refusal stops reading the holder, and P7 fails without the forced
 * row. P1, P6 and P10 are controls and hold both ways.
 *
 * Pins:
 *   P1  CONTROL: a free models root takes the lock and releases it
 *   P2  a second process is REFUSED (real child, real lockfile)
 *   P3  the refusal names the holder pid and the override
 *   P4  a stale lock is reclaimed and the takeover is in the audit ledger
 *   P5  a heartbeat keeps a live holder out of the stale window (and without
 *       one the same peer takes over - the discriminating half)
 *   P6  release() removes only the caller's own lock
 *   P7  forceReclaim() takes a live lock and records `install-lock:forced`
 *   P8  the health row WARNS on a stale lock and is ok when none is held
 *   P9  CONTROL: a live holder reads ok, not warn, and its section is drawn
 *   P10 status() is read-only: two calls agree and the file does not change
 *
 * Each pin uses its OWN temp models root; the audit pins run in a child whose
 * cwd is that root, because lib/audit.js resolves its root at load time.
 *
 * Run: node tests/install-lock.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const il = require(path.join(ROOT, 'lib', 'install-lock'));

const results = { passed: 0, failed: 0 };
const roots = [];

function report(name, ok, err) {
    if (ok) { results.passed++; console.log('  ✓ ' + name); }
    else {
        results.failed++;
        console.log('  ✗ ' + name + ': ' + (err === undefined ? 'assertion failed' : err));
    }
}

function tmpRoot() {
    const r = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-installlock-'));
    roots.push(r);
    return r;
}

/** Run one probe in a child whose cwd is `root` (so models/ resolves there). */
function probe(root, body) {
    const file = path.join(root, 'probe.js');
    fs.writeFileSync(file, [
        'const ROOT = ' + JSON.stringify(ROOT) + ';',
        "const il = require(ROOT + '/lib/install-lock');",
        "const audit = require(ROOT + '/lib/audit');",
        "const fs = require('fs');",
        "const path = require('path');",
        "const out = (x) => console.log('##' + JSON.stringify(x));",
        body,
        ''
    ].join('\n'));
    const run = cp.spawnSync(process.execPath, [file], {
        cwd: root,
        encoding: 'utf8',
        timeout: 120000,
        env: Object.assign({}, process.env, { VANT_BRAIN: '' })
    });
    const lines = String(run.stdout || '').split('\n').filter((l) => l.startsWith('##'));
    let json = null;
    try { json = JSON.parse(lines[lines.length - 1].slice(2)); } catch (e) { json = null; }
    return { status: run.status, json, stdout: run.stdout, stderr: run.stderr };
}

function plant(models, body, ageMs) {
    const file = il.lockPath(models);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(body));
    if (ageMs) {
        const when = new Date(Date.now() - ageMs);
        fs.utimesSync(file, when, when);
    }
    return file;
}

function spin(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* deliberate short wait */ }
}

try {
    // ------------------------------------------------------------------ P1 ---
    // CONTROL: the plain path works, and the file lands at the install root.
    {
        const root = tmpRoot();
        const models = path.join(root, 'models');
        const before = il.status({ modelRoot: models });
        const got = il.acquire({ modelRoot: models });
        const held = il.status({ modelRoot: models });
        const rel = il.release({ modelRoot: models });
        const after = il.status({ modelRoot: models });
        report('P1 CONTROL: a free models root takes the lock and releases it',
            before.present === false && got.ok === true && got.reason === 'acquired'
                && held.present === true && held.pid === process.pid
                && /\.locks-global[\\/]install-root\.lock$/.test(String(got.path))
                && rel.released === true && after.present === false,
            JSON.stringify({ before, got: { ok: got.ok, path: got.path }, held: { present: held.present, pid: held.pid }, rel }));
    }

    // --------------------------------------------------------------- P2/P3 ---
    // THE FINDING: a second process over the same models root. It runs in its
    // own child with the same cwd, so the lockfile is the only thing between
    // them. Pre-fix, both wrote with no refusal and nothing named a holder.
    {
        const root = tmpRoot();
        const models = path.join(root, 'models');
        const mine = il.acquire({ modelRoot: models });
        const r = probe(root, [
            'const res = il.acquire({ waitMs: 0 });',
            'out({ ok: res.ok, reason: res.reason, requester: process.pid,',
            '  holderPid: res.holder && res.holder.pid, detail: res.detail, path: res.path });'
        ].join('\n'));
        const j = r.json || {};
        report('P2 a second process over one models root is REFUSED, naming the holder pid',
            mine.ok === true && r.status === 0 && j.ok === false && j.reason === 'held'
                && j.holderPid === process.pid && j.holderPid !== j.requester,
            JSON.stringify({ status: r.status, j, err: (r.stderr || '').trim().split('\n').pop() }));
        report('P3 the refusal names the holder and how to override it',
            new RegExp('pid ' + process.pid).test(String(j.detail || ''))
                && /forceReclaim/.test(String(j.detail || '')),
            JSON.stringify({ detail: j.detail }));
        il.release({ modelRoot: models });
    }

    // ------------------------------------------------------------------ P4 ---
    // A holder that died leaves the file. A peer may take it, and the takeover
    // must be evidence: remove the audit call and this pin fails (behavioural).
    {
        const root = tmpRoot();
        const models = path.join(root, 'models');
        plant(models, { pid: 999999, at: Date.now() - 60000 }, 60000);
        const r = probe(root, [
            'const res = il.acquire({ staleMs: 300, graceMs: 0, waitMs: 0 });',
            "const rows = (audit.getLedger().entries || []).filter((e) => e.action === 'install-lock:stale-reclaimed');",
            'out({ ok: res.ok, reason: res.reason, reclaimed: res.reclaimed && res.reclaimed.pid,',
            '  rows: rows.length, deadPid: rows.length ? rows[rows.length - 1].data.deadPid : null });'
        ].join('\n'));
        const j = r.json || {};
        report('P4 a stale lock is reclaimed and the takeover is recorded in the ledger',
            r.status === 0 && j.ok === true && j.reclaimed === 999999
                && j.rows === 1 && j.deadPid === 999999,
            JSON.stringify({ status: r.status, j, err: (r.stderr || '').trim().split('\n').pop() }));
    }

    // ------------------------------------------------------------------ P5 ---
    // A live holder whose body outlives the window keeps its lock by beating.
    // The discriminating half: the same peer DOES take over when nobody beats.
    {
        const root = tmpRoot();
        const models = path.join(root, 'models');
        const mine = il.acquire({ modelRoot: models, staleMs: 1200, graceMs: 0 });
        spin(1300);
        const beat = il.heartbeat({ modelRoot: models });
        spin(300);
        const kept = probe(root, 'const res = il.acquire({ staleMs: 1200, graceMs: 0, waitMs: 0 });'
            + 'out({ ok: res.ok, reason: res.reason, reclaimed: !!res.reclaimed });');
        il.release({ modelRoot: models });

        // No heartbeat this time: the same age, so the peer takes over.
        const again = il.acquire({ modelRoot: models, staleMs: 1200, graceMs: 0 });
        spin(1300);
        const stole = probe(root, 'const res = il.acquire({ staleMs: 1200, graceMs: 0, waitMs: 0 });'
            + 'out({ ok: res.ok, reason: res.reason, reclaimed: !!res.reclaimed });');
        il.release({ modelRoot: models });
        const a = kept.json || {};
        const b = stole.json || {};
        report('P5 a heartbeat keeps a live holder inside its window (and without one the peer takes over)',
            mine.ok === true && beat.beat === true && a.ok === false && a.reason === 'held'
                && again.ok === true && b.ok === true && b.reclaimed === true,
            JSON.stringify({ beat, kept: a, stole: b }));
    }

    // ------------------------------------------------------------------ P6 ---
    // CONTROL (ownership): release in a process that does not hold the lock
    // leaves the holder's file alone. Removing a peer's lock puts two writers in
    // one tree, so this is the safety half.
    {
        const root = tmpRoot();
        const models = path.join(root, 'models');
        const file = plant(models, { pid: 999999, at: Date.now() });
        const rel = il.release({ modelRoot: models });
        const after = il.status({ modelRoot: models });
        report('P6 release() removes only its own lock and leaves a peer lock in place',
            fs.existsSync(file) && rel.released === false && after.present === true
                && after.pid === 999999,
            JSON.stringify({ rel, after: { present: after.present, pid: after.pid } }));
    }

    // ------------------------------------------------------------------ P7 ---
    // The deliberate override: take a LIVE lock and record who was displaced.
    // Remove the `install-lock:forced` row and this pin fails (behavioural).
    {
        const root = tmpRoot();
        const models = path.join(root, 'models');
        plant(models, { pid: 999999, at: Date.now() });
        const r = probe(root, [
            'const res = il.forceReclaim();',
            "const rows = (audit.getLedger().entries || []).filter((e) => e.action === 'install-lock:forced');",
            'out({ reclaimed: res.reclaimed, displaced: res.holder && res.holder.pid,',
            '  rows: rows.length, displacedInRow: rows.length ? rows[rows.length - 1].data.displacedPid : null,',
            '  present: il.status().present });'
        ].join('\n'));
        const j = r.json || {};
        report('P7 forceReclaim() takes a live lock and records install-lock:forced',
            r.status === 0 && j.reclaimed === true && j.displaced === 999999
                && j.rows === 1 && j.displacedInRow === 999999 && j.present === false,
            JSON.stringify({ status: r.status, j, err: (r.stderr || '').trim().split('\n').pop() }));
    }

    // --------------------------------------------------------------- P8/P9 ---
    // The health row. P8 is the finding (a stale lock was invisible); P9 is the
    // control (a live holder is normal operation, not a warn), plus the R27-4
    // rule that every row id has a drawn section.
    {
        const root = tmpRoot();
        const models = path.join(root, 'models');
        const brainPath = path.join(models, 'private', 'vant');
        fs.mkdirSync(brainPath, { recursive: true });
        fs.writeFileSync(path.join(brainPath, 'identity.md'), 'NAME: pin\n');
        const health = require(path.join(ROOT, 'lib', 'health-report'));
        const rowOf = (rep) => rep.checks.find((c) => c.id === 'install-lock');

        const absent = rowOf(health.collect({ brainPath }));
        plant(models, { pid: 999999, at: Date.now() - 660000 }, 660000);
        const stale = rowOf(health.collect({ brainPath }));
        fs.unlinkSync(il.lockPath(models));
        plant(models, { pid: process.pid, at: Date.now() });
        const live = rowOf(health.collect({ brainPath }));
        fs.unlinkSync(il.lockPath(models));

        const sections = require(path.join(ROOT, 'lib', 'health-human')).SECTIONS.map(([id]) => id);
        report('P8 the health row WARNS on a stale install lock and names the displaced pid',
            absent && absent.status === 'ok'
                && stale && stale.status === 'warn' && /STALE install lock/.test(stale.detail)
                && /999999/.test(stale.detail)
                && stale.data && stale.data.modelRoot === models,
            JSON.stringify({ absent: absent && absent.status, stale: stale && stale.detail }));
        report('P9 CONTROL: a live holder reads ok, and the row has a drawn section',
            !!live && live.status === 'ok'
                && new RegExp('pid ' + process.pid).test(String(live.detail || ''))
                && !/STALE/.test(String(live.detail || ''))
                && sections.includes('install-lock'),
            JSON.stringify({ live: live && live.detail, sectioned: sections.includes('install-lock') }));
    }

    // ----------------------------------------------------------------- P10 ---
    // CONTROL (read-only): status() is a probe, not a writer.
    {
        const root = tmpRoot();
        const models = path.join(root, 'models');
        const file = plant(models, { pid: 4242, at: Date.now() }, 5000);
        const bytes = fs.readFileSync(file, 'utf8');
        const mtime = fs.statSync(file).mtimeMs;
        const a = il.status({ modelRoot: models });
        const b = il.status({ modelRoot: models });
        // `heldMs` is a live age, so it may tick by a millisecond between two
        // calls; the file's bytes, mtime and inode are what read-only means.
        report('P10 status() is read-only: two calls agree and the lockfile does not change',
            a.present === true && b.present === true && a.pid === b.pid && a.ino === b.ino
                && Math.abs(b.heldMs - a.heldMs) <= 50
                && fs.readFileSync(file, 'utf8') === bytes && fs.statSync(file).mtimeMs === mtime,
            JSON.stringify({ a, b }));
    }
} finally {
    for (const root of roots) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* tmp cleanup is best effort */ }
    }
}

console.log(`\n=== install lock: ${results.passed} passed, ${results.failed} failed ===`);
process.exit(results.failed > 0 ? 1 : 0);
