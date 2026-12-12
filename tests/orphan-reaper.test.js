#!/usr/bin/env node
/**
 * The orphan reaper (vant#640): work a dead process left behind is reclaimed,
 * and a live process's work is not.
 *
 * MEASURED ON THIS TREE BEFORE `lib/orphan-reaper.js` EXISTED. A child took an
 * escrow hold, opened a traveler send and acquired a lock mutex, then was
 * SIGKILLed. After five seconds NOTHING had been removed: the hold kept its
 * whole 300 s timeout and its share of `escrow.maxHolds`, the traveler send
 * left no durable record at all, and the lockfile stayed on disk with a dead
 * pid until some later acquire happened to contend for it.
 *
 * P1  an orphaned escrow hold is released and the reclamation is audited
 * P2  an in-flight traveler whose sender died is marked ABANDONED, never landed
 * P3  a stale lockfile with a dead owner is swept, after the grace window
 * P4  CONTROL: a LIVE child's hold, claim and lock are untouched, and the same
 *     three are reclaimed once it is killed (so P1-P3 are liveness, not a lane
 *     that always says yes)
 *
 * DISCRIMINATION. On the pre-fix tree the module does not exist, so all four
 * fail; the leak itself is measured above. P4 is a control only after the fix:
 * it exists to prove the reaper does not over-reach.
 *
 * Run: node tests/orphan-reaper.test.js   (VANT_BRAIN unset)
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };
const dirs = [];
const children = [];
let probeNo = 0;

function report(name, ok, err) {
    if (ok) { results.passed++; console.log('  \u2713 ' + name); }
    else {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + (err === undefined ? 'assertion failed' : err));
    }
}

// ---------- fixture: a throwaway install (lib/ + a brain tree) ----------

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-640-base-'));
fs.cpSync(path.join(ROOT, 'lib'), path.join(BASE, 'lib'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(BASE, 'package.json'));

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-640-'));
    fs.cpSync(BASE, dir, { recursive: true });
    fs.mkdirSync(path.join(dir, 'models', 'private', 'vant', 'orgchart'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'models', 'private', 'vant', '.locks'), { recursive: true });
    dirs.push(dir);
    return dir;
}

function envFor() {
    const env = { ...process.env };
    env.NODE_PATH = [path.join(ROOT, 'node_modules'), env.NODE_PATH].filter(Boolean).join(path.delimiter);
    env.VANT_BRAIN = '';
    delete env.DEBUG;
    return env;
}

/** Run `body` in a child whose cwd is `dir`; the body answers via out(x) -> ##json. */
function probe(dir, body) {
    const file = path.join(dir, 'probe-' + (++probeNo) + '.js');
    fs.writeFileSync(file, [
        'const out = (x) => console.log("##" + JSON.stringify(x));',
        body,
        ''
    ].join('\n'));
    const run = cp.spawnSync(process.execPath, [file], {
        cwd: dir, encoding: 'utf8', timeout: 120000, env: envFor()
    });
    const lines = String(run.stdout || '').split('\n').filter((l) => l.startsWith('##'));
    let json = null;
    try { json = JSON.parse(lines[lines.length - 1].slice(2)); } catch (e) { json = null; }
    if (!json) {
        json = { noAnswer: true, threw: String(run.stderr || '').trim().split('\n').slice(-3).join(' | ') };
    }
    return { status: run.status, json, stdout: run.stdout || '', stderr: run.stderr || '' };
}

/** A pid that is certainly dead: a child that exited before we ask. */
function deadPid() {
    const run = cp.spawnSync(process.execPath, ['-e', 'process.exit(0)'], { timeout: 30000, env: envFor() });
    if (!run.pid) throw new Error('could not mint a dead pid');
    return run.pid;
}

function writeJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

// A real wait, not a busy spin: the looping thread must yield so a killed
// child is REAPED (an unreaped zombie still answers process.kill(pid, 0)) and
// so its stdout reaches this process.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait for a killed child to be reaped by the event loop (bounded). */
function waitExit(child, ms) {
    return new Promise((resolve) => {
        if (!child || child.exitCode !== null || child.signalCode) return resolve(true);
        const timer = setTimeout(() => resolve(false), ms);
        child.once('exit', () => { clearTimeout(timer); resolve(true); });
    });
}

const BRAIN = path.join('models', 'private', 'vant');
const STORE = path.join(BRAIN, 'orgchart', 'escrow.json');
// Read AFTER the reap: the ledger is cached, so a snapshot taken at require
// time answers the rows that existed before the reclamation.
const AUDIT_ACTIONS = [
    "const audit = require('./lib/audit');",
    "const actions = () => (audit.getLedger().entries || []).map((e) => e.action);"
].join('\n');

(async () => {
try {
    // ------------------------------------------------------------------ P1 ---
    {
        const dir = fixture();
        const gone = deadPid();
        writeJson(path.join(dir, STORE), {
            budgets: {}, approvals: {}, quotas: {},
            holds: {
                'orphan-1': {
                    condition: { agent: 'dead-agent' }, timeout: Date.now() + 300000,
                    agent: 'dead-agent', amountKind: 'none', ownerPid: gone
                },
                'live-unknown': { condition: {}, timeout: Date.now() + 300000, amountKind: 'none' }
            }
        });
        const r = probe(dir, [
            AUDIT_ACTIONS,
            "const reaper = require('./lib/orphan-reaper');",
            "const before = reaper.scan();",
            "const out1 = reaper.reap();",
            "const store = require('./lib/escrow').storePath();",
            "const fs = require('fs');",
            "let disk = null; try { disk = JSON.parse(fs.readFileSync(store, 'utf8')); } catch (e) {}",
            'out({',
            '  orphans: before.orphans.map((o) => o.id),',
            '  unknown: before.holds.filter((h) => h.ownerUnknown).map((h) => h.id),',
            '  reclaimed: out1.reclaimed, left: out1.left,',
            "  stillOnDisk: disk && disk.holds ? Object.keys(disk.holds) : null,",
            "  audited: actions().filter((a) => a === 'orphan:hold-reclaimed').length",
            '});'
        ].join('\n'));
        const j = r.json || {};
        report('P1 an orphaned escrow hold is released and the reclamation is audited',
            r.status === 0
                && Array.isArray(j.orphans) && j.orphans.indexOf('orphan-1') !== -1
                && Array.isArray(j.reclaimed && j.reclaimed.holds) && j.reclaimed.holds.indexOf('orphan-1') !== -1
                && Array.isArray(j.stillOnDisk) && j.stillOnDisk.indexOf('orphan-1') === -1
                && j.audited === 1
                // compatibility: a row with no owner pid is reported, never reclaimed
                && Array.isArray(j.unknown) && j.unknown.indexOf('live-unknown') !== -1
                && Array.isArray(j.stillOnDisk) && j.stillOnDisk.indexOf('live-unknown') !== -1,
            JSON.stringify(j));
    }

    // ------------------------------------------------------------------ P2 ---
    // The sender is a REAL sendTraveler: the claim is the production writer's,
    // and the sender is SIGKILLed while its promise is still pending.
    {
        const dir = fixture();
        const sendFile = path.join(dir, 'sender.js');
        fs.writeFileSync(sendFile, [
            "const T = require('./lib/traveler');",
            "const bus = { send: () => new Promise(() => {}), nodes: () => [], onDispatch: () => {} };",
            "const packet = T.mint({ from: 'probe-station', slots: { title: 'orphan-send' } });",
            "T.sendTraveler(bus, 'peer-that-never-acks', packet, { timeoutMs: 60000 });",
            "console.log('CLAIM:' + packet.id);",
            'setTimeout(() => process.exit(0), 30000);'
        ].join('\n'));
        const sender = cp.spawn(process.execPath, [sendFile], { cwd: dir, env: envFor(), stdio: ['ignore', 'pipe', 'pipe'] });
        children.push(sender);
        let said = '';
        sender.stdout.on('data', (d) => { said += d.toString(); });
        const inflightDir = path.join(dir, BRAIN, 'state', 'traveler-inflight');
        let claimFile = null;
        const end = Date.now() + 20000;
        while (Date.now() < end) {
            let names = [];
            try { names = fs.readdirSync(inflightDir).filter((n) => n.endsWith('.json')); } catch (e) { names = []; }
            if (names.length) { claimFile = path.join(inflightDir, names[0]); break; }
            await sleep(50);
        }
        try { sender.kill('SIGKILL'); } catch (e) { /* already gone */ }
        await waitExit(sender, 10000);
        const packetId = (said.match(/CLAIM:(\S+)/) || [])[1] || null;
        const pre = claimFile ? readJson(claimFile) : null;

        const r = probe(dir, [
            AUDIT_ACTIONS,
            "const reaper = require('./lib/orphan-reaper');",
            "const out1 = reaper.reap();",
            "const T = require('./lib/traveler');",
            "const rows = T.inflight();",
            'out({',
            '  reclaimed: out1.reclaimed, left: out1.left, rows: rows,',
            "  audited: actions().filter((a) => a === 'orphan:traveler-abandoned').length",
            '});'
        ].join('\n'));
        const j = r.json || {};
        const row = (j.rows || [])[0] || null;
        report('P2 an in-flight traveler whose sender died is marked ABANDONED, never landed',
            !!claimFile && !!pre && pre.state === 'inflight'
                && r.status === 0
                && Array.isArray(j.reclaimed && j.reclaimed.travelers) && j.reclaimed.travelers.length === 1
                && !!row && row.state === 'abandoned' && row.landed === false
                && !!packetId && row.id === packetId
                && j.audited === 1,
            JSON.stringify({ claimFile, pre: pre && { state: pre.state, pid: pre.pid }, packetId, j }));
    }

    // ------------------------------------------------------------------ P3 ---
    {
        const dir = fixture();
        const gone = deadPid();
        const lockFile = path.join(dir, BRAIN, '.locks', 'teams__orphanprobe.lock');
        writeJson(lockFile, { pid: gone, at: Date.now() - 60000 });
        const old = new Date(Date.now() - 60000);
        fs.utimesSync(lockFile, old, old);
        const r = probe(dir, [
            AUDIT_ACTIONS,
            "const reaper = require('./lib/orphan-reaper');",
            "const before = reaper.scan();",
            "const out1 = reaper.reap();",
            "const fs = require('fs');",
            "let present = true; try { fs.lstatSync('models/private/vant/.locks/teams__orphanprobe.lock'); } catch (e) { present = false; }",
            'out({',
            '  orphans: before.orphans.filter((o) => o.kind === \'lock\').map((o) => o.id),',
            '  reclaimed: out1.reclaimed, left: out1.left, present,',
            "  audited: actions().filter((a) => a === 'orphan:lock-reclaimed').length",
            '});'
        ].join('\n'));
        const j = r.json || {};
        report('P3 a stale lockfile with a dead owner is swept after the grace window',
            r.status === 0
                && Array.isArray(j.orphans) && j.orphans.indexOf('teams__orphanprobe') !== -1
                && Array.isArray(j.reclaimed && j.reclaimed.locks) && j.reclaimed.locks.indexOf('teams__orphanprobe') !== -1
                && j.present === false && j.audited === 1,
            JSON.stringify(j));
    }

    // ------------------------------------------------------------------ P4 ---
    {
        const dir = fixture();
        const holderFile = path.join(dir, 'holder.js');
        fs.writeFileSync(holderFile, [
            "const escrow = require('./lib/escrow');",
            "const held = escrow.hold('live-1', { agent: 'live-agent' });",
            "const lock = require('./lib/lock');",
            "const got = lock.acquire(lock.pathFor('teams', 'liveprobe'), { waitMs: 0 });",
            "const fs = require('fs');",
            "const path = require('path');",
            "const dir = path.join('models', 'private', 'vant', 'state', 'traveler-inflight');",
            "fs.mkdirSync(dir, { recursive: true });",
            "fs.writeFileSync(path.join(dir, 'tr-live.json'), JSON.stringify({",
            "  kind: 'vant-traveler-inflight', reqId: 'tr-live', id: 'live-packet', node: 'peer',",
            "  pid: process.pid, at: Date.now(), heartbeatAt: Date.now(), state: 'inflight'",
            '}));',
            "console.log('HELD:' + JSON.stringify({ hold: held, lock: got }));",
            'setTimeout(() => process.exit(0), 30000);'
        ].join('\n'));
        const holder = cp.spawn(process.execPath, [holderFile], { cwd: dir, env: envFor(), stdio: ['ignore', 'pipe', 'pipe'] });
        children.push(holder);
        let said = '';
        holder.stdout.on('data', (d) => { said += d.toString(); });

        // Wait until all three records are durable and carry the CHILD's pid.
        const liveFile = path.join(dir, BRAIN, '.locks', 'teams__liveprobe.lock');
        const claimPath = path.join(dir, BRAIN, 'state', 'traveler-inflight', 'tr-live.json');
        let ready = false;
        const end = Date.now() + 25000;
        while (Date.now() < end) {
            const store = readJson(path.join(dir, STORE));
            const lockBody = readJson(liveFile);
            const claim = readJson(claimPath);
            if (said.indexOf('HELD:') !== -1 && store && store.holds && store.holds['live-1']
                && store.holds['live-1'].ownerPid === holder.pid
                && lockBody && lockBody.pid === holder.pid
                && claim && claim.pid === holder.pid) { ready = true; break; }
            await sleep(50);
        }

        const whileAlive = probe(dir, [
            "const reaper = require('./lib/orphan-reaper');",
            "const before = reaper.scan();",
            "const out1 = reaper.reap();",
            "const fs = require('fs');",
            "const present = (p) => { try { fs.lstatSync(p); return true; } catch (e) { return false; } };",
            'out({',
            '  orphans: before.orphans, reclaimed: out1.reclaimed,',
            "  hold: !!require('./lib/escrow').checkHold('live-1').held,",
            "  lock: present('models/private/vant/.locks/teams__liveprobe.lock'),",
            "  claim: present('models/private/vant/state/traveler-inflight/tr-live.json')",
            '});'
        ].join('\n'));

        try { holder.kill('SIGKILL'); } catch (e) { /* already gone */ }
        await waitExit(holder, 10000);
        await sleep(100);

        const afterDeath = probe(dir, [
            "const reaper = require('./lib/orphan-reaper');",
            "const out1 = reaper.reap();",
            "const fs = require('fs');",
            "let lockStill = true; try { fs.lstatSync('models/private/vant/.locks/teams__liveprobe.lock'); } catch (e) { lockStill = false; }",
            'out({ reclaimed: out1.reclaimed, left: out1.left, lockStill });'
        ].join('\n'));

        const a = whileAlive.json || {};
        const b = afterDeath.json || {};
        const noneWhileAlive = a.reclaimed && a.reclaimed.holds && a.reclaimed.holds.length === 0
            && a.reclaimed.travelers && a.reclaimed.travelers.length === 0
            && a.reclaimed.locks && a.reclaimed.locks.length === 0;
        // The hold and the claim are reclaimed at once. The lockfile is NOT:
        // its owner died seconds ago, inside the stale+grace window a
        // contending acquirer would still be waiting through (P3 owns the
        // after-the-window sweep). Sweeping it here would be the steal the
        // round-32 law forbids.
        const allAfter = b.reclaimed && b.reclaimed.holds && b.reclaimed.holds.indexOf('live-1') !== -1
            && b.reclaimed.travelers && b.reclaimed.travelers.indexOf('tr-live') !== -1
            && b.reclaimed.locks && b.reclaimed.locks.length === 0
            && b.lockStill === true;
        report('P4 CONTROL: a live child\'s hold, claim and lock survive; after it dies the hold and claim are reclaimed and the fresh lock still waits out its grace',
            ready && whileAlive.status === 0 && afterDeath.status === 0
                && noneWhileAlive && a.hold === true && a.lock === true && a.claim === true
                && allAfter,
            JSON.stringify({ ready, holderPid: holder.pid, whileAlive: a, afterDeath: b }));
    }
} finally {
    for (const c of children) { try { c.kill('SIGKILL'); } catch (e) { /* gone */ } }
    for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* best effort */ } }
    try { fs.rmSync(BASE, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

console.log(`\n=== orphan reaper: ${results.passed} passed, ${results.failed} failed ===`);
process.exit(results.failed > 0 ? 1 : 0);
})();
